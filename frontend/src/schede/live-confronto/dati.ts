/**
 * Solo presentazione per Schedine Live e Confronto Giocate: etichette, testi, stato del live.
 * Nessun calcolo di dominio (i totali, la scelta del gruppo e il riepilogo arrivano dallo snapshot).
 */
import type { Esito, PartitaLive, Regole, RigaClassifica, RigaSchedina, SceltaGruppo, Schedina, Tipologia } from "../../tipi/snapshot";
import { formattaOra, formattaGiornoEsteso } from "../../lib/format";

export const TIPOLOGIA: Record<Tipologia, string> = {
  combo: "Combo",
  fisse: "Fisse",
  doppie_chance: "Doppie Chance",
  variabili: "Variabili",
};

/** `soglia_quota_doppia` viene da regole (§10): non e' scritta nel React. */
export const haQuotaAlta = (quota: number | null, soglia: number): boolean => quota !== null && quota >= soglia;

/** Punti fatti finora da una schedina: somma dei «Punti Partita» scritti dal bot (§7, 0 finche' non e' vinta). */
export const puntiSchedina = (righe: RigaSchedina[]): number => righe.reduce((tot, r) => tot + r.punti, 0);

/** Tipologia come la ricava il bot dal pronostico (calcola_punteggio_partita), non dalla colonna del foglio. */
function tipologiaDaPronostico(p: string): Tipologia {
  if (p.includes("+")) return "combo";
  if (p === "1" || p === "X" || p === "2") return "fisse";
  if (p === "1X" || p === "X2" || p === "12") return "doppie_chance";
  return "variabili";
}

/** Punti di una riga se fosse vinta, con regole.punti e la soglia della quota doppia (come calcola_punteggio_partita). */
const FINALI: ReadonlySet<Esito> = new Set(["vinta", "persa", "annullata"]);

function puntiSeVinta(r: RigaSchedina, regole: Pick<Regole, "punti" | "soglia_quota_doppia">): number {
  if (r.esito === "vinta") return r.punti;
  const p = regole.punti[tipologiaDaPronostico(r.pronostico)];
  return haQuotaAlta(r.quota, regole.soglia_quota_doppia) ? p.quota_alta : p.base;
}

/**
 * Massimo della giornata: i punti che la schedina darebbe azzeccando tutto. Fisso per tutta la
 * giornata (le annullate non contano). Senza il bonus di chiusura (scelta dell'utente, 24/10/2026).
 */
export function puntiMassimiGiornata(righe: RigaSchedina[], regole: Pick<Regole, "punti" | "soglia_quota_doppia">): number {
  return righe.reduce((tot, r) => (r.esito === "annullata" ? tot : tot + puntiSeVinta(r, regole)), 0);
}

/**
 * "Rimanenti": i punti che si possono ancora fare con le partite non ancora decise (come se fossero
 * tutte vinte). Non contiene i punti gia' fatti: scende a ogni partita decisa, vinta o persa, e a
 * giornata finita vale 0. Fatti + rimanenti = il massimo a cui si puo' ancora arrivare.
 */
export function puntiRimanenti(righe: RigaSchedina[], regole: Pick<Regole, "punti" | "soglia_quota_doppia">): number {
  return righe.reduce((tot, r) => (FINALI.has(r.esito) ? tot : tot + puntiSeVinta(r, regole)), 0);
}

/** "1 / X · 3 su 7", "Tutti diversi", "—" (§7.1 scelta_gruppo). */
export function testoSceltaGruppo(s: SceltaGruppo): string {
  if (s.tipo === "nessuna") return "—";
  if (s.tipo === "tutti_diversi") return "Tutti diversi";
  return `${s.pronostici.join(" / ")} · ${s.voti} su ${s.su}`;
}

/** "sab 19 set · 18:45", oppure null se l'orario non e' noto. */
export function testoOrario(iso: string | null | undefined): string | null {
  if (!iso) return null;
  return `${formattaGiornoEsteso(iso)} · ${formattaOra(iso)}`;
}

export interface StatoVisto {
  /** nessuno = niente da mostrare (live assente o non significativo) */
  tipo: "nessuno" | "programmata" | "in_corso" | "finita" | "altro";
  /** didascalia sotto il punteggio: "Finale", "34'", "Intervallo", "Da giocare", "Rinviata"... */
  etichetta: string;
  /** [casa, ospite]; null se la partita non ha (ancora) un punteggio */
  punteggio: [number, number] | null;
}

const NESSUNO: StatoVisto = { tipo: "nessuno", etichetta: "", punteggio: null };

/**
 * Cosa mostrare del live per una riga. Regola gia' presente nel sito di oggi (app.py:742-751):
 * se l'esito scritto dal bot e' finale non si mostra "Da giocare" (il live puo' essere in ritardo:
 * meglio nulla di un'informazione che contraddice l'esito).
 */
export function descriviLive(live: PartitaLive | undefined, esitoSnapshot: Esito): StatoVisto {
  if (!live) return NESSUNO;
  const punteggio: [number, number] | null =
    live.gol_casa !== null && live.gol_ospite !== null ? [live.gol_casa, live.gol_ospite] : null;
  switch (live.stato) {
    case "IN_PLAY":
      return { tipo: "in_corso", etichetta: live.minuto !== undefined ? `${live.minuto}'` : "In corso", punteggio };
    case "PAUSED":
      return { tipo: "in_corso", etichetta: "Intervallo", punteggio };
    case "FINISHED":
    case "AWARDED":
      return { tipo: "finita", etichetta: "Finale", punteggio };
    case "SCHEDULED":
    case "TIMED":
      return FINALI.has(esitoSnapshot) ? NESSUNO : { tipo: "programmata", etichetta: "Da giocare", punteggio: null };
    case "POSTPONED":
      return { tipo: "altro", etichetta: "Rinviata", punteggio: null };
    case "SUSPENDED":
      return { tipo: "altro", etichetta: "Sospesa", punteggio };
    case "CANCELLED":
      return { tipo: "altro", etichetta: "Annullata", punteggio: null };
    default:
      return NESSUNO;
  }
}

/** Stati in cui la partita e' in svolgimento (per il bollino LIVE). */
export const staGiocando = (live: PartitaLive | undefined): boolean => live?.stato === "IN_PLAY" || live?.stato === "PAUSED";

export type OrdineGiocatori = "alfabetico" | "classifica";

/**
 * Le schedine nell'ordine scelto. "alfabetico" lascia l'ordine dello snapshot (§7: gia' alfabetico).
 * "classifica": dal primo in classifica in giu'; chi non e' in classifica (ritirato, nuovo) va in fondo, senza perdere l'ordine.
 */
export function ordinaSchedine(schedine: Schedina[], classifica: readonly Pick<RigaClassifica, "nome" | "posizione">[], ordine: OrdineGiocatori): Schedina[] {
  if (ordine === "alfabetico") return schedine;
  const posizione = new Map(classifica.map((r) => [r.nome, r.posizione]));
  const fondo = Number.MAX_SAFE_INTEGER;
  // sort e' stabile: a parita' di posizione (o fuori classifica) resta l'ordine alfabetico
  return [...schedine].sort((a, b) => (posizione.get(a.giocatore) ?? fondo) - (posizione.get(b.giocatore) ?? fondo));
}
