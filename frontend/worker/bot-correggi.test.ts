// /correggi del bot nuovo (tappa 5): la logica pura (correggi.ts) e la catena di passi con foglio, KV, sito e Telegram finti.
// Protegge R38 (solo giornate chiuse; gia' nel foglio = solo la quota), R24 (riga del foglio solo se unica), R8 (si scrive solo sulla COPIA),
// R18 (traccia per gli altri admin), R19 (un passo alla volta), R37/R20 (un guasto non lascia mezze correzioni).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applicaCorrezione, conRegistroCorrezione, eCorrezioneQuotaEsatta, ErroreCorreggi, leggiComando, pronosticoDaAdmin, quotaDaAdmin, rigaFoglioDellaPartita, testoConsegna } from "./bot/correggi";
import { PASSI_CORREGGI } from "./bot/passi-correggi";
import type { Contesto } from "./bot/passi-lavori";
import type { Consegna } from "./schedina";

const VERO = "ID_VERO";
const COPIA = "ID_COPIA";
const ADESSO = Date.UTC(2026, 10, 29, 12, 0);
const GIORNO = 86_400_000;

const consegna = (): Consegna => ({
  giocatore: "SILVIO", giornata: 12, vincita: 100, consegnata_il: "2026-11-27T10:00:00Z",
  righe: [
    { partita_id: 1, pronostico: "1", quota_alta: false, partita: "Inter-Milan", quota: 1.5 },
    { partita_id: 2, pronostico: "2", quota_alta: true, partita: "Roma-Lazio" },
  ],
});

describe("funzioni pure", () => {
  it("comando: giocatore noto, giornata facoltativa; senza giocatore solo le istruzioni", () => {
    expect(leggiComando([])).toEqual({ tipo: "istruzioni" });
    expect(leggiComando(["pippo"])).toEqual({ tipo: "istruzioni" });
    expect(leggiComando(["silvio"])).toEqual({ tipo: "correggi", nome: "SILVIO", giornata: null, args: [] });
    expect(leggiComando(["SILVIO", "g10", "3", "X"])).toEqual({ tipo: "correggi", nome: "SILVIO", giornata: 10, args: ["3", "X"] });
  });
  it("pronostico e quota dell'admin", () => {
    expect(pronosticoDaAdmin("1x")).toBe("1X");
    expect(pronosticoDaAdmin("1+over")).toBe("1+OVER_2.5");
    expect(pronosticoDaAdmin("boh")).toBeNull();
    expect(quotaDaAdmin("1,85")).toBe(1.85);
    expect(quotaDaAdmin("0,5")).toBeNull();
    expect(quotaDaAdmin("abc")).toBeNull();
    expect(eCorrezioneQuotaEsatta(["3", "quota", "1,85"])).toBe(true);
    expect(eCorrezioneQuotaEsatta(["3", "X"])).toBe(false);
  });
  it("applica: non tocca l'originale, descrive la correzione", () => {
    const c = consegna();
    const q = applicaCorrezione(c, ["2", "quota", "3,75"]);
    expect(q.nuova.righe[1]).toMatchObject({ quota: 3.75, quota_alta: true });
    expect(c.righe[1]!.quota).toBeUndefined();
    expect(q.descrizione).toBe("riga 2 (Roma-Lazio): quota 3,50 (solo stella) -> 3,75");
    expect(applicaCorrezione(c, ["1", "x"]).nuova.righe[0]!.pronostico).toBe("X");
    expect(applicaCorrezione(c, ["vincita", "150,5"]).nuova.vincita).toBe(150.5);
  });
  it("applica: errori con testo leggibile", () => {
    const c = consegna();
    expect(() => applicaCorrezione(c, ["9", "X"])).toThrow(/Riga 9 inesistente/);
    expect(() => applicaCorrezione(c, ["1", "boh"])).toThrow(/Pronostico non riconosciuto/);
    expect(() => applicaCorrezione(c, ["1", "stella"])).toThrow(/quota esatta/);
    expect(() => applicaCorrezione(c, ["vincita", "0"])).toThrow(ErroreCorreggi);
    expect(() => applicaCorrezione(c, ["ciao"])).toThrow(/Correzioni delle schedine/);
  });
  it("riga del foglio: una sola, altrimenti rifiuta (R24)", () => {
    const partite = [{ id: 1, homeTeam: { name: "Inter", shortName: "Inter" }, awayTeam: { name: "Milan", shortName: "Milan" } }];
    const foglio = [["h"], ["Giornata 12", "SILVIO", "Inter-Milan"], ["Giornata 12", "BETA", "Inter-Milan"]];
    expect(rigaFoglioDellaPartita(foglio, "silvio", 12, 1, partite)).toBe(2);
    expect(() => rigaFoglioDellaPartita(foglio, "gamma", 12, 1, partite)).toThrow(/trovo 0 righe/);
    expect(() => rigaFoglioDellaPartita([...foglio, ["Giornata 12", "SILVIO", "Inter-Milan"]], "silvio", 12, 1, partite)).toThrow(/trovo 2 righe/);
  });
  it("testo e registro", () => {
    const r = conRegistroCorrezione(consegna(), "Silvio", "x", ADESSO);
    expect(r.correzioni).toEqual([{ il: "2026-11-29T12:00:00Z", da: "Silvio", cosa: "x" }]);
    expect(testoConsegna(r)).toContain("1. Inter-Milan: 1 @ 1,50");
    expect(testoConsegna(r)).toContain("2. Roma-Lazio: 2 *");
    expect(testoConsegna(r)).toContain("Corretta da Silvio: x");
  });
});

// --- La catena di passi ---

function mondo(opzioni: { giocate?: string[][]; kv?: Consegna | null; sito?: Consegna[]; kvScritturaFallisce?: boolean; fogliolettura?: boolean } = {}) {
  const dati = new Map<string, string>();
  const chiave = "consegna_G12_SILVIO";
  if (opzioni.kv !== null) dati.set(chiave, JSON.stringify(opzioni.kv ?? consegna()));
  const w = {
    giocate: opzioni.giocate ?? [["Giornata", "Giocatore", "Partita"]],
    scritture: [] as { url: string; corpo: unknown }[],
    telegram: [] as { chat: number; testo: string }[],
    ttl: undefined as number | undefined,
    dati,
    accodate: [] as Record<string, unknown>[],
  };
  const kv = {
    get: async (k: string) => dati.get(k) ?? null,
    put: async (k: string, v: string, o?: { expirationTtl?: number }) => {
      if (opzioni.kvScritturaFallisce && k === chiave) throw new Error("KV giu'");
      dati.set(k, v);
      if (k === chiave) w.ttl = o?.expirationTtl;
    },
  };
  const partite = [
    { id: 1, matchday: 12, utcDate: new Date(ADESSO - 2 * GIORNO).toISOString(), homeTeam: { name: "Inter", shortName: "Inter" }, awayTeam: { name: "Milan", shortName: "Milan" } },
    { id: 2, matchday: 12, utcDate: new Date(ADESSO - 2 * GIORNO + 3_600_000).toISOString(), homeTeam: { name: "Roma", shortName: "Roma" }, awayTeam: { name: "Lazio", shortName: "Lazio" } },
    { id: 3, matchday: 13, utcDate: new Date(ADESSO + 3 * GIORNO).toISOString(), homeTeam: { name: "Genoa", shortName: "Genoa" }, awayTeam: { name: "Torino", shortName: "Torino" } },
  ];
  const ok = (corpo: unknown = {}) => new Response(JSON.stringify(corpo));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url.includes("football-data.org")) return ok({ matches: partite });
    if (url.includes("api.telegram.org")) {
      const b = JSON.parse(String(init?.body)) as { chat_id: number; text: string };
      w.telegram.push({ chat: b.chat_id, testo: b.text });
      return ok({ ok: true, result: { message_id: 1 } });
    }
    if (url.includes("sheets.googleapis.com")) {
      if ((init?.method ?? "GET") === "GET") {
        if (url.includes(`/${VERO}/`)) throw new Error("LETTO IL FOGLIO VERO");
        return ok({ values: w.giocate });
      }
      if (!url.includes(`/${COPIA}/`)) throw new Error(`SCRITTO FUORI DALLA COPIA: ${url}`);
      w.scritture.push({ url, corpo: JSON.parse(String(init?.body)) });
      return ok();
    }
    throw new Error(`fetch inatteso: ${url}`);
  });
  const sito = { fetch: async () => ok({ giornata: 12, chiusa: true, schedine: opzioni.sito ?? [] }) };
  return { w, kv, sito };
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
const NOMI = ["correggi-scelta", "correggi-leggi", "correggi-applica", "correggi-salva", "correggi-invio"] as const;
async function giro(m: ReturnType<typeof mondo>, a: Record<string, unknown>) {
  const adesso = ADESSO;
  const c: Contesto = {
    env: { SPREADSHEET_ID: VERO, SPREADSHEET_ID_COPIA: COPIA, FOOTBALL_DATA_KEY: "k", TELEGRAM_TOKEN_PROVA: "t", ADMIN_ID: "9", SITO: m.sito, KV_BOT: m.kv } as never,
    storage: storageFinto() as never, adesso, token: async () => { throw new Error("no"); }, tokenScrittura: async () => ({ valore: "tok", scade: adesso + 3_000_000 }) as never,
    accoda: async (_p, argomenti) => void m.w.accodate.push(argomenti),
  };
  const argomenti = { chat: 9, utente: 9, nome: "Silvio", giro: "g", catena: "correggi", giocatore: "SILVIO", giornata: null, args: [], ...a };
  for (const nome of NOMI) await PASSI_CORREGGI[nome](c, argomenti);
}
const testi = (m: ReturnType<typeof mondo>) => m.w.telegram.filter((t) => t.chat === 9).map((t) => t.testo);

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => undefined); vi.spyOn(console, "log").mockImplementation(() => undefined); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("catena correggi", () => {
  it("senza altro mostra la schedina e le istruzioni; non scrive niente", async () => {
    const m = mondo();
    await giro(m, {});
    expect(testi(m)[0]).toMatch(/^\[PROVA\] SILVIO - Giornata 12\n1\. Inter-Milan/);
    expect(testi(m)[0]).toContain("Correzioni delle schedine del sito");
    expect(m.w.scritture).toEqual([]);
  });
  it("pronostico: corregge sul KV (60 giorni, con registro), niente scritture sul foglio, nessun ricalcolo", async () => {
    const m = mondo();
    await giro(m, { args: ["1", "X"] });
    const salvata = JSON.parse(m.w.dati.get("consegna_G12_SILVIO")!) as Consegna & { correzioni: { da: string }[] };
    expect(salvata.righe[0]!.pronostico).toBe("X");
    expect(salvata.correzioni[0]!.da).toBe("Silvio");
    expect(m.w.ttl).toBe(60 * 24 * 3600);
    expect(testi(m)[0]).toContain("✅ Corretto: riga 1 (Inter-Milan): 1 -> X");
    expect(m.w.scritture).toEqual([]);
    expect(m.w.accodate).toEqual([]);
    expect(m.w.telegram.some((t) => t.testo.includes("ha corretto la schedina dal sito di SILVIO"))).toBe(false); // l'attore e' l'unico admin: nessuno da avvisare
  });
  it("giornata non chiusa: 🔒 e nessuna lettura della schedina", async () => {
    const m = mondo();
    await giro(m, { giornata: 13 });
    expect(testi(m)).toEqual(["[PROVA] 🔒 La Giornata 13 non e' ancora chiusa: le schedine restano segrete fino alla scadenza."]);
  });
  it("nessuna schedina ne' sul KV ne' sul sito", async () => {
    const m = mondo({ kv: null });
    await giro(m, { args: ["1", "X"] });
    expect(testi(m)).toEqual(["[PROVA] Nessuna schedina dal sito per SILVIO in Giornata 12."]);
  });
  it("KV senza la schedina: si prende dal sito e la correzione si salva sul KV", async () => {
    const m = mondo({ kv: null, sito: [consegna()] });
    await giro(m, { args: ["1", "X"] });
    expect(JSON.parse(m.w.dati.get("consegna_G12_SILVIO")!).righe[0].pronostico).toBe("X");
  });
  it("R38: schedina gia' nel foglio e correzione non di quota = si rifiuta, KV intatto", async () => {
    const m = mondo({ giocate: [["h"], ["Giornata 12", "SILVIO", "Inter-Milan"], ["Giornata 12", "SILVIO", "Roma-Lazio"]] });
    const prima = m.w.dati.get("consegna_G12_SILVIO");
    await giro(m, { args: ["1", "X"] });
    expect(testi(m)[0]).toContain("e' gia' nel foglio Google (Giocate, righe 2-3)");
    expect(m.w.dati.get("consegna_G12_SILVIO")).toBe(prima);
    expect(m.w.scritture).toEqual([]);
  });
  it("gia' nel foglio + quota esatta: scrive Giocate!F della riga giusta SULLA COPIA, aggiorna il KV, ricalcola", async () => {
    const m = mondo({ giocate: [["h"], ["Giornata 12", "SILVIO", "Inter-Milan"], ["Giornata 12", "SILVIO", "Roma-Lazio"]] });
    await giro(m, { args: ["2", "quota", "3,75"] });
    expect(m.w.scritture).toHaveLength(1);
    expect(decodeURIComponent(m.w.scritture[0]!.url)).toContain(`/${COPIA}/values/Giocate!F3?valueInputOption=USER_ENTERED`);
    expect(m.w.scritture[0]!.corpo).toEqual({ values: [["3,75"]] });
    expect(JSON.parse(m.w.dati.get("consegna_G12_SILVIO")!).righe[1].quota).toBe(3.75);
    expect(testi(m)[0]).toContain("(foglio Giocate, riga 3)");
    expect(m.w.accodate).toEqual([{ chat: 9, giro: "g-ricalcolo", catena: "ombra", giornata: 12, automatico: true }]);
    expect(testi(m).at(-1)).toContain("🔄 Punti della Giornata 12 ricalcolati");
  });
  it("gia' nel foglio + quota ma riga non unica: niente scritto (R24)", async () => {
    const m = mondo({ giocate: [["h"], ["Giornata 12", "SILVIO", "Inter-Milan"]] });
    await giro(m, { args: ["2", "quota", "3,75"] });
    expect(testi(m)[0]).toContain("⚠️ Quota NON cambiata: nel foglio trovo 0 righe");
    expect(m.w.scritture).toEqual([]);
  });
  it("KV che non risponde (non nel foglio): errore chiaro, nessun ✅", async () => {
    const m = mondo({ kvScritturaFallisce: true });
    await giro(m, { args: ["1", "X"] });
    expect(testi(m)).toEqual(["[PROVA] ❌ Correzione non salvata, riprova fra poco: KV giu'"]);
  });
  it("R18: un altro admin vede chi ha corretto", async () => {
    const m = mondo();
    await giro(m, { args: ["1", "X"], utente: 5 });
    expect(m.w.telegram.some((t) => t.testo.includes("ha corretto la schedina dal sito di SILVIO (Giornata 12)"))).toBe(true);
  });
});
