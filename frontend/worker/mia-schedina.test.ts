import { beforeAll, describe, expect, it } from "vitest";
import worker from "./index";
import { improntaPassword } from "./schedina";

// timingSafeEqual esiste solo in workerd: in Node lo simuliamo.
beforeAll(() => {
  (crypto.subtle as unknown as Record<string, unknown>).timingSafeEqual = (a: Uint8Array, b: Uint8Array) =>
    Buffer.from(a).equals(Buffer.from(b));
});

const futura = new Date(Date.now() + 3600_000).toISOString();
const aperta = (scadenza_il = futura) => ({
  giornata: 9, scadenza_il, giocatori: ["ANNA", "BRUNO"],
  partite: Array.from({ length: 10 }, (_, i) => ({ id: i + 1, casa: `C${i}`, ospite: `O${i}`, inizio_il: scadenza_il })),
});

async function ambiente(scadenza = futura) {
  const kv = new Map<string, unknown>();
  kv.set("giornata_aperta", aperta(scadenza));
  for (const [n, pw] of [["ANNA", "pippo-1"], ["BRUNO", "pluto-2"]] as const) {
    kv.set(`password_${n}`, { sale: "s", impronta: await improntaPassword("s", pw) });
  }
  const SNAPSHOT = {
    get: async (k: string, o?: { type?: string }) => {
      const v = kv.get(k);
      if (v === undefined) return null;
      return o?.type === "text" ? JSON.stringify(v) : v;
    },
    put: async (k: string, v: string) => void kv.set(k, JSON.parse(v)),
  };
  return { env: { SNAPSHOT, ASSETS: {} } as never, kv };
}

let n = 0;
const chiama = (env: never, percorso: string, corpo: unknown, ip: string) =>
  worker.fetch(
    new Request(`https://x.test${percorso}`, { method: "POST", headers: { "cf-connecting-ip": ip }, body: JSON.stringify(corpo) }),
    env, {} as never,
  );
const ipNuovo = () => `10.0.0.${++n}`;
const invio = (password: string) => ({
  giocatore: "ANNA", giornata: 9, righe: ["1", "X", "2", "1", "1X", "12", "OVER_2.5", "PARI", "GOAL", "X+UNDER_2.5"].map((pronostico, i) => ({ partita_id: i + 1, pronostico, quota: i === 2 ? 3.75 : 1.8, quota_alta: false })), vincita: 10, password,
});

describe("POST /api/schedina: quote", () => {
  it("salva in KV quota e quota_alta, ricalcolata dal server (quella del client e' ignorata)", async () => {
    const { env, kv } = await ambiente();
    const corpo = invio("pippo-1");
    corpo.righe[0]!.quota_alta = true; // bugiardo: quota 1,8
    const r = await chiama(env, "/api/schedina", corpo, ipNuovo());
    expect(r.status).toBe(200);
    const righe = (kv.get("consegna_G9_ANNA") as { righe: Record<string, unknown>[] }).righe;
    expect(righe[0]).toEqual({ partita_id: 1, pronostico: "1", quota: 1.8, quota_alta: false, partita: "C0-O0" });
    expect(righe[2]).toMatchObject({ quota: 3.75, quota_alta: true });
  });
  it("quota mancante: 422 con il nome della partita", async () => {
    const { env } = await ambiente();
    const corpo = invio("pippo-1");
    delete (corpo.righe[1] as { quota?: number }).quota;
    const r = await chiama(env, "/api/schedina", corpo, ipNuovo());
    expect(r.status).toBe(422);
    expect(JSON.stringify(await r.json())).toContain("Scrivi la quota di C1-O1");
  });
});

describe("POST /api/mia-schedina", () => {
  it("password giusta: restituisce la consegna di chi chiede, senza cache", async () => {
    const { env, kv } = await ambiente();
    kv.set("consegna_G9_ANNA", { giocatore: "ANNA", righe: [{ pronostico: "1" }] });
    kv.set("consegna_G9_BRUNO", { giocatore: "BRUNO", righe: [{ pronostico: "2" }] });
    const r = await chiama(env, "/api/mia-schedina", { giocatore: "ANNA", password: " Pippo 1 " }, ipNuovo());
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect((await r.json() as { giocatore: string }).giocatore).toBe("ANNA");
  });

  it("password sbagliata: 403 e nessun dato; la password di un altro non apre", async () => {
    const { env, kv } = await ambiente();
    kv.set("consegna_G9_ANNA", { giocatore: "ANNA" });
    const r = await chiama(env, "/api/mia-schedina", { giocatore: "ANNA", password: "pluto-2" }, ipNuovo());
    expect(r.status).toBe(403);
    expect(JSON.stringify(await r.json())).not.toContain("giocatore\":\"ANNA");
  });

  it("nessuna consegna: 404 (solo dopo la password)", async () => {
    const { env } = await ambiente();
    expect((await chiama(env, "/api/mia-schedina", { giocatore: "ANNA", password: "pippo-1" }, ipNuovo())).status).toBe(404);
    expect((await chiama(env, "/api/mia-schedina", { giocatore: "ANNA", password: "no" }, ipNuovo())).status).toBe(403);
  });

  it("giocatore fuori elenco o corpo sbagliato: 400", async () => {
    const { env } = await ambiente();
    expect((await chiama(env, "/api/mia-schedina", { giocatore: "../x", password: "a" }, ipNuovo())).status).toBe(400);
    expect((await chiama(env, "/api/mia-schedina", { giocatore: "ANNA" }, ipNuovo())).status).toBe(400);
  });

  it("dopo la scadenza: 409", async () => {
    const { env } = await ambiente(new Date(Date.now() - 1000).toISOString());
    expect((await chiama(env, "/api/mia-schedina", { giocatore: "ANNA", password: "pippo-1" }, ipNuovo())).status).toBe(409);
  });

  it("i tentativi sbagliati sono UNO solo fra invio e lettura: 5 errori misti = blocco su entrambi", async () => {
    const { env, kv } = await ambiente();
    kv.set("consegna_G9_ANNA", { giocatore: "ANNA" });
    const ip = ipNuovo();
    for (let i = 0; i < 3; i++) expect((await chiama(env, "/api/schedina", invio("sbagliata"), ip)).status).toBe(403);
    for (let i = 0; i < 2; i++) expect((await chiama(env, "/api/mia-schedina", { giocatore: "ANNA", password: "sbagliata" }, ip)).status).toBe(403);
    // sesto tentativo, anche con la password GIUSTA, da entrambi gli endpoint
    expect((await chiama(env, "/api/mia-schedina", { giocatore: "ANNA", password: "pippo-1" }, ip)).status).toBe(429);
    expect((await chiama(env, "/api/schedina", invio("pippo-1"), ip)).status).toBe(429);
    // un altro IP non e' bloccato
    expect((await chiama(env, "/api/mia-schedina", { giocatore: "ANNA", password: "pippo-1" }, ipNuovo())).status).toBe(200);
  });
});
