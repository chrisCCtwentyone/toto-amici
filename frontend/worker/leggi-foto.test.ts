import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "./index";
import { filtraLettura, MODELLI_GEMINI } from "./foto";
import { improntaPassword } from "./schedina";

beforeAll(() => {
  (crypto.subtle as unknown as Record<string, unknown>).timingSafeEqual = (a: Uint8Array, b: Uint8Array) =>
    Buffer.from(a).equals(Buffer.from(b));
});
afterEach(() => vi.unstubAllGlobals());

const futura = new Date(Date.now() + 3600_000).toISOString();
const aperta = (scadenza_il = futura) => ({
  giornata: 9, scadenza_il, giocatori: ["ANNA", "BRUNO", "CARLA", "DARIO", "ELIA", "FABIO"],
  partite: Array.from({ length: 10 }, (_, i) => ({ id: i + 1, casa: `C${i}`, ospite: `O${i}`, inizio_il: scadenza_il })),
});
async function ambiente(scadenza = futura, chiave: string | null = "chiave-finta") {
  const kv = new Map<string, unknown>([["giornata_aperta", aperta(scadenza)]]);
  for (const n of aperta().giocatori) kv.set(`password_${n}`, { sale: "s", impronta: await improntaPassword("s", "pippo-1") });
  const SNAPSHOT = { get: async (k: string) => kv.get(k) ?? null, put: async () => {} };
  return { SNAPSHOT, ASSETS: {}, GEMINI_API_KEY: chiave ?? undefined } as never;
}

let n = 100;
const FOTO = "QUJD".repeat(50);
const chiama = (env: never, o: { giocatore?: string; password?: string; corpo?: string } = {}) =>
  worker.fetch(
    new Request("https://x.test/api/leggi-foto", {
      method: "POST",
      headers: { "content-type": "text/plain", "cf-connecting-ip": `10.1.0.${++n}`, "x-giocatore": o.giocatore ?? "ANNA" },
      // la password e' la prima riga del corpo, mai un'intestazione
      body: `${o.password ?? "pippo-1"}\n${o.corpo ?? FOTO}`,
    }),
    env, {} as never,
  );

const risposta = (obj: unknown) => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }] });
const buona = risposta({
  vincita_potenziale: "1.674,56",
  righe: [{ partita_id: 1, pronostico: "1+OVER_2.5", quota: "3,75" }, { partita_id: 2, pronostico: "x2", quota: "1.5" }],
});
const stubFetch = (...passi: (Response | Error)[]) => {
  const f = vi.fn(async () => {
    const p = passi.shift()!;
    if (p instanceof Error) throw p;
    return p;
  });
  vi.stubGlobal("fetch", f);
  return f;
};
const ok = (o: unknown) => new Response(JSON.stringify(o), { status: 200 });

describe("POST /api/leggi-foto", () => {
  it("password sbagliata: 403 e Gemini non viene chiamato", async () => {
    const f = stubFetch();
    expect((await chiama(await ambiente(), { password: "no" })).status).toBe(403);
    expect(f).not.toHaveBeenCalled();
  });
  it("scaduta: 409, Gemini non chiamato", async () => {
    const f = stubFetch();
    expect((await chiama(await ambiente(new Date(Date.now() - 1000).toISOString()))).status).toBe(409);
    expect(f).not.toHaveBeenCalled();
  });
  it("chiave mancante: 503 senza chiamare nessuno", async () => {
    const f = stubFetch();
    const r = await chiama(await ambiente(futura, null));
    expect(r.status).toBe(503);
    expect(JSON.stringify(await r.json())).toContain("compila a mano");
    expect(f).not.toHaveBeenCalled();
  });
  it("corpo troppo grande: 413; non base64: 400", async () => {
    const env = await ambiente();
    stubFetch();
    expect((await chiama(env, { corpo: "A".repeat(1_500_001) })).status).toBe(413);
    expect((await chiama(env, { corpo: "data:image/jpeg;base64,AAAA" })).status).toBe(400);
    expect((await chiama(env, { corpo: "" })).status).toBe(400);
  });
  it("lettura buona: righe pulite, vincita, no-store, chiave solo nell'intestazione", async () => {
    const f = stubFetch(ok(buona));
    const r = await chiama(await ambiente(), { giocatore: "FABIO" });
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(await r.json()).toEqual({
      righe: [{ partita_id: 1, pronostico: "1+OVER_2.5", quota: 3.75 }, { partita_id: 2, pronostico: "X2", quota: 1.5 }],
      vincita: 1674.56, non_riconosciute: [], modello: MODELLI_GEMINI[0],
    });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain(`${MODELLI_GEMINI[0]}:generateContent`);
    expect(url).not.toContain("chiave-finta");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("chiave-finta");
    expect(String(init.body)).toContain(`"data":"${FOTO}"`);
    expect(String(init.body)).toContain("1: C0 - O0");
  });
  it("429 sul primo modello: passa subito al secondo", async () => {
    const f = stubFetch(new Response("{}", { status: 429 }), ok(buona));
    const r = await chiama(await ambiente(), { giocatore: "FABIO" });
    expect(r.status).toBe(200);
    expect((await r.json() as { modello: string }).modello).toBe(MODELLI_GEMINI[1]);
    expect(f).toHaveBeenCalledTimes(2);
  });
  it("tutti falliti: messaggio quota se l'ultimo era 429, sovraccarico altrimenti", async () => {
    stubFetch(...MODELLI_GEMINI.map(() => new Response("{}", { status: 429 })));
    const a = await chiama(await ambiente(), { giocatore: "ELIA" });
    expect(a.status).toBe(503);
    expect(JSON.stringify(await a.json())).toContain("Quota");
    stubFetch(...MODELLI_GEMINI.map((_, i) => (i === MODELLI_GEMINI.length - 1 ? new Response("{}", { status: 503 }) : new Response("{}", { status: 429 }))));
    const b = await chiama(await ambiente(), { giocatore: "ELIA" });
    expect(JSON.stringify(await b.json())).toContain("sovraccarica");
  });
  it("nessuna riga valida: 422 subito, senza consumare la quota degli altri modelli", async () => {
    const chiamate = stubFetch(...MODELLI_GEMINI.map(() => ok(risposta({ vincita_potenziale: "", righe: [] }))));
    const r = await chiama(await ambiente(), { giocatore: "DARIO" });
    expect(r.status).toBe(422);
    expect(chiamate.mock.calls.length).toBe(1);
    expect(JSON.stringify(await r.json())).toContain("compila a mano");
  });
  it("limite letture: la sesta e' 429", async () => {
    const env = await ambiente();
    stubFetch(...Array.from({ length: 5 }, () => ok(buona)));
    for (let i = 0; i < 5; i++) expect((await chiama(env, { giocatore: "BRUNO" })).status).toBe(200);
    const r = await chiama(env, { giocatore: "BRUNO" });
    expect(r.status).toBe(429);
    expect(JSON.stringify(await r.json())).toContain("tutte le letture");
    stubFetch(ok(buona));
    expect((await chiama(env, { giocatore: "CARLA" })).status).toBe(200); // un altro giocatore non e' toccato
  });
});

describe("filtraLettura", () => {
  const a = aperta();
  const f = (righe: unknown[], vincita = "10") => filtraLettura(JSON.stringify({ vincita_potenziale: vincita, righe }), a)!;
  it("scarta partita estranea, pronostico inventato, quota assurda, id doppi", () => {
    const l = f([
      { partita_id: 99, pronostico: "1", quota: "2" },
      { partita_id: 1, pronostico: "VINCE_CASA", quota: "2" },
      { partita_id: 2, pronostico: "1", quota: "5000" },
      { partita_id: 3, pronostico: "1", quota: "1,005" },
      { partita_id: 4, pronostico: "1+PARI", quota: "2" },
      { partita_id: 5, pronostico: "1", quota: "2" },
      { partita_id: 5, pronostico: "X", quota: "3" },
      { partita_id: 6, pronostico: "GOAL", quota: "1,90" },
    ]);
    expect(l.righe).toEqual([{ partita_id: 6, pronostico: "GOAL", quota: 1.9 }]);
    expect(l.non_riconosciute).toHaveLength(7);
  });
  it("malformato = null; vincita assurda = null", () => {
    expect(filtraLettura("non json", a)).toBeNull();
    expect(filtraLettura("{}", a)).toBeNull();
    expect(f([], "abc").vincita).toBeNull();
    expect(f([], "9999999").vincita).toBeNull();
  });
});
