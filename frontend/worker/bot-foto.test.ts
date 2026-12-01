// Lettura delle foto con Gemini (tappa 5): funzioni pure, passaggi di conversazione e le due catene (foto, foto-salva)
// con Telegram, Gemini, Football-Data e foglio finti. Protegge R8 (si scrive solo sulla COPIA), R16 (risultato vuoto = fallimento),
// R17 (quota != sovraccarico), R19 (doppione mai scritto), R37 (il ricalcolo non fa fallire il salvataggio).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { transizione, type StatoConversazione } from "./bot/conversazione";
import { fotoControllo, fotoFine, fotoInvio, fotoLeggi, fotoPartite, fotoScrivi, inBase64, testoRiepilogo, unisciLettura } from "./bot/passi-foto";
import { chiaveConversazione, type Contesto } from "./bot/passi-lavori";

const VERO = "ID_VERO";
const COPIA = "ID_COPIA";
const ADESSO = Date.UTC(2026, 11, 2, 12, 0);
const GIORNO = 86_400_000;

describe("funzioni pure", () => {
  it("inBase64: foto grandi senza sforare lo stack", () => {
    expect(inBase64(new Uint8Array([65, 66, 67]))).toBe("QUJD");
    expect(inBase64(new Uint8Array(200_000).fill(1)).length).toBeGreaterThan(200_000);
  });

  it("unisciLettura: vale la prima, due letture diverse della stessa partita si segnalano", () => {
    const base = { righe: [{ partita_id: 1, pronostico: "1", quota: 1.5 }], vincita: null, avvisi: [] as string[] };
    const r = unisciLettura(base, { righe: [{ partita_id: 1, pronostico: "1", quota: 1.5 }, { partita_id: 2, pronostico: "X", quota: 3 }], vincita: 10, non_riconosciute: ["boh"] });
    expect(r.righe.map((x) => x.partita_id)).toEqual([1, 2]);
    expect(r.vincita).toBe(10);
    expect(r.avvisi).toEqual(["boh"]);
    const d = unisciLettura(r, { righe: [{ partita_id: 1, pronostico: "2", quota: 2 }], vincita: 99, non_riconosciute: [] });
    expect(d.righe).toHaveLength(2);
    expect(d.vincita).toBe(10);
    expect(d.avvisi[1]).toContain("tengo la prima");
  });

  it("riepilogo: testo come il Python, con gli avvisi", () => {
    const t = testoRiepilogo({ righe: [{ partita_id: 1, partita: "Inter-Milan", pronostico: "1", quota: 1.5 }], vincita: null, avvisi: [], lette: 1, fallite: 0 }, 1);
    expect(t).toContain("🤖 Lettura IA Completata!");
    expect(t).toContain("- Inter-Milan -> 1 (@1,5)");
    expect(t).toContain("⚠️ Vincita potenziale non rilevata");
    expect(t).toContain("⚠️ Trovati solo 1 eventi su 10 totali previsti");
  });
});

describe("conversazione: i bottoni della lettura", () => {
  const stato = (s: Partial<StatoConversazione>): StatoConversazione => ({ stato: "CONFERMA", giornata: "12", giocatore: "silvio", file_id: ["a", "b"], aggiornato_il: ADESSO, ...s });
  const cb = (s: StatoConversazione, data: string) => transizione(s, { tipo: "callback", data }, ADESSO);

  it("conferma_si chiede la catena foto e azzera lo stato", () => {
    const e = cb(stato({}), "conferma_si");
    expect(e.stato).toBeNull();
    expect(e.serve).toEqual({ tipo: "foto", giornata: 12, giocatore: "silvio", file_id: ["a", "b"] });
    expect(e.risposte[0]!.testo).toBe("⏳ L'IA Gemini sta analizzando le foto (2) di Silvio...");
  });

  it("salva_ia_si chiede la scrittura; salva_ia_no annulla; senza lettura non fa niente", () => {
    const lettura = { righe: [{ partita_id: 1, partita: "A-B", pronostico: "1", quota: 1.5 }], vincita: 5 };
    const conferma = stato({ stato: "CONFERMA_LETTURA", lettura });
    expect(cb(conferma, "salva_ia_si").serve).toEqual({ tipo: "foto-salva", giornata: 12, giocatore: "silvio", lettura });
    expect(cb(conferma, "salva_ia_no").risposte[0]!.testo).toContain("Salvataggio annullato");
    expect(cb(conferma, "salva_ia_no").serve).toBeUndefined();
    expect(cb(stato({ stato: "CONFERMA_LETTURA" }), "salva_ia_si").serve).toBeUndefined();
  });
});

// --- Le catene ---

const GEMINI_OK = { candidates: [{ content: { parts: [{ text: JSON.stringify({
  vincita_potenziale: "12,50",
  righe: [{ partita_id: 1, pronostico: "1", quota: "1,5" }, { partita_id: 2, pronostico: "2", quota: "2" }],
}) }] } }] };

function mondo(opzioni: { giocate?: string[][]; gemini?: (Response | Error)[]; appendFallisce?: boolean } = {}) {
  const w = {
    giocate: opzioni.giocate ?? [["Giornata", "Giocatore", "Partita", "Tipo", "Pronostico", "Quota", "Esito", "Vincita"]],
    scritture: [] as { url: string; corpo: { values: string[][] } }[],
    telegram: [] as { metodo: string; testo: string; tastiera: unknown }[],
    gemini: 0,
    letturaVero: false,
  };
  const gemini = [...(opzioni.gemini ?? [])];
  const partite = [
    { id: 1, matchday: 12, utcDate: new Date(ADESSO - 2 * GIORNO).toISOString(), homeTeam: { name: "Inter", shortName: "Inter" }, awayTeam: { name: "Milan", shortName: "Milan" }, season: { startDate: "2026-08-20" } },
    { id: 2, matchday: 12, utcDate: new Date(ADESSO - 2 * GIORNO + 3_600_000).toISOString(), homeTeam: { name: "Roma", shortName: "Roma" }, awayTeam: { name: "Lazio", shortName: "Lazio" }, season: { startDate: "2026-08-20" } },
  ];
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url.includes("football-data.org")) return json({ matches: partite });
    if (url.includes("generativelanguage")) {
      w.gemini++;
      const p = gemini.shift() ?? json(GEMINI_OK);
      if (p instanceof Error) throw p;
      return p;
    }
    if (url.includes("api.telegram.org")) {
      if (url.endsWith("/getFile")) return json({ ok: true, result: { file_path: "photos/x.jpg" } });
      if (url.includes("/file/bot")) return new Response(new Uint8Array([1, 2, 3, 4]));
      const corpo = JSON.parse(String(init?.body)) as { text: string; reply_markup?: unknown };
      w.telegram.push({ metodo: url.split("/").pop()!, testo: corpo.text, tastiera: corpo.reply_markup });
      return json({ ok: true, result: { message_id: 1 } });
    }
    if (url.includes("sheets.googleapis.com")) {
      if ((init?.method ?? "GET") === "GET") {
        if (url.includes(`/${VERO}/`)) { w.letturaVero = true; throw new Error("LETTO IL FOGLIO VERO"); }
        return json({ values: w.giocate });
      }
      if (!url.includes(`/${COPIA}/`)) throw new Error(`SCRITTO FUORI DALLA COPIA: ${url}`);
      if (opzioni.appendFallisce) return json({}, 400);
      const corpo = JSON.parse(String(init?.body)) as { values: string[][] };
      w.scritture.push({ url, corpo });
      w.giocate.push(...corpo.values);
      return json({});
    }
    throw new Error(`fetch inatteso: ${url}`);
  });
  return w;
}

function storageFinto() {
  const m = new Map<string, unknown>();
  return {
    m,
    get: async (k: string) => structuredClone(m.get(k)),
    put: async (k: string, v: unknown) => void m.set(k, structuredClone(v)),
    delete: async (k: string | string[]) => { for (const x of Array.isArray(k) ? k : [k]) m.delete(x); return true; },
  };
}

function contesto(storage: ReturnType<typeof storageFinto>, accodate: { passo: string; argomenti: unknown }[] = [], chiave = "chiave-gemini"): Contesto {
  return {
    env: { SPREADSHEET_ID: VERO, SPREADSHEET_ID_COPIA: COPIA, FOOTBALL_DATA_KEY: "k", TELEGRAM_TOKEN_PROVA: "tok-telegram", GEMINI_API_KEY: chiave } as never,
    storage: storage as never, adesso: ADESSO, token: async () => { throw new Error("no"); },
    tokenScrittura: async () => ({ valore: "tok", scade: ADESSO + 3_000_000 }) as never,
    accoda: async (passo: string, argomenti: unknown) => void accodate.push({ passo, argomenti }),
  } as Contesto;
}

const ARG = { chat: 7, utente: 7, giro: "g", catena: "foto", giornata: 12, giocatore: "alfa", file_id: ["f1", "f2"], idMessaggio: 55 };

/** La catena "foto" come la fa il DO: i passi in fila, foto-leggi si ripete finche' ci sono foto. */
async function analizza(c: Contesto, a: Record<string, unknown> = ARG) {
  await fotoControllo(c, a);
  await fotoPartite(c, a);
  while ((await fotoLeggi(c, a)) === "ripeti") { /* una foto per passo */ }
  await fotoInvio(c, a);
}

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => undefined); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("catena foto (analisi)", () => {
  it("legge le due foto, unisce, salva lo stato e manda il riepilogo con i bottoni al posto dell'attesa", async () => {
    const w = mondo();
    const st = storageFinto();
    const accodate: { passo: string; argomenti: unknown }[] = [];
    await analizza(contesto(st, accodate));
    expect(w.gemini).toBe(2);
    expect(accodate.filter((x) => x.passo === "foto-leggi")).toHaveLength(1); // una foto per passo: la seconda si riaccoda
    expect(w.telegram).toHaveLength(1);
    expect(w.telegram[0]!.metodo).toBe("editMessageText");
    expect(w.telegram[0]!.testo).toMatch(/^\[PROVA\] 🤖 Lettura IA Completata!\n\n💰 Vincita Potenziale: 12,5 €/);
    expect(w.telegram[0]!.testo).toContain("- Inter-Milan -> 1 (@1,5)");
    expect(JSON.stringify(w.telegram[0]!.tastiera)).toContain("salva_ia_si");
    const conv = st.m.get(chiaveConversazione(7, 7)) as StatoConversazione;
    expect(conv.stato).toBe("CONFERMA_LETTURA");
    expect(conv.lettura!.righe).toHaveLength(2);
    expect([...st.m.keys()].filter((k) => k.startsWith("dati:"))).toEqual([]);
    expect(w.letturaVero).toBe(false);
  });

  it("doppione: avvisa subito, non chiama Gemini, non salva lo stato", async () => {
    const w = mondo({ giocate: [["Giornata", "Giocatore"], ["Giornata 12", "ALFA"], ["Giornata 12", "ALFA"]] });
    const st = storageFinto();
    await analizza(contesto(st));
    expect(w.gemini).toBe(0);
    expect(w.telegram[0]!.testo).toContain("⚠️ Schedina già presente");
    expect(w.telegram[0]!.testo).toContain("righe 2-3");
    expect(st.m.has(chiaveConversazione(7, 7))).toBe(false);
  });

  it("senza chiave Gemini: messaggio chiaro, niente chiamate", async () => {
    const w = mondo();
    await analizza(contesto(storageFinto(), [], ""));
    expect(w.gemini).toBe(0);
    expect(w.telegram[0]!.testo).toContain("non ha ancora la chiave Gemini");
  });

  it("quota esaurita su tutte le foto: dice «quota», non «sovraccarico» (R17)", async () => {
    const quota = () => new Response("{}", { status: 429 });
    const w = mondo({ gemini: Array.from({ length: 20 }, quota) });
    const st = storageFinto();
    await analizza(contesto(st));
    expect(w.telegram[0]!.testo).toContain("Quota Gemini esaurita");
    expect(w.telegram[0]!.testo).not.toContain("sovraccarico");
    expect(st.m.has(chiaveConversazione(7, 7))).toBe(false);
  });

  it("l'IA risponde ma senza eventi: «nessun evento riconosciuto» (R16)", async () => {
    const vuota = () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ vincita_potenziale: "", righe: [] }) }] } }] }));
    const w = mondo({ gemini: Array.from({ length: 20 }, vuota) });
    await analizza(contesto(storageFinto()));
    expect(w.telegram[0]!.testo).toContain("nessun evento riconosciuto");
  });

  it("una foto su due non letta: il riepilogo lo dice", async () => {
    const w = mondo({ gemini: [new Response(JSON.stringify(GEMINI_OK))].concat(Array.from({ length: 20 }, () => new Response("{}", { status: 503 }))) });
    await analizza(contesto(storageFinto()));
    expect(w.telegram[0]!.testo).toContain("1 foto lette su 2");
  });

  it("senza idMessaggio manda un messaggio nuovo", async () => {
    const w = mondo();
    await analizza(contesto(storageFinto()), { ...ARG, idMessaggio: undefined });
    expect(w.telegram[0]!.metodo).toBe("sendMessage");
  });
});

describe("catena foto-salva", () => {
  const lettura = { righe: [
    { partita_id: 1, partita: "Inter-Milan", pronostico: "1", quota: 1.5 },
    { partita_id: 2, partita: "Roma-Lazio", pronostico: "2", quota: 2 },
  ], vincita: 12.5 };
  const arg = { chat: 7, utente: 7, giro: "s", catena: "foto-salva", giornata: 12, giocatore: "alfa", lettura, idMessaggio: 55 };
  const salva = async (c: Contesto) => { await fotoScrivi(c, arg); await fotoFine(c, arg); };

  it("scrive UN append sulla copia, accoda il ricalcolo e conferma", async () => {
    const w = mondo();
    const accodate: { passo: string; argomenti: unknown }[] = [];
    await salva(contesto(storageFinto(), accodate));
    expect(w.scritture).toHaveLength(1);
    expect(w.giocate.slice(1).map((r) => r[1])).toEqual(["ALFA", "ALFA"]);
    expect(w.giocate[1]![0]).toBe("Giornata 12");
    expect(accodate).toHaveLength(1);
    expect((accodate[0]!.argomenti as { catena: string }).catena).toBe("ombra");
    expect(w.telegram[0]!.testo).toContain("✅ Schedina salvata definitivamente nel Database!");
  });

  it("R19: un secondo salvataggio non riscrive niente", async () => {
    const w = mondo();
    const accodate: { passo: string; argomenti: unknown }[] = [];
    await salva(contesto(storageFinto(), accodate));
    await salva(contesto(storageFinto(), accodate));
    expect(w.scritture).toHaveLength(1);
    expect(w.telegram[1]!.testo).toContain("Schedina già presente");
    expect(accodate).toHaveLength(1); // niente ricalcolo se non si e' scritto
  });

  it("scrittura che fallisce: errore detto, niente ricalcolo", async () => {
    const w = mondo({ appendFallisce: true });
    const accodate: { passo: string; argomenti: unknown }[] = [];
    await salva(contesto(storageFinto(), accodate));
    expect(w.telegram[0]!.testo).toContain("❌ Errore durante la scrittura");
    expect(accodate).toEqual([]);
  });

  it("R37: se il ricalcolo non si accoda il salvataggio resta riuscito", async () => {
    const w = mondo();
    const c = { ...contesto(storageFinto()), accoda: async () => { throw new Error("coda piena"); } } as Contesto;
    await salva(c);
    expect(w.telegram[0]!.testo).toContain("✅ Schedina salvata");
  });
});
