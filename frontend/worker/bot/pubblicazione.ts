// Pubblicazione dello snapshot (tappa 4, blocco 1): la parte senza I/O. Rifa' le regole di pubblica_snapshot_bloccante /
// segnala_avvisi_snapshot di bot_telegram.py. Lo stato (impronte, fallimenti) sta nello storage del DO, non in Sheets: il bot
// nuovo non scrive mai sul foglio vero, e il DO sopravvive ai riavvii.
import { escapeMarkdown } from "../calcolo";

export const FALLIMENTI_PER_AVVISO = 4;
export const MAX_AVVISI_NEL_MESSAGGIO = 15;
/** Orari e id delle partite cambiano di rado: una chiamata all'ora (limite Football-Data: 10 al minuto). */
export const CACHE_PARTITE_MS = 60 * 60_000;
/** Se Football-Data non risponde si usa la copia, ma non per sempre. */
export const CACHE_PARTITE_MAX_VECCHIA_MS = 6 * 60 * 60_000;

/** Solo i campi che legge `partite_della_stagione`: come `_partita_ridotta` del Python. */
export function partitaRidotta(m: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of ["id", "matchday", "utcDate"]) if (k in m) out[k] = m[k];
  for (const lato of ["homeTeam", "awayTeam"]) {
    const sq = (m[lato] ?? {}) as Record<string, unknown>;
    out[lato] = Object.fromEntries(["name", "shortName"].filter((k) => k in sq).map((k) => [k, sq[k]]));
  }
  out.season = { startDate: ((m.season ?? {}) as Record<string, unknown>).startDate ?? null };
  return out;
}

/** Le partite della risposta di Football-Data, ridotte; una lista vuota e' un errore (come il Python). */
export function partiteRidotte(risposta: unknown): Record<string, unknown>[] {
  const matches = (risposta as { matches?: unknown } | null)?.matches;
  const lista = Array.isArray(matches) ? matches.map((m) => partitaRidotta(m as Record<string, unknown>)) : [];
  if (!lista.length) throw new Error("Football-Data ha risposto senza partite");
  return lista;
}

/** La copia in cache e' ancora buona? `maxVecchia` distingue «fresca» (aggiorna no) da «utilizzabile se l'API non risponde». */
export const copiaUsabile = (quando: number | undefined, adesso: number, maxVecchia: number): boolean =>
  typeof quando === "number" && adesso - quando < maxVecchia;

/** Primi 16 esadecimali dello SHA-256 degli avvisi ordinati e uniti da a capo; "" se non ce ne sono. */
export async function improntaAvvisi(avvisi: readonly string[]): Promise<string> {
  if (!avvisi.length) return "";
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode([...avvisi].sort().join("\n")));
  return [...new Uint8Array(h)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Il messaggio agli admin per gli avvisi dello snapshot (Markdown: il testo degli avvisi passa da escapeMarkdown). */
export function testoAvvisiSnapshot(avvisi: readonly string[]): string {
  const righe = avvisi.slice(0, MAX_AVVISI_NEL_MESSAGGIO).map((a) => `- ${escapeMarkdown(a)}`);
  if (avvisi.length > MAX_AVVISI_NEL_MESSAGGIO) righe.push(`... e altri ${avvisi.length - MAX_AVVISI_NEL_MESSAGGIO}`);
  return `⚠️ *Snapshot del sito: ${avvisi.length} avvisi*\n${righe.join("\n")}`;
}

export const testoFallimenti = (errore: string): string =>
  `⚠️ La pubblicazione dello snapshot e' fallita ${FALLIMENTI_PER_AVVISO} volte di fila: ${escapeMarkdown(errore)}\nIl sito nuovo mostra dati che invecchiano.`;

/** Dopo un giro: nuovo contatore dei fallimenti e se avvisare (solo al quarto di fila: un blip isolato non merita un messaggio). */
export function conteggioFallimenti(precedente: number, errore: string | null): { contatore: number; avvisa: boolean } {
  if (errore === null) return { contatore: 0, avvisa: false };
  const contatore = precedente + 1;
  return { contatore, avvisa: contatore === FALLIMENTI_PER_AVVISO };
}

export interface EsitoPubblicazione {
  stato: "pubblicato" | "invariato" | "dati_illeggibili" | "errore";
  byte: number;
  avvisi: string[];
  errore: string | null;
}

/** La risposta a /pubblica. */
export function testoEsitoPubblica(e: EsitoPubblicazione): string {
  const kb = (e.byte / 1024).toFixed(1);
  const base = {
    pubblicato: `✅ Snapshot pubblicato sul KV di prova (${kb} KB).`,
    invariato: "✅ Snapshot invariato (impronta uguale): riscritto solo il segnale. Il KV di prova e' allineato.",
    dati_illeggibili: "❌ Snapshot NON pubblicato: dati illeggibili.",
    errore: "❌ Pubblicazione non riuscita.",
  }[e.stato];
  const righe = [base];
  if (e.errore) righe.push(`Errore: ${e.errore}`);
  if (e.avvisi.length) righe.push(`Avvisi: ${e.avvisi.length}`);
  return righe.join("\n");
}
