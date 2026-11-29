// Lettura dei fogli e funzioni di base del costruttore dello snapshot (porting di statistiche.py: etichetta_stagione,
// numero_giornata, righe_da_valori, pulisci_giocate, movimenti_cassa, riepilogo_cassa, versamenti_per_giornata).
// Funzioni pure, nessun I/O. Il Python si replica anche nei difetti: dove una scelta e' discutibile c'e' una nota.
import { SPAZI, estraiNumero, esitoDaTesto, pyStr } from "../../calcolo";
import { cmpNum, fsum, pyRepr, pyRound, pyVero, riempi, strip, testoDi, vuota, type Cella, type RigaDict } from "./util";

export const MARCATORE_SCHEDINA_CHIUSA = "chiude la schedina";
/** I fogli non registrano l'ora della vittoria: fine stimata = inizio dell'ultima partita + 2 ore. */
export const DURATA_STIMATA_PARTITA = 2 * 3600 * 1000;
export const SUFFISSO_RITIRATO = "(RITIRATO)";

export type Valori = readonly (readonly Cella[])[];

// --- stagione, nomi, giornate ---

/** etichetta_stagione: "2026-08-23" -> "2026-27"; formato diverso -> null. */
// ponytail: Python accetta un "\n" finale ($ prima di un a-capo): replicato.
export function etichettaStagione(dataInizio: unknown): string | null {
  const t = pyVero(dataInizio) ? pyStr(dataInizio) : "";
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}\n?$/.test(t)) return null;
  const anno = Number(t.slice(0, 4));
  return `${anno}-${String(anno + 1).slice(2)}`;
}

export const eRitirato = (nome: unknown): boolean => strip(pyStr(nome)).toUpperCase().endsWith(SUFFISSO_RITIRATO);

/** "PULIZZER (RITIRATO)" -> "PULIZZER"; gli altri nomi restano invariati (ripuliti dagli spazi ai bordi). */
export function nomeSenzaRitiro(nome: unknown): string {
  const n = strip(pyStr(nome));
  return eRitirato(n) ? strip(n.slice(0, Math.max(0, n.length - SUFFISSO_RITIRATO.length))) : n;
}

const RE_GIORNATA = new RegExp(`^[${SPAZI}]*giornata[${SPAZI}]+([0-9]+)[${SPAZI}]*$`, "i");
const cacheGiornate = new Map<string, number | null>();
const MAX_CACHE = 5000;

/** numero_giornata: "Giornata 12" -> 12, qualsiasi altra forma -> null. Mai per sottostringa (R11). */
export function numeroGiornata(etichetta: unknown): number | null {
  const testo = pyStr(etichetta);
  const trovato = cacheGiornate.get(testo);
  if (trovato !== undefined) return trovato;
  const m = RE_GIORNATA.exec(testo);
  const n = m ? Number(m[1]) : null;
  if (cacheGiornate.size >= MAX_CACHE) cacheGiornate.clear();
  cacheGiornate.set(testo, n);
  return n;
}

// --- fogli ---

/** righe_da_valori: da `values` di Sheets (prima riga = intestazione) a righe colonna -> valore, scartando le vuote. */
export function righeDaValori(valori: Valori): RigaDict[] {
  if (!valori || valori.length === 0) return [];
  const intestazione = valori[0]!.map((c) => strip(pyStr(c)));
  const righe: RigaDict[] = [];
  for (let i = 1; i < valori.length; i++) {
    const r = valori[i]!;
    if (!r.some((c) => !vuota(c))) continue;
    const piena = riempi(r, intestazione.length);
    // Una colonna ripetuta nell'intestazione tiene l'ultimo valore, ma la posizione della prima (come un dict).
    const riga: RigaDict = new Map();
    intestazione.forEach((colonna, j) => riga.set(colonna, piena[j]));
    righe.push(riga);
  }
  return righe;
}

/** _quota_o_none: vuota, illeggibile o non positiva -> null (una quota mancante non e' una quota 0). */
export function quotaONone(valore: unknown): number | null {
  if (typeof valore === "boolean") return null;
  let q: number;
  if (typeof valore === "number") q = valore;
  else {
    const testo = strip(testoDi(valore));
    if (!/[0-9]/.test(testo)) return null;
    q = estraiNumero(testo);
  }
  return q > 0 ? q : null;
}

const TIPOLOGIE = new Map([["combo", "combo"], ["fisse", "fisse"], ["doppiechance", "doppie_chance"], ["variabili", "variabili"]]);
const RE_SEPARATORI = new RegExp(`[${SPAZI}_]+`, "g");

/** tipologia_da_testo: "Doppie Chance" -> "doppie_chance"; sconosciuta -> null. */
export function tipologiaDaTesto(testo: unknown): string | null {
  return TIPOLOGIE.get(strip(testoDi(testo)).toLowerCase().replace(RE_SEPARATORI, "")) ?? null;
}

export interface RigaPulita {
  giornata: number;
  giocatore: string;
  partita_testo: string;
  tipologia: string | null;
  pronostico: string;
  quota: number | null;
  esito: string;
  vincita: number;
  punti: number;
  riga_foglio: number;
}

export interface RigaAbbinata extends RigaPulita {
  partita_id: number;
}

/** pulisci_giocate: da `values` di Giocate!A:I alle righe pulite, piu' le scartate [numero riga, motivo]. */
export function pulisciGiocate(valori: Valori): { righe: RigaPulita[]; scartate: [number, string][] } {
  const righe: RigaPulita[] = [];
  const scartate: [number, string][] = [];
  if (!valori || valori.length === 0) return { righe, scartate };
  const prima = riempi(valori[0]!, 2);
  const inizio = strip(pyStr(prima[0])).toLowerCase() === "giornata" || strip(pyStr(prima[1])).toLowerCase() === "giocatore" ? 1 : 0;
  // Gli stessi testi si ripetono su centinaia di righe: una lettura sola per testo.
  const esiti = new Map<string, string>();
  const tipologie = new Map<string, string | null>();
  const esito = (c: Cella): string => {
    const t = pyStr(c);
    let e = esiti.get(t);
    if (e === undefined) esiti.set(t, (e = esitoDaTesto(c)));
    return e;
  };
  const tipologia = (c: Cella): string | null => {
    const t = pyStr(c);
    let v = tipologie.get(t);
    if (v === undefined) tipologie.set(t, (v = tipologiaDaTesto(c)));
    return v;
  };
  for (let i = inizio; i < valori.length; i++) {
    const numero = i + 1;
    const r = riempi(valori[i]!, 9);
    if (r.every(vuota)) continue;
    const giocatore = strip(pyStr(r[1])).toUpperCase();
    const n = numeroGiornata(r[0]);
    if (giocatore === "GIOCATORE") scartate.push([numero, "intestazione ripetuta"]);
    else if (!giocatore) scartate.push([numero, "riga senza giocatore"]);
    else if (n === null) scartate.push([numero, `giornata non valida (${pyRepr(strip(pyStr(r[0])))})`]);
    else {
      righe.push({
        giornata: n,
        giocatore,
        partita_testo: strip(pyStr(r[2])),
        tipologia: tipologia(r[3]),
        pronostico: strip(pyStr(r[4])),
        quota: quotaONone(r[5]),
        esito: esito(r[6]),
        vincita: vuota(r[7]) ? 0 : estraiNumero(r[7]),
        punti: vuota(r[8]) ? 0 : Math.trunc(estraiNumero(r[8])),
        riga_foglio: numero,
      });
    }
  }
  return { righe, scartate };
}

// --- Cassa ---

export interface MovimentoCassa {
  giornata: number | null;
  descrizione: string;
  entrata: number | null;
  saldo: number | null;
}

function numeroOErrore(valore: Cella, dove: string): number {
  const testo = strip(testoDi(valore));
  if (!/[0-9]/.test(testo)) throw new Error(`${dove}: importo non leggibile ${pyRepr(testo)}`);
  return estraiNumero(testo);
}

/** movimenti_cassa: da `values` di Cassa!A:D ai movimenti. Un importo scritto ma illeggibile solleva (meglio non pubblicare). */
export function movimentiCassa(valori: Valori): MovimentoCassa[] {
  if (!valori || valori.length === 0) return [];
  const inizio = strip(pyStr(riempi(valori[0]!, 3)[2])) === "Entrate" ? 1 : 0;
  const movimenti: MovimentoCassa[] = [];
  for (let i = inizio; i < valori.length; i++) {
    const numero = i + 1;
    const r = riempi(valori[i]!, 4);
    if (r.every(vuota)) continue;
    movimenti.push({
      giornata: numeroGiornata(r[0]),
      descrizione: strip(pyStr(r[1])),
      entrata: vuota(r[2]) ? null : numeroOErrore(r[2], `Cassa riga ${numero} Entrate`),
      saldo: vuota(r[3]) ? null : numeroOErrore(r[3], `Cassa riga ${numero} Saldo Totale`),
    });
  }
  return movimenti;
}

export interface RiepilogoCassa {
  saldo: number;
  obiettivo: number;
  completamento: number;
  obiettivo_raggiunto: boolean;
  movimenti: MovimentoCassa[];
}

/** Somma esatta delle entrate arrotondata a 2 decimali (come saldo_cassa del bot). */
export const saldoDaMovimenti = (movimenti: readonly MovimentoCassa[]): number =>
  pyRound(fsum(movimenti.flatMap((m) => (m.entrata === null ? [] : [m.entrata]))), 2);

/** riepilogo_cassa: saldo = SOMMA delle entrate (l'ultima cella "Saldo Totale" puo' divergere dopo una correzione a mano). */
export function riepilogoCassa(movimenti: readonly MovimentoCassa[], obiettivo: number): RiepilogoCassa {
  const saldo = saldoDaMovimenti(movimenti);
  return {
    saldo,
    obiettivo,
    completamento: obiettivo ? Math.min(saldo / obiettivo, 1) : 0,
    obiettivo_raggiunto: saldo >= obiettivo,
    movimenti: movimenti.map((m) => ({ ...m })),
  };
}

/** versamenti_per_giornata: [{giornata, versato}] per ogni giornata in Cassa o in Giocate, crescente. */
export function versamentiPerGiornata(movimenti: readonly MovimentoCassa[], giornateGiocate: Iterable<number>): { giornata: number; versato: number }[] {
  const versato = new Map<number, number>();
  const giornate = new Set<number>(giornateGiocate);
  for (const m of movimenti) {
    if (m.giornata === null) continue;
    giornate.add(m.giornata);
    // Somma semplice nell'ordine del foglio, non fsum: come il Python.
    if (m.entrata !== null) versato.set(m.giornata, (versato.get(m.giornata) ?? 0) + m.entrata);
  }
  return [...giornate].sort(cmpNum).map((giornata) => ({ giornata, versato: pyRound(versato.get(giornata) ?? 0, 2) }));
}
