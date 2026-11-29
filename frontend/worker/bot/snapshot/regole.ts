// Costanti e Regolamento dello snapshot (porting di statistiche.py: VERSIONE_SCHEMA, ESITI, REGOLE...).
// Il Python resta la fonte: un test (bot-snapshot.test.ts) confronta il risultato con i file golden.

export const VERSIONE_SCHEMA = 1;
export const ESITI = ["vinta", "persa", "in_corso", "annullata", "rinviata", "da_verificare", "da_giocare"] as const;

/** Chiave del riepilogo di una schedina per ogni esito (§7.2). */
export const CHIAVE_RIEPILOGO: Readonly<Record<string, string>> = {
  vinta: "vinte", persa: "perse", in_corso: "in_corso", rinviata: "rinviate",
  da_verificare: "da_verificare", annullata: "annullate", da_giocare: "da_giocare",
};

/** Pausa notturna del bot: allineata a frontend/worker/sveglia.ts. */
export const PAUSA_NOTTURNA = { inizio: "02:00", fine: "07:30", fuso: "Europe/Rome" } as const;
export const SOGLIA_ALLARME_MINUTI = 120;
export const OBIETTIVO_CASSA = 3200;

/** N20 - i numeri del Regolamento (§10). Un clone nuovo a ogni chiamata, come il dict ricostruito dal Python. */
export function regole() {
  return {
    costo_giornata: 5,
    quota_partecipazione: 200,
    scadenza_quota_giornata: 36,
    quota_cassa_su_vincita: 0.5,
    minuti_pubblicazione_prima_partita: 5,
    soglia_quota_doppia: 3.5,
    bonus_chiusura: 10,
    giocatori: 16,
    obiettivo_cassa: 3200,
    composizione: { combo: 1, doppie_chance: 2, variabili: 3, fisse: 4 },
    punti: {
      combo: { base: 6, quota_alta: 12 },
      doppie_chance: { base: 1, quota_alta: 2 },
      variabili: { base: 2, quota_alta: 4 },
      fisse: { base: 4, quota_alta: 8 },
    },
    ripartizione_premi: [
      { posizione: 1, percentuale: 40 }, { posizione: 2, percentuale: 27 }, { posizione: 3, percentuale: 17 },
      { posizione: 4, percentuale: 10 }, { posizione: 5, percentuale: 6 },
    ],
  };
}
