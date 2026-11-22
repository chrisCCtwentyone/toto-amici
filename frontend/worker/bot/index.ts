// Bot su Cloudflare, tappa 3, passo 2: SCHELETRO. Il Worker controlla solo il segreto e inoltra al DO.
// Non scrive mai su Sheets ne' su KV, e non imposta mai il webhook di Telegram (lo fa l'utente a mano, solo sul bot di prova).
import type { BotDO } from "./do";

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
  FOOTBALL_DATA_KEY?: string;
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
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === "/telegram") {
      if (req.method !== "POST") return new Response("Non trovato", { status: 404 });
      if (!segretoGiusto(env, req.headers.get("X-Telegram-Bot-Api-Secret-Token"))) {
        return new Response("Vietato", { status: 403 });
      }
      if (Number(req.headers.get("content-length") ?? 0) > MAX_CORPO) return new Response("Troppo grande", { status: 413 });
      // Passo 2: dell'update non si fa niente, si risponde subito 200.
      return new Response("ok");
    }

    // TEMPORANEO (passo 2): misura la CPU del DO. Si toglie dopo la misura. Protetto dallo stesso segreto.
    if (url.pathname === "/prova-do") {
      if (!segretoGiusto(env, req.headers.get("X-Prova-Secret"))) return new Response("Vietato", { status: 403 });
      const ms = Math.min(500, Math.max(0, Number(url.searchParams.get("ms")) || 50));
      const s = stub(env);
      const esito = url.searchParams.get("alarm") ? await s.provaAlarm(ms) : await s.provaCpu(ms);
      return Response.json(esito);
    }

    return new Response("Non trovato", { status: 404 });
  },

  // Il cron sveglia il DO; la logica dei lavori arriva nei passi successivi.
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(stub(env).cron(event.scheduledTime));
  },
};
