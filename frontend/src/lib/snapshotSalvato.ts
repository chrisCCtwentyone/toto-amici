/** Ultimo snapshot visto, tenuto in localStorage per mostrare subito qualcosa alla visita dopo. */
import { VERSIONE_SCHEMA_SUPPORTATA, type Snapshot } from "../tipi/snapshot";

const CHIAVE = "toto-ultimo-snapshot";

export function leggiSnapshotSalvato(): Snapshot | null {
  try {
    const grezzo = localStorage.getItem(CHIAVE);
    if (!grezzo) return null;
    const s = JSON.parse(grezzo) as Snapshot | null;
    return s && typeof s === "object" && s.versione_schema === VERSIONE_SCHEMA_SUPPORTATA ? s : null;
  } catch {
    return null;
  }
}

export function salvaSnapshot(s: Snapshot): void {
  try {
    localStorage.setItem(CHIAVE, JSON.stringify(s));
  } catch {
    // quota piena o archivio bloccato: si ignora
  }
}
