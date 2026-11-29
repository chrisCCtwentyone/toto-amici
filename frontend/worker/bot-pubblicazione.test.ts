// Prove della pubblicazione dello snapshot (tappa 4, blocco 1): KV di prova con guardia, slot, avvisi, fallimenti.
import { describe, expect, it } from "vitest";
import { SLOT, lavoriDovuti, oraDiRoma } from "./bot/lavori";
import { CHIAVE_MARCATORE, kvDiProvaSicuro, type KVMinimo } from "./bot/kv";
import {
  FALLIMENTI_PER_AVVISO, MAX_AVVISI_NEL_MESSAGGIO, conteggioFallimenti, copiaUsabile, improntaAvvisi, partiteRidotte, testoAvvisiSnapshot,
  testoEsitoPubblica,
} from "./bot/pubblicazione";

const finto = (iniziale: Record<string, string> = {}): KVMinimo & { dati: Map<string, string> } => {
  const dati = new Map(Object.entries(iniziale));
  return { dati, get: async (k) => dati.get(k) ?? null, put: async (k, v) => void dati.set(k, v) };
};

describe("kvDiProvaSicuro", () => {
  it("senza binding: errore chiaro", async () => {
    await expect(kvDiProvaSicuro(undefined)).rejects.toThrow(/non configurato/);
  });
  it("namespace vuoto: scrive il marcatore e lo accetta", async () => {
    const kv = finto();
    await expect(kvDiProvaSicuro(kv)).resolves.toBe(kv);
    expect(kv.dati.has(CHIAVE_MARCATORE)).toBe(true);
  });
  it("namespace col marcatore: accettato anche se ha gia' uno snapshot", async () => {
    const kv = finto({ [CHIAVE_MARCATORE]: "1", snapshot: "{}" });
    await expect(kvDiProvaSicuro(kv)).resolves.toBe(kv);
  });
  for (const chiave of ["snapshot", "segnale", "giornata_aperta"]) {
    it(`namespace con "${chiave}" ma senza marcatore (il KV vero): RIFIUTATO, nessuna scrittura`, async () => {
      const kv = finto({ [chiave]: "{}" });
      await expect(kvDiProvaSicuro(kv)).rejects.toThrow(/KV rifiutato/);
      expect(kv.dati.has(CHIAVE_MARCATORE)).toBe(false);
    });
  }
});

describe("slot di pubblicazione", () => {
  const slot = SLOT.filter((v) => v.lavoro === "pubblica").map((v) => v.slot);
  it("ai minuti :07 :22 :37 :52, mai fra 02:00 e 07:30", () => {
    expect(slot.length).toBeGreaterThan(60);
    for (const s of slot) {
      expect(["07", "22", "37", "52"]).toContain(s.slice(3));
      const m = Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
      expect(m < 120 || m >= 450).toBe(true);
    }
    expect(slot).toContain("07:37");
    expect(slot).not.toContain("07:22");
    expect(slot).not.toContain("03:07");
    expect(slot).not.toContain("01:52");
  });
  it("il tick */5 delle 09:10 (Roma) porta lo slot 09:07", () => {
    const ms = Date.UTC(2026, 11, 17, 8, 10); // 09:10 Roma, inverno
    expect(oraDiRoma(ms).minuti).toBe(9 * 60 + 10);
    expect(lavoriDovuti(ms).filter((l) => l.lavoro === "pubblica").map((l) => l.slot)).toEqual(["09:07"]);
  });
});

describe("partiteRidotte", () => {
  it("tiene solo i campi che servono", () => {
    const r = partiteRidotte({
      matches: [{ id: 1, matchday: 3, utcDate: "2026-09-01T18:00:00Z", status: "FINISHED", score: { fullTime: { home: 1, away: 0 } },
        homeTeam: { id: 9, name: "Inter FC", shortName: "Inter", crest: "x" }, awayTeam: { name: "Milan", shortName: "Milan" }, season: { startDate: "2026-08-23", id: 5 } }],
    });
    expect(r).toEqual([{ id: 1, matchday: 3, utcDate: "2026-09-01T18:00:00Z", homeTeam: { name: "Inter FC", shortName: "Inter" },
      awayTeam: { name: "Milan", shortName: "Milan" }, season: { startDate: "2026-08-23" } }]);
  });
  it("nessuna partita = errore", () => {
    expect(() => partiteRidotte({ matches: [] })).toThrow(/senza partite/);
    expect(() => partiteRidotte({})).toThrow(/senza partite/);
  });
  it("copia usabile solo se abbastanza recente", () => {
    expect(copiaUsabile(1000, 2000, 5000)).toBe(true);
    expect(copiaUsabile(1000, 9000, 5000)).toBe(false);
    expect(copiaUsabile(undefined, 2000, 5000)).toBe(false);
  });
});

describe("avvisi e fallimenti", () => {
  it("impronta: vuota senza avvisi, indipendente dall'ordine, di 16 esadecimali", async () => {
    expect(await improntaAvvisi([])).toBe("");
    const a = await improntaAvvisi(["b", "a"]);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(await improntaAvvisi(["a", "b"])).toBe(a);
    expect(await improntaAvvisi(["a", "c"])).not.toBe(a);
  });
  it("messaggio: taglia a 15 e dice quanti mancano; il testo passa da escapeMarkdown", () => {
    const molti = Array.from({ length: MAX_AVVISI_NEL_MESSAGGIO + 3 }, (_, i) => `avviso_${i}`);
    const t = testoAvvisiSnapshot(molti);
    expect(t).toContain("18 avvisi");
    expect(t).toContain("... e altri 3");
    expect(t).not.toContain(`avviso_${MAX_AVVISI_NEL_MESSAGGIO + 1}`);
    expect(t).toContain("avviso\\_0");
  });
  it("si avvisa solo al quarto fallimento di fila; un successo azzera", () => {
    let c = 0;
    const avvisi: boolean[] = [];
    for (let i = 0; i < FALLIMENTI_PER_AVVISO + 2; i++) {
      const r = conteggioFallimenti(c, "boom");
      c = r.contatore;
      avvisi.push(r.avvisa);
    }
    expect(avvisi).toEqual([false, false, false, true, false, false]);
    expect(conteggioFallimenti(c, null)).toEqual({ contatore: 0, avvisa: false });
  });
  it("risposta di /pubblica", () => {
    expect(testoEsitoPubblica({ stato: "pubblicato", byte: 2048, avvisi: ["x"], errore: null })).toBe("✅ Snapshot pubblicato sul KV di prova (2.0 KB).\nAvvisi: 1");
    expect(testoEsitoPubblica({ stato: "errore", byte: 0, avvisi: [], errore: "boom" })).toContain("Errore: boom");
  });
});
