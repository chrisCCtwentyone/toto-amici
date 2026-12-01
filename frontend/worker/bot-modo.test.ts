import { afterEach, describe, expect, it } from "vitest";
import { kvDiProvaSicuro } from "./bot/kv";
import { eModoVero, impostaModo, prefisso, scritturaAttiva, tokenTelegramDi } from "./bot/modo";
import { idCopiaSicuro } from "./bot/scrittura";
import { inviaMessaggioSenzaFormato, TUTTI_GLI_ADMIN } from "./bot/telegram";

afterEach(() => impostaModo({}, []));

const kvConDati = (): Map<string, string> => new Map([["snapshot", "{}"]]);
const comeKV = (m: Map<string, string>) => ({ get: async (k: string) => m.get(k) ?? null, put: async (k: string, v: string) => void m.set(k, v) });

describe("prova (default)", () => {
  it("niente modo vero: prefisso, token di prova, foglio vero rifiutato, KV col dato del sito rifiutato", async () => {
    impostaModo({}, [1, 2]);
    expect(eModoVero()).toBe(false);
    expect(prefisso()).toBe("[PROVA] ");
    expect(tokenTelegramDi({ TELEGRAM_TOKEN: "vero", TELEGRAM_TOKEN_PROVA: "prova" })).toBe("prova");
    expect(() => idCopiaSicuro({ SPREADSHEET_ID: "X", SPREADSHEET_ID_COPIA: "X" })).toThrow();
    expect(scritturaAttiva({ SPREADSHEET_ID: "X" })).toBe(false);
    await expect(kvDiProvaSicuro(comeKV(kvConDati()))).rejects.toThrow(/KV rifiutato/);
  });
});

describe("modo vero (solo con MODO_VERO=si)", () => {
  const env = { MODO_VERO: "si", SPREADSHEET_ID: "FOGLIO_VERO", TELEGRAM_TOKEN: "vero", TELEGRAM_TOKEN_PROVA: "prova" };
  it("scrive sul foglio vero, token vero, niente prefisso, KV vero accettato", async () => {
    impostaModo(env, [1, 2]);
    expect(eModoVero()).toBe(true);
    expect(prefisso()).toBe("");
    expect(tokenTelegramDi(env)).toBe("vero");
    expect(idCopiaSicuro(env)).toBe("FOGLIO_VERO");
    expect(scritturaAttiva(env)).toBe(true);
    await expect(kvDiProvaSicuro(comeKV(kvConDati()))).resolves.toBeDefined();
  });
  it("senza SPREADSHEET_ID non scrive", () => {
    expect(() => idCopiaSicuro({ MODO_VERO: "si" })).toThrow();
  });
  it("un valore diverso da 'si' resta prova", () => {
    expect(() => idCopiaSicuro({ MODO_VERO: "true", SPREADSHEET_ID: "X", SPREADSHEET_ID_COPIA: "X" })).toThrow();
  });
});

describe("avvisi a tutti gli admin", () => {
  const chiamate: number[] = [];
  const fetchFinto = (rifiuta: number[]): typeof fetch => async (_u, init) => {
    const chat = (JSON.parse(String(init?.body)) as { chat_id: number }).chat_id;
    chiamate.push(chat);
    return rifiuta.includes(chat) ? new Response("{}", { status: 403 }) : new Response('{"ok":true}', { status: 200 });
  };
  it("manda a ciascuno e un 403 non ferma gli altri", async () => {
    chiamate.length = 0;
    impostaModo({ MODO_VERO: "si" }, [10, 20, 30]);
    await inviaMessaggioSenzaFormato("t", TUTTI_GLI_ADMIN, "ciao", fetchFinto([20]));
    expect(chiamate).toEqual([10, 20, 30]);
  });
  it("se non ne raggiunge nessuno solleva", async () => {
    impostaModo({ MODO_VERO: "si" }, [10]);
    await expect(inviaMessaggioSenzaFormato("t", TUTTI_GLI_ADMIN, "ciao", fetchFinto([10]))).rejects.toThrow();
  });
  it("una chat normale resta una chat normale", async () => {
    chiamate.length = 0;
    impostaModo({ MODO_VERO: "si" }, [10, 20]);
    await inviaMessaggioSenzaFormato("t", 99, "ciao", fetchFinto([]));
    expect(chiamate).toEqual([99]);
  });
});
