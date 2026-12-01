// Passi dell'importazione delle schedine del sito (tappa 4, blocco 4). Rifanno task_importa_schedine_sito / esegui_importazione /
// _importa_schedine_sito_bloccante di bot_telegram.py. Foglio Giocate e foglio Stato si leggono e si scrivono SOLO sulla COPIA
// (`idCopiaSicuro`, scrittura.ts): il foglio vero non si tocca. Un passo = un solo I/O (10 ms di CPU):
//   token-scrittura -> scelta (Football-Data + Stato) -> stato (freno) -> sito (consegne) -> scrivi (Giocate: lettura + append)
//   -> confronta (CPU) -> chiudi (Stato) -> invio (Telegram).
// R19: lettura di Giocate e append stanno nello stesso passo e il DO esegue un passo alla volta: e' il ricontrollo dentro il lock.
// R37: niente qui deve far fallire altro lavoro; un errore di passo interrompe solo questo giro, e quello automatico non avvisa.
// RINVIATO al passaggio: ricalcolo dei punteggi e pubblicazione dello snapshot dopo una schedina scritta (ricalcola_dopo_salvataggio).
import { rigaEDellaGiornata, type Cella, type Partita } from "../calcolo";
import type { Consegna } from "../schedina";
import { partiteStagione } from "./football";
import { scadenzeSchedine } from "./giornata-aperta";
import { leggiGiocateAH, leggiStatoAB, leggiStatoAbSollevando } from "./google";
import {
  CHIAVE_STATO_SCHEDINE_SITO, CHIAVE_STATO_TENTATIVI, MAX_TENTATIVI_IMPORTAZIONE, differenzeSitoFoglio, giornateDaFare, righeDaConsegna,
  righeSchedinaEsistente, statoConChiave, tentativiImportazione, testoImportazione, valoreStato, type EsitoImportazione,
} from "./importazione";
import type { Contesto } from "./passi-lavori";
import { prefisso, tokenTelegramDi } from "./modo";
import { leggiConsegneComplete } from "./schedine";
import { idCopiaSicuro, appendGiocateSuCopia, scriviStatoSuCopia } from "./scrittura";
import { inviaMessaggioSenzaFormato } from "./telegram";

type Argomenti = Record<string, unknown>;
const fetchDelMomento: typeof fetch = (input, init) => fetch(input, init);

const CHIAVE_ULTIMO_TESTO = "importa:ultimo";
const CHIAVE_FERMATA = "importa:fermata";

interface Dati {
  giornata: number;
  partite: Partita[];
  /** Salta i passi in mezzo (niente da fare, o esito gia' deciso): resta solo l'invio. */
  fine?: boolean;
  messaggio?: string;
  consegne?: Consegna[];
  daConfrontare?: Consegna[];
  /** Solo le righe della giornata, lette da Giocate prima dell'append. */
  foglio?: Cella[][];
  esito?: EsitoImportazione;
}

const esitoVuoto = (): EsitoImportazione => ({ importate: [], uguali: [], diverse: {}, senza_quota: [], scartate: [], errori: [] });
const messaggioDi = (e: unknown): string => (e instanceof Error ? e.message : "errore");

async function datiDi(c: Contesto, giro: unknown): Promise<Dati> {
  const d = await c.storage.get<Dati>(`dati:${giro}`);
  if (!d) throw new Error("dati della lettura assenti");
  return d;
}
const salva = (c: Contesto, giro: unknown, dati: Dati) => c.storage.put(`dati:${giro}`, { ...dati, salvato: c.adesso });

// --- Passo 1: quale giornata ---

export async function importaScelta(c: Contesto, a: Argomenti): Promise<void> {
  const id = idCopiaSicuro(c.env);
  const partite = await partiteStagione(c.env.FOOTBALL_DATA_KEY, fetchDelMomento);
  const scadenze = scadenzeSchedine(partite);
  const stato = await leggiStatoAB(id, (await c.tokenScrittura()).valore, fetchDelMomento);
  let giornata: number | undefined;
  let messaggio: string | undefined;
  if (typeof a.giornata === "number") {
    // /importa G<n>: solo giornate chiuse, mai una schedina che i giocatori possono ancora correggere (R38).
    giornata = a.giornata;
    const scadenza = scadenze.get(giornata);
    if (scadenza === undefined || scadenza > c.adesso) {
      messaggio = `🔒 La Giornata ${giornata} non e' ancora chiusa: le schedine si importano dopo la scadenza.`;
      giornata = undefined;
    }
  } else {
    // ponytail: una giornata per giro da 10 minuti (il Python le faceva in ciclo); la prossima parte al giro dopo.
    giornata = giornateDaFare(scadenze, c.adesso, Number(valoreStato(stato, CHIAVE_STATO_SCHEDINE_SITO)) || 0)[0];
  }
  const ridotte = giornata === undefined ? [] : partite.filter((p) => p.matchday === giornata).map(({ id: pid, homeTeam, awayTeam }) => ({ id: pid, homeTeam, awayTeam }));
  await salva(c, a.giro, { giornata: giornata ?? 0, partite: ridotte, ...(giornata === undefined ? { fine: true, ...(messaggio ? { messaggio } : {}) } : {}) });
}

// --- Passo 2: il freno dei tentativi ---

export async function importaStato(c: Contesto, a: Argomenti): Promise<void> {
  const d = await datiDi(c, a.giro);
  if (d.fine) return;
  const id = idCopiaSicuro(c.env);
  const token = (await c.tokenScrittura()).valore;
  const righe = await leggiStatoAbSollevando(id, token, fetchDelMomento);
  // /importa azzera il contatore: chi lo scrive sa cosa fa.
  const tentativi = a.forza === true ? 0 : tentativiImportazione(valoreStato(righe, CHIAVE_STATO_TENTATIVI), d.giornata);
  if (tentativi >= MAX_TENTATIVI_IMPORTAZIONE) {
    // Un solo avviso per giornata, anche se il cron ripassa ogni 10 minuti.
    if ((await c.storage.get<number>(CHIAVE_FERMATA)) !== d.giornata) {
      await c.storage.put(CHIAVE_FERMATA, d.giornata);
      d.messaggio = `⛔ Importazione delle schedine del sito della Giornata ${d.giornata} fermata: si e' interrotta ${tentativi} volte. Controllate con /schedine G${d.giornata} chi manca nel foglio; per riprovare scrivete /importa G${d.giornata}.`;
    }
    await salva(c, a.giro, { ...d, fine: true });
    return;
  }
  try {
    await scriviStatoSuCopia(id, statoConChiave(righe, CHIAVE_STATO_TENTATIVI, `${d.giornata}|${tentativi + 1}`), token, fetchDelMomento);
  } catch (e) {
    console.error(`BotDO: contatore importazione non scritto (${messaggioDi(e)})`); // come il Python: solo un avviso
  }
}

// --- Passo 3: le schedine del sito ---

export async function importaSito(c: Contesto, a: Argomenti): Promise<void> {
  const d = await datiDi(c, a.giro);
  if (d.fine) return;
  const consegne = await leggiConsegneComplete(c.env.SITO, d.giornata);
  if (!consegne) {
    // La giornata non si segna finita: il giro dopo riprova (e il contatore dei tentativi la ferma al terzo).
    await salva(c, a.giro, { ...d, fine: true, esito: { ...esitoVuoto(), errori: ["schedine del sito non leggibili (sito non raggiungibile o giornata ancora aperta)"] } });
    return;
  }
  await salva(c, a.giro, { ...d, consegne: [...consegne].sort((x, y) => (x.giocatore < y.giocatore ? -1 : x.giocatore > y.giocatore ? 1 : 0)) });
}

// --- Passo 4: lettura di Giocate + append (il «lock di salvataggio») ---

export async function importaScrivi(c: Contesto, a: Argomenti): Promise<void> {
  const d = await datiDi(c, a.giro);
  if (d.fine) return;
  const id = idCopiaSicuro(c.env);
  const token = (await c.tokenScrittura()).valore;
  const esito = esitoVuoto();
  let righeFoglio: Cella[][];
  try {
    righeFoglio = await leggiGiocateAH(id, token, fetchDelMomento);
  } catch (e) {
    await salva(c, a.giro, { ...d, fine: true, esito: { ...esito, errori: [`foglio Giocate non leggibile (${messaggioDi(e)})`] } });
    return;
  }
  const nuove: string[][] = [];
  const daConfrontare: Consegna[] = [];
  const senzaQuota: string[] = [];
  for (const consegna of d.consegne ?? []) {
    const nome = consegna.giocatore.trim().toUpperCase();
    let righe: string[][];
    try {
      righe = righeDaConsegna(consegna);
    } catch (e) {
      esito.scartate.push(`${nome}: ${messaggioDi(e)}`); // mai indovinare un pronostico: si inserisce a mano
      continue;
    }
    if (righeSchedinaEsistente(righeFoglio, consegna.giocatore, d.giornata).length) {
      daConfrontare.push(consegna); // gia' nel foglio (dalla foto): vale la foto, si segnalano solo le differenze (R38)
      continue;
    }
    nuove.push(...righe);
    esito.importate.push(nome);
    if (consegna.righe.some((r) => !("quota" in r))) senzaQuota.push(nome);
  }
  if (nuove.length) {
    try {
      await appendGiocateSuCopia(id, nuove, token, fetchDelMomento);
      esito.senza_quota = senzaQuota;
    } catch (e) {
      // Un solo append: o c'e' tutto o non c'e' niente, e il giro dopo riprova senza doppioni.
      esito.errori.push(...esito.importate.map((n) => `${n}: ${messaggioDi(e)}`));
      esito.importate = [];
    }
  }
  const foglio = righeFoglio.filter((r) => rigaEDellaGiornata(r[0], d.giornata)); // R11: mai per sottostringa
  await salva(c, a.giro, { ...d, esito, daConfrontare, foglio });
}

// --- Passo 5: confronto con il foglio (solo CPU) ---

export async function importaConfronta(c: Contesto, a: Argomenti): Promise<void> {
  const d = await datiDi(c, a.giro);
  if (d.fine || !d.daConfrontare?.length || !d.esito) return;
  const esito = d.esito;
  for (const consegna of d.daConfrontare) {
    const nome = consegna.giocatore.trim().toUpperCase();
    const diff = differenzeSitoFoglio(consegna, d.foglio ?? [], d.giornata, d.partite);
    if (diff.length) esito.diverse[nome] = diff;
    else esito.uguali.push(nome);
  }
  await salva(c, a.giro, { ...d, esito, daConfrontare: [] });
}

// --- Passo 6: segnare la giornata fatta ---

export async function importaChiudi(c: Contesto, a: Argomenti): Promise<void> {
  const d = await datiDi(c, a.giro);
  if (d.fine || !d.esito || d.esito.errori.length) return; // con errori la giornata NON e' finita: riprova il giro dopo
  const id = idCopiaSicuro(c.env);
  const token = (await c.tokenScrittura()).valore;
  try {
    const righe = await leggiStatoAbSollevando(id, token, fetchDelMomento);
    const conFatta = statoConChiave(righe, CHIAVE_STATO_SCHEDINE_SITO, d.giornata);
    await scriviStatoSuCopia(id, statoConChiave(conFatta, CHIAVE_STATO_TENTATIVI, ""), token, fetchDelMomento);
  } catch (e) {
    // R20: se Stato non risponde si va avanti; al giro dopo la giornata risulta tutta «uguale» (idempotente) e si segna allora.
    console.error(`BotDO: Stato non aggiornato dopo l'importazione (${messaggioDi(e)})`);
  }
}

// --- Passo 7: il messaggio ---

export async function importaInvio(c: Contesto, a: Argomenti): Promise<void> {
  const d = await datiDi(c, a.giro);
  await c.storage.delete(`dati:${a.giro}`);
  // Come ricalcola_dopo_salvataggio: una schedina nuova su partite gia' giocate resterebbe a 0 punti fino al calcolo successivo.
  // Mai far fallire l'importazione per questo (R37). Giro automatico: tace se non cambia niente.
  if (d.esito?.importate.length) {
    try {
      await c.accoda("token", { chat: a.chat, giro: `${a.giro}-ricalcolo`, catena: "ombra", giornata: d.giornata, automatico: true });
    } catch {
      console.error("importaInvio: ricalcolo dopo l'importazione non accodato");
    }
  }
  const testo = d.messaggio ?? (d.esito ? testoImportazione(d.giornata, d.esito) : null);
  if (!testo) return;
  // Come il Python: il giro automatico tace se il testo e' uguale all'ultimo (altrimenti 144 messaggi al giorno), /importa risponde sempre.
  if (a.forza !== true && testo === (await c.storage.get<string>(CHIAVE_ULTIMO_TESTO))) return;
  const t = tokenTelegramDi(c.env);
  if (!t) throw new Error("token Telegram mancante");
  await inviaMessaggioSenzaFormato(t, a.chat as number, prefisso() + testo, fetchDelMomento);
  await c.storage.put(CHIAVE_ULTIMO_TESTO, testo); // dopo l'invio: se questo fallisce il testo si ripete al giro dopo
}

/** I passi della catena `importa`, per nome (do.ts li smista). */
export const PASSI_IMPORTA = {
  "importa-scelta": importaScelta, "importa-stato": importaStato, "importa-sito": importaSito, "importa-scrivi": importaScrivi,
  "importa-confronta": importaConfronta, "importa-chiudi": importaChiudi, "importa-invio": importaInvio,
} as const;
