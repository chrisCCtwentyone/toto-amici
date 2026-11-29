// Importazione delle schedine del sito nel foglio (tappa 4, blocco 4): la parte pura. Rifa' quota_per_foglio, json_da_consegna,
// scrivi_su_sheets_con_regole (le righe da scrivere), differenze_sito_foglio, testo_importazione e il freno ai tentativi di
// bot_telegram.py, riga per riga. Nessun I/O: i passi (passi-importazione.ts) leggono e scrivono, qui si decide.
import { abbinatore, categoriaDaPronostico, estraiNumero, formatta2, normalizzaPronostico, rigaEDellaGiornata, strip, type Cella, type Partita } from "../calcolo";
import { LIMITI, TIPI, type Consegna, type RigaConsegnata, type Tipo } from "../schedina";
import { CHIAVE_STATO_SCHEDINE_SITO } from "./giornata-aperta";

export const CHIAVE_STATO_TENTATIVI = "importazione_tentativi";
export { CHIAVE_STATO_SCHEDINE_SITO };
/** Fino alla Giornata 10 le schedine del sito erano una prova e i punti venivano dalle foto: importarle cambierebbe classifiche chiuse. */
export const PRIMA_GIORNATA_DA_IMPORTARE = 11;
/** Oltre, una giornata chiusa non si importa piu' da sola (si usa /importa). */
export const GIORNI_RECUPERO_IMPORTAZIONE = 4;
/** Dopo 3 importazioni iniziate e non finite la giornata non si riprova da sola. */
export const MAX_TENTATIVI_IMPORTAZIONE = 3;

/** Quanti tentativi non finiti risultano per quella giornata dal valore «G|n» del foglio Stato. */
export function tentativiImportazione(valore: unknown, giornata: number): number {
  const [g = "", n = ""] = String(valore ?? "").split("|", 2);
  return g === String(giornata) && /^\d+$/.test(n) ? Number(n) : 0;
}

/** Il valore di una chiave del foglio Stato (righe A:B), "" se manca. */
export function valoreStato(righe: readonly (readonly Cella[])[], chiave: string): string {
  for (const r of righe) if (r.length && String(r[0]).trim() === chiave) return r.length > 1 ? String(r[1]).trim() : "";
  return "";
}

/** Le righe di Stato da riscrivere in A1 (RAW) con la chiave cambiata: intestazione, poi tutte le chiavi in ordine, come scrivi_stato. */
export function statoConChiave(righe: readonly (readonly Cella[])[], chiave: string, valore: string | number): string[][] {
  const valori = new Map<string, string>();
  for (const r of righe.slice(1)) {
    const k = r.length ? String(r[0]).trim() : "";
    if (k) valori.set(k, r.length > 1 ? String(r[1]).trim() : "");
  }
  valori.set(chiave, String(valore));
  // sorted() di Python ordina per punto di codice, come il confronto fra stringhe di JS (< e >), non come localeCompare.
  return [["Chiave", "Valore"], ...[...valori].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => [k, v])];
}

/** Quota nel formato del foglio («3,75»); senza quota numerica: «3,50» se c'era la stella, altrimenti vuota. */
export function quotaPerFoglio(riga: Pick<RigaConsegnata, "quota" | "quota_alta">): string {
  const q = riga.quota;
  if (typeof q === "number" && q > 0) return formatta2(q).replace(".", ",");
  return riga.quota_alta ? "3,50" : "";
}

/** «12.5» -> «12,50»; tutto cio' che non e' un numero finito -> «0,00» (come il try/except del Python). */
function vincitaPerFoglio(vincita: unknown): string {
  const n = Number(String(vincita ?? 0).replace(",", "."));
  return Number.isFinite(n) ? formatta2(n).replace(".", ",") : "0,00";
}

/** Le righe da accodare a Giocate!A:I per una consegna. Solleva se un pronostico non ha categoria: mai indovinare. */
export function righeDaConsegna(consegna: Consegna): string[][] {
  const eventi: Record<Tipo, { partita: string; pronostico: string; quota: string }[]> = { Combo: [], Fisse: [], "Doppie Chance": [], Variabili: [] };
  for (const r of consegna.righe) {
    const pronostico = String(r.pronostico ?? "");
    const categoria = categoriaDaPronostico(pronostico) as Tipo | null;
    if (categoria === null || !TIPI.includes(categoria)) throw new Error(`pronostico non riconosciuto «${pronostico}» su ${r.partita ?? "?"}`);
    eventi[categoria].push({ partita: r.partita ?? "", pronostico, quota: quotaPerFoglio(r) });
  }
  // riclassifica_eventi: ogni evento va nella categoria del regolamento, conservando l'ordine di lettura.
  const riclassificati: Record<Tipo, typeof eventi.Combo> = { Combo: [], Fisse: [], "Doppie Chance": [], Variabili: [] };
  for (const categoria of TIPI) {
    for (const ev of eventi[categoria]) riclassificati[(categoriaDaPronostico(normalizzaPronostico(ev.pronostico)) as Tipo | null) ?? categoria].push(ev);
  }
  const nome = String(consegna.giocatore).trim().toUpperCase();
  const vincita = vincitaPerFoglio(consegna.vincita);
  const righe: string[][] = [];
  for (const categoria of TIPI) {
    riclassificati[categoria].forEach((ev, idx) => {
      const normalizzato = normalizzaPronostico(ev.pronostico) + (idx >= LIMITI[categoria] ? " (ANNULLATA ECCESSO)" : "");
      const riga = [`Giornata ${consegna.giornata}`, nome, ev.partita, categoria, normalizzato, ev.quota.replaceAll(".", ",")];
      righe.push(righe.length === 0 ? [...riga, "", vincita] : riga);
    });
  }
  return righe;
}

/** Righe del foglio (indice base 1, intestazione compresa) gia' occupate da quel giocatore in quella giornata (R10, R11: mai per sottostringa). */
export function righeSchedinaEsistente(righe: readonly (readonly Cella[])[], giocatore: string, giornata: number): number[] {
  const nome = giocatore.trim().toUpperCase();
  const trovate: number[] = [];
  righe.forEach((r, i) => {
    if (r.length > 1 && rigaEDellaGiornata(r[0], giornata) && String(r[1]).trim().toUpperCase() === nome) trovate.push(i + 1);
  });
  return trovate;
}

/** `1.234,50 EUR` (migliaia con il punto, decimali con la virgola). */
export function formattaEuroKv(valore: number): string {
  if (!Number.isFinite(valore)) return "?";
  const [intero = "0", dec = "00"] = formatta2(Math.abs(valore)).split(".");
  return `${valore < 0 ? "-" : ""}${intero.replace(/\B(?=(\d{3})+(?!\d))/g, ".")},${dec} EUR`;
}

const nomeSquadra = (s: { name?: unknown; shortName?: unknown } | undefined): string =>
  (typeof s?.shortName === "string" && s.shortName) || (typeof s?.name === "string" && s.name) || "?";

/**
 * Righe in cui la schedina del sito e quella gia' nel foglio (dalla foto) non coincidono: pronostico, stella quota >= 3,50,
 * partita mancante, vincita. Le partite si abbinano solo con l'abbinatore (R24): una riga che non trova la partita si segnala.
 */
export function differenzeSitoFoglio(consegna: Consegna, righeFoglio: readonly (readonly Cella[])[], giornata: number, partiteGiornata: Partita[]): string[] {
  const abbina = abbinatore(partiteGiornata);
  const nome = String(consegna.giocatore).toUpperCase();
  // Nessun slice(1) per saltare l'intestazione: il filtro sulla giornata la scarta da solo, e i passi ci passano solo le righe della giornata.
  const mie = righeFoglio.filter((r) => r.length > 1 && rigaEDellaGiornata(r[0], giornata) && String(r[1]).trim().toUpperCase() === nome);
  const differenze: string[] = [];
  const dalFoglio = new Map<unknown, [string, boolean]>();
  for (const r of mie) {
    const [partita] = abbina(r.length > 2 ? r[2] : "");
    if (partita === null) {
      differenze.push(`${r.length > 2 ? r[2] : "?"}: nel foglio, partita non riconosciuta`);
      continue;
    }
    const pronostico = r.length > 4 ? strip(String(r[4]).replace("(ANNULLATA ECCESSO)", "")) : "";
    const quota = r.length > 5 && String(r[5]).trim() ? estraiNumero(r[5]) : 0;
    dalFoglio.set(partita.id, [normalizzaPronostico(pronostico), quota >= 3.5]);
  }
  const viste = new Set<unknown>();
  for (const riga of consegna.righe) {
    viste.add(riga.partita_id);
    const nomePartita = riga.partita ?? "?";
    const sito: [string, boolean] = [riga.pronostico, Boolean(riga.quota_alta)];
    const foglio = dalFoglio.get(riga.partita_id);
    if (foglio === undefined) differenze.push(`${nomePartita}: sul sito ${sito[0]}, nel foglio manca`);
    else if (foglio[0] !== sito[0]) differenze.push(`${nomePartita}: sito ${sito[0]}, foglio ${foglio[0]}`);
    else if (foglio[1] !== sito[1]) differenze.push(`${nomePartita}: quota >= 3,50 sul sito ${sito[1] ? "si" : "no"}, nel foglio ${foglio[1] ? "si" : "no"}`);
  }
  for (const pid of dalFoglio.keys()) {
    if (viste.has(pid)) continue;
    const p = partiteGiornata.find((x) => x.id === pid);
    differenze.push(`${p ? `${nomeSquadra(p.homeTeam)}-${nomeSquadra(p.awayTeam)}` : String(pid)}: nel foglio, non sul sito`);
  }
  const rigaVincita = mie.find((r) => r.length > 7 && String(r[7]).trim());
  if (rigaVincita && typeof consegna.vincita === "number") {
    const nelFoglio = estraiNumero(rigaVincita[7]);
    if (Math.abs(nelFoglio - consegna.vincita) > 0.005) differenze.push(`vincita: sito ${formattaEuroKv(consegna.vincita)}, foglio ${formattaEuroKv(nelFoglio)}`);
  }
  return differenze;
}

export interface EsitoImportazione {
  importate: string[];
  uguali: string[];
  diverse: Record<string, string[]>;
  senza_quota: string[];
  scartate: string[];
  errori: string[];
}

/** Lo stesso testo del bot vero (senza parse_mode). */
export function testoImportazione(giornata: number, esito: EsitoImportazione): string {
  const righe = [`📥 Schedine del sito - Giornata ${giornata}`];
  if (esito.importate.length) righe.push(`Scritte nel foglio: ${esito.importate.length} (${esito.importate.join(", ")})`);
  if (esito.uguali.length) righe.push(`Gia' nel foglio dalla foto, identiche: ${esito.uguali.join(", ")}`);
  for (const [nome, diff] of Object.entries(esito.diverse).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    righe.push(`\n⚠️ ${nome}: gia' nel foglio dalla foto (vale la foto), ma il sito dice altro:`, ...diff.map((d) => `- ${d}`));
  }
  if (esito.senza_quota.length) {
    righe.push("\nConsegnate prima che il sito chiedesse le quote (3,50 se c'era la stella, altrimenti vuota): scrivete nel foglio la quota vera di " + esito.senza_quota.join(", "));
  }
  if (esito.scartate.length) righe.push("\n❌ Non importate, da inserire a mano:", ...esito.scartate.map((e) => `- ${e}`));
  if (esito.errori.length) righe.push("\n❌ Non importate per un guasto, riprovo fra 10 minuti:", ...esito.errori.map((e) => `- ${e}`));
  if (righe.length === 1) righe.push("Nessuna schedina consegnata dal sito.");
  return righe.join("\n");
}

/**
 * Le giornate da importare, in ordine: scadenza passata, chiusa da meno di 4 giorni, dopo l'ultima fatta e dalla 11 in poi.
 * `scadenze` e' il risultato di scadenzeSchedine(partite).
 */
export function giornateDaFare(scadenze: ReadonlyMap<number, number>, adesso: number, fatta: number): number[] {
  return [...scadenze]
    .filter(([g, sc]) => sc <= adesso && adesso - sc < GIORNI_RECUPERO_IMPORTAZIONE * 86_400_000 && g > fatta && g >= PRIMA_GIORNATA_DA_IMPORTARE)
    .map(([g]) => g)
    .sort((a, b) => a - b);
}
