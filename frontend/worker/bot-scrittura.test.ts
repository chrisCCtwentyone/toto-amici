// Scrittura in ombra (tappa 3): la guardia sull'ID e le quattro scritture di esegui_calcolo_risultati, con fetch finto.
import { describe, expect, it } from "vitest";
import { idCopiaSicuro, scriviEsitoSuCopia } from "./bot/scrittura";

const VERO = "ID_FOGLIO_VERO";
const COPIA = "ID_COPIA";

describe("idCopiaSicuro", () => {
  it("accetta una copia diversa dal foglio vero", () => {
    expect(idCopiaSicuro({ SPREADSHEET_ID: VERO, SPREADSHEET_ID_COPIA: ` ${COPIA} ` })).toBe(COPIA);
  });
  it("rifiuta copia mancante, vuota o uguale al foglio vero (anche con spazi)", () => {
    expect(() => idCopiaSicuro({ SPREADSHEET_ID: VERO })).toThrow(/COPIA mancante/);
    expect(() => idCopiaSicuro({ SPREADSHEET_ID: VERO, SPREADSHEET_ID_COPIA: "  " })).toThrow(/COPIA mancante/);
    expect(() => idCopiaSicuro({ SPREADSHEET_ID: VERO, SPREADSHEET_ID_COPIA: ` ${VERO}\n` })).toThrow(/uguale al foglio vero/);
  });
  it("rifiuta se non puo' confrontare con il foglio vero", () => {
    expect(() => idCopiaSicuro({ SPREADSHEET_ID_COPIA: COPIA })).toThrow(/SPREADSHEET_ID mancante/);
  });
});

describe("scriviEsitoSuCopia", () => {
  let righeCopia = 1000;
  const chiamate: { url: string; metodo: string; corpo: unknown; auth: string | null }[] = [];
  const fetchFinto = (async (url: string, init: RequestInit) => {
    if (!init.body) return new Response(JSON.stringify({ sheets: [{ properties: { sheetId: 7, title: "Giocate", gridProperties: { rowCount: righeCopia } } }] }), { status: 200 });
    chiamate.push({ url, metodo: init.method ?? "GET", corpo: JSON.parse(String(init.body)), auth: new Headers(init.headers).get("Authorization") });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const id = idCopiaSicuro({ SPREADSHEET_ID: VERO, SPREADSHEET_ID_COPIA: COPIA });

  it("scrive Giocate, colori, Classifica e Cassa nell'ordine del Python, solo sulla copia", async () => {
    chiamate.length = 0;
    const esito = {
      celle: [{ range: "Giocate!G2", values: [["V"]] }], stili: [{ repeatCell: {} }],
      classifica: [["Giocatore", "Punti"]], cassaNuove: [["G1", "ANNA", "10", "x"]],
    };
    await scriviEsitoSuCopia(id, esito as never, "tok", fetchFinto);
    expect(chiamate.map((c) => c.metodo)).toEqual(["POST", "POST", "PUT", "POST"]);
    expect(chiamate[0]?.url).toContain(`/${COPIA}/values:batchUpdate`);
    expect(chiamate[0]?.corpo).toEqual({ valueInputOption: "USER_ENTERED", data: esito.celle });
    expect(chiamate[1]?.url).toContain(`/${COPIA}:batchUpdate`);
    expect(chiamate[1]?.corpo).toEqual({ requests: esito.stili });
    expect(chiamate[2]?.url).toContain("/values/Classifica!A1?valueInputOption=USER_ENTERED");
    expect(chiamate[3]?.url).toContain("/values/Cassa!A%3AD:append?valueInputOption=USER_ENTERED");
    for (const c of chiamate) { expect(c.url).not.toContain(VERO); expect(c.auth).toBe("Bearer tok"); }
  });

  it("allunga Giocate sulla copia se le righe da scrivere sono oltre la griglia (copia piu' corta del foglio vero)", async () => {
    chiamate.length = 0;
    righeCopia = 2081;
    await scriviEsitoSuCopia(id, { celle: [{ range: "Giocate!G2082", values: [["V"]] }], stili: [], classifica: null, cassaNuove: [] } as never, "tok", fetchFinto);
    expect(chiamate[0]?.corpo).toEqual({ requests: [{ appendDimension: { sheetId: 7, dimension: "ROWS", length: 1 } }] });
    expect(chiamate[0]?.url).toContain(`/${COPIA}:batchUpdate`);
    expect(chiamate[1]?.url).toContain("/values:batchUpdate");
    chiamate.length = 0;
    righeCopia = 3000;
    await scriviEsitoSuCopia(id, { celle: [{ range: "Giocate!G2082", values: [["V"]] }], stili: [], classifica: null, cassaNuove: [] } as never, "tok", fetchFinto);
    expect(JSON.stringify(chiamate.map((c) => c.corpo))).not.toContain("appendDimension");
  });

  it("non scrive nulla se il calcolo non ha niente da scrivere (nessuna riga Cassa vuota)", async () => {
    chiamate.length = 0;
    await scriviEsitoSuCopia(id, { celle: [], stili: [], classifica: null, cassaNuove: [] } as never, "tok", fetchFinto);
    expect(chiamate).toEqual([]);
  });
});
