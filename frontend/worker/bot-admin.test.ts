// Prove della pagina admin (tappa 4, blocco 3): sessione, freno ai codici sconosciuti, stati HTTP, validazione della correzione.
import { describe, expect, it } from "vitest";
import {
  DURATA_SESSIONE_ADMIN_S, FrenoCodici, MAX_CODICI_SCONOSCIUTI_MINUTO, TESTO_CORREGGI_PRESA_IN_CARICO, chiaveSessioneAdmin, codiceDaIntestazione,
  correzioneValida, creaSessioneAdmin, gestisciRichiestaAdmin, linkAdmin, nomeAttore, nuovoCodiceAdmin, sessioneAdmin, type DipendenzeAdmin,
} from "./bot/admin";
import { GIOCATORI } from "./bot/status";
import type { KVMinimo } from "./bot/kv";

type KVFinto = KVMinimo & { dati: Map<string, string>; ttl: Map<string, number | undefined> };
const finto = (): KVFinto => {
  const dati = new Map<string, string>();
  const ttl = new Map<string, number | undefined>();
  return { dati, ttl, get: async (k) => dati.get(k) ?? null, put: async (k, v, o) => void (dati.set(k, v), ttl.set(k, o?.expirationTtl)) };
};
const OWNER = 111;
const dip = (kv: KVMinimo, extra: Partial<DipendenzeAdmin> = {}): DipendenzeAdmin => ({
  kv, eAdmin: (id) => id === OWNER, freno: new FrenoCodici(), adessoMs: 1_000_000, giocatori: GIOCATORI, avviaCorrezione: async () => {}, ...extra,
});

describe("codice e chiave", () => {
  it("il codice e' di 32 caratteri base64url, sempre diverso, e passa la regex del ponte", () => {
    const a = nuovoCodiceAdmin();
    expect(a).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(nuovoCodiceAdmin()).not.toBe(a);
    expect(codiceDaIntestazione(`Bearer ${a}`)).toBe(a);
  });
  it("chiave = admin_sessione_ + SHA-256 esadecimale (valore di riferimento calcolato con hashlib)", async () => {
    // python3 -c "import hashlib;print(hashlib.sha256(b'abcdefghijklmnopqrstuvwxyz012345').hexdigest())"
    expect(await chiaveSessioneAdmin("abcdefghijklmnopqrstuvwxyz012345")).toBe("admin_sessione_653bb1245e828fcda4fa53fcd5a3def5bd7654e651f54b4132b73d74e64435c4");
  });
  it("intestazione storta = nessun codice", () => {
    for (const x of [null, undefined, "", "Bearer corto", "Basic " + "a".repeat(32), "Bearer " + "a".repeat(65), "Bearer " + "a".repeat(31) + "!"]) {
      expect(codiceDaIntestazione(x)).toBeNull();
    }
  });
  it("il link e' sul sito, con il codice dopo #admin=", () => {
    expect(linkAdmin("XYZ")).toBe("https://toto-amici.totoamici.workers.dev/#admin=XYZ");
  });
  it("nome: completo, poi solo il nome, poi «Admin id»", () => {
    expect(nomeAttore({ id: 5, first_name: "Silvio", last_name: "B" })).toBe("Silvio B");
    expect(nomeAttore({ id: 5, first_name: "Silvio" })).toBe("Silvio");
    expect(nomeAttore({ id: 5 })).toBe("Admin 5");
  });
});

describe("sessione", () => {
  it("creata con scadenza di 12 ore; in KV solo l'impronta, mai il codice", async () => {
    const kv = finto();
    const codice = await creaSessioneAdmin(kv, { id: OWNER, nome: "Silvio" }, Date.UTC(2026, 10, 29, 20, 0, 0));
    const chiave = await chiaveSessioneAdmin(codice);
    expect(kv.ttl.get(chiave)).toBe(DURATA_SESSIONE_ADMIN_S);
    expect(JSON.parse(kv.dati.get(chiave)!)).toEqual({ id: OWNER, nome: "Silvio", creata_il: "2026-11-29T20:00:00Z" });
    expect([...kv.dati.keys(), ...kv.dati.values()].some((x) => x.includes(codice))).toBe(false);
  });
  it("codice buono = la sessione; sconosciuto = null e segna il freno", async () => {
    const kv = finto();
    const codice = await creaSessioneAdmin(kv, { id: OWNER, nome: "Silvio" }, 0);
    const freno = new FrenoCodici();
    expect(await sessioneAdmin(kv, `Bearer ${codice}`, (i) => i === OWNER, freno, 0)).toEqual({ id: OWNER, nome: "Silvio" });
    expect(freno.troppi(0)).toBe(false);
    expect(await sessioneAdmin(kv, `Bearer ${"a".repeat(32)}`, (i) => i === OWNER, freno, 0)).toBeNull();
    expect(await sessioneAdmin(kv, null, (i) => i === OWNER, freno, 0)).toBeNull();
  });
  it("un admin tolto perde l'accesso anche con il link ancora valido (e non conta come codice sconosciuto)", async () => {
    const kv = finto();
    const codice = await creaSessioneAdmin(kv, { id: 999, nome: "Ex" }, 0);
    const freno = new FrenoCodici();
    expect(await sessioneAdmin(kv, `Bearer ${codice}`, (i) => i === OWNER, freno, 0)).toBeNull();
    expect(freno.troppi(0)).toBe(false);
  });
  it("corpo della sessione rovinato = null, senza eccezioni", async () => {
    const kv = finto();
    const codice = nuovoCodiceAdmin();
    for (const rovinato of ["non json", "[]", '{"id":"1"}', '{"id":1.5}']) {
      kv.dati.set(await chiaveSessioneAdmin(codice), rovinato);
      expect(await sessioneAdmin(kv, `Bearer ${codice}`, () => true, new FrenoCodici(), 0)).toBeNull();
    }
  });
});

describe("freno ai codici sconosciuti", () => {
  it("scatta a 20 in un minuto e si libera dopo", () => {
    const f = new FrenoCodici();
    for (let i = 0; i < MAX_CODICI_SCONOSCIUTI_MINUTO - 1; i++) f.segna(1000 + i);
    expect(f.troppi(2000)).toBe(false);
    f.segna(2000);
    expect(f.troppi(2001)).toBe(true);
    expect(f.troppi(1000 + 60_000 + 1000)).toBe(false);
  });
});

describe("gestisciRichiestaAdmin", () => {
  const corretta = JSON.stringify({ giocatore: "nico", giornata: 12, argomenti: ["1,85"] });
  it("chi-sono: 200 col nome; link sbagliato 401", async () => {
    const kv = finto();
    const codice = await creaSessioneAdmin(kv, { id: OWNER, nome: "Silvio" }, 0);
    expect(await gestisciRichiestaAdmin("chi-sono", `Bearer ${codice}`, "", dip(kv))).toEqual({ stato: 200, corpo: { nome: "Silvio" } });
    expect((await gestisciRichiestaAdmin("chi-sono", `Bearer ${"b".repeat(32)}`, "", dip(kv))).stato).toBe(401);
  });
  it("dopo 20 codici sconosciuti: 429, anche per un codice buono (come il Python)", async () => {
    const kv = finto();
    const codice = await creaSessioneAdmin(kv, { id: OWNER, nome: "Silvio" }, 0);
    const d = dip(kv);
    for (let i = 0; i < MAX_CODICI_SCONOSCIUTI_MINUTO; i++) expect((await gestisciRichiestaAdmin("chi-sono", `Bearer ${"c".repeat(32)}`, "", d)).stato).toBe(401);
    expect((await gestisciRichiestaAdmin("chi-sono", `Bearer ${codice}`, "", d)).stato).toBe(429);
  });
  it("KV che non risponde: 503, non 401", async () => {
    const rotto: KVMinimo = { get: async () => { throw new Error("KV giu'"); }, put: async () => {} };
    expect((await gestisciRichiestaAdmin("chi-sono", `Bearer ${"d".repeat(32)}`, "", dip(rotto))).stato).toBe(503);
  });
  it("correggi: valida = presa in carico (la catena parte con la sessione); non valida = 400; senza link = 401; catena che non parte = 500", async () => {
    const kv = finto();
    const codice = await creaSessioneAdmin(kv, { id: OWNER, nome: "Silvio" }, 0);
    const auth = `Bearer ${codice}`;
    const avviate: unknown[] = [];
    const avviaCorrezione: DipendenzeAdmin["avviaCorrezione"] = async (sessione, c) => { avviate.push([sessione, c]); };
    expect(await gestisciRichiestaAdmin("correggi", auth, corretta, dip(kv, { avviaCorrezione }))).toEqual({
      stato: 200, corpo: { corretta: true, messaggi: [TESTO_CORREGGI_PRESA_IN_CARICO], consegna: null },
    });
    expect(avviate).toHaveLength(1);
    expect((avviate[0] as [unknown, { giocatore: string }])[1].giocatore).toBe(JSON.parse(corretta).giocatore.toUpperCase());
    expect((await gestisciRichiestaAdmin("correggi", auth, corretta, dip(kv, { avviaCorrezione: async () => { throw new Error("giu'"); } }))).stato).toBe(500);
    expect((await gestisciRichiestaAdmin("correggi", auth, "non json", dip(kv))).stato).toBe(400);
    expect((await gestisciRichiestaAdmin("correggi", auth, "", dip(kv))).stato).toBe(400);
    expect((await gestisciRichiestaAdmin("correggi", null, corretta, dip(kv))).stato).toBe(401);
  });
});

describe("correzioneValida", () => {
  const base = { giocatore: "Nico", giornata: 5, argomenti: ["1,85"] };
  it("accetta il caso giusto (anche maiuscole nel nome)", () => expect(correzioneValida(base, GIOCATORI)).toBe(true));
  it("rifiuta tutto il resto", () => {
    const storti: unknown[] = [
      null, [], "x", { ...base, giocatore: "sconosciuto" }, { ...base, giocatore: undefined }, { ...base, giornata: 0 }, { ...base, giornata: 39 },
      { ...base, giornata: 5.5 }, { ...base, giornata: "5" }, { ...base, argomenti: [] }, { ...base, argomenti: "1,85" }, { ...base, argomenti: ["a", "b", "c", "d", "e"] },
      { ...base, argomenti: [1.85] }, { ...base, argomenti: ["   "] }, { ...base, argomenti: [""] }, { ...base, argomenti: ["x".repeat(31)] },
    ];
    for (const s of storti) expect(correzioneValida(s, GIOCATORI), JSON.stringify(s)).toBe(false);
  });
});
