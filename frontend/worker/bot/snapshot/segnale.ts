// Impronta e segnale di vita (porting di statistiche.py: impronta_snapshot, costruisci_segnale).
// L'impronta e' lo SHA-256 del JSON canonico di Python (chiavi ordinate, separatori compatti, ensure_ascii=False), senza `generato_il`.
// Il JSON di Python stampa un float intero come "800.0" e un int come "800": JS non distingue i due, quindi si decide dal nome della chiave
// (l'insieme qui sotto, ricavato dai tipi che il costruttore mette in ogni campo).
import { PAUSA_NOTTURNA, SOGLIA_ALLARME_MINUTI, VERSIONE_SCHEMA } from "./regole";
import { cmpStr, isoUtc, reprFloat } from "./util";

const CHIAVI_FLOAT: ReadonlySet<string> = new Set([
  "completamento", "entrata", "obiettivo", "quota", "quota_cassa_su_vincita", "quota_media", "saldo", "soglia_quota_doppia",
  "versato", "versato_cassa", "vincita_potenziale", "vincite", "win_rate",
]);

function canonico(v: unknown, float: boolean, out: string[]): void {
  if (v === null || v === undefined) out.push("null");
  else if (typeof v === "boolean") out.push(v ? "true" : "false");
  else if (typeof v === "number") out.push(float || !Number.isInteger(v) ? reprFloat(v) : String(v));
  else if (typeof v === "string") out.push(JSON.stringify(v));
  else if (Array.isArray(v)) {
    out.push("[");
    for (let i = 0; i < v.length; i++) {
      if (i) out.push(",");
      canonico(v[i], float, out); // il tipo della chiave si propaga agli elementi di una lista
    }
    out.push("]");
  } else {
    const o = v as Record<string, unknown>;
    // Python: min(x, 1) con x > 1 restituisce l'int 1 (non 1.0): "completamento" a obiettivo superato si stampa "1".
    const superato = typeof o["saldo"] === "number" && typeof o["obiettivo"] === "number" && o["saldo"] > o["obiettivo"];
    out.push("{");
    let primo = true;
    for (const k of Object.keys(o).sort(cmpStr)) {
      if (!primo) out.push(",");
      primo = false;
      out.push(JSON.stringify(k), ":");
      if (k === "completamento" && o[k] === 1 && superato) out.push("1");
      else canonico(o[k], CHIAVI_FLOAT.has(k), out);
    }
    out.push("}");
  }
}

/** Il JSON canonico dello snapshot SENZA `generato_il` (solo al livello alto). */
export function jsonCanonico(snapshot: object): string {
  const { generato_il: _senzaOrario, ...resto } = snapshot as Record<string, unknown>;
  const out: string[] = [];
  canonico(resto, false, out);
  return out.join("");
}

/** N22 - SHA-256 (esadecimale, 64 caratteri) del JSON canonico: due snapshot con gli stessi dati hanno la stessa impronta. */
export async function improntaSnapshot(snapshot: object): Promise<string> {
  const byte = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(jsonCanonico(snapshot)));
  return Array.from(new Uint8Array(byte), (b) => b.toString(16).padStart(2, "0")).join("");
}

export type Segnale = {
  versione_schema: number; ultimo_controllo_il: string; generato_il: string; impronta: string;
  soglia_allarme_minuti: number; pausa_notturna: { inizio: string; fine: string; fuso: string };
};

/**
 * N22 - il documento `segnale`, scritto a ogni controllo. Con l'impronta gia' calcolata (terzo argomento) e' sincrono:
 * l'impronta non dipende da `generato_il`, quindi si puo' riusare quella dello snapshot appena costruito.
 */
export function costruisciSegnale(snapshot: { generato_il: string }, adesso: Date, impronta: string): Segnale;
export function costruisciSegnale(snapshot: { generato_il: string }, adesso: Date): Promise<Segnale>;
export function costruisciSegnale(snapshot: { generato_il: string }, adesso: Date, impronta?: string): Segnale | Promise<Segnale> {
  const documento = (h: string): Segnale => ({
    versione_schema: VERSIONE_SCHEMA,
    ultimo_controllo_il: isoUtc(adesso.getTime()),
    generato_il: snapshot.generato_il,
    impronta: h,
    soglia_allarme_minuti: SOGLIA_ALLARME_MINUTI,
    pausa_notturna: { ...PAUSA_NOTTURNA },
  });
  return impronta === undefined ? improntaSnapshot(snapshot).then(documento) : documento(impronta);
}
