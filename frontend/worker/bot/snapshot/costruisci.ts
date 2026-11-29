// Il costruttore dello snapshot (porting di statistiche.py: costruisci_snapshot_con_avvisi e _avvisi_snapshot).
// Funzione pura e sincrona: dai tre fogli (values di Sheets, intestazione compresa) e dalle partite di Football-Data a {snapshot, avvisi}.
// Dati illeggibili = Error (come il ValueError del Python): chi chiama NON pubblica, tiene lo snapshot precedente e avvisa gli admin.
import { formatta2 } from "../../calcolo";
import {
  movimentiCassa, pulisciGiocate, righeDaValori, riepilogoCassa, saldoDaMovimenti, versamentiPerGiornata,
  type MovimentoCassa, type RigaAbbinata, type Valori,
} from "./base";
import { classificaOrdinata, leggiClassifica } from "./classifica";
import { coppaSnapshot } from "./coppa";
import { abbinaRighe, costruisciPartiteESchedine, partiteDellaStagione } from "./partite";
import { profiliGiocatori } from "./profili";
import { OBIETTIVO_CASSA, VERSIONE_SCHEMA, regole } from "./regole";
import {
  giornataDaIncorniciare, premiGiocatori, pulisci, schedinePerseUnSoffio, semperFidelis, squadreAmuletoMaledetta,
  statistichePerGiocatore, statisticheRitirati, ultimaSchedinaVinta,
} from "./statistiche";
import { cmpStr, isoUtc, pyRepr } from "./util";
import type { VoceClassifica } from "./classifica";

/** Avvisi (righe scartate, partite non abbinate, totali che non tornano): vanno al log e agli admin, mai nello snapshot (§17.29). */
function avvisiSnapshot(voci: readonly VoceClassifica[], movimenti: readonly MovimentoCassa[], scartate: readonly [number, string][], abbinate: readonly RigaAbbinata[]): string[] {
  const avvisi = scartate.map(([n, motivo]) => `Giocate riga ${n}: scartata (${motivo})`);
  const visti = new Set<string>();
  for (const r of abbinate) {
    if (r.partita_id >= 0) continue;
    const chiave = `${r.giornata}\x00${r.giocatore}\x00${r.partita_testo}`;
    if (visti.has(chiave)) continue;
    visti.add(chiave);
    avvisi.push(`Giornata ${r.giornata}, ${r.giocatore}: la partita ${pyRepr(r.partita_testo)} non corrisponde a nessuna partita della giornata`);
  }
  for (const v of voci) {
    for (const [colonna, testo] of v.anomalie) {
      avvisi.push(`Classifica: ${v.nome}, colonna ${pyRepr(colonna)}: valore non numerico ${pyRepr(testo)}, contato come 0 (come fa il bot): correggi la cella`);
    }
    let somma = 0;
    for (const c of v.celle.values()) if (c !== null) somma += c;
    if (somma !== v.punti_totali) avvisi.push(`Classifica: ${v.nome} ha Punti Totali ${v.punti_totali} ma le giornate sommano ${somma}`);
  }
  const ultimo = movimenti[movimenti.length - 1];
  if (ultimo && ultimo.saldo !== null) {
    const somma = saldoDaMovimenti(movimenti);
    if (Math.abs(ultimo.saldo - somma) > 0.005) {
      avvisi.push(`Cassa: l'ultimo Saldo Totale scritto e' ${formatta2(ultimo.saldo)} ma le entrate sommano ${formatta2(somma)}`);
    }
  }
  return avvisi;
}

/** Lo snapshot completo (§3, §5-§10) e gli avvisi. Solleva Error se Classifica, Giocate o Football-Data sono vuoti o illeggibili. */
export function costruisciSnapshotConAvvisi(classifica: Valori, cassa: Valori, giocate: Valori, partiteFd: unknown, adesso: Date) {
  if (!classifica || classifica.length === 0) throw new Error("Classifica vuota o illeggibile: nessuno snapshot");
  if (!giocate || giocate.length === 0) throw new Error("Giocate vuoto o illeggibile: nessuno snapshot");
  if (!(adesso instanceof Date) || Number.isNaN(adesso.getTime())) throw new Error("adesso deve essere una data valida con fuso orario");

  const { stagione, perGiornata } = partiteDellaStagione(partiteFd);
  if (!stagione) throw new Error("Football-Data: stagione non riconoscibile (startDate mancante o malformata)");
  const righeClassifica = righeDaValori(classifica);
  const { righe, scartate } = pulisciGiocate(giocate);
  const movimenti = movimentiCassa(cassa);

  const { abbinate: righeAb, info } = abbinaRighe(righe, perGiornata);
  const { partite, schedine } = costruisciPartiteESchedine(righeAb, info);
  const voci = leggiClassifica(righeClassifica);
  const classificaSezione = classificaOrdinata(voci, righe);
  const cassaSezione = {
    ...riepilogoCassa(movimenti, OBIETTIVO_CASSA),
    versamenti_per_giornata: versamentiPerGiornata(movimenti, righe.map((r) => r.giornata)),
  };

  const stats = statistichePerGiocatore(righe);
  const premi = {
    ...premiGiocatori(stats),
    giornata_da_incorniciare: stats.length ? giornataDaIncorniciare(classificaSezione.giocatori) : null,
    semper_fidelis: semperFidelis(righeAb, info),
    ...squadreAmuletoMaledetta(righeAb, info),
  };

  let giornataCorrente: number | null = null;
  for (const r of righe) if (giornataCorrente === null || r.giornata > giornataCorrente) giornataCorrente = r.giornata;

  const snapshot = {
    versione_schema: VERSIONE_SCHEMA,
    generato_il: isoUtc(adesso.getTime()),
    stagione,
    giornata_corrente: giornataCorrente,
    giocatori: [...new Set(righe.map((r) => r.giocatore))].sort(cmpStr),
    classifica: classificaSezione,
    cassa: cassaSezione,
    partite,
    schedine,
    statistiche: {
      ultima_schedina_vinta: ultimaSchedinaVinta(movimenti, righeAb, info),
      premi,
      per_un_soffio: schedinePerseUnSoffio(righeAb, info),
      giocatori: stats.map(pulisci),
      ritirati: statisticheRitirati(righeClassifica, righe).map(pulisci),
    },
    coppa: coppaSnapshot(righeClassifica, righe),
    regole: regole(),
    profili: profiliGiocatori(classificaSezione.giocatori, righeAb, info, movimenti, schedine, stats),
  };
  return { snapshot, avvisi: avvisiSnapshot(voci, movimenti, scartate, righeAb) };
}

export type Snapshot = ReturnType<typeof costruisciSnapshotConAvvisi>["snapshot"];
