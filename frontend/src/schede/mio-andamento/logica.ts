import type { GruppoPronostico, Tipologia } from "../../tipi/snapshot";

export const CHIAVE_GIOCATORE = "andamento-personale-giocatore";

/** «Io» fissato a mano in Schedine Live: chiave a parte, perche' qui `CHIAVE_GIOCATORE` ricorda solo l'ultimo guardato. */
export const CHIAVE_IO = "schedine-live-io";

export const ETICHETTA_TIPOLOGIA: Record<Tipologia, string> = {
  combo: "Combo",
  fisse: "Fisse",
  doppie_chance: "Doppie Chance",
  variabili: "Variabili",
};

export const ETICHETTA_GRUPPO: Record<GruppoPronostico, string> = {
  "1": "1 (casa)",
  X: "X (pareggio)",
  "2": "2 (ospite)",
  "1X": "1X",
  X2: "X2",
  "12": "12",
  over: "Over",
  under: "Under",
  goal: "Goal",
  nogoal: "No Goal",
  pari_dispari: "Pari / Dispari",
  combinato: "Combinati (con +)",
  altro: "Altri",
};

/** Il giocatore da mostrare: l'ultimo scelto se esiste ancora, altrimenti il primo (mai un nome sconosciuto). */
export function giocatoreIniziale(nomi: readonly string[], salvato: string | null): string | null {
  if (salvato !== null && nomi.includes(salvato)) return salvato;
  return nomi[0] ?? null;
}

export function leggiSalvato(): string | null {
  try {
    return localStorage.getItem(CHIAVE_GIOCATORE);
  } catch {
    return null; // storage bloccato (navigazione privata): si parte dal primo
  }
}

export function salvaScelta(nome: string): void {
  try {
    localStorage.setItem(CHIAVE_GIOCATORE, nome);
  } catch {
    /* la scelta vale solo per questa visita */
  }
}

export function leggiIo(): string | null {
  try {
    return localStorage.getItem(CHIAVE_IO);
  } catch {
    return null;
  }
}

/** `null` toglie il fermo. */
export function salvaIo(nome: string | null): void {
  try {
    if (nome === null) localStorage.removeItem(CHIAVE_IO);
    else localStorage.setItem(CHIAVE_IO, nome);
  } catch {
    /* vale solo per questa visita */
  }
}

/** Frase per i lettori di schermo: la posizione dopo ogni giornata. */
export function descriviPosizioni(posizioni: readonly number[]): string {
  if (posizioni.length === 0) return "Nessuna giornata giocata.";
  return `Posizione dopo ogni giornata: ${posizioni.map((p, i) => `giornata ${i + 1}, ${p}°`).join("; ")}.`;
}

/** Coordinate (0-1) dei punti del grafico: x lungo le giornate, y = 0 in alto (posizione 1). */
export function puntiGrafico(posizioni: readonly number[], giocatori: number): { x: number; y: number }[] {
  const n = posizioni.length;
  const ultima = Math.max(giocatori, 2);
  return posizioni.map((p, i) => ({
    x: n > 1 ? i / (n - 1) : 0.5,
    y: (Math.min(Math.max(p, 1), ultima) - 1) / (ultima - 1),
  }));
}
