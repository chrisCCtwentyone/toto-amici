import { describe, expect, it, vi } from "vitest";
import { CHIAVE_NOVITA_VISTE, NOVITA, VERSIONE_CORRENTE, leggiNovitaViste, novitaDaMostrare, segnaNovitaViste } from "./novita";

describe("novita'", () => {
  it("si mostrano a chi non le ha viste o ha visto una versione vecchia, mai due volte", () => {
    expect(novitaDaMostrare(null)).toBe(NOVITA[0]);
    expect(novitaDaMostrare("2.9.0")).toBe(NOVITA[0]);
    expect(novitaDaMostrare(VERSIONE_CORRENTE)).toBeNull();
  });
  it("segnare come viste ricorda la versione", () => {
    const m = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) });
    segnaNovitaViste();
    expect(m.get(CHIAVE_NOVITA_VISTE)).toBe(VERSIONE_CORRENTE);
    expect(novitaDaMostrare(leggiNovitaViste())).toBeNull();
  });
  it("localStorage che solleva non rompe", () => {
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("x"); }, setItem: () => { throw new Error("x"); } });
    expect(leggiNovitaViste()).toBeNull();
    expect(() => segnaNovitaViste()).not.toThrow();
  });
});
