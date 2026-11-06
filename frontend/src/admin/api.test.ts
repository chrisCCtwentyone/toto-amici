import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prendiCodice } from "./api";

const CODICE = "b".repeat(32);

describe("prendiCodice", () => {
  let archivio: Record<string, string>;
  beforeEach(() => {
    archivio = {};
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => archivio[k] ?? null,
      setItem: (k: string, v: string) => { archivio[k] = v; },
      removeItem: (k: string) => { delete archivio[k]; },
    });
    vi.stubGlobal("history", { replaceState: vi.fn() });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("prende il codice dall'indirizzo, lo salva e lo toglie dalla barra", () => {
    vi.stubGlobal("location", { hash: `#admin=${CODICE}` });
    expect(prendiCodice()).toBe(CODICE);
    expect(archivio["admin-codice"]).toBe(CODICE);
    expect(history.replaceState).toHaveBeenCalledWith(null, "", "#admin");
  });

  it("senza codice nell'indirizzo usa quello della sessione", () => {
    archivio["admin-codice"] = CODICE;
    vi.stubGlobal("location", { hash: "#admin" });
    expect(prendiCodice()).toBe(CODICE);
  });

  it("un codice storto non vale", () => {
    vi.stubGlobal("location", { hash: "#admin=corto" });
    expect(prendiCodice()).toBeNull();
    archivio["admin-codice"] = "<script>";
    vi.stubGlobal("location", { hash: "#admin" });
    expect(prendiCodice()).toBeNull();
  });

  it("storage bloccato: il codice vale comunque per questa visita", () => {
    vi.stubGlobal("sessionStorage", { setItem: () => { throw new Error("bloccato"); }, getItem: () => { throw new Error("bloccato"); } });
    vi.stubGlobal("location", { hash: `#admin=${CODICE}` });
    expect(prendiCodice()).toBe(CODICE);
  });
});
