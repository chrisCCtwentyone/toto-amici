// Importazione delle schedine del sito (tappa 4, blocco 4): funzioni pure + la catena di passi con un foglio, un sito e Telegram finti.
// Protegge R8 (si scrive solo sulla COPIA), R19 (lettura + append nello stesso passo: mai doppioni), R37 (nessun guasto fa danni),
// R38 (solo giornate chiuse, vale la foto, freno a 3 tentativi, /importa), R10 (righe corte), R11 (giornata mai per sottostringa).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { giornateDaFare, quotaPerFoglio, righeDaConsegna, righeSchedinaEsistente, statoConChiave, tentativiImportazione, testoImportazione } from "./bot/importazione";
import { importaInvio, PASSI_IMPORTA } from "./bot/passi-importazione";
import type { Contesto } from "./bot/passi-lavori";
import type { Consegna } from "./schedina";

const VERO = "ID_VERO";
const COPIA = "ID_COPIA";
const ADESSO = Date.UTC(2026, 10, 29, 12, 0); // 29/11/2026
const GIORNO = 86_400_000;

describe("funzioni pure", () => {
  it("quota: numerica a due decimali con la virgola, stella senza numero = 3,50, altrimenti vuota", () => {
    expect(quotaPerFoglio({ quota: 3.75, quota_alta: true })).toBe("3,75");
    expect(quotaPerFoglio({ quota_alta: true })).toBe("3,50");
    expect(quotaPerFoglio({ quota_alta: false })).toBe("");
  });

  it("righe: intestazione 'Giornata N', nome maiuscolo, vincita con la virgola solo sulla prima riga", () => {
    const c = { giocatore: "alfa", giornata: 12, vincita: 12.5, consegnata_il: "x", righe: [
      { partita_id: 1, pronostico: "1", quota_alta: false, partita: "Inter-Milan" },
      { partita_id: 2, pronostico: "2", quota_alta: true, partita: "Roma-Lazio", quota: 3.6 },
    ] } as Consegna;
    const r = righeDaConsegna(c);
    expect(r).toHaveLength(2);
    expect(r[0]!.slice(0, 2)).toEqual(["Giornata 12", "ALFA"]);
    expect(r[0]!.slice(-2)).toEqual(["", "12,50"]);
    expect(r[1]).toHaveLength(6);
  });

  it("un pronostico senza categoria solleva: mai indovinare (R6)", () => {
    const c = { giocatore: "a", giornata: 12, vincita: 0, consegnata_il: "x", righe: [{ partita_id: 1, pronostico: "BOH", quota_alta: false, partita: "A-B" }] } as Consegna;
    expect(() => righeDaConsegna(c)).toThrow(/non riconosciuto/);
  });

  it("schedina esistente: righe corte ok (R10), mai per sottostringa (R11)", () => {
    const foglio = [["Giornata", "NOME"], ["Giornata 1", "ALFA"], ["Giornata 11", "ALFA", "x"], ["Giornata 11"], []];
    expect(righeSchedinaEsistente(foglio, "alfa", 1)).toEqual([2]);
    expect(righeSchedinaEsistente(foglio, "alfa", 11)).toEqual([3]);
  });

  it("contatore tentativi: vale solo per la sua giornata", () => {
    expect(tentativiImportazione("12|2", 12)).toBe(2);
    expect(tentativiImportazione("12|2", 13)).toBe(0);
    expect(tentativiImportazione("12|x", 12)).toBe(0);
    expect(tentativiImportazione("", 12)).toBe(0);
  });

  it("statoConChiave: tiene le altre chiavi, ordinate", () => {
    expect(statoConChiave([["Chiave", "Valore"], ["z", "1"], ["a", "2"]], "m", 5)).toEqual([["Chiave", "Valore"], ["a", "2"], ["m", "5"], ["z", "1"]]);
  });

  it("giornate da fare: chiuse, dopo l'ultima fatta, dalla 11, entro 4 giorni", () => {
    const sc = new Map([[10, ADESSO - GIORNO], [11, ADESSO - 2 * GIORNO], [12, ADESSO - 3 * GIORNO], [13, ADESSO - 6 * GIORNO], [14, ADESSO + GIORNO]]);
    expect(giornateDaFare(sc, ADESSO, 11)).toEqual([12]);
    expect(giornateDaFare(sc, ADESSO, 0)).toEqual([11, 12]);
  });

  it("testo: nessuna schedina", () => {
    expect(testoImportazione(11, { importate: [], uguali: [], diverse: {}, senza_quota: [], scartate: [], errori: [] })).toContain("Nessuna schedina consegnata dal sito.");
  });
});

// --- La catena di passi ---

type Esito = { status?: number; corpo?: unknown };
function mondo(opzioni: { giocate?: string[][]; stato?: string[][]; consegne?: Consegna[] | null; giornataChiusa?: boolean; scritturaStatoFallisce?: boolean } = {}) {
  const w = {
    giocate: opzioni.giocate ?? [["Giornata", "Giocatore", "Partita", "Tipo", "Pronostico", "Quota", "Esito", "Vincita"]],
    stato: opzioni.stato ?? [["Chiave", "Valore"]],
    scritture: [] as { metodo: string; url: string; corpo: unknown }[],
    telegram: [] as string[],
    appendFallisce: false,
  };
  const partite = [
    { id: 1, matchday: 12, utcDate: new Date(ADESSO - 2 * GIORNO).toISOString(), homeTeam: { name: "Inter", shortName: "Inter" }, awayTeam: { name: "Milan", shortName: "Milan" }, season: { startDate: "2026-08-20" } },
    { id: 2, matchday: 12, utcDate: new Date(ADESSO - 2 * GIORNO + 3_600_000).toISOString(), homeTeam: { name: "Roma", shortName: "Roma" }, awayTeam: { name: "Lazio", shortName: "Lazio" }, season: { startDate: "2026-08-20" } },
    { id: 3, matchday: 13, utcDate: new Date(ADESSO + 3 * GIORNO).toISOString(), homeTeam: { name: "Genoa", shortName: "Genoa" }, awayTeam: { name: "Torino", shortName: "Torino" }, season: { startDate: "2026-08-20" } },
  ];
  const risposta = (e: Esito): Response => new Response(JSON.stringify(e.corpo ?? {}), { status: e.status ?? 200 });
  const fetchFinto = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const metodo = init?.method ?? "GET";
    if (url.includes("football-data.org")) return risposta({ corpo: { matches: partite } });
    if (url.includes("api.telegram.org")) { w.telegram.push(String(JSON.parse(String(init?.body)).text)); return risposta({ corpo: { ok: true, result: { message_id: 1 } } }); }
    if (url.includes("sheets.googleapis.com")) {
      if (metodo === "GET") {
        if (url.includes(`/${VERO}/`)) throw new Error("LETTO IL FOGLIO VERO");
        return risposta({ corpo: { values: url.includes("Giocate") ? w.giocate : w.stato } });
      }
      if (!url.includes(`/${COPIA}/`)) throw new Error(`SCRITTO FUORI DALLA COPIA: ${url}`);
      const corpo = JSON.parse(String(init?.body)) as { values: string[][] };
      w.scritture.push({ metodo, url, corpo });
      if (url.includes("Giocate")) {
        if (w.appendFallisce) return risposta({ status: 400 });
        w.giocate.push(...corpo.values);
      } else {
        if (opzioni.scritturaStatoFallisce) return risposta({ status: 400 });
        w.stato = corpo.values;
      }
      return risposta({});
    }
    throw new Error(`fetch inatteso: ${url}`);
  };
  vi.stubGlobal("fetch", fetchFinto);
  const sito = {
    fetch: async (_: string) => {
      if (opzioni.consegne === null) return new Response("{}", { status: 500 });
      return new Response(JSON.stringify({ giornata: 12, chiusa: opzioni.giornataChiusa ?? true, schedine: opzioni.consegne ?? [] }));
    },
  };
  return { w, sito };
}

function contesto(sito: unknown, storage: ReturnType<typeof storageFinto>, adesso = ADESSO): Contesto {
  return {
    env: { SPREADSHEET_ID: VERO, SPREADSHEET_ID_COPIA: COPIA, FOOTBALL_DATA_KEY: "k", TELEGRAM_TOKEN_PROVA: "t", SITO: sito } as never,
    storage: storage as never, adesso, token: async () => { throw new Error("no"); }, tokenScrittura: async () => ({ valore: "tok", scade: adesso + 3_000_000 }) as never,
    accoda: async () => undefined,
  };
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
const NOMI = ["importa-scelta", "importa-stato", "importa-sito", "importa-scrivi", "importa-confronta", "importa-chiudi", "importa-invio"] as const;
async function giro(c: Contesto, a: Record<string, unknown>) {
  const argomenti = { chat: 7, giro: "g", catena: "importa", ...a };
  for (const nome of NOMI) await PASSI_IMPORTA[nome](c, argomenti);
}
const consegna = (giocatore: string, righe: Consegna["righe"] = [
  { partita_id: 1, pronostico: "1", quota_alta: false, partita: "Inter-Milan" },
  { partita_id: 2, pronostico: "2", quota_alta: false, partita: "Roma-Lazio" },
]): Consegna => ({ giocatore, giornata: 12, righe, vincita: 0, consegnata_il: "2026-11-27T10:00:00Z" });

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => undefined); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("catena importa (sulla copia)", () => {
  it("scrive le schedine mancanti in UN append sulla copia, segna la giornata fatta e avvisa", async () => {
    const { w, sito } = mondo({ consegne: [consegna("beta"), consegna("alfa")] });
    const st = storageFinto();
    await giro(contesto(sito, st), {});
    const append = w.scritture.filter((s) => s.url.includes("Giocate"));
    expect(append).toHaveLength(1);
    expect(append[0]!.url).toContain("append");
    expect(w.giocate.slice(1).map((r) => r[1])).toEqual(["ALFA", "ALFA", "BETA", "BETA"]);
    expect(w.stato).toContainEqual(["schedine_sito_importate", "12"]);
    expect(w.stato).toContainEqual(["importazione_tentativi", ""]);
    expect(w.telegram[0]).toContain("Scritte nel foglio: 2 (ALFA, BETA)");
    expect(w.telegram[0]).toMatch(/^\[PROVA\] /);
    expect([...st.m.keys()].filter((k) => k.startsWith("dati:"))).toEqual([]);
  });

  it("R19: un secondo giro non riscrive niente (nessun doppione)", async () => {
    const { w, sito } = mondo({ consegne: [consegna("alfa")] });
    const st = storageFinto();
    await giro(contesto(sito, st), { forza: true, giornata: 12 });
    const dopoPrimo = w.giocate.length;
    await giro(contesto(sito, st), { forza: true, giornata: 12 });
    expect(w.giocate).toHaveLength(dopoPrimo); // nessun doppione
    expect(w.telegram[1]).toContain("Gia' nel foglio dalla foto, identiche: ALFA");
  });

  it("vale la foto: schedina gia' nel foglio ma diversa dal sito = segnalata, non riscritta", async () => {
    const foglio = [["Giornata", "G"], ["Giornata 12", "ALFA", "Inter-Milan", "Fisse", "2", ""], ["Giornata 12", "ALFA", "Roma-Lazio", "Fisse", "2", ""]];
    const { w, sito } = mondo({ giocate: foglio, consegne: [consegna("alfa")] });
    await giro(contesto(sito, storageFinto()), { forza: true, giornata: 12 });
    expect(w.scritture.filter((s) => s.url.includes("Giocate"))).toHaveLength(0);
    expect(w.telegram[0]).toContain("⚠️ ALFA");
    expect(w.telegram[0]).toContain("Inter-Milan: sito 1, foglio 2");
  });

  it("pronostico non riconosciuto: scartata, le altre si scrivono", async () => {
    const brutta = consegna("gamma", [{ partita_id: 1, pronostico: "BOH", quota_alta: false, partita: "Inter-Milan" }]);
    const { w, sito } = mondo({ consegne: [brutta, consegna("alfa")] });
    await giro(contesto(sito, storageFinto()), {});
    expect(w.giocate.slice(1).map((r) => r[1])).toEqual(["ALFA", "ALFA"]);
    expect(w.telegram[0]).toContain("GAMMA: pronostico non riconosciuto");
  });

  it("append fallito: niente segnata come fatta, errore nel messaggio, il giro dopo riprova", async () => {
    const m = mondo({ consegne: [consegna("alfa")] });
    m.w.appendFallisce = true;
    vi.useFakeTimers();
    const p = giro(contesto(m.sito, storageFinto()), {});
    await vi.runAllTimersAsync();
    await p;
    vi.useRealTimers();
    expect(m.w.stato.some((r) => r[0] === "schedine_sito_importate")).toBe(false);
    expect(m.w.telegram[0]).toContain("riprovo fra 10 minuti");
    expect(m.w.giocate).toHaveLength(1);
  });

  it("R38: /importa su una giornata ancora aperta non scrive niente e lo dice", async () => {
    const { w, sito } = mondo({ consegne: [consegna("alfa")] });
    await giro(contesto(sito, storageFinto()), { forza: true, giornata: 13 });
    expect(w.scritture).toEqual([]);
    expect(w.telegram[0]).toContain("🔒 La Giornata 13 non e' ancora chiusa");
  });

  it("R38: sito che risponde male = nessuna scrittura, giornata non segnata", async () => {
    const { w, sito } = mondo({ consegne: null });
    await giro(contesto(sito, storageFinto()), {});
    expect(w.giocate).toHaveLength(1);
    expect(w.stato.some((r) => r[0] === "schedine_sito_importate")).toBe(false);
    expect(w.telegram[0]).toContain("non leggibili");
  });

  it("R38: freno a 3 tentativi, un solo avviso; /importa lo azzera", async () => {
    const stato = [["Chiave", "Valore"], ["importazione_tentativi", "12|3"]];
    const { w, sito } = mondo({ stato, consegne: [consegna("alfa")] });
    const st = storageFinto();
    await giro(contesto(sito, st), { giro: "a" });
    await giro(contesto(sito, st), { giro: "b" });
    expect(w.giocate).toHaveLength(1);
    expect(w.telegram).toHaveLength(1);
    expect(w.telegram[0]).toContain("⛔ Importazione delle schedine del sito della Giornata 12 fermata");
    await giro(contesto(sito, st), { giro: "c", forza: true, giornata: 12 });
    expect(w.giocate.length).toBeGreaterThan(1);
  });

  it("giro automatico senza niente da fare: nessun messaggio e nessuna scrittura", async () => {
    const m = mondo({ stato: [["Chiave", "Valore"], ["schedine_sito_importate", "12"]], consegne: [] });
    await giro(contesto(m.sito, storageFinto()), {});
    expect(m.w.telegram).toEqual([]);
    expect(m.w.scritture).toEqual([]);
  });

  it("R37: Stato che non si scrive non ferma l'importazione", async () => {
    const { w, sito } = mondo({ consegne: [consegna("alfa")], scritturaStatoFallisce: true });
    vi.useFakeTimers();
    const p = giro(contesto(sito, storageFinto()), {});
    await vi.runAllTimersAsync();
    await p;
    vi.useRealTimers();
    expect(w.giocate).toHaveLength(3);
    expect(w.telegram[0]).toContain("Scritte nel foglio: 1 (ALFA)");
  });

  it("R8: senza copia valida nessun passo scrive (copia uguale al foglio vero)", async () => {
    const { sito } = mondo({ consegne: [consegna("alfa")] });
    const c = contesto(sito, storageFinto());
    (c.env as { SPREADSHEET_ID_COPIA: string }).SPREADSHEET_ID_COPIA = VERO;
    await expect(PASSI_IMPORTA["importa-scelta"](c, { chat: 7, giro: "g" })).rejects.toThrow(/uguale al foglio vero/);
  });
});

describe("importaInvio: ricalcolo dopo l'importazione", () => {
  const giro = "g1";
  const prepara = (importate: string[]) => {
    const accodati: [string, Record<string, unknown>][] = [];
    const c = {
      env: { TELEGRAM_TOKEN_PROVA: "t" },
      storage: { get: async (k: string) => (k === `dati:${giro}` ? { giornata: 12, esito: { importate, uguali: [], diverse: {}, senza_quota: [], scartate: [], errori: [] } } : undefined), put: async () => undefined, delete: async () => true },
      adesso: 0, accoda: async (p: string, a: Record<string, unknown>) => void accodati.push([p, a]),
    } as unknown as Contesto;
    return { c, accodati };
  };
  it("con schedine nuove accoda il ricalcolo della giornata (catena ombra, automatico)", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ ok: true, result: {} })));
    const { c, accodati } = prepara(["MARIO"]);
    await importaInvio(c, { giro, chat: 5 });
    expect(accodati).toEqual([["token", { chat: 5, giro: "g1-ricalcolo", catena: "ombra", giornata: 12, automatico: true }]]);
    vi.unstubAllGlobals();
  });
  it("con KV_BOT accoda anche la pubblicazione subito, dopo il ricalcolo", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ ok: true, result: {} })));
    const { c, accodati } = prepara(["MARIO"]);
    (c.env as { KV_BOT?: unknown }).KV_BOT = {};
    await importaInvio(c, { giro, chat: 5 });
    expect(accodati.map(([, a]) => a.catena)).toEqual(["ombra", "pubblica"]);
    expect(accodati[1]![1]).toEqual({ chat: 5, giro: "g1-pubblica", catena: "pubblica", automatico: true });
    vi.unstubAllGlobals();
  });
  it("senza schedine nuove non ricalcola", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ ok: true, result: {} })));
    const { c, accodati } = prepara([]);
    await importaInvio(c, { giro, chat: 5 });
    expect(accodati).toEqual([]);
    vi.unstubAllGlobals();
  });
});
