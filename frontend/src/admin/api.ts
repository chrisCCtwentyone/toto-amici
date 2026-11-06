/**
 * Pagina admin: il codice del link (#admin=...) resta solo in sessionStorage (sparisce chiudendo
 * la scheda) e viaggia nell'intestazione Authorization verso /api/admin/*, che il Worker passa
 * al bot. Il bot controlla il codice e applica la correzione con lo stesso codice di /correggi.
 */
import type { Consegna } from "../../worker/schedina";

const CHIAVE = "admin-codice";
const FORMATO = /^[A-Za-z0-9_-]{30,64}$/;

/** Legge il codice dall'indirizzo (e lo toglie, cosi' non resta nella barra ne' nella cronologia) o dalla sessione. */
export function prendiCodice(): string | null {
  const m = /^#admin=([A-Za-z0-9_-]+)/.exec(location.hash);
  if (m && FORMATO.test(m[1]!)) {
    try {
      sessionStorage.setItem(CHIAVE, m[1]!);
    } catch {
      /* sessione non disponibile: il codice vale solo per questa visita */
    }
    history.replaceState(null, "", "#admin");
    return m[1]!;
  }
  try {
    const salvato = sessionStorage.getItem(CHIAVE);
    return salvato && FORMATO.test(salvato) ? salvato : null;
  } catch {
    return null;
  }
}

export function dimenticaCodice() {
  try {
    sessionStorage.removeItem(CHIAVE);
  } catch {
    /* niente da fare */
  }
}

export class ErroreAdmin extends Error {
  constructor(public stato: number, messaggio: string, public messaggi: string[] = []) {
    super(messaggio);
  }
}

async function chiama<T>(percorso: string, codice: string, corpo: unknown): Promise<T> {
  let r: Response;
  try {
    r = await fetch(percorso, {
      method: "POST",
      headers: { authorization: `Bearer ${codice}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(corpo),
    });
  } catch {
    throw new ErroreAdmin(0, "Connessione assente: riprova.");
  }
  const dati = (await r.json().catch(() => ({}))) as { errore?: string; messaggi?: string[] } & T;
  if (!r.ok) throw new ErroreAdmin(r.status, dati.errore ?? `Errore ${r.status}: riprova.`, dati.messaggi ?? []);
  return dati;
}

export const chiSono = (codice: string) => chiama<{ nome: string }>("/api/admin/chi-sono", codice, {});

export interface EsitoCorrezione { corretta: boolean; messaggi: string[]; consegna: Consegna | null }

/** `argomenti` = la stessa forma di /correggi dopo il nome: ["3", "quota", "1,85"], ["3", "X"], ["vincita", "150,50"]. */
export const correggi = (codice: string, giocatore: string, giornata: number, argomenti: string[]) =>
  chiama<EsitoCorrezione>("/api/admin/correggi", codice, { giocatore, giornata, argomenti });
