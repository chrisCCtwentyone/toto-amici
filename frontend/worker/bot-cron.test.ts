// Prove del passo 7 del bot di prova: slot del cron, segnalibri e giro automatico del confronto (impronta, N e N-1).
// DO vero con storage finto e fetch finto, come bot-webhook.test.ts. Dati sintetici: nessun dato vero nel repo.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class { ctx: unknown; env: unknown; constructor(ctx: unknown, env: unknown) { this.ctx = ctx; this.env = env; } },
}));

import { calcolaGiornata, type Cella, type EsitoCalcolo, type Partita } from "./calcolo";
import { BotDO } from "./bot/do";
import { lavoriDovuti } from "./bot/lavori";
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
let giornataFootball: number;
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
  chiamate = [];
  footballRotto = false;
  giornataFootball = 12;
  foglio = { giocate: GIOCATE_INIZIALI, classifica: CLASSIFICA_INIZIALE, cassa: CASSA_CHIUSA };
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = decodeURIComponent(String(input));
    const corpo = typeof init?.body === "string" && url.includes("telegram") ? JSON.parse(init.body) : {};
    chiamate.push({ url, metodo: init?.method ?? "GET", corpo });
    if (url.includes("api.telegram.org")) return json({ ok: true });
    if (url.includes("football-data.org")) {
      if (footballRotto) return json({}, 403);
      return url.includes("/matches") ? json({ matches: PARTITE.map((p) => ({ ...p, id: 1, utcDate: "x" })) })
        : json({ currentSeason: { currentMatchday: giornataFootball } });
    }
    if (url.includes("values:batchGet")) {
      return json({ valueRanges: [foglio.giocate, foglio.classifica, foglio.cassa, STATO].map((values) => ({ values })) });
    }
    if (url.includes("sheets.googleapis.com")) return json({ sheets: [{ properties: { title: "Classifica", sheetId: 5 } }, { properties: { title: "Giocate", sheetId: 77 } }] });
    throw new Error(`fetch inatteso: ${url}`);
  });
});

function nuovoBot() {
  const st = storageFinto();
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


// 2026-11-22 08:03 a Roma (CET, UTC+1) = 07:03 UTC: slot "confronto"; 08:10 e' lo slot "anomalie" (non ancora portato).
const SLOT_0803 = Date.UTC(2026, 10, 22, 7, 3);
const SLOT_ANOMALIE = Date.UTC(2026, 10, 22, 11, 10); // 12:10 Roma: solo anomalie
const SENZA_SLOT = Date.UTC(2026, 10, 22, 2, 30); // 03:30 Roma: pausa notturna, nessun lavoro (alle 08:30 c'e' la pubblicazione)
const CHIAVE_0803 = "fatto:confronto:2026-11-22:08:03";

const testi = () => telegram().map((c) => String(c.corpo.text ?? ""));
const impronteSalvate = (st: ReturnType<typeof storageFinto>) => [...st.m].filter(([k]) => k.startsWith("impronta:"));

async function giroAutomatico(bot: BotDO, st: ReturnType<typeof storageFinto>, quando = SLOT_0803) {
  await bot.cron(quando, lavoriDovuti(quando));
  await svuotaAlarm(bot, st);
}

describe("sveglia del DO dal Worker", () => {
  it("nessuno slot dovuto: il Worker non sveglia il DO", async () => {
    const { default: worker } = await import("./bot/index");
    const cron = vi.fn(async () => {});
    const env = { BOT: { idFromName: () => "id", get: () => ({ cron }) } };
    const ctx = { waitUntil: vi.fn() };
    await worker.scheduled({ scheduledTime: SENZA_SLOT } as ScheduledController, env as never, ctx as never);
    expect(cron).not.toHaveBeenCalled();
    await worker.scheduled({ scheduledTime: SLOT_0803 } as ScheduledController, env as never, ctx as never);
    expect(cron).toHaveBeenCalledWith(SLOT_0803, expect.arrayContaining([expect.objectContaining({ lavoro: "confronto" })]));
  });
});

describe("lavori dovuti nel DO", () => {
  it("lo stesso slot dovuto due volte (tick di recupero): il lavoro parte una volta sola", async () => {
    const { bot, st } = nuovoBot();
    await bot.cron(SLOT_0803, lavoriDovuti(SLOT_0803));
    await bot.cron(SLOT_0803 + 5 * 60_000, lavoriDovuti(SLOT_0803 + 5 * 60_000));
    expect(st.m.has(CHIAVE_0803)).toBe(true);
    expect((st.m.get("coda") as unknown[]).length).toBe(1);
    await svuotaAlarm(bot, st);
    await bot.cron(SLOT_0803 + 6 * 60_000, lavoriDovuti(SLOT_0803 + 6 * 60_000));
    expect(st.alarm).toBeNull();
  });

  it("nessuno slot dovuto: niente segnalibro e niente avvio", async () => {
    const { bot, st } = nuovoBot();
    await bot.cron(SENZA_SLOT, lavoriDovuti(SENZA_SLOT));
    expect([...st.m.keys()].filter((k) => k.startsWith("fatto:") && !k.startsWith("fatto:pubblica"))).toEqual([]);
    expect(st.alarm).toBeNull();
  });

  it("cancella i segnalibri piu' vecchi di 7 giorni e tiene gli altri", async () => {
    const { bot, st } = nuovoBot();
    st.m.set("fatto:confronto:2026-11-14:08:03", 1); // 8 giorni prima
    st.m.set("fatto:confronto:2026-11-15:08:03", 1); // 7 giorni prima: resta
    st.m.set("fatto:confronto:2026-11-21:23:03", 1);
    await bot.cron(SLOT_0803, lavoriDovuti(SLOT_0803));
    expect([...st.m.keys()].filter((k) => k.startsWith("fatto:") && !k.startsWith("fatto:pubblica") && !k.startsWith("fatto:importa")).sort()).toEqual(
      ["fatto:confronto:2026-11-15:08:03", "fatto:confronto:2026-11-21:23:03", CHIAVE_0803]);
  });
});

describe("giro automatico del confronto", () => {
  it("prima volta: N e N-1 mandano messaggi [PROVA] con le intestazioni del Python, e salvano l'impronta per giornata", async () => {
    foglio = foglioDopoRender(calcolaCompleto());
    const { bot, st } = nuovoBot();
    await giroAutomatico(bot, st);
    const t = testi();
    expect(t.every((x) => x.startsWith("[PROVA] "))).toBe(true);
    expect(t.some((x) => x.startsWith("[PROVA] ⏰ **AUTO UPDATE (G.12)**\n\n"))).toBe(true);
    expect(t.some((x) => x.startsWith("[PROVA] 🔁 *Ricontrollo giornata precedente*\n"))).toBe(true);
    expect(telegram().every((c) => c.corpo.chat_id === OWNER)).toBe(true);
    expect(impronteSalvate(st).map(([k]) => k).sort()).toEqual(["impronta:11", "impronta:12"]);
    expect(String(st.m.get("impronta:12"))).toMatch(/^12\|[0-9a-f]{16}$/);
    expect([...st.m.keys()].filter((k) => k.startsWith("dati:"))).toEqual([]);
  });

  it("impronta uguale e 0 differenze: nessun messaggio", async () => {
    foglio = foglioDopoRender(calcolaCompleto());
    const { bot, st } = nuovoBot();
    await giroAutomatico(bot, st);
    chiamate = [];
    await giroAutomatico(bot, st, Date.UTC(2026, 10, 22, 16, 33)); // slot 17:33, un altro segnalibro
    // Il foglio dei test e' quello dopo il calcolo della 12: la 11 (senza righe) ha differenze sue, quindi si guarda solo la 12.
    expect(testi().filter((x) => /AUTO UPDATE|Giornata 12|GIORNATA 12/.test(x))).toEqual([]);
  });

  it("impronta cambiata: messaggi anche con 0 differenze", async () => {
    foglio = foglioDopoRender(calcolaCompleto());
    const { bot, st } = nuovoBot();
    await giroAutomatico(bot, st);
    st.m.set("impronta:12", "12|0000000000000000");
    chiamate = [];
    await giroAutomatico(bot, st, Date.UTC(2026, 10, 22, 16, 33));
    const t = testi();
    expect(t.filter((x) => x.includes("AUTO UPDATE (G.12)"))).toHaveLength(1);
    expect(t.some((x) => x.includes("0 differenze"))).toBe(true);
    expect(String(st.m.get("impronta:12"))).not.toBe("12|0000000000000000");
  });

  it("differenze col foglio con impronta uguale: messaggi lo stesso", async () => {
    foglio = foglioDopoRender(calcolaCompleto());
    const { bot, st } = nuovoBot();
    await giroAutomatico(bot, st);
    foglio = { ...foglio, classifica: foglio.classifica.map((r, i) => (i === 1 ? ["DARIO", "99", ...r.slice(2)] : r)) };
    chiamate = [];
    await giroAutomatico(bot, st, Date.UTC(2026, 10, 22, 16, 33));
    const t = testi();
    expect(t.some((x) => x.includes("AUTO UPDATE (G.12)"))).toBe(true);
    expect(t.some((x) => /differenz/.test(x) && x.includes("Classifica!B2"))).toBe(true);
  });

  it("Football-Data non risponde: avviso all'owner, nessun calcolo, nessuna impronta", async () => {
    footballRotto = true;
    const { bot, st } = nuovoBot();
    await giroAutomatico(bot, st);
    expect(telegram()).toHaveLength(1);
    expect(telegram()[0]!.corpo.chat_id).toBe(OWNER);
    expect(String(telegram()[0]!.corpo.text)).toMatch(/^\[PROVA\] ❌ Errore durante il aggiornamento automatico/);
    expect(chiamate.some((c) => c.url.includes("sheets.googleapis.com"))).toBe(false);
    expect(impronteSalvate(st)).toEqual([]);
  });

  it("il giro manuale non tocca l'impronta e manda sempre tutto", async () => {
    foglio = foglioDopoRender(calcolaCompleto());
    const { bot, st } = nuovoBot();
    st.m.set(`conv:${OWNER}:${OWNER}`, { stato: "SCELTA_GIORNATA_UPDATE", file_id: [], aggiornato_il: T0 });
    await invia(bot, callback(7, "update_12"));
    await svuotaAlarm(bot, st);
    expect(impronteSalvate(st)).toEqual([]);
    expect(testi().filter((x) => x.startsWith("[PROVA] "))).toHaveLength(2);
  });
});

// --- Promemoria, anomalie, riepilogo, backup: giro felice, segnalibro, errore all'owner ---

const T_PROMEMORIA = Date.UTC(2026, 10, 22, 9, 2); // 10:02 Roma
const T_RIEPILOGO = Date.UTC(2026, 10, 22, 8, 17); // 09:17 Roma
const T_BACKUP = Date.UTC(2026, 10, 23, 8, 5); // lunedi' 09:05 Roma
const T_ANOMALIE = SLOT_ANOMALIE; // 12:10 Roma

interface Rete {
  corrente: number | null; // currentMatchday; null = Football-Data risponde 403
  partiteOggi: unknown[]; partiteGiornata: unknown[];
  giocateAB: Cella[][]; giocateAG: Cella[][];
  fogli: { giocate: Cella[][]; classifica: Cella[][]; cassa: Cella[][] };
  consegne: unknown | null; // null = il sito risponde 500
  sheetsRotto: boolean;
}
let rete: Rete;
let richiesteSito: string[];
const PRIMA_PARTITA_UTC = Date.UTC(2026, 10, 22, 11, 2); // promemoria alle 10:32 UTC

function nuovoBotLavori(extra: Record<string, unknown> = {}) {
  const st = storageFinto();
  st.m.set("token_google", { ...tokenValido, scade: Date.UTC(2027, 0, 1) });
  const SITO = { fetch: async (u: string) => { richiesteSito.push(u); return rete.consegne === null ? json({}, 500) : json(rete.consegne); } };
  const env = { ADMIN_ID: String(OWNER), TELEGRAM_TOKEN_PROVA: "tg-finto", FOOTBALL_DATA_KEY: "fd-finta", SPREADSHEET_ID: "foglio-finto",
    GOOGLE_SERVICE_ACCOUNT: JSON.stringify({ client_email: "sa@finto.invalid", private_key: "chiave-finta" }), SITO, ...extra };
  return { bot: new (BotDO as unknown as new (c: unknown, e: unknown) => BotDO)({ storage: st.api }, env), st };
}

const scritture = () => chiamate.filter((c) => c.metodo !== "GET" && !c.url.includes("api.telegram.org"));
const alOwner = () => telegram().every((c) => c.corpo.chat_id === OWNER || c.url.endsWith("sendDocument"));
const messaggiTesto = () => telegram().filter((c) => c.url.endsWith("sendMessage")).map((c) => String(c.corpo.text));
const documenti = () => telegram().filter((c) => c.url.endsWith("sendDocument"));

/** Fa girare le voci portando l'orologio alla prima voce in coda, finche' la coda e' vuota. */
async function fino(bot: BotDO, st: ReturnType<typeof storageFinto>, max = 12) {
  for (let n = 0; n < max; n++) {
    const coda = (st.m.get("coda") as { quando: number }[] | undefined) ?? [];
    if (!coda.length) return;
    vi.setSystemTime(Math.max(Date.now(), Math.min(...coda.map((v) => v.quando))));
    await bot.alarm();
  }
}

const rigaIn = (n: number, giocatore: string, partita: string, esito: Cella = ""): Cella[] => [`Giornata ${n}`, giocatore, partita, "", "1", "1,50", esito];
const VINTA: Cella[] = ["Giornata 12", "Mario", "Milan - Inter", "", "1", "1,50", "✅ VINTA", "", "1"];

describe("lavori programmati nel DO (solo owner, solo letture, [PROVA])", () => {
  beforeEach(() => {
    richiesteSito = [];
    rete = {
      corrente: 12,
      partiteOggi: [{ utcDate: new Date(PRIMA_PARTITA_UTC).toISOString(), status: "TIMED", matchday: 12 }],
      partiteGiornata: PARTITE.map((p) => ({ ...p, utcDate: new Date(T_ANOMALIE - 60_000).toISOString() })),
      giocateAB: [["Giornata", "Giocatore"], ["Giornata 12", "Mario"]],
      giocateAG: [INTESTAZIONE, rigaIn(12, "Mario", "Milan - Inter", "⏳ IN CORSO")],
      fogli: { giocate: GIOCATE_INIZIALI, classifica: [["Giocatore", "Punti Totali", "Giornata 12"], ["MARIO", "5", "2"], ["DARIO", "3", "1"]], cassa: CASSA_CHIUSA },
      consegne: { giornata: 12, chiusa: false, consegnate: [{ giocatore: "dario", consegnata_il: "2026-11-22T08:00:00Z" }] },
      sheetsRotto: false,
    };
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = decodeURIComponent(String(input));
      const corpo = typeof init?.body === "string" && url.includes("telegram") ? JSON.parse(init.body) : {};
      chiamate.push({ url, metodo: init?.method ?? "GET", corpo });
      if (url.includes("api.telegram.org")) return json({ ok: true });
      if (url.includes("football-data.org")) {
        if (rete.corrente === null) return json({}, 403);
        if (url.includes("dateFrom")) return json({ matches: rete.partiteOggi });
        if (url.includes("/matches")) return json({ matches: rete.partiteGiornata });
        return json({ currentSeason: { currentMatchday: rete.corrente } });
      }
      if (url.includes("sheets.googleapis.com")) {
        if (rete.sheetsRotto) return json({}, 403);
        if (url.includes("values/Giocate!A:B")) return json({ values: rete.giocateAB });
        if (url.includes("values/Giocate!A:G")) return json({ values: rete.giocateAG });
        if (url.includes("values:batchGet")) {
          const f = rete.fogli;
          const v = url.includes("Stato") ? [f.giocate, f.classifica, f.cassa, STATO] : [f.giocate, f.classifica, f.cassa];
          return json({ valueRanges: v.map((values) => ({ values })) });
        }
      }
      throw new Error(`fetch inatteso: ${url}`);
    });
  });

  describe("promemoria", () => {
    // Il promemoria si calcola sulla prima partita di TUTTA la giornata (seconda chiamata a Football-Data, per matchday).
    beforeEach(() => {
      rete.partiteGiornata = [{ ...PARTITE[0]!, utcDate: new Date(PRIMA_PARTITA_UTC).toISOString() }];
    });

    it("giornata gia' iniziata (prima partita ieri): nessun promemoria, come sul Python", async () => {
      vi.setSystemTime(T_PROMEMORIA);
      rete.partiteGiornata = [{ ...PARTITE[0]!, utcDate: new Date(PRIMA_PARTITA_UTC - 24 * 3_600_000).toISOString() },
        { ...PARTITE[1]!, utcDate: new Date(PRIMA_PARTITA_UTC).toISOString() }];
      const { bot, st } = nuovoBotLavori();
      await bot.cron(T_PROMEMORIA, lavoriDovuti(T_PROMEMORIA));
      await bot.alarm();
      expect(st.m.get("coda") ?? []).toHaveLength(0);
      expect(telegram()).toHaveLength(0);
    });

    it("giro felice: programma a prima partita meno 30', poi legge, controlla il sito e manda messaggio e sollecito", async () => {
      vi.setSystemTime(T_PROMEMORIA);
      const { bot, st } = nuovoBotLavori();
      await bot.cron(T_PROMEMORIA, lavoriDovuti(T_PROMEMORIA));
      await bot.alarm(); // passo `programma`
      const coda = st.m.get("coda") as { quando: number; passo: string; argomenti: { programmato?: boolean } }[];
      expect(coda).toHaveLength(1);
      expect(coda[0]).toMatchObject({ quando: PRIMA_PARTITA_UTC - 30 * 60_000, passo: "token" });
      expect(coda[0]!.argomenti.programmato).toBe(true);
      expect(telegram()).toHaveLength(0);
      await fino(bot, st);
      const t = messaggiTesto();
      expect(t).toHaveLength(2);
      expect(t.every((x) => x.startsWith("[PROVA] "))).toBe(true);
      expect(t[0]).toContain("PROMEMORIA GIORNATA 12");
      expect(t[1]).toContain("Mancano ancora:");
      expect(richiesteSito).toEqual(["https://sito/api/consegne?giornata=12"]);
      expect(alOwner()).toBe(true);
      expect(scritture()).toEqual([]);
      expect([...st.m.keys()].filter((k) => k.startsWith("dati:"))).toEqual([]);
    });

    it("lo slot dovuto due volte: la programmazione parte una volta sola", async () => {
      vi.setSystemTime(T_PROMEMORIA);
      const { bot, st } = nuovoBotLavori();
      await bot.cron(T_PROMEMORIA, lavoriDovuti(T_PROMEMORIA));
      await bot.cron(T_PROMEMORIA + 5 * 60_000, lavoriDovuti(T_PROMEMORIA + 5 * 60_000));
      expect(st.m.has("fatto:promemoria:2026-11-22:10:02")).toBe(true);
      expect((st.m.get("coda") as unknown[]).length).toBe(1);
    });

    it("la pulizia del cron non scarta il promemoria programmato per ore dopo", async () => {
      vi.setSystemTime(T_PROMEMORIA);
      const { bot, st } = nuovoBotLavori();
      await bot.cron(T_PROMEMORIA, lavoriDovuti(T_PROMEMORIA));
      await bot.alarm();
      const piuTardi = T_PROMEMORIA + 60 * 60_000; // ancora prima delle 10:32 UTC? no: 10:02 UTC, la voce e' a 10:32 UTC
      vi.setSystemTime(piuTardi);
      await bot.cron(piuTardi, []);
      expect((st.m.get("coda") as unknown[]).length).toBe(1);
      expect(telegram()).toHaveLength(0);
    });

    it("promemoria in ritardo di oltre 25 minuti: scartato dal cron con l'avviso dedicato, non con «Richiesta scaduta»", async () => {
      vi.setSystemTime(T_PROMEMORIA);
      const { bot, st } = nuovoBotLavori();
      await bot.cron(T_PROMEMORIA, lavoriDovuti(T_PROMEMORIA));
      await bot.alarm();
      const tardi = PRIMA_PARTITA_UTC - 30 * 60_000 + 26 * 60_000;
      vi.setSystemTime(tardi);
      await bot.cron(tardi, []);
      expect(st.m.get("coda")).toEqual([]);
      const t = messaggiTesto();
      expect(t).toHaveLength(1);
      expect(t[0]).not.toContain("Richiesta scaduta");
      expect(t[0]).toMatch(/promemoria/i);
    });

    it("nessuna partita oggi: niente in coda e nessun messaggio", async () => {
      rete.partiteOggi = [];
      vi.setSystemTime(T_PROMEMORIA);
      const { bot, st } = nuovoBotLavori();
      await bot.cron(T_PROMEMORIA, lavoriDovuti(T_PROMEMORIA));
      await fino(bot, st);
      expect(st.m.get("coda")).toEqual([]);
      expect(telegram()).toHaveLength(0);
    });

    it("Sheets non risponde: avviso all'owner con [PROVA]", async () => {
      rete.sheetsRotto = true;
      vi.setSystemTime(T_PROMEMORIA);
      const { bot, st } = nuovoBotLavori();
      await bot.cron(T_PROMEMORIA, lavoriDovuti(T_PROMEMORIA));
      await fino(bot, st);
      expect(messaggiTesto()).toHaveLength(1);
      expect(messaggiTesto()[0]).toMatch(/^\[PROVA\] ❌ Errore durante il promemoria delle schedine/);
      expect(alOwner()).toBe(true);
    });

    it("il sito non risponde: il messaggio dice che ha controllato solo il foglio", async () => {
      rete.consegne = null;
      vi.setSystemTime(T_PROMEMORIA);
      const { bot, st } = nuovoBotLavori();
      await bot.cron(T_PROMEMORIA, lavoriDovuti(T_PROMEMORIA));
      await fino(bot, st);
      expect(messaggiTesto()[0]).toContain("Il sito non risponde");
    });
  });

  describe("anomalie", () => {
    const bloccata = () => [{ ...PARTITE[0]!, status: "IN_PLAY", utcDate: new Date(T_ANOMALIE - 4 * 3_600_000).toISOString() }];

    it("giro felice: una partita bloccata e una riga non riconosciuta, un solo messaggio [PROVA] e insieme salvato", async () => {
      rete.partiteGiornata = bloccata();
      rete.giocateAG = [INTESTAZIONE, rigaIn(12, "Mario", "Squadra Inventata - Altra", "⏳ IN CORSO")];
      vi.setSystemTime(T_ANOMALIE);
      const { bot, st } = nuovoBotLavori();
      await bot.cron(T_ANOMALIE, lavoriDovuti(T_ANOMALIE));
      await fino(bot, st);
      const t = messaggiTesto();
      expect(t).toHaveLength(1);
      expect(t[0]).toMatch(/^\[PROVA\] 🔍 \*Controllo automatico Giornata 12\*/);
      expect(t[0]).toContain("Squadra Inventata");
      expect((st.m.get("ultime_anomalie_segnalate") as string[]).length).toBe(2);
      expect(scritture()).toEqual([]);
      expect(alOwner()).toBe(true);
    });

    it("stesse anomalie al giro dopo: nessun nuovo messaggio; slot ripetuto: il lavoro parte una volta", async () => {
      rete.partiteGiornata = bloccata();
      vi.setSystemTime(T_ANOMALIE);
      const { bot, st } = nuovoBotLavori();
      await bot.cron(T_ANOMALIE, lavoriDovuti(T_ANOMALIE));
      await bot.cron(T_ANOMALIE + 5 * 60_000, lavoriDovuti(T_ANOMALIE + 5 * 60_000));
      await fino(bot, st);
      expect(messaggiTesto()).toHaveLength(1);
      expect(st.m.has("fatto:anomalie:2026-11-22:12:10")).toBe(true);
      const T2 = Date.UTC(2026, 10, 22, 15, 10); // 16:10 Roma
      vi.setSystemTime(T2);
      await bot.cron(T2, lavoriDovuti(T2));
      await fino(bot, st);
      expect(messaggiTesto()).toHaveLength(1);
    });

    it("nessuna anomalia: nessun messaggio e nessuna chiave scritta", async () => {
      rete.partiteGiornata = PARTITE.map((p) => ({ ...p, utcDate: new Date(T_ANOMALIE - 60_000).toISOString() }));
      vi.setSystemTime(T_ANOMALIE);
      const { bot, st } = nuovoBotLavori();
      await bot.cron(T_ANOMALIE, lavoriDovuti(T_ANOMALIE));
      await fino(bot, st);
      expect(telegram()).toHaveLength(0);
      expect(st.m.has("ultime_anomalie_segnalate")).toBe(false);
    });

    it("Football-Data non risponde: avviso all'owner", async () => {
      rete.corrente = null;
      vi.setSystemTime(T_ANOMALIE);
      const { bot, st } = nuovoBotLavori();
      await bot.cron(T_ANOMALIE, lavoriDovuti(T_ANOMALIE));
      await fino(bot, st);
      expect(messaggiTesto()).toHaveLength(1);
      expect(messaggiTesto()[0]).toMatch(/^\[PROVA\] ❌ Errore durante il controllo delle anomalie/);
    });
  });

  describe("riepilogo", () => {
    it("giro felice: manda il riepilogo senza parse_mode, con [PROVA], e salva la giornata", async () => {
      rete.fogli = { ...rete.fogli, giocate: [INTESTAZIONE, VINTA] };
      vi.setSystemTime(T_RIEPILOGO);
      const { bot, st } = nuovoBotLavori();
      await bot.cron(T_RIEPILOGO, lavoriDovuti(T_RIEPILOGO));
      await fino(bot, st);
      expect(telegram()).toHaveLength(1);
      expect(String(telegram()[0]!.corpo.text)).toMatch(/^\[PROVA\] 📊 \*Giornata 12 — Riepilogo finale\*/);
      expect(telegram()[0]!.corpo.parse_mode).toBeUndefined();
      expect(st.m.get("ultimo_riepilogo")).toBe(12);
      expect(scritture()).toEqual([]);
    });

    it("segnalibro: slot due volte = un solo riepilogo; il giorno dopo, con ultimo_riepilogo uguale, il job automatico tace", async () => {
      rete.fogli = { ...rete.fogli, giocate: [INTESTAZIONE, VINTA] };
      vi.setSystemTime(T_RIEPILOGO);
      const { bot, st } = nuovoBotLavori();
      await bot.cron(T_RIEPILOGO, lavoriDovuti(T_RIEPILOGO));
      await bot.cron(T_RIEPILOGO + 5 * 60_000, lavoriDovuti(T_RIEPILOGO + 5 * 60_000));
      await fino(bot, st);
      expect(telegram()).toHaveLength(1);
      expect(st.m.has("fatto:riepilogo:2026-11-22:09:17")).toBe(true);
      const domani = Date.UTC(2026, 10, 23, 8, 17);
      vi.setSystemTime(domani);
      await bot.cron(domani, lavoriDovuti(domani));
      await fino(bot, st);
      expect(messaggiTesto()).toHaveLength(1); // il backup del lunedi' e' un documento, non un messaggio
    });

    it("giornata ancora IN CORSO: il job automatico tace", async () => {
      rete.fogli = { ...rete.fogli, giocate: [INTESTAZIONE, ["Giornata 12", "Mario", "Milan - Inter", "", "1", "1,50", "⏳ IN CORSO", "", ""]] };
      vi.setSystemTime(T_RIEPILOGO);
      const { bot, st } = nuovoBotLavori();
      await bot.cron(T_RIEPILOGO, lavoriDovuti(T_RIEPILOGO));
      await fino(bot, st);
      expect(telegram()).toHaveLength(0);
      expect(st.m.has("ultimo_riepilogo")).toBe(false);
    });

    it("Sheets non risponde: avviso all'owner", async () => {
      rete.sheetsRotto = true;
      vi.setSystemTime(T_RIEPILOGO);
      const { bot, st } = nuovoBotLavori();
      await bot.cron(T_RIEPILOGO, lavoriDovuti(T_RIEPILOGO));
      await fino(bot, st);
      expect(messaggiTesto()).toHaveLength(1);
      expect(messaggiTesto()[0]).toMatch(/^\[PROVA\] ❌ Errore durante il riepilogo/);
    });
  });

  describe("backup", () => {
    it("giro felice (lunedi' 09:05): un documento all'owner, dati ripuliti, solo letture", async () => {
      vi.setSystemTime(T_BACKUP);
      const { bot, st } = nuovoBotLavori();
      await bot.cron(T_BACKUP, lavoriDovuti(T_BACKUP));
      await fino(bot, st);
      expect(documenti()).toHaveLength(1);
      expect(messaggiTesto()).toEqual([]);
      expect([...st.m.keys()].filter((k) => k.startsWith("dati:"))).toEqual([]);
      expect(scritture().filter((c) => !c.url.endsWith("sendDocument"))).toEqual([]);
    });

    it("la domenica non c'e' backup; lo slot del lunedi' due volte parte una volta sola", async () => {
      expect(lavoriDovuti(T_RIEPILOGO).some((l) => l.lavoro === "backup")).toBe(false);
      vi.setSystemTime(T_BACKUP);
      const { bot, st } = nuovoBotLavori();
      await bot.cron(T_BACKUP, lavoriDovuti(T_BACKUP));
      await bot.cron(T_BACKUP + 5 * 60_000, lavoriDovuti(T_BACKUP + 5 * 60_000));
      await fino(bot, st);
      expect(documenti()).toHaveLength(1);
      expect(st.m.has("fatto:backup:2026-11-23:09:05")).toBe(true);
    });

    it("errore di lettura: «Backup fallito» all'owner, con [PROVA]", async () => {
      rete.sheetsRotto = true;
      vi.setSystemTime(T_BACKUP);
      const { bot, st } = nuovoBotLavori();
      await bot.cron(T_BACKUP, lavoriDovuti(T_BACKUP));
      await fino(bot, st);
      expect(messaggiTesto()).toHaveLength(1);
      expect(messaggiTesto()[0]).toMatch(/^\[PROVA\] ⚠️ Backup fallito: /);
      expect(documenti()).toHaveLength(0);
    });
  });
});

describe("scrittura in ombra: /ombra G12", () => {
  const messaggio = (id: number, testo: string) => JSON.stringify({ update_id: id, message: { text: testo, from: { id: OWNER }, chat: { id: OWNER } } });
  const botConCopia = (idCopia: string | undefined) => {
    const st = storageFinto();
    st.m.set("token_google", tokenValido);
    st.m.set("token_google_scrittura", tokenValido);
    const env = { ADMIN_ID: String(OWNER), TELEGRAM_TOKEN_PROVA: "tg-finto", FOOTBALL_DATA_KEY: "fd-finta", SPREADSHEET_ID: "foglio-finto",
      ...(idCopia ? { SPREADSHEET_ID_COPIA: idCopia } : {}),
      GOOGLE_SERVICE_ACCOUNT: JSON.stringify({ client_email: "sa@finto.invalid", private_key: "chiave-finta" }) };
    return { bot: new (BotDO as unknown as new (c: unknown, e: unknown) => BotDO)({ storage: st.api }, env), st };
  };
  const scritture = () => chiamate.filter((c) => c.metodo !== "GET" && c.url.includes("sheets.googleapis.com"));
  const testi = () => telegram().filter((c) => metodo(c) === "sendMessage").map((c) => String(c.corpo.text));

  it("scrive solo sulla copia, mai sul foglio vero, e la rilettura da' 0 differenze", async () => {
    // La copia, dopo la scrittura, e' come il foglio dopo Render: la rilettura la riceve cosi'.
    foglio = foglioDopoRender(calcolaCompleto());
    const { bot, st } = botConCopia("copia-finta");
    await invia(bot, messaggio(1, "/ombra G12"));
    await svuotaAlarm(bot, st);
    const sc = scritture();
    expect(sc.length).toBeGreaterThan(0);
    for (const c of sc) { expect(c.url).toContain("/copia-finta"); expect(c.url).not.toContain("foglio-finto"); }
    expect(sc.map((c) => c.url).some((u) => u.includes("values:batchUpdate"))).toBe(true);
    expect(testi().some((t) => /^\[PROVA\] ✍️ Scrittura in ombra G\.12 sulla COPIA/.test(t) && /0 differenze/.test(t))).toBe(true);
  });

  it("copia uguale al foglio vero: nessuna scrittura, nessun token di scrittura firmato", async () => {
    const { bot, st } = botConCopia("foglio-finto");
    st.m.delete("token_google_scrittura");
    await invia(bot, messaggio(2, "/ombra G12"));
    await svuotaAlarm(bot, st);
    expect(scritture()).toEqual([]);
    expect(st.m.has("token_google_scrittura")).toBe(false);
  });

  it("copia non configurata: nessuna scrittura", async () => {
    const { bot, st } = botConCopia(undefined);
    await invia(bot, messaggio(3, "/ombra G12"));
    await svuotaAlarm(bot, st);
    expect(scritture()).toEqual([]);
  });

  it("senza numero di giornata: spiega l'uso e non fa niente", async () => {
    const { bot, st } = botConCopia("copia-finta");
    await invia(bot, messaggio(4, "/ombra"));
    await svuotaAlarm(bot, st);
    expect(scritture()).toEqual([]);
    expect(testi().some((t) => /Usa \/ombra G<numero/.test(t))).toBe(true);
  });
});
