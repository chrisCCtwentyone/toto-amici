/**
 * Pagina admin (#admin): il Worker fa solo da ponte verso il bot.
 *
 * Regola del progetto: il sito non scrive MAI su Sheets. Qui non si legge e non si scrive
 * niente: la richiesta passa cosi' com'e' al bot (/admin/chi-sono, /admin/correggi), che
 * controlla il link (impronta in KV, 12 ore, admin ancora admin) e applica la correzione
 * con lo stesso codice di /correggi. Il Worker scarta solo cio' che e' chiaramente storto,
 * per non svegliare il bot per niente.
 */
// Il bot vero su Cloudflare: lo si raggiunge col collegamento diretto (env.BOT), questo indirizzo da solo il percorso.
export const URL_BOT = "https://toto-amici-bot-cf.totoamici.workers.dev/";

export const PERCORSI_ADMIN = { "/api/admin/chi-sono": "admin/chi-sono", "/api/admin/correggi": "admin/correggi" } as const;
export type PercorsoAdmin = keyof typeof PERCORSI_ADMIN;
const MAX_CORPO_ADMIN = 2_000;
// Margine largo: il bot su Cloudflare risponde subito, il lavoro lungo lo fa dopo in una catena di passi.
const ATTESA_BOT_MS = 190_000;
const CODICE = /^Bearer [A-Za-z0-9_-]{30,64}$/;

const json = (status: number, corpo: unknown) =>
  new Response(JSON.stringify(corpo), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" },
  });

export async function inoltraAlBot(request: Request, percorso: PercorsoAdmin, chiama: typeof fetch = fetch): Promise<Response> {
  if (request.method !== "POST") return json(405, { errore: "metodo non ammesso" });
  const autorizzazione = request.headers.get("authorization") ?? "";
  if (!CODICE.test(autorizzazione)) {
    return json(401, { errore: "Link non valido o scaduto: scrivi /admin al bot per averne uno nuovo." });
  }
  if (Number(request.headers.get("content-length") ?? 0) > MAX_CORPO_ADMIN) return json(413, { errore: "Richiesta troppo grande." });
  const corpo = await request.text();
  if (corpo.length > MAX_CORPO_ADMIN) return json(413, { errore: "Richiesta troppo grande." });
  try {
    const r = await chiama(URL_BOT + PERCORSI_ADMIN[percorso], {
      method: "POST",
      headers: { authorization: autorizzazione, "content-type": "application/json", "user-agent": "toto-amici-worker-admin/1.0" },
      body: corpo || "{}",
      signal: AbortSignal.timeout(ATTESA_BOT_MS),
    });
    const testo = await r.text();
    try {
      return json(r.status, JSON.parse(testo));
    } catch {
      return json(502, { errore: `Il bot ha risposto in modo inatteso (HTTP ${r.status}): riprova fra un minuto.` });
    }
  } catch {
    return json(502, { errore: "Il bot non risponde: riprova fra un minuto, o usa /correggi." });
  }
}
