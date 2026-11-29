/**
 * Novita' mostrate in un popup una sola volta per versione. Per i giocatori: linguaggio semplice, niente dettagli tecnici.
 * A ogni rilascio con novita' visibili: nuova versione in cima a NOVITA (la versione mostrata e' la prima).
 */
export interface VersioneNovita {
  versione: string;
  data: string;
  voci: string[];
}

export const NOVITA: VersioneNovita[] = [
  {
    versione: "3.1.0",
    data: "29/11/2026",
    voci: [
      "Confronto Giocate: ora puoi ordinare i giocatori anche per posizione in classifica, oltre che in ordine alfabetico.",
      "Schedine Live: con «Fissa me» il sito ricorda chi sei e ti mostra subito la tua giornata.",
      "Se una schedina viene aggiunta dopo l'inizio delle partite, i punti delle partite già giocate ora compaiono subito.",
    ],
  },
];

export const VERSIONE_CORRENTE = NOVITA[0]!.versione;
export const CHIAVE_NOVITA_VISTE = "novita-viste";

/** Le novita' da mostrare: quelle della versione corrente, se non e' gia' stata vista; altrimenti null. */
export function novitaDaMostrare(vista: string | null): VersioneNovita | null {
  return vista === VERSIONE_CORRENTE ? null : NOVITA[0]!;
}

export function leggiNovitaViste(): string | null {
  try {
    return localStorage.getItem(CHIAVE_NOVITA_VISTE);
  } catch {
    return null; // storage bloccato: il popup si ripresenta a ogni visita, meglio che nasconderlo per sempre
  }
}

export function segnaNovitaViste(): void {
  try {
    localStorage.setItem(CHIAVE_NOVITA_VISTE, VERSIONE_CORRENTE);
  } catch {
    /* vale solo per questa visita */
  }
}
