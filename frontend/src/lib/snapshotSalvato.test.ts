import { beforeEach, describe, expect, it, vi } from "vitest";
import { leggiSnapshotSalvato, salvaSnapshot } from "./snapshotSalvato";
import { VERSIONE_SCHEMA_SUPPORTATA, type Snapshot } from "../tipi/snapshot";

function finto() {
  const m = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
  });
  return m;
}

describe("snapshotSalvato", () => {
  beforeEach(() => void finto());
  it("round trip", () => {
    const s = { versione_schema: VERSIONE_SCHEMA_SUPPORTATA } as Snapshot;
    salvaSnapshot(s);
    expect(leggiSnapshotSalvato()).toEqual(s);
  });
  it("vuoto, corrotto o schema diverso -> null", () => {
    expect(leggiSnapshotSalvato()).toBeNull();
    const m = finto();
    m.set("toto-ultimo-snapshot", "{rotto");
    expect(leggiSnapshotSalvato()).toBeNull();
    m.set("toto-ultimo-snapshot", JSON.stringify({ versione_schema: "x" }));
    expect(leggiSnapshotSalvato()).toBeNull();
  });
  it("localStorage che solleva non rompe", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => { throw new Error("no"); },
      setItem: () => { throw new Error("quota"); },
    });
    expect(leggiSnapshotSalvato()).toBeNull();
    expect(() => salvaSnapshot({} as Snapshot)).not.toThrow();
  });
});
