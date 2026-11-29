// Statistiche, premi e schedine speciali dello snapshot (porting di statistiche.py: N13-N18, N23, per_un_soffio).
// Solo vinta/persa contano come "giocate"; da_verificare, in_corso, annullata ecc. no (R6).
import { pyStr } from "../../calcolo";
import {
  DURATA_STIMATA_PARTITA, MARCATORE_SCHEDINA_CHIUSA, nomeSenzaRitiro, numeroGiornata, eRitirato,
  type MovimentoCassa, type RigaAbbinata,
} from "./base";
import { leggi, puntiClassifica, type GiocatoreClassifica } from "./classifica";
import type { InfoPartita } from "./partite";
import { cmpNum, cmpStr, fsum, isoUtc, pyRound, strip, vuota, type RigaDict } from "./util";

/** Chi ha preso il posto di un ritirato: le sue schedine in Giocate portano il nome del sostituto. */
const SOSTITUTI_DEI_RITIRATI: Readonly<Record<string, string>> = { PULIZZER: "SIRACUSA" };

export type StatGiocatore = {
  nome: string; win_rate: number; quota_media: number | null; vinte: number; totali: number;
  win_rate_esatto: number; quota_media_esatta: number | null;
};

type RigaValutabile = { giocatore: string; esito: string; quota: number | null };

/** N13 - tabella `giocatori` in un solo giro. Ordine: win rate esatto decrescente, poi partite valutate, poi nome. */
export function statistichePerGiocatore(righe: readonly RigaValutabile[]): StatGiocatore[] {
  const acc = new Map<string, { vinte: number; totali: number; quote: number[] }>();
  for (const r of righe) {
    if (r.esito !== "vinta" && r.esito !== "persa") continue;
    let a = acc.get(r.giocatore);
    if (!a) acc.set(r.giocatore, (a = { vinte: 0, totali: 0, quote: [] }));
    a.totali++;
    if (r.esito === "vinta") a.vinte++;
    if (r.quota !== null) a.quote.push(r.quota);
  }
  const risultato: StatGiocatore[] = [];
  for (const [nome, a] of acc) {
    const winRate = (a.vinte / a.totali) * 100;
    const quotaMedia = a.quote.length ? fsum(a.quote) / a.quote.length : null;
    risultato.push({
      nome, win_rate: pyRound(winRate, 1), quota_media: quotaMedia === null ? null : pyRound(quotaMedia, 2),
      vinte: a.vinte, totali: a.totali, win_rate_esatto: winRate, quota_media_esatta: quotaMedia,
    });
  }
  return risultato.sort((a, b) => cmpNum(b.win_rate_esatto, a.win_rate_esatto) || cmpNum(b.totali, a.totali) || cmpStr(a.nome, b.nome));
}

/** Ultima colonna "Giornata N" non vuota di una riga di Classifica. */
function ultimaGiornataConPunti(riga: RigaDict): number | null {
  let massimo: number | null = null;
  for (const [col, valore] of riga) {
    const n = numeroGiornata(col);
    if (n !== null && strip(pyStr(valore)) !== "" && (massimo === null || n > massimo)) massimo = n;
  }
  return massimo;
}

/** Statistiche congelate dei ritirati: le righe valutate del sostituto fino all'ultima giornata con punti nella riga congelata. */
export function statisticheRitirati(righeClassifica: readonly RigaDict[], righe: readonly (RigaValutabile & { giornata: number })[]): StatGiocatore[] {
  const chiavi = (r: RigaDict): [number, string] => [
    -puntiClassifica(leggi(r, "Punti Totali"), [], "Punti Totali"),
    nomeSenzaRitiro(leggi(r, "Giocatore")).toUpperCase(),
  ];
  const ritirati = righeClassifica
    .filter((r) => strip(pyStr(leggi(r, "Giocatore"))) !== "" && eRitirato(leggi(r, "Giocatore")))
    .map((r) => ({ r, k: chiavi(r) }))
    .sort((a, b) => cmpNum(a.k[0], b.k[0]) || cmpStr(a.k[1], b.k[1]));
  const risultato: StatGiocatore[] = [];
  for (const { r, k } of ritirati) {
    const sostituto = SOSTITUTI_DEI_RITIRATI[k[1]];
    const ultima = ultimaGiornataConPunti(r);
    const mie = !sostituto || ultima === null ? [] : righe.filter((x) => x.giocatore === sostituto && x.giornata <= ultima);
    const stats = statistichePerGiocatore(mie);
    if (stats.length) risultato.push({ ...stats[0]!, nome: k[1] });
  }
  return risultato;
}

/** Toglie i valori esatti, che servono solo ai confronti dei premi e non vanno nello snapshot. */
export function pulisci(s: StatGiocatore): Omit<StatGiocatore, "win_rate_esatto" | "quota_media_esatta"> {
  const { win_rate_esatto: _a, quota_media_esatta: _b, ...resto } = s;
  return resto;
}

/** Le voci con il valore piu' alto (o piu' basso), tutte, a pari merito; confronto a 9 decimali (assorbe il rumore dei float). */
function aParitaMerito(voci: readonly StatGiocatore[], valore: (v: StatGiocatore) => number | null, massimo: boolean): StatGiocatore[] {
  const candidati = voci.filter((v) => valore(v) !== null);
  if (!candidati.length) return [];
  const arrotondati = candidati.map((v) => pyRound(valore(v)!, 9));
  const migliore = massimo ? Math.max(...arrotondati) : Math.min(...arrotondati);
  return candidati.filter((_, i) => arrotondati[i] === migliore);
}

function lista<K extends keyof StatGiocatore>(voci: StatGiocatore[], campi: readonly K[]) {
  const ordinate = [...voci].sort((a, b) => cmpStr(a.nome, b.nome));
  if (!ordinate.length) return null;
  return ordinate.map((v) => {
    const voce: Record<string, unknown> = { giocatore: v.nome };
    for (const c of campi) voce[c] = v[c];
    return voce;
  });
}

/** N14 - cecchino, benedizione, folle, conservatore: TUTTI i pari merito, in ordine alfabetico, senza minimo di pronostici (§17.14). */
export function premiGiocatori(stats: readonly StatGiocatore[]) {
  const esatto = (v: StatGiocatore): number | null => v.win_rate_esatto;
  const quota = (v: StatGiocatore): number | null => v.quota_media_esatta;
  const tre = ["win_rate", "vinte", "totali"] as const;
  return {
    cecchino: lista(aParitaMerito(stats, esatto, true), tre),
    benedizione: lista(aParitaMerito(stats, esatto, false), tre),
    folle: lista(aParitaMerito(stats, quota, true), ["quota_media"] as const),
    conservatore: lista(aParitaMerito(stats, quota, false), ["quota_media"] as const),
  };
}

/** N15 - il punteggio piu' alto in una singola giornata, tutti i pari merito. null se nessuno ha mai fatto piu' di 0. */
export function giornataDaIncorniciare(righeAttivi: readonly GiocatoreClassifica[]): { giocatore: string; giornata: number; punti: number }[] | null {
  const punteggi: [string, number, number][] = [];
  for (const r of righeAttivi) r.punti_per_giornata.forEach((p, i) => { if (p) punteggi.push([r.nome, i + 1, p]); });
  if (!punteggi.length) return null;
  const massimo = Math.max(...punteggi.map((x) => x[2]));
  if (massimo <= 0) return null;
  return punteggi
    .sort((a, b) => cmpStr(a[0], b[0]) || cmpNum(a[1], b[1]) || cmpNum(a[2], b[2]))
    .filter((x) => x[2] === massimo)
    .map(([giocatore, giornata, punti]) => ({ giocatore, giornata, punti }));
}

// --- squadre ---

/** N23 - la squadra ufficiale scelta da un pronostico: "1"/"1X" -> casa, "2"/"X2" -> ospite (primo segno prima del "+"). */
export function squadraScelta(pronostico: string, partita: { casa: string | null; ospite: string | null }): string | null {
  const p = strip(pronostico).toUpperCase();
  if (p.includes("ANNULLATA")) return null;
  const segno = strip(p.split("+")[0]!);
  if (segno === "1" || segno === "1X") return partita.casa;
  if (segno === "2" || segno === "X2") return partita.ospite;
  return null;
}

const partitaUfficiale = (r: RigaAbbinata, info: ReadonlyMap<number, InfoPartita>): InfoPartita | null => {
  const p = info.get(r.partita_id);
  return p && p.ufficiale ? p : null;
};

/** Righe vinta/persa su una partita ufficiale e squadra scelta (se ce n'e' una). */
function scelteUfficiali(righe: readonly RigaAbbinata[], info: ReadonlyMap<number, InfoPartita>): { r: RigaAbbinata; squadra: string }[] {
  const out: { r: RigaAbbinata; squadra: string }[] = [];
  for (const r of righe) {
    if (r.esito !== "vinta" && r.esito !== "persa") continue;
    const partita = partitaUfficiale(r, info);
    if (!partita) continue;
    const squadra = squadraScelta(r.pronostico, partita);
    if (squadra) out.push({ r, squadra });
  }
  return out;
}

/** N16 - per (giocatore, squadra) le GIORNATE DISTINTE con almeno un pronostico su quella squadra. Pari merito alfabetici; null se il massimo e' < 2 (§17.19). */
export function semperFidelis(righe: readonly RigaAbbinata[], info: ReadonlyMap<number, InfoPartita>) {
  const giornate = new Map<string, { giocatore: string; squadra: string; giornate: Set<number> }>();
  for (const { r, squadra } of scelteUfficiali(righe, info)) {
    const chiave = `${r.giocatore}\x00${squadra}`;
    let v = giornate.get(chiave);
    if (!v) giornate.set(chiave, (v = { giocatore: r.giocatore, squadra, giornate: new Set() }));
    v.giornate.add(r.giornata);
  }
  const conteggi = [...giornate.values()].map((v) => ({ giocatore: v.giocatore, squadra: v.squadra, volte: v.giornate.size }));
  const massimo = conteggi.reduce((m, v) => Math.max(m, v.volte), 0);
  if (massimo < 2) return null;
  return conteggi.filter((v) => v.volte === massimo).sort((a, b) => cmpStr(a.giocatore, b.giocatore) || cmpStr(a.squadra, b.squadra));
}

/** N17 - la squadra con piu' pronostici `vinta` SU DI LEI (amuleto) e con piu' `persa` (maledetta). Liste di pari merito alfabetiche; null se vuote. */
export function squadreAmuletoMaledetta(righe: readonly RigaAbbinata[], info: ReadonlyMap<number, InfoPartita>) {
  const vinte = new Map<string, number>();
  const perse = new Map<string, number>();
  for (const { r, squadra } of scelteUfficiali(righe, info)) {
    const bersaglio = r.esito === "vinta" ? vinte : perse;
    bersaglio.set(squadra, (bersaglio.get(squadra) ?? 0) + 1);
  }
  const pariMerito = (conteggi: Map<string, number>, chiave: string) => {
    const massimo = Math.max(0, ...conteggi.values());
    const voci = [...conteggi].filter(([, n]) => n === massimo).sort(([a], [b]) => cmpStr(a, b)).map(([squadra, n]) => ({ squadra, [chiave]: n }));
    return voci.length ? voci : null;
  };
  return {
    squadra_amuleto: pariMerito(vinte, "vittorie_portate"),
    squadra_maledetta: pariMerito(perse, "pronostici_bruciati"),
  };
}

// --- ultima schedina vinta ---

/** Dalle righe di Cassa, l'ultima giornata con almeno una schedina chiusa e chi l'ha chiusa. */
function schedineChiuseUltimaGiornata(movimenti: readonly MovimentoCassa[]): [number, string[]] | null {
  const perGiornata = new Map<number, string[]>();
  for (const m of movimenti) {
    // ponytail: gli indici di lower() valgono per le stringhe senza lettere che cambiano lunghezza (come nei fogli); Python li applica alla stringa originale.
    const pos = m.descrizione.toLowerCase().indexOf(MARCATORE_SCHEDINA_CHIUSA);
    if (pos <= 0 || m.giornata === null) continue;
    const giocatore = strip(m.descrizione.slice(0, pos));
    if (!giocatore) continue;
    const lista = perGiornata.get(m.giornata);
    if (!lista) perGiornata.set(m.giornata, [giocatore]);
    else if (!lista.some((g) => g.toLowerCase() === giocatore.toLowerCase())) lista.push(giocatore);
  }
  if (!perGiornata.size) return null;
  const ultima = Math.max(...perGiornata.keys());
  return [ultima, perGiornata.get(ultima)!];
}

/** N18 - {giornata, vincitori, inizio_il} o null. `inizio_il` e' la fine stimata dell'ULTIMA partita dei vincitori (inizio + 2 ore), null se una sola non ha orario noto (§8.1). */
export function ultimaSchedinaVinta(movimenti: readonly MovimentoCassa[], righe: readonly RigaAbbinata[], info: ReadonlyMap<number, InfoPartita>) {
  const chiusura = schedineChiuseUltimaGiornata(movimenti);
  if (chiusura === null) return null;
  const [giornata, vincitori] = chiusura;
  const momenti: (number | null)[] = vincitori.map((vincitore) => {
    const ids = new Set<number>();
    for (const r of righe) if (r.giornata === giornata && r.giocatore.toLowerCase() === vincitore.toLowerCase()) ids.add(r.partita_id);
    if (!ids.size) return null;
    let massimo = -Infinity;
    for (const id of ids) {
      const inizio = info.get(id)?.inizio ?? null;
      if (inizio === null) return null;
      if (inizio > massimo) massimo = inizio;
    }
    return massimo + DURATA_STIMATA_PARTITA;
  });
  const tutti = momenti.length > 0 && !momenti.includes(null);
  return {
    giornata,
    vincitori: vincitori.map((v) => v.toUpperCase()),
    inizio_il: tutti ? isoUtc(Math.max(...(momenti as number[]))) : null,
  };
}

// --- per un soffio ---

/** Schedine perse per un solo evento: esattamente una riga PERSA, tutte le altre VINTA (o ANNULLATA), almeno una VINTA. Dalla giornata piu' recente. */
export function schedinePerseUnSoffio(righe: readonly RigaAbbinata[], info: ReadonlyMap<number, InfoPartita>) {
  const schedine = new Map<string, { giocatore: string; righe: RigaAbbinata[] }>();
  for (const r of righe) {
    const giocatore = strip(r.giocatore);
    if (!giocatore) continue;
    const chiave = `${r.giornata}\x00${giocatore.toLowerCase()}`;
    const s = schedine.get(chiave);
    if (s) s.righe.push(r);
    else schedine.set(chiave, { giocatore, righe: [r] });
  }
  const risultato: { giocatore: string; giornata: number; partita: string; pronostico: string; quota: number | null }[] = [];
  for (const { giocatore, righe: rs } of schedine.values()) {
    const perse = rs.filter((r) => r.esito === "persa");
    if (perse.length !== 1) continue;
    const altre = rs.filter((r) => r.esito !== "persa");
    if (!altre.some((r) => r.esito === "vinta")) continue;
    if (!altre.every((r) => r.esito === "vinta" || r.esito === "annullata")) continue;
    const persa = perse[0]!;
    risultato.push({
      giocatore, giornata: persa.giornata, partita: strip(info.get(persa.partita_id)!.nome),
      pronostico: strip(persa.pronostico), quota: persa.quota,
    });
  }
  return risultato.sort((a, b) => cmpNum(b.giornata, a.giornata) || cmpStr(a.giocatore.toLowerCase(), b.giocatore.toLowerCase()));
}

