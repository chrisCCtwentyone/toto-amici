import { consumaBudget, riduciPartite, validaGiornata } from "./live";
import { leggiConGemini } from "./foto";
import { svegliaBot } from "./sveglia";
import { inoltraAlBot, PERCORSI_ADMIN, type PercorsoAdmin } from "./admin";
import {
  erroriSchedina, improntaPassword, leggiInvio, normalizzaPassword, type Consegna, type GiornataAperta,
} from "./schedina";

interface Env {
  SNAPSHOT: KVNamespace;
  ASSETS: Fetcher;
  /** Collegamento diretto al Worker del bot (wrangler.jsonc, services). */
  BOT: Fetcher;
  /** secret: wrangler secret put FOOTBALL_DATA_KEY (mai nel browser, mai nel repo) */
  FOOTBALL_DATA_KEY?: string;
  /** secret: wrangler secret put GEMINI_API_KEY (lettura della bolletta dalla foto). Senza, la funzione e' spenta. */
  GEMINI_API_KEY?: string;
}

const JSON_HDR = "application/json; charset=utf-8";
// Cache condivisa dei risultati live: il tetto di Football-Data (10 richieste/minuto)
// e' CONDIVISO col bot in produzione, quindi una sola chiamata ogni 120 s per giornata.
const TTL_LIVE_S = 120;
const TTL_LIVE_ERRORE_S = 30; // anche l'errore va in cache: niente raffica di retry su un 429

// Intestazioni di sicurezza anche sulle risposte /api/* (il file public/_headers vale solo per i file statici).
const SICUREZZA = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "cross-origin-resource-policy": "same-origin",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "x-robots-tag": "noindex, nofollow",
};

function risposta(corpo: BodyInit | null, extra: HeadersInit = {}, status = 200): Response {
  return new Response(corpo, {
    status,
    headers: { "content-type": JSON_HDR, ...SICUREZZA, ...extra },
  });
}

/** snapshot / segnale: il corpo di KV passa cosi' com'e', senza JSON.parse (10 ms di CPU). */
async function daKV(env: Env, chiave: "snapshot" | "segnale"): Promise<Response> {
  // cacheTtl 60 = minimo di KV: la lettura resta in cache nel punto di presenza piu' vicino.
  const corpo = await env.SNAPSHOT.get(chiave, { type: "stream", cacheTtl: 60 });
  if (corpo === null) {
    return risposta(JSON.stringify({ errore: `${chiave} non ancora pubblicato` }), { "cache-control": "no-store" }, 404);
  }
  return risposta(corpo, { "cache-control": "public, max-age=60" });
}

// ==========================================
// SCHEDINE DAL SITO (prova dal 31/10/2026, docs/ANALISI-SCHEDINE-SEGRETE.md)
// ==========================================
// Chiavi KV (stesso archivio dello snapshot):
//   giornata_aperta            scritta dal bot a ogni pubblicazione (pubblica_giornata_aperta)
//   password_NOME              {sale, impronta}, scritta dal bot con /password NOME
//   consegna_G<n>_NOME         la schedina, scritta qui; si sovrascrive fino alla scadenza
// Le schedine NON escono da qui prima della scadenza: e' tutto il senso della funzione.

const MAX_CORPO = 8_000;
// Le consegne restano in KV 60 giorni: bastano per la prova e per il prelievo del bot, e la
// stagione dopo non trova le schedine di quella prima sotto la stessa chiave.
const DURATA_CONSEGNA_S = 60 * 24 * 3600;
// Ogni /api/consegne costa 16 letture KV: senza questa memoria ~6.000 richieste esaurirebbero
// le 100.000 letture gratuite del giorno e il sito smetterebbe di caricare (verifica del 31/10,
// problema 8). Si tiene la LETTURA, non la risposta: aperta o chiusa si decide a ogni richiesta.
const MEMORIA_CONSEGNE_MS = 30_000;
const consegneInMemoria = new Map<number, { scade: number; trovate: Consegna[] }>();
const MAX_TENTATIVI = 5;
const BLOCCO_MS = 15 * 60_000;
// ponytail: contatore dei tentativi per isolate e in memoria (niente scritture KV: uno spam di
// password sbagliate brucerebbe le 1.000 scritture/giorno che servono al bot). Se servisse un
// tetto globale: binding Rate Limiting di Workers.
const tentativi = new Map<string, { n: number; fino: number }>();

const NO_STORE = { "cache-control": "no-store" };
const errore = (status: number, testo: string, extra: Record<string, unknown> = {}) =>
  risposta(JSON.stringify({ errore: testo, ...extra }), NO_STORE, status);

async function leggiAperta(env: Env): Promise<GiornataAperta | null> {
  return env.SNAPSHOT.get<GiornataAperta>("giornata_aperta", { type: "json", cacheTtl: 60 });
}

const scaduta = (aperta: GiornataAperta, ora: number) => ora >= Date.parse(aperta.scadenza_il);

/**
 * Controllo password e conteggio dei tentativi sbagliati (5 per nome+IP = 15 minuti di blocco),
 * UNICO per invio e lettura della propria schedina: passare dall'altro endpoint non regala tentativi.
 * null = password giusta; altrimenti la risposta d'errore da restituire.
 */
async function controllaPassword(request: Request, env: Env, giocatore: string, password: string, ora: number): Promise<Response | null> {
  const chiaveTentativi = `${giocatore}|${request.headers.get("cf-connecting-ip") ?? "?"}`;
  const t = tentativi.get(chiaveTentativi);
  if (t && t.n >= MAX_TENTATIVI && t.fino > ora) {
    return errore(429, "Troppi tentativi con la password sbagliata: riprova fra 15 minuti.");
  }
  const credenziali = await env.SNAPSHOT.get<{ sale: string; impronta: string }>(
    `password_${giocatore}`, { type: "json" },
  );
  if (!credenziali) return errore(403, "Non hai ancora una password: chiedila a un admin.");
  const enc = new TextEncoder();
  const calcolata = enc.encode(await improntaPassword(credenziali.sale, normalizzaPassword(password)));
  const attesa = enc.encode(credenziali.impronta);
  if (calcolata.byteLength !== attesa.byteLength || !crypto.subtle.timingSafeEqual(calcolata, attesa)) {
    const n = t && t.fino > ora ? t.n + 1 : 1;
    tentativi.set(chiaveTentativi, { n, fino: ora + BLOCCO_MS });
    return errore(403, "Password sbagliata.");
  }
  tentativi.delete(chiaveTentativi);
  return null;
}

async function leggiCorpoJson(request: Request): Promise<unknown | Response> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_CORPO) return errore(413, "Schedina troppo grande.");
  const testo = await request.text();
  if (testo.length > MAX_CORPO) return errore(413, "Schedina troppo grande.");
  try {
    return JSON.parse(testo);
  } catch {
    return errore(400, "Dati non validi.");
  }
}

/** «Riprendi la mia schedina»: restituisce SOLO la consegna di chi chiede, e solo con la password giusta. */
async function miaSchedina(request: Request, env: Env): Promise<Response> {
  const dati = await leggiCorpoJson(request);
  if (dati instanceof Response) return dati;
  const d = dati as Record<string, unknown> | null;
  if (!d || typeof d.giocatore !== "string" || typeof d.password !== "string" || d.password.length > 100) {
    return errore(400, "Dati non validi.");
  }
  const aperta = await leggiAperta(env);
  if (!aperta) return errore(503, "La giornata non e' ancora disponibile: riprova fra qualche minuto.");
  const ora = Date.now();
  if (scaduta(aperta, ora)) return errore(409, `Tempo scaduto: le schedine della Giornata ${aperta.giornata} sono ormai pubbliche.`);
  if (!aperta.giocatori.includes(d.giocatore)) return errore(400, "Dati non validi.");
  const rifiuto = await controllaPassword(request, env, d.giocatore, d.password, ora);
  if (rifiuto) return rifiuto;
  const consegna = await env.SNAPSHOT.get(`consegna_G${aperta.giornata}_${d.giocatore}`, { type: "text" });
  if (consegna === null) return errore(404, "Non hai ancora consegnato la schedina di questa giornata.");
  return risposta(consegna, NO_STORE);
}

const MAX_FOTO = 1_500_000; // caratteri di base64 (~1,1 MB di JPEG): il client ridimensiona a 1600 px
const MAX_LETTURE = 5;
// ponytail: contatore per isolate e in memoria, non globale (un nuovo isolate riparte da zero): serve a
// frenare l'uso normale, non un abuso. Tetto globale vero: binding Rate Limiting o Durable Object.
const letture = new Map<string, number>();
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const decodifica = (v: string | null) => {
  try {
    return decodeURIComponent(v ?? "");
  } catch {
    return "";
  }
};

/**
 * «Compila dalla foto»: corpo text/plain = password, a capo, base64 del JPEG (mai JSON.parse: 10 ms di CPU).
 * Il nome sta nell'intestazione x-giocatore; la password MAI in un'intestazione, che i log del Worker
 * potrebbero registrare (verifica di conformita' del 05/11/2026, problema 24).
 */
async function leggiFoto(request: Request, env: Env): Promise<Response> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_FOTO + 200) return errore(413, "La foto è troppo grande.");
  const giocatore = decodifica(request.headers.get("x-giocatore"));
  const corpo = await request.text();
  if (corpo.length > MAX_FOTO + 200) return errore(413, "La foto è troppo grande.");
  const aCapo = corpo.indexOf("\n");
  const password = aCapo > 0 ? corpo.slice(0, aCapo) : "";
  const testo = aCapo > 0 ? corpo.slice(aCapo + 1) : "";
  if (!giocatore || !password || password.length > 100) return errore(400, "Dati non validi.");
  const aperta = await leggiAperta(env);
  if (!aperta) return errore(503, "La giornata non e' ancora disponibile: riprova fra qualche minuto.");
  const ora = Date.now();
  if (scaduta(aperta, ora)) return errore(409, `Tempo scaduto: le schedine della Giornata ${aperta.giornata} sono chiuse.`);
  if (!aperta.giocatori.includes(giocatore)) return errore(400, "Dati non validi.");
  const rifiuto = await controllaPassword(request, env, giocatore, password, ora);
  if (rifiuto) return rifiuto;
  if (!env.GEMINI_API_KEY) return errore(503, "Lettura dalla foto non attiva: compila a mano.");

  if (testo.length > MAX_FOTO) return errore(413, "La foto è troppo grande.");
  if (!BASE64.test(testo)) return errore(400, "La foto non è valida.");

  const chiaveLetture = `${aperta.giornata}|${giocatore}`;
  const usate = letture.get(chiaveLetture) ?? 0;
  if (usate >= MAX_LETTURE) return errore(429, "Hai già usato tutte le letture: compila a mano.");
  letture.set(chiaveLetture, usate + 1);

  const esito = await leggiConGemini(testo, aperta, env.GEMINI_API_KEY);
  if (!esito.ok) {
    if (esito.vuota) return errore(422, "Non riesco a leggere la bolletta da questa foto: prova con uno screenshot più nitido o compila a mano.");
    return errore(503, esito.quota ? "Quota dell'IA esaurita: compila a mano." : "IA sovraccarica: compila a mano.");
  }
  const { righe, vincita, non_riconosciute } = esito.lettura;
  return risposta(JSON.stringify({ righe, vincita, non_riconosciute, modello: esito.modello }), NO_STORE);
}

async function riceviSchedina(request: Request, env: Env): Promise<Response> {
  const dati = await leggiCorpoJson(request);
  if (dati instanceof Response) return dati;
  const invio = leggiInvio(dati);
  if (!invio) return errore(400, "Dati non validi.");
  const { schedina, password } = invio;

  const aperta = await leggiAperta(env);
  if (!aperta) return errore(503, "La giornata non e' ancora disponibile: riprova fra qualche minuto.");
  const ora = Date.now();
  if (scaduta(aperta, ora)) return errore(409, `Tempo scaduto: le schedine della Giornata ${aperta.giornata} sono chiuse.`);
  const errori = erroriSchedina(schedina, aperta);
  if (errori.length) return errore(422, "La schedina non e' completa.", { errori });

  const rifiuto = await controllaPassword(request, env, schedina.giocatore, password, ora);
  if (rifiuto) return rifiuto;

  const nomi = new Map(aperta.partite.map((p) => [p.id, `${p.casa}-${p.ospite}`]));
  const consegna: Consegna = {
    ...schedina,
    righe: schedina.righe.map((r) => ({ ...r, partita: nomi.get(r.partita_id) ?? "?" })),
    consegnata_il: new Date(ora).toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
  try {
    await env.SNAPSHOT.put(`consegna_G${aperta.giornata}_${schedina.giocatore}`, JSON.stringify(consegna), {
      expirationTtl: DURATA_CONSEGNA_S,
    });
  } catch {
    return errore(503, "Non sono riuscito a salvare la schedina: riprova fra un minuto. Se non va, mandala a un admin.");
  }
  consegneInMemoria.delete(aperta.giornata);
  return risposta(JSON.stringify({ consegnata_il: consegna.consegnata_il }), NO_STORE);
}

async function consegne(env: Env, giornata: number): Promise<Response> {
  const aperta = await leggiAperta(env);
  if (!aperta) return errore(404, "La giornata non e' ancora disponibile.");
  if (giornata > aperta.giornata) return errore(404, "Giornata non ancora aperta.");
  const chiusa = giornata < aperta.giornata || scaduta(aperta, Date.now());
  const ora = Date.now();
  let trovate = consegneInMemoria.get(giornata);
  if (!trovate || trovate.scade <= ora) {
    // Una lettura per giocatore (16): niente list(), che sul piano gratuito ne ha solo 1.000 al giorno.
    const lette = await Promise.all(
      aperta.giocatori.map((g) => env.SNAPSHOT.get<Consegna>(`consegna_G${giornata}_${g}`, { type: "json" })),
    );
    trovate = { scade: ora + MEMORIA_CONSEGNE_MS, trovate: lette.filter((c): c is Consegna => c !== null) };
    consegneInMemoria.set(giornata, trovate);
  }
  const corpo = chiusa
    ? { giornata, chiusa, schedine: trovate.trovate }
    : { giornata, chiusa, consegnate: trovate.trovate.map(({ giocatore, consegnata_il }) => ({ giocatore, consegnata_il })) };
  return risposta(JSON.stringify(corpo), { "cache-control": chiusa ? "public, max-age=300" : "no-store" });
}

// Secondo livello: memoria dell'isolate. La Cache API non funziona su *.workers.dev,
// questa tiene comunque il limite finche' il Worker resta caldo (best effort).
const memoria = new Map<number, { scade: number; corpo: string }>();

const chiamateUpstream: number[] = [];

async function live(env: Env, ctx: ExecutionContext, giornata: number): Promise<Response> {
  const ora = Date.now();
  const inMemoria = memoria.get(giornata);
  if (inMemoria && inMemoria.scade > ora) {
    return risposta(inMemoria.corpo, { "cache-control": "public, max-age=60" });
  }

  const cache = caches.default;
  const chiaveCache = new Request(`https://cache.toto-amici.internal/live/${giornata}`);
  const trovata = await cache.match(chiaveCache);
  if (trovata) return trovata;

  let corpo: string;
  let ttl = TTL_LIVE_S;
  const fallito = (errore: string) => {
    ttl = TTL_LIVE_ERRORE_S;
    return JSON.stringify({ giornata, partite: [], errore });
  };

  if (!env.FOOTBALL_DATA_KEY) {
    corpo = fallito("chiave Football-Data non configurata");
  } else if (!consumaBudget(chiamateUpstream, ora)) {
    // troppe chiamate in un minuto: meglio un dato scaduto (o vuoto) che bruciare il limite del bot
    corpo = inMemoria?.corpo ?? fallito("troppe richieste, riprova fra poco");
    ttl = TTL_LIVE_ERRORE_S;
  } else {
    try {
      const r = await fetch(
        `https://api.football-data.org/v4/competitions/SA/matches?matchday=${giornata}`,
        { headers: { "X-Auth-Token": env.FOOTBALL_DATA_KEY }, signal: AbortSignal.timeout(8000) },
      );
      corpo = r.ok
        ? JSON.stringify({ giornata, partite: riduciPartite(await r.json()) })
        : fallito(`Football-Data ha risposto ${r.status}`);
    } catch {
      corpo = fallito("Football-Data non raggiungibile");
    }
  }

  memoria.set(giornata, { scade: ora + ttl * 1000, corpo });
  const daSalvare = risposta(corpo, { "cache-control": `public, max-age=${ttl}` });
  ctx.waitUntil(cache.put(chiaveCache, daSalvare.clone()));
  return daSalvare;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);

    if (url.pathname in PERCORSI_ADMIN) {
      // Pagina admin: solo ponte verso il bot, che controlla il link e applica (worker/admin.ts).
      return inoltraAlBot(request, url.pathname as PercorsoAdmin, (i, o) => env.BOT.fetch(i, o));
    }

    if (url.pathname === "/api/schedina") {
      if (request.method !== "POST") {
        return risposta(JSON.stringify({ errore: "metodo non ammesso" }), { allow: "POST" }, 405);
      }
      return riceviSchedina(request, env);
    }

    if (url.pathname === "/api/leggi-foto") {
      if (request.method !== "POST") {
        return risposta(JSON.stringify({ errore: "metodo non ammesso" }), { allow: "POST" }, 405);
      }
      return leggiFoto(request, env);
    }

    if (url.pathname === "/api/mia-schedina") {
      if (request.method !== "POST") {
        return risposta(JSON.stringify({ errore: "metodo non ammesso" }), { allow: "POST" }, 405);
      }
      return miaSchedina(request, env);
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return risposta(JSON.stringify({ errore: "metodo non ammesso" }), { allow: "GET, HEAD" }, 405);
    }

    switch (url.pathname) {
      case "/api/snapshot":
        return daKV(env, "snapshot");
      case "/api/segnale":
        return daKV(env, "segnale");
      case "/api/live": {
        const giornata = validaGiornata(url.searchParams.get("giornata"));
        if (giornata === null) {
          return risposta(JSON.stringify({ errore: "giornata non valida (1-38)" }), { "cache-control": "no-store" }, 400);
        }
        return live(env, ctx, giornata);
      }
      case "/api/giornata-aperta": {
        const corpo = await env.SNAPSHOT.get("giornata_aperta", { type: "stream", cacheTtl: 60 });
        return corpo === null
          ? errore(404, "La giornata non e' ancora disponibile.")
          : risposta(corpo, { "cache-control": "public, max-age=60" });
      }
      case "/api/consegne": {
        const giornata = validaGiornata(url.searchParams.get("giornata"));
        if (giornata === null) return errore(400, "giornata non valida (1-38)");
        return consegne(env, giornata);
      }
      default:
        return risposta(JSON.stringify({ errore: "non trovato" }), {}, 404);
    }
  },

  // Cron Trigger (wrangler.jsonc, ogni 10 minuti): tiene sveglio il bot fuori dalla pausa notturna
  // e lo risveglia alle 07:30. Vedi worker/sveglia.ts.
  async scheduled(controller: ScheduledController, _env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(svegliaBot(new Date(controller.scheduledTime)).then((esito) => console.log(`sveglia: ${esito}`)));
  },
} satisfies ExportedHandler<Env>;
