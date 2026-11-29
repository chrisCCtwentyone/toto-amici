// Passo 8 del bot di prova: promemoria schedine mancanti (task_schedula_promemoria + task_controlla_schedine_mancanti + testo_sollecito_gruppo).
// Logica pura; l'unica funzione con I/O e' leggiConsegne, che riceve il fetcher (service binding al sito).
import type { Cella } from "../calcolo";
import { GIOCATORI, giocatoriPresenti } from "./status";

/** Anticipo del promemoria sulla prima partita (timedelta(minutes=30) nel Python). */
export const ANTICIPO_PROMEMORIA_MS = 30 * 60_000;

export interface PartitaDelGiorno { utcDate?: unknown; status?: unknown; matchday?: unknown }

/** Data AAAA-MM-GG in Europe/Rome (per dateFrom/dateTo di Football-Data). */
export function oggiRoma(adessoMs: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit" }).format(adessoMs);
}

/** La prima partita TIMED/SCHEDULED con utcDate, come il Python: {orarioMs (UTC), giornata}. Nessuna = null. */
export function primaPartitaDaGiocare(partite: readonly PartitaDelGiorno[]): { orarioMs: number; giornata: number | null } | null {
  let prima: { orarioMs: number; giornata: number | null } | null = null;
  for (const m of partite) {
    if (typeof m.utcDate !== "string" || !m.utcDate) continue;
    if (m.status !== "TIMED" && m.status !== "SCHEDULED") continue;
    const orarioMs = Date.parse(m.utcDate);
    if (Number.isNaN(orarioMs)) continue; // il Python solleverebbe e salterebbe tutto il giro: qui si salta solo la partita
    if (!prima || orarioMs < prima.orarioMs) prima = { orarioMs, giornata: typeof m.matchday === "number" ? m.matchday : null };
  }
  return prima;
}

export const orarioPromemoria = (orarioPartitaMs: number): number => orarioPartitaMs - ANTICIPO_PROMEMORIA_MS;

/**
 * task_schedula_promemoria: {giornata, quandoMs} se c'e' qualcosa da programmare; null se non ci sono partite da giocare oggi,
 * o se l'orario del promemoria e' gia' passato o e' adesso (il Python vuole `orario > ora`, strettamente), o manca la giornata.
 */
export function programmaPromemoria(partite: readonly PartitaDelGiorno[], adessoMs: number): { giornata: number; quandoMs: number } | null {
  const prima = primaPartitaDaGiocare(partite);
  if (!prima || prima.giornata === null) return null;
  const quandoMs = orarioPromemoria(prima.orarioMs);
  return quandoMs > adessoMs ? { giornata: prima.giornata, quandoMs } : null;
}

/** Nomi (minuscoli) di chi ha consegnato: foglio Giocate!A:B piu' consegne del sito. */
export function chiHaConsegnato(righeGiocate: readonly (readonly Cella[])[], giornata: number, consegneSito: readonly string[]): Set<string> {
  return new Set([...giocatoriPresenti(righeGiocate, giornata), ...consegneSito.map((n) => n.trim().toLowerCase())]);
}

export const capitalizza = (g: string): string => g.charAt(0).toUpperCase() + g.slice(1).toLowerCase(); // str.capitalize

/** testo_sollecito_gruppo (da mandare SENZA parse_mode). */
export function testoSollecitoGruppo(giornata: number, mancanti: readonly string[]): string {
  return `⏰ Giornata ${giornata}: fra circa 25 minuti si chiudono le schedine sul sito!\n`
    + `Mancano ancora: ${mancanti.join(", ")}.\n`
    + "Compilatela nella scheda «Gioca»: https://toto-amici.totoamici.workers.dev/#gioca";
}

export interface MessaggiPromemoria {
  /** Messaggio all'admin (Markdown). */
  messaggio: string;
  /** Testo pronto per il gruppo, da mandare senza parse_mode; assente se nessuno manca. */
  sollecito?: string;
}

/**
 * task_controlla_schedine_mancanti: i testi da mandare. `consegneSito` null = il sito non ha risposto (si aggiunge la nota,
 * come `pubblicazione_attiva() and not sito_ok`).
 */
export function testiPromemoria(giornata: number, righeGiocate: readonly (readonly Cella[])[], consegneSito: readonly string[] | null): MessaggiPromemoria {
  const presenti = chiHaConsegnato(righeGiocate, giornata, consegneSito ?? []);
  const mancanti = GIOCATORI.filter((g) => !presenti.has(g)).map(capitalizza);
  if (!mancanti.length) return { messaggio: `✅ **Giornata ${giornata}**: tutte le schedine sono state caricate!` };
  let msg = `⏰ **PROMEMORIA GIORNATA ${giornata}**\n\n`;
  msg += `⚠️ Mancano **${mancanti.length} schedine** a meno di 30 minuti dalla prima partita!\n\n`;
  msg += mancanti.map((n) => `❌ ${n}`).join("\n");
  if (consegneSito === null) msg += "\n\n(Il sito non risponde: controllato solo il foglio Google.)";
  msg += "\n\nQui sotto il messaggio pronto da incollare nel gruppo.";
  return { messaggio: msg, sollecito: testoSollecitoGruppo(giornata, mancanti) };
}

/**
 * Nomi di chi ha consegnato sul sito per la giornata, da /api/consegne (nessun segreto: l'endpoint e' pubblico).
 * Aperta: {consegnate:[{giocatore,...}]}; chiusa: {schedine:[{giocatore,...}]} (con le schedine: qui si legge SOLO `giocatore`, R38).
 * Errore di rete, status non 2xx o forma sbagliata: restituisce null (il chiamante avvisa che ha controllato solo il foglio).
 */
export async function leggiConsegne(fetcher: { fetch(input: string): Promise<Response> }, giornata: number): Promise<string[] | null> {
  try {
    const r = await fetcher.fetch(`https://sito/api/consegne?giornata=${giornata}`);
    if (!r.ok) return null;
    const j = (await r.json()) as { consegnate?: unknown; schedine?: unknown };
    const elenco = Array.isArray(j.consegnate) ? j.consegnate : Array.isArray(j.schedine) ? j.schedine : null;
    if (!elenco) return null;
    const nomi: string[] = [];
    for (const e of elenco) {
      const g = e && typeof e === "object" ? (e as { giocatore?: unknown }).giocatore : undefined;
      if (typeof g !== "string") return null; // forma inattesa: meglio dire "non risponde" che far credere a una consegna
      nomi.push(g.trim().toLowerCase());
    }
    return nomi;
  } catch {
    return null;
  }
}

/**
 * Quando mandare il promemoria: 30 minuti prima della prima partita di TUTTA la giornata (non di oggi: a giornata gia' iniziata
 * le schedine sono chiuse). Come `orario_promemoria_giornata` del Python. Nessun orario valido = null.
 */
export function quandoPromemoriaGiornata(partiteGiornata: readonly { utcDate?: unknown }[]): number | null {
  const orari = partiteGiornata.map((m) => (typeof m.utcDate === "string" ? Date.parse(m.utcDate) : NaN)).filter((o) => !Number.isNaN(o));
  return orari.length ? orarioPromemoria(Math.min(...orari)) : null;
}
