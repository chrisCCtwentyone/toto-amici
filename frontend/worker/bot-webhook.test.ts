/// <reference types="node" />
// Prove del bot di prova (tappa 3, passi 3-5): dedup, serie, solo owner, coda e alarm, token, testo di /status.
// Il DO vero gira con uno storage finto in memoria e fetch finto: nessuna chiamata di rete.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class { ctx: unknown; env: unknown; constructor(ctx: unknown, env: unknown) { this.ctx = ctx; this.env = env; } },
}));

import { accoda, estraiScaduta, prossimoAlarm, type Voce } from "./bot/coda";
import { BotDO, TESTO_NON_DISPONIBILE } from "./bot/do";
import { ANTICIPO_RINNOVO_MS, assicuraToken, type TokenGoogle } from "./bot/google";
import { giocatoriPresenti, GIOCATORI, testoStatus } from "./bot/status";

const OWNER = 111;
const ALTRO = 222;
const CHAT = 111;
const T0 = Date.UTC(2026, 10, 22, 12, 0, 0);

function storageFinto() {
  const m = new Map<string, unknown>();
  let alarm: number | null = null;
  return {
    m,
    get alarm() { return alarm; },
    api: {
      get: async (k: string) => structuredClone(m.get(k)),
      put: async (k: string, v: unknown) => { m.set(k, structuredClone(v)); },
      delete: async (k: string | string[]) => [k].flat().map((x) => m.delete(x)).some(Boolean),
      setAlarm: async (t: number) => { alarm = t; },
      deleteAlarm: async () => { alarm = null; },
      getAlarm: async () => alarm,
      list: async (o: { prefix: string }) => new Map([...m].filter(([k]) => k.startsWith(o.prefix)).map(([k, v]) => [k, structuredClone(v)])),
    },
  };
}

interface Chiamata { url: string; metodo: string; auth: string | null; corpo: Record<string, unknown> }
let chiamate: Chiamata[];
let rispostaSheets: unknown;
let rispostaFootball: unknown;
let rifiutaMarkdown: boolean;
let errorePer: { pezzo: string; status: number; rete?: boolean } | null;

const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
  chiamate = [];
  rifiutaMarkdown = false;
  errorePer = null;
  rispostaFootball = { currentSeason: { currentMatchday: 12 } };
  rispostaSheets = { values: [["Giornata 12", "Cecilia"], ["Giornata 12", "dario "], ["Giornata 1", "Mario"]] };
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const corpo = typeof init?.body === "string" && url.includes("telegram") ? JSON.parse(init.body) : {};
    const intestazioni = new Headers(init?.headers);
    chiamate.push({ url, metodo: init?.method ?? "GET", auth: intestazioni.get("Authorization"), corpo });
    if (errorePer && url.includes(errorePer.pezzo)) {
      if (errorePer.rete) throw new TypeError("rete caduta");
      return json({}, errorePer.status);
    }
    if (url.includes("api.telegram.org")) {
      if (rifiutaMarkdown && corpo.parse_mode) return json({ ok: false, description: "can't parse entities" }, 400);
      return json({ ok: true });
    }
    if (url.includes("football-data.org")) return json(rispostaFootball);
    if (url.includes("sheets.googleapis.com")) return json(rispostaSheets);
    throw new Error(`fetch inatteso: ${url}`);
  });
});

const tokenValido: TokenGoogle = { valore: "token-finto", scade: T0 + 50 * 60_000 };

function nuovoBot(extra: Record<string, unknown> = {}, st = storageFinto()) {
  const env = {
    ADMIN_ID: String(OWNER), TELEGRAM_TOKEN_PROVA: "tg-finto", FOOTBALL_DATA_KEY: "fd-finta", SPREADSHEET_ID: "foglio-finto",
    GOOGLE_SERVICE_ACCOUNT: JSON.stringify({ client_email: "sa@finto.invalid", private_key: "chiave-finta" }), ...extra,
  };
  const bot = new (BotDO as unknown as new (c: unknown, e: unknown) => BotDO)({ storage: st.api }, env);
  return { bot, st };
}

const messaggio = (id: number, testo: string, da = OWNER) =>
  JSON.stringify({ update_id: id, message: { text: testo, from: { id: da }, chat: { id: CHAT } } });
const callback = (id: number, data: string, da = OWNER) =>
  JSON.stringify({ update_id: id, callback_query: { id: `cb${id}`, data, from: { id: da }, message: { chat: { id: CHAT } } } });
// La tastiera fissa che parte con /start (vedi "bottoni" in fondo) non conta: qui si guardano le risposte del menu e dei comandi.
const telegram = () => chiamate.filter((c) => c.url.includes("api.telegram.org") && !(c.corpo as { reply_markup?: { keyboard?: unknown } } | undefined)?.reply_markup?.keyboard);

/** Consegna l'update e aspetta che la catena in serie del DO abbia finito (riceviUpdate torna subito). */
async function invia(bot: BotDO, corpo: string): Promise<void> {
  await bot.riceviUpdate(corpo);
  await (bot as unknown as { catena: Promise<void> }).catena;
}

async function svuotaAlarm(bot: BotDO, st: ReturnType<typeof storageFinto>, max = 10): Promise<number> {
  let n = 0;
  while (st.alarm !== null && n < max) { await bot.alarm(); n++; }
  return n;
}

describe("webhook nel DO", () => {
  it("/start risponde col menu del bot vero (4 bottoni per l'owner)", async () => {
    const { bot } = nuovoBot();
    await invia(bot, messaggio(1, "/start"));
    expect(telegram()).toHaveLength(1);
    const c = telegram()[0]!.corpo as { text: string; parse_mode: string; reply_markup: { inline_keyboard: { callback_data: string }[][] } };
    expect(c.text).toBe("👋 *Menu Principale Toto-Amici*\nCosa vuoi fare?");
    expect(c.parse_mode).toBe("Markdown");
    expect(c.reply_markup.inline_keyboard.flat().map((b) => b.callback_data))
      .toEqual(["menu_carica", "menu_aggiorna", "menu_manuale", "menu_cambia_key"]);
  });

  it("dedup: update ripetuto e update piu' vecchio sono scartati", async () => {
    const { bot, st } = nuovoBot();
    await invia(bot, messaggio(10, "/start"));
    await invia(bot, messaggio(10, "/start"));
    expect(telegram()).toHaveLength(1);
    expect(st.m.get("update_visti")).toEqual([10]);
    await invia(bot, messaggio(11, "/start"));
    expect(telegram()).toHaveLength(2);
  });

  it("dedup a finestra: id invertiti (21 prima di 20) sono entrambi gestiti, il ripetuto no", async () => {
    const { bot } = nuovoBot();
    await invia(bot, messaggio(21, "/start"));
    await invia(bot, messaggio(20, "/start"));
    await invia(bot, messaggio(20, "/start"));
    await invia(bot, messaggio(21, "/start"));
    expect(telegram()).toHaveLength(2);
  });

  it("dedup a finestra piena: un id piu' vecchio del minimo e' scartato, la finestra non supera 200", async () => {
    const { bot, st } = nuovoBot();
    st.m.set("update_visti", Array.from({ length: 200 }, (_, i) => 1000 + i));
    await invia(bot, messaggio(999, "/start")); // piu' vecchio del minimo
    expect(telegram()).toHaveLength(0);
    await invia(bot, messaggio(1200, "/start"));
    expect(telegram()).toHaveLength(1);
    const visti = st.m.get("update_visti") as number[];
    expect(visti).toHaveLength(200);
    expect(visti[199]).toBe(1200);
  });

  it("dedup sopravvive a un riavvio del DO (e' in storage)", async () => {
    const { bot, st } = nuovoBot();
    await invia(bot, messaggio(5, "/start"));
    const { bot: riavviato } = nuovoBot({}, st);
    await invia(riavviato, messaggio(5, "/start"));
    expect(telegram()).toHaveLength(1);
  });

  it("due update in parallelo si gestiscono in serie, nell'ordine di arrivo", async () => {
    const { bot } = nuovoBot();
    let inCorso = 0, massimo = 0;
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", async (i: RequestInfo | URL, init?: RequestInit) => {
      inCorso++; massimo = Math.max(massimo, inCorso);
      await new Promise((r) => setTimeout(r, 5));
      inCorso--;
      return base(i, init);
    });
    const a = bot.riceviUpdate(messaggio(20, "/start"));
    const b = bot.riceviUpdate(callback(21, "menu_carica"));
    await Promise.all([a, b]);
    await vi.advanceTimersByTimeAsync(50);
    await (bot as unknown as { catena: Promise<void> }).catena;
    expect(massimo).toBe(1);
    expect(telegram().map((c) => c.url.split("/").pop())).toEqual(["sendMessage", "answerCallbackQuery", "sendMessage"]);
  });

  it("un update che fallisce non blocca i successivi", async () => {
    const { bot } = nuovoBot();
    const errore = vi.spyOn(console, "error").mockImplementation(() => {});
    await invia(bot, "non json");
    await invia(bot, messaggio(30, "/start"));
    expect(telegram()).toHaveLength(1);
    errore.mockRestore();
  });

  it("un utente che non e' l'owner e' ignorato in silenzio, anche con ADMIN_ID mancante o non valido", async () => {
    const { bot, st } = nuovoBot();
    await invia(bot, messaggio(1, "/start", ALTRO));
    await invia(bot, callback(2, "menu_carica", ALTRO));
    await invia(bot, messaggio(3, "/status", ALTRO));
    expect(chiamate).toHaveLength(0);
    expect(st.m.size).toBe(0);
    for (const adminId of [undefined, "", "0", "abc", "-5"]) {
      const { bot: b } = nuovoBot({ ADMIN_ID: adminId });
      await invia(b, messaggio(1, "/start", OWNER));
      await invia(b, messaggio(2, "/start", 0));
    }
    expect(chiamate).toHaveLength(0);
  });

  it("un bottone senza conversazione viva: risponde alla callback_query senza testo e non manda altro", async () => {
    const { bot } = nuovoBot();
    await invia(bot, callback(1, "menu_carica"));
    expect(telegram()).toHaveLength(1);
    expect(telegram()[0]!.url).toMatch(/answerCallbackQuery$/);
    expect(telegram()[0]!.corpo).toEqual({ callback_query_id: "cb1" });
  });

  it("un comando non portato risponde, un testo qualsiasi no", async () => {
    const { bot } = nuovoBot();
    await invia(bot, messaggio(1, "/setkey abc"));
    await invia(bot, messaggio(2, "ciao"));
    expect(telegram()).toHaveLength(1);
    expect((telegram()[0]!.corpo as { text: string }).text).toContain(TESTO_NON_DISPONIBILE);
  });

  it("Markdown rifiutato da Telegram: rimanda lo stesso testo senza parse_mode", async () => {
    rifiutaMarkdown = true;
    const { bot } = nuovoBot();
    await invia(bot, messaggio(1, "/start"));
    expect(telegram()).toHaveLength(2);
    expect(telegram()[0]!.corpo.parse_mode).toBe("Markdown");
    expect(telegram()[1]!.corpo.parse_mode).toBeUndefined();
    expect(telegram()[1]!.corpo.text).toBe(telegram()[0]!.corpo.text);
  });
});

describe("coda e alarm", () => {
  const v = (quando: number, passo: Voce["passo"] = "token"): Voce => ({ quando, passo, argomenti: {} });

  it("funzioni pure: ordine, voce piu' vicina, voce scaduta", () => {
    const c = accoda(accoda(accoda([], v(30)), v(10)), v(20));
    expect(c.map((x) => x.quando)).toEqual([10, 20, 30]);
    expect(prossimoAlarm(c)).toBe(10);
    expect(prossimoAlarm([])).toBeNull();
    expect(estraiScaduta(c, 5)).toBeNull();
    const s = estraiScaduta(c, 25)!;
    expect(s.voce.quando).toBe(10);
    expect(s.resto.map((x) => x.quando)).toEqual([20, 30]);
  });

  it("l'alarm punta alla voce piu' vicina; prima della scadenza non esegue niente", async () => {
    const { bot, st } = nuovoBot();
    st.m.set("coda", [v(T0 + 5000), v(T0 + 9000)]);
    await bot.alarm();
    expect(chiamate).toHaveLength(0);
    expect(st.m.get("coda")).toHaveLength(2);
    expect(st.alarm).toBe(T0 + 5000);
  });

  it("/status accoda `token`, e a ogni alarm esegue un solo passo e accoda il seguente", async () => {
    const { bot, st } = nuovoBot();
    st.m.set("token_google", tokenValido);
    await invia(bot, messaggio(1, "/status"));
    const passi = () => (st.m.get("coda") as Voce[]).map((x) => x.passo);
    expect(passi()).toEqual(["token"]);
    expect(st.alarm).toBe(T0);
    expect(telegram()).toHaveLength(0);

    await bot.alarm();
    expect(passi()).toEqual(["leggi-piccola"]);
    expect(chiamate).toHaveLength(0); // token ancora valido: nessuna chiamata, niente firma
    await bot.alarm();
    expect(passi()).toEqual(["rispondi"]);
    expect(telegram()).toHaveLength(0);
    await bot.alarm();
    expect(passi()).toEqual([]);
    expect(st.alarm).toBeNull();
    expect(telegram()).toHaveLength(1);
  });

  it("un passo che fallisce avvisa in chat e ferma la catena", async () => {
    const { bot, st } = nuovoBot();
    st.m.set("token_google", tokenValido);
    rispostaSheets = { values: "rotto" };
    const errore = vi.spyOn(console, "error").mockImplementation(() => {});
    await invia(bot, messaggio(1, "/status"));
    expect(await svuotaAlarm(bot, st)).toBe(2); // token, leggi-piccola (fallisce)
    expect(telegram()).toHaveLength(1);
    expect((telegram()[0]!.corpo as { text: string }).text).toMatch(/^❌ Errore durante il controllo dello status/);
    expect(st.m.has("dati:1")).toBe(false);
    errore.mockRestore();
  });
});

describe("/status", () => {
  it("catena completa su dati finti: giornata 12, mancano tutti tranne Cecilia e Dario", async () => {
    const { bot, st } = nuovoBot();
    st.m.set("token_google", tokenValido);
    await invia(bot, messaggio(1, "/status"));
    await svuotaAlarm(bot, st);
    const testo = (telegram()[0]!.corpo as { text: string }).text;
    expect(testo).toBe(testoStatus(12, ["cecilia", "dario"]));
    expect(testo).toContain("📅 Giornata corrente: *12*");
    expect(testo).toContain("⚠️ Schedine mancanti (14):\n- Davide\n- Fazio");
    expect(testo).not.toContain("- Cecilia");
    // Sheets letto con il token del DO, sul solo range Giocate!A:B.
    const s = chiamate.find((c) => c.url.includes("sheets.googleapis.com"))!;
    expect(decodeURIComponent(s.url)).toMatch(/values\/Giocate!A:B$/);
  });

  it("Football-Data non risponde: stesso avviso del bot vero, e Sheets non si legge", async () => {
    const { bot, st } = nuovoBot();
    st.m.set("token_google", tokenValido);
    rispostaFootball = {};
    await invia(bot, messaggio(1, "/status"));
    await svuotaAlarm(bot, st);
    expect((telegram()[0]!.corpo as { text: string }).text)
      .toBe("⚠️ Non riesco a contattare Football-Data per sapere la giornata corrente. Riprova fra poco.");
    expect(chiamate.some((c) => c.url.includes("sheets.googleapis.com"))).toBe(false);
  });

  it("testo con tutte le schedine caricate", () => {
    expect(testoStatus(3, GIOCATORI)).toBe("📊 *Status Toto-Amici*\n\n📅 Giornata corrente: *3*\n✅ Tutte le schedine caricate per questa giornata.");
  });

  it("giocatoriPresenti: righe tagliate, giornata esatta (G1 non e' G12), maiuscole e spazi", () => {
    const righe = [["Giornata 1", "Nico"], ["Giornata 12", "  PAOLO "], ["Giornata 12"], [], ["Giornata 12", "mirko", "x"]];
    expect(giocatoriPresenti(righe, 1)).toEqual(["nico"]);
    expect(giocatoriPresenti(righe, 12).sort()).toEqual(["mirko", "paolo"]);
  });

  it("la lista dei giocatori e' quella di bot_telegram.py", () => {
    const py = readFileSync(join(__dirname, "..", "..", "bot_telegram.py"), "utf8");
    const blocco = /^GIOCATORI = \[([^\]]*)\]/m.exec(py)![1]!;
    expect([...blocco.matchAll(/"([^"]+)"/g)].map((m) => m[1])).toEqual(GIOCATORI);
  });
});

describe("token Google nel DO", () => {
  const scambio = (valore: string, scade: number) => vi.fn(async (): Promise<TokenGoogle> => ({ valore, scade }));

  it("valido (scade fra piu' di 10 minuti): riusato, nessuno scambio", async () => {
    const s = scambio("nuovo", T0 + 3_600_000);
    const r = await assicuraToken({ valore: "vecchio", scade: T0 + ANTICIPO_RINNOVO_MS + 1000 }, T0, s);
    expect(r).toEqual({ token: { valore: "vecchio", scade: T0 + ANTICIPO_RINNOVO_MS + 1000 }, rinnovato: false });
    expect(s).not.toHaveBeenCalled();
  });

  it("scade entro 10 minuti o manca: rinnovato", async () => {
    const s = scambio("nuovo", T0 + 3_600_000);
    expect((await assicuraToken({ valore: "vecchio", scade: T0 + ANTICIPO_RINNOVO_MS }, T0, s)).token.valore).toBe("nuovo");
    expect((await assicuraToken(null, T0, s)).rinnovato).toBe(true);
    expect(s).toHaveBeenCalledTimes(2);
  });

  it("rinnovo fallito: il vecchio ancora valido si tiene, scaduto no", async () => {
    const rotto = vi.fn(async (): Promise<TokenGoogle> => { throw new Error("rete"); });
    const r = await assicuraToken({ valore: "vecchio", scade: T0 + 5 * 60_000 }, T0, rotto);
    expect(r).toMatchObject({ rinnovato: false, token: { valore: "vecchio" } });
    await expect(assicuraToken({ valore: "vecchio", scade: T0 + 1000 }, T0, rotto)).rejects.toThrow("rete");
    await expect(assicuraToken(null, T0, rotto)).rejects.toThrow("rete");
  });

  it("il DO tiene il token in storage e lo riusa tra un giro e l'altro", async () => {
    const { bot, st } = nuovoBot();
    st.m.set("token_google", tokenValido);
    await invia(bot, messaggio(1, "/status"));
    await svuotaAlarm(bot, st);
    await invia(bot, messaggio(2, "/status"));
    await svuotaAlarm(bot, st);
    expect(chiamate.some((c) => c.url.includes("oauth2.googleapis.com"))).toBe(false);
    expect(st.m.get("token_google")).toEqual(tokenValido);
    const auth = chiamate.filter((c) => c.url.includes("sheets.googleapis.com"));
    expect(auth).toHaveLength(2);
  });
});

describe("robustezza", () => {
  const catena = (bot: BotDO) => (bot as unknown as { catena: Promise<void> }).catena;

  async function statusCompleto(bot: BotDO, st: ReturnType<typeof storageFinto>, id = 1) {
    await invia(bot, messaggio(id, "/status"));
    const fine = svuotaAlarm(bot, st);
    await vi.runAllTimersAsync();
    await fine;
  }

  it("un fetch che lancia durante /start e' loggato, e il secondo update risponde", async () => {
    const { bot } = nuovoBot();
    const errore = vi.spyOn(console, "error").mockImplementation(() => {});
    errorePer = { pezzo: "api.telegram.org", status: 0, rete: true };
    const primo = invia(bot, messaggio(1, "/start"));
    await vi.runAllTimersAsync();
    await primo;
    expect(errore).toHaveBeenCalled();
    errorePer = null;
    await invia(bot, messaggio(2, "/start"));
    expect(telegram().filter((c) => c.corpo.text)).not.toHaveLength(0);
    expect(telegram().at(-1)!.corpo.text).toContain("Menu Principale");
    errore.mockRestore();
  });

  it("Sheets si legge con Authorization Bearer; verso Sheets solo GET, POST solo verso oauth2 e Telegram", async () => {
    const { bot, st } = nuovoBot();
    st.m.set("token_google", tokenValido);
    await statusCompleto(bot, st);
    const s = chiamate.filter((c) => c.url.includes("sheets.googleapis.com"));
    expect(s).toHaveLength(1);
    expect(s[0]!.auth).toBe("Bearer token-finto");
    for (const c of chiamate) {
      if (c.url.includes("sheets.googleapis.com")) expect(c.metodo).toBe("GET");
      if (c.metodo !== "GET") expect(c.url).toMatch(/oauth2\.googleapis\.com|api\.telegram\.org/);
    }
    expect(chiamate.every((c) => /sheets\.googleapis\.com|api\.telegram\.org|football-data\.org|oauth2\.googleapis\.com/.test(c.url))).toBe(true);
  });

  it("Football-Data con errore HTTP 500: avviso come per API muta, log con lo status e senza URL ne' chiave", async () => {
    const { bot, st } = nuovoBot();
    st.m.set("token_google", tokenValido);
    errorePer = { pezzo: "football-data.org", status: 500 };
    const errore = vi.spyOn(console, "error").mockImplementation(() => {});
    await statusCompleto(bot, st);
    expect((telegram().at(-1)!.corpo as { text: string }).text).toContain("Non riesco a contattare Football-Data");
    const log = errore.mock.calls.flat().join(" ");
    expect(log).toContain("HTTP 500");
    expect(log).not.toMatch(/football-data\.org|fd-finta/);
    errore.mockRestore();
  });

  it("Football-Data con eccezione di rete: stesso avviso, log senza URL ne' chiave", async () => {
    const { bot, st } = nuovoBot();
    st.m.set("token_google", tokenValido);
    errorePer = { pezzo: "football-data.org", status: 0, rete: true };
    const errore = vi.spyOn(console, "error").mockImplementation(() => {});
    await statusCompleto(bot, st);
    expect((telegram().at(-1)!.corpo as { text: string }).text).toContain("Non riesco a contattare Football-Data");
    expect(errore.mock.calls.flat().join(" ")).not.toMatch(/football-data\.org|fd-finta/);
    errore.mockRestore();
  });

  it("`rispondi` senza dati: avvisa in chat e non lascia nulla in coda", async () => {
    const { bot, st } = nuovoBot();
    st.m.set("coda", [{ quando: T0, passo: "rispondi", argomenti: { chat: CHAT, giro: 7 } }]);
    const errore = vi.spyOn(console, "error").mockImplementation(() => {});
    await bot.alarm();
    expect((telegram()[0]!.corpo as { text: string }).text).toMatch(/^❌ Errore durante il controllo dello status/);
    expect(st.m.get("coda")).toEqual([]);
    errore.mockRestore();
  });

  it("due /status ravvicinati con giri diversi: due risposte, nessun dato rimasto", async () => {
    const { bot, st } = nuovoBot();
    st.m.set("token_google", tokenValido);
    await bot.riceviUpdate(messaggio(1, "/status"));
    await bot.riceviUpdate(messaggio(2, "/status"));
    await catena(bot);
    await svuotaAlarm(bot, st, 20);
    expect(telegram()).toHaveLength(2);
    expect([...st.m.keys()].filter((k) => k.startsWith("dati:"))).toEqual([]);
    expect(st.alarm).toBeNull();
  });

  it("cron: riarma l'alarm se la coda non e' vuota e l'alarm manca", async () => {
    const { bot, st } = nuovoBot();
    st.m.set("coda", [{ quando: T0 - 1000, passo: "token", argomenti: { chat: CHAT, giro: 1 } }]);
    expect(st.alarm).toBeNull();
    await bot.cron(T0);
    expect(st.alarm).toBe(T0 - 1000);
    expect(telegram()).toHaveLength(0);
  });

  it("cron: una voce piu' vecchia di 10 minuti e' scartata con avviso all'owner", async () => {
    const { bot, st } = nuovoBot();
    st.m.set("coda", [{ quando: T0 - 11 * 60_000, passo: "leggi-piccola", argomenti: { chat: CHAT, giro: 1 } }]);
    await bot.cron(T0);
    expect(st.m.get("coda")).toEqual([]);
    expect(st.alarm).toBeNull();
    expect(telegram()).toHaveLength(1);
    expect(telegram()[0]!.corpo.text).toBe("Richiesta scaduta, riprova");
  });

  it("cron: cancella i dati: piu' vecchi di un'ora (e quelli senza orario), tiene i recenti", async () => {
    const { bot, st } = nuovoBot();
    st.m.set("dati:1", { giornata: 1, presenti: [], salvato: T0 - 61 * 60_000 });
    st.m.set("dati:2", { giornata: 1, presenti: [] });
    st.m.set("dati:3", { giornata: 1, presenti: [], salvato: T0 - 5 * 60_000 });
    st.m.set("altro", 1);
    await bot.cron(T0);
    expect([...st.m.keys()].sort()).toEqual(["altro", "coda", "dati:3"]);
  });
});

// --- Conversazione, /riepilogo, /backup, /schedine ---

const CONV = "conv:111:111";
const GIOCATE_RIEPILOGO = [
  ["Giornata", "Giocatore", "Partita", "Tipologia", "Pronostico", "Quota", "Esito", "Vincita", "Punti"],
  ["Giornata 12", "Mario", "Milan - Inter", "", "1", "1,50", "✅ VINTA", "", "1"],
];
const CLASSIFICA = [["Giocatore", "Punti Totali", "Giornata 12"], ["MARIO", "5", "2"]];
const messaggi = () => telegram().filter((c) => c.url.endsWith("sendMessage")).map((c) => String(c.corpo.text));

describe("conversazione nel DO", () => {
  it("/start salva lo stato MENU, /cancel lo cancella", async () => {
    const { bot, st } = nuovoBot();
    await invia(bot, messaggio(1, "/start"));
    expect((st.m.get(CONV) as { stato: string }).stato).toBe("MENU");
    await invia(bot, messaggio(2, "/cancel"));
    expect(st.m.has(CONV)).toBe(false);
  });

  it("menu_manuale + giornata: lo stato avanza e il passo partite porta alla scelta della partita", async () => {
    rispostaFootball = { matches: [{ utcDate: "2026-11-22T14:00:00Z", homeTeam: { name: "AC Milan", shortName: "Milan" }, awayTeam: { name: "FC Internazionale Milano", shortName: "Inter" } }] };
    const { bot, st } = nuovoBot();
    await invia(bot, messaggio(1, "/start"));
    await invia(bot, callback(2, "menu_manuale"));
    expect((st.m.get(CONV) as { stato: string }).stato).toBe("SCELTA_GIORNATA_MANUALE");
    await invia(bot, callback(3, "manualeg_12"));
    expect((st.m.get(CONV) as { attesa?: string }).attesa).toBe("partite_manuale");
    await svuotaAlarm(bot, st);
    expect((st.m.get(CONV) as { stato: string }).stato).toBe("SCELTA_PARTITA_MANUALE");
    expect(telegram().every((c) => c.corpo.chat_id === OWNER || c.url.endsWith("answerCallbackQuery"))).toBe(true);
  });

  it("Football-Data non risponde nel passo partite: la conversazione non resta appesa", async () => {
    errorePer = { pezzo: "football-data.org", status: 500 };
    const { bot, st } = nuovoBot();
    await invia(bot, messaggio(1, "/start"));
    await invia(bot, callback(2, "menu_manuale"));
    await invia(bot, callback(3, "manualeg_12"));
    const errore = vi.spyOn(console, "error").mockImplementation(() => {});
    const giro = svuotaAlarm(bot, st);
    await vi.runAllTimersAsync(); // i tentativi di Football-Data aspettano con setTimeout
    await giro;
    errore.mockRestore();
    expect(st.m.has(CONV)).toBe(false);
    expect(st.alarm).toBeNull();
    expect(messaggi().length).toBeGreaterThan(0); // l'owner e' avvisato
  });

  it("un passo partite scaduto (cron, oltre 10 minuti) cancella lo stato in attesa e avvisa", async () => {
    const { bot, st } = nuovoBot();
    await invia(bot, messaggio(1, "/start"));
    await invia(bot, callback(2, "menu_manuale"));
    await invia(bot, callback(3, "manualeg_12"));
    const dopo = T0 + 11 * 60_000;
    vi.setSystemTime(dopo);
    await bot.cron(dopo, []);
    expect(st.m.has(CONV)).toBe(false);
    expect(st.m.get("coda")).toEqual([]);
    expect(messaggi().at(-1)).toContain("Richiesta scaduta");
  });

  it("callback senza stato vivo: risposta senza testo e nessun messaggio", async () => {
    const { bot } = nuovoBot();
    await invia(bot, callback(1, "menu_manuale"));
    expect(telegram().map((c) => c.url.split("/").pop())).toEqual(["answerCallbackQuery"]);
    expect(telegram()[0]!.corpo.text).toBeUndefined();
  });
});

describe("/riepilogo, /backup, /schedine nel DO", () => {
  const SITO_OK = (url: string[]) => ({ fetch: async (u: string) => { url.push(u); return json({ chiusa: false, consegnate: [{ giocatore: "dario", consegnata_il: "2026-11-22T08:00:00Z", pronostici: "NON DEVE USCIRE" }] }); } });

  it("/riepilogo: manda il riepilogo anche se la giornata e' gia' stata inviata (forza), con [PROVA] e senza parse_mode", async () => {
    rispostaSheets = { valueRanges: [GIOCATE_RIEPILOGO, CLASSIFICA, [["x"]], [["chiave", "valore"]]].map((values) => ({ values })) };
    const { bot, st } = nuovoBot();
    st.m.set("token_google", tokenValido);
    st.m.set("ultimo_riepilogo", 12);
    await invia(bot, messaggio(1, "/riepilogo"));
    await svuotaAlarm(bot, st);
    expect(messaggi()).toHaveLength(1);
    expect(messaggi()[0]).toMatch(/^\[PROVA\] /);
    expect(telegram()[0]!.corpo.parse_mode).toBeUndefined();
    expect(chiamate.filter((c) => c.metodo !== "GET" && !c.url.includes("api.telegram.org") && !c.url.includes("oauth2"))).toEqual([]);
  });

  it("/backup: un documento all'owner, e solo letture su Sheets", async () => {
    rispostaSheets = { valueRanges: [GIOCATE_RIEPILOGO, CLASSIFICA, [["x"]]].map((values) => ({ values })) };
    const { bot, st } = nuovoBot();
    st.m.set("token_google", tokenValido);
    await invia(bot, messaggio(1, "/backup"));
    await svuotaAlarm(bot, st);
    expect(telegram().filter((c) => c.url.endsWith("sendDocument"))).toHaveLength(1);
    expect(chiamate.filter((c) => c.metodo !== "GET" && !c.url.includes("api.telegram.org") && !c.url.includes("oauth2"))).toEqual([]);
  });

  it("/backup con Sheets rotto: «Backup fallito» e nessun documento", async () => {
    errorePer = { pezzo: "sheets.googleapis.com", status: 403 };
    const { bot, st } = nuovoBot();
    st.m.set("token_google", tokenValido);
    await invia(bot, messaggio(1, "/backup"));
    await svuotaAlarm(bot, st);
    expect(messaggi()[0]).toMatch(/^\[PROVA\] ⚠️ Backup fallito/);
    expect(telegram().some((c) => c.url.endsWith("sendDocument"))).toBe(false);
  });

  it("/schedine G12: solo nomi e orari (R38), niente pronostici, [PROVA], senza parse_mode", async () => {
    const richieste: string[] = [];
    const { bot, st } = nuovoBot({ SITO: SITO_OK(richieste) });
    await invia(bot, messaggio(1, "/schedine G12"));
    await svuotaAlarm(bot, st);
    expect(richieste).toEqual(["https://sito/api/consegne?giornata=12"]);
    const t = messaggi()[0]!;
    expect(t).toMatch(/^\[PROVA\] 📋 Schedine dal sito - Giornata 12/);
    expect(t).toContain("DARIO: consegnata il 2026-11-22T08:00:00Z (UTC)");
    expect(t).not.toContain("NON DEVE USCIRE");
    expect(telegram()[0]!.corpo.parse_mode).toBeUndefined();
  });

  it("/schedine senza giornata usa quella corrente; sito giu': messaggio d'errore chiaro", async () => {
    const { bot, st } = nuovoBot({ SITO: { fetch: async () => json({}, 500) } });
    await invia(bot, messaggio(1, "/schedine"));
    await svuotaAlarm(bot, st);
    expect(messaggi()[0]).toBe("[PROVA] ❌ Non riesco a leggere le schedine dal sito.");
  });

  it("i tre comandi sono solo per l'owner: un altro utente non riceve nulla e non scrive in storage", async () => {
    const { bot, st } = nuovoBot();
    for (const [i, c] of ["/riepilogo", "/backup", "/schedine"].entries()) await invia(bot, messaggio(i + 1, c, ALTRO));
    expect(chiamate).toEqual([]);
    expect(st.m.size).toBe(0);
  });
});

describe("difetti della revisione (tappa 3)", () => {
  it("punto 3: se l'invio fallisce la voce `partite` e' gia' in coda", async () => {
    const { bot, st } = nuovoBot();
    await invia(bot, messaggio(1, "/start"));
    await invia(bot, callback(2, "menu_manuale"));
    errorePer = { pezzo: "sendMessage", status: 400 };
    const errore = vi.spyOn(console, "error").mockImplementation(() => {});
    await invia(bot, callback(3, "manualeg_12"));
    errore.mockRestore();
    expect((st.m.get("coda") as Voce[]).map((v) => v.passo)).toEqual(["partite"]);
  });

  it("punto 5: i dati di una giornata vecchia non si applicano alla scelta per un'altra giornata", async () => {
    const squadre = (c: string) => ({ matches: [{ utcDate: "2026-11-22T14:00:00Z", homeTeam: { name: c }, awayTeam: { name: "Ospite" } }] });
    const { bot, st } = nuovoBot();
    await invia(bot, messaggio(1, "/start"));
    await invia(bot, callback(2, "menu_manuale"));
    await invia(bot, callback(3, "manualeg_10"));
    await invia(bot, messaggio(4, "/start"));
    await invia(bot, callback(5, "menu_manuale"));
    await invia(bot, callback(6, "manualeg_11"));
    rispostaFootball = squadre("SquadraG10");
    await bot.alarm(); // voce di G10: va scartata
    expect((st.m.get(CONV) as { attesa?: string }).attesa).toBe("partite_manuale");
    rispostaFootball = squadre("SquadraG11");
    await bot.alarm();
    const stato = st.m.get(CONV) as { stato: string; giornata: string; partite: { casa_full: string }[] };
    expect(stato.stato).toBe("SCELTA_PARTITA_MANUALE");
    expect(stato.partite.map((p) => p.casa_full)).toEqual(["SquadraG11"]);
  });

  it("punto 6: /schedine con una giornata fuori da 1-38 risponde e non accoda niente", async () => {
    const { bot, st } = nuovoBot();
    for (const [i, g] of ["G0", "G39", "G99", "abc"].entries()) await invia(bot, messaggio(i + 1, `/schedine ${g}`));
    expect(messaggi()).toEqual(Array(4).fill("Giornata non valida: usa /schedine G<numero da 1 a 38>"));
    expect(st.m.get("coda") ?? []).toEqual([]);
  });

  it("punto 8: il passo `giornata` accoda due catene indipendenti, N e N-1", async () => {
    const { bot, st } = nuovoBot();
    st.m.set("coda", [{ quando: T0, passo: "giornata", argomenti: { chat: CHAT, giro: 5, catena: "giornata" } } satisfies Voce]);
    await bot.alarm();
    const coda = st.m.get("coda") as Voce[];
    expect(coda.map((v) => [v.passo, v.argomenti.giornata, v.argomenti.giro, v.argomenti.precedente, v.argomenti.poi])).toEqual([
      ["token", 12, "5-12", undefined, undefined], ["token", 11, "5-11", true, undefined],
    ]);
  });
});

describe("bottoni", () => {
  const testi = () => telegram().filter((c) => c.corpo.text).map((c) => c.corpo.text as string);
  const tutti = () => chiamate.filter((c) => c.url.endsWith("sendMessage"));

  it("/start manda anche la tastiera fissa: 9 bottoni in 3 righe, sempre visibile", async () => {
    const { bot } = nuovoBot();
    await invia(bot, messaggio(1, "/start"));
    const fissa = tutti().find((c) => (c.corpo as { reply_markup?: { keyboard?: unknown } }).reply_markup?.keyboard)!;
    const rm = fissa.corpo.reply_markup as { keyboard: { text: string }[][]; resize_keyboard: boolean; is_persistent: boolean };
    expect(rm.keyboard.map((r) => r.length)).toEqual([3, 3, 3]);
    expect(rm.resize_keyboard && rm.is_persistent).toBe(true);
    expect(tutti().indexOf(fissa)).toBe(1); // dopo il menu
  });

  it("/menu rimanda la tastiera fissa", async () => {
    const { bot } = nuovoBot();
    await invia(bot, messaggio(1, "/menu"));
    expect(tutti()).toHaveLength(1);
    expect((tutti()[0]!.corpo.reply_markup as { keyboard: unknown[] }).keyboard).toHaveLength(3);
  });

  it("«📊 Stato» vale /status; «🏠 Menu» vale /start; un testo qualsiasi resta ignorato", async () => {
    const { bot, st } = nuovoBot();
    await invia(bot, messaggio(1, "📊 Stato"));
    expect((st.m.get("coda") as Voce[]).map((v) => [v.passo, v.argomenti.catena])).toEqual([["token", "status"]]);
    await invia(bot, messaggio(2, "🏠 Menu"));
    expect(testi()).toContain("👋 *Menu Principale Toto-Amici*\nCosa vuoi fare?");
    const prima = tutti().length;
    await invia(bot, messaggio(3, "ciao"));
    expect(tutti()).toHaveLength(prima);
  });

  it("«📥 Importa» chiede la giornata con 38 bottoni; la scelta fa /importa G13", async () => {
    const { bot } = nuovoBot();
    await invia(bot, messaggio(1, "📥 Importa"));
    const kb = (tutti()[0]!.corpo.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard.flat();
    expect(kb.filter((b) => b.callback_data.startsWith("cmd_importa_"))).toHaveLength(38);
    await invia(bot, callback(2, "cmd_importa_13"));
    expect(testi().join("\n")).toContain("Copia del foglio non configurata"); // /importa G13 e' partito (qui senza copia)
  });

  it("«🔑 Password» e «✏️ Correggi» chiedono il giocatore; la scelta parte come il comando scritto", async () => {
    const { bot } = nuovoBot();
    await invia(bot, messaggio(1, "🔑 Password"));
    await invia(bot, messaggio(2, "✏️ Correggi"));
    const nomi = tutti().map((c) => (c.corpo.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard.flat().map((b) => b.callback_data));
    expect(nomi[0]).toContain("cmd_pw_silvio");
    expect(nomi[1]).toContain("cmd_corr_silvio");
    await invia(bot, callback(3, "cmd_pw_silvio"));
    expect(testi().join("\n")).toContain("Password di SILVIO");
    await invia(bot, callback(4, "cmd_corr_silvio"));
    expect(testi().join("\n")).toContain("Copia del foglio non configurata");
  });

  it("scelte non valide o «Annulla»: nessun comando", async () => {
    const { bot, st } = nuovoBot();
    for (const [i, d] of ["cmd_importa_99", "cmd_pw_pippo", "cmd_annulla", "cmd_boh"].entries()) await invia(bot, callback(i + 1, d));
    expect(tutti()).toHaveLength(0);
    expect(st.m.get("coda") ?? []).toEqual([]);
  });

  it("i bottoni di un non-admin non fanno niente", async () => {
    const { bot } = nuovoBot();
    await invia(bot, messaggio(1, "📊 Stato", ALTRO));
    await invia(bot, callback(2, "cmd_importa_13", ALTRO));
    expect(chiamate).toHaveLength(0);
  });
});
