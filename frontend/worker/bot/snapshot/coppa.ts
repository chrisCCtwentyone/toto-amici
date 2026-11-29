// Sezione `coppa` dello snapshot (porting di statistiche.py: coppa_snapshot e le funzioni della Coppa).
// I nomi si confrontano in maiuscolo e a parita' resta l'ordine alfabetico: il tabellone e' deterministico.
import { pyStr } from "../../calcolo";
import { eRitirato, numeroGiornata, type RigaPulita } from "./base";
import { leggi } from "./classifica";
import { cmpNum, cmpStr, strip, type RigaDict } from "./util";

const ORDINE_TABELLONE_16 = [1, 16, 8, 9, 5, 12, 4, 13, 6, 11, 3, 14, 7, 10, 2, 15] as const;
const GIORNATE_CAMPIONATO = 38;
const TURNI_COPPA = ["Ottavi", "Quarti", "Semifinali", "Finale"] as const;
const PRIMA_GIORNATA_COPPA = GIORNATE_CAMPIONATO - TURNI_COPPA.length + 1;
const ULTIMA_GIORNATA_TABELLONE = PRIMA_GIORNATA_COPPA - 1;

type Voce = [number, string]; // [posizione, nome]
type Sfida = { giornata: number; giocatori: [Voce | null, Voce | null]; punti: [number | null, number | null]; vincente: 0 | 1 | null };
type RigaCoppa = Pick<RigaPulita, "giornata" | "giocatore" | "esito">;

/** Come il bot quando somma la Classifica: contano solo le celle numeriche. */
// ponytail: isdigit di Python accetta anche altre cifre Unicode; qui solo 0-9.
const puntiCella = (valore: unknown): number => {
  const t = strip(pyStr(valore));
  return /^[0-9]+$/.test(t) ? Number(t) : 0;
};

const nomeCoppa = (r: RigaDict): string => strip(pyStr(leggi(r, "Giocatore")));

/** Nomi in ordine di classifica per il tabellone: punti fino alla giornata 34, poi pronostici vinti, poi l'ordine del foglio. Ritirati esclusi. */
function classificaPerCoppa(classifica: readonly RigaDict[], righe: readonly RigaCoppa[]): string[] {
  const vittorie = new Map<string, number>();
  for (const r of righe) {
    if (r.esito === "vinta" && r.giornata <= ULTIMA_GIORNATA_TABELLONE) vittorie.set(r.giocatore, (vittorie.get(r.giocatore) ?? 0) + 1);
  }
  const voci: [string, number, number][] = [];
  for (const r of classifica) {
    const nome = nomeCoppa(r);
    if (!nome || eRitirato(nome)) continue;
    let punti = 0;
    for (const [colonna, valore] of r) {
      const n = numeroGiornata(colonna);
      if (n !== null && n <= ULTIMA_GIORNATA_TABELLONE) punti += puntiCella(valore);
    }
    voci.push([nome, punti, vittorie.get(pyStr(leggi(r, "Giocatore"))) ?? 0]);
  }
  return voci.sort((a, b) => cmpNum(b[1], a[1]) || cmpNum(b[2], a[2])).map((v) => v[0]);
}

/** Ottavi dalla classifica attuale (1 contro 16...); null se i partecipanti non sono esattamente 16. */
function tabelloneOttavi(nomi: readonly string[]): [Voce, Voce][] | null {
  const puliti = nomi.map(strip).filter((n) => n !== "");
  if (puliti.length !== 16) return null;
  const posti: Voce[] = ORDINE_TABELLONE_16.map((pos) => [pos, puliti[pos - 1]!]);
  const sfide: [Voce, Voce][] = [];
  for (let i = 0; i < 16; i += 2) sfide.push([posti[i]!, posti[i + 1]!]);
  return sfide;
}

/** {numero giornata: {nome: punti}}: una cella vuota non compare (nessun punto ancora, diverso da 0 punti). */
function puntiPerGiornata(classifica: readonly RigaDict[]): Map<number, Map<string, number>> {
  const risultato = new Map<number, Map<string, number>>();
  for (const r of classifica) {
    const nome = nomeCoppa(r);
    if (!nome) continue;
    for (const [colonna, valore] of r) {
      const n = numeroGiornata(colonna);
      if (n === null || strip(pyStr(valore)) === "") continue;
      let m = risultato.get(n);
      if (!m) risultato.set(n, (m = new Map()));
      m.set(nome, puntiCella(valore));
    }
  }
  return risultato;
}

/** Giornate con tutte le righe gia' decise (vinta, persa o annullata). */
function giornateConcluse(righe: readonly RigaCoppa[]): Set<number> {
  const stato = new Map<number, boolean>();
  for (const r of righe) {
    const decisa = r.esito === "vinta" || r.esito === "persa" || r.esito === "annullata";
    stato.set(r.giornata, (stato.get(r.giornata) ?? true) && decisa);
  }
  return new Set([...stato].filter(([, tutte]) => tutte).map(([n]) => n));
}

/** Il tabellone completo turno per turno. Passa chi fa piu' punti; a parita' chi era piu' in alto. Il vincente solo a giornata conclusa. */
function turniCoppa(ottavi: readonly (readonly [Voce, Voce])[], punti: ReadonlyMap<number, ReadonlyMap<string, number>>, concluse: ReadonlySet<number>): Sfida[][] {
  let partecipanti: (Voce | null)[] = ottavi.flat();
  const turni: Sfida[][] = [];
  for (let i = 0; i < TURNI_COPPA.length; i++) {
    const giornata = PRIMA_GIORNATA_COPPA + i;
    const puntiG = punti.get(giornata);
    const sfide: Sfida[] = [];
    const prossimi: (Voce | null)[] = [];
    for (let k = 0; k < partecipanti.length; k += 2) {
      const coppia: [Voce | null, Voce | null] = [partecipanti[k]!, partecipanti[k + 1]!];
      const p: [number | null, number | null] = [
        coppia[0] ? puntiG?.get(coppia[0][1]) ?? null : null,
        coppia[1] ? puntiG?.get(coppia[1][1]) ?? null : null,
      ];
      let vincente: 0 | 1 | null = null;
      if (coppia[0] && coppia[1] && concluse.has(giornata)) {
        const pa = p[0] || 0;
        const pb = p[1] || 0;
        vincente = pa > pb || (pa === pb && coppia[0][0] < coppia[1][0]) ? 0 : 1;
      }
      sfide.push({ giornata, giocatori: coppia, punti: p, vincente });
      prossimi.push(vincente === null ? null : coppia[vincente]);
    }
    turni.push(sfide);
    partecipanti = prossimi;
  }
  return turni;
}

const voce = (v: Voce | null) => (v === null ? null : { posizione: v[0], nome: v[1] });

/** N19 - sezione `coppa`. `definitiva` scatta quando la giornata 34 e' conclusa. */
export function coppaSnapshot(righeClassifica: readonly RigaDict[], righe: readonly RigaCoppa[]) {
  const classifica = righeClassifica
    .filter((r) => nomeCoppa(r) !== "")
    .map((r): RigaDict => new Map(r).set("Giocatore", nomeCoppa(r).toUpperCase()))
    .sort((a, b) => cmpStr(a.get("Giocatore") as string, b.get("Giocatore") as string));
  const partecipanti = classificaPerCoppa(classifica, righe);
  const ottavi = tabelloneOttavi(partecipanti);
  const concluse = giornateConcluse(righe);
  const turni: Sfida[][] = ottavi
    ? turniCoppa(ottavi, puntiPerGiornata(classifica), concluse)
    : TURNI_COPPA.map((_, i) => Array.from({ length: 8 >> i }, (): Sfida => ({ giornata: PRIMA_GIORNATA_COPPA + i, giocatori: [null, null], punti: [null, null], vincente: null })));
  const finale = turni[turni.length - 1]![0]!;
  return {
    definitiva: concluse.has(ULTIMA_GIORNATA_TABELLONE),
    partecipanti: partecipanti.length,
    tabellone_disponibile: ottavi !== null,
    prima_giornata: PRIMA_GIORNATA_COPPA,
    ultima_giornata_tabellone: ULTIMA_GIORNATA_TABELLONE,
    turni: TURNI_COPPA.map((nome, i) => ({
      turno: nome.toLowerCase(),
      giornata: turni[i]![0]!.giornata,
      sfide: turni[i]!.map((s) => ({ giocatori: s.giocatori.map(voce), punti: [...s.punti], vincente: s.vincente })),
    })),
    campione: finale.vincente === null ? null : voce(finale.giocatori[finale.vincente]),
  };
}
