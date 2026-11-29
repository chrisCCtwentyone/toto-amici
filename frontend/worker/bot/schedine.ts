// /schedine del bot di prova: solo nomi e orari di consegna, letti da /api/consegne tramite il service binding (R38).
// Le schedine vere (pronostici) non passano di qui: il bot di prova non le mostra mai, nemmeno all'owner.
import type { Consegna } from "../schedina";
import { GIOCATORI } from "./status";

export interface ConsegnaSito { giocatore: string; consegnata_il: string }
export interface EsitoConsegne { chiusa: boolean; consegne: ConsegnaSito[] }

/** Nomi e orari delle consegne; null se il sito non risponde o la forma e' inattesa. Si leggono SOLO `giocatore` e `consegnata_il`. */
export async function leggiConsegneConOrari(fetcher: { fetch(input: string): Promise<Response> }, giornata: number): Promise<EsitoConsegne | null> {
  try {
    const r = await fetcher.fetch(`https://sito/api/consegne?giornata=${giornata}`);
    if (!r.ok) return null;
    const j = (await r.json()) as { chiusa?: unknown; consegnate?: unknown; schedine?: unknown };
    const elenco = Array.isArray(j.consegnate) ? j.consegnate : Array.isArray(j.schedine) ? j.schedine : null;
    if (!elenco || typeof j.chiusa !== "boolean") return null;
    const consegne: ConsegnaSito[] = [];
    for (const e of elenco) {
      const o = e && typeof e === "object" ? (e as { giocatore?: unknown; consegnata_il?: unknown }) : {};
      if (typeof o.giocatore !== "string") return null;
      consegne.push({ giocatore: o.giocatore.trim().toLowerCase(), consegnata_il: typeof o.consegnata_il === "string" ? o.consegnata_il : "?" });
    }
    return { chiusa: j.chiusa, consegne };
  } catch {
    return null;
  }
}

/** Le schedine vere di una giornata CHIUSA (pronostici compresi), per l'importazione. null se il sito non risponde, la forma e' inattesa o la giornata e' ancora aperta. */
export async function leggiConsegneComplete(fetcher: { fetch(input: string): Promise<Response> }, giornata: number): Promise<Consegna[] | null> {
  try {
    const r = await fetcher.fetch(`https://sito/api/consegne?giornata=${giornata}`);
    if (!r.ok) return null;
    const j = (await r.json()) as { chiusa?: unknown; schedine?: unknown };
    if (j.chiusa !== true || !Array.isArray(j.schedine)) return null;
    const ok = j.schedine.every((s) => s && typeof s === "object" && typeof (s as Consegna).giocatore === "string" && Array.isArray((s as Consegna).righe));
    return ok ? (j.schedine as Consegna[]) : null;
  } catch {
    return null;
  }
}

/** Testo senza parse_mode, come schedine_command (senza il confronto col foglio Google e senza i pronostici). */
export function testoSchedine(giornata: number, esito: EsitoConsegne | null): string {
  if (!esito) return "❌ Non riesco a leggere le schedine dal sito.";
  const consegnati = new Set(esito.consegne.map((c) => c.giocatore));
  const mancano = GIOCATORI.filter((g) => !consegnati.has(g)).map((g) => g.toUpperCase());
  const stato = esito.chiusa ? "chiusa" : "APERTA: i giocatori possono ancora correggerle";
  let testo = `📋 Schedine dal sito - Giornata ${giornata} (${stato})\nConsegnate: ${esito.consegne.length} su ${GIOCATORI.length}`;
  if (mancano.length) testo += `\nMancano sul sito: ${mancano.join(", ")}`;
  const righe = [...esito.consegne].sort((a, b) => a.giocatore.localeCompare(b.giocatore))
    .map((c) => `${c.giocatore.toUpperCase()}: consegnata il ${c.consegnata_il} (UTC)`);
  return righe.length ? `${testo}\n\n${righe.join("\n")}` : testo;
}
