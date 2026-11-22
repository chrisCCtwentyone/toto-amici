// Prove del passo 9 del bot di prova: anomalie partite. Dati sintetici, nessuna rete.
import { describe, expect, it } from "vitest";
import { rilevaAnomalie, type PartitaAnomalie } from "./bot/anomalie";

const NOW = Date.parse("2026-11-22T20:00:00Z");
const partita = (c: [string, string], o: [string, string], utcDate: string, status: string): PartitaAnomalie => ({
  homeTeam: { name: c[0], shortName: c[1] }, awayTeam: { name: o[0], shortName: o[1] }, status, utcDate,
});
const FINITE = [
  partita(["AC Milan", "Milan"], ["FC Internazionale Milano", "Inter"], "2026-11-22T12:00:00Z", "FINISHED"),
  partita(["Juventus FC", "Juventus"], ["SSC Napoli", "Napoli"], "2026-11-22T14:00:00Z", "FINISHED"),
];
const BLOCCATA = partita(["AS Roma", "Roma"], ["SS Lazio", "Lazio"], "2026-11-22T16:00:00Z", "IN_PLAY"); // 4 ore fa
const righe = (...r: string[][]) => [["Giornata", "Giocatore", "Partita", "", "", "", "Esito"], ...r];
const IN_CORSO = "⏳ IN CORSO";

describe("anomalie", () => {
  it("nessuna anomalia e niente segnalato: silenzio", () => {
    const r = rilevaAnomalie(12, FINITE, righe(["Giornata 12", "Mario", "Milan - Inter", "", "", "", IN_CORSO]), NOW, []);
    expect(r).toEqual({ nuove: [], messaggio: null, insieme: [] });
  });
  it("partita bloccata nuova: messaggio identico al Python", () => {
    const r = rilevaAnomalie(12, [...FINITE, BLOCCATA], righe(), NOW, []);
    expect(r.nuove).toEqual(["bloccata:AS Roma - SS Lazio"]);
    expect(r.insieme).toEqual(["bloccata:AS Roma - SS Lazio"]);
    expect(r.messaggio).toBe(
      "🔍 *Controllo automatico Giornata 12*\n\n⚠️ *Partite iniziate da tempo ma non ancora concluse secondo l'API:*\n"
      + "- AS Roma - SS Lazio (iniziata 4h fa, stato: IN_PLAY)"
      + "\n\nPotrebbe essere lo stesso problema del 30/08 — controlla prima di lanciare Aggiorna Risultati.\n\n"
      + "\n\n_(Non ripeterò questo stesso avviso finché la situazione non cambia.)_");
  });
  it("sotto le 3 ore non e' bloccata; senza orario si salta", () => {
    const recente = partita(["AS Roma", "Roma"], ["SS Lazio", "Lazio"], "2026-11-22T17:30:00Z", "IN_PLAY");
    const senza = { ...BLOCCATA, utcDate: "" };
    expect(rilevaAnomalie(12, [recente, senza], righe(), NOW, []).messaggio).toBeNull();
  });
  it("partita non riconosciuta: righe corte e altre giornate ignorate, testo escapato", () => {
    const r = rilevaAnomalie(12, FINITE, righe(
      ["Giornata 12", "Mario", "Pippo_X - Pluto", "", "", "", IN_CORSO],
      ["Giornata 12", "Nico", "Pippo_X - Pluto", "", "", "", IN_CORSO],
      ["Giornata 12", "Dario", "Atalanta - Genoa"], // riga tagliata: senza esito, non e' IN CORSO
      ["Giornata 120", "Dario", "Atalanta - Genoa", "", "", "", IN_CORSO],
      ["Giornata 12", "Dario", "Atalanta - Genoa", "", "", "", "✅ VINTA"],
      [],
    ), NOW, []);
    expect(r.insieme).toEqual(["non_riconosciuta:Pippo_X - Pluto"]);
    expect(r.messaggio).toContain("- Pippo\\_X - Pluto");
    expect(r.messaggio).toContain("⚠️ *Partite in bolletta non riconosciute tra quelle ufficiali della giornata:*");
    expect(r.messaggio).not.toContain("iniziate da tempo");
  });
  it("gia' segnalata: nessuna ripetizione", () => {
    const r = rilevaAnomalie(12, [...FINITE, BLOCCATA], righe(), NOW, ["bloccata:AS Roma - SS Lazio"]);
    expect(r.messaggio).toBeNull();
    expect(r.nuove).toEqual([]);
    expect(r.insieme).toEqual(["bloccata:AS Roma - SS Lazio"]);
  });
  it("anomalia in piu': si riavvisa con l'insieme nuovo", () => {
    const r = rilevaAnomalie(12, [...FINITE, BLOCCATA], righe(["Giornata 12", "Mario", "Pippo - Pluto", "", "", "", IN_CORSO]), NOW, ["bloccata:AS Roma - SS Lazio"]);
    expect(r.nuove).toEqual(["non_riconosciuta:Pippo - Pluto"]);
    expect(r.messaggio).toContain("AS Roma - SS Lazio");
    expect(r.messaggio).toContain("Pippo - Pluto");
    expect(r.insieme).toHaveLength(2);
  });
  it("anomalia sparita: avviso di risoluzione e insieme vuoto", () => {
    const r = rilevaAnomalie(12, FINITE, righe(), NOW, ["bloccata:AS Roma - SS Lazio"]);
    expect(r).toEqual({ nuove: [], messaggio: "✅ Giornata 12: le anomalie segnalate in precedenza risultano risolte.", insieme: [] });
  });
  it("le ore si arrotondano al pari come f'{x:.0f}'", () => {
    const m = partita(["A", "A"], ["B", "B"], "2026-11-22T17:30:00Z", "TIMED"); // 2,5 h: non bloccata
    const m2 = partita(["A", "A"], ["B", "B"], "2026-11-22T12:30:00Z", "TIMED"); // 7,5 h -> 8 (pari)
    const m3 = partita(["C", "C"], ["D", "D"], "2026-11-22T13:30:00Z", "TIMED"); // 6,5 h -> 6 (pari)
    const r = rilevaAnomalie(12, [m, m2, m3], righe(), NOW, []);
    expect(r.messaggio).toContain("A - B (iniziata 8h fa");
    expect(r.messaggio).toContain("C - D (iniziata 6h fa");
  });
});

describe("anomalie: R14", () => {
  it("il nome squadra delle partite bloccate e' escapato nel messaggio, ma non nella chiave", () => {
    const b = partita(["Atletico_Nord", "A"], ["Real*Sud", "R"], "2026-11-22T16:00:00Z", "IN_PLAY");
    const r = rilevaAnomalie(12, [b], righe(), NOW, []);
    expect(r.messaggio).toContain("- Atletico\\_Nord - Real\\*Sud (iniziata 4h fa");
    expect(r.nuove).toEqual(["bloccata:Atletico_Nord - Real*Sud"]);
  });
});
