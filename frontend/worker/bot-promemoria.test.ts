// Prove del passo 8 del bot di prova: promemoria schedine mancanti. Dati sintetici, nessuna rete.
import { describe, expect, it } from "vitest";
import {
  leggiConsegne, oggiRoma, orarioPromemoria, primaPartitaDaGiocare, quandoPromemoriaGiornata, programmaPromemoria, testiPromemoria, testoSollecitoGruppo,
} from "./bot/promemoria";
import { GIOCATORI } from "./bot/status";

const T = (iso: string) => Date.parse(iso);
const P = (utcDate: string, status = "TIMED", matchday = 12) => ({ utcDate, status, matchday });
const tutti = GIOCATORI.map((g) => g.toUpperCase());

describe("quando programmare", () => {
  it("nessuna partita oggi: niente", () => {
    expect(primaPartitaDaGiocare([])).toBeNull();
    expect(programmaPromemoria([], T("2026-11-22T08:00:00Z"))).toBeNull();
  });
  it("partite gia' iniziate o finite: non contano", () => {
    const partite = [P("2026-11-22T12:00:00Z", "FINISHED"), P("2026-11-22T14:00:00Z", "IN_PLAY"), P("2026-11-22T16:00:00Z", "PAUSED")];
    expect(primaPartitaDaGiocare(partite)).toBeNull();
  });
  it("prende la prima TIMED/SCHEDULED e 30 minuti prima", () => {
    const partite = [P("2026-11-22T17:00:00Z", "SCHEDULED", 12), P("2026-11-22T14:00:00Z", "TIMED", 12), P("2026-11-22T11:00:00Z", "FINISHED", 12)];
    const prima = primaPartitaDaGiocare(partite)!;
    expect(prima.orarioMs).toBe(T("2026-11-22T14:00:00Z"));
    expect(orarioPromemoria(prima.orarioMs)).toBe(T("2026-11-22T13:30:00Z"));
    expect(programmaPromemoria(partite, T("2026-11-22T08:00:00Z"))).toEqual({ giornata: 12, quandoMs: T("2026-11-22T13:30:00Z") });
  });
  it("promemoria gia' passato o proprio adesso: niente (confronto stretto)", () => {
    const partite = [P("2026-11-22T14:00:00Z")];
    expect(programmaPromemoria(partite, T("2026-11-22T13:30:00Z"))).toBeNull();
    expect(programmaPromemoria(partite, T("2026-11-22T13:45:00Z"))).toBeNull();
  });
  it("senza giornata o con orario illeggibile non si programma e non si rompe", () => {
    expect(programmaPromemoria([{ utcDate: "2026-11-22T14:00:00Z", status: "TIMED" }], 0)).toBeNull();
    expect(primaPartitaDaGiocare([P("non-una-data"), { status: "TIMED" }, P("2026-11-22T15:00:00Z")])!.orarioMs).toBe(T("2026-11-22T15:00:00Z"));
  });
  it("la data di oggi e' quella italiana", () => {
    expect(oggiRoma(T("2026-11-22T23:30:00Z"))).toBe("2026-11-23");
    expect(oggiRoma(T("2026-11-22T10:00:00Z"))).toBe("2026-11-22");
  });
});

describe("testi", () => {
  const righe = (nomi: string[], giornata = "Giornata 12") => [["Giornata", "Giocatore"], ...nomi.map((n) => [giornata, n]), [], ["Giornata 120", "Mario"], ["Giornata 12"]];

  it("tutti hanno consegnato", () => {
    const t = testiPromemoria(12, righe(GIOCATORI), []);
    expect(t.messaggio).toBe("✅ **Giornata 12**: tutte le schedine sono state caricate!");
    expect(t.sollecito).toBeUndefined();
  });
  it("alcuni mancano: testo identico al Python, anche per il gruppo", () => {
    const t = testiPromemoria(12, righe(GIOCATORI.filter((g) => g !== "mario" && g !== "nico")), []);
    expect(t.messaggio).toBe(
      "⏰ **PROMEMORIA GIORNATA 12**\n\n⚠️ Mancano **2 schedine** a meno di 30 minuti dalla prima partita!\n\n❌ Mario\n❌ Nico"
      + "\n\nQui sotto il messaggio pronto da incollare nel gruppo.");
    expect(t.sollecito).toBe(testoSollecitoGruppo(12, ["Mario", "Nico"]));
    expect(t.sollecito).toBe("⏰ Giornata 12: fra circa 25 minuti si chiudono le schedine sul sito!\nMancano ancora: Mario, Nico.\n"
      + "Compilatela nella scheda «Gioca»: https://toto-amici.totoamici.workers.dev/#gioca");
  });
  it("le consegne del sito si sommano al foglio; Giornata 120 non e' la 12", () => {
    const t = testiPromemoria(12, righe(GIOCATORI.filter((g) => !["mario", "nico", "paolo"].includes(g))), ["MARIO", "Nico"]);
    expect(t.messaggio).toContain("Mancano **1 schedine**");
    expect(t.messaggio).toContain("❌ Paolo");
    expect(t.messaggio).not.toContain("❌ Mario");
  });
  it("giornata 12 non conta le righe della giornata 2", () => {
    const t = testiPromemoria(2, righe(GIOCATORI), []);
    expect(t.messaggio).toContain("Mancano **16 schedine**");
  });
  it("sito non raggiungibile: avviso aggiunto, solo foglio", () => {
    const t = testiPromemoria(12, righe(GIOCATORI.filter((g) => g !== "mario")), null);
    expect(t.messaggio).toContain("❌ Mario\n\n(Il sito non risponde: controllato solo il foglio Google.)\n\nQui sotto");
  });
  it("tutti consegnati ma sito muto: nessun avviso (come il Python)", () => {
    expect(testiPromemoria(12, righe(GIOCATORI), null).messaggio).toMatch(/^✅/);
  });
});

describe("leggiConsegne", () => {
  const sito = (risposta: () => Response | Promise<Response>) => ({ fetch: async (_u: string) => risposta() });
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });

  it("giornata aperta: solo i nomi, minuscoli", async () => {
    const urls: string[] = [];
    const f = { fetch: async (u: string) => { urls.push(u); return json({ giornata: 12, chiusa: false, consegnate: [{ giocatore: "MARIO", consegnata_il: "x" }, { giocatore: "NICO", consegnata_il: "y" }] }); } };
    expect(await leggiConsegne(f, 12)).toEqual(["mario", "nico"]);
    expect(urls).toEqual(["https://sito/api/consegne?giornata=12"]);
  });
  it("giornata chiusa: legge solo `giocatore`, mai i pronostici", async () => {
    const r = await leggiConsegne(sito(() => json({ chiusa: true, schedine: [{ giocatore: "PAOLO", righe: [{ pronostico: "1" }] }] })), 12);
    expect(r).toEqual(["paolo"]);
  });
  it("errore del sito, forma sbagliata o rete caduta: null", async () => {
    expect(await leggiConsegne(sito(() => json({ errore: "x" }, 404)), 12)).toBeNull();
    expect(await leggiConsegne(sito(() => json({ giornata: 12 })), 12)).toBeNull();
    expect(await leggiConsegne(sito(() => json({ consegnate: [{ nome: "MARIO" }] })), 12)).toBeNull();
    expect(await leggiConsegne(sito(() => new Response("<html>", { status: 200 })), 12)).toBeNull();
    expect(await leggiConsegne(sito(() => { throw new Error("rete"); }), 12)).toBeNull();
  });
});

describe("quandoPromemoriaGiornata", () => {
  it("e' 30 minuti prima della prima partita di tutta la giornata, anche se era ieri", () => {
    const partite = [{ utcDate: "2026-11-29T11:30:00Z" }, { utcDate: "2026-11-28T14:00:00Z" }];
    expect(quandoPromemoriaGiornata(partite)).toBe(Date.parse("2026-11-28T13:30:00Z"));
  });
  it("senza orari validi non c'e' promemoria", () => {
    expect(quandoPromemoriaGiornata([{ utcDate: null }, {}])).toBeNull();
    expect(quandoPromemoriaGiornata([])).toBeNull();
  });
});
