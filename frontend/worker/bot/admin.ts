// Pagina admin del sito (tappa 4, blocco 3): sessione personale e controlli degli indirizzi /admin/*.
// Rifa' sessione_admin / correzione_dal_sito di bot_telegram.py. Regola R8: il Worker del sito e' solo un ponte, QUI decide il bot.
// In KV va solo l'impronta SHA-256 del codice con chi l'ha chiesto (TTL 12 ore): il codice sta solo nel link, mai in log o storage.
import type { KVMinimo } from "./kv";

export const URL_SITO = "https://toto-amici.totoamici.workers.dev";
export const DURATA_SESSIONE_ADMIN_S = 12 * 3600;
export const MAX_CODICI_SCONOSCIUTI_MINUTO = 20;
export const CODICE_ADMIN = /^[A-Za-z0-9_-]{30,64}$/;
const BEARER = /^Bearer ([A-Za-z0-9_-]{30,64})$/;
const FINESTRA_FRENO_MS = 60_000;

export interface Sessione {
  id: number;
  nome: string;
}
export interface RispostaAdmin {
  stato: number;
  corpo: Record<string, unknown>;
}

const hex = (b: ArrayBuffer): string => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

/** `admin_sessione_<sha256 del codice>`, uguale al Python. */
export async function chiaveSessioneAdmin(codice: string): Promise<string> {
  return "admin_sessione_" + hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codice)));
}

/** 24 byte casuali in base64url (192 bit, 32 caratteri), come secrets.token_urlsafe(24). */
export function nuovoCodiceAdmin(): string {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export const linkAdmin = (codice: string): string => `${URL_SITO}/#admin=${codice}`;

/** Il codice dentro «Bearer ...», o null se l'intestazione e' storta. */
export const codiceDaIntestazione = (autorizzazione: string | null | undefined): string | null =>
  BEARER.exec((autorizzazione ?? "").trim())?.[1] ?? null;

/** Come nome_attore del Python: nome completo, poi il nome, poi «Admin <id>». */
export function nomeAttore(da: { id: number; first_name?: string; last_name?: string }): string {
  const completo = [da.first_name, da.last_name].filter(Boolean).join(" ").trim();
  return completo || `Admin ${da.id}`;
}

/** Scrive la sessione nel KV con scadenza di 12 ore e torna il codice da mettere nel link. */
export async function creaSessioneAdmin(kv: KVMinimo, utente: Sessione, adessoMs: number): Promise<string> {
  const codice = nuovoCodiceAdmin();
  const corpo = JSON.stringify({ id: utente.id, nome: utente.nome, creata_il: new Date(adessoMs).toISOString().replace(/\.\d{3}Z$/, "Z") });
  await kv.put(await chiaveSessioneAdmin(codice), corpo, { expirationTtl: DURATA_SESSIONE_ADMIN_S });
  return codice;
}

/** Freno ai codici sconosciuti: conteggio GLOBALE e in memoria (le richieste vere arrivano tutte dallo stesso Worker). */
export class FrenoCodici {
  private istanti: number[] = [];
  private pulisci(adesso: number): void {
    this.istanti = this.istanti.filter((t) => adesso - t < FINESTRA_FRENO_MS);
  }
  troppi(adesso: number): boolean {
    this.pulisci(adesso);
    return this.istanti.length >= MAX_CODICI_SCONOSCIUTI_MINUTO;
  }
  segna(adesso: number): void {
    this.istanti.push(adesso);
  }
}

/** La sessione del codice, o null se manca, e' scaduta, e' malformata o chi l'ha chiesta non e' piu' admin. Un codice sconosciuto si segna sul freno. */
export async function sessioneAdmin(
  kv: KVMinimo, autorizzazione: string | null | undefined, eAdmin: (id: number) => boolean, freno: FrenoCodici, adessoMs: number,
): Promise<Sessione | null> {
  const codice = codiceDaIntestazione(autorizzazione);
  if (!codice) return null;
  const grezza = await kv.get(await chiaveSessioneAdmin(codice));
  if (!grezza) {
    freno.segna(adessoMs);
    return null;
  }
  try {
    const d = JSON.parse(grezza) as { id?: unknown; nome?: unknown };
    if (typeof d.id !== "number" || !Number.isSafeInteger(d.id) || !eAdmin(d.id)) return null;
    return { id: d.id, nome: typeof d.nome === "string" && d.nome ? d.nome : "Admin" };
  } catch {
    return null;
  }
}

const TESTO_LINK_NON_VALIDO = "Link non valido o scaduto: scrivi /admin al bot per averne uno nuovo.";
export const TESTO_CORREGGI_PRESA_IN_CARICO = "Correzione presa in carico: l'esito ti arriva su Telegram (sul sito entro qualche minuto).";

/** Stessa validazione di correzione_dal_sito: giocatore noto, giornata 1..38, da 1 a 4 argomenti di testo (max 30 caratteri, non vuoti). */
export function correzioneValida(dati: unknown, giocatori: readonly string[]): boolean {
  if (!dati || typeof dati !== "object" || Array.isArray(dati)) return false;
  const d = dati as { giocatore?: unknown; giornata?: unknown; argomenti?: unknown };
  const giocatore = String(d.giocatore ?? "").trim().toLowerCase();
  const a = d.argomenti;
  return (
    giocatori.includes(giocatore) && typeof d.giornata === "number" && Number.isInteger(d.giornata) && d.giornata >= 1 && d.giornata <= 38 &&
    Array.isArray(a) && a.length >= 1 && a.length <= 4 && a.every((x) => typeof x === "string" && x.length > 0 && x.length <= 30 && x.trim() !== "")
  );
}

export interface DipendenzeAdmin {
  kv: KVMinimo;
  eAdmin: (id: number) => boolean;
  freno: FrenoCodici;
  adessoMs: number;
  giocatori: readonly string[];
  /** Avvia la stessa catena di /correggi (R8: la logica e' una sola, quella del bot). L'esito arriva su Telegram alla sessione. */
  avviaCorrezione: (sessione: Sessione, c: { giocatore: string; giornata: number; argomenti: string[] }) => Promise<void>;
}

/** /admin/chi-sono e /admin/correggi: stessi stati HTTP del bot Python (429 troppi codici, 401 link, 400 correzione, 503 KV). */
export async function gestisciRichiestaAdmin(
  percorso: "chi-sono" | "correggi", autorizzazione: string | null, corpo: string, d: DipendenzeAdmin,
): Promise<RispostaAdmin> {
  if (d.freno.troppi(d.adessoMs)) return { stato: 429, corpo: { errore: "Troppi tentativi con link non validi: riprova fra un minuto." } };
  let sessione: Sessione | null;
  try {
    sessione = await sessioneAdmin(d.kv, autorizzazione, d.eAdmin, d.freno, d.adessoMs);
  } catch {
    return { stato: 503, corpo: { errore: "Non riesco a verificare il link: riprova fra poco." } };
  }
  if (!sessione) return { stato: 401, corpo: { errore: TESTO_LINK_NON_VALIDO } };
  if (percorso === "chi-sono") return { stato: 200, corpo: { nome: sessione.nome } };
  let dati: unknown;
  try {
    dati = JSON.parse(corpo || "{}");
  } catch {
    dati = null;
  }
  if (!correzioneValida(dati, d.giocatori)) return { stato: 400, corpo: { errore: "Correzione non valida." } };
  const { giocatore, giornata, argomenti } = dati as { giocatore: string; giornata: number; argomenti: string[] };
  try {
    await d.avviaCorrezione(sessione, { giocatore: giocatore.trim().toUpperCase(), giornata, argomenti });
  } catch {
    return { stato: 500, corpo: { errore: "Correzione non riuscita: riprova fra poco." } };
  }
  return { stato: 200, corpo: { corretta: true, messaggi: [TESTO_CORREGGI_PRESA_IN_CARICO], consegna: null } };
}
