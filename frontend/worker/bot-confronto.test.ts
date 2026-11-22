// Prove del passo 6 del bot di prova: menu "Aggiorna risultati" e catena del confronto (token, leggi, calcola, confronta).
// DO vero con storage finto e fetch finto, come bot-webhook.test.ts. Dati sintetici: nessun dato vero nel repo.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class { ctx: unknown; env: unknown; constructor(ctx: unknown, env: unknown) { this.ctx = ctx; this.env = env; } },
}));

import { calcolaGiornata, type Cella, type EsitoCalcolo, type Partita } from "./calcolo";
import { BotDO } from "./bot/do";
import { celleUguali, confrontaConFoglio, testoConfronto } from "./bot/confronto";
import type { TokenGoogle } from "./bot/google";

const OWNER = 111;
const T0 = Date.UTC(2026, 10, 22, 12, 0, 0);
const tokenValido: TokenGoogle = { valore: "token-finto", scade: T0 + 50 * 60_000 };

// --- Dati sintetici: giornate mescolate, righe corte (R10), "Giornata 120" che non e' la 12 (R11) ---
const squadra = (name: string, shortName: string) => ({ name, shortName });
const partita = (c: [string, string], o: [string, string], gc: number | null, go: number | null, status = "FINISHED"): Partita => ({
  homeTeam: squadra(...c), awayTeam: squadra(...o), status, score: { fullTime: { home: gc, away: go } },
});
const PARTITE: Partita[] = [
  partita(["AC Milan", "Milan"], ["FC Internazionale Milano", "Inter"], 2, 1),
  partita(["Juventus FC", "Juventus"], ["SSC Napoli", "Napoli"], 0, 0),
  partita(["AS Roma", "Roma"], ["SS Lazio", "Lazio"], null, null, "TIMED"),
];
const INTESTAZIONE: Cella[] = ["Giornata", "Giocatore", "Partita", "Tipologia", "Pronostico", "Quota", "Esito", "Vincita", "Punti"];
const GIOCATE_INIZIALI: Cella[][] = [
  INTESTAZIONE,
  ["Giornata 1", "Dario", "Milan - Inter", "", "1", "1,50", "✅ VINTA", "", "1"],
  ["Giornata 12", "Mario", "Milan - Inter", "", "1", "1,50"],
  ["Giornata 120", "Mario", "Milan - Inter", "", "2", "2,00", "❌ PERSA", "", "0"],
  ["Giornata 12", "Mario", "Juve - Napoli", "", "X", "3,00", "", "20,00"],
  ["Giornata 12", "Dario", "Roma - Lazio", "", "1", "2,00"],
  ["Giornata 2", "Dario", "Milan - Inter", "", "1", "1,50"],
  ["Giornata 12", "Dario", "Milan - Inter", "", "2", "2,00"],
  [],
  ["Giornata 12", "Paolo", "Atalanta Venezia", "", "1", "1,80"],
];
const CLASSIFICA_INIZIALE: Cella[][] = [["Giocatore", "Punti Totali", "Giornata 1"], ["DARIO", "1", "1"], ["MARIO", "0", ""]];
const CASSA_CHIUSA: Cella[][] = [
  ["Giornata", "Descrizione", "Entrate", "Saldo Totale"],
  ["Giornata 12", "MARIO chiude la schedina!", "10,00 €", "10,00 €"],
];
const STATO: Cella[][] = [["chiave", "valore"]];

const comeFoglio = (x: Cella): Cella => (typeof x === "number" ? String(x).replace(".", ",") : x); // FORMATTED_VALUE all'italiana

/** Il foglio com'e' DOPO il calcolo di Render: celle G e I applicate, classifica riscritta, tutto in testo italiano. */
function foglioDopoRender(esito: EsitoCalcolo) {
  const giocate = GIOCATE_INIZIALI.map((r) => [...r]);
  for (const { range, values } of esito.celle) {
    const m = /^Giocate!([GI])(\d+)$/.exec(range)!;
    const riga = giocate[Number(m[2]) - 1]!;
    const col = m[1] === "G" ? 6 : 8;
    while (riga.length <= col) riga.push("");
    riga[col] = comeFoglio(values[0]![0]);
  }
  return { giocate, classifica: esito.classifica!.map((r) => r.map(comeFoglio)), cassa: [...CASSA_CHIUSA, ...esito.cassaNuove] };
}

const calcolaCompleto = (giocate: Cella[][] = GIOCATE_INIZIALI, classifica: Cella[][] = CLASSIFICA_INIZIALE, cassa: Cella[][] = CASSA_CHIUSA) =>
  calcolaGiornata({ giornata: 12, partite: PARTITE, righeStato: STATO, righeGiocate: giocate, righeClassifica: classifica, righeCassa: cassa, sheetIdGiocate: 77 });

describe("calcolaGiornata su array sparso", () => {
  it("righe filtrate con gli indici originali: stesso EsitoCalcolo che sulle righe complete", () => {
    const completo = calcolaCompleto();
    const sparso: Cella[][] = [];
    GIOCATE_INIZIALI.forEach((r, i) => { if (r[0] === "Giornata 12") sparso[i] = r; });
    expect(Object.keys(sparso).length).toBeLessThan(GIOCATE_INIZIALI.length);
    expect(calcolaCompleto(sparso)).toEqual(completo);
    expect(completo.celle.length).toBeGreaterThan(0);
    expect(completo.celle.map((c) => c.range)).toContain("Giocate!G10"); // la riga di Paolo (partita illeggibile) e' in fondo
  });
});

describe("celleUguali", () => {
  it.each<[Cella, Cella, boolean]>([
    ["12,5", 12.5, true], ["1.200", 1200, true], ["3", 3.001, true], ["3", 3.01, false],
    ["", 0, false], ["abc", 0, false], [undefined, 0, false], [undefined, "", true], [" ", undefined, true],
    [" ✅ VINTA ", "✅ VINTA", true], ["✅ VINTA", "❌ PERSA", false], ["Giornata 3", "giornata 3", false],
  ])("foglio %j contro calcolato %j: %s", (f, c, atteso) => expect(celleUguali(f, c)).toBe(atteso));
});

// --- Il DO ---
function storageFinto() {
  const m = new Map<string, unknown>();
  let alarm: number | null = null;
  return {
    m, get alarm() { return alarm; },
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

interface Chiamata { url: string; metodo: string; corpo: Record<string, unknown> }
let chiamate: Chiamata[];
let foglio: { giocate: Cella[][]; classifica: Cella[][]; cassa: Cella[][] };
let footballRotto: boolean;
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
  chiamate = [];
  footballRotto = false;
  foglio = { giocate: GIOCATE_INIZIALI, classifica: CLASSIFICA_INIZIALE, cassa: CASSA_CHIUSA };
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = decodeURIComponent(String(input));
    const corpo = typeof init?.body === "string" && url.includes("telegram") ? JSON.parse(init.body) : {};
    chiamate.push({ url, metodo: init?.method ?? "GET", corpo });
    if (url.includes("api.telegram.org")) return json({ ok: true });
    if (url.includes("football-data.org")) return footballRotto ? json({}, 403) : json({ matches: PARTITE.map((p) => ({ ...p, id: 1, utcDate: "x" })) });
    if (url.includes("values:batchGet")) {
      return json({ valueRanges: [foglio.giocate, foglio.classifica, foglio.cassa, STATO].map((values) => ({ values })) });
    }
    if (url.includes("sheets.googleapis.com")) return json({ sheets: [{ properties: { title: "Classifica", sheetId: 5 } }, { properties: { title: "Giocate", sheetId: 77 } }] });
    throw new Error(`fetch inatteso: ${url}`);
  });
});

function nuovoBot(statoConv: string | null = "MENU") {
  const st = storageFinto();
  if (statoConv) st.m.set(`conv:${OWNER}:${OWNER}`, { stato: statoConv, file_id: [], aggiornato_il: T0 });
  st.m.set("token_google", tokenValido);
  const env = { ADMIN_ID: String(OWNER), TELEGRAM_TOKEN_PROVA: "tg-finto", FOOTBALL_DATA_KEY: "fd-finta", SPREADSHEET_ID: "foglio-finto",
    GOOGLE_SERVICE_ACCOUNT: JSON.stringify({ client_email: "sa@finto.invalid", private_key: "chiave-finta" }) };
  return { bot: new (BotDO as unknown as new (c: unknown, e: unknown) => BotDO)({ storage: st.api }, env), st };
}

const callback = (id: number, data: string) =>
  JSON.stringify({ update_id: id, callback_query: { id: `cb${id}`, data, from: { id: OWNER }, message: { message_id: 55, chat: { id: OWNER } } } });
const telegram = () => chiamate.filter((c) => c.url.includes("api.telegram.org"));
const metodo = (c: Chiamata) => c.url.split("/").pop();

async function invia(bot: BotDO, corpo: string) {
  await bot.riceviUpdate(corpo);
  await (bot as unknown as { catena: Promise<void> }).catena;
}
async function svuotaAlarm(bot: BotDO, st: ReturnType<typeof storageFinto>) {
  let n = 0;
  while (st.alarm !== null && n < 10) { await bot.alarm(); n++; }
  return n;
}

describe("menu Aggiorna risultati", () => {
  it("menu_aggiorna: modifica il messaggio con la tastiera 1-38 di gestisci_menu", async () => {
    const { bot } = nuovoBot();
    await invia(bot, callback(1, "menu_aggiorna"));
    expect(telegram().map(metodo)).toEqual(["answerCallbackQuery", "editMessageText"]);
    expect(telegram()[0]!.corpo).toEqual({ callback_query_id: "cb1" });
    const e = telegram()[1]!.corpo as { chat_id: number; message_id: number; text: string; reply_markup: { inline_keyboard: { text: string; callback_data: string }[][] } };
    expect(e).toMatchObject({ chat_id: OWNER, message_id: 55, text: "📅 Quale **Giornata** vuoi aggiornare e calcolare?" });
    const tastiera = e.reply_markup.inline_keyboard;
    expect(tastiera.map((r) => r.length)).toEqual([5, 5, 5, 5, 5, 5, 5, 3, 1]);
    expect(tastiera.slice(0, 8).flat().map((b) => b.callback_data)).toEqual(Array.from({ length: 38 }, (_, i) => `update_${i + 1}`));
    expect(tastiera.slice(0, 8).flat().map((b) => b.text)).toEqual(Array.from({ length: 38 }, (_, i) => String(i + 1)));
    expect(tastiera[8]).toEqual([{ text: "❌ Annulla", callback_data: "annulla_azione" }]);
  });

  it("annulla_azione: risponde al callback e scrive il testo di annulla_azione_callback, senza tastiera", async () => {
    const { bot } = nuovoBot("SCELTA_GIORNATA_UPDATE");
    await invia(bot, callback(1, "annulla_azione"));
    expect(telegram().map(metodo)).toEqual(["answerCallbackQuery", "editMessageText"]);
    expect(telegram()[1]!.corpo.text).toBe("❌ Operazione annullata. Scrivi /start per riaprire il menu.");
    expect(telegram()[1]!.corpo.reply_markup).toBeUndefined();
  });

  it("una giornata fuori da 1-38 non avvia niente", async () => {
    const { bot, st } = nuovoBot();
    await invia(bot, callback(1, "update_39"));
    expect(st.m.get("coda")).toBeUndefined();
    expect(telegram().map(metodo)).toEqual(["answerCallbackQuery"]);
  });
});

describe("catena del confronto", () => {
  async function confronto(bot: BotDO, st: ReturnType<typeof storageFinto>) {
    await invia(bot, callback(7, "update_12"));
    return svuotaAlarm(bot, st);
  }

  it("foglio uguale al ricalcolo: un passo per alarm, 0 differenze, report con [PROVA]", async () => {
    foglio = foglioDopoRender(calcolaCompleto());
    const { bot, st } = nuovoBot("SCELTA_GIORNATA_UPDATE");
    await invia(bot, callback(7, "update_12"));
    expect(telegram().map(metodo)).toEqual(["answerCallbackQuery", "editMessageText"]);
    expect(telegram()[1]!.corpo.text).toBe("⏳ Aggiornamento manuale Giornata 12...");
    const passi = () => (st.m.get("coda") as { passo: string }[]).map((v) => v.passo);
    expect(passi()).toEqual(["token"]);
    await bot.alarm(); expect(passi()).toEqual(["leggi"]);
    await bot.alarm(); expect(passi()).toEqual(["calcola"]);
    expect(st.m.get("dati:7")).toBeDefined();
    await bot.alarm(); expect(passi()).toEqual(["confronta"]);
    expect(st.m.get("dati:7:esito")).toBeDefined();
    expect(telegram()).toHaveLength(2); // ancora niente messaggio finale
    await bot.alarm();
    expect(passi()).toEqual([]);
    const finali = telegram().slice(2);
    expect(finali.map(metodo)).toEqual(["sendMessage", "sendMessage"]);
    expect(finali[0]!.corpo.text).toMatch(/^\[PROVA\] 📊 \*REPORT GIORNATA 12\*/);
    expect(finali[0]!.corpo.text).toContain("MARIO");
    expect(finali[1]!.corpo.text).toBe("[PROVA] 🔍 *Confronto Giornata 12 con il foglio*\n✅ 0 differenze: il foglio e' uguale al ricalcolo.");
    expect([...st.m.keys()].filter((k) => k.startsWith("dati:"))).toEqual([]);
  });

  it("solo letture: Sheets sempre GET (2 richieste), Football 1, nessun altro metodo verso Sheets", async () => {
    foglio = foglioDopoRender(calcolaCompleto());
    const { bot, st } = nuovoBot("SCELTA_GIORNATA_UPDATE");
    await confronto(bot, st);
    const sheets = chiamate.filter((c) => c.url.includes("sheets.googleapis.com"));
    expect(sheets.map((c) => c.metodo)).toEqual(["GET", "GET"]);
    expect(sheets[0]!.url).toContain("ranges=Giocate!A:I&ranges=Classifica&ranges=Cassa!A:D&ranges=Stato!A:B");
    expect(chiamate.filter((c) => c.url.includes("football-data.org")).map((c) => c.url)).toEqual(["https://api.football-data.org/v4/competitions/SA/matches?matchday=12"]);
  });

  it("una cella G diversa nel foglio: 1 differenza, con cella, valore nel foglio e calcolato", async () => {
    foglio = foglioDopoRender(calcolaCompleto());
    foglio.giocate = foglio.giocate.map((r) => [...r]);
    foglio.giocate[2]![6] = "❌ PERSA"; // riga di Mario, Milan - Inter 1: il calcolo dice VINTA
    const { bot, st } = nuovoBot("SCELTA_GIORNATA_UPDATE");
    await confronto(bot, st);
    const testo = telegram().at(-1)!.corpo.text as string;
    expect(testo).toContain("⚠️ 1 differenza (prime 1):");
    expect(testo).toContain("- Giocate!G3: foglio ❌ PERSA · calcolato ✅ VINTA");
  });

  it("Classifica diversa e Cassa da scrivere sono differenze; il testo del foglio e' escapato", async () => {
    foglio = foglioDopoRender(calcolaCompleto());
    foglio.classifica = foglio.classifica.map((r) => [...r]);
    foglio.classifica[1]![1] = "9_9"; // totale di una riga
    foglio.cassa = [CASSA_CHIUSA[0]!]; // Render non ha scritto la vincita
    const { bot, st } = nuovoBot("SCELTA_GIORNATA_UPDATE");
    await confronto(bot, st);
    const testo = telegram().at(-1)!.corpo.text as string;
    expect(testo).toContain("differenze (prime");
    expect(testo).toMatch(/- Classifica!B2: foglio 9\\_9 · calcolato \d+/);
    expect(testo).toContain("- Cassa (riga da aggiungere): foglio (assente) · calcolato Giornata 12 | MARIO chiude la schedina!");
  });

  it("piu' di 10 differenze: se ne mostrano 10 e si dice quante altre", () => {
    const celle = Array.from({ length: 13 }, (_, i) => ({ range: `Giocate!I${i + 2}`, values: [[1]] }));
    const giocate = Array.from({ length: 13 }, (_, i) => [i + 1, ["", "", "", "", "", "", "", "", "9"]] as const);
    const diff = confrontaConFoglio({ celle, classifica: null, cassaNuove: [] }, giocate, null);
    expect(diff).toHaveLength(13);
    const testo = testoConfronto(12, diff);
    expect(testo.split("\n").filter((r) => r.startsWith("- Giocate"))).toHaveLength(10);
    expect(testo).toContain("13 differenze (prime 10)");
  });

  it("Football-Data non risponde: errore alla chat, catena ferma, dati ripuliti", async () => {
    footballRotto = true;
    const errore = vi.spyOn(console, "error").mockImplementation(() => {});
    const { bot, st } = nuovoBot("SCELTA_GIORNATA_UPDATE");
    const fine = confronto(bot, st);
    await vi.runAllTimersAsync();
    await fine;
    const ultimo = telegram().at(-1)!.corpo.text as string;
    expect(ultimo).toMatch(/^❌ Errore durante il confronto della Giornata 12: /);
    expect(st.alarm).toBeNull();
    expect([...st.m.keys()].filter((k) => k.startsWith("dati:"))).toEqual([]);
    errore.mockRestore();
  });
});
