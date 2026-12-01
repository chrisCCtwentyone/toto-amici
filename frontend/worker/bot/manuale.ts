// Risultato inserito a mano (tappa 5, blocco 5): rifa salva_risultato_manuale + applica_risultato_manuale di bot_telegram.py.
// R9: il risultato resta nel foglio Stato (`risultati_manuali`) e vale a ogni calcolo, anche su un FINISHED (lo applica calcolo.ts).
// R20: se Stato non risponde il risultato si applica lo stesso per questo calcolo (lo porta `manualiExtra`).
// In prova lo Stato si scrive solo sulla COPIA (idCopiaSicuro); al passaggio, dove lettura e scrittura coincidono, vale in modo nativo.
import type { Cella, RisultatoManuale } from "../calcolo";
import { leggiStatoAbSollevando } from "./google";
import { statoConChiave, valoreStato } from "./importazione";
import type { Contesto } from "./passi-lavori";
import { idCopiaSicuro, scriviStatoSuCopia } from "./scrittura";

const CHIAVE_RISULTATI_MANUALI = "risultati_manuali";
const fetchDelMomento: typeof fetch = (input, init) => fetch(input, init);

const eDizionario = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Il valore JSON di `risultati_manuali` con il risultato aggiunto. Rimettere la stessa partita (stessi nomi) la sostituisce:
 * un errore di battitura si corregge reinserendo quello giusto. Un valore rovinato riparte da vuoto, come in Python.
 */
export function valoreConRisultatoManuale(attuale: string, giornata: number, r: RisultatoManuale): string {
  let tutti: Record<string, unknown> = {};
  try {
    const letto: unknown = JSON.parse(attuale || "{}");
    if (eDizionario(letto)) tutti = letto;
  } catch { /* valore rovinato: si riparte da vuoto */ }
  const chiave = String(giornata);
  const precedenti = Array.isArray(tutti[chiave]) ? (tutti[chiave] as unknown[]) : [];
  const altri = precedenti.filter((x) => eDizionario(x) && !(x.casa === r.casa && x.ospite === r.ospite));
  return JSON.stringify({ ...tutti, [chiave]: [...altri, { casa: r.casa, ospite: r.ospite, gol_casa: r.gol_casa, gol_ospite: r.gol_ospite }] });
}

/** Passo `manuale-salva`: memorizza il risultato nel foglio Stato della COPIA. Un errore non ferma il calcolo (R20). */
export async function manualeSalva(c: Contesto, a: Record<string, unknown>): Promise<void> {
  const { giornata, risultato } = a as { giornata: number; risultato: RisultatoManuale };
  try {
    const id = idCopiaSicuro(c.env);
    const token = (await c.tokenScrittura()).valore;
    const righe: Cella[][] = await leggiStatoAbSollevando(id, token, fetchDelMomento);
    const nuovo = valoreConRisultatoManuale(valoreStato(righe, CHIAVE_RISULTATI_MANUALI), giornata, risultato);
    await scriviStatoSuCopia(id, statoConChiave(righe, CHIAVE_RISULTATI_MANUALI, nuovo), token, fetchDelMomento);
  } catch (e) {
    console.error(`BotDO: risultato manuale G${giornata} non memorizzato (vale solo per questo calcolo): ${e instanceof Error ? e.message : "errore"}`);
  }
}
