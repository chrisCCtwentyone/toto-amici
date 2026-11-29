// Partite di Football-Data, abbinamento con le righe del foglio, partite e schedine dello snapshot
// (porting di statistiche.py: partite_della_stagione, abbina_righe_a_partite, scelta_del_gruppo_dati,
// costruisci_partite_e_schedine). Il nome partita si abbina SOLO con l'abbinatore di calcolo.ts (R24).
import { abbinatore, pyStr } from "../../calcolo";
import { etichettaStagione, type RigaAbbinata, type RigaPulita } from "./base";
import { CHIAVE_RIEPILOGO } from "./regole";
import { cmpNum, cmpStr, dividiSuSpazi, eDizionario, isoUtc, leggiOrarioUtc, pyInt, pyVero, richiedi, strip } from "./util";

export type SquadraFd = { name: string; shortName: string };
export type PartitaFd = { id: number; nome: string; casa: SquadraFd; ospite: SquadraFd; inizio: number | null };

export type InfoPartita = {
  id: number; giornata: number; nome: string; ufficiale: boolean;
  casa: string | null; ospite: string | null; inizio: number | null;
};

export type SceltaGruppo = { tipo: string; pronostici: string[]; voti: number; su: number };

/** N5 - dalla risposta di UNA chiamata a Football-Data a {stagione, perGiornata}. Le partite malformate si saltano. */
export function partiteDellaStagione(risposta: unknown): { stagione: string | null; perGiornata: Map<number, PartitaFd[]> } {
  let matches: unknown = risposta;
  if (eDizionario(risposta)) matches = Object.hasOwn(risposta, "matches") ? risposta["matches"] : [];
  if (!pyVero(matches)) matches = [];
  if (!Array.isArray(matches)) throw new Error("Football-Data: la risposta non contiene un elenco di partite");
  const perGiornata = new Map<number, PartitaFd[]>();
  let stagione: string | null = null;
  for (const m of matches) {
    let id: number, giornata: number, casa: unknown, ospite: unknown, nomeCasa: string, nomeOspite: string;
    try {
      id = pyInt(richiedi(m, "id"));
      giornata = pyInt(richiedi(m, "matchday"));
      casa = richiedi(m, "homeTeam");
      ospite = richiedi(m, "awayTeam");
      nomeCasa = strip(pyStr(richiedi(casa, "name")));
      nomeOspite = strip(pyStr(richiedi(ospite, "name")));
    } catch {
      continue;
    }
    if (!nomeCasa || !nomeOspite) continue;
    const mm = m as Record<string, unknown>;
    if (stagione === null) {
      const season = pyVero(mm["season"]) ? mm["season"] : {};
      // Come in Python: una "season" vera ma non dizionario solleva (AttributeError), non si salta.
      if (!eDizionario(season)) throw new TypeError("Football-Data: season non e' un oggetto");
      stagione = etichettaStagione(season["startDate"]);
    }
    const breve = (s: unknown): string => {
      const sn = (s as Record<string, unknown>)["shortName"];
      return strip(pyStr(pyVero(sn) ? sn : ""));
    };
    const partita: PartitaFd = {
      id,
      nome: `${nomeCasa} - ${nomeOspite}`,
      casa: { name: nomeCasa, shortName: breve(casa) },
      ospite: { name: nomeOspite, shortName: breve(ospite) },
      inizio: leggiOrarioUtc(mm["utcDate"]),
    };
    const lista = perGiornata.get(giornata);
    if (lista) lista.push(partita);
    else perGiornata.set(giornata, [partita]);
  }
  if (perGiornata.size === 0) throw new Error("Football-Data: nessuna partita utilizzabile nella risposta");
  return { stagione, perGiornata };
}

/** N6 - abbina ogni riga pulita a una partita. Le righe senza partita ricevono un id NEGATIVO (-1, -2...), assegnato in ordine di (giornata, testo). */
export function abbinaRighe(righe: readonly RigaPulita[], perGiornata: ReadonlyMap<number, PartitaFd[]>): { abbinate: RigaAbbinata[]; info: Map<number, InfoPartita> } {
  const info = new Map<number, InfoPartita>();
  const abbinatori = new Map<number, ReturnType<typeof abbinatore<PartitaFd>>>();
  const memo = new Map<number, Map<string, PartitaFd | null>>();
  const nonUfficiali = new Map<string, { giornata: number; norm: string; testo: string }>();
  const parziali: { r: RigaPulita; id: number | null; chiave: string | null }[] = [];

  for (const r of righe) {
    const g = r.giornata;
    let perTesto = memo.get(g);
    if (!perTesto) memo.set(g, (perTesto = new Map()));
    let partita = perTesto.get(r.partita_testo);
    if (partita === undefined) {
      let abbina = abbinatori.get(g);
      if (!abbina) abbinatori.set(g, (abbina = abbinatore(perGiornata.get(g) ?? [])));
      partita = abbina(r.partita_testo)[0];
      perTesto.set(r.partita_testo, partita);
    }
    if (partita) {
      if (!info.has(partita.id)) {
        info.set(partita.id, {
          id: partita.id, giornata: g, nome: partita.nome, ufficiale: true,
          casa: partita.casa.name, ospite: partita.ospite.name, inizio: partita.inizio,
        });
      }
      parziali.push({ r, id: partita.id, chiave: null });
    } else {
      const norm = dividiSuSpazi(r.partita_testo.toLowerCase()).join(" ");
      const chiave = `${g}\x00${norm}`;
      if (!nonUfficiali.has(chiave)) nonUfficiali.set(chiave, { giornata: g, norm, testo: r.partita_testo });
      parziali.push({ r, id: null, chiave });
    }
  }

  const idDi = new Map<string, number>();
  const ordinate = [...nonUfficiali].sort(([, a], [, b]) => cmpNum(a.giornata, b.giornata) || cmpStr(a.norm, b.norm));
  ordinate.forEach(([chiave, v], i) => {
    const id = -(i + 1);
    idDi.set(chiave, id);
    info.set(id, { id, giornata: v.giornata, nome: v.testo, ufficiale: false, casa: null, ospite: null, inizio: null });
  });

  const abbinate: RigaAbbinata[] = parziali.map(({ r, id, chiave }) => ({
    giornata: r.giornata, giocatore: r.giocatore, partita_testo: r.partita_testo, tipologia: r.tipologia,
    pronostico: r.pronostico, quota: r.quota, esito: r.esito, vincita: r.vincita, punti: r.punti,
    riga_foglio: r.riga_foglio, partita_id: id ?? idDi.get(chiave!)!,
  }));
  return { abbinate, info };
}

/** Il pronostico piu' giocato su una partita (dati dello snapshot). Conta solo il pronostico identico; ogni giocatore vale una volta. */
export function sceltaDelGruppoDati(pronosticiPerGiocatore: ReadonlyMap<string, readonly string[]>): SceltaGruppo {
  const conteggi = new Map<string, number>();
  let giocatori = 0;
  for (const pronostici of pronosticiPerGiocatore.values()) {
    const distinti = new Set<string>();
    for (const p of pronostici) {
      const t = strip(p);
      if (t) distinti.add(t.toUpperCase());
    }
    if (distinti.size === 0) continue;
    giocatori++;
    for (const p of distinti) conteggi.set(p, (conteggi.get(p) ?? 0) + 1);
  }
  if (conteggi.size === 0) return { tipo: "nessuna", pronostici: [], voti: 0, su: 0 };
  const massimo = Math.max(...conteggi.values());
  if (massimo === 1 && giocatori > 1) return { tipo: "tutti_diversi", pronostici: [], voti: 1, su: giocatori };
  const migliori = [...conteggi].filter(([, n]) => n === massimo).map(([p]) => p).sort(cmpStr);
  return { tipo: "maggioranza", pronostici: migliori, voti: massimo, su: giocatori };
}

/** Le selezioni annullate non votano (§17.18): ne' l'esito `annullata` ne' la dicitura "ANNULLATA" nel pronostico. */
const votoValido = (r: RigaAbbinata): boolean => r.esito !== "annullata" && !r.pronostico.toUpperCase().includes("ANNULLATA");

export type PartitaSnapshot = { id: number; giornata: number; nome: string; ufficiale: boolean; inizio_il: string | null; scelta_gruppo: SceltaGruppo };
export type RigaSchedina = { partita_id: number; tipologia: string | null; pronostico: string; quota: number | null; esito: string; punti: number };
export type Schedina = {
  giornata: number; giocatore: string; vincita_potenziale: number;
  riepilogo: Record<string, number>; righe: RigaSchedina[];
};

/** N8 - (partite, schedine) come da §7 dello schema. */
export function costruisciPartiteESchedine(righeAb: readonly RigaAbbinata[], info: ReadonlyMap<number, InfoPartita>): { partite: PartitaSnapshot[]; schedine: Schedina[] } {
  const perG = new Map<number, InfoPartita[]>();
  for (const p of info.values()) {
    const l = perG.get(p.giornata);
    if (l) l.push(p);
    else perG.set(p.giornata, [p]);
  }

  const voti = new Map<number, Map<string, string[]>>();
  for (const r of righeAb) {
    if (!votoValido(r)) continue;
    let perGiocatore = voti.get(r.partita_id);
    if (!perGiocatore) voti.set(r.partita_id, (perGiocatore = new Map()));
    const l = perGiocatore.get(r.giocatore);
    if (l) l.push(r.pronostico);
    else perGiocatore.set(r.giocatore, [r.pronostico]);
  }

  const partite: PartitaSnapshot[] = [];
  const posizione = new Map<number, number>();
  const senzaVoti = new Map<string, string[]>();
  for (const giornata of [...perG.keys()].sort(cmpNum)) {
    const gettoni = new Map<string, InfoPartita>();
    for (const p of perG.get(giornata)!) gettoni.set(`${p.nome}\x00${p.id}`, p);
    // Prima chi ha l'orario (dal piu' presto, a parita' alfabetico), poi i senza orario in ordine alfabetico.
    const chiavi = [...gettoni.keys()];
    const conosciute = chiavi.filter((g) => gettoni.get(g)!.inizio !== null)
      .sort((a, b) => cmpNum(gettoni.get(a)!.inizio!, gettoni.get(b)!.inizio!) || cmpStr(a, b));
    const sconosciute = chiavi.filter((g) => gettoni.get(g)!.inizio === null).sort(cmpStr);
    for (const gettone of [...conosciute, ...sconosciute]) {
      const p = gettoni.get(gettone)!;
      posizione.set(p.id, posizione.size);
      partite.push({
        id: p.id, giornata: p.giornata, nome: p.nome, ufficiale: p.ufficiale,
        inizio_il: p.inizio !== null ? isoUtc(p.inizio) : null,
        scelta_gruppo: sceltaDelGruppoDati(voti.get(p.id) ?? senzaVoti),
      });
    }
  }

  const gruppi = new Map<number, Map<string, RigaAbbinata[]>>();
  for (const r of righeAb) {
    let perGiocatore = gruppi.get(r.giornata);
    if (!perGiocatore) gruppi.set(r.giornata, (perGiocatore = new Map()));
    const l = perGiocatore.get(r.giocatore);
    if (l) l.push(r);
    else perGiocatore.set(r.giocatore, [r]);
  }
  const schedine: Schedina[] = [];
  for (const giornata of [...gruppi.keys()].sort(cmpNum)) {
    const perGiocatore = gruppi.get(giornata)!;
    for (const giocatore of [...perGiocatore.keys()].sort(cmpStr)) {
      const righe = perGiocatore.get(giocatore)!;
      // La vincita sta sulla prima riga della schedina NEL FOGLIO: si cerca prima del riordino.
      const conVincita = righe.find((r) => r.vincita > 0);
      const rr = [...righe].sort((a, b) => posizione.get(a.partita_id)! - posizione.get(b.partita_id)!);
      const riepilogo: Record<string, number> = {
        vinte: 0, perse: 0, in_corso: 0, rinviate: 0, da_verificare: 0, annullate: 0, da_giocare: 0,
      };
      for (const r of rr) riepilogo[CHIAVE_RIEPILOGO[r.esito]!]!++;
      schedine.push({
        giornata, giocatore,
        vincita_potenziale: conVincita ? conVincita.vincita : 0,
        riepilogo,
        righe: rr.map((r) => ({
          partita_id: r.partita_id, tipologia: r.tipologia, pronostico: r.pronostico,
          quota: r.quota, esito: r.esito, punti: r.punti,
        })),
      });
    }
  }
  return { partite, schedine };
}
