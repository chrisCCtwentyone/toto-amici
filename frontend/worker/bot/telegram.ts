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

/**
 * Invia in Markdown; se Telegram rifiuta il testo (400, "can't parse entities") lo rimanda tal quale senza parse_mode.
 * Il testo non scritto da noi va passato prima da escapeMarkdown (calcolo.ts).
 */
export async function inviaMessaggio(token: string, chatId: number, testo: string, fetchFn: Fetch, tastiera?: Tastiera): Promise<void> {
  const base = { chat_id: chatId, text: testo, ...(tastiera ? { reply_markup: { inline_keyboard: tastiera } } : {}) };
  try {
    await chiama(token, "sendMessage", { ...base, parse_mode: "Markdown" }, fetchFn);
  } catch (e) {
    if (!(e instanceof ErroreHttp) || e.status !== 400) throw e;
    await chiama(token, "sendMessage", base, fetchFn);
  }
}

/** Toglie il cerchietto di attesa dal bottone, con un testo breve (max 200 caratteri). */
export async function rispondiCallback(token: string, idCallback: string, testo: string, fetchFn: Fetch): Promise<void> {
  await chiama(token, "answerCallbackQuery", { callback_query_id: idCallback, text: testo }, fetchFn);
}
