// Bot su Cloudflare, tappa 3: il Worker controlla solo il segreto, passa il corpo grezzo al DO e risponde subito 200.
// Su Sheets scrive solo in ombra, e solo su una copia (scrittura.ts); mai su KV; non imposta mai il webhook di Telegram (lo fa l'utente a mano, solo sul bot di prova).
import type { BotDO } from "./do";
import type { KVMinimo } from "./kv";
import { lavoriDovuti } from "./lavori";

export { BotDO } from "./do";

export interface Env {
  BOT: DurableObjectNamespace<BotDO>;
  /** Il Worker del sito, solo per leggere /api/consegne. */
  SITO: Fetcher;
  // Segreti: si impostano a parte, mai nel repo.
  TELEGRAM_TOKEN_PROVA?: string;
  TELEGRAM_SECRET?: string;
  /** JSON del service account di SOLA LETTURA (Visualizzatore sul foglio). */
  GOOGLE_SERVICE_ACCOUNT?: string;
  SPREADSHEET_ID?: string;
  /** ID della COPIA del foglio, su cui (e solo su cui) il bot di prova scrive in ombra. Rifiutato se uguale a SPREADSHEET_ID. */
  SPREADSHEET_ID_COPIA?: string;
  FOOTBALL_DATA_KEY?: string;
  /** KV di PROVA (mai quello del sito): ci si scrive solo da kv.ts, che rifiuta un namespace senza il marcatore di prova. */
  KV_PROVA?: KVMinimo;
  /** ID Telegram dell'owner, stesso formato di ADMIN_ID su Render (intero). Solo lui puo' usare il bot di prova. */
  ADMIN_ID?: string;
}

const MAX_CORPO = 1_000_000;
const ISTANZA_UNICA = "bot";

const stub = (env: Env) => env.BOT.get(env.BOT.idFromName(ISTANZA_UNICA));

/** Confronto a tempo costante col segreto; false se il segreto non e' configurato o l'header manca. */
function segretoGiusto(env: Env, ricevuto: string | null): boolean {
  if (!env.TELEGRAM_SECRET || ricevuto === null) return false;
  const enc = new TextEncoder();
  const a = enc.encode(ricevuto);
  const b = enc.encode(env.TELEGRAM_SECRET);
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === "/telegram") {
      if (req.method !== "POST") return new Response("Non trovato", { status: 404 });
      if (!segretoGiusto(env, req.headers.get("X-Telegram-Bot-Api-Secret-Token"))) {
        return new Response("Vietato", { status: 403 });
      }
      if (Number(req.headers.get("content-length") ?? 0) > MAX_CORPO) return new Response("Troppo grande", { status: 413 });
      const corpo = await req.text();
      if (corpo.length > MAX_CORPO) return new Response("Troppo grande", { status: 413 });
      // Il corpo va al DO senza parse; se il DO fallisce l'update e' perso (al piu' una volta). Si risponde subito.
      ctx.waitUntil(stub(env).riceviUpdate(corpo));
      return new Response("ok");
    }

    return new Response("Non trovato", { status: 404 });
  },

  // Il cron e' a */5, ma il DO si sveglia solo se uno slot e' dovuto (tabella in lavori.ts): niente sveglie a vuoto.
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const dovuti = lavoriDovuti(event.scheduledTime);
    if (dovuti.length) ctx.waitUntil(stub(env).cron(event.scheduledTime, dovuti));
  },
};
