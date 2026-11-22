// Google per il bot: token OAuth tenuto nel DO e lettura piccola di Giocate!A:B. SOLO LETTURA (scope readonly di sheets.ts).
import type { Cella } from "../calcolo";
import { firmaJwt, richiediConRetry, type Credenziali } from "../sheets";

const URL_TOKEN = "https://oauth2.googleapis.com/token";
const URL_FOGLI = "https://sheets.googleapis.com/v4/spreadsheets";

/** Il token si rinnova solo se scade entro 10 minuti (dura 60). */
export const ANTICIPO_RINNOVO_MS = 10 * 60_000;
const MARGINE_UTILIZZO_MS = 60_000;

export interface TokenGoogle {
  valore: string;
  /** Millisecondi Unix. */
  scade: number;
}

type Fetch = typeof fetch;
export type Scambio = () => Promise<TokenGoogle>;

/** Firma il JWT e lo scambia con un access token (la parte costosa: ~8 ms a freddo, ~1 a caldo). */
export async function scambiaTokenGoogle(cred: Credenziali, adessoMs: number, fetchFn: Fetch): Promise<TokenGoogle> {
  const ora = Math.floor(adessoMs / 1000);
  const corpo = new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: await firmaJwt(cred, ora) });
  const r = await richiediConRetry("Token Google", URL_TOKEN, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: corpo,
  }, fetchFn);
  const j = (await r.json()) as { access_token?: unknown; expires_in?: unknown };
  if (typeof j.access_token !== "string" || !j.access_token) throw new Error("Token Google: risposta senza access_token valido");
  const durataS = typeof j.expires_in === "number" ? j.expires_in : 3600;
  return { valore: j.access_token, scade: (ora + durataS) * 1000 };
}

/**
 * Passo `token`: se quello corrente scade fra piu' di 10 minuti lo riusa senza fare niente; altrimenti lo rinnova.
 * Se il rinnovo fallisce e il vecchio vale ancora, si va avanti col vecchio (il guasto non si vede); altrimenti l'errore sale.
 */
export async function assicuraToken(
  corrente: TokenGoogle | null, adessoMs: number, scambia: Scambio,
): Promise<{ token: TokenGoogle; rinnovato: boolean }> {
  if (corrente && corrente.scade - adessoMs > ANTICIPO_RINNOVO_MS) return { token: corrente, rinnovato: false };
  try {
    return { token: await scambia(), rinnovato: true };
  } catch (e) {
    if (corrente && corrente.scade - adessoMs > MARGINE_UTILIZZO_MS) return { token: corrente, rinnovato: false };
    throw e;
  }
}

/** Giocate!A:B come legge status_command (values.get, un solo range). */
export async function leggiGiocateAB(idFoglio: string, token: string, fetchFn: Fetch): Promise<Cella[][]> {
  const url = `${URL_FOGLI}/${encodeURIComponent(idFoglio)}/values/${encodeURIComponent("Giocate!A:B")}`;
  const r = await richiediConRetry("Lettura Giocate", url, { headers: { Authorization: `Bearer ${token}` } }, fetchFn);
  const j = (await r.json()) as { values?: unknown };
  if (j.values === undefined) return [];
  if (!Array.isArray(j.values) || !j.values.every(Array.isArray)) throw new Error("Lettura Giocate: values non e' una matrice");
  return j.values as Cella[][];
}
