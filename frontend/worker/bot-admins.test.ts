import { afterEach, describe, expect, it, vi } from "vitest";
import { avvisaAdmin, destinatariNotifica, leggiAdminIds, tracciaAzione } from "./bot/admins";

afterEach(() => vi.unstubAllGlobals());

describe("leggiAdminIds", () => {
  it("owner primo, nessun doppione, valori storti scartati", () => {
    expect(leggiAdminIds("11", "22, 11;33 abc ,,-5 0")).toEqual([11, 22, 33]);
  });
  it("senza owner e senza elenco: vuota (bot muto, non aperto)", () => {
    expect(leggiAdminIds(undefined, undefined)).toEqual([]);
    expect(leggiAdminIds("", "")).toEqual([]);
  });
});

describe("destinatariNotifica", () => {
  it("tutti, uno solo o escluso chi ha agito", () => {
    expect(destinatariNotifica([1, 2, 3])).toEqual([1, 2, 3]);
    expect(destinatariNotifica([1, 2, 3], 2)).toEqual([2]);
    expect(destinatariNotifica([1, 2, 3], undefined, 2)).toEqual([1, 3]);
  });
});

describe("avvisaAdmin / tracciaAzione", () => {
  it("un invio fallito non ferma gli altri", async () => {
    const chiamate: number[] = [];
    vi.stubGlobal("fetch", async (_u: string, init: { body: string }) => {
      const id = JSON.parse(init.body).chat_id as number;
      chiamate.push(id);
      return id === 2 ? new Response("{}", { status: 403 }) : new Response(JSON.stringify({ ok: true, result: {} }));
    });
    expect(await avvisaAdmin("T", [1, 2, 3], "ciao")).toBe(2);
    expect(chiamate).toContain(3);
  });
  it("traccia: scrive agli altri, non a chi ha agito, con nome protetto", async () => {
    const testi: Record<number, string> = {};
    vi.stubGlobal("fetch", async (_u: string, init: { body: string }) => {
      const b = JSON.parse(init.body);
      testi[b.chat_id] = b.text;
      return new Response(JSON.stringify({ ok: true, result: {} }));
    });
    expect(await tracciaAzione("T", [1, 2], { id: 1, nome: "Sil_vio" }, "ha fatto X")).toBe(1);
    expect(testi[1]).toBeUndefined();
    expect(testi[2]).toContain("Sil\\_vio");
    expect(testi[2]).toContain("ha fatto X");
  });
  it("da solo: niente da inviare, non solleva", async () => {
    vi.stubGlobal("fetch", async () => { throw new Error("non doveva chiamare"); });
    expect(await tracciaAzione("T", [1], { id: 1, nome: "A" }, "x")).toBe(0);
  });
});
