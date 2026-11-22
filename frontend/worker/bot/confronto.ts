// Confronto fra quello che calcola il bot di prova e quello che c'e' nel foglio dopo il calcolo di Render. Funzioni pure.
//
// Formati: il foglio e' letto con FORMATTED_VALUE (testo all'italiana, "12,5"), il calcolo produce numeri.
// Regola di uguaglianza di una cella (`celleUguali`):
//  - vuota (assente, null, "" o solo spazi) = vuota; vuota contro piena e' una differenza;
//  - calcolato numerico: il foglio deve contenere una cifra e `estraiNumero(foglio)` deve distare meno di TOLLERANZA
//    (il foglio mostra valori arrotondati; i punti sono multipli di 0,5, quindi 0,005 non maschera nessun errore vero);
//  - altrimenti testo contro testo, senza spazi ai bordi (e' quello che Render scrive).
// Solo la forma dei numeri e' normalizzata: "12" e "12,0" sono lo stesso valore, "Giornata 3" e "giornata 3" no.
import { escapeMarkdown, estraiNumero, pyStr, strip, type Cella, type EsitoCalcolo } from "../calcolo";

const TOLLERANZA = 0.005;
export const MAX_DIFFERENZE_MOSTRATE = 10;

export interface Differenza {
  cella: string;
  foglio: string;
  calcolato: string;
}

const vuota = (x: Cella) => x === undefined || x === null || strip(pyStr(x)) === "";

export function celleUguali(foglio: Cella, calcolato: Cella): boolean {
  if (vuota(foglio) || vuota(calcolato)) return vuota(foglio) && vuota(calcolato);
  if (typeof calcolato === "number") return /\d/.test(pyStr(foglio)) && Math.abs(estraiNumero(foglio) - calcolato) < TOLLERANZA;
  return strip(pyStr(foglio)) === strip(pyStr(calcolato));
}

/** 0 -> A, 25 -> Z, 26 -> AA. */
function colonna(i: number): string {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

const mostra = (x: Cella) => (vuota(x) ? "(vuota)" : strip(pyStr(x)));
const COLONNE_GIOCATE: Record<string, number> = { G: 6, I: 8 };

/**
 * Le differenze fra l'esito e il foglio letto: celle G e I di Giocate (da `giocate`, coppie [indice originale, riga]),
 * Classifica per intero, e Cassa (il calcolo non deve avere niente da aggiungere: Render l'ha gia' scritta).
 */
export function confrontaConFoglio(
  esito: Pick<EsitoCalcolo, "celle" | "classifica" | "cassaNuove">,
  giocate: readonly (readonly [number, readonly Cella[]])[],
  classificaFoglio: readonly (readonly Cella[])[] | null,
): Differenza[] {
  const diff: Differenza[] = [];
  const righe = new Map(giocate);
  for (const { range, values } of esito.celle) {
    const m = /^Giocate!([GI])(\d+)$/.exec(range);
    if (!m) continue;
    const calcolato = values[0]?.[0];
    const foglio = righe.get(Number(m[2]) - 1)?.[COLONNE_GIOCATE[m[1]!]!];
    if (!celleUguali(foglio, calcolato)) diff.push({ cella: range, foglio: mostra(foglio), calcolato: mostra(calcolato) });
  }
  const calcolata = esito.classifica ?? [];
  const nRighe = Math.max(calcolata.length, classificaFoglio?.length ?? 0);
  for (let r = 0; r < nRighe; r++) {
    const nCol = Math.max(calcolata[r]?.length ?? 0, classificaFoglio?.[r]?.length ?? 0);
    for (let c = 0; c < nCol; c++) {
      const foglio = classificaFoglio?.[r]?.[c];
      const calcolato = calcolata[r]?.[c];
      if (!celleUguali(foglio, calcolato)) diff.push({ cella: `Classifica!${colonna(c)}${r + 1}`, foglio: mostra(foglio), calcolato: mostra(calcolato) });
    }
  }
  for (const riga of esito.cassaNuove) {
    diff.push({ cella: "Cassa (riga da aggiungere)", foglio: "(assente)", calcolato: riga.join(" | ") });
  }
  return diff;
}

/** Riassunto per Telegram. Il testo del foglio non e' nostro: passa da escapeMarkdown (R14). */
export function testoConfronto(giornata: number, diff: readonly Differenza[]): string {
  const titolo = `🔍 *Confronto Giornata ${giornata} con il foglio*\n`;
  if (!diff.length) return `${titolo}✅ 0 differenze: il foglio e' uguale al ricalcolo.`;
  const righe = diff.slice(0, MAX_DIFFERENZE_MOSTRATE).map((d) =>
    `- ${escapeMarkdown(d.cella)}: foglio ${escapeMarkdown(d.foglio)} · calcolato ${escapeMarkdown(d.calcolato)}`);
  const altre = diff.length > righe.length ? `\n... e altre ${diff.length - righe.length}.` : "";
  return `${titolo}⚠️ ${diff.length} ${diff.length === 1 ? "differenza" : "differenze"} (prime ${righe.length}):\n${righe.join("\n")}${altre}`;
}
