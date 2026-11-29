// Giornata aperta (tappa 4, blocco 2): la parte pura. Rifa' giornata_aperta / scadenze_schedine di bot_telegram.py.
// Il sito (worker/index.ts) la legge dal KV con la chiave `giornata_aperta` per decidere scadenza e composizione delle schedine:
// il formato, l'ordine dei campi e le stringhe devono restare quelli del Python (json.dumps con separatori compatti).
import { GIOCATORI } from "./status";

/** Regolamento: la bolletta si chiude 5 minuti prima della prima partita (MINUTI_SCADENZA_SCHEDINA del Python). */
export const MINUTI_SCADENZA_SCHEDINA = 5;
export const CHIAVE_STATO_SCHEDINE_SITO = "schedine_sito_importate";

type Partita = Record<string, unknown>;
type Squadra = { name?: unknown; shortName?: unknown };

function partitePerGiornata(partite: readonly Partita[]): Map<number, Partita[]> {
  const per = new Map<number, Partita[]>();
  for (const m of partite) {
    if (typeof m.matchday !== "number" || !m.matchday) continue; // `if m.get("matchday")` del Python
    (per.get(m.matchday) ?? per.set(m.matchday, []).get(m.matchday)!).push(m);
  }
  return per;
}

/** {giornata: scadenza (ms UTC)} = prima partita di TUTTA la giornata meno 5 minuti. Le giornate senza orari noti non compaiono. */
export function scadenzeSchedine(partite: readonly Partita[]): Map<number, number> {
  const scadenze = new Map<number, number>();
  for (const [numero, lista] of partitePerGiornata(partite)) {
    const orari = lista.map((m) => (typeof m.utcDate === "string" ? Date.parse(m.utcDate) : NaN)).filter((t) => !Number.isNaN(t));
    if (orari.length) scadenze.set(numero, Math.min(...orari) - MINUTI_SCADENZA_SCHEDINA * 60_000);
  }
  return scadenze;
}

const nome = (s: unknown): string => {
  const sq = (s ?? {}) as Squadra;
  return (typeof sq.shortName === "string" && sq.shortName) || (typeof sq.name === "string" && sq.name) || "?";
};
const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * La prima giornata la cui scadenza e' ancora futura, con le partite in ordine d'orario, come testo JSON compatto; null a stagione finita.
 * `giaChiusa`: ultima giornata le cui schedine sono gia' nel foglio e sul sito (foglio Stato): non si riapre, nemmeno se la prima
 * partita viene rinviata (verifica del 05/11/2026, problema 9).
 */
export function giornataAperta(partite: readonly Partita[], adessoMs: number, giaChiusa: number): string | null {
  const per = partitePerGiornata(partite);
  for (const [numero, scadenza] of [...scadenzeSchedine(partite)].sort((a, b) => a[0] - b[0])) {
    if (scadenza <= adessoMs || numero <= giaChiusa) continue;
    // Come sorted(key=utcDate or "9999") del Python: confronto fra stringhe, ordinamento stabile.
    const chiave = (m: Partita): string => (typeof m.utcDate === "string" && m.utcDate ? m.utcDate : "9999");
    const lista = [...per.get(numero)!].sort((a, b) => (chiave(a) < chiave(b) ? -1 : chiave(a) > chiave(b) ? 1 : 0));
    return JSON.stringify({
      giornata: numero,
      scadenza_il: iso(scadenza),
      partite: lista.map((m) => ({ id: m.id, casa: nome(m.homeTeam), ospite: nome(m.awayTeam), inizio_il: m.utcDate ?? null })),
      giocatori: GIOCATORI.map((g) => g.toUpperCase()),
    });
  }
  return null;
}

/** Valore di `schedine_sito_importate` nel foglio Stato (righe A:B): 0 se manca o non e' un numero. Mai solleva (R20). */
export function giaChiusaDaStato(righe: readonly (readonly unknown[])[]): number {
  for (const r of righe) {
    if (r.length && String(r[0]).trim() === CHIAVE_STATO_SCHEDINE_SITO) {
      const v = r.length > 1 ? String(r[1]).trim() : "";
      return /^\d+$/.test(v) ? Number(v) : 0;
    }
  }
  return 0;
}
