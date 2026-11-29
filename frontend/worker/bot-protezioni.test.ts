/// <reference types="node" />
// Prove di protezione del bot su Cloudflare (docs/BOT-CLOUDFLARE-TAPPA3.md, sezione 6): il Worker nuovo non deve
// mai poter toccare il sito, scrivere su Sheets (se non in ombra, su una copia: scrittura.ts) o KV, ne' impostare il webhook di Telegram.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

// `cloudflare:workers` esiste solo in workerd: in Node il DO e' un guscio vuoto.
vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

const RADICE = join(__dirname, "..");
const CARTELLA_BOT = join(__dirname, "bot");

/** Toglie i commenti a riga intera del jsonc (nessun commento di coda, nessun URL nei valori). */
const leggiJsonc = (file: string) =>
  JSON.parse(readFileSync(join(RADICE, file), "utf8").split("\n").filter((r) => !r.trim().startsWith("//")).join("\n"));

const filesTs = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? filesTs(join(dir, d.name)) : d.name.endsWith(".ts") && !d.name.endsWith(".test.ts") ? [join(dir, d.name)] : []);

describe("configurazione wrangler.bot.jsonc", () => {
  const conf = leggiJsonc("wrangler.bot.jsonc");
  it("non e' il Worker del sito", () => {
    expect(conf.name).toBe("toto-amici-bot-cf");
    expect(conf.name).not.toBe(leggiJsonc("wrangler.jsonc").name);
  });
  it("niente KV e niente assets", () => {
    expect(conf.kv_namespaces).toBeUndefined();
    expect(conf.assets).toBeUndefined();
  });
  it("DO SQLite BotDO e service binding SITO verso toto-amici", () => {
    expect(conf.migrations[0].new_sqlite_classes).toEqual(["BotDO"]);
    expect(conf.services).toEqual([{ binding: "SITO", service: "toto-amici" }]);
  });
});

describe("codice del bot", () => {
  const sorgenti = filesTs(CARTELLA_BOT).map((f) => [f, readFileSync(f, "utf8")] as const);
  it("ci sono dei sorgenti da controllare", () => expect(sorgenti.length).toBeGreaterThan(0));
  it("nessuna scrittura su Sheets fuori da scrittura.ts", () => {
    const vietate = [/values:append/, /values:batchUpdate/, /:batchUpdate/, /values:clear/, /sheets\.googleapis\.com[^\n]*\b(PUT|POST)\b/,
      /\b(PUT|POST)\b[^\n]*sheets\.googleapis\.com/];
    for (const [f, t] of sorgenti) if (!f.endsWith("scrittura.ts")) for (const re of vietate) expect(t, `${f} ${re}`).not.toMatch(re);
  });
  it("scrittura.ts: ogni funzione che scrive prende solo un IdCopia, e il DO lo ottiene solo da idCopiaSicuro", () => {
    const scrittura = readFileSync(join(CARTELLA_BOT, "scrittura.ts"), "utf8");
    expect(scrittura).toMatch(/async function invia\([^)]*id: IdCopia/);
    expect(scrittura).toMatch(/export async function scriviEsitoSuCopia\(id: IdCopia/);
    const lista = sorgenti.filter(([f]) => !f.endsWith("scrittura.ts")).filter(([, t]) => /scriviEsitoSuCopia\(/.test(t));
    expect(lista.length).toBeGreaterThan(0);
    for (const [f, t] of lista) expect(t, f).toMatch(/idCopiaSicuro\(this\.env\)/);
  });
  it("lo scope di scrittura lo usa solo il passo della scrittura in ombra", () => {
    for (const [f, t] of sorgenti) if (!/(do|google)\.ts$/.test(f)) expect(t, f).not.toMatch(/SCOPE_SCRITTURA/);
  });
  it("nessun uso di KV", () => {
    for (const [f, t] of sorgenti) expect(t, f).not.toMatch(/SNAPSHOT|KVNamespace/);
  });
  it("nessuna chiamata a setWebhook in tutto il codice del Worker", () => {
    for (const f of filesTs(__dirname)) expect(readFileSync(f, "utf8"), f).not.toMatch(/setWebhook/i);
  });
});

describe("rotta /telegram", () => {
  beforeAll(() => {
    (crypto.subtle as unknown as Record<string, unknown>).timingSafeEqual = (a: Uint8Array, b: Uint8Array) =>
      Buffer.from(a).equals(Buffer.from(b));
  });
  const SEGRETO = "segreto-di-prova-solo-per-il-test";
  const ricevuti: string[] = [];
  const env = {
    TELEGRAM_SECRET: SEGRETO,
    BOT: { idFromName: () => "id", get: () => ({ riceviUpdate: async (c: string) => { ricevuti.push(c); } }) },
  } as never;
  const attese: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => { attese.push(p); } } as never;
  const chiama = async (intestazioni: Record<string, string>, e: unknown = env, corpo = "{}") => {
    const { default: worker } = await import("./bot/index");
    return worker.fetch(new Request("https://x.invalid/telegram", { method: "POST", headers: intestazioni, body: corpo }), e as never, ctx);
  };
  it("rifiuta senza segreto, con segreto sbagliato o di lunghezza diversa", async () => {
    expect((await chiama({})).status).toBe(403);
    expect((await chiama({ "X-Telegram-Bot-Api-Secret-Token": "sbagliato-ma-lungo-uguale-al-test!" })).status).toBe(403);
    expect((await chiama({ "X-Telegram-Bot-Api-Secret-Token": "corto" })).status).toBe(403);
  });
  it("rifiuta anche con l'header giusto se il segreto del Worker non e' configurato", async () => {
    expect((await chiama({ "X-Telegram-Bot-Api-Secret-Token": "" }, {})).status).toBe(403);
  });
  it("col segreto giusto risponde 200 e passa il corpo grezzo al DO (senza parse)", async () => {
    ricevuti.length = 0;
    const r = await chiama({ "X-Telegram-Bot-Api-Secret-Token": SEGRETO }, env, '{"update_id": 7,  "x":1}');
    expect(r.status).toBe(200);
    await Promise.all(attese);
    expect(ricevuti).toEqual(['{"update_id": 7,  "x":1}']);
  });
  it("col segreto sbagliato il DO non viene toccato", async () => {
    ricevuti.length = 0;
    await chiama({ "X-Telegram-Bot-Api-Secret-Token": "corto" });
    await Promise.all(attese);
    expect(ricevuti).toEqual([]);
  });
  it("rifiuta un corpo oltre 1 MB", async () => {
    expect((await chiama({ "X-Telegram-Bot-Api-Secret-Token": SEGRETO }, env, "x".repeat(1_000_001))).status).toBe(413);
  });
  it("l'endpoint di prova della CPU non esiste piu'", async () => {
    const { default: worker } = await import("./bot/index");
    const r = await worker.fetch(new Request("https://x.invalid/prova-do?ms=1"), env, ctx);
    expect(r.status).toBe(404);
  });
});
