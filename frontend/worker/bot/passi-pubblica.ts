// Passi della pubblicazione dello snapshot (tappa 4, blocco 1) sul KV di PROVA. Un solo I/O per passo (10 ms di CPU):
//   pubblica-partite (Football-Data, con cache)  ->  pubblica-leggi (Sheets)  ->  pubblica-costruisci (CPU)  ->  pubblica-scrivi (KV).
// Rifa' pubblica_snapshot_bloccante di bot_telegram.py. R37: nessun errore di qui deve far fallire altro lavoro, e un snapshot non
// allineato NON porta il `segnale`. Il KV si tocca solo attraverso `kvDiProvaSicuro` (kv.ts): mai il KV vero del sito.
import type { Cella } from "../calcolo";
import { leggiAmbiente } from "../sheets";
import { partiteStagione } from "./football";
import { leggiFogliBackupConToken, leggiStatoAB } from "./google";
import { giaChiusaDaStato, giornataAperta } from "./giornata-aperta";
import { kvDiProvaSicuro } from "./kv";
import {
  CACHE_PARTITE_MAX_VECCHIA_MS, CACHE_PARTITE_MS, conteggioFallimenti, copiaUsabile, improntaAvvisi, testoAvvisiSnapshot, testoFallimenti,
  type EsitoPubblicazione,
} from "./pubblicazione";
import { costruisciSnapshotConAvvisi, costruisciSegnale, improntaSnapshot, serializzaSnapshot } from "./snapshot";
import { inviaMessaggio } from "./telegram";
import type { Contesto } from "./passi-lavori";
import { prefisso, tokenTelegramDi } from "./modo";

type Argomenti = Record<string, unknown>;
const fetchDelMomento: typeof fetch = (input, init) => fetch(input, init);

// Stato che sopravvive fra un giro e l'altro: nel DO, non in Sheets (il bot nuovo non scrive mai sul foglio vero).
const CHIAVE_PARTITE = "pub:partite";
const CHIAVE_IMPRONTA = "pub:impronta";
const CHIAVE_GENERATO_IL = "pub:generato_il";
const CHIAVE_AVVISI_VISTI = "pub:avvisi_visti";
const CHIAVE_FALLIMENTI = "pub:fallimenti";
const CHIAVE_ULTIMO_ESITO = "pub:ultimo_esito";
const CHIAVE_GIORNATA_APERTA = "pub:giornata_aperta";

/** Un valore in DO SQLite non supera ~2 MB: lo snapshot a 38 giornate ne fa 1,6, quindi si spezza (e si ricompone nel passo dopo). */
const DIMENSIONE_BLOCCO = 400_000;

interface CopiaPartite { quando: number; partite: Record<string, unknown>[] }
interface DatiLettura { giocate: Cella[][]; classifica: Cella[][]; cassa: Cella[][]; partite: Record<string, unknown>[]; giaChiusa?: number }
interface Costruito {
  stato: "ok" | "dati_illeggibili";
  avvisi: string[];
  errore: string | null;
  impronta: string | null;
  /** Va scritto lo snapshot (impronta cambiata, o /pubblica che forza)? Il segnale e' gia' costruito di conseguenza. */
  cambiato: boolean;
  generatoIl: string | null;
  segnale: string | null;
  blocchi: number;
  /** Corpo JSON della giornata aperta (null a stagione finita o senza orari): si scrive in KV se cambia o con /pubblica. */
  giornataAperta?: string | null;
}

const chiaveBlocco = (giro: unknown, i: number): string => `dati:${giro}:snap:${i}`;

// --- Passo 1: partite (cache di un'ora, copia di riserva fino a 6 ore) ---

export async function pubblicaPartite(c: Contesto, a: Argomenti): Promise<void> {
  const copia = await c.storage.get<CopiaPartite>(CHIAVE_PARTITE);
  let partite: Record<string, unknown>[];
  if (copia && copiaUsabile(copia.quando, c.adesso, CACHE_PARTITE_MS)) {
    partite = copia.partite;
  } else {
    try {
      partite = await partiteStagione(c.env.FOOTBALL_DATA_KEY, fetchDelMomento);
      await c.storage.put(CHIAVE_PARTITE, { quando: c.adesso, partite } satisfies CopiaPartite);
    } catch (e) {
      // Football-Data non risponde: si va avanti con la copia, ma non oltre 6 ore (poi l'errore e' vero).
      if (!copia || !copiaUsabile(copia.quando, c.adesso, CACHE_PARTITE_MAX_VECCHIA_MS)) throw e;
      console.error("BotDO: Football-Data non risponde, uso la copia delle partite");
      partite = copia.partite;
    }
  }
  await c.storage.put(`dati:${a.giro}`, { partite, salvato: c.adesso });
}

// --- Passo 2: fogli ---

export async function pubblicaLeggi(c: Contesto, a: Argomenti): Promise<void> {
  const prima = await c.storage.get<{ partite: Record<string, unknown>[] }>(`dati:${a.giro}`);
  if (!prima) throw new Error("dati delle partite assenti");
  const token = await c.token();
  const idFoglio = leggiAmbiente(c.env).idFoglio;
  const fogli = await leggiFogliBackupConToken(idFoglio, token.valore, fetchDelMomento);
  // Il foglio Stato dice quale giornata e' gia' chiusa (non si riapre nemmeno se la prima partita slitta): se non risponde, 0.
  const giaChiusa = giaChiusaDaStato(await leggiStatoAB(idFoglio, token.valore, fetchDelMomento));
  await c.storage.put(`dati:${a.giro}`, { ...fogli, partite: prima.partite, giaChiusa, salvato: c.adesso } satisfies DatiLettura & { salvato: number });
}

// --- Passo 3: costruzione (solo CPU) ---

export async function pubblicaCostruisci(c: Contesto, a: Argomenti): Promise<void> {
  const d = await c.storage.get<DatiLettura>(`dati:${a.giro}`);
  if (!d) throw new Error("dati della lettura assenti");
  let esito: Costruito;
  let testo = "";
  let aperta: string | null = null;
  try { aperta = giornataAperta(d.partite, c.adesso, d.giaChiusa ?? 0); } catch (e) { console.error("BotDO: giornata aperta non calcolata"); }
  try {
    const adesso = new Date(c.adesso);
    const { snapshot, avvisi } = costruisciSnapshotConAvvisi(d.classifica, d.cassa, d.giocate, d.partite, adesso);
    const impronta = await improntaSnapshot(snapshot);
    const cambiato = a.forza === true || impronta !== (await c.storage.get<string>(CHIAVE_IMPRONTA));
    // Il segnale riporta il generato_il dello snapshot GIA' pubblicato: se l'impronta e' uguale non e' quello appena costruito.
    const generatoIl = cambiato ? snapshot.generato_il : ((await c.storage.get<string>(CHIAVE_GENERATO_IL)) ?? snapshot.generato_il);
    if (cambiato) testo = serializzaSnapshot(snapshot);
    esito = {
      stato: "ok", avvisi, errore: null, impronta, cambiato, generatoIl,
      segnale: JSON.stringify(costruisciSegnale({ generato_il: generatoIl }, adesso, impronta)), blocchi: 0,
    };
  } catch (e) {
    // Come il ValueError del Python: dati che non si lasciano leggere. Niente e' pubblicato, ne' il segnale.
    esito = { stato: "dati_illeggibili", avvisi: [], errore: e instanceof Error ? e.message : "errore", impronta: null, cambiato: false, generatoIl: null, segnale: null, blocchi: 0 };
  }
  const blocchi: string[] = [];
  for (let i = 0; i < testo.length; i += DIMENSIONE_BLOCCO) blocchi.push(testo.slice(i, i + DIMENSIONE_BLOCCO));
  for (const [i, b] of blocchi.entries()) await c.storage.put(chiaveBlocco(a.giro, i), { testo: b, salvato: c.adesso });
  await c.storage.put(`dati:${a.giro}:esito`, { ...esito, blocchi: blocchi.length, giornataAperta: aperta, salvato: c.adesso });
  await c.storage.delete(`dati:${a.giro}`); // le tre letture non servono piu'
}

// --- Passo 4: scrittura sul KV di prova + avvisi ---

async function leggiBlocchi(c: Contesto, giro: unknown, n: number): Promise<string> {
  const parti: string[] = [];
  for (let i = 0; i < n; i++) {
    const b = await c.storage.get<{ testo: string }>(chiaveBlocco(giro, i));
    if (!b) throw new Error("snapshot costruito non trovato");
    parti.push(b.testo);
  }
  return parti.join("");
}

async function eliminaBlocchi(c: Contesto, giro: unknown, n: number): Promise<void> {
  if (n > 0) await c.storage.delete(Array.from({ length: n }, (_, i) => chiaveBlocco(giro, i)));
}

/** Avvisi dello snapshot: si mandano una volta sola per insieme di avvisi (impronta), e si dimenticano quando spariscono. */
async function segnalaAvvisi(c: Contesto, a: Argomenti, avvisi: readonly string[]): Promise<void> {
  const nuova = await improntaAvvisi(avvisi);
  const vista = (await c.storage.get<string>(CHIAVE_AVVISI_VISTI)) ?? "";
  if (!avvisi.length) {
    if (vista) await c.storage.delete(CHIAVE_AVVISI_VISTI);
    return;
  }
  if (nuova === vista) return;
  const token = tokenTelegramDi(c.env);
  if (!token) return;
  await inviaMessaggio(token, a.chat as number, prefisso() + testoAvvisiSnapshot(avvisi), fetchDelMomento);
  await c.storage.put(CHIAVE_AVVISI_VISTI, nuova); // dopo l'invio: se questo fallisce l'avviso si ripete al giro dopo
}

/** Giornata aperta sul KV di prova: solo se cambiata (o forzata). R37: non solleva mai, un errore e' solo loggato. */
async function pubblicaGiornataAperta(c: Contesto, a: Argomenti, corpo: string | null | undefined): Promise<void> {
  if (!corpo) return;
  try {
    if (a.forza !== true && corpo === (await c.storage.get<string>(CHIAVE_GIORNATA_APERTA))) return;
    await (await kvDiProvaSicuro(c.env.KV_BOT)).put("giornata_aperta", corpo);
    await c.storage.put(CHIAVE_GIORNATA_APERTA, corpo); // dopo la scrittura: se il KV rifiuta si riprova al giro dopo
  } catch (e) {
    console.error("BotDO: giornata aperta non pubblicata:", e instanceof Error ? e.message : "errore");
  }
}

export async function pubblicaScrivi(c: Contesto, a: Argomenti): Promise<void> {
  const e = await c.storage.get<Costruito>(`dati:${a.giro}:esito`);
  if (!e) throw new Error("esito della costruzione assente");
  try {
    if (e.stato === "dati_illeggibili") {
      // Niente snapshot, niente segnale: il sito continua a mostrare l'ultimo buono. Un solo avviso finche' il problema non cambia.
      const avviso = `Snapshot NON pubblicato, dati illeggibili: ${e.errore ?? "errore"}`;
      await segnalaAvvisi(c, a, [avviso]);
      await pubblicaGiornataAperta(c, a, e.giornataAperta); // non dipende dallo snapshot
      await registraEsito(c, { stato: "dati_illeggibili", byte: 0, avvisi: [avviso], errore: e.errore }, a);
      return;
    }
    const kv = await kvDiProvaSicuro(c.env.KV_BOT);
    if (e.segnale === null) throw new Error("segnale non costruito");
    let byte = 0;
    if (e.cambiato) {
      const testo = await leggiBlocchi(c, a.giro, e.blocchi);
      byte = new TextEncoder().encode(testo).length;
      await kv.put("snapshot", testo);
      // Solo dopo la scrittura riuscita: se il KV rifiuta, l'impronta vecchia fa riprovare al giro dopo.
      await c.storage.put(CHIAVE_IMPRONTA, e.impronta);
      await c.storage.put(CHIAVE_GENERATO_IL, e.generatoIl);
    }
    // Il segnale va DOPO lo snapshot (il sito riscarica lo snapshot quando il segnale annuncia un'impronta nuova) e a ogni giro.
    await kv.put("segnale", e.segnale);
    await pubblicaGiornataAperta(c, a, e.giornataAperta);
    await segnalaAvvisi(c, a, e.avvisi);
    await registraEsito(c, { stato: e.cambiato ? "pubblicato" : "invariato", byte, avvisi: e.avvisi, errore: null }, a);
  } finally {
    await eliminaBlocchi(c, a.giro, e.blocchi);
  }
}

async function registraEsito(c: Contesto, esito: EsitoPubblicazione, a: Argomenti): Promise<void> {
  await c.storage.put(CHIAVE_FALLIMENTI, 0);
  // Il testo di /pubblica si compone al momento: qui basta lo stato.
  await c.storage.put(CHIAVE_ULTIMO_ESITO, { ...esito, giro: a.giro, quando: c.adesso });
}

/** Un passo della catena e' fallito: conta il fallimento e avvisa solo al quarto di fila (lo fa il DO, che ha il chat e il token). */
export async function contaFallimento(c: Contesto, errore: string | null): Promise<{ avvisa: boolean; testo: string }> {
  const prima = (await c.storage.get<number>(CHIAVE_FALLIMENTI)) ?? 0;
  const { contatore, avvisa } = conteggioFallimenti(prima, errore);
  await c.storage.put(CHIAVE_FALLIMENTI, contatore);
  return { avvisa, testo: testoFallimenti(errore ?? "") };
}

export async function ultimoEsitoPubblicazione(c: Pick<Contesto, "storage">, giro: unknown): Promise<EsitoPubblicazione | null> {
  const e = await c.storage.get<EsitoPubblicazione & { giro: unknown }>(CHIAVE_ULTIMO_ESITO);
  return e && e.giro === giro ? e : null;
}
