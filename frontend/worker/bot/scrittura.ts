// Scrittura in ombra (tappa 3 del piano di sostituzione): il bot nuovo scrive il risultato del calcolo SOLO su una COPIA del foglio.
// Rifa' le quattro scritture di esegui_calcolo_risultati (bot_telegram.py): Giocate G/I, colori della colonna G, Classifica!A1, Cassa!A:D,
// tutte USER_ENTERED come nel Python. Questo e' l'unico file del bot che scrive su Sheets.
//
// Guardia a livello di codice: `idCopiaSicuro` rifiuta se l'ID della copia manca o coincide con SPREADSHEET_ID (il foglio vero);
// le funzioni di scrittura prendono solo l'ID che esce da li', mai un ID qualunque. In piu' il service account e' Visualizzatore
// sul foglio vero: anche se la guardia sbagliasse, Google rifiuterebbe.
import type { Cella, EsitoCalcolo } from "../calcolo";
import { richiediConRetry } from "../sheets";
import { modoVero } from "./modo";

const URL_FOGLI = "https://sheets.googleapis.com/v4/spreadsheets";
type Fetch = typeof fetch;

/** ID di un foglio su cui e' permesso scrivere: nasce solo da `idCopiaSicuro`. */
export type IdCopia = string & { readonly __copia: true };

/** L'ID della copia, o un errore se manca o se e' (anche solo spazi a parte) quello del foglio vero. */
export function idCopiaSicuro(env: { MODO_VERO?: string; SPREADSHEET_ID?: string; SPREADSHEET_ID_COPIA?: string }): IdCopia {
  if (modoVero(env)) {
    // Dopo il passaggio (wrangler.bot.vero.jsonc) si scrive sul foglio vero: e' il bot che sostituisce quello di Render.
    const vero = env.SPREADSHEET_ID?.trim();
    if (!vero) throw new Error("SPREADSHEET_ID mancante: scrittura rifiutata");
    return vero as IdCopia;
  }
  const copia = env.SPREADSHEET_ID_COPIA?.trim();
  if (!copia) throw new Error("SPREADSHEET_ID_COPIA mancante: scrittura in ombra non eseguita");
  const vero = env.SPREADSHEET_ID?.trim();
  if (!vero) throw new Error("SPREADSHEET_ID mancante: non posso verificare che la copia sia diversa dal foglio vero");
  if (copia === vero) throw new Error("SPREADSHEET_ID_COPIA e' uguale al foglio vero: scrittura rifiutata");
  return copia as IdCopia;
}

async function invia(cosa: string, id: IdCopia, percorso: string, metodo: "POST" | "PUT", corpo: unknown, token: string, fetchFn: Fetch): Promise<void> {
  await richiediConRetry(cosa, `${URL_FOGLI}/${encodeURIComponent(id)}${percorso}`, {
    method: metodo,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(corpo),
  }, fetchFn);
}

/** Importazione schedine del sito: UN solo append su Giocate (come scrivi_su_sheets_con_regole), USER_ENTERED. */
export async function appendGiocateSuCopia(id: IdCopia, righe: Cella[][], token: string, fetchFn: Fetch): Promise<void> {
  await invia("Scrittura schedine", id, `/values/${encodeURIComponent("Giocate!A:I")}:append?valueInputOption=USER_ENTERED`, "POST", { values: righe }, token, fetchFn);
}

/** /correggi NOME N quota X su una schedina gia' nel foglio: SOLO la cella F della riga (come il Python), USER_ENTERED. */
export async function scriviQuotaSuCopia(id: IdCopia, numeroRiga: number, quota: string, token: string, fetchFn: Fetch): Promise<void> {
  await invia("Scrittura quota", id, `/values/${encodeURIComponent(`Giocate!F${numeroRiga}`)}?valueInputOption=USER_ENTERED`, "PUT", { values: [[quota]] }, token, fetchFn);
}

/** Foglio Stato riscritto in A1, RAW come scrivi_stato. */
export async function scriviStatoSuCopia(id: IdCopia, valori: Cella[][], token: string, fetchFn: Fetch): Promise<void> {
  await invia("Scrittura Stato", id, `/values/${encodeURIComponent("Stato!A1")}?valueInputOption=RAW`, "PUT", { values: valori }, token, fetchFn);
}

/** La copia e' di giorni fa e il foglio vero cresce: se la scheda Giocate della copia ha meno righe di quelle da scrivere, la allunga (appendDimension). */
async function allungaGiocateSeServe(id: IdCopia, celle: EsitoDaScrivere["celle"], token: string, fetchFn: Fetch): Promise<void> {
  const servono = Math.max(0, ...celle.map((c) => Number(/(\d+)$/.exec(c.range)?.[1] ?? 0)));
  const r = await richiediConRetry("Lettura dimensioni copia", `${URL_FOGLI}/${encodeURIComponent(id)}?fields=sheets(properties(sheetId,title,gridProperties(rowCount)))`,
    { headers: { Authorization: `Bearer ${token}` } }, fetchFn);
  const g = ((await r.json()) as { sheets?: { properties?: { sheetId: number; title: string; gridProperties?: { rowCount?: number } } }[] }).sheets
    ?.find((x) => x.properties?.title === "Giocate")?.properties;
  const ha = g?.gridProperties?.rowCount ?? Infinity;
  if (g && ha < servono) {
    await invia("Allungamento Giocate", id, ":batchUpdate", "POST", { requests: [{ appendDimension: { sheetId: g.sheetId, dimension: "ROWS", length: servono - ha } }] }, token, fetchFn);
  }
}

export type EsitoDaScrivere =Pick<EsitoCalcolo, "celle" | "stili" | "classifica" | "cassaNuove">;

/** Le scritture di esegui_calcolo_risultati, nello stesso ordine: Giocate (valori poi colori), Classifica, Cassa. */
export async function scriviEsitoSuCopia(id: IdCopia, esito: EsitoDaScrivere, token: string, fetchFn: Fetch): Promise<void> {
  if (esito.celle.length) {
    await allungaGiocateSeServe(id, esito.celle, token, fetchFn);
    await invia("Scrittura Giocate", id, "/values:batchUpdate", "POST", { valueInputOption: "USER_ENTERED", data: esito.celle }, token, fetchFn);
    await invia("Scrittura colori Giocate", id, ":batchUpdate", "POST", { requests: esito.stili }, token, fetchFn);
  }
  if (esito.classifica) {
    await invia("Scrittura Classifica", id, `/values/${encodeURIComponent("Classifica!A1")}?valueInputOption=USER_ENTERED`, "PUT", { values: esito.classifica }, token, fetchFn);
  }
  if (esito.cassaNuove.length) {
    await invia("Scrittura Cassa", id, `/values/${encodeURIComponent("Cassa!A:D")}:append?valueInputOption=USER_ENTERED`, "POST", { values: esito.cassaNuove satisfies Cella[][] }, token, fetchFn);
  }
}
