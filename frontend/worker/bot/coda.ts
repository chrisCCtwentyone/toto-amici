// Coda dei passi del bot (docs/BOT-CLOUDFLARE-TAPPA3.md, sezione 1). Funzioni pure: il DO le salva in storage.
// Una voce e' {quando, passo, argomenti}; l'alarm del DO punta sempre alla voce piu' vicina, un passo per alarm.

export type NomePasso = "token" | "leggi-piccola" | "rispondi";

export interface Voce {
  /** Millisecondi Unix: da quel momento la voce e' pronta. */
  quando: number;
  passo: NomePasso;
  argomenti: Record<string, unknown>;
}

/** Nuova coda con la voce aggiunta, ordinata per `quando` (a parita' resta prima la piu' vecchia). */
export function accoda(coda: readonly Voce[], voce: Voce): Voce[] {
  const dopo = coda.findIndex((v) => v.quando > voce.quando);
  return dopo === -1 ? [...coda, voce] : [...coda.slice(0, dopo), voce, ...coda.slice(dopo)];
}

/** Istante a cui deve scattare l'alarm: la voce piu' vicina, o null se la coda e' vuota. */
export function prossimoAlarm(coda: readonly Voce[]): number | null {
  return coda.length ? Math.min(...coda.map((v) => v.quando)) : null;
}

/** La prima voce gia' scaduta e la coda senza di lei; null se nessuna e' pronta. */
export function estraiScaduta(coda: readonly Voce[], adesso: number): { voce: Voce; resto: Voce[] } | null {
  const i = coda.findIndex((v) => v.quando <= adesso);
  return i === -1 ? null : { voce: coda[i]!, resto: [...coda.slice(0, i), ...coda.slice(i + 1)] };
}
