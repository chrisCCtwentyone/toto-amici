// Football-Data: giornata corrente (come ottieni_giornata_corrente di bot_telegram.py). Una sola chiamata, con retry.
import type { Partita } from "../calcolo";
import { richiediConRetry } from "../sheets";
import { partiteRidotte } from "./pubblicazione";

/** La giornata, o null se l'API non risponde (mai 1 di ripiego: il chiamante deve saltare il giro). */
export async function giornataCorrente(chiave: string | undefined, fetchFn: typeof fetch): Promise<number | null> {
  if (!chiave) return null;
  try {
    const r = await richiediConRetry("Football-Data", "https://api.football-data.org/v4/competitions/SA",
      { headers: { "X-Auth-Token": chiave } }, fetchFn);
    const j = (await r.json()) as { currentSeason?: { currentMatchday?: unknown } };
    const g = j.currentSeason?.currentMatchday;
    return typeof g === "number" && g > 0 ? g : null;
  } catch (e) {
    // Solo lo status o il motivo: mai l'URL ne' la chiave.
    const grezzo = e && typeof e === "object" && "status" in e ? String((e as { status: unknown }).status) : e instanceof Error ? /HTTP (\d{3})/.exec(e.message)?.[1] : undefined;
    const motivo = grezzo ? `HTTP ${grezzo}` : e instanceof Error ? e.name : "errore";
    console.error(`giornataCorrente: API non raggiungibile (${motivo}), giro saltato`);
    return null;
  }
}

/**
 * Le partite della giornata (come esegui_calcolo_risultati), ridotte ai soli campi che usa calcolo.ts: nomi squadre, stato, risultato.
 * Se l'API non risponde l'errore sale (il passo fallisce e l'owner viene avvisato): mai un calcolo su partite vuote per un guasto.
 */
export async function partiteGiornata(chiave: string | undefined, giornata: number, fetchFn: typeof fetch): Promise<Partita[]> {
  if (!chiave) throw new Error("FOOTBALL_DATA_KEY mancante");
  const r = await richiediConRetry("Football-Data", `https://api.football-data.org/v4/competitions/SA/matches?matchday=${giornata}`,
    { headers: { "X-Auth-Token": chiave } }, fetchFn);
  const matches = ((await r.json()) as { matches?: unknown }).matches ?? [];
  if (!Array.isArray(matches)) throw new Error("Football-Data: matches non e' una lista");
  const nomi = (s: { name?: unknown; shortName?: unknown } | undefined) => ({ name: s?.name as string, shortName: s?.shortName as string });
  return matches.map((m: Partita) => ({
    homeTeam: nomi(m.homeTeam), awayTeam: nomi(m.awayTeam), status: m.status,
    score: { fullTime: { home: m.score?.fullTime?.home, away: m.score?.fullTime?.away } },
  }));
}

/** Partita ridotta ai campi del promemoria (task_schedula_promemoria): orario UTC, stato, giornata. */
export interface PartitaOggi { utcDate?: unknown; status?: unknown; matchday?: unknown }

/** Le partite di UNA data (AAAA-MM-GG, ora italiana): una sola chiamata, come task_schedula_promemoria. L'errore sale al chiamante. */
export async function partiteDelGiorno(chiave: string | undefined, data: string, fetchFn: typeof fetch): Promise<PartitaOggi[]> {
  if (!chiave) throw new Error("FOOTBALL_DATA_KEY mancante");
  const r = await richiediConRetry("Football-Data", `https://api.football-data.org/v4/competitions/SA/matches?dateFrom=${data}&dateTo=${data}`,
    { headers: { "X-Auth-Token": chiave } }, fetchFn);
  const matches = ((await r.json()) as { matches?: unknown }).matches ?? [];
  if (!Array.isArray(matches)) throw new Error("Football-Data: matches non e' una lista");
  return matches.map((m: PartitaOggi) => ({ utcDate: m.utcDate, status: m.status, matchday: m.matchday }));
}

/** Partita della giornata con l'orario (serve a task_controlla_anomalie_partite): come partiteGiornata, piu' utcDate. */
export interface PartitaConOrario extends Partita { utcDate?: unknown }

export async function partiteGiornataConOrario(chiave: string | undefined, giornata: number, fetchFn: typeof fetch): Promise<PartitaConOrario[]> {
  if (!chiave) throw new Error("FOOTBALL_DATA_KEY mancante");
  const r = await richiediConRetry("Football-Data", `https://api.football-data.org/v4/competitions/SA/matches?matchday=${giornata}`,
    { headers: { "X-Auth-Token": chiave } }, fetchFn);
  const matches = ((await r.json()) as { matches?: unknown }).matches ?? [];
  if (!Array.isArray(matches)) throw new Error("Football-Data: matches non e' una lista");
  const nomi = (s: { name?: unknown; shortName?: unknown } | undefined) => ({ name: s?.name as string, shortName: s?.shortName as string });
  return matches.map((m: PartitaConOrario) => ({ homeTeam: nomi(m.homeTeam), awayTeam: nomi(m.awayTeam), status: m.status, utcDate: m.utcDate }));
}

/** Tutte le partite della stagione, ridotte (come partite_football_data del Python): una chiamata. Lista vuota = errore. */
export async function partiteStagione(chiave: string | undefined, fetchFn: typeof fetch): Promise<Record<string, unknown>[]> {
  if (!chiave) throw new Error("FOOTBALL_DATA_KEY mancante");
  const r = await richiediConRetry("Football-Data", "https://api.football-data.org/v4/competitions/SA/matches",
    { headers: { "X-Auth-Token": chiave } }, fetchFn);
  return partiteRidotte(await r.json());
}
