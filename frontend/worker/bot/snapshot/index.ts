// Punto d'ingresso del costruttore dello snapshot (porting di statistiche.py).
export { costruisciSnapshotConAvvisi, type Snapshot } from "./costruisci";
export { costruisciSegnale, improntaSnapshot, jsonCanonico, type Segnale } from "./segnale";

/** Il testo che va nel KV: JSON compatto, come json.dumps(..., ensure_ascii=False, separators=(",", ":")) del bot. */
export const serializzaSnapshot = (snapshot: object): string => JSON.stringify(snapshot);
