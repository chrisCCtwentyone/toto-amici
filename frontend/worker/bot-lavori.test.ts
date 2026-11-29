// Prove dei lavori programmati del bot di prova (tappa 3, sezione 4): orari di Roma, slot, finestra di recupero.
import { describe, expect, it } from "vitest";
import { FINESTRA_RECUPERO_MIN, SLOT, lavoriDovuti, oraDiRoma } from "./bot/lavori";

const min = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
const TICK = 5 * 60_000;

// Tutti i tick */5 UTC che cadono nella data di Roma indicata (include i giorni da 23 o 25 ore).
function tickDelGiorno(data: string): number[] {
  const inizio = Date.parse(`${data}T00:00:00Z`) - 3 * 3600_000;
  const out: number[] = [];
  for (let t = inizio; t < inizio + 30 * 3600_000; t += TICK) if (oraDiRoma(t).data === data) out.push(t);
  return out;
}

// Gli slot attesi per un giorno: con giorni, solo se il giorno della settimana coincide.
function attesi(data: string): string[] {
  const dow = oraDiRoma(Date.parse(`${data}T12:00:00Z`)).giornoSettimana;
  return SLOT.filter((v) => !v.giorni || v.giorni.includes(dow)).map((v) => `fatto:${v.lavoro}:${data}:${v.slot}`).sort();
}

describe("oraDiRoma", () => {
  it("inverno: UTC+1", () => {
    expect(oraDiRoma(Date.UTC(2026, 11, 15, 22, 30))).toEqual({ data: "2026-12-15", minuti: 23 * 60 + 30, giornoSettimana: 2 });
    expect(oraDiRoma(Date.UTC(2026, 11, 15, 23, 30))).toEqual({ data: "2026-12-16", minuti: 30, giornoSettimana: 3 });
  });
  it("estate: UTC+2", () => {
    expect(oraDiRoma(Date.UTC(2027, 6, 5, 7, 5))).toEqual({ data: "2027-07-05", minuti: 9 * 60 + 5, giornoSettimana: 1 });
    expect(oraDiRoma(Date.UTC(2027, 6, 5, 22, 0))).toEqual({ data: "2027-07-06", minuti: 0, giornoSettimana: 2 });
  });
  it("domenica = 0", () => {
    expect(oraDiRoma(Date.UTC(2026, 10, 22, 12, 0)).giornoSettimana).toBe(0);
  });
});

describe("tabella slot", () => {
  it("nessuno slot fra 02:00 e 07:30, nessuno vicino alla mezzanotte che la scavalchi", () => {
    for (const v of SLOT) {
      const m = min(v.slot);
      expect(m < 2 * 60 || m >= 7 * 60 + 30).toBe(true);
      expect(m + FINESTRA_RECUPERO_MIN).toBeLessThanOrEqual(24 * 60);
    }
  });
});

describe("lavoriDovuti", () => {
  it("finestra: a slot+14 dovuto, a slot+15 no", () => {
    // 09:17 riepilogo, 17 dic 2026 (inverno): 09:17 Roma = 08:17 UTC
    const base = Date.UTC(2026, 11, 17, 8, 17);
    expect(lavoriDovuti(base - 60_000).map((l) => l.lavoro)).not.toContain("riepilogo");
    expect(lavoriDovuti(base + 14 * 60_000).map((l) => l.lavoro)).toContain("riepilogo");
    expect(lavoriDovuti(base + 15 * 60_000).map((l) => l.lavoro)).not.toContain("riepilogo");
  });

  it("chiave e campi", () => {
    expect(lavoriDovuti(Date.UTC(2026, 11, 17, 9, 12)).filter((l) => l.lavoro !== "pubblica" && l.lavoro !== "importa")).toEqual([
      { lavoro: "promemoria", data: "2026-12-17", slot: "10:02", chiave: "fatto:promemoria:2026-12-17:10:02" },
    ]);
  });

  const GIORNI = ["2026-11-23", "2026-11-24", "2026-10-25", "2027-03-28", "2027-10-31", "2027-07-05"];
  for (const data of GIORNI) {
    it(`tutti i tick */5 del ${data}: ogni slot compare in 1-3 tick consecutivi, nessuno perso o doppio`, () => {
      const tick = tickDelGiorno(data);
      const perChiave = new Map<string, number[]>();
      tick.forEach((t, i) => {
        for (const l of lavoriDovuti(t)) {
          expect(l.data).toBe(data);
          const m = min(l.slot);
          expect(m < 2 * 60 || m >= 7 * 60 + 30).toBe(true);
          perChiave.set(l.chiave, [...(perChiave.get(l.chiave) ?? []), i]);
        }
      });
      expect([...perChiave.keys()].sort()).toEqual(attesi(data));
      for (const indici of perChiave.values()) {
        expect(indici.length).toBeGreaterThanOrEqual(1);
        expect(indici.length).toBeLessThanOrEqual(3);
        expect(indici.at(-1)! - indici[0]!).toBe(indici.length - 1);
      }
    });
  }

  it("backup solo il lunedì", () => {
    expect(attesi("2026-11-23").some((c) => c.includes("backup"))).toBe(true);
    expect(attesi("2026-11-24").some((c) => c.includes("backup"))).toBe(false);
  });
});
