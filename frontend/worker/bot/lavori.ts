// Lavori programmati del bot di prova (tappa 3, sezione 4): funzioni PURE, nessun I/O.
// Il Worker le chiama a ogni tick del cron (*/5 UTC) e sveglia il DO solo se l'elenco non e' vuoto.
// Gli orari sono ora di Roma, scelti dall'utente il 22/11/2026. Nessuno slot cade fra 02:00 e 02:59
// (l'ora che salta o si ripete al cambio dell'ora legale) ne' fra 02:00 e 07:30 (silenzio notturno).

export type Lavoro = "confronto" | "promemoria" | "anomalie" | "riepilogo" | "backup" | "pubblica" | "importa";

export interface OraDiRoma {
  data: string; // YYYY-MM-DD
  minuti: number; // ore*60 + minuti
  giornoSettimana: number; // 0 = domenica
}

export interface LavoroDovuto {
  lavoro: Lavoro;
  data: string;
  slot: string; // HH:MM
  chiave: string; // segnalibro nel DO: fatto:<lavoro>:<data>:<slot>
}

interface Voce {
  lavoro: Lavoro;
  slot: string;
  giorni?: number[]; // assente = ogni giorno
}

export const FINESTRA_RECUPERO_MIN = 15;

const LUNEDI = 1;
const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
// Pubblicazione dello snapshot: ogni 15 minuti ai minuti :07 :22 :37 :52 (come MINUTI_PUBBLICAZIONE del Python), mai di notte
// (02:00-07:30) e mai uno slot la cui finestra tocca le 02:00 (l'ora che si ripete al cambio dell'ora legale: manca 01:52) o scavalca
// la mezzanotte (manca 23:52): il giro dopo e' alle 00:07 / alle 07:37.
const ogniMinuti = (passo: number, da: number): string[] =>
  Array.from({ length: Math.floor(1440 / passo) }, (_, i) => i * passo + da)
    .filter((m) => (m + FINESTRA_RECUPERO_MIN <= 2 * 60) || (m >= 7 * 60 + 30 && m + FINESTRA_RECUPERO_MIN <= 24 * 60))
    .map(hhmm);
const SLOT_PUBBLICA = ogniMinuti(15, 7);
// Importazione delle schedine del sito: ogni 10 minuti ai minuti :03 :13 ... (come INTERVALLO_IMPORTAZIONE_SCHEDINE_SITO), stessa pausa notturna.
const SLOT_IMPORTA = ogniMinuti(10, 3);
const ELENCO: Array<[Lavoro, string[], number[]?]> = [
  ["confronto", ["01:03", "08:03", "17:33", "20:33", "23:03"]],
  ["promemoria", ["10:02"]],
  ["anomalie", ["00:10", "08:10", "12:10", "16:10", "20:10"]],
  ["riepilogo", ["09:17"]],
  ["backup", ["09:05"], [LUNEDI]],
  ["pubblica", SLOT_PUBBLICA],
  ["importa", SLOT_IMPORTA],
];

export const SLOT: Voce[] = ELENCO.flatMap(([lavoro, orari, giorni]) => orari.map((slot) => ({ lavoro, slot, giorni })));

const SLOT_MIN = SLOT.map((v) => ({ ...v, min: Number(v.slot.slice(0, 2)) * 60 + Number(v.slot.slice(3)) }));

const GIORNI: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const formato = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23",
});

/** Data, minuti dalla mezzanotte e giorno della settimana a Roma per un istante UTC (ms). */
export function oraDiRoma(ms: number): OraDiRoma {
  const p: Record<string, string> = {};
  for (const parte of formato.formatToParts(ms)) p[parte.type] = parte.value;
  return {
    data: `${p.year}-${p.month}-${p.day}`,
    minuti: Number(p.hour) * 60 + Number(p.minute),
    giornoSettimana: GIORNI[p.weekday ?? ""] ?? 0,
  };
}

/** Lavori dovuti all'istante dato: slot <= adesso < slot + FINESTRA_RECUPERO_MIN, stessa data di Roma. */
export function lavoriDovuti(ms: number): LavoroDovuto[] {
  const { data, minuti, giornoSettimana } = oraDiRoma(ms);
  return SLOT_MIN.filter((v) => v.min <= minuti && minuti < v.min + FINESTRA_RECUPERO_MIN && (!v.giorni || v.giorni.includes(giornoSettimana)))
    .map((v) => ({ lavoro: v.lavoro, data, slot: v.slot, chiave: `fatto:${v.lavoro}:${data}:${v.slot}` }));
}
