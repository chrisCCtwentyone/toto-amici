// Lettura delle foto di una schedina con Gemini (tappa 5). Rifa esegui_conferma / esegui_salvataggio_ia di bot_telegram.py.
// Due catene (coda.ts), tutto sulla COPIA del foglio (`idCopiaSicuro`) finche' il bot non e' in modo vero:
//   foto:       token-scrittura -> controllo (doppione?) -> partite -> leggi (UNA foto per passo, si riaccoda) -> invio (riepilogo + bottoni)
//   foto-salva: token-scrittura -> scrivi (rilettura + append nello stesso passo: il lock, R19) -> fine (esito + ricalcolo)
// Il base64 della foto non si salva mai nello storage: ogni passo scarica, codifica e chiama Gemini, poi tiene solo il risultato piccolo.
// La lettura vera la fa foto.ts del sito (stessi modelli, stesso prompt, stessi filtri: R16/R17).
import type { Cella } from "../calcolo";
import { leggiConGemini, type Lettura, type RigaLetta } from "../foto";
import { LIMITI, SOGLIA_QUOTA_ALTA, TIPI, tipoDi, type Consegna, type GiornataAperta, type PartitaAperta } from "../schedina";
import type { LetturaSalvata } from "./conversazione";
import { partiteStagione } from "./football";
import { leggiGiocateAB, leggiGiocateAH } from "./google";
import { righeDaConsegna, righeSchedinaEsistente } from "./importazione";
import { prefisso, tokenTelegramDi } from "./modo";
import { chiaveConversazione, type Contesto } from "./passi-lavori";
import { appendGiocateSuCopia, idCopiaSicuro } from "./scrittura";
import { inviaMessaggioSenzaFormato, modificaMessaggioSenzaFormato, scaricaFile, type Tastiera } from "./telegram";

type Argomenti = Record<string, unknown>;
const fetchDelMomento: typeof fetch = (input, init) => fetch(input, init);
const messaggioDi = (e: unknown): string => (e instanceof Error ? e.message : "errore");

export const TESTO_SALVATA = "✅ Schedina salvata definitivamente nel Database!";
export const TESTO_ANNULLATA_LETTURA = "❌ Salvataggio annullato. Carica foto più chiare o correggi a mano.";
export const TESTO_SENZA_CHIAVE = "❌ Il bot nuovo non ha ancora la chiave Gemini: non posso leggere le foto. Avvisa chi gestisce il bot.";
const TESTO_QUOTA = "⏳ Quota Gemini esaurita sulla chiave (limite gratuito di Google).\n\nNon è un problema del bot né delle tue foto. Se è il limite giornaliero può servire molto di più (si azzera col nuovo giorno di Google).\n\nRiprova più tardi con /start.";
const TESTO_SOVRACCARICO = "⏳ Gemini è sovraccarico in questo momento.\n\nHo provato tutti i modelli disponibili, sono tutti congestionati lato Google — non è un problema del bot né delle tue foto.\n\nRiprova tra qualche minuto con /start: di solito rientra da solo.";
const TESTO_NESSUN_EVENTO = "❌ Lettura non riuscita: nessun evento riconosciuto.\n\nLe foto sono arrivate e l'IA ha risposto, ma non ho trovato nessun pronostico. Di solito succede se la schermata è tagliata, molto sfocata o mostra solo il riepilogo finale.\n\nRiprova con /start allegando la schermata che elenca gli eventi.";

interface Dati {
  giornata: number;
  giocatore: string;
  partite: PartitaAperta[];
  /** Indice della prossima foto da leggere. */
  indice: number;
  righe: RigaLetta[];
  vincita: number | null;
  /** Foto lette con successo / foto che hanno dato solo errore (quota, sovraccarico, foto illeggibile). */
  lette: number;
  fallite: number;
  quota: boolean;
  avvisi: string[];
  /** Esito gia' deciso (niente chiave, doppione): salta i passi in mezzo, resta solo l'invio. */
  fine?: boolean;
  messaggio?: string;
}

async function datiDi(c: Contesto, giro: unknown): Promise<Dati> {
  const d = await c.storage.get<Dati>(`dati:${giro}`);
  if (!d) throw new Error("dati della lettura assenti");
  return d;
}
const salva = (c: Contesto, giro: unknown, dati: Dati) => c.storage.put(`dati:${giro}`, { ...dati, salvato: c.adesso });

/** La foto in base64 a blocchi: String.fromCharCode con un solo array enorme sfora lo stack. */
export function inBase64(byte: Uint8Array): string {
  let s = "";
  for (let i = 0; i < byte.length; i += 0x8000) s += String.fromCharCode(...byte.subarray(i, i + 0x8000));
  return btoa(s);
}

const testoDoppione = (giocatore: string, giornata: number, righe: number[], passo: "leggi" | "salva"): string =>
  `⚠️ Schedina già presente\n\n${giocatore.toUpperCase()} ha già ${righe.length} righe per la Giornata ${giornata} (righe ${righe[0]}-${righe[righe.length - 1]} del foglio Giocate).\n\n` +
  (passo === "leggi"
    ? "Non ho letto le foto e non ho salvato niente. Se questa è la versione giusta, cancella prima quelle righe dal foglio e ricarica."
    : "Non ho salvato niente. Se questa è la versione giusta, cancella prima quelle righe dal foglio e ricarica la foto.");

// --- Passo 1: controllo anticipato dei doppioni (come il Python, prima di spendere quota Gemini) ---

export async function fotoControllo(c: Contesto, a: Argomenti): Promise<void> {
  const giornata = Number(a.giornata);
  const giocatore = String(a.giocatore);
  const base: Dati = { giornata, giocatore, partite: [], indice: 0, righe: [], vincita: null, lette: 0, fallite: 0, quota: false, avvisi: [] };
  if (!c.env.GEMINI_API_KEY) return salva(c, a.giro, { ...base, fine: true, messaggio: TESTO_SENZA_CHIAVE });
  let foglio: Cella[][] = [];
  try {
    foglio = await leggiGiocateAB(idCopiaSicuro(c.env), (await c.tokenScrittura()).valore, fetchDelMomento);
  } catch (e) {
    console.error(`passi-foto: controllo doppioni non riuscito (${messaggioDi(e)})`); // Sheets non risponde: si procede (R19)
  }
  const esistenti = righeSchedinaEsistente(foglio, giocatore, giornata);
  if (esistenti.length) return salva(c, a.giro, { ...base, fine: true, messaggio: testoDoppione(giocatore, giornata, esistenti, "leggi") });
  await salva(c, a.giro, base);
}

// --- Passo 2: le partite della giornata (servono a Gemini per riconoscere gli eventi) ---

const nomeSquadra = (s: unknown): string => {
  const t = s as { shortName?: unknown; name?: unknown } | undefined;
  return (typeof t?.shortName === "string" && t.shortName) || (typeof t?.name === "string" && t.name) || "?";
};

export async function fotoPartite(c: Contesto, a: Argomenti): Promise<void> {
  const d = await datiDi(c, a.giro);
  if (d.fine) return;
  const tutte = await partiteStagione(c.env.FOOTBALL_DATA_KEY, fetchDelMomento);
  const partite = tutte
    .filter((m) => m.matchday === d.giornata && typeof m.id === "number")
    .sort((x, y) => String(x.utcDate ?? "").localeCompare(String(y.utcDate ?? "")))
    .map((m) => ({ id: m.id as number, casa: nomeSquadra(m.homeTeam), ospite: nomeSquadra(m.awayTeam), inizio_il: typeof m.utcDate === "string" ? m.utcDate : "" }));
  if (!partite.length) throw new Error(`partite della Giornata ${d.giornata} non trovate (Football-Data)`);
  await salva(c, a.giro, { ...d, partite });
}

// --- Passo 3: una foto per passo ---

/** Aggiunge la lettura di una foto alle precedenti: per partita vale la prima; due letture diverse della stessa partita si segnalano. */
export function unisciLettura(d: Pick<Dati, "righe" | "vincita" | "avvisi">, nuova: Lettura): Pick<Dati, "righe" | "vincita" | "avvisi"> {
  const righe = [...d.righe];
  const avvisi = [...d.avvisi, ...nuova.non_riconosciute];
  for (const r of nuova.righe) {
    const prima = righe.find((x) => x.partita_id === r.partita_id);
    if (!prima) righe.push(r);
    else if (prima.pronostico !== r.pronostico || prima.quota !== r.quota) avvisi.push(`Partita ${r.partita_id}: le foto dicono cose diverse (${prima.pronostico} @${prima.quota} / ${r.pronostico} @${r.quota}), tengo la prima`);
  }
  return { righe, vincita: d.vincita ?? nuova.vincita, avvisi };
}

const apertaDi = (d: Dati): GiornataAperta => ({ giornata: d.giornata, scadenza_il: "", partite: d.partite, giocatori: [] });

/** Ritorna "ripeti" quando ci sono altre foto: il passo si riaccoda da solo e la catena non avanza (do.ts). */
export async function fotoLeggi(c: Contesto, a: Argomenti): Promise<"ripeti" | void> {
  const d = await datiDi(c, a.giro);
  if (d.fine) return;
  const fileId = (a.file_id as string[])[d.indice];
  if (typeof fileId !== "string") throw new Error("nessuna foto da leggere");
  const token = tokenTelegramDi(c.env);
  if (!token) throw new Error("token Telegram mancante");
  let nuovo: Dati;
  try {
    const esito = await leggiConGemini(inBase64(await scaricaFile(token, fileId, fetchDelMomento)), apertaDi(d), c.env.GEMINI_API_KEY ?? "");
    nuovo = esito.ok
      ? { ...d, ...unisciLettura(d, esito.lettura), lette: d.lette + 1 }
      : esito.vuota && !esito.quota
        ? { ...d, lette: d.lette + 1 } // l'IA ha risposto ma senza eventi: e' la foto, non il servizio (R16)
        : { ...d, fallite: d.fallite + 1, quota: d.quota || esito.quota };
  } catch (e) {
    console.error(`passi-foto: foto ${d.indice + 1} non letta (${messaggioDi(e)})`);
    nuovo = { ...d, fallite: d.fallite + 1 };
  }
  nuovo = { ...nuovo, indice: d.indice + 1 };
  await salva(c, a.giro, nuovo);
  if (nuovo.indice >= (a.file_id as string[]).length) return;
  await c.accoda("foto-leggi", a);
  return "ripeti";
}

// --- Passo 4: il riepilogo con i bottoni (o il perche' non si e' letto niente) ---

const MAX_AVVISI = 6;

/** Il riepilogo in testo semplice (R14: i nomi e i pronostici vengono dall'IA). */
export function testoRiepilogo(d: Pick<Dati, "vincita" | "avvisi" | "lette" | "fallite"> & LetturaSalvata, nFoto: number): string {
  let t = `🤖 Lettura IA Completata!\n\n💰 Vincita Potenziale: ${d.vincita === null ? "0" : String(d.vincita).replace(".", ",")} €\n`;
  const avvisi: string[] = [];
  if (!d.vincita) avvisi.push("⚠️ Vincita potenziale non rilevata — foto sfocata?");
  if (d.fallite) avvisi.push(`⚠️ ${d.lette} foto lette su ${nFoto}: le altre non si sono lette, controlla che non manchi niente`);
  for (const categoria of TIPI) {
    const evs = d.righe.filter((r) => tipoDi(r.pronostico) === categoria);
    const limite = LIMITI[categoria];
    if (evs.length) {
      t += `\n📌 ${categoria} (${evs.length}/${limite}):\n`;
      for (const r of evs) t += `- ${r.partita} -> ${r.pronostico} (@${String(r.quota).replace(".", ",")})\n`;
    }
    if (evs.length > limite) avvisi.push(`⚠️ ${categoria}: trovati ${evs.length} eventi su ${limite} consentiti — ${evs.length - limite} verranno annullati`);
    else if (evs.length < limite) avvisi.push(`⚠️ ${categoria}: trovati solo ${evs.length} su ${limite} previsti — potrebbe mancare qualcosa`);
  }
  if (d.righe.length < 10) avvisi.push(`⚠️ Trovati solo ${d.righe.length} eventi su 10 totali previsti`);
  for (const x of d.avvisi.slice(0, MAX_AVVISI)) avvisi.push(`⚠️ ${x}`);
  if (avvisi.length) t += `\n🚨 ATTENZIONE:\n${avvisi.join("\n")}\n`;
  return t;
}

const TASTIERA_CONFERMA: Tastiera = [
  [{ text: "✅ Conferma e Salva su Sheets", callback_data: "salva_ia_si" }],
  [{ text: "❌ Annulla (Lettura Errata)", callback_data: "salva_ia_no" }],
];

/** Il messaggio che sostituisce «L'IA sta analizzando»; se non si sa quale (testo normale) ne manda uno nuovo. */
async function mostra(c: Contesto, a: Argomenti, testo: string, tastiera?: Tastiera): Promise<void> {
  const token = tokenTelegramDi(c.env);
  if (!token) throw new Error("token Telegram mancante");
  const chat = a.chat as number;
  if (typeof a.idMessaggio === "number") await modificaMessaggioSenzaFormato(token, chat, a.idMessaggio, prefisso() + testo, fetchDelMomento, tastiera);
  else await inviaMessaggioSenzaFormato(token, chat, prefisso() + testo, fetchDelMomento, tastiera);
}

export async function fotoInvio(c: Contesto, a: Argomenti): Promise<void> {
  const d = await datiDi(c, a.giro);
  await c.storage.delete(`dati:${a.giro}`);
  if (d.messaggio) return mostra(c, a, d.messaggio);
  if (!d.righe.length) {
    // Come il Python: la quota e' un'altra cosa dal sovraccarico; se l'IA ha risposto ma senza eventi, e' la foto.
    return mostra(c, a, d.lette === 0 ? (d.quota ? TESTO_QUOTA : TESTO_SOVRACCARICO) : TESTO_NESSUN_EVENTO);
  }
  // Prima lo stato, poi i bottoni: un clic non puo' arrivare prima che il bot sappia cosa salvare.
  const lettura: LetturaSalvata = {
    righe: d.righe.map((r) => ({ ...r, partita: nomePartita(d.partite, r.partita_id) })), vincita: d.vincita,
  };
  await c.storage.put(chiaveConversazione(a.chat as number, a.utente as number), {
    stato: "CONFERMA_LETTURA", giornata: String(d.giornata), giocatore: d.giocatore, file_id: [], lettura, aggiornato_il: c.adesso,
  });
  await mostra(c, a, testoRiepilogo({ ...d, ...lettura }, (a.file_id as string[]).length), TASTIERA_CONFERMA);
}

const nomePartita = (partite: readonly PartitaAperta[], id: number): string => {
  const p = partite.find((x) => x.id === id);
  return p ? `${p.casa}-${p.ospite}` : String(id);
};

// --- Catena foto-salva ---

type EsitoSalvataggio = { tipo: "ok" } | { tipo: "presente"; righe: number[] } | { tipo: "errore"; messaggio: string };

/** Rilettura di Giocate + controllo + append nello STESSO passo: il DO fa un passo alla volta, e' il lock di salvataggio (R19). */
export async function fotoScrivi(c: Contesto, a: Argomenti): Promise<void> {
  const giornata = Number(a.giornata);
  const giocatore = String(a.giocatore);
  const lettura = a.lettura as LetturaSalvata;
  let esito: EsitoSalvataggio;
  try {
    const id = idCopiaSicuro(c.env);
    const token = (await c.tokenScrittura()).valore;
    const esistenti = righeSchedinaEsistente(await leggiGiocateAH(id, token, fetchDelMomento), giocatore, giornata);
    if (esistenti.length) esito = { tipo: "presente", righe: esistenti };
    else {
      const consegna: Consegna = {
        giocatore, giornata, vincita: lettura.vincita ?? 0, consegnata_il: new Date(c.adesso).toISOString(),
        righe: lettura.righe.map((r) => ({ partita_id: r.partita_id, pronostico: r.pronostico, quota: r.quota, quota_alta: r.quota >= SOGLIA_QUOTA_ALTA, partita: r.partita })),
      };
      await appendGiocateSuCopia(id, righeDaConsegna(consegna), token, fetchDelMomento);
      esito = { tipo: "ok" };
    }
  } catch (e) {
    esito = { tipo: "errore", messaggio: messaggioDi(e) };
  }
  await c.storage.put(`dati:${a.giro}`, { ...esito, salvato: c.adesso });
}

export async function fotoFine(c: Contesto, a: Argomenti): Promise<void> {
  const esito = await c.storage.get<EsitoSalvataggio>(`dati:${a.giro}`);
  if (!esito) throw new Error("esito del salvataggio assente");
  await c.storage.delete(`dati:${a.giro}`);
  if (esito.tipo === "ok") {
    // Come programma_pubblicazione/ricalcola_dopo_salvataggio: una schedina su partite gia' giocate resterebbe a 0 punti. Mai far fallire il salvataggio (R37).
    try {
      await c.accoda("token", { chat: a.chat, giro: `${a.giro}-ricalcolo`, catena: "ombra", giornata: Number(a.giornata), automatico: true });
    } catch {
      console.error("fotoFine: ricalcolo dopo il salvataggio non accodato");
    }
  }
  await mostra(c, a, esito.tipo === "ok" ? TESTO_SALVATA
    : esito.tipo === "presente" ? testoDoppione(String(a.giocatore), Number(a.giornata), esito.righe, "salva")
    : `❌ Errore durante la scrittura: ${esito.messaggio}`);
}

/** I passi delle due catene, per nome (do.ts li smista). */
export const PASSI_FOTO = {
  "foto-controllo": fotoControllo, "foto-partite": fotoPartite, "foto-leggi": fotoLeggi, "foto-invio": fotoInvio,
  "foto-scrivi": fotoScrivi, "foto-fine": fotoFine,
} as const;
