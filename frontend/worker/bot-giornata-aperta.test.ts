// Giornata aperta e password (tappa 4, blocco 2): uguali al Python, compatibili con quello che legge il sito.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { giaChiusaDaStato, giornataAperta, scadenzeSchedine } from "./bot/giornata-aperta";
import { PAROLE_PASSWORD, generaPassword, interoCasuale, nuovaPassword } from "./bot/password";
import { improntaPassword } from "./schedina";

// Stesso input e stesso risultato di bot_telegram.giornata_aperta (eseguito il 29/11/2026).
const PARTITE = [
  { id: 2, matchday: 3, utcDate: "2026-12-06T19:45:00Z", homeTeam: { name: "Inter FC", shortName: "Inter" }, awayTeam: { name: "Milan" } },
  { id: 1, matchday: 3, utcDate: "2026-12-05T14:00:00Z", homeTeam: { name: "Roma" }, awayTeam: { shortName: "Lazio" } },
  { id: 3, matchday: 3, homeTeam: { name: "A" }, awayTeam: { name: "B" } },
  { id: 9, matchday: 2, utcDate: "2026-11-28T14:00:00Z", homeTeam: { name: "X" }, awayTeam: { name: "Y" } },
];
const ADESSO = Date.UTC(2026, 11, 1, 10, 0);
const ATTESO = '{"giornata":3,"scadenza_il":"2026-12-05T13:55:00Z","partite":[{"id":1,"casa":"Roma","ospite":"Lazio","inizio_il":"2026-12-05T14:00:00Z"},{"id":2,"casa":"Inter","ospite":"Milan","inizio_il":"2026-12-06T19:45:00Z"},{"id":3,"casa":"A","ospite":"B","inizio_il":null}],"giocatori":["CECILIA","DARIO","DAVIDE","FAZIO","GAETANO","GIACOMO","GIOVANNI","MARIO","MICHELE","MIRKO","NICO","PAOLO","SILVIO","SIRACUSA","VILLARI","VINCENZO"]}';

describe("giornataAperta", () => {
  it("identica byte per byte a quella del Python", () => {
    expect(giornataAperta(PARTITE, ADESSO, 0)).toBe(ATTESO);
  });
  it("giornata gia' chiusa (foglio Stato): non si riapre; a stagione finita null", () => {
    expect(giornataAperta(PARTITE, ADESSO, 3)).toBeNull();
    expect(giornataAperta(PARTITE, Date.UTC(2027, 0, 1), 0)).toBeNull();
  });
  it("scadenza passata: salta alla giornata dopo; scadenza = prima partita di TUTTA la giornata meno 5 minuti", () => {
    expect(scadenzeSchedine(PARTITE).get(3)).toBe(Date.UTC(2026, 11, 5, 13, 55));
    expect(JSON.parse(giornataAperta(PARTITE, Date.UTC(2026, 11, 5, 13, 55), 0) ?? "null")).toBeNull(); // scadenza <= adesso
  });
  it("giornate senza orari non compaiono", () => {
    expect(scadenzeSchedine([{ id: 1, matchday: 4 }]).size).toBe(0);
  });
});

describe("giaChiusaDaStato", () => {
  it("legge schedine_sito_importate; 0 se manca, vuoto o non numerico", () => {
    expect(giaChiusaDaStato([["altro", "9"], ["schedine_sito_importate", "12"]])).toBe(12);
    expect(giaChiusaDaStato([])).toBe(0);
    expect(giaChiusaDaStato([["schedine_sito_importate"]])).toBe(0);
    expect(giaChiusaDaStato([["schedine_sito_importate", "abc"]])).toBe(0);
  });
});

describe("password", () => {
  it("le 48 parole sono quelle del Python", () => {
    const py = readFileSync(`${__dirname}/../../bot_telegram.py`, "utf8");
    const blocco = /PAROLE_PASSWORD = \(([^)]*)\)/.exec(py)![1]!;
    expect(PAROLE_PASSWORD).toEqual([...blocco.matchAll(/"([^"]+)"/g)].map((m) => m[1]));
  });
  it("forma «parola-parola-parola-NN» (NN 10-99)", () => {
    for (let i = 0; i < 200; i++) expect(generaPassword()).toMatch(/^([a-z]+-){3}[1-9]\d$/);
  });
  it("interoCasuale scarta i valori che distorcerebbero (n=90)", () => {
    const risposte = [0xffffffff, 0xfffffff0, 7]; // i primi due cadono oltre il limite
    let i = 0;
    expect(interoCasuale(90, (a) => { a[0] = risposte[i++]!; return a; })).toBe(7);
    expect(i).toBe(3);
  });
  it("il corpo in KV ha solo sale, impronta, creata_il; l'impronta torna con quella del sito; la password non c'e'", async () => {
    const { password, corpo } = await nuovaPassword(Date.UTC(2026, 10, 29, 18, 0));
    const k = JSON.parse(corpo) as Record<string, string>;
    expect(Object.keys(k)).toEqual(["sale", "impronta", "creata_il"]);
    expect(k.creata_il).toBe("2026-11-29T18:00:00Z");
    expect(k.impronta).toBe(await improntaPassword(k.sale!, password));
    expect(corpo).not.toContain(password);
  });
});
