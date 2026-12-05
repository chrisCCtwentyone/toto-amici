/// <reference types="node" />
// Prove di protezione del bot su Cloudflare (docs/BOT-CLOUDFLARE-TAPPA3.md, sezione 6): il Worker nuovo non deve
// mai poter toccare il sito, scrivere su Sheets (se non in ombra, su una copia: scrittura.ts) o KV, ne' impostare il webhook di Telegram.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

// `cloudflare:workers` esiste solo in workerd: in Node il DO e' un guscio vuoto.
vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

const RADICE = join(__dirname, "..");
/** Il namespace KV vero del sito (binding SNAPSHOT di wrangler.jsonc): il bot non deve mai poterlo configurare. */
const ID_KV_VERO = "8d3b3469dfc04ab8a760adb74cd6173c";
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
  it("niente assets; KV solo il namespace di PROVA (binding KV_BOT), mai quello vero del sito", () => {
    expect(conf.assets).toBeUndefined();
    const kv = (conf.kv_namespaces ?? []) as { binding: string; id: string }[];
    expect(kv.length).toBeLessThanOrEqual(1);
    for (const k of kv) {
      expect(k.binding).toBe("KV_BOT");
      expect(k.id).not.toBe(ID_KV_VERO);
      expect(k.id).not.toBe(leggiJsonc("wrangler.jsonc").kv_namespaces?.[0]?.id);
    }
  });
  it("DO SQLite BotDO e service binding SITO verso toto-amici", () => {
    expect(conf.migrations[0].new_sqlite_classes).toEqual(["BotDO"]);
    expect(conf.services).toEqual([{ binding: "SITO", service: "toto-amici" }]);
  });
});

describe("configurazione del passaggio wrangler.bot.vero.jsonc", () => {
  const vero = leggiJsonc("wrangler.bot.vero.jsonc");
  const prova = leggiJsonc("wrangler.bot.jsonc");
  it("e' lo stesso Worker e lo stesso DO, con il modo vero e il KV vero del sito", () => {
    expect(vero.name).toBe(prova.name);
    expect(vero.migrations).toEqual(prova.migrations);
    expect(vero.durable_objects).toEqual(prova.durable_objects);
    expect(vero.vars).toEqual({ MODO_VERO: "si" });
    expect(vero.kv_namespaces).toEqual([{ binding: "KV_BOT", id: ID_KV_VERO }]);
  });
  it("il file di prova non ha mai il modo vero", () => {
    expect(prova.vars?.MODO_VERO).toBeUndefined();
    expect(JSON.stringify(prova)).not.toContain(ID_KV_VERO);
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
  it("KV: mai il binding SNAPSHOT del sito, mai l'ID vero; KV_BOT si usa solo attraverso kvDiProvaSicuro", () => {
    for (const [f, t] of sorgenti) {
      expect(t, f).not.toMatch(/SNAPSHOT|KVNamespace/);
      expect(t, f).not.toContain(ID_KV_VERO);
      // Ogni uso di env.KV_BOT (a parte la dichiarazione del tipo in index.ts) deve passare dalla guardia.
      for (const m of t.matchAll(/\.KV_BOT\b/g)) {
        const riga = t.slice(Math.max(0, m.index! - 40), m.index! + 20);
        const soloControllo = /if \(!?(this|c)\.env\.KV_BOT\)/.test(riga); // «c'e' il binding?», senza leggere o scrivere
        if (!soloControllo) expect(riga, `${f}: ${riga}`).toMatch(/kvDiProvaSicuro\(/);
      }
    }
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

describe("scrittura della Classifica (giro automatico)", () => {
  // Ogni catena "ombra" riscrive la Classifica INTERA, letta all'inizio: due catene insieme si cancellano i punti a vicenda (G14, 05/12).
  it("il giro giornata avvia una sola catena ombra; la precedente parte dopo (argomento `poi`)", () => {
    const src = readFileSync(join(CARTELLA_BOT, "do.ts"), "utf8");
    const giro = src.slice(src.indexOf('case "giornata": {'), src.indexOf('case "token":'));
    const inModoVero = giro.slice(giro.indexOf("if (eModoVero())"), giro.indexOf("// N e N-1 sono due catene"));
    expect(inModoVero.match(/catena: "ombra"/g)).toHaveLength(1);
    expect(inModoVero).toContain("poi: n - 1");
    expect(src).toMatch(/typeof poi === "number"\) await this\.avviaCatena\("token", .*catena: "ombra"/);
  });
});
