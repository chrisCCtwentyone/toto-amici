// Sezione `profili` dello snapshot (porting di statistiche.py: profili_giocatori, gruppo_pronostico, _squadre_profilo).
// Numeri aggregati per giocatore attivo, riusando le stesse funzioni di Classifica e Statistiche: niente conti paralleli.
import { MARCATORE_SCHEDINA_CHIUSA, type MovimentoCassa, type RigaAbbinata } from "./base";
import { rankingSportivo, type GiocatoreClassifica } from "./classifica";
import type { InfoPartita, Schedina } from "./partite";
import { squadraScelta, type StatGiocatore } from "./statistiche";
import { cmpNum, cmpStr, fsum, pyRound, strip } from "./util";

const MIN_PRONOSTICI_SQUADRA = 3; // sotto questa soglia una squadra non e' un dato solido
const MAX_SQUADRE_PROFILO = 3;
const GRUPPI_PRONOSTICO = ["1", "X", "2", "1X", "X2", "12", "over", "under", "goal", "nogoal", "pari_dispari", "combinato", "altro"] as const;
const TIPOLOGIE_ORDINE = ["combo", "fisse", "doppie_chance", "variabili"] as const;
const SEGNI = new Set(["1", "X", "2", "1X", "X2", "12"]);

type Conteggio = [number, number]; // [vinte, totali]

/** Famiglia di un pronostico normalizzato; null per gli annullati. */
export function gruppoPronostico(pronostico: string): string | null {
  const p = strip(pronostico).toUpperCase();
  if (p.includes("ANNULLATA")) return null;
  if (p.includes("+")) return "combinato";
  if (SEGNI.has(p)) return p;
  if (p.startsWith("OVER")) return "over";
  if (p.startsWith("UNDER")) return "under";
  if (p === "GOAL" || p === "NOGOAL") return p.toLowerCase();
  if (p === "PARI" || p === "DISPARI") return "pari_dispari";
  return "altro";
}

/** Percentuale a 1 decimale, uguale a quella di statistichePerGiocatore; null se non c'e' niente. */
const tasso = (vinte: number, totali: number): number | null => (totali ? pyRound((vinte / totali) * 100, 1) : null);

type VoceSquadra = { squadra: string; vinte: number; totali: number; win_rate: number | null };

/** (migliori, peggiori): al massimo 3 squadre con almeno 3 pronostici giocati; le peggiori non ripetono le migliori. */
function squadreProfilo(conteggi: ReadonlyMap<string, Conteggio> | undefined): [VoceSquadra[], VoceSquadra[]] {
  const voci: VoceSquadra[] = [...(conteggi ?? [])]
    .sort(([a], [b]) => cmpStr(a, b))
    .filter(([, [, t]]) => t >= MIN_PRONOSTICI_SQUADRA)
    .map(([squadra, [vinte, totali]]) => ({ squadra, vinte, totali, win_rate: tasso(vinte, totali) }));
  const migliori = voci
    .filter((x) => x.vinte > 0)
    .sort((a, b) => cmpNum(-a.vinte / a.totali, -b.vinte / b.totali) || cmpNum(-a.totali, -b.totali) || cmpStr(a.squadra, b.squadra))
    .slice(0, MAX_SQUADRE_PROFILO);
  const scelte = new Set(migliori.map((x) => x.squadra));
  const peggiori = voci
    .filter((x) => x.vinte < x.totali && !scelte.has(x.squadra))
    .sort((a, b) => cmpNum(a.vinte / a.totali, b.vinte / b.totali) || cmpNum(-a.totali, -b.totali) || cmpStr(a.squadra, b.squadra))
    .slice(0, MAX_SQUADRE_PROFILO);
  return [migliori, peggiori];
}

function aggiungi(tabella: Map<string, Map<string, Conteggio>>, nome: string, chiave: string, vinta: boolean): void {
  let t = tabella.get(nome);
  if (!t) tabella.set(nome, (t = new Map()));
  const c = t.get(chiave);
  if (c) { c[0] += vinta ? 1 : 0; c[1]++; } else t.set(chiave, [vinta ? 1 : 0, 1]);
}

/** Posizione dopo ogni giornata: stesso ranking sportivo della classifica, coi pronostici vinti fino a quella giornata inclusa. */
function posizioniPerGiornata(giocatori: readonly GiocatoreClassifica[], righe: readonly RigaAbbinata[]): Map<string, number[]> {
  const lunghezza = giocatori.reduce((m, g) => Math.max(m, g.punti_per_giornata.length), 0);
  const vintePerGiornata = new Map<string, Map<number, number>>();
  for (const r of righe) {
    if (r.esito !== "vinta") continue;
    let m = vintePerGiornata.get(r.giocatore);
    if (!m) vintePerGiornata.set(r.giocatore, (m = new Map()));
    m.set(r.giornata, (m.get(r.giornata) ?? 0) + 1);
  }
  const cumulati = new Map(giocatori.map((g) => [g.nome, 0]));
  const vittorie = new Map(giocatori.map((g) => [g.nome, 0]));
  const posizioni = new Map<string, number[]>(giocatori.map((g) => [g.nome, []]));
  for (let n = 1; n <= lunghezza; n++) {
    for (const g of giocatori) {
      cumulati.set(g.nome, cumulati.get(g.nome)! + (g.punti_per_giornata[n - 1] || 0));
      vittorie.set(g.nome, vittorie.get(g.nome)! + (vintePerGiornata.get(g.nome)?.get(n) ?? 0));
    }
    const { posizione } = rankingSportivo(cumulati, vittorie);
    for (const g of giocatori) posizioni.get(g.nome)!.push(posizione.get(g.nome)!);
  }
  return posizioni;
}

/** Sezione `profili`: un elemento per giocatore attivo, nello stesso ordine di classifica.giocatori. Conta solo vinta/persa. */
export function profiliGiocatori(
  giocatori: readonly GiocatoreClassifica[], righe: readonly RigaAbbinata[], info: ReadonlyMap<number, InfoPartita>,
  movimenti: readonly MovimentoCassa[], schedine: readonly Schedina[], stats: readonly StatGiocatore[],
) {
  const posizioni = posizioniPerGiornata(giocatori, righe);

  const perTipologia = new Map<string, Map<string, Conteggio>>();
  const perGruppo = new Map<string, Map<string, Conteggio>>();
  const perSquadra = new Map<string, Map<string, Conteggio>>();
  for (const r of righe) {
    if (r.esito !== "vinta" && r.esito !== "persa") continue;
    const vinta = r.esito === "vinta";
    if (r.tipologia !== null) aggiungi(perTipologia, r.giocatore, r.tipologia, vinta);
    const gruppo = gruppoPronostico(r.pronostico);
    if (gruppo !== null) aggiungi(perGruppo, r.giocatore, gruppo, vinta);
    const partita = info.get(r.partita_id);
    const squadra = partita && partita.ufficiale ? squadraScelta(r.pronostico, partita) : null;
    if (squadra) aggiungi(perSquadra, r.giocatore, squadra, vinta);
  }

  // (giocatore, giornata) -> entrata in Cassa, dal verdetto di Cassa; l'ultimo movimento vince.
  const chiuse = new Map<string, Map<number, number>>();
  for (const m of movimenti) {
    // ponytail: gli indici di lower() valgono per le stringhe senza lettere che cambiano lunghezza (come nei fogli).
    const pos = m.descrizione.toLowerCase().indexOf(MARCATORE_SCHEDINA_CHIUSA);
    if (pos <= 0 || m.giornata === null) continue;
    const nome = strip(m.descrizione.slice(0, pos)).toUpperCase();
    let g = chiuse.get(nome);
    if (!g) chiuse.set(nome, (g = new Map()));
    g.set(m.giornata, m.entrata || 0);
  }
  const vincitaDi = new Map(schedine.map((s) => [`${s.giocatore}\x00${s.giornata}`, s.vincita_potenziale]));
  const giocate = new Map<string, number>();
  for (const s of schedine) giocate.set(s.giocatore, (giocate.get(s.giocatore) ?? 0) + 1);
  const stat = new Map(stats.map((s) => [s.nome, s]));

  return giocatori.map((g) => {
    const nome = g.nome;
    const punti: [number, number][] = [];
    g.punti_per_giornata.forEach((p, i) => { if (p !== null) punti.push([p, i + 1]); });
    // min(punti, key=(-p, n)) e min(punti, key=(p, n)): le giornate sono tutte diverse, quindi nessun pareggio.
    const migliore = punti.length ? [...punti].sort((a, b) => cmpNum(b[0], a[0]) || cmpNum(a[1], b[1]))[0]! : null;
    let peggiore = punti.length ? [...punti].sort((a, b) => cmpNum(a[0], b[0]) || cmpNum(a[1], b[1]))[0]! : null;
    if (migliore && peggiore && peggiore[0] === migliore[0]) peggiore = null;
    const s = stat.get(nome);
    const mie = [...(chiuse.get(nome) ?? [])];
    const [migliori, peggiori] = squadreProfilo(perSquadra.get(nome));
    const tip = perTipologia.get(nome);
    const gru = perGruppo.get(nome);
    return {
      nome,
      posizioni: posizioni.get(nome)!,
      giornata_migliore: migliore ? { giornata: migliore[1], punti: migliore[0] } : null,
      giornata_peggiore: peggiore ? { giornata: peggiore[1], punti: peggiore[0] } : null,
      pronostici: { vinte: s ? s.vinte : 0, totali: s ? s.totali : 0, win_rate: s ? s.win_rate : null },
      per_tipologia: TIPOLOGIE_ORDINE.map((t) => {
        const [vinte, totali] = tip?.get(t) ?? [0, 0];
        return { tipologia: t, vinte, totali, win_rate: tasso(vinte, totali) };
      }),
      per_pronostico: GRUPPI_PRONOSTICO.filter((k) => gru?.has(k)).map((k) => {
        const [vinte, totali] = gru!.get(k)!;
        return { gruppo: k, vinte, totali, win_rate: tasso(vinte, totali) };
      }),
      schedine: {
        giocate: giocate.get(nome) ?? 0,
        vinte: mie.length,
        vincite: pyRound(fsum(mie.map(([gio]) => vincitaDi.get(`${nome}\x00${gio}`) ?? 0)), 2),
        versato_cassa: pyRound(fsum(mie.map(([, entrata]) => entrata)), 2),
      },
      squadre_migliori: migliori,
      squadre_peggiori: peggiori,
    };
  });
}
