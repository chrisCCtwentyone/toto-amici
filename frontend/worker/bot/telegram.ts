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

const conTastiera = (tastiera?: Tastiera) => (tastiera ? { reply_markup: { inline_keyboard: tastiera } } : {});

/** Il testo non scritto da noi va passato prima da escapeMarkdown (calcolo.ts). */
export async function inviaMessaggio(token: string, chatId: number, testo: string, fetchFn: Fetch, tastiera?: Tastiera): Promise<void> {
  await conRipiego(token, "sendMessage", { chat_id: chatId, text: testo, ...conTastiera(tastiera) }, fetchFn);
}

/** editMessageText come query.edit_message_text: senza tastiera, quella vecchia sparisce. */
export async function modificaMessaggio(token: string, chatId: number, idMessaggio: number, testo: string, fetchFn: Fetch, tastiera?: Tastiera): Promise<void> {
  await conRipiego(token, "editMessageText", { chat_id: chatId, message_id: idMessaggio, text: testo, ...conTastiera(tastiera) }, fetchFn);
}

/** Toglie il cerchietto di attesa dal bottone; il testo breve (max 200 caratteri) e' facoltativo, come query.answer(). */
export async function rispondiCallback(token: string, idCallback: string, testo: string | undefined, fetchFn: Fetch): Promise<void> {
  await chiama(token, "answerCallbackQuery", { callback_query_id: idCallback, ...(testo ? { text: testo } : {}) }, fetchFn);
}

/** Testo senza parse_mode: per il riepilogo, dove gli asterischi devono restare letterali (come avvisa_admin(..., parse_mode=None)). */
export async function inviaMessaggioSenzaFormato(token: string, chatId: number, testo: string, fetchFn: Fetch): Promise<void> {
  await chiama(token, "sendMessage", { chat_id: chatId, text: testo }, fetchFn);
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
  try {
    await chiamaDocumento(token, chatId, nomeFile, contenuto, didascalia, true, fetchFn);
  } catch (e) {
    if (!(e instanceof ErroreHttp) || e.status !== 400) throw e;
    await chiamaDocumento(token, chatId, nomeFile, contenuto, didascalia, false, fetchFn);
  }
}
