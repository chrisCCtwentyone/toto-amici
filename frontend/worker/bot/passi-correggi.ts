// /correggi del bot nuovo (tappa 5): i passi. Rifanno esegui_correggi di bot_telegram.py; la logica pura sta in correggi.ts.
// Un passo = un solo I/O (10 ms di CPU): token-scrittura -> scelta (Football-Data) -> leggi (KV) -> applica (Giocate) -> salva (foglio + KV) -> invio.
// R38: solo giornate CHIUSE; se la schedina e' gia' nel foglio si cambia solo la quota esatta (cella F della COPIA, in prova).
// R18: l'azione si traccia per gli altri admin. R19: lettura di Giocate e scrittura della quota sono passi consecutivi del DO, che ne esegue uno alla volta.
import { escapeMarkdown, type Partita } from "../calcolo";
import type { Consegna } from "../schedina";
import { leggiAdminIds, tracciaAzione } from "./admins";
import {
  applicaCorrezione, conRegistroCorrezione, DURATA_CONSEGNA_S, eCorrezioneQuotaEsatta, ErroreCorreggi, ISTRUZIONI_CORREGGI, quotaDaScrivere,
  rigaFoglioDellaPartita, testoConsegna,
} from "./correggi";
import { partiteStagione } from "./football";
import { scadenzeSchedine } from "./giornata-aperta";
import { leggiGiocateAH } from "./google";
import { righeSchedinaEsistente } from "./importazione";
import { kvDiProvaSicuro } from "./kv";
import { prefisso, tokenTelegramDi } from "./modo";
import type { Contesto } from "./passi-lavori";
import { leggiConsegneComplete } from "./schedine";
import { idCopiaSicuro, scriviQuotaSuCopia } from "./scrittura";
import { inviaMessaggioSenzaFormato } from "./telegram";

type Argomenti = Record<string, unknown>;
const fetchDelMomento: typeof fetch = (input, init) => fetch(input, init);
const messaggioDi = (e: unknown): string => (e instanceof Error ? e.message : "errore");

interface Dati {
  giornata: number;
  partite: Partita[];
  /** Decisa la risposta: i passi in mezzo non fanno niente, resta l'invio. */
  fine?: boolean;
  messaggi: string[];
  consegna?: Consegna;
  nuova?: Consegna;
  descrizione?: string;
  /** Numero di riga del foglio, solo per la correzione della quota di una schedina gia' nel foglio. */
  riga?: number;
  quota?: string;
  nelFoglio?: boolean;
  corretta?: boolean;
}

const chiaveConsegna = (giornata: number, nome: string): string => `consegna_G${giornata}_${nome}`;

async function datiDi(c: Contesto, giro: unknown): Promise<Dati> {
  const d = await c.storage.get<Dati>(`dati:${giro}`);
  if (!d) throw new Error("dati della lettura assenti");
  return d;
}
const salva = (c: Contesto, giro: unknown, dati: Dati) => c.storage.put(`dati:${giro}`, { ...dati, salvato: c.adesso });
const chiudi = (c: Contesto, giro: unknown, d: Dati, ...messaggi: string[]) => salva(c, giro, { ...d, fine: true, messaggi: [...d.messaggi, ...messaggi] });

/** Passo 1: quale giornata (l'ultima chiusa, o quella chiesta se e' chiusa). */
export async function correggiScelta(c: Contesto, a: Argomenti): Promise<void> {
  const vuoto: Dati = { giornata: 0, partite: [], messaggi: [] };
  let partite: Record<string, unknown>[];
  try {
    partite = await partiteStagione(c.env.FOOTBALL_DATA_KEY, fetchDelMomento);
  } catch (e) {
    await chiudi(c, a.giro, vuoto, `❌ Non riesco a leggere il calendario da Football-Data: ${messaggioDi(e)}`);
    return;
  }
  const chiuse = [...scadenzeSchedine(partite)].filter(([, scadenza]) => scadenza <= c.adesso).map(([n]) => n);
  const giornata = typeof a.giornata === "number" ? a.giornata : chiuse.length ? Math.max(...chiuse) : null;
  if (giornata === null) return void (await chiudi(c, a.giro, vuoto, "Nessuna giornata chiusa."));
  if (!chiuse.includes(giornata)) {
    return void (await chiudi(c, a.giro, { ...vuoto, giornata }, `🔒 La Giornata ${giornata} non e' ancora chiusa: le schedine restano segrete fino alla scadenza.`));
  }
  const ridotte = partite.filter((p) => p.matchday === giornata).map(({ id, homeTeam, awayTeam }) => ({ id, homeTeam, awayTeam })) as Partita[];
  await salva(c, a.giro, { ...vuoto, giornata, partite: ridotte });
}

/** Passo 2: la schedina del sito (KV; se manca, il sito: in prova il KV di prova non ha le schedine vere). */
export async function correggiLeggi(c: Contesto, a: Argomenti): Promise<void> {
  const d = await datiDi(c, a.giro);
  if (d.fine) return;
  const nome = String(a.giocatore);
  let consegna: Consegna | null = null;
  try {
    const grezzo = await (await kvDiProvaSicuro(c.env.KV_BOT)).get(chiaveConsegna(d.giornata, nome));
    consegna = grezzo ? (JSON.parse(grezzo) as Consegna) : ((await leggiConsegneComplete(c.env.SITO, d.giornata)) ?? []).find((s) => s.giocatore.toUpperCase() === nome) ?? null;
  } catch (e) {
    return void (await chiudi(c, a.giro, d, `❌ Non riesco a leggere la schedina: ${messaggioDi(e)}`));
  }
  if (!consegna) return void (await chiudi(c, a.giro, d, `Nessuna schedina dal sito per ${nome} in Giornata ${d.giornata}.`));
  if (!(a.args as string[]).length) return void (await chiudi(c, a.giro, d, `${testoConsegna(consegna)}\n\n${ISTRUZIONI_CORREGGI}`));
  await salva(c, a.giro, { ...d, consegna });
}

/** Passo 3: e' gia' nel foglio? Poi si applica la correzione (pura) e, per la quota, si trova la riga del foglio. */
export async function correggiApplica(c: Contesto, a: Argomenti): Promise<void> {
  const d = await datiDi(c, a.giro);
  if (d.fine) return;
  const nome = String(a.giocatore);
  const args = a.args as string[];
  let giocate;
  try {
    giocate = await leggiGiocateAH(idCopiaSicuro(c.env), (await c.tokenScrittura()).valore, fetchDelMomento);
  } catch (e) {
    return void (await chiudi(c, a.giro, d, `❌ Non riesco a controllare il foglio Google, riprova fra poco: ${messaggioDi(e)}`));
  }
  const righe = righeSchedinaEsistente(giocate, nome, d.giornata);
  const nelFoglio = righe.length > 0;
  if (nelFoglio && !eCorrezioneQuotaEsatta(args)) {
    return void (await chiudi(c, a.giro, d,
      `ℹ️ La schedina di ${nome} della Giornata ${d.giornata} e' gia' nel foglio Google (Giocate, righe ${righe[0]}-${righe[righe.length - 1]}): ` +
      `i punti si calcolano da li', quindi correggila direttamente nel foglio. ` +
      `Dal bot si puo' ancora cambiare la quota esatta: /correggi ${nome} G${d.giornata} <riga> quota <quota>`));
  }
  try {
    const { nuova, descrizione } = applicaCorrezione(d.consegna!, args);
    if (!nelFoglio) return void (await salva(c, a.giro, { ...d, nuova, descrizione, nelFoglio }));
    const indice = Number(args[0]);
    const riga = rigaFoglioDellaPartita(giocate, nome, d.giornata, d.consegna!.righe[indice - 1]!.partita_id, d.partite);
    await salva(c, a.giro, { ...d, nuova, descrizione, nelFoglio, riga, quota: quotaDaScrivere(nuova, indice) });
  } catch (e) {
    if (!(e instanceof ErroreCorreggi)) throw e;
    await chiudi(c, a.giro, d, nelFoglio ? `⚠️ Quota NON cambiata: ${e.message}` : `⚠️ ${e.message}`);
  }
}

/** Passo 4: la quota nel foglio (se serve), poi la schedina corretta sul KV. */
export async function correggiSalva(c: Contesto, a: Argomenti): Promise<void> {
  const d = await datiDi(c, a.giro);
  if (d.fine) return;
  let descrizione = d.descrizione!;
  if (d.riga !== undefined) {
    try {
      await scriviQuotaSuCopia(idCopiaSicuro(c.env), d.riga, d.quota!, (await c.tokenScrittura()).valore, fetchDelMomento);
    } catch (e) {
      return void (await chiudi(c, a.giro, d, `❌ Quota NON cambiata, il foglio Google non risponde: ${messaggioDi(e)}`));
    }
    descrizione += ` (foglio Giocate, riga ${d.riga})`;
  }
  const registrata = conRegistroCorrezione(d.nuova!, String(a.nome), descrizione, c.adesso);
  try {
    await (await kvDiProvaSicuro(c.env.KV_BOT)).put(chiaveConsegna(d.giornata, String(a.giocatore)), JSON.stringify(registrata), { expirationTtl: DURATA_CONSEGNA_S });
  } catch (e) {
    const m = d.nelFoglio
      ? `⚠️ Quota scritta nel foglio Giocate, ma la copia sul sito non si e' aggiornata (${messaggioDi(e)}): i punti sono giusti, il sito mostra ancora la quota vecchia.`
      : `❌ Correzione non salvata, riprova fra poco: ${messaggioDi(e)}`;
    return void (await salva(c, a.giro, { ...d, descrizione, fine: true, messaggi: [...d.messaggi, m] }));
  }
  await salva(c, a.giro, { ...d, descrizione, corretta: true, messaggi: [...d.messaggi, `✅ Corretto: ${descrizione}\n(sul sito entro qualche minuto)\n\n${testoConsegna(registrata)}`] });
}

/** Passo 5: i messaggi, la traccia per gli altri admin e (quota nel foglio) il ricalcolo dei punti. */
export async function correggiInvio(c: Contesto, a: Argomenti): Promise<void> {
  const d = await datiDi(c, a.giro);
  await c.storage.delete(`dati:${a.giro}`);
  const t = tokenTelegramDi(c.env);
  if (!t) throw new Error("token Telegram mancante");
  const chat = a.chat as number;
  const invia = (testo: string) => inviaMessaggioSenzaFormato(t, chat, prefisso() + testo, fetchDelMomento);
  for (const m of d.messaggi) await invia(m);
  if (d.corretta || d.riga !== undefined) {
    if (typeof a.utente === "number") {
      await tracciaAzione(t, leggiAdminIds(c.env.ADMIN_ID, c.env.ADMIN_IDS), { id: a.utente, nome: String(a.nome) },
        `ha corretto la schedina dal sito di ${escapeMarkdown(String(a.giocatore))} (Giornata ${d.giornata}): ${escapeMarkdown(d.descrizione ?? "")}`);
    }
  }
  if (!d.nelFoglio || d.riga === undefined) return;
  try {
    await c.accoda("token", { chat, giro: `${a.giro}-ricalcolo`, catena: "ombra", giornata: d.giornata, automatico: true });
    await invia(`🔄 Punti della Giornata ${d.giornata} ricalcolati con la nuova quota.`);
  } catch (e) {
    await invia(`⚠️ Quota scritta nel foglio, ma il ricalcolo non e' partito (${messaggioDi(e)}): rilancialo da Aggiorna Risultati.`);
  }
}

export const PASSI_CORREGGI = {
  "correggi-scelta": correggiScelta, "correggi-leggi": correggiLeggi, "correggi-applica": correggiApplica,
  "correggi-salva": correggiSalva, "correggi-invio": correggiInvio,
} as const;
