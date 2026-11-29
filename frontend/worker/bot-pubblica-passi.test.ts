// Prove dei passi di pubblicazione (costruisci + scrivi) con storage e KV finti, sui dati golden del Python.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { pubblicaCostruisci, pubblicaScrivi } from "./bot/passi-pubblica";
import { partiteRidotte } from "./bot/pubblicazione";
import type { KVMinimo } from "./bot/kv";
import type { Contesto } from "./bot/passi-lavori";

type Golden = { input: { classifica: string[][]; cassa: string[][]; giocate: string[][]; partiteFd: unknown; adesso: string }; snapshot: Record<string, unknown>; impronta: string; segnale: Record<string, unknown> };
const golden = (nome: string): Golden => JSON.parse(readFileSync(`${__dirname}/bot/snapshot/golden/${nome}.json`, "utf8")) as Golden;

const storageFinto = () => {
  const m = new Map<string, unknown>();
  return {
    m,
    get: async (k: string) => structuredClone(m.get(k)),
    put: async (k: string, v: unknown) => void m.set(k, structuredClone(v)),
    delete: async (k: string | string[]) => { for (const x of Array.isArray(k) ? k : [k]) m.delete(x); return true; },
  };
};
const kvFinto = (iniziale: Record<string, string> = {}): KVMinimo & { dati: Map<string, string> } => {
  const dati = new Map(Object.entries(iniziale));
  return { dati, get: async (k) => dati.get(k) ?? null, put: async (k, v) => void dati.set(k, v) };
};
const contesto = (storage: ReturnType<typeof storageFinto>, kv: KVMinimo | undefined, adesso: number): Contesto =>
  ({ env: { KV_PROVA: kv } as never, storage: storage as never, adesso, token: async () => { throw new Error("no"); }, accoda: async () => undefined });

const g = golden("stagione-5");
const adesso = new Date(g.input.adesso).getTime();
const semina = async (st: ReturnType<typeof storageFinto>, giro: string, input = g.input) =>
  st.put(`dati:${giro}`, { classifica: input.classifica, cassa: input.cassa, giocate: input.giocate, partite: partiteRidotte(input.partiteFd), salvato: adesso });

describe("pubblica: costruisci + scrivi sul KV di prova", () => {
  it("primo giro: scrive snapshot e segnale uguali al Python (a meno dell'orario del segnale), poi pulisce", async () => {
    const st = storageFinto(); const kv = kvFinto();
    await semina(st, "g1");
    await pubblicaCostruisci(contesto(st, kv, adesso), { giro: "g1" });
    await pubblicaScrivi(contesto(st, kv, adesso), { giro: "g1", chat: 1 });
    const snap = JSON.parse(kv.dati.get("snapshot")!);
    expect(snap.generato_il).toBe(g.snapshot.generato_il);
    expect({ ...snap, generato_il: 0 }).toEqual({ ...g.snapshot, generato_il: 0 });
    const seg = JSON.parse(kv.dati.get("segnale")!);
    expect(seg.impronta).toBe(g.impronta);
    expect(seg.generato_il).toBe(snap.generato_il);
    expect([...st.m.keys()].filter((k) => k.startsWith("dati:"))).toEqual(["dati:g1:esito"]);
    expect(st.m.get("pub:impronta")).toBe(g.impronta);
  });

  it("secondo giro con dati uguali: lo snapshot NON si riscrive, il segnale si', col generato_il gia' pubblicato", async () => {
    const st = storageFinto(); const kv = kvFinto();
    await semina(st, "g1");
    await pubblicaCostruisci(contesto(st, kv, adesso), { giro: "g1" });
    await pubblicaScrivi(contesto(st, kv, adesso), { giro: "g1", chat: 1 });
    const primo = kv.dati.get("snapshot");
    const generato = JSON.parse(primo!).generato_il;
    const dopo = adesso + 15 * 60_000;
    await semina(st, "g2");
    await pubblicaCostruisci(contesto(st, kv, dopo), { giro: "g2" });
    await pubblicaScrivi(contesto(st, kv, dopo), { giro: "g2", chat: 1 });
    expect(kv.dati.get("snapshot")).toBe(primo);
    const seg = JSON.parse(kv.dati.get("segnale")!);
    expect(seg.generato_il).toBe(generato);
    expect(seg.ultimo_controllo_il).not.toBe(generato);
  });

  it("forza: riscrive lo snapshot anche con impronta uguale", async () => {
    const st = storageFinto(); const kv = kvFinto();
    await semina(st, "g1");
    await pubblicaCostruisci(contesto(st, kv, adesso), { giro: "g1" });
    await pubblicaScrivi(contesto(st, kv, adesso), { giro: "g1", chat: 1 });
    kv.dati.delete("snapshot");
    await semina(st, "g2");
    await pubblicaCostruisci(contesto(st, kv, adesso + 60_000), { giro: "g2", forza: true });
    await pubblicaScrivi(contesto(st, kv, adesso + 60_000), { giro: "g2", chat: 1 });
    expect(kv.dati.has("snapshot")).toBe(true);
  });

  it("dati illeggibili: niente snapshot e niente segnale (R37)", async () => {
    const st = storageFinto(); const kv = kvFinto();
    await st.put("dati:g1", { classifica: [], cassa: [], giocate: [], partite: [], salvato: adesso });
    await pubblicaCostruisci(contesto(st, kv, adesso), { giro: "g1" });
    await pubblicaScrivi(contesto(st, kv, adesso), { giro: "g1", chat: 1 });
    expect(kv.dati.has("snapshot")).toBe(false);
    expect(kv.dati.has("segnale")).toBe(false);
  });

  it("KV che somiglia a quello vero (ha uno snapshot, niente marcatore): rifiutato, nulla scritto", async () => {
    const st = storageFinto(); const kv = kvFinto({ snapshot: "{}" });
    await semina(st, "g1");
    await pubblicaCostruisci(contesto(st, kv, adesso), { giro: "g1" });
    await expect(pubblicaScrivi(contesto(st, kv, adesso), { giro: "g1", chat: 1 })).rejects.toThrow(/KV rifiutato/);
    expect(kv.dati.get("snapshot")).toBe("{}");
    expect(kv.dati.has("segnale")).toBe(false);
    expect(st.m.has("pub:impronta")).toBe(false);
  });

  it("snapshot grande (38 giornate): si spezza in blocchi sotto il limite del DO e si ricompone identico", async () => {
    const big = golden("stagione-38");
    const st = storageFinto(); const kv = kvFinto();
    await st.put("dati:g1", { classifica: big.input.classifica, cassa: big.input.cassa, giocate: big.input.giocate, partite: partiteRidotte(big.input.partiteFd), salvato: adesso });
    const c = contesto(st, kv, new Date(big.input.adesso).getTime());
    await pubblicaCostruisci(c, { giro: "g1" });
    const blocchi = [...st.m.keys()].filter((k) => k.startsWith("dati:g1:snap:"));
    expect(blocchi.length).toBeGreaterThan(1);
    for (const k of blocchi) expect((st.m.get(k) as { testo: string }).testo.length).toBeLessThanOrEqual(400_000);
    await pubblicaScrivi(c, { giro: "g1", chat: 1 });
    expect(JSON.parse(kv.dati.get("snapshot")!)).toEqual(big.snapshot);
    expect([...st.m.keys()].some((k) => k.includes(":snap:"))).toBe(false);
  });
});

describe("pubblica: giornata aperta (blocco 2)", () => {
  const prossima = (n: number) => ({ id: n, matchday: 30, utcDate: new Date(adesso + 3 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z"), homeTeam: { name: "A" }, awayTeam: { name: "B" } });
  const semina2 = (st: ReturnType<typeof storageFinto>, giro: string, extra: Record<string, unknown> = {}) =>
    st.put(`dati:${giro}`, { classifica: g.input.classifica, cassa: g.input.cassa, giocate: g.input.giocate, partite: [...partiteRidotte(g.input.partiteFd), prossima(9001)], salvato: adesso, ...extra });

  it("scrive giornata_aperta in KV, una volta sola finche' non cambia; forza la riscrive", async () => {
    const st = storageFinto(); const kv = kvFinto();
    await semina2(st, "g1");
    await pubblicaCostruisci(contesto(st, kv, adesso), { giro: "g1" });
    await pubblicaScrivi(contesto(st, kv, adesso), { giro: "g1", chat: 1 });
    const aperta = JSON.parse(kv.dati.get("giornata_aperta")!);
    expect(aperta.giornata).toBe(30);
    kv.dati.delete("giornata_aperta");
    await semina2(st, "g2");
    await pubblicaCostruisci(contesto(st, kv, adesso), { giro: "g2" });
    await pubblicaScrivi(contesto(st, kv, adesso), { giro: "g2", chat: 1 });
    expect(kv.dati.has("giornata_aperta")).toBe(false); // invariata: non riscritta
    await semina2(st, "g3");
    await pubblicaCostruisci(contesto(st, kv, adesso), { giro: "g3", forza: true });
    await pubblicaScrivi(contesto(st, kv, adesso), { giro: "g3", chat: 1, forza: true });
    expect(kv.dati.has("giornata_aperta")).toBe(true);
  });

  it("giornata gia' chiusa nel foglio Stato: non si pubblica", async () => {
    const st = storageFinto(); const kv = kvFinto();
    await semina2(st, "g1", { giaChiusa: 30 });
    await pubblicaCostruisci(contesto(st, kv, adesso), { giro: "g1" });
    await pubblicaScrivi(contesto(st, kv, adesso), { giro: "g1", chat: 1 });
    expect(kv.dati.has("giornata_aperta")).toBe(false);
  });

  it("anche con i dati dello snapshot illeggibili la giornata aperta esce (R37: le due cose sono indipendenti)", async () => {
    const st = storageFinto(); const kv = kvFinto();
    await st.put("dati:g1", { classifica: [], cassa: [], giocate: [], partite: [prossima(1)], salvato: adesso });
    await pubblicaCostruisci(contesto(st, kv, adesso), { giro: "g1" });
    await pubblicaScrivi(contesto(st, kv, adesso), { giro: "g1", chat: 1 });
    expect(kv.dati.has("snapshot")).toBe(false);
    expect(kv.dati.has("giornata_aperta")).toBe(true);
  });
});

