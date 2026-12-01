// Risultato inserito a mano (tappa 5, blocco 5). Protegge R9 (resta in Stato e vale a ogni calcolo), R20 (se Stato non risponde si va avanti),
// R8 (si scrive solo sulla COPIA) e il passaggio dalla conversazione alla catena `manuale`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { leggiRisultatiManuali } from "./calcolo";
import { passoSuccessivo } from "./bot/coda";
import { transizione, type StatoConversazione } from "./bot/conversazione";
import { manualeSalva, valoreConRisultatoManuale } from "./bot/manuale";
import { applicaEsito, type Contesto } from "./bot/passi-lavori";

const VERO = "ID_VERO";
const COPIA = "ID_COPIA";
const R = { casa: "FC Internazionale Milano", ospite: "AC Milan", gol_casa: 2, gol_ospite: 1 };

describe("valoreConRisultatoManuale", () => {
  it("parte da vuoto, anche con un valore rovinato o della forma sbagliata", () => {
    for (const rotto of ["", "{", "[1,2]", "null"]) expect(JSON.parse(valoreConRisultatoManuale(rotto, 3, R))).toEqual({ "3": [R] });
  });
  it("rimettere la stessa partita la sostituisce, le altre e le altre giornate restano", () => {
    const prima = JSON.stringify({ "3": [{ casa: "A", ospite: "B", gol_casa: 0, gol_ospite: 0 }, { ...R, gol_casa: 9 }], "4": [{ casa: "C", ospite: "D", gol_casa: 1, gol_ospite: 1 }] });
    const dopo = JSON.parse(valoreConRisultatoManuale(prima, 3, R)) as Record<string, unknown[]>;
    expect(dopo["3"]).toEqual([{ casa: "A", ospite: "B", gol_casa: 0, gol_ospite: 0 }, R]);
    expect(dopo["4"]).toHaveLength(1);
  });
  it("quello che scrive lo legge il calcolo (stesso formato di Python)", () => {
    const valore = valoreConRisultatoManuale("{}", 3, R);
    expect(leggiRisultatiManuali([["Chiave", "Valore"], ["risultati_manuali", valore]], 3)).toEqual([R]);
  });
});

describe("conversazione -> catena", () => {
  const stato: StatoConversazione = { stato: "CONFERMA_RISULTATO", file_id: [], giornata: "3", aggiornato_il: 0,
    partita: { casa: "Inter", ospite: "Milan", casa_full: R.casa, ospite_full: R.ospite }, risultato: { gol_casa: 2, gol_ospite: 1 } };
  it("conferma: chiude la conversazione e chiede il lavoro con i nomi COMPLETI della partita", () => {
    const e = transizione(stato, { tipo: "callback", data: "confermamanuale_si" }, 1000);
    expect(e.stato).toBeNull();
    expect(e.serve).toEqual({ tipo: "manuale", giornata: 3, ...R });
  });
  it("applicaEsito accoda la catena `manuale` dal passo di scrittura", async () => {
    const accodati: [string, Record<string, unknown>][] = [];
    const c = { env: { TELEGRAM_TOKEN_PROVA: "t" }, storage: { put: async () => undefined, delete: async () => true }, adesso: 1000,
      accoda: async (p: string, a: Record<string, unknown>) => void accodati.push([p, a]) } as unknown as Contesto;
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } })));
    await applicaEsito(c, 7, 7, 5, "g", transizione(stato, { tipo: "callback", data: "confermamanuale_si" }, 1000));
    expect(accodati).toEqual([["token-scrittura", { chat: 7, utente: 7, giro: "g", catena: "manuale", giornata: 3, risultato: R }]]);
    vi.unstubAllGlobals();
  });
  it("la catena: scrive Stato, poi rifa lettura e scrittura in ombra", () => {
    const passi: string[] = [];
    for (let p: string | null = "token-scrittura"; p; p = passoSuccessivo("manuale", p as never)) passi.push(p);
    expect(passi).toEqual(["token-scrittura", "manuale-salva", "token", "leggi", "scrivi-ombra", "verifica-ombra"]);
  });
});

describe("manualeSalva", () => {
  let stato: string[][];
  let scritture: { url: string; corpo: { values: string[][] } }[];
  let statoFallisce = false;
  const contesto = (): Contesto => ({
    env: { SPREADSHEET_ID: VERO, SPREADSHEET_ID_COPIA: COPIA } as never, storage: {} as never, adesso: 0,
    token: async () => { throw new Error("no"); }, tokenScrittura: async () => ({ valore: "tok", scade: 1e12 }) as never, accoda: async () => undefined,
  });
  beforeEach(() => {
    stato = [["Chiave", "Valore"], ["altro", "x"]];
    scritture = [];
    statoFallisce = false;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes(`/${VERO}/`)) throw new Error("TOCCATO IL FOGLIO VERO");
      if (statoFallisce) return new Response("{}", { status: 400 });
      if ((init?.method ?? "GET") === "GET") return new Response(JSON.stringify({ values: stato }));
      const corpo = JSON.parse(String(init?.body)) as { values: string[][] };
      scritture.push({ url, corpo });
      stato = corpo.values;
      return new Response("{}");
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("scrive il risultato in Stato della copia e tiene le altre chiavi (R9, R8)", async () => {
    await manualeSalva(contesto(), { giornata: 3, risultato: R });
    expect(scritture).toHaveLength(1);
    expect(scritture[0]!.url).toContain(`/${COPIA}/`);
    expect(stato).toContainEqual(["altro", "x"]);
    expect(leggiRisultatiManuali(stato, 3)).toEqual([R]);
  });
  it("reinserendo lo stesso risultato corretto non ne restano due", async () => {
    await manualeSalva(contesto(), { giornata: 3, risultato: { ...R, gol_casa: 9 } });
    await manualeSalva(contesto(), { giornata: 3, risultato: R });
    expect(leggiRisultatiManuali(stato, 3)).toEqual([R]);
  });
  it("se Stato non risponde non solleva: il risultato vale lo stesso per questo calcolo (R20)", async () => {
    statoFallisce = true;
    await expect(manualeSalva(contesto(), { giornata: 3, risultato: R })).resolves.toBeUndefined();
    expect(scritture).toHaveLength(0);
  });
});
