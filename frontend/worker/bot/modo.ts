// PROVA o VERO: un solo interruttore, spento di default. Si accende solo con MODO_VERO="si" in wrangler.bot.vero.jsonc
// (il passaggio della tappa 6): da li' il bot scrive sul foglio vero e sul KV vero, parla col token vero a tutti gli admin,
// senza il prefisso "[PROVA] ". Il Worker di prova (wrangler.bot.jsonc) non lo ha mai: per costruzione resta in prova.
import { impostaDestinatariTutti } from "./telegram";

export const modoVero = (env: { MODO_VERO?: string }): boolean => env.MODO_VERO === "si";

let attivo = false;

/** Una volta sola, all'avvio del DO: fissa il modo (per prefisso e KV) e a chi vanno gli avvisi automatici. */
export function impostaModo(env: { MODO_VERO?: string }, adminIds: readonly number[]): void {
  attivo = modoVero(env);
  impostaDestinatariTutti(attivo ? adminIds : []);
}

export const eModoVero = (): boolean => attivo;

/** Il prefisso dei messaggi: in prova "[PROVA] ", dal passaggio niente. */
export const prefisso = (): string => (attivo ? "" : "[PROVA] ");

/** Il token di Telegram del modo in corso: quello di prova, o quello vero dopo il passaggio. */
export const tokenTelegramDi = (env: { MODO_VERO?: string; TELEGRAM_TOKEN?: string; TELEGRAM_TOKEN_PROVA?: string }): string | undefined =>
  modoVero(env) ? env.TELEGRAM_TOKEN : env.TELEGRAM_TOKEN_PROVA;

/** Si puo' scrivere sul foglio? In prova solo con la copia configurata; in vero con il foglio vero. */
export const scritturaAttiva = (env: { MODO_VERO?: string; SPREADSHEET_ID?: string; SPREADSHEET_ID_COPIA?: string }): boolean =>
  Boolean((modoVero(env) ? env.SPREADSHEET_ID : env.SPREADSHEET_ID_COPIA)?.trim());
