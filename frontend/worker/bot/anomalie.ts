// Passo 9 del bot di prova: task_controlla_anomalie_partite come funzione pura.
import { abbinaPartitaConOrdine, escapeMarkdown, rigaEDellaGiornata, type Cella, type Partita } from "../calcolo";

/** Ore dall'inizio oltre le quali una partita non FINISHED e' sospetta. */
export const ORE_PARTITA_BLOCCATA = 3;

export interface PartitaAnomalie extends Partita { utcDate?: unknown }

export interface EsitoAnomalie {
  /** Chiavi presenti ora e non nell'ultimo insieme salvato. */
  nuove: string[];
  /** Messaggio da mandare (Markdown legacy) o null se non c'e' niente da dire. */
  messaggio: string | null;
  /** L'insieme da salvare (ordinato). Uguale a `segnalate` se non si e' mandato niente. */
  insieme: string[];
}

// Python: f"{x:.0f}" arrotonda al pari ("2.5" -> "2"), Math.round al piu' vicino verso l'alto.
function arrotondaPari(x: number): number {
  const f = Math.floor(x), d = x - f;
  return d > 0.5 || (d === 0.5 && f % 2 === 1) ? f + 1 : f;
}

const nome = (s: unknown) => String((s as { name?: unknown } | undefined)?.name ?? "");

/**
 * Le due anomalie: partite iniziate da oltre 3 ore e non FINISHED; righe Giocate IN CORSO la cui partita non si abbina.
 * `righeGiocate` = Giocate!A:G (le righe si completano a 7 celle: R10); `segnalate` = ultime_anomalie_segnalate.
 */
export function rilevaAnomalie(
  giornata: number, partite: readonly PartitaAnomalie[], righeGiocate: readonly (readonly Cella[])[],
  adessoMs: number, segnalate: readonly string[],
): EsitoAnomalie {
  const bloccate: string[] = [];
  const chiavi = new Set<string>();
  for (const m of partite) {
    if (typeof m.utcDate !== "string" || !m.utcDate) continue;
    const inizio = Date.parse(m.utcDate);
    if (Number.isNaN(inizio)) continue;
    const orePassate = (adessoMs - inizio) / 3_600_000;
    if (orePassate > ORE_PARTITA_BLOCCATA && m.status !== "FINISHED") {
      const nomeMatch = `${nome(m.homeTeam)} - ${nome(m.awayTeam)}`;
      bloccate.push(`${escapeMarkdown(nomeMatch)} (iniziata ${arrotondaPari(orePassate)}h fa, stato: ${String(m.status)})`);
      chiavi.add(`bloccata:${nomeMatch}`);
    }
  }

  const nonRiconosciute = new Set<string>();
  for (const r of righeGiocate) {
    const riga = [...r, ...Array<Cella>(Math.max(0, 7 - r.length)).fill("")];
    if (!rigaEDellaGiornata(riga[0], giornata)) continue;
    const partita = String(riga[2] ?? "").trim();
    if (!partita || !String(riga[6] ?? "").trim().includes("CORSO")) continue;
    if (abbinaPartitaConOrdine(partita, partite as Partita[])[0] === null) nonRiconosciute.add(partita);
  }
  for (const p of nonRiconosciute) chiavi.add(`non_riconosciuta:${p}`);

  const prima = new Set(segnalate);
  const nuove = [...chiavi].filter((k) => !prima.has(k));
  const insieme = [...chiavi].sort();
  const uguale = chiavi.size === prima.size && nuove.length === 0;
  if (uguale) return { nuove, messaggio: null, insieme: [...segnalate] };
  if (!chiavi.size) {
    return { nuove, messaggio: `✅ Giornata ${giornata}: le anomalie segnalate in precedenza risultano risolte.`, insieme: [] };
  }

  let msg = `🔍 *Controllo automatico Giornata ${giornata}*\n\n`;
  if (bloccate.length) {
    msg += "⚠️ *Partite iniziate da tempo ma non ancora concluse secondo l'API:*\n";
    msg += bloccate.map((b) => `- ${b}`).join("\n");
    msg += "\n\nPotrebbe essere lo stesso problema del 30/08 — controlla prima di lanciare Aggiorna Risultati.\n\n";
  }
  if (nonRiconosciute.size) {
    msg += "⚠️ *Partite in bolletta non riconosciute tra quelle ufficiali della giornata:*\n";
    msg += [...nonRiconosciute].map((p) => `- ${escapeMarkdown(p)}`).join("\n");
    msg += "\n\nProbabile nome squadra insolito o scritto male — non verranno segnate automaticamente finché non le correggi a mano.";
  }
  msg += "\n\n_(Non ripeterò questo stesso avviso finché la situazione non cambia.)_";
  return { nuove, messaggio: msg, insieme };
}
