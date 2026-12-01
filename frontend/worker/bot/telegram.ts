// Telegram, solo invio: sendMessage (Markdown con ripiego senza parse_mode, R14) e answerCallbackQuery.
// Il token sta nell'URL: nessun messaggio di errore o log lo riporta (richiediConRetry non scrive mai l'URL).
import { ErroreHttp, richiediConRetry } from "../sheets";

type Fetch = typeof fetch;
export type Tastiera = { text: string; callback_data: string }[][];

async function chiama(token: string, metodo: string, corpo: unknown, fetchFn: Fetch): Promise<void> {
  await richiediConRetry(`Telegram ${metodo}`, `https://api.telegram.org/bot${token}/${metodo}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(corpo),
  }, fetchFn);
}

/** Markdown; se Telegram rifiuta il testo (400, "can't parse entities") lo rimanda tal quale senza parse_mode. */
async function conRipiego(token: string, metodo: string, base: Record<string, unknown>, fetchFn: Fetch): Promise<void> {
  try {
    await chiama(token, metodo, { ...base, parse_mode: "Markdown" }, fetchFn);
  } catch (e) {
    if (!(e instanceof ErroreHttp) || e.status !== 400) throw e;
    await chiama(token, metodo, base, fetchFn);
  }
}

/** Chat "speciale": il messaggio va a tutti gli admin (avvisi automatici dopo il passaggio, come avvisa_admin del bot Python). */
export const TUTTI_GLI_ADMIN = -1;
let tuttiGliAdmin: readonly number[] = [];
export function impostaDestinatariTutti(ids: readonly number[]): void {
  tuttiGliAdmin = ids;
}

/** Manda a una chat, o a ciascun admin se la chat e' TUTTI_GLI_ADMIN: un 403 di uno non ferma gli altri; solo se non ne raggiunge nessuno solleva. */
async function perOgniChat(chatId: number, invia: (chat: number) => Promise<void>): Promise<void> {
  if (chatId !== TUTTI_GLI_ADMIN) return invia(chatId);
  let riusciti = 0;
  let ultimo: unknown;
  for (const chat of tuttiGliAdmin) {
    try {
      await invia(chat);
      riusciti++;
    } catch (e) {
      ultimo = e;
      console.error("Telegram: invio a un admin non riuscito");
    }
  }
  if (!riusciti) throw ultimo ?? new Error("nessun admin a cui mandare il messaggio");
}

const conTastiera = (tastiera?: Tastiera) => (tastiera ? { reply_markup: { inline_keyboard: tastiera } } : {});

/** Il testo non scritto da noi va passato prima da escapeMarkdown (calcolo.ts). */
export async function inviaMessaggio(token: string, chatId: number, testo: string, fetchFn: Fetch, tastiera?: Tastiera): Promise<void> {
  await perOgniChat(chatId, (chat) => conRipiego(token, "sendMessage", { chat_id: chat, text: testo, ...conTastiera(tastiera) }, fetchFn));
}

/** editMessageText come query.edit_message_text: senza tastiera, quella vecchia sparisce. */
export async function modificaMessaggio(token: string, chatId: number, idMessaggio: number, testo: string, fetchFn: Fetch, tastiera?: Tastiera): Promise<void> {
  await conRipiego(token, "editMessageText", { chat_id: chatId, message_id: idMessaggio, text: testo, ...conTastiera(tastiera) }, fetchFn);
}

/** Toglie il cerchietto di attesa dal bottone; il testo breve (max 200 caratteri) e' facoltativo, come query.answer(). */
export async function rispondiCallback(token: string, idCallback: string, testo: string | undefined, fetchFn: Fetch): Promise<void> {
  await chiama(token, "answerCallbackQuery", { callback_query_id: idCallback, ...(testo ? { text: testo } : {}) }, fetchFn);
}

/** Testo semplice con la tastiera fissa sotto la chat (resta finche' non la si toglie): un tocco manda il testo del bottone. */
export async function inviaConTastieraFissa(token: string, chatId: number, testo: string, tasti: { text: string }[][], fetchFn: Fetch): Promise<void> {
  await perOgniChat(chatId, (chat) => chiama(token, "sendMessage", { chat_id: chat, text: testo, reply_markup: { keyboard: tasti, resize_keyboard: true, is_persistent: true } }, fetchFn));
}

/** editMessageText senza parse_mode: il riepilogo della lettura IA ha underscore (OVER_2.5) che il Markdown romperebbe. */
export async function modificaMessaggioSenzaFormato(token: string, chatId: number, idMessaggio: number, testo: string, fetchFn: Fetch, tastiera?: Tastiera): Promise<void> {
  await chiama(token, "editMessageText", { chat_id: chatId, message_id: idMessaggio, text: testo, ...conTastiera(tastiera) }, fetchFn);
}

const MAX_FOTO_BYTE = 8_000_000;

/** Scarica una foto da Telegram (getFile + file). Il token sta negli URL: nessun errore o log lo riporta. */
export async function scaricaFile(token: string, fileId: string, fetchFn: Fetch): Promise<Uint8Array> {
  const info = await richiediConRetry("Telegram getFile", `https://api.telegram.org/bot${token}/getFile`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ file_id: fileId }),
  }, fetchFn);
  const percorso = ((await info.json()) as { result?: { file_path?: string } }).result?.file_path;
  if (!percorso) throw new Error("Telegram non ha dato il file");
  const r = await richiediConRetry("Telegram file", `https://api.telegram.org/file/bot${token}/${percorso}`, { method: "GET" }, fetchFn);
  const byte = new Uint8Array(await r.arrayBuffer());
  if (byte.length === 0 || byte.length > MAX_FOTO_BYTE) throw new Error("foto vuota o troppo grande");
  return byte;
}

/** Testo senza parse_mode: per il riepilogo, dove gli asterischi devono restare letterali (come avvisa_admin(..., parse_mode=None)). */
export async function inviaMessaggioSenzaFormato(token: string, chatId: number, testo: string, fetchFn: Fetch, tastiera?: Tastiera): Promise<void> {
  await perOgniChat(chatId, (chat) => chiama(token, "sendMessage", { chat_id: chat, text: testo, ...conTastiera(tastiera) }, fetchFn));
}

async function chiamaDocumento(token: string, chatId: number, nomeFile: string, contenuto: string, didascalia: string, formato: boolean, fetchFn: Fetch): Promise<void> {
  // Il FormData si ricrea a ogni chiamata a chiamaDocumento (primo invio e ripiego senza parse_mode); i tentativi di
  // richiediConRetry dentro la stessa chiamata riusano lo stesso corpo (Blob e FormData si possono rileggere).
  const f = new FormData();
  f.append("chat_id", String(chatId));
  f.append("caption", didascalia);
  if (formato) f.append("parse_mode", "Markdown");
  f.append("document", new Blob([contenuto], { type: "application/json" }), nomeFile);
  await richiediConRetry("Telegram sendDocument", `https://api.telegram.org/bot${token}/sendDocument`, { method: "POST", body: f }, fetchFn);
}

/** sendDocument multipart. Didascalia in Markdown; se Telegram la rifiuta (400) la rimanda senza parse_mode. */
export async function inviaDocumento(token: string, chatId: number, nomeFile: string, contenuto: string, didascalia: string, fetchFn: Fetch): Promise<void> {
  await perOgniChat(chatId, async (chat) => {
    try {
      await chiamaDocumento(token, chat, nomeFile, contenuto, didascalia, true, fetchFn);
    } catch (e) {
      if (!(e instanceof ErroreHttp) || e.status !== 400) throw e;
      await chiamaDocumento(token, chat, nomeFile, contenuto, didascalia, false, fetchFn);
    }
  });
}
