// Football-Data: giornata corrente (come ottieni_giornata_corrente di bot_telegram.py). Una sola chiamata, con retry.
import { richiediConRetry } from "../sheets";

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
