// Google per il bot: token OAuth tenuto nel DO e letture. Questo file non scrive mai (le scritture sono in scrittura.ts).
import type { Cella } from "../calcolo";
import {
  firmaJwt, fogliDaBatchGet, PERCORSO_ANAGRAFICA, PERCORSO_BATCH_CALCOLO, richiediConRetry, sheetIdGiocateDa,
  type Credenziali, type FogliCalcolo,
} from "../sheets";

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
export async function scambiaTokenGoogle(cred: Credenziali, adessoMs: number, fetchFn: Fetch, scope?: string): Promise<TokenGoogle> {
  const ora = Math.floor(adessoMs / 1000);
  const corpo = new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: await firmaJwt(cred, ora, scope) });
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

async function getConToken(idFoglio: string, token: string, cosa: string, percorso: string, fetchFn: Fetch): Promise<unknown> {
  const r = await richiediConRetry(cosa, `${URL_FOGLI}/${encodeURIComponent(idFoglio)}${percorso}`, { headers: { Authorization: `Bearer ${token}` } }, fetchFn);
  return r.json();
}

/** Giocate, Classifica, Cassa e Stato in un batchGet (stessi range di esegui_calcolo_risultati), col token del DO. Solo GET. */
export async function leggiFogliCalcoloConToken(idFoglio: string, token: string, fetchFn: Fetch): Promise<FogliCalcolo> {
  return fogliDaBatchGet((await getConToken(idFoglio, token, "Lettura fogli", PERCORSO_BATCH_CALCOLO, fetchFn)) as { valueRanges?: { values?: unknown }[] });
}

/** sheetId del foglio Giocate, col token del DO. */
export async function leggiSheetIdGiocateConToken(idFoglio: string, token: string, fetchFn: Fetch): Promise<number> {
  return sheetIdGiocateDa((await getConToken(idFoglio, token, "Lettura anagrafica fogli", PERCORSO_ANAGRAFICA, fetchFn)) as Parameters<typeof sheetIdGiocateDa>[0]);
}

/** Giocate!A:G (partita in C, esito in G) come task_controlla_anomalie_partite. Solo GET. */
export async function leggiGiocateAG(idFoglio: string, token: string, fetchFn: Fetch): Promise<Cella[][]> {
  const url = `${URL_FOGLI}/${encodeURIComponent(idFoglio)}/values/${encodeURIComponent("Giocate!A:G")}`;
  const r = await richiediConRetry("Lettura Giocate", url, { headers: { Authorization: `Bearer ${token}` } }, fetchFn);
  const j = (await r.json()) as { values?: unknown };
  if (j.values === undefined) return [];
  if (!Array.isArray(j.values) || !j.values.every(Array.isArray)) throw new Error("Lettura Giocate: values non e' una matrice");
  return j.values as Cella[][];
}

/** Giocate!A:H (fino alla vincita in H) per l'importazione delle schedine del sito. Solo GET; solleva se la risposta e' strana. */
export async function leggiGiocateAH(idFoglio: string, token: string, fetchFn: Fetch): Promise<Cella[][]> {
  const j = (await getConToken(idFoglio, token, "Lettura Giocate", `/values/${encodeURIComponent("Giocate!A:H")}`, fetchFn)) as { values?: unknown };
  if (j.values === undefined) return [];
  if (!Array.isArray(j.values) || !j.values.every(Array.isArray)) throw new Error("Lettura Giocate: values non e' una matrice");
  return j.values as Cella[][];
}

/** Stato!A:B che SOLLEVA se non risponde: serve a chi lo riscrive, perche' con [] inventato si cancellerebbero le altre chiavi (R20). */
export async function leggiStatoAbSollevando(idFoglio: string, token: string, fetchFn: Fetch): Promise<Cella[][]> {
  const j = (await getConToken(idFoglio, token, "Lettura Stato", `/values/${encodeURIComponent("Stato!A:B")}`, fetchFn)) as { values?: unknown };
  if (j.values === undefined) return [];
  if (!Array.isArray(j.values) || !j.values.every(Array.isArray)) throw new Error("Lettura Stato: values non e' una matrice");
  return j.values as Cella[][];
}

const PERCORSO_BATCH_BACKUP =`/values:batchGet?${["Giocate!A:I", "Classifica", "Cassa!A:D"].map((r) => `ranges=${encodeURIComponent(r)}`).join("&")}`;

/** I tre fogli del backup (stessi range di task_backup_periodico), col token del DO. Solo GET; un foglio senza `values` e' []. */
export async function leggiFogliBackupConToken(idFoglio: string, token: string, fetchFn: Fetch): Promise<{ giocate: Cella[][]; classifica: Cella[][]; cassa: Cella[][] }> {
  const j = (await getConToken(idFoglio, token, "Lettura fogli backup", PERCORSO_BATCH_BACKUP, fetchFn)) as { valueRanges?: { values?: unknown }[] };
  const v = j.valueRanges;
  if (!Array.isArray(v) || v.length !== 3) throw new Error("Lettura fogli backup: risposta di Google inattesa (valueRanges)");
  const valori = (i: number): Cella[][] => {
    const x = v[i]?.values;
    if (x === undefined || x === null) return [];
    if (!Array.isArray(x) || !x.every(Array.isArray)) throw new Error("Lettura fogli backup: values non e' una matrice");
    return x as Cella[][];
  };
  return { giocate: valori(0), classifica: valori(1), cassa: valori(2) };
}

/** Foglio Stato (A:B), solo GET. Non solleva mai (R20): se Sheets non risponde o la risposta e' strana, [] e il chiamante usa il predefinito. */
export async function leggiStatoAB(idFoglio: string, token: string, fetchFn: Fetch): Promise<Cella[][]> {
  try {
    const j = (await getConToken(idFoglio, token, "Lettura Stato", `/values/${encodeURIComponent("Stato!A:B")}`, fetchFn)) as { values?: unknown };
    return Array.isArray(j.values) && j.values.every(Array.isArray) ? (j.values as Cella[][]) : [];
  } catch (e) {
    console.error("BotDO: foglio Stato non letto, uso il predefinito");
    return [];
  }
}
