// Testo di /status, identico a status_command di bot_telegram.py (giornata corrente + chi non ha caricato la schedina).
import { rigaEDellaGiornata, type Cella } from "../calcolo";

/** Stessa lista di GIOCATORI in bot_telegram.py (una prova la confronta col file Python). */
export const GIOCATORI = [
  "cecilia", "dario", "davide", "fazio", "gaetano", "giacomo", "giovanni", "mario",
  "michele", "mirko", "nico", "paolo", "silvio", "siracusa", "villari", "vincenzo",
];

export const TESTO_FOOTBALL_NON_RAGGIUNGIBILE =
  "⚠️ Non riesco a contattare Football-Data per sapere la giornata corrente. Riprova fra poco.";

const capitalizza = (g: string) => g.charAt(0).toUpperCase() + g.slice(1).toLowerCase(); // str.capitalize di Python

/** Nomi (minuscoli) di chi ha almeno una riga nella giornata. Decide sul contenuto, mai su len(riga) (R10). */
export function giocatoriPresenti(righe: readonly (readonly Cella[])[], giornata: number): string[] {
  const presenti = new Set<string>();
  for (const riga of righe) {
    if (riga.length >= 2 && rigaEDellaGiornata(riga[0], giornata)) presenti.add(String(riga[1]).trim().toLowerCase());
  }
  return [...presenti];
}

export function testoStatus(giornata: number, presenti: readonly string[]): string {
  const mancanti = GIOCATORI.filter((g) => !presenti.includes(g)).map(capitalizza);
  let msg = `📊 *Status Toto-Amici*\n\n📅 Giornata corrente: *${giornata}*\n`;
  msg += mancanti.length
    ? `⚠️ Schedine mancanti (${mancanti.length}):\n` + mancanti.map((n) => `- ${n}`).join("\n")
    : "✅ Tutte le schedine caricate per questa giornata.";
  return msg;
}
