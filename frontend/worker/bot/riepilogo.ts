// Riepilogo di fine giornata (task_riepilogo_whatsapp + costruisci_riepilogo_whatsapp di bot_telegram.py), come funzione PURA sui dati letti.
// Il testo va mandato SENZA parse_mode (usa inviaMessaggioSenzaFormato): gli asterischi restano letterali, per incollarli su WhatsApp.
import { ESITO_RINVIATA, estraiNumero, pyStr, rigaEDellaGiornata, strip, type Cella } from "../calcolo";

const SUFFISSO_RITIRATO = "(RITIRATO)";
const MEDAGLIE = ["🥇", "🥈", "🥉"];

const eRitirato = (nome: string) => strip(nome).toUpperCase().endsWith(SUFFISSO_RITIRATO);
const nomeSenzaRitiro = (nome: string) => {
  const n = strip(nome);
  return eRitirato(n) ? strip(n.slice(0, n.length - SUFFISSO_RITIRATO.length)) : n;
};
/** str.capitalize() di Python: prima lettera maiuscola, il resto minuscolo. */
function capitalizza(s: string): string {
  if (!s) return s;
  const primo = String.fromCodePoint(s.codePointAt(0) as number);
  return primo.toUpperCase() + s.slice(primo.length).toLowerCase();
}
const cella = (riga: Cella[], i: number): Cella => (i < riga.length ? riga[i] : "");
const interoDa = (v: Cella) => Math.trunc(estraiNumero(v));

/** costruisci_riepilogo_whatsapp: null se Classifica non ha la colonna della giornata o nessun giocatore attivo. */
export function costruisciRiepilogo(
  giornata: number | string, righeClassifica: Cella[][] | null, righeCassa: Cella[][] | null, nRinviate = 0,
): string | null {
  if (!righeClassifica || righeClassifica.length < 2) return null;
  const colG = `Giornata ${giornata}`;
  const idxG = (righeClassifica[0] ?? []).findIndex((c) => c === colG);
  if (idxG < 0) return null;

  const giocatori: { nome: string; tot: number; pg: number }[] = [];
  const ritirati: { nome: string; tot: number }[] = [];
  for (const riga of righeClassifica.slice(1)) {
    if (!riga.length || !strip(pyStr(riga[0]))) continue;
    const nome = strip(pyStr(riga[0]));
    const tot = riga.length > 1 ? interoDa(riga[1]) : 0;
    if (eRitirato(nome)) { ritirati.push({ nome: nomeSenzaRitiro(nome), tot }); continue; }
    giocatori.push({ nome, tot, pg: riga.length > idxG ? interoDa(riga[idxG]) : 0 });
  }
  if (!giocatori.length) return null;

  giocatori.sort((a, b) => b.tot - a.tot); // stabile come sort() di Python: a pari punti resta l'ordine del foglio
  const righeTesto = giocatori.map((g, i) => `${i < MEDAGLIE.length ? MEDAGLIE[i] : `${i + 1}°`} ${capitalizza(g.nome)} - ${g.tot} pt${g.pg > 0 ? ` (+${g.pg})` : ""}`);
  if (ritirati.length) {
    righeTesto.push("———");
    for (const r of ritirati) righeTesto.push(`🚪 ${capitalizza(r.nome)} (ritirato) - ${r.tot} pt`);
  }

  let testo = `📊 *Giornata ${giornata} — Riepilogo finale*\n\n${righeTesto.join("\n")}`;
  if (nRinviate) testo += `\n\n⏸️ _${nRinviate} event${nRinviate === 1 ? "o" : "i"} in attesa di recupero: i punti verranno assegnati a partita giocata._`;

  const cassa = righeCassa ?? [];
  const vincitori = cassa.filter((r) => r.length > 1 && strip(pyStr(r[0])) === colG && pyStr(r[1]).includes("chiude la schedina")).map((r) => pyStr(r[1]));
  if (vincitori.length) testo += `\n\n🏆 *Schedina chiusa:* ${vincitori.map((v) => capitalizza(v.split(" chiude")[0] ?? "")).join(", ")} (+10 pt bonus)`;

  const ultima = cassa.length ? cassa[cassa.length - 1] : null;
  if (ultima && ultima.length > 3 && ultima[3] !== "Saldo Totale") testo += `\n💰 *Fondo Cassa:* ${pyStr(ultima[3])}`;

  return `${testo}\n\n⚽ Prossima giornata in arrivo!`;
}

export interface DatiRiepilogo {
  giornata: number | string;
  righeGiocate: Cella[][] | null;
  righeClassifica: Cella[][] | null;
  righeCassa: Cella[][] | null;
  /** Giornata dell'ultimo riepilogo gia' mandato (la tiene il DO), o null. */
  ultimoInviato: string | number | null;
  /** /riepilogo: salta la protezione dai doppioni. */
  forza?: boolean;
}

/** `messaggio` e' la spiegazione per chi ha chiesto /riepilogo (senza parse_mode); il job schedulato la ignora. null = il Python tace anche per /riepilogo. */
export type EsitoRiepilogo = { invia: true; testo: string } | { invia: false; motivo: "nessuna_schedina" | "in_corso" | "gia_mandato" | "senza_testo"; messaggio: string | null };

/** task_riepilogo_whatsapp, dalla giornata corrente in poi: stesso ordine di controlli del Python. */
export function decidiRiepilogo(d: DatiRiepilogo): EsitoRiepilogo {
  const g = d.giornata;
  const righeGiornata = (d.righeGiocate ?? []).filter((r) => rigaEDellaGiornata(cella(r, 0), g));
  if (!righeGiornata.length) return { invia: false, motivo: "nessuna_schedina", messaggio: `ℹ️ Nessuna schedina ancora caricata per la Giornata ${g}.` };

  const esito = (r: Cella[]) => pyStr(cella(r, 6));
  const nInCorso = righeGiornata.filter((r) => esito(r).includes("CORSO")).length;
  if (nInCorso) return { invia: false, motivo: "in_corso", messaggio: `⏳ Giornata ${g} non ancora conclusa: ${nInCorso} eventi ancora IN CORSO.` };

  if (!d.forza && d.ultimoInviato !== null && String(d.ultimoInviato) === String(g)) {
    return { invia: false, motivo: "gia_mandato", messaggio: `ℹ️ Il riepilogo della Giornata ${g} è già stato mandato.` };
  }

  const nRinviate = righeGiornata.filter((r) => esito(r).includes(ESITO_RINVIATA)).length;
  const testo = costruisciRiepilogo(g, d.righeClassifica, d.righeCassa, nRinviate);
  return testo ? { invia: true, testo } : { invia: false, motivo: "senza_testo", messaggio: null };
}
