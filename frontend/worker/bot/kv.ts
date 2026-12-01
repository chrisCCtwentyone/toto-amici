// Unico file del bot che tocca un KV (tappa 4, blocco 1). Il KV e' un namespace di PROVA, mai quello vero del sito.
// Il binding non dice il proprio ID, quindi la guardia e' doppia:
//  1. wrangler.bot.jsonc: un test (bot-protezioni.test.ts) vieta l'ID del KV vero;
//  2. a runtime: si scrive solo in un namespace che porta il marcatore `MARCATORE_PROVA`. Un namespace vuoto lo riceve alla prima
//     scrittura; uno che ha gia' dati (come il vero: snapshot, segnale, password_*) ma non il marcatore viene RIFIUTATO.

import { eModoVero } from "./modo";

export const CHIAVE_MARCATORE = "__kv_di_prova__";
const CHIAVI_DEL_SITO = ["snapshot", "segnale", "giornata_aperta"] as const;

/** Il minimo che serve del binding KV (tipo strutturale: i test passano una Map). */
export interface KVMinimo {
  get(chiave: string): Promise<string | null>;
  put(chiave: string, valore: string, opzioni?: { expirationTtl?: number }): Promise<void>;
}

/** Il KV di prova pronto alla scrittura, o un errore leggibile. */
export async function kvDiProvaSicuro(kv: KVMinimo | undefined): Promise<KVMinimo> {
  if (!kv) throw new Error("KV non configurato (binding KV_BOT assente nella config del bot)");
  if (eModoVero()) return kv; // dopo il passaggio KV_BOT e' proprio il KV vero del sito: niente marcatore
  if ((await kv.get(CHIAVE_MARCATORE)) !== null) return kv;
  for (const chiave of CHIAVI_DEL_SITO) {
    if ((await kv.get(chiave)) !== null) throw new Error(`KV rifiutato: contiene "${chiave}" ma non il marcatore di prova (e' il KV vero?)`);
  }
  await kv.put(CHIAVE_MARCATORE, "1");
  return kv;
}
