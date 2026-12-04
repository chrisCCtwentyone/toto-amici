// Passi dei lavori programmati (promemoria, anomalie, riepilogo, backup), di /schedine e della conversazione.
// Ogni passo fa UN solo lavoro di I/O (10 ms di CPU sul piano gratuito) e lascia i dati al passo dopo in `dati:<giro>`.
// Mai Gemini: in prova i messaggi vanno alla chat dell'owner e cominciano con "[PROVA] " (modo.ts).
import { escapeMarkdown, rigaEDellaGiornata, type Cella } from "../calcolo";
import { leggiAmbiente } from "../sheets";
import { rilevaAnomalie, type PartitaAnomalie } from "./anomalie";
import { costruisciBackup, type FogliBackup } from "./backup";
import type { NomePasso } from "./coda";
import { transizione, type Esito, type PartitaFD } from "./conversazione";
import { giornataCorrente, partiteDelGiorno, partiteGiornataConOrario } from "./football";
import { leggiFogliBackupConToken, leggiFogliCalcoloConToken, leggiGiocateAB, leggiGiocateAG, type TokenGoogle } from "./google";
import { oggiRoma, leggiConsegne, programmaPromemoria, quandoPromemoriaGiornata, testiPromemoria } from "./promemoria";
import { decidiRiepilogo } from "./riepilogo";
import { leggiConsegneConOrari, testoSchedine } from "./schedine";
import { inviaDocumento, inviaMessaggio, inviaMessaggioSenzaFormato, modificaMessaggio } from "./telegram";
import type { Env } from "./index";
import { prefisso, tokenTelegramDi } from "./modo";

const CHIAVE_ANOMALIE = "ultime_anomalie_segnalate";
const CHIAVE_RIEPILOGO = "ultimo_riepilogo";

export const chiaveConversazione = (chat: number, utente: number): string => `conv:${chat}:${utente}`;

/** Quello che serve ai passi: il DO lo costruisce a ogni passo (adesso = istante di inizio). */
export interface Contesto {
  env: Env;
  storage: DurableObjectStorage;
  adesso: number;
  token(): Promise<TokenGoogle>;
  /** Token con scope di scrittura: serve solo alle catene che scrivono sulla COPIA (ombra, importa). */
  tokenScrittura(): Promise<TokenGoogle>;
  accoda(passo: NomePasso, argomenti: Record<string, unknown>, quando?: number): Promise<unknown>;
}
type Argomenti = Record<string, unknown>;

/**
 * Dopo una schedina scritta (importazione o foto): ricalcolo dei punteggi e pubblicazione SUBITO, come ricalcola_dopo_salvataggio e
 * programma_pubblicazione del bot Python. Senza questa, lo snapshot aspettava il prossimo slot dei 15 minuti (G14: online alle 20:48
 * invece che alle 20:45). R37: mai far fallire la scrittura per questo; senza KV_BOT niente da pubblicare.
 */
export async function accodaRicalcoloEPubblicazione(c: Contesto, chat: unknown, giro: unknown, giornata: number): Promise<void> {
  try {
    await c.accoda("token", { chat, giro: `${giro}-ricalcolo`, catena: "ombra", giornata, automatico: true });
  } catch {
    console.error("accodaRicalcoloEPubblicazione: ricalcolo non accodato");
  }
  if (!c.env.KV_BOT) return;
  try {
    await c.accoda("token", { chat, giro: `${giro}-pubblica`, catena: "pubblica", automatico: true });
  } catch {
    console.error("accodaRicalcoloEPubblicazione: pubblicazione non accodata");
  }
}

const fetchDelMomento: typeof fetch = (input, init) => fetch(input, init);

function tokenTelegram(c: Contesto): string {
  const t = tokenTelegramDi(c.env);
  if (!t) throw new Error("token Telegram mancante");
  return t;
}
const nonVuoto = (r: Cella[]): boolean => r.length > 0;
const dellaGiornata = (righe: Cella[][] | null, giornata: number): Cella[][] =>
  (righe ?? []).filter((r) => nonVuoto(r) && rigaEDellaGiornata(r[0], giornata));

async function datiDi<T>(c: Contesto, giro: unknown): Promise<T> {
  const d = await c.storage.get<T>(`dati:${giro}`);
  if (!d) throw new Error("dati della lettura assenti");
  return d;
}
const salva = (c: Contesto, giro: unknown, dati: object) => c.storage.put(`dati:${giro}`, { ...dati, salvato: c.adesso });

async function giornataOErrore(c: Contesto): Promise<number> {
  const n = await giornataCorrente(c.env.FOOTBALL_DATA_KEY, fetchDelMomento);
  if (n === null) throw new Error("giornata corrente non disponibile (Football-Data)");
  return n;
}

// --- Promemoria ---

interface DatiPromemoria { giornata: number; righe: Cella[][]; consegne: string[] | null }

const programma = async (c: Contesto, a: Argomenti) => {
  const data = oggiRoma(c.adesso);
  const partite = await partiteDelGiorno(c.env.FOOTBALL_DATA_KEY, data, fetchDelMomento);
  const p = programmaPromemoria(partite, c.adesso);
  if (!p) return;
  // Il promemoria e' per la prima partita di TUTTA la giornata, non di oggi: a giornata iniziata non si manda.
  const quandoMs = quandoPromemoriaGiornata(await partiteGiornataConOrario(c.env.FOOTBALL_DATA_KEY, p.giornata, fetchDelMomento));
  if (quandoMs === null || quandoMs <= c.adesso) return;
  // La voce resta in storage fino a `quandoMs`; `programmato` le da' 25 minuti di tolleranza invece di 10 (coda.ts).
  await c.accoda("token", { chat: a.chat, giro: `prom-${p.giornata}-${data}`, catena: "promemoria", giornata: p.giornata, automatico: true, programmato: true }, quandoMs);
};

const promemoriaGiocate = async (c: Contesto, a: Argomenti) => {
  const giornata = a.giornata as number;
  const token = await c.token();
  const righe = await leggiGiocateAB(leggiAmbiente(c.env).idFoglio, token.valore, fetchDelMomento);
  await salva(c, a.giro, { giornata, righe: dellaGiornata(righe, giornata), consegne: null } satisfies DatiPromemoria);
};

const promemoriaConsegne = async (c: Contesto, a: Argomenti) => {
  const d = await datiDi<DatiPromemoria>(c, a.giro);
  await salva(c, a.giro, { ...d, consegne: await leggiConsegne(c.env.SITO, d.giornata) });
};

const promemoriaInvio = async (c: Contesto, a: Argomenti) => {
  const d = await datiDi<DatiPromemoria>(c, a.giro);
  await c.storage.delete(`dati:${a.giro}`);
  const t = testiPromemoria(d.giornata, d.righe, d.consegne);
  const token = tokenTelegram(c);
  const chat = a.chat as number;
  await inviaMessaggio(token, chat, prefisso() + t.messaggio, fetchDelMomento);
  if (t.sollecito) await inviaMessaggioSenzaFormato(token, chat, prefisso() + t.sollecito, fetchDelMomento);
};

// --- Anomalie ---

interface DatiAnomalie { giornata: number; partite: PartitaAnomalie[]; righe: Cella[][] }

const anomaliePartite = async (c: Contesto, a: Argomenti) => {
  const giornata = await giornataOErrore(c);
  const partite = await partiteGiornataConOrario(c.env.FOOTBALL_DATA_KEY, giornata, fetchDelMomento);
  await salva(c, a.giro, { giornata, partite, righe: [] });
};

const anomalieGiocate = async (c: Contesto, a: Argomenti) => {
  const d = await datiDi<DatiAnomalie>(c, a.giro);
  const token = await c.token();
  const righe = await leggiGiocateAG(leggiAmbiente(c.env).idFoglio, token.valore, fetchDelMomento);
  await salva(c, a.giro, { ...d, righe: dellaGiornata(righe, d.giornata) });
};

const anomalieInvio = async (c: Contesto, a: Argomenti) => {
  const d = await datiDi<DatiAnomalie>(c, a.giro);
  await c.storage.delete(`dati:${a.giro}`);
  const segnalate = (await c.storage.get<string[]>(CHIAVE_ANOMALIE)) ?? [];
  const e = rilevaAnomalie(d.giornata, d.partite, d.righe, c.adesso, segnalate);
  if (e.messaggio === null) return;
  await inviaMessaggio(tokenTelegram(c), a.chat as number, prefisso() + e.messaggio, fetchDelMomento);
  await c.storage.put(CHIAVE_ANOMALIE, e.insieme); // dopo l'invio: se questo fallisce l'avviso si ripete al giro dopo
};

// --- Riepilogo ---

interface DatiRiepilogo { giornata: number; righeGiocate: Cella[][]; righeClassifica: Cella[][] | null; righeCassa: Cella[][] | null }

const riepilogoLeggi = async (c: Contesto, a: Argomenti) => {
  const giornata = await giornataOErrore(c);
  const token = await c.token();
  const fogli = await leggiFogliCalcoloConToken(leggiAmbiente(c.env).idFoglio, token.valore, fetchDelMomento);
  await salva(c, a.giro, { giornata, righeGiocate: dellaGiornata(fogli.righeGiocate, giornata), righeClassifica: fogli.righeClassifica, righeCassa: fogli.righeCassa });
};

const riepilogoInvio = async (c: Contesto, a: Argomenti) => {
  const d = await datiDi<DatiRiepilogo & { salvato: number }>(c, a.giro);
  await c.storage.delete(`dati:${a.giro}`);
  const ultimo = (await c.storage.get<string | number>(CHIAVE_RIEPILOGO)) ?? null;
  const e = decidiRiepilogo({ ...d, ultimoInviato: ultimo, forza: a.forza === true });
  const token = tokenTelegram(c);
  const chat = a.chat as number;
  if (e.invia) {
    await inviaMessaggioSenzaFormato(token, chat, prefisso() + e.testo, fetchDelMomento);
    await c.storage.put(CHIAVE_RIEPILOGO, d.giornata);
  } else if (a.automatico !== true && e.messaggio) {
    await inviaMessaggioSenzaFormato(token, chat, prefisso() + e.messaggio, fetchDelMomento); // il job schedulato tace
  }
};

// --- Backup ---

const backupLeggi = async (c: Contesto, a: Argomenti) => {
  const token = await c.token();
  await salva(c, a.giro, await leggiFogliBackupConToken(leggiAmbiente(c.env).idFoglio, token.valore, fetchDelMomento));
};

const backupInvio = async (c: Contesto, a: Argomenti) => {
  const { salvato: _salvato, ...fogli } = await datiDi<FogliBackup & { salvato: number }>(c, a.giro);
  await c.storage.delete(`dati:${a.giro}`);
  const b = costruisciBackup(fogli, c.adesso);
  await inviaDocumento(tokenTelegram(c), a.chat as number, b.nomeFile, b.contenuto, prefisso() + b.didascalia, fetchDelMomento);
};

// --- /schedine ---

const schedine = async (c: Contesto, a: Argomenti) => {
  const giornata = typeof a.giornata === "number" ? a.giornata : await giornataOErrore(c);
  const esito = await leggiConsegneConOrari(c.env.SITO, giornata);
  await inviaMessaggioSenzaFormato(tokenTelegram(c), a.chat as number, prefisso() + testoSchedine(giornata, esito), fetchDelMomento);
};

// --- Conversazione ---

/** Salva (o cancella) lo stato della conversazione, manda le risposte e avvia quello che la transizione chiede (`serve`). */
export async function applicaEsito(c: Contesto, chat: number, utente: number, idMessaggio: number | undefined, giro: number | string, esito: Esito, nome?: string): Promise<void> {
  const chiave = chiaveConversazione(chat, utente);
  if (esito.stato) await c.storage.put(chiave, esito.stato);
  else await c.storage.delete(chiave);
  // Prima si accoda, poi si risponde: se l'invio lancia, la voce c'e' lo stesso (altrimenti la conversazione resterebbe in attesa 24 h).
  const s = esito.serve;
  if (s?.tipo === "partite") await c.accoda("partite", { chat, utente, giro, catena: "partite", giornata: s.giornata, idMessaggio });
  else if (s?.tipo === "confronto") await c.accoda("token", { chat, giro, catena: "confronto", giornata: s.giornata });
  else if (s?.tipo === "manuale") {
    const { tipo: _tipo, giornata, ...risultato } = s;
    await c.accoda("token-scrittura", { chat, utente, giro, catena: "manuale", giornata, risultato, nome });
  } else if (s?.tipo === "foto") await c.accoda("token-scrittura", { chat, utente, giro, catena: "foto", giornata: s.giornata, giocatore: s.giocatore, file_id: s.file_id, idMessaggio });
  else if (s?.tipo === "foto-salva") await c.accoda("token-scrittura", { chat, utente, giro, catena: "foto-salva", giornata: s.giornata, giocatore: s.giocatore, lettura: s.lettura, idMessaggio });
  const token = tokenTelegram(c);
  for (const r of esito.risposte) {
    if (r.modifica && typeof idMessaggio === "number") await modificaMessaggio(token, chat, idMessaggio, r.testo, fetchDelMomento, r.tastiera);
    else await inviaMessaggio(token, chat, r.testo, fetchDelMomento, r.tastiera);
  }
}

const squadraFD = (s: { name?: unknown; shortName?: unknown } | undefined): PartitaFD["homeTeam"] => ({
  name: typeof s?.name === "string" ? s.name : undefined, shortName: typeof s?.shortName === "string" ? s.shortName : undefined,
});

/** Passo `partite`: scarica le partite (null se Football-Data non risponde) e fa avanzare la conversazione in attesa. */
const partite = async (c: Contesto, a: Argomenti) => {
  const { chat, utente, giro, giornata, idMessaggio } = a as { chat: number; utente: number; giro: number | string; giornata: number; idMessaggio?: number };
  let elenco: PartitaFD[] | null = null;
  try {
    const p = await partiteGiornataConOrario(c.env.FOOTBALL_DATA_KEY, giornata, fetchDelMomento);
    elenco = p.map((m) => ({ utcDate: typeof m.utcDate === "string" ? m.utcDate : undefined, homeTeam: squadraFD(m.homeTeam), awayTeam: squadraFD(m.awayTeam) }));
  } catch (e) {
    console.error(`BotDO: partite non scaricate (${e instanceof Error ? e.name : "errore"})`);
  }
  const stato = (await c.storage.get<Parameters<typeof transizione>[0]>(chiaveConversazione(chat, utente))) ?? null;
  // Dati in ritardo: nel frattempo l'owner ha aperto la stessa scelta per un'altra giornata. Si scartano (la voce nuova ha i suoi).
  if (stato?.attesa && stato.giornata !== String(giornata)) return;
  await applicaEsito(c, chat, utente, idMessaggio, giro, transizione(stato, { tipo: "dati", partite: elenco }, c.adesso));
};

const PASSI: Partial<Record<NomePasso, (c: Contesto, a: Argomenti) => Promise<void>>> = {
  programma, "promemoria-giocate": promemoriaGiocate, "promemoria-consegne": promemoriaConsegne, "promemoria-invio": promemoriaInvio,
  "anomalie-partite": anomaliePartite, "anomalie-giocate": anomalieGiocate, "anomalie-invio": anomalieInvio,
  "riepilogo-leggi": riepilogoLeggi, "riepilogo-invio": riepilogoInvio, "backup-leggi": backupLeggi, "backup-invio": backupInvio,
  partite, schedine,
};

/** Esegue un passo dei lavori; un nome sconosciuto e' un errore (il passo non si perde in silenzio). */
export async function eseguiPassoLavoro(c: Contesto, passo: NomePasso, argomenti: Argomenti): Promise<void> {
  const f = PASSI[passo];
  if (!f) throw new Error(`passo sconosciuto: ${passo}`);
  await f(c, argomenti);
}

/** Testo d'errore per l'owner, per catena. `escapeMarkdown` sul messaggio: viene da fuori (R14). */
export function testoErrore(catena: string, messaggio: string, extra: { giornata?: number; automatico?: boolean }): string {
  const m = escapeMarkdown(messaggio);
  if (catena === "backup") return `${prefisso()}⚠️ Backup fallito: ${m}`;
  const cosa: Record<string, string> = {
    giornata: "aggiornamento automatico (giornata corrente)",
    confronto: `${extra.automatico ? "aggiornamento automatico" : "confronto"} della Giornata ${extra.giornata}`,
    status: "controllo dello status", programma: "controllo del promemoria", promemoria: "promemoria delle schedine",
    anomalie: "controllo delle anomalie", riepilogo: "riepilogo", schedine: "comando /schedine",
    partite: "passo della conversazione (conversazione annullata, scrivi /start)",
    foto: "controllo e lettura delle foto", "foto-salva": "salvataggio della schedina", pubblica: "pubblicazione dello snapshot", importa: "importazione delle schedine del sito", manuale: "inserimento del risultato a mano", correggi: "correzione della schedina",
  };
  const vecchie = catena === "status" || catena === "confronto" || catena === "giornata";
  return `${extra.automatico || !vecchie ? prefisso() : ""}❌ Errore durante il ${cosa[catena] ?? catena}: ${m}`;
}
