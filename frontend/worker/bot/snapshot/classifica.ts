// Classifica dello snapshot (porting di statistiche.py: _leggi_classifica, _ranking_sportivo, _variazioni, classifica_ordinata).
// Una cella non numerica vale 0 come nel bot e diventa un'anomalia (poi un avviso); un giocatore scritto due volte solleva.
import { pyStr } from "../../calcolo";
import { eRitirato, nomeSenzaRitiro, numeroGiornata } from "./base";
import { cmpNum, cmpStr, pyRepr, strip, testoDi, vuota, type Cella, type RigaDict } from "./util";

export type VoceClassifica = {
  nome: string;
  ritirato: boolean;
  punti_totali: number;
  celle: Map<number, number | null>;
  anomalie: [string, string][];
};

/** r.get(chiave, predefinito) di un dict Python. */
export const leggi = (riga: RigaDict, chiave: string, predefinito: Cella = ""): Cella => (riga.has(chiave) ? riga.get(chiave) : predefinito);

/** Punti di una cella di Classifica, letti COME IL BOT: solo cifre, il resto vale 0 (e, se scritto, e' un'anomalia). */
export function puntiClassifica(valore: unknown, anomalie: [string, string][], colonna: string): number {
  const testo = strip(testoDi(valore));
  if (/^[0-9]+$/.test(testo)) return Number(testo);
  if (testo !== "") anomalie.push([colonna, testo]);
  return 0;
}

export function leggiClassifica(righe: readonly RigaDict[]): VoceClassifica[] {
  const voci: VoceClassifica[] = [];
  const visti = new Set<string>();
  for (const r of righe) {
    const nome = strip(pyStr(leggi(r, "Giocatore")));
    if (!nome) continue;
    const chiave = nome.toUpperCase();
    if (visti.has(chiave)) throw new Error(`Classifica: il giocatore ${pyRepr(nome)} compare due volte`);
    visti.add(chiave);
    const celle = new Map<number, number | null>();
    const anomalie: [string, string][] = [];
    for (const [colonna, valore] of r) {
      const n = numeroGiornata(colonna);
      if (n !== null) celle.set(n, vuota(valore) ? null : puntiClassifica(valore, anomalie, colonna));
    }
    voci.push({
      nome: nomeSenzaRitiro(chiave),
      ritirato: eRitirato(chiave),
      punti_totali: puntiClassifica(leggi(r, "Punti Totali"), anomalie, "Punti Totali"),
      celle,
      anomalie,
    });
  }
  return voci;
}

type RigaVinta = { esito: string; giocatore: string; giornata: number };

/** Pronostici vinti per giocatore, eventualmente solo nelle giornate < finoA. */
export function vittoriePerGiocatore(righe: readonly RigaVinta[], finoA: number | null = null): Map<string, number> {
  const vittorie = new Map<string, number>();
  for (const r of righe) {
    if (r.esito === "vinta" && (finoA === null || r.giornata < finoA)) vittorie.set(r.giocatore, (vittorie.get(r.giocatore) ?? 0) + 1);
  }
  return vittorie;
}

/** Ordine: punti, poi pronostici vinti, poi nome. Stessa posizione a parita' di punti E vinti, e la successiva salta (§17.15). */
export function rankingSportivo(punti: ReadonlyMap<string, number>, vittorie: ReadonlyMap<string, number>): { posizione: Map<string, number>; ordine: string[] } {
  const v = (g: string): number => vittorie.get(g) ?? 0;
  const ordine = [...punti.keys()].sort((a, b) => cmpNum(punti.get(b)!, punti.get(a)!) || cmpNum(v(b), v(a)) || cmpStr(a, b));
  const posizione = new Map<string, number>();
  ordine.forEach((g, i) => {
    const prec = ordine[i - 1];
    posizione.set(g, i > 0 && punti.get(g) === punti.get(prec!) && v(g) === v(prec!) ? posizione.get(prec!)! : i + 1);
  });
  return { posizione, ordine };
}

type Variazione = { variazione: number | null; punti_ultima: number | null };

export function variazioni(attive: readonly VoceClassifica[], righe: readonly RigaVinta[]): { ultima: number | null; risultato: Map<string, Variazione> } {
  const numeri = new Set<number>();
  for (const v of attive) for (const n of v.celle.keys()) numeri.add(n);
  let ultima: number | null = null;
  for (const n of [...numeri].sort((a, b) => b - a)) {
    if (attive.some((v) => { const c = v.celle.get(n); return c !== undefined && c !== null && c !== 0; })) { ultima = n; break; }
  }
  const risultato = new Map<string, Variazione>(attive.map((v) => [v.nome, { variazione: null, punti_ultima: null }]));
  if (ultima === null) return { ultima, risultato };
  for (const v of attive) risultato.get(v.nome)!.punti_ultima = v.celle.get(ultima) || 0;
  if (ultima > 1) {
    const att = rankingSportivo(new Map(attive.map((v) => [v.nome, v.punti_totali])), vittoriePerGiocatore(righe)).posizione;
    const prec = rankingSportivo(
      new Map(attive.map((v) => {
        let somma = 0;
        for (const [n, c] of v.celle) if (n < ultima) somma += c ?? 0;
        return [v.nome, somma];
      })),
      vittoriePerGiocatore(righe, ultima),
    ).posizione;
    for (const v of attive) risultato.get(v.nome)!.variazione = prec.get(v.nome)! - att.get(v.nome)!;
  }
  return { ultima, risultato };
}

export type GiocatoreClassifica = {
  posizione: number; nome: string; punti_totali: number;
  variazione_posizione: number | null; punti_ultima_giornata: number | null; punti_per_giornata: (number | null)[];
};
export type RitiratoClassifica = { nome: string; punti_totali: number; punti_per_giornata: (number | null)[] };
export type SezioneClassifica = { ultima_giornata_giocata: number | null; giocatori: GiocatoreClassifica[]; ritirati: RitiratoClassifica[] };

/** N9 - sezione `classifica` dello snapshot (§5). `voci` e' il risultato di leggiClassifica. */
export function classificaOrdinata(voci: readonly VoceClassifica[], righe: readonly RigaVinta[]): SezioneClassifica {
  const attive = voci.filter((v) => !v.ritirato);
  const ritirati = voci.filter((v) => v.ritirato).sort((a, b) => cmpNum(b.punti_totali, a.punti_totali) || cmpStr(a.nome, b.nome));
  const { posizione, ordine } = rankingSportivo(new Map(attive.map((v) => [v.nome, v.punti_totali])), vittoriePerGiocatore(righe));
  const { ultima, risultato } = variazioni(attive, righe);
  let lunghezza = 0;
  for (const v of voci) for (const [n, c] of v.celle) if (c !== null && n > lunghezza) lunghezza = n;
  const storico = (v: VoceClassifica): (number | null)[] => {
    const s: (number | null)[] = [];
    for (let n = 1; n <= lunghezza; n++) s.push(v.celle.get(n) ?? null);
    return s;
  };
  const perNome = new Map(attive.map((v) => [v.nome, v]));
  return {
    ultima_giornata_giocata: ultima,
    giocatori: ordine.map((nome) => ({
      posizione: posizione.get(nome)!,
      nome,
      punti_totali: perNome.get(nome)!.punti_totali,
      variazione_posizione: risultato.get(nome)!.variazione,
      punti_ultima_giornata: risultato.get(nome)!.punti_ultima,
      punti_per_giornata: storico(perNome.get(nome)!),
    })),
    ritirati: ritirati.map((v) => ({ nome: v.nome, punti_totali: v.punti_totali, punti_per_giornata: storico(v) })),
  };
}
