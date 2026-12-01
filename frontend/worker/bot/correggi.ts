// /correggi del bot nuovo (tappa 5): la parte pura. Rifa' applica_correzione, quota_da_admin, pronostico_da_admin, testo_consegna,
// riga_foglio_della_partita di bot_telegram.py, riga per riga. Nessun I/O: i passi (passi-correggi.ts) leggono e scrivono, qui si decide.
// R38: si corregge solo una giornata CHIUSA e non ancora nel foglio (unica eccezione: la quota esatta). R24: le partite solo con l'abbinatore.
import { abbinatore, categoriaDaPronostico, estraiNumero, normalizzaPronostico, type Cella, type Partita } from "../calcolo";
import { LIMITI, SOGLIA_QUOTA_ALTA, TIPI, type Consegna, type RigaConsegnata } from "../schedina";
import { formattaEuroKv, quotaPerFoglio, righeSchedinaEsistente } from "./importazione";
import { GIOCATORI } from "./status";

/** Durata della schedina in KV: la stessa del Worker del sito (DURATA_CONSEGNA_S, 60 giorni). */
export const DURATA_CONSEGNA_S = 60 * 24 * 3600;

export const ISTRUZIONI_CORREGGI =
  "Correzioni delle schedine del sito (solo dopo la scadenza):\n" +
  "/correggi NOME  -> mostra la schedina, righe numerate\n" +
  "/correggi NOME vincita 150,50  -> cambia la vincita potenziale\n" +
  "/correggi NOME 3 quota 1,85  -> scrive la quota esatta della riga 3 (la stella si accende da sola da 3,50 in su; " +
  "vale anche dopo che la schedina e' entrata nel foglio Google)\n" +
  "/correggi NOME 3 quota  -> accende/spegne la stella quota >= 3,50 della riga 3 (solo se la riga non ha la quota esatta)\n" +
  "/correggi NOME 3 X  -> cambia il pronostico della riga 3 (1, X, 2, 1X, X2, 12, Over, Under, GG, NG, Pari, Dispari, 1+Over...)\n" +
  "Vale l'ultima giornata chiusa; per un'altra aggiungi G10 dopo il nome.";

/** Errore con un testo da mostrare cosi' com'e' (il ValueError del Python). */
export class ErroreCorreggi extends Error {}

const COMBO_FISSE = ["1", "X", "2"];
const COMBO_VARIABILI = ["OVER_2.5", "UNDER_2.5", "GOAL", "NOGOAL"];

export type Comando = { tipo: "istruzioni" } | { tipo: "correggi"; nome: string; giornata: number | null; args: string[] };

/** «NOME [G<n>] resto...»: giocatore noto (maiuscolo), giornata facoltativa. Senza giocatore valido: solo le istruzioni. */
export function leggiComando(argomenti: readonly string[]): Comando {
  const [primo, ...resto] = argomenti;
  if (!primo || !(GIOCATORI as readonly string[]).includes(primo.toLowerCase())) return { tipo: "istruzioni" };
  const g = resto[0] !== undefined && /^[Gg]\d{1,2}$/.test(resto[0]) ? Number(resto[0].slice(1)) : null;
  return { tipo: "correggi", nome: primo.toUpperCase(), giornata: g, args: g === null ? resto : resto.slice(1) };
}

export const testoIstruzioni = (): string => `${ISTRUZIONI_CORREGGI}\n\nGiocatori: ${GIOCATORI.map((g) => g.toUpperCase()).join(", ")}`;

/** Pronostico scritto dall'admin -> forma normalizzata, o null. Stesse regole della scheda Gioca: la Combo e' 1X2 + Over/Under o Goal/NoGoal. */
export function pronosticoDaAdmin(testo: string): string | null {
  const p = normalizzaPronostico(testo.toUpperCase().replace(/\b(OVER|UNDER)\b(?!\s*[0-9])/g, "$1 2.5"));
  if (p.includes("+")) {
    const parti = p.split("+");
    return parti.length === 2 && COMBO_FISSE.includes(parti[0]!) && COMBO_VARIABILI.includes(parti[1]!) ? p : null;
  }
  return categoriaDaPronostico(p) !== null ? p : null;
}

/** Quota scritta dall'admin («1,85», «1.85», «12») a 2 decimali, o null. Una quota vera sta fra 1,01 e 1000. */
export function quotaDaAdmin(testo: string): number | null {
  if (!/^\s*\d{1,4}(?:[.,]\d{1,2})?\s*$/.test(testo)) return null;
  const valore = Math.round(estraiNumero(testo) * 100) / 100;
  return valore >= 1.01 && valore <= 1000 ? valore : null;
}

const quotaEsatta = (q: unknown): boolean => typeof q === "number" && q > 0;

/** «3 quota 1,85»: l'unica correzione ammessa anche dopo l'importazione nel foglio. */
export const eCorrezioneQuotaEsatta = (args: readonly string[]): boolean => args.length >= 3 && /^\d+$/.test(args[0]!) && args[1]!.toLowerCase() === "quota";

export const quotaDaScrivere = (consegna: Consegna, indice: number): string => quotaPerFoglio(consegna.righe[indice - 1]!);

/** Applica UNA correzione a una consegna (copia, l'originale non si tocca) e torna la nuova con la descrizione. Solleva ErroreCorreggi con un testo leggibile. */
export function applicaCorrezione(consegna: Consegna, args: readonly string[]): { nuova: Consegna; descrizione: string } {
  const nuova = structuredClone(consegna);
  const primo = args[0]?.toLowerCase();
  if (args.length >= 2 && primo === "vincita") {
    const valore = estraiNumero(args.slice(1).join(" "));
    if (!valore || valore <= 0) throw new ErroreCorreggi("Vincita non valida: scrivi per esempio /correggi NOME vincita 150,50");
    nuova.vincita = Math.round(valore * 100) / 100;
    return { nuova, descrizione: `vincita ${formattaEuroKv(Number(consegna.vincita))} -> ${formattaEuroKv(nuova.vincita)}` };
  }
  if (args.length >= 2 && /^\d+$/.test(args[0]!)) {
    const indice = Number(args[0]);
    if (!(indice >= 1 && indice <= nuova.righe.length)) throw new ErroreCorreggi(`Riga ${indice} inesistente: le righe vanno da 1 a ${nuova.righe.length}.`);
    const riga = nuova.righe[indice - 1]!;
    const prima = consegna.righe[indice - 1]!;
    const secondo = args[1]!.toLowerCase();
    if (secondo === "quota" && args.length >= 3) {
      const valore = quotaDaAdmin(args.slice(2).join(" "));
      if (valore === null) throw new ErroreCorreggi("Quota non valida: scrivi per esempio /correggi NOME 3 quota 1,85 (fra 1,01 e 1000)");
      riga.quota = valore;
      riga.quota_alta = valore >= SOGLIA_QUOTA_ALTA;
      const solaStella = !quotaEsatta(prima.quota) && Boolean(prima.quota_alta);
      const testoPrima = quotaPerFoglio({ quota: prima.quota, quota_alta: false }) || (solaStella ? "3,50 (solo stella)" : "nessuna");
      return { nuova, descrizione: `riga ${indice} (${riga.partita ?? "?"}): quota ${testoPrima} -> ${quotaPerFoglio(riga)}` };
    }
    if (["quota", "stella", "3.50", "3,50"].includes(secondo)) {
      if (quotaEsatta(riga.quota)) {
        throw new ErroreCorreggi(`La riga ${indice} ha la quota esatta ${quotaPerFoglio(riga)}: la stella la decide lei. Per cambiarla scrivi /correggi NOME ${indice} quota <nuova quota>`);
      }
      riga.quota_alta = !riga.quota_alta;
      return { nuova, descrizione: `riga ${indice} (${riga.partita ?? "?"}): stella quota >= 3,50 ${riga.quota_alta ? "accesa" : "spenta"}` };
    }
    const pronostico = pronosticoDaAdmin(args.slice(1).join(" "));
    if (pronostico === null) throw new ErroreCorreggi(`Pronostico non riconosciuto: ${args.slice(1).join(" ")}`);
    riga.pronostico = pronostico;
    return { nuova, descrizione: `riga ${indice} (${riga.partita ?? "?"}): ${prima.pronostico} -> ${pronostico}` };
  }
  throw new ErroreCorreggi(ISTRUZIONI_CORREGGI);
}

/**
 * Numero di riga del foglio (1 = intestazione) della riga di quel giocatore, in quella giornata, per QUELLA partita.
 * Se le righe trovate non sono esattamente una solleva: mai scrivere su una riga indovinata (R24).
 */
export function rigaFoglioDellaPartita(righeGiocate: readonly (readonly Cella[])[], giocatore: string, giornata: number, partitaId: number, partiteGiornata: Partita[]): number {
  const abbina = abbinatore(partiteGiornata);
  const trovate = righeSchedinaEsistente(righeGiocate, giocatore, giornata).filter((numero) => {
    const riga = righeGiocate[numero - 1]!;
    const [partita] = abbina(riga.length > 2 ? riga[2] : "");
    return partita !== null && partita.id === partitaId;
  });
  if (trovate.length !== 1) {
    throw new ErroreCorreggi(`nel foglio trovo ${trovate.length} righe di ${giocatore.toUpperCase()} per questa partita (ne serve esattamente una): correggi la quota direttamente nel foglio Giocate`);
  }
  return trovate[0]!;
}

const quotaTesto = (r: RigaConsegnata): string => (typeof r.quota === "number" ? ` @ ${formattaEuroKv(r.quota).replace(" EUR", "")}` : "") + (r.quota_alta ? " *" : "");

/** La schedina con le righe numerate, testo semplice (va inviata senza parse_mode: i pronostici contengono underscore). */
export function testoConsegna(consegna: Consegna & { correzioni?: { da?: string; cosa?: string }[] }): string {
  const righe = consegna.righe.map((r, i) => `${i + 1}. ${r.partita ?? "?"}: ${r.pronostico ?? "?"}${quotaTesto(r)}`);
  const conteggi = new Map<string, number>(TIPI.map((t) => [t, 0]));
  for (const r of consegna.righe) {
    const categoria = categoriaDaPronostico(String(r.pronostico ?? ""));
    if (categoria !== null && conteggi.has(categoria)) conteggi.set(categoria, conteggi.get(categoria)! + 1);
  }
  const sbagliati = TIPI.filter((t) => conteggi.get(t) !== LIMITI[t]).map((t) => `${t} ${conteggi.get(t)}/${LIMITI[t]}`);
  let testo = `${consegna.giocatore ?? "?"} - Giornata ${consegna.giornata ?? "?"}\n${righe.join("\n")}\nVincita potenziale: ${formattaEuroKv(Number(consegna.vincita))}\n(* = quota >= 3,50)`;
  if (sbagliati.length) testo += `\nAttenzione, composizione diversa dal regolamento: ${sbagliati.join(", ")}`;
  for (const c of (consegna.correzioni ?? []).slice(-3)) testo += `\nCorretta da ${c.da ?? "?"}: ${c.cosa ?? "?"}`;
  return testo;
}

/** La stessa consegna con la correzione registrata in coda (chi, quando, cosa). */
export function conRegistroCorrezione(consegna: Consegna, da: string, cosa: string, adessoMs: number): Consegna & { correzioni: { il: string; da: string; cosa: string }[] } {
  const vecchie = (consegna as { correzioni?: { il: string; da: string; cosa: string }[] }).correzioni ?? [];
  return { ...consegna, correzioni: [...vecchie, { il: new Date(adessoMs).toISOString().replace(/\.\d{3}Z$/, "Z"), da, cosa }] };
}
