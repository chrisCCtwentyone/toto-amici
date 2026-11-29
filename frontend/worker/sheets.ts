// Tappa 2 del bot su Cloudflare: accesso a Google Sheets dal Worker, SOLO LETTURA.
// Non e' importato da index.ts ne' collegato a rotte: il sito pubblicato non cambia.
// Lo scope di default e' spreadsheets.readonly, quindi anche per errore da qui non si puo' scrivere.
// Nessuna funzione di scrittura in questo file: la scrittura in ombra sta in bot/scrittura.ts (scope a parte).
//
// Rifa' in TypeScript quello che fa googleapiclient nel bot: token OAuth del service
// account (JWT RS256 firmato con WebCrypto), `values:batchGet`, e il retry di
// `num_retries=3` (solo rete caduta, 5xx, 408, 429; mai gli altri 4xx).
import type { Cella } from "./calcolo";

export const SCOPE_SOLA_LETTURA = "https://www.googleapis.com/auth/spreadsheets.readonly";
/** Solo per la scrittura in ombra su una copia del foglio (bot/scrittura.ts): mai usato dalle letture. */
export const SCOPE_SCRITTURA = "https://www.googleapis.com/auth/spreadsheets";
const URL_TOKEN = "https://oauth2.googleapis.com/token";
const URL_SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const TENTATIVI_RETRY = 3; // come num_retries=3: 1 chiamata + fino a 3 ripetizioni
const ATTESA_BASE_MS = 500;
const MARGINE_TOKEN_S = 60;
const TIMEOUT_RICHIESTA_MS = 15_000;

/** Gli stessi range di esegui_calcolo_risultati (bot_telegram.py): Giocate!A:I, Classifica, Cassa!A:D, Stato!A:B. */
export const RANGE_CALCOLO = ["Giocate!A:I", "Classifica", "Cassa!A:D", "Stato!A:B"] as const;

export interface AmbienteSheets {
  /** Il JSON intero del service account. */
  GOOGLE_SERVICE_ACCOUNT?: string;
  SPREADSHEET_ID?: string;
}

export interface Credenziali {
  client_email: string;
  private_key: string;
}

export interface FogliCalcolo {
  righeGiocate: Cella[][] | null;
  righeClassifica: Cella[][] | null;
  righeCassa: Cella[][] | null;
  righeStato: Cella[][] | null;
}

type Fetch = typeof fetch;
type Attesa = (ms: number) => Promise<void>;
const attesaVera: Attesa = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Credenziali ---

/** Valida GOOGLE_SERVICE_ACCOUNT e SPREADSHEET_ID. Gli errori non riportano mai il contenuto del segreto. */
export function leggiAmbiente(env: AmbienteSheets): { credenziali: Credenziali; idFoglio: string } {
  if (!env.SPREADSHEET_ID?.trim()) throw new Error("SPREADSHEET_ID mancante");
  if (!env.GOOGLE_SERVICE_ACCOUNT?.trim()) throw new Error("GOOGLE_SERVICE_ACCOUNT mancante");
  let json: unknown;
  try {
    json = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT);
  } catch {
    throw new Error("GOOGLE_SERVICE_ACCOUNT non e' un JSON valido");
  }
  const c = (json ?? {}) as Partial<Credenziali>;
  const mancanti = (["client_email", "private_key"] as const).filter((k) => typeof c[k] !== "string" || !c[k]);
  if (mancanti.length) throw new Error(`GOOGLE_SERVICE_ACCOUNT incompleto: manca ${mancanti.join(", ")}`);
  return { credenziali: { client_email: c.client_email!, private_key: c.private_key! }, idFoglio: env.SPREADSHEET_ID.trim() };
}

// --- JWT RS256 ---

function base64url(dati: ArrayBuffer | string): string {
  const byte = typeof dati === "string" ? new TextEncoder().encode(dati) : new Uint8Array(dati);
  let s = "";
  for (const b of byte) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemInDer(pem: string): ArrayBuffer {
  const corpo = pem.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(corpo);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0)).buffer;
}

/** JWT firmato per lo scambio col token endpoint. `ora` in secondi Unix. */
export async function firmaJwt(cred: Credenziali, ora: number, scope: string = SCOPE_SOLA_LETTURA): Promise<string> {
  let chiave: CryptoKey;
  try {
    chiave = await crypto.subtle.importKey("pkcs8", pemInDer(cred.private_key),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  } catch {
    throw new Error("private_key del service account non leggibile (PEM pkcs8 atteso)");
  }
  const testo = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.` +
    base64url(JSON.stringify({ iss: cred.client_email, scope, aud: URL_TOKEN, iat: ora, exp: ora + 3600 }));
  const firma = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", chiave, new TextEncoder().encode(testo));
  return `${testo}.${base64url(firma)}`;
}

// --- Richieste con retry ---

async function messaggioErrore(r: Response): Promise<string> {
  try {
    const j = (await r.json()) as { error?: { message?: string } | string; error_description?: string };
    const e = j.error;
    return (typeof e === "string" ? `${e} ${j.error_description ?? ""}` : e?.message ?? "").trim().slice(0, 300);
  } catch {
    return "";
  }
}

const ritentabile = (status: number) => status >= 500 || status === 408 || status === 429;

/** Errore HTTP non ritentabile: lo status serve a chi deve reagire (401 = token da rifare). */
export class ErroreHttp extends Error {
  status: number; // niente "readonly status" nel costruttore: Node (type stripping) non lo accetta
  constructor(messaggio: string, status: number) { super(messaggio); this.status = status; }
}

/** Come googleapiclient con num_retries=3: ritenta rete caduta, 5xx, 408, 429 con attesa crescente; gli altri 4xx subito. */
export async function richiediConRetry(
  cosa: string, url: string, init: RequestInit, fetchFn: Fetch = fetch, attesa: Attesa = attesaVera,
): Promise<Response> {
  let ultimo = "";
  for (let n = 0; n <= TENTATIVI_RETRY; n++) {
    if (n > 0) await attesa(ATTESA_BASE_MS * 2 ** (n - 1) * (1 + Math.random()));
    let r: Response;
    try {
      // Un segnale nuovo a ogni tentativo: uno solo, creato fuori dal ciclo, scadrebbe al secondo giro.
      r = await fetchFn(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_RICHIESTA_MS) });
    } catch {
      // Anche il timeout e' un errore di rete ritentabile. Il messaggio di fetch non va riportato: potrebbe contenere l'indirizzo.
      ultimo = "rete non raggiungibile";
      continue;
    }
    if (r.ok) return r;
    const dettaglio = await messaggioErrore(r);
    ultimo = `HTTP ${r.status}${dettaglio ? ` (${dettaglio})` : ""}`;
    if (!ritentabile(r.status)) throw new ErroreHttp(`${cosa}: ${ultimo}`, r.status);
  }
  throw new Error(`${cosa}: ${ultimo} dopo ${TENTATIVI_RETRY + 1} tentativi`);
}

// --- Token (in cache a livello di modulo) ---

let cacheToken: { email: string; token: string; scadeS: number } | null = null;
let inVolo: Promise<string> | null = null; // scambio in corso: richieste concorrenti a cache vuota firmano una volta sola
export const azzeraCacheToken = () => { cacheToken = null; inVolo = null; };

async function scambiaToken(cred: Credenziali, ora: number, fetchFn: Fetch, attesa?: Attesa): Promise<string> {
  const corpo = new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: await firmaJwt(cred, ora) });
  const r = await richiediConRetry("Token Google", URL_TOKEN, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: corpo,
  }, fetchFn, attesa);
  const j = (await r.json()) as { access_token?: unknown; expires_in?: unknown };
  if (typeof j.access_token !== "string" || !j.access_token) throw new Error("Token Google: risposta senza access_token valido");
  const durata = typeof j.expires_in === "number" ? j.expires_in : 3600;
  cacheToken = { email: cred.client_email, token: j.access_token, scadeS: ora + durata };
  return j.access_token;
}

export async function ottieniToken(cred: Credenziali, fetchFn: Fetch = fetch, adessoMs = Date.now(), attesa?: Attesa): Promise<string> {
  const ora = Math.floor(adessoMs / 1000);
  if (cacheToken && cacheToken.email === cred.client_email && cacheToken.scadeS - MARGINE_TOKEN_S > ora) return cacheToken.token;
  inVolo ??= scambiaToken(cred, ora, fetchFn, attesa).finally(() => { inVolo = null; });
  return inVolo;
}

// --- Letture ---

async function chiediSheets(env: AmbienteSheets, cosa: string, percorso: string, fetchFn: Fetch, attesa?: Attesa): Promise<unknown> {
  const { credenziali, idFoglio } = leggiAmbiente(env);
  const url = `${URL_SHEETS}/${encodeURIComponent(idFoglio)}${percorso}`;
  // Su 401 il token e' stato revocato o e' scaduto prima del previsto: si butta la cache e si riprova UNA volta con uno nuovo.
  for (let n = 0; ; n++) {
    const token = await ottieniToken(credenziali, fetchFn, Date.now(), attesa);
    try {
      const r = await richiediConRetry(cosa, url, { headers: { Authorization: `Bearer ${token}` } }, fetchFn, attesa);
      return r.json();
    } catch (e) {
      if (!(e instanceof ErroreHttp) || e.status !== 401) throw e;
      azzeraCacheToken();
      if (n >= 1) throw e;
    }
  }
}

const eMatrice = (v: unknown): v is Cella[][] => Array.isArray(v) && v.every(Array.isArray);

/** Legge la risposta di batchGet sui RANGE_CALCOLO. `values` assente (foglio vuoto) = null, come si aspetta calcolaGiornata. */
export function fogliDaBatchGet(j: { valueRanges?: { values?: unknown }[] }): FogliCalcolo {
  const v = j.valueRanges;
  if (!Array.isArray(v) || v.length !== RANGE_CALCOLO.length) throw new Error("Lettura fogli: risposta di Google inattesa (valueRanges)");
  const valori = (i: number): Cella[][] | null => {
    const x = v[i]?.values;
    if (x === undefined || x === null) return null;
    if (!eMatrice(x)) throw new Error(`Lettura fogli: values di ${RANGE_CALCOLO[i]} non e' una matrice`);
    return x;
  };
  return { righeGiocate: valori(0), righeClassifica: valori(1), righeCassa: valori(2), righeStato: valori(3) };
}

/** Il percorso del batchGet sui RANGE_CALCOLO (dopo l'id del foglio). */
export const PERCORSO_BATCH_CALCOLO = `/values:batchGet?${RANGE_CALCOLO.map((r) => `ranges=${encodeURIComponent(r)}`).join("&")}`;
/** Il percorso dell'anagrafica dei fogli, ridotta a titolo e sheetId. */
export const PERCORSO_ANAGRAFICA = `?fields=${encodeURIComponent("sheets.properties(title,sheetId)")}`;

/** Una sola richiesta per tutti i fogli di calcolaGiornata. */
export async function leggiFogliCalcolo(env: AmbienteSheets, fetchFn: Fetch = fetch, attesa?: Attesa): Promise<FogliCalcolo> {
  return fogliDaBatchGet((await chiediSheets(env, "Lettura fogli", PERCORSO_BATCH_CALCOLO, fetchFn, attesa)) as { valueRanges?: { values?: unknown }[] });
}

type Anagrafica = { sheets?: { properties?: { title?: string; sheetId?: number } }[] };

/** sheetId del foglio Giocate dalla risposta dell'anagrafica. */
export function sheetIdGiocateDa(j: Anagrafica): number {
  const foglio = j.sheets?.find((f) => String(f.properties?.title).toLowerCase() === "giocate");
  if (typeof foglio?.properties?.sheetId !== "number") throw new Error("Foglio Giocate non trovato");
  return foglio.properties.sheetId;
}

/** sheetId del foglio Giocate (serve solo a calcolaGiornata per i colori). Come id_foglio_giocate del bot, ma con `fields` per non scaricare l'anagrafica intera. */
export async function leggiSheetIdGiocate(env: AmbienteSheets, fetchFn: Fetch = fetch, attesa?: Attesa): Promise<number> {
  return sheetIdGiocateDa((await chiediSheets(env, "Lettura anagrafica fogli", PERCORSO_ANAGRAFICA, fetchFn, attesa)) as Anagrafica);
}
