import { describe, expect, it, vi } from "vitest";
import { descriviPosizioni, giocatoreIniziale, leggiSalvato, puntiGrafico, salvaScelta } from "./logica";

describe("giocatoreIniziale", () => {
  it("usa il salvato solo se esiste ancora", () => {
    expect(giocatoreIniziale(["A", "B"], "B")).toBe("B");
    expect(giocatoreIniziale(["A", "B"], "Z")).toBe("A");
    expect(giocatoreIniziale(["A", "B"], null)).toBe("A");
    expect(giocatoreIniziale([], "A")).toBeNull();
  });
});

describe("storage bloccato", () => {
  it("non solleva mai", () => {
    vi.stubGlobal("localStorage", {
      getItem() { throw new Error("bloccato"); },
      setItem() { throw new Error("bloccato"); },
    });
    expect(leggiSalvato()).toBeNull();
    expect(() => salvaScelta("A")).not.toThrow();
    vi.unstubAllGlobals();
  });
});

describe("grafico", () => {
  it("la prima posizione sta in alto, l'ultima in basso", () => {
    expect(puntiGrafico([1, 16], 16)).toEqual([{ x: 0, y: 0 }, { x: 1, y: 1 }]);
  });
  it("una sola giornata sta al centro; posizioni fuori scala vengono tenute dentro", () => {
    expect(puntiGrafico([3], 16)[0]!.x).toBe(0.5);
    expect(puntiGrafico([99], 16)[0]!.y).toBe(1);
  });
  it("si descrive a parole", () => {
    expect(descriviPosizioni([2, 1])).toContain("giornata 2, 1°");
    expect(descriviPosizioni([])).toContain("Nessuna");
  });
});
