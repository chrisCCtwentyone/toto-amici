// Nucleo del calcolo dei risultati, portato in TypeScript (tappa 1 del bot su Cloudflare).
//
// Ogni funzione replica quella Python indicata accanto, riga per riga, compresi
// i suoi difetti: finche' il bot su Render resta quello vero, qui non si
// "migliora" niente. L'uguaglianza la verifica scripts/differenziale_calcolo.py,
// che fa girare Python e TypeScript sugli stessi input e si ferma alla prima
// differenza. Nessun I/O: chi chiama legge i fogli e scrive cio' che torna.
//
// Valgono tutte le regole di CLAUDE.md: mai vincere per default, formato
// italiano dei numeri, giornata mai per sottostringa, righe corte completate,
// risultati manuali applicati a ogni calcolo.

export type Cella = string | number | boolean | null | undefined;

export interface Squadra {
  name?: Cella;
  shortName?: Cella;
  [chiave: string]: unknown;
}

export interface Partita {
  homeTeam?: Squadra;
  awayTeam?: Squadra;
  casa?: Squadra;
  ospite?: Squadra;
  status?: string;
  score?: { fullTime?: { home?: number | boolean | null; away?: number | boolean | null }; [k: string]: unknown };
  [chiave: string]: unknown;
}

export interface RisultatoManuale {
  casa: string;
  ospite: string;
  gol_casa: number;
  gol_ospite: number;
}

export const ESITO_VINTA = "✅ VINTA";
export const ESITO_PERSA = "❌ PERSA";
export const ESITO_ANNULLATA = "➖ ANNULLATA";
export const ESITO_IN_CORSO = "⏳ IN CORSO";
export const ESITO_DA_VERIFICARE = "⚠️ DA VERIFICARE";
export const ESITO_RINVIATA = "⏸️ RINVIATA";
const STATI_PARTITA_RINVIATA = ["POSTPONED", "SUSPENDED", "CANCELLED"];
const CHIAVE_RISULTATI_MANUALI = "risultati_manuali";

// --- Come Python: str(), strip(), \s ---

// I caratteri che str.strip() e \s di Python considerano spazi. trim() di JS ha
// in piu' ﻿ e in meno \x1c-\x1f e \x85.
export const SPAZI = "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const RE_BORDI = new RegExp(`^[${SPAZI}]+|[${SPAZI}]+$`, "g");
const RE_SPAZI = new RegExp(`[${SPAZI}]+`, "g");

/** str() di Python per i valori che arrivano da Sheets e dal JSON. */
export function pyStr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  return String(v);
}

export function strip(s: string): string {
  return s.replace(RE_BORDI, "");
}

/** Verita' alla Python: vuoti, zero, None, liste e dizionari vuoti sono falsi. */
function pyVero(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (v !== null && typeof v === "object") return Object.keys(v).length > 0;
  return Boolean(v);
}

function eDizionario(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** dict.get(chiave, "") di Python: su un non-dizionario solleva (AttributeError), come il bot. */
function prendi(d: unknown, chiave: string): unknown {
  if (!eDizionario(d)) throw new TypeError(`non e' un dizionario: ${chiave}`);
  return chiave in d ? d[chiave] : "";
}

/** d[chiave] di Python: solleva se manca (KeyError), come il bot. */
function richiedi(d: unknown, chiave: string): unknown {
  if (!eDizionario(d) || !(chiave in d)) throw new TypeError(`chiave mancante: ${chiave}`);
  return d[chiave];
}

/** f"{x:.2f}" di Python. toFixed arrotonda i pareggi esatti per eccesso
 * (50.125 -> "50.13"), Python al pari ("50.12"): 100,25 € / 2 lo provoca davvero. */
export function formatta2(x: number): string {
  if (Number.isInteger(x * 8) && !Number.isInteger(x * 100)) {
    const n = Math.floor(x * 100); // x*100 = n + 0,5 esatto
    return ((n % 2 === 0 ? n : n + 1) / 100).toFixed(2);
  }
  return x.toFixed(2);
}

// --- statistiche.py ---

/** estrai_numero: formato italiano ("1.674,56"), "1.200" = milleduecento, "1.85" = quota. */
// ponytail: \d solo ASCII; Python accetta anche cifre Unicode ("٣"), mai viste in un foglio.
export function estraiNumero(testo: unknown): number {
  let s = pyStr(testo).replace(/[^\d.,]/g, "");
  if (s.includes(",")) {
    s = s.replaceAll(".", "").replaceAll(",", ".");
  } else if (s.includes(".") && s.split(".").slice(1).every((g) => g.length === 3 && /^\d+$/.test(g))) {
    s = s.replaceAll(".", "");
  }
  const m = /\d+(?:\.\d+)?/.exec(s);
  return m ? Number(m[0]) : 0;
}

const ESITI = ["vinta", "persa", "in_corso", "annullata", "rinviata", "da_verificare", "da_giocare"];
const ORDINE_ESITI: [string, string][] = [
  ["VINTA", "vinta"], ["PERSA", "persa"], ["VERIFICARE", "da_verificare"],
  ["RINVIATA", "rinviata"], ["CORSO", "in_corso"], ["ANNULLATA", "annullata"],
];

/** esito_da_testo: "✅ VINTA" -> "vinta"; vuota -> "da_giocare"; sconosciuto -> "da_verificare", mai "vinta". */
export function esitoDaTesto(testo: unknown): string {
  const t = strip(pyStr(testo === null || testo === undefined ? "" : testo));
  if (!t) return "da_giocare";
  if (ESITI.includes(t.toLowerCase())) return t.toLowerCase();
  const maiuscolo = t.toUpperCase();
  for (const [frammento, esito] of ORDINE_ESITI) if (maiuscolo.includes(frammento)) return esito;
  return "da_verificare";
}

const SUFFISSI_SOCIETARI = new Set(["fc", "ac", "as", "ss", "ssc", "us", "acf", "afc", "cfc", "bc", "cd", "sc", "calcio"]);

/** _forma_squadra: "Bologna FC 1909" e "Bologna" danno "bologna". */
export function formaSquadra(testo: unknown): string {
  const t = pyStr(testo).normalize("NFKD").replace(/[^\x00-\x7f]/g, "").toLowerCase().replaceAll(".", "");
  return t.split(/[^a-z0-9]+/).filter((p) => p && !SUFFISSI_SOCIETARI.has(p) && !/^\d{4}$/.test(p)).join(" ");
}

function formeSquadra(squadra: unknown): Set<string> {
  return new Set([formaSquadra(prendi(squadra, "name")), formaSquadra(prendi(squadra, "shortName"))].filter((f) => f));
}

function squadrePartita(p: Partita): [unknown, unknown] {
  return "casa" in p ? [p.casa, richiedi(p, "ospite")] : [richiedi(p, "homeTeam"), richiedi(p, "awayTeam")];
}

// \b di Python e' Unicode (lettere accentate comprese), quello di JS solo ASCII.
const RE_VS = /(?<![\p{L}\p{N}_])vs?(?![\p{L}\p{N}_])/gu;

/** abbina_partita_con_ordine: [partita, invertito], o [null, false] se nessuna o piu' di una. */
export function abbinaPartitaConOrdine<P extends Partita>(nomeSheet: unknown, partite: P[]): [P | null, boolean] {
  return abbinatore(partite)(nomeSheet);
}

/** abbinaPartitaConOrdine per molte righe della stessa giornata: le forme delle squadre
 * si calcolano una volta sola, alla prima riga (Python le ricalcola a ogni riga e a ogni
 * taglio: stesso risultato, ma a freddo costava ~10 ms di CPU su una giornata vera). */
export function abbinatore<P extends Partita>(partite: P[]): (nomeSheet: unknown) => [P | null, boolean] {
  let forme: [Set<string>, Set<string>][] | undefined;
  let formeNote: Set<string>;
  return (nomeSheet) => {
    const parole = formaSquadra(pyStr(nomeSheet).toLowerCase().replace(RE_VS, " ")).split(" ").filter((p) => p);
    if (!forme) {
      forme = partite.map((p) => squadrePartita(p).map(formeSquadra) as [Set<string>, Set<string>]);
      formeNote = new Set(forme.flatMap(([casa, ospite]) => [...casa, ...ospite]));
    }
    return abbinaConForme(parole, partite, forme, formeNote);
  };
}

function abbinaConForme<P extends Partita>(parole: string[], partite: P[], forme: [Set<string>, Set<string>][],
  formeNote: Set<string>): [P | null, boolean] {

  const lato = (testo: string, forme: Set<string>, prefisso: boolean): boolean => {
    if (forme.has(testo)) return true;
    // Ripiego: "Juve", "Hellas". Almeno 4 lettere all'inizio di una parola, e mai il
    // nome esatto di un'altra squadra della giornata ("Milan" non diventa l'Inter).
    return prefisso && testo.length >= 4 && !formeNote.has(testo)
      && [...forme].some((f) => f.startsWith(testo) || f.includes(" " + testo));
  };

  const cerca = (prefisso: boolean): Map<number, boolean> => {
    const trovate = new Map<number, boolean>();
    for (let i = 1; i < parole.length; i++) {
      const a = parole.slice(0, i).join(" ");
      const b = parole.slice(i).join(" ");
      forme.forEach(([casa, ospite], k) => {
        if (lato(a, casa, prefisso) && lato(b, ospite, prefisso)) trovate.set(k, false);
        else if (lato(a, ospite, prefisso) && lato(b, casa, prefisso)) trovate.set(k, true);
      });
    }
    return trovate;
  };

  let trovate = cerca(false);
  if (trovate.size === 0) trovate = cerca(true);
  if (trovate.size !== 1) return [null, false];
  const [k, invertito] = [...trovate][0]!;
  return [partite[k]!, invertito];
}

// --- bot_telegram.py ---

/** escape_markdown */
export function escapeMarkdown(testo: unknown): string {
  if (testo === null || testo === undefined) return "";
  let t = pyStr(testo);
  for (const c of ["_", "*", "`", "["]) t = t.replaceAll(c, "\\" + c);
  return t;
}

const RE_OVER_25 = new RegExp(`(?:O|OVER|PI[UÙ][${SPAZI}]*DI|\\+)[${SPAZI}]*2\\.5`, "g");
const RE_UNDER_25 = new RegExp(`(?:U|UNDER|MENO[${SPAZI}]*DI|-)[${SPAZI}]*2\\.5`, "g");
const RE_OVER_15 = new RegExp(`(?:O|OVER|PI[UÙ][${SPAZI}]*DI|\\+)[${SPAZI}]*1\\.5`, "g");
const RE_UNDER_35 = new RegExp(`(?:U|UNDER|MENO[${SPAZI}]*DI|-)[${SPAZI}]*3\\.5`, "g");

/** normalizza_pronostico */
export function normalizzaPronostico(raw: unknown): string {
  let p = strip(pyStr(raw).toUpperCase());
  p = p.replace(RE_SPAZI, " ");

  if (["GG", "GOAL/GOAL", "G/G", "G", "GOL", "SI", "SÌ"].includes(p)) p = "GOAL";
  else if (["NG", "NOGOAL", "NO GOAL", "NO/GOAL", "N/G", "NO"].includes(p)) p = "NOGOAL";

  if (p === "2X") p = "X2";
  else if (p === "X1") p = "1X";
  else if (p === "21") p = "12";

  p = p.replaceAll(",", ".");
  p = p.replace(RE_OVER_25, "OVER_2.5");
  p = p.replace(RE_UNDER_25, "UNDER_2.5");
  // "Buona fede": over 1.5 e under 3.5 valgono come 2.5.
  p = p.replace(RE_OVER_15, "OVER_2.5");
  p = p.replace(RE_UNDER_35, "UNDER_2.5");

  if (p.includes("+") || p.includes("&") || p.includes(" E ")) {
    p = p.replaceAll("&", "+").replaceAll(" E ", "+");
    p = p.split("+").map(strip).map((part) => {
      if (part === "GG" || part === "G") return "GOAL";
      if (part === "NG") return "NOGOAL";
      if (["O2.5", "O 2.5", "+2.5"].includes(part)) return "OVER_2.5";
      if (["U2.5", "U 2.5", "-2.5"].includes(part)) return "UNDER_2.5";
      if (part === "2X") return "X2";
      if (part === "X1") return "1X";
      if (part === "21") return "12";
      return part;
    }).join("+");
  }
  return p;
}

const CATEGORIA_PER_PRONOSTICO = new Map([
  ["1", "Fisse"], ["X", "Fisse"], ["2", "Fisse"],
  ["1X", "Doppie Chance"], ["X2", "Doppie Chance"], ["12", "Doppie Chance"],
  ["OVER_2.5", "Variabili"], ["UNDER_2.5", "Variabili"], ["GOAL", "Variabili"],
  ["NOGOAL", "Variabili"], ["PARI", "Variabili"], ["DISPARI", "Variabili"],
]);

/** categoria_da_pronostico: null se non lo riconosce (mai indovinare). */
export function categoriaDaPronostico(normalizzato: unknown): string | null {
  const p = strip(pyStr(normalizzato));
  if (p.includes("+")) return "Combo";
  return CATEGORIA_PER_PRONOSTICO.get(p) ?? null;
}

type Gol = number | boolean | null | undefined;

function golNumero(g: Gol): number {
  // Python somma None e solleva TypeError: qui lo stesso, mai 0 di comodo.
  if (typeof g === "boolean") return Number(g);
  if (typeof g !== "number") throw new TypeError("gol non numerico");
  return g;
}

/** valuta_singolo_segno: true vinto, false perso, null non riconosciuto (va all'admin). */
// ponytail: soglia OVER/UNDER con cifre ASCII; Python accetterebbe anche cifre Unicode.
export function valutaSingoloSegno(p: string, golCasa: Gol, golOspite: Gol): boolean | null {
  const gc = golNumero(golCasa);
  const go = golNumero(golOspite);
  const tot = gc + go;
  const segno = gc > go ? "1" : go > gc ? "2" : "X";
  const entrambe = gc > 0 && go > 0 ? "GOAL" : "NOGOAL";

  if (p === "1" || p === "X" || p === "2") return p === segno;
  if (p === "1X") return segno === "1" || segno === "X";
  if (p === "X2") return segno === "X" || segno === "2";
  if (p === "12") return segno === "1" || segno === "2";
  if (p === "GOAL") return entrambe === "GOAL";
  if (p === "NOGOAL") return entrambe === "NOGOAL";
  if (p === "PARI") return tot % 2 === 0;
  if (p === "DISPARI") return tot % 2 !== 0;

  const m = /^(OVER|UNDER)_(\d+(?:\.\d+)?)\n?$/.exec(p); // \n?: il $ di Python accetta un a capo finale
  if (m) {
    const soglia = Number(m[2]);
    return m[1] === "OVER" ? tot >= soglia : tot <= soglia;
  }
  return null;
}

/** controlla_esito: un solo segno non riconosciuto manda tutto in DA VERIFICARE. */
export function controllaEsito(pronostico: unknown, golCasa: Gol, golOspite: Gol): string {
  const testo = pyStr(pronostico);
  if (testo.includes("ANNULLATA")) return ESITO_ANNULLATA;
  const segni = testo.split("+").map(strip);
  if (!segni.some((s) => s)) return ESITO_DA_VERIFICARE;
  let vinta = true;
  for (const p of segni) {
    const r = valutaSingoloSegno(p, golCasa, golOspite);
    if (r === null) return ESITO_DA_VERIFICARE;
    if (!r) vinta = false;
  }
  return vinta ? ESITO_VINTA : ESITO_PERSA;
}

/** calcola_punteggio_partita: Combo 6, Fisse 4, Doppie 1, il resto 2; doppio da quota 3,50. */
export function calcolaPunteggioPartita(pronostico: string, quota: number): number {
  if (pronostico.includes("ANNULLATA")) return 0;
  const punti = pronostico.includes("+") ? 6 : ["1", "X", "2"].includes(pronostico) ? 4 : ["1X", "X2", "12"].includes(pronostico) ? 1 : 2;
  return quota >= 3.5 ? punti * 2 : punti;
}

/** riga_e_della_giornata: uguaglianza esatta, MAI sottostringa ("1" non e' in "Giornata 12"). */
export function rigaEDellaGiornata(valoreCella: unknown, giornata: unknown): boolean {
  const testo = strip(pyStr(valoreCella)).toLowerCase();
  if (!testo.startsWith("giornata")) return false;
  return strip(testo.replaceAll("giornata", "")) === strip(pyStr(giornata));
}

/** leggi_stato + leggi_risultati_manuali sulle righe gia' lette di Stato!A:B. Non solleva mai. */
// ponytail: un gol scritto 2.0 nel JSON qui vale 2, in Python viene scartato; il bot scrive sempre interi.
export function leggiRisultatiManuali(righeStato: Cella[][] | null | undefined, giornata: unknown): RisultatoManuale[] {
  try {
    let valore = "{}";
    for (const riga of righeStato ?? []) {
      if (riga.length && strip(pyStr(riga[0])) === CHIAVE_RISULTATI_MANUALI) {
        valore = (riga.length > 1 ? strip(pyStr(riga[1])) : "") || "{}";
        break;
      }
    }
    const tutti: unknown = JSON.parse(valore);
    const chiave = String(intDiPython(giornata));
    const risultati = eDizionario(tutti) && Object.hasOwn(tutti, chiave) ? tutti[chiave] : [];
    if (!Array.isArray(risultati)) return [];
    const intero = (v: unknown) => typeof v === "boolean" || Number.isInteger(v);
    return risultati.filter((r): r is RisultatoManuale =>
      eDizionario(r) && pyVero(r.casa) && pyVero(r.ospite) && intero(r.gol_casa) && intero(r.gol_ospite));
  } catch {
    return [];
  }
}

/** int(x) di Python su una giornata ("5", " 5 ", 5): solleva sul resto. */
function intDiPython(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  const t = strip(pyStr(v)).replaceAll("_", "");
  if (!/^[+-]?\d+$/.test(t)) throw new TypeError(`int() non valido: ${t}`);
  return Number(t);
}

/** applica_risultati_manuali: il manuale vince anche su un FINISHED di Football-Data. */
export function applicaRisultatiManuali(partite: Partita[], manuali: RisultatoManuale[]): Partita[] {
  if (!manuali.length) return partite;
  const risultato = [...(partite ?? [])];
  for (const r of manuali) {
    const punteggio = { home: r.gol_casa, away: r.gol_ospite };
    const i = risultato.findIndex((m) => (m.homeTeam ?? {}).name === r.casa && (m.awayTeam ?? {}).name === r.ospite);
    if (i >= 0) {
      const m = risultato[i]!;
      risultato[i] = { ...m, status: "FINISHED", score: { ...(m.score ?? {}), fullTime: punteggio } };
    } else {
      risultato.push({
        homeTeam: { name: r.casa, shortName: r.casa },
        awayTeam: { name: r.ospite, shortName: r.ospite },
        status: "FINISHED",
        score: { fullTime: punteggio },
      });
    }
  }
  return risultato;
}

/** saldo_cassa: somma delle Entrate (colonna C), intestazione esclusa. */
export function saldoCassa(righeCassa: Cella[][]): number {
  let totale = 0;
  righeCassa.forEach((riga, i) => {
    if (i === 0 && riga.length > 2 && strip(pyStr(riga[2])) === "Entrate") return;
    if (riga.length > 2 && strip(pyStr(riga[2]))) totale += estraiNumero(riga[2]);
  });
  return totale;
}

// --- Il ciclo di esegui_calcolo_risultati ---

export interface DatiCalcolo {
  giornata: string | number;
  /** `matches` di Football-Data per la giornata (prima dei risultati manuali). */
  partite: Partita[];
  /** Stato!A:B, Giocate!A:I, Classifica, Cassa!A:D come li restituisce values.get (null = foglio senza valori). */
  righeStato?: Cella[][] | null;
  righeGiocate?: Cella[][] | null;
  righeClassifica?: Cella[][] | null;
  righeCassa?: Cella[][] | null;
  /** Il risultato appena inserito dall'admin: va in fondo, a parita' di partita vince lui. */
  manualiExtra?: RisultatoManuale[];
  /** sheetId del foglio Giocate, per le richieste di colore. */
  sheetIdGiocate: number;
}

export interface CellaDaScrivere {
  range: string;
  values: Cella[][];
}

export interface EsitoCalcolo {
  /** Il testo che il bot restituisce (report, o il motivo per cui non ha calcolato). */
  report: string;
  /** values.batchUpdate su Giocate (colonne G e I). Vuoto = nessuna scrittura. */
  celle: CellaDaScrivere[];
  /** spreadsheets.batchUpdate: i colori della colonna Esito. */
  stili: unknown[];
  /** values.update di Classifica!A1 (tutto il foglio), null se non si arriva a scriverla. */
  classifica: Cella[][] | null;
  /** values.append su Cassa!A:D. */
  cassaNuove: string[][];
}

const VERDE = { red: 0.85, green: 0.95, blue: 0.85 };
const ROSSO = { red: 0.95, green: 0.85, blue: 0.85 };
const GRIGIO = { red: 0.90, green: 0.90, blue: 0.90 };
const GIALLO = { red: 1.0, green: 0.95, blue: 0.70 };

interface Conteggi {
  punti: number; vinte: number; perse: number; in_corso: number; da_verificare: number; rinviate: number; cassa: number;
}

/** esegui_calcolo_risultati senza le chiamate a Sheets e Football-Data. */
export function calcolaGiornata(dati: DatiCalcolo): EsitoCalcolo {
  const { giornata, sheetIdGiocate } = dati;
  const esito: EsitoCalcolo = { report: "", celle: [], stili: [], classifica: null, cassaNuove: [] };

  // I risultati inseriti a mano valgono a OGNI calcolo (Venezia-Udinese, 06/11/2026).
  const partite = applicaRisultatiManuali(dati.partite,
    [...leggiRisultatiManuali(dati.righeStato, giornata), ...(dati.manualiExtra ?? [])]);
  if (!partite.length) {
    esito.report = "Nessuna partita trovata per questa giornata.";
    return esito;
  }

  const classifica = new Map<string, Conteggi>();
  const dettaglio: string[] = [];
  const abbina = abbinatore(partite);
  const segnaRiga = (idx: number, testo: string, punti: number, colore: object) => {
    esito.celle.push({ range: `Giocate!G${idx + 1}`, values: [[testo]] }, { range: `Giocate!I${idx + 1}`, values: [[punti]] });
    esito.stili.push({ repeatCell: {
      range: { sheetId: sheetIdGiocate, startRowIndex: idx, endRowIndex: idx + 1, startColumnIndex: 6, endColumnIndex: 7 },
      cell: { userEnteredFormat: { backgroundColor: colore } }, fields: "userEnteredFormat.backgroundColor",
    } });
  };

  (dati.righeGiocate ?? []).forEach((corta, idx) => {
    if (!corta.length || !rigaEDellaGiornata(corta[0], giornata)) return;
    // Sheets non restituisce le celle vuote in fondo: si completa e si decide sul contenuto.
    const riga: Cella[] = [...corta, ...Array(Math.max(0, 9 - corta.length)).fill("")];
    if (!strip(pyStr(riga[1])) || !(strip(pyStr(riga[2])) || strip(pyStr(riga[4])))) return;
    const gio = strip(pyStr(riga[1]));
    const partita = strip(pyStr(riga[2]));
    const pron = strip(pyStr(riga[4])).toUpperCase();
    const quota = estraiNumero(riga[5]);
    const vincita = estraiNumero(riga[7]);
    const esitoSalvato = strip(pyStr(riga[6]));

    let c = classifica.get(gio);
    if (!c) {
      c = { punti: 0, vinte: 0, perse: 0, in_corso: 0, da_verificare: 0, rinviate: 0, cassa: vincita };
      classifica.set(gio, c);
    } else if (vincita > 0) c.cassa = vincita;

    const [match, invertito] = abbina(partita);
    // Esito gia' finalizzato e Football-Data ora non dice FINISHED: non ci si fida del regresso.
    const giaFinalizzato = ["VINTA", "PERSA", "ANNULLATA"].some((tag) => esitoSalvato.includes(tag));
    if (giaFinalizzato && (!match || richiedi(match, "status") !== "FINISHED")) {
      const punti = Math.trunc(estraiNumero(riga[8]));
      if (esitoSalvato.includes("VINTA")) { c.punti += punti; c.vinte += 1; }
      else if (esitoSalvato.includes("PERSA")) c.perse += 1;
      return; // la riga resta com'era
    }

    if (!match) {
      // Nome partita illeggibile o ambiguo: DA VERIFICARE, mai indovinare, mai fermare le altre righe.
      c.da_verificare += 1;
      dettaglio.push(`${gio.toUpperCase()} · ${escapeMarkdown(partita) || "(vuota)"} · partita non riconosciuta tra quelle della giornata`);
      segnaRiga(idx, ESITO_DA_VERIFICARE, 0, GIALLO);
      return;
    }

    let punti = 0;
    let testo: string;
    let colore: object;
    const stato = richiedi(match, "status");
    if (typeof stato === "string" && STATI_PARTITA_RINVIATA.includes(stato)) {
      testo = ESITO_RINVIATA; colore = GRIGIO; c.rinviate += 1;
    } else if (stato !== "FINISHED") {
      testo = ESITO_IN_CORSO; colore = GRIGIO; c.in_corso += 1;
    } else {
      const fullTime = richiedi(richiedi(match, "score"), "fullTime");
      const golHome = richiedi(fullTime, "home") as Gol;
      const golAway = richiedi(fullTime, "away") as Gol;
      const [gc, go] = invertito ? [golAway, golHome] : [golHome, golAway];
      testo = controllaEsito(pron, gc, go);
      if (testo.includes("VINTA")) { colore = VERDE; punti = calcolaPunteggioPartita(pron, quota); c.punti += punti; c.vinte += 1; }
      else if (testo.includes("ANNULLATA")) colore = GRIGIO;
      else if (testo === ESITO_DA_VERIFICARE) {
        // 0 punti e NON persa: non deve bruciare la schedina senza motivo.
        colore = GIALLO; c.da_verificare += 1;
        dettaglio.push(`${gio.toUpperCase()} · ${partita} · pronostico: \`${pron || "(vuoto)"}\``);
      } else { colore = ROSSO; c.perse += 1; }
    }
    segnaRiga(idx, testo, punti, colore);
  });

  const vincitori: { nome: string; importo: number }[] = [];
  let report = `📊 *REPORT GIORNATA ${pyStr(giornata)}*\n\n`;
  for (const [gio, d] of classifica) {
    if (d.vinte + d.perse + d.in_corso + d.da_verificare + d.rinviate === 0) continue;
    let stato: string;
    if (d.perse > 0) stato = "❌ Bruciata";
    // Righe non interpretabili: la schedina non si chiude, niente +10 ne' Cassa.
    else if (d.da_verificare > 0) stato = `⚠️ Da verificare (${d.da_verificare})`;
    else if (d.rinviate > 0) stato = `⏸️ In attesa di recupero (${d.rinviate})`;
    else if (d.in_corso > 0) stato = `⏳ In attesa (${d.in_corso})`;
    else {
      stato = "🏆 CHIUSA! (+10 Pt)";
      d.punti += 10;
      const euro = d.cassa / 2;
      if (euro > 0) vincitori.push({ nome: gio, importo: euro });
    }
    report += `👤 *${gio.toUpperCase()}* - ${d.punti} Pt\n(${d.vinte} V | ${d.perse} P | ${d.in_corso} C) -> ${stato}\n\n`;
  }

  if (dettaglio.length) {
    report += "\n⚠️ *PRONOSTICI O PARTITE NON INTERPRETABILI — nessun punto assegnato:*\n";
    report += dettaglio.map((d) => `- ${d}`).join("\n");
    report += "\n\nIl bot non sa interpretare queste righe, quindi non ha assegnato nulla. Correggile sul foglio Giocate (colonna Pronostico, oppure Partita nel formato \"Casa - Ospite\") e poi rilancia *Aggiorna Risultati*.\n";
  }

  // Classifica: riscritta per intero, come fa il bot.
  const righeClass: Cella[][] = (dati.righeClassifica ?? [["Giocatore", "Punti Totali"]]).map((r) => [...r]);
  const intestazione = righeClass[0];
  if (!intestazione) throw new TypeError("Classifica senza intestazione");
  const colG = `Giornata ${pyStr(giornata)}`;
  if (!intestazione.includes(colG)) intestazione.push(colG);
  const idxG = intestazione.indexOf(colG);
  const mappa = new Map<string, number>();
  righeClass.forEach((r, i) => {
    if (i === 0) return;
    // Una riga vuota nel mezzo manda in errore il bot (r[0] su lista vuota): idem qui.
    if (!r.length) throw new TypeError("riga vuota in Classifica");
    mappa.set(strip(pyStr(r[0])).toLowerCase(), i);
  });
  for (const [gio, d] of classifica) {
    const chiave = gio.toLowerCase();
    if (!mappa.has(chiave)) {
      righeClass.push([gio.toUpperCase(), 0, ...Array(Math.max(0, intestazione.length - 2)).fill("")]);
      mappa.set(chiave, righeClass.length - 1);
    }
    const r = righeClass[mappa.get(chiave)!]!;
    while (r.length <= idxG) r.push("");
    r[idxG] = d.punti;
    // ponytail: isdigit() solo ASCII; Python accetta anche cifre Unicode, mai viste in Classifica.
    r[1] = r.slice(2).filter((x) => /^[0-9]+$/.test(pyStr(x))).reduce<number>((s, x) => s + Number(pyStr(x)), 0);
  }
  esito.classifica = righeClass;

  if (vincitori.length) {
    const righeCassa: Cella[][] = dati.righeCassa?.length ? dati.righeCassa.map((r) => [...r])
      : [["Giornata", "Descrizione", "Entrate", "Saldo Totale"]];
    let saldo = saldoCassa(righeCassa);
    const etichetta = `Giornata ${pyStr(giornata)}`;
    for (const v of vincitori) {
      const descr = `${v.nome.toUpperCase()} chiude la schedina!`;
      // La deduplica e' sulla descrizione: un importo arrotondato a mano dagli admin non si riscrive.
      if (!righeCassa.some((r) => r.length > 1 && r[0] === etichetta && r[1] === descr)) {
        saldo += v.importo;
        const nuova = [etichetta, descr, `${formatta2(v.importo)} €`.replaceAll(".", ","), `${formatta2(saldo)} €`.replaceAll(".", ",")];
        esito.cassaNuove.push(nuova);
        righeCassa.push(nuova);
      }
    }
    if (esito.cassaNuove.length) report += "💰 *Vincite registrate in Cassa!*\n";
  }
  esito.report = report;
  return esito;
}
