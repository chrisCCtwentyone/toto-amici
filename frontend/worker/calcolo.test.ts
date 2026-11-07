import { describe, expect, it } from "vitest";
import {
  abbinaPartitaConOrdine, applicaRisultatiManuali, calcolaGiornata, calcolaPunteggioPartita, categoriaDaPronostico,
  controllaEsito, ESITO_DA_VERIFICARE, escapeMarkdown, esitoDaTesto, estraiNumero, formaSquadra, normalizzaPronostico,
  rigaEDellaGiornata, saldoCassa, valutaSingoloSegno,
  type Cella, type EsitoCalcolo, type Partita,
} from "./calcolo";

// Porting dei test Python di tests/ (test_logica_bot, test_invarianti, test_risultati_manuali,
// test_girone_di_ritorno, test_statistiche_nuove, test_consistenza_inserimenti,
// test_importazione_sito, test_riclassifica_categorie, test_robustezza_ia).
// Il Python e' la verita': le attese sono quelle dei test originali.

// ---------------------------------------------------------------------------
// Helper (da tests/dati_finti.py, test_invarianti.py, test_consistenza_inserimenti.py)
// ---------------------------------------------------------------------------
type Squadra = [string, string]; // [name, shortName] come Football-Data
const MILAN: Squadra = ["AC Milan", "Milan"];
const INTER: Squadra = ["FC Internazionale Milano", "Inter"];
const JUVENTUS: Squadra = ["Juventus FC", "Juventus"];
const NAPOLI: Squadra = ["SSC Napoli", "Napoli"];
const ROMA: Squadra = ["AS Roma", "Roma"];
const LAZIO: Squadra = ["SS Lazio", "Lazio"];
const SQUADRE_6 = [MILAN, INTER, JUVENTUS, NAPOLI, ROMA, LAZIO];

const INTESTAZIONE_GIOCATE = ["Giornata", "Giocatore", "Partita", "Tipologia", "Pronostico", "Quota", "Esito", "Vincita", "Punti"];

function partita(casa: Squadra, ospite: Squadra, gc: number | null, go: number | null, status = "FINISHED"): Partita {
  return {
    homeTeam: { name: casa[0], shortName: casa[1] },
    awayTeam: { name: ospite[0], shortName: ospite[1] },
    status,
    score: { fullTime: { home: gc, away: go } },
  };
}

/** Google Sheets (values.get) NON restituisce le celle vuote in fondo a una riga. */
function troncata(riga: Cella[]): Cella[] {
  const r = [...riga];
  while (r.length && String(r[r.length - 1]) === "") r.pop();
  return r;
}

function calcola(giornata: string | number, partite: Partita[], righeGiocate: Cella[][], extra: Partial<Parameters<typeof calcolaGiornata>[0]> = {}) {
  return calcolaGiornata({ giornata, partite, righeGiocate, sheetIdGiocate: 0, ...extra });
}

/** cella -> valore scritto ("Giocate!G2" -> "✅ VINTA"), come `valori` di _ValuesCheRicordaIValori. */
function valori(e: EsitoCalcolo): Record<string, Cella> {
  const v: Record<string, Cella> = {};
  for (const c of e.celle) v[c.range] = c.values[0]![0];
  return v;
}

function righeTocccate(e: EsitoCalcolo): Set<number> {
  return new Set(e.celle.map((c) => Number(c.range.split("!")[1]!.slice(1))));
}

// Tre giocatori fittizi per i test di cassa: una schedina da 10 righe tutte vincenti (2-0, segno 1)
function righeSchedinaVincente(giocatore: string, giornata = "Giornata 5", n = 10, vincita = "100,00"): Cella[][] {
  return Array.from({ length: n }, (_, i) => [giornata, giocatore, "Milan - Inter", "Fisse", "1", "1,50", "", i === 0 ? vincita : "", ""]);
}

// ---------------------------------------------------------------------------
// test_logica_bot.py — normalizza_pronostico
// ---------------------------------------------------------------------------
describe("normalizzaPronostico", () => {
  it.each([
    "1", "X", "2", "1X", "X2", "12", "GOAL", "NOGOAL", "OVER_2.5", "UNDER_2.5",
  ])("formato gia' corretto resta invariato: %s", (g) => {
    expect(normalizzaPronostico(g)).toBe(g);
  });

  it.each(["GG", "G/G", "G", "GOL", "goal/goal"])("alias goal: %s", (g) => expect(normalizzaPronostico(g)).toBe("GOAL"));
  it.each(["NG", "NO GOAL", "N/G", "no/goal"])("alias nogoal: %s", (g) => expect(normalizzaPronostico(g)).toBe("NOGOAL"));
  it.each(["O2.5", "OVER 2.5", "over 2,5", "PIU DI 2.5", "+2.5"])("alias over: %s", (g) => expect(normalizzaPronostico(g)).toBe("OVER_2.5"));
  it.each(["U2.5", "UNDER 2.5", "under 2,5", "MENO DI 2.5"])("alias under: %s", (g) => expect(normalizzaPronostico(g)).toBe("UNDER_2.5"));

  it("buona fede: over 1.5 diventa over 2.5", () => expect(normalizzaPronostico("OVER 1.5")).toBe("OVER_2.5"));
  it("buona fede: under 3.5 diventa under 2.5", () => expect(normalizzaPronostico("UNDER 3.5")).toBe("UNDER_2.5"));

  it.each([
    ["1+O2.5", "1+OVER_2.5"], ["2+GG", "2+GOAL"], ["X2+NG", "X2+NOGOAL"], ["1 E GG", "1+GOAL"], ["1&GG", "1+GOAL"],
  ])("combo %s", (g, atteso) => expect(normalizzaPronostico(g)).toBe(atteso));

  it.each(["SI", "si", "Sì", "SÌ"])("regressione 30/08: SI del mercato entrambe segnano (%s)", (g) =>
    expect(normalizzaPronostico(g)).toBe("GOAL"));
  it.each(["NO", "no"])("regressione 30/08: NO (%s)", (g) => expect(normalizzaPronostico(g)).toBe("NOGOAL"));
  it.each([["2X", "X2"], ["X1", "1X"], ["21", "12"]])("regressione 30/08: doppia chance invertita %s", (g, atteso) =>
    expect(normalizzaPronostico(g)).toBe(atteso));
  it("regressione: doppia chance invertita dentro una combo", () => expect(normalizzaPronostico("2X+GG")).toBe("X2+GOAL"));
});

// ---------------------------------------------------------------------------
// test_logica_bot.py — valuta_singolo_segno / controlla_esito
// ---------------------------------------------------------------------------
describe("valutaSingoloSegno (0-3)", () => {
  it.each([
    ["1", false], ["X", false], ["2", true], ["1X", false], ["X2", true], ["12", true],
    ["GOAL", false], ["NOGOAL", true], ["PARI", false], ["DISPARI", true], ["OVER_2.5", true], ["UNDER_2.5", false],
  ] as const)("%s -> %s", (segno, atteso) => expect(valutaSingoloSegno(segno, 0, 3)).toBe(atteso));

  it.each(["SI", "2X", "X1", "1 X", "MULTIGOL_1-3", "TESTO A CASO", ""])("non riconosciuto -> null: %j", (segno) =>
    expect(valutaSingoloSegno(segno, 0, 3)).toBeNull());

  it("pareggio e segno X", () => {
    expect(valutaSingoloSegno("X", 1, 1)).toBe(true);
    expect(valutaSingoloSegno("1X", 1, 1)).toBe(true);
    expect(valutaSingoloSegno("X2", 1, 1)).toBe(true);
    expect(valutaSingoloSegno("12", 1, 1)).toBe(false);
  });
  it("zero a zero", () => {
    expect(valutaSingoloSegno("NOGOAL", 0, 0)).toBe(true);
    expect(valutaSingoloSegno("GOAL", 0, 0)).toBe(false);
    expect(valutaSingoloSegno("UNDER_2.5", 0, 0)).toBe(true);
    expect(valutaSingoloSegno("PARI", 0, 0)).toBe(true);
  });
});

describe("controllaEsito", () => {
  it("vinta semplice", () => expect(controllaEsito("2", 0, 3)).toContain("VINTA"));
  it("persa semplice", () => expect(controllaEsito("1", 0, 3)).toContain("PERSA"));
  it("combo vinta solo se entrambi i segni vincono", () => expect(controllaEsito("2+OVER_2.5", 0, 3)).toContain("VINTA"));
  it("combo persa se un solo segno perde", () => {
    expect(controllaEsito("2+UNDER_2.5", 0, 3)).toContain("PERSA");
    expect(controllaEsito("1+OVER_2.5", 0, 3)).toContain("PERSA");
  });
  it("annullata resta annullata", () => expect(controllaEsito("1 (ANNULLATA ECCESSO)", 0, 3)).toContain("ANNULLATA"));

  it.each(["SI", "2X", "X1", "MULTIGOL_1-3", "OVER 2.5", "1 X", "TESTO A CASO", "", "   "])(
    "pronostico non riconosciuto non vince mai: %j", (p) => {
      const esito = controllaEsito(p, 0, 3);
      expect(esito).toBe(ESITO_DA_VERIFICARE);
      expect(esito).not.toContain("VINTA");
    });

  it("combo con un segno ignoto va in verifica anche se l'altro vince", () =>
    expect(controllaEsito("2+QUALCOSA_DI_STRANO", 0, 3)).toBe(ESITO_DA_VERIFICARE));
});

// ---------------------------------------------------------------------------
// test_logica_bot.py — calcola_punteggio_partita
// ---------------------------------------------------------------------------
describe("calcolaPunteggioPartita", () => {
  it.each([
    ["1+OVER_2.5", 6], ["1", 4], ["X", 4], ["2", 4], ["1X", 1], ["X2", 1], ["12", 1],
    ["GOAL", 2], ["NOGOAL", 2], ["OVER_2.5", 2], ["PARI", 2],
  ] as const)("quota bassa %s -> %i", (p, punti) => expect(calcolaPunteggioPartita(p, 1.5)).toBe(punti));

  it.each([["1+OVER_2.5", 12], ["1", 8], ["1X", 2], ["GOAL", 4]] as const)("quota 3,50 raddoppia %s -> %i", (p, punti) =>
    expect(calcolaPunteggioPartita(p, 3.5)).toBe(punti));

  it("soglia di raddoppio esatta", () => {
    expect(calcolaPunteggioPartita("1", 3.49)).toBe(4);
    expect(calcolaPunteggioPartita("1", 3.5)).toBe(8);
  });
  it("annullata non vale punti", () => expect(calcolaPunteggioPartita("1 (ANNULLATA ECCESSO)", 5.0)).toBe(0));

  // test_statistiche_nuove.py::TestRegole (REGOLE["punti"]: base e quota_alta per tipo)
  it.each([["1+OVER_2.5", 6], ["1X", 1], ["OVER_2.5", 2], ["1", 4]] as const)("numeri allineati alle regole: %s base %i e doppio", (p, base) => {
    expect(calcolaPunteggioPartita(p, 3.49)).toBe(base);
    expect(calcolaPunteggioPartita(p, 3.5)).toBe(base * 2);
  });
});

// ---------------------------------------------------------------------------
// test_logica_bot.py + test_statistiche_nuove.py — estrai_numero
// ---------------------------------------------------------------------------
describe("estraiNumero", () => {
  it.each([["1,5", 1.5], ["2.5", 2.5], ["3", 3], ["", 0], ["abc", 0]] as const)("valori base %j", (t, a) => expect(estraiNumero(t)).toBe(a));
  it("estrae da stringa con valuta", () => expect(estraiNumero("430,00€")).toBe(430));
  it.each(["1,45", "3,5", "2,05", "1,2"])("le quote restano lette correttamente: %s", (q) =>
    expect(estraiNumero(q)).toBe(Number(q.replace(",", "."))));

  it.each([["855,70", 855.7], ["1.008,29", 1008.29], ["1.674,56", 1674.56], ["2.414,56", 2414.56], ["12.345,67", 12345.67]] as const)(
    "regressione separatore delle migliaia %s", (t, a) => expect(estraiNumero(t)).toBeCloseTo(a, 9));

  it.each([
    ["1.200", 1200], ["12.345.678", 12345678], ["1.200 €", 1200],
    ["1.85", 1.85], ["3.5", 3.5], ["2.25", 2.25], ["1.5", 1.5], ["1.2000", 1.2],
    ["1.674,56 €", 1674.56], ["430,00€", 430], ["855,70", 855.7], ["1,85", 1.85],
    ["1.200,5", 1200.5], ["0,5", 0.5], ["", 0], [null, 0], ["abc", 0], ["-", 0],
  ] as const)("punto senza virgola: migliaia o decimale %j", (t, a) => expect(estraiNumero(t)).toBeCloseTo(a, 9));

  it("meta' vincita versata in Cassa", () => expect(estraiNumero("1.008,29") / 2).toBeCloseTo(504.145, 9));

  // test_statistiche_nuove.py::test_estrai_numero_formato_italiano
  it.each([["1.674,56", 1674.56], ["430,00€", 430], ["2,1", 2.1], ["1.50", 1.5], ["", 0], ["abc", 0]] as const)(
    "formato italiano (statistiche) %j", (t, a) => expect(estraiNumero(t)).toBe(a));

  // test_invarianti.py::TestEstraiNumeroInvarianti
  it("importo in formato italiano si rilegge identico (4000 importi pseudo-casuali)", () => {
    let s = 2026;
    const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
    const centesimi = [0, 1, 99, 100, 99999, 100000 * 100, ...Array.from({ length: 4000 }, () => Math.floor(rnd() * (100000 * 100 + 1)))];
    for (const c of centesimi) {
      const intero = Math.floor(c / 100);
      const testo = `${String(intero).replace(/\B(?=(\d{3})+(?!\d))/g, ".")},${String(c % 100).padStart(2, "0")}`;
      expect(estraiNumero(testo), testo).toBe(c / 100);
      expect(estraiNumero(testo + " €"), testo).toBe(c / 100);
    }
  });
});

// ---------------------------------------------------------------------------
// test_logica_bot.py — saldo_cassa
// ---------------------------------------------------------------------------
describe("saldoCassa", () => {
  const H = ["Giornata", "Descrizione", "Entrate", "Saldo Totale"];
  it("cassa vuota", () => expect(saldoCassa([H])).toBe(0));
  it("somma i movimenti", () =>
    expect(saldoCassa([H, ["Giornata 1", "A", "430,00€", "430,00€"], ["Giornata 3", "B", "200,50€", "630,50€"]])).toBeCloseTo(630.5, 9));
  it("si autocorregge se il saldo scritto e' sbagliato", () =>
    expect(saldoCassa([H, ["Giornata 1", "A", "430,00€", "430,00€"], ["Giornata 3", "B", "200,50€", "999,99€"]])).toBeCloseTo(630.5, 9));
  it("gestisce importi a quattro cifre", () => expect(saldoCassa([H, ["Giornata 1", "A", "1.008,29€", "1.008,29€"]])).toBeCloseTo(1008.29, 9));
  it("ignora righe senza importo", () =>
    expect(saldoCassa([H, ["Giornata 1", "A", "", ""], ["Giornata 2", "B", "50,00€", "50,00€"]])).toBeCloseTo(50, 9));
});

// ---------------------------------------------------------------------------
// test_riclassifica_categorie.py — categoria_da_pronostico
// ---------------------------------------------------------------------------
describe("categoriaDaPronostico", () => {
  it.each([
    ["1", "Fisse"], ["X", "Fisse"], ["2", "Fisse"], ["1X", "Doppie Chance"], ["X2", "Doppie Chance"], ["12", "Doppie Chance"],
    ["OVER_2.5", "Variabili"], ["UNDER_2.5", "Variabili"], ["GOAL", "Variabili"], ["NOGOAL", "Variabili"],
    ["PARI", "Variabili"], ["DISPARI", "Variabili"], ["1+OVER_2.5", "Combo"], ["X+GOAL", "Combo"],
    ["BOH", null], ["", null],
  ] as const)("%j -> %j", (p, cat) => expect(categoriaDaPronostico(p)).toBe(cat));
});

// ---------------------------------------------------------------------------
// test_robustezza_ia.py — escape_markdown
// ---------------------------------------------------------------------------
describe("escapeMarkdown", () => {
  it.each(["OVER_2.5", "UNDER_2.5", "1+OVER_2.5", "X2+UNDER_2.5"])("neutralizza gli underscore dei pronostici: %s", (p) => {
    expect(escapeMarkdown(p)).toContain("\\_");
    expect(escapeMarkdown(p).replaceAll("\\_", "")).not.toContain("_");
  });

  it("il caso reale che ha rotto il bot (underscore dispari)", () => {
    const eventi = [
      { partita: "Milan - Inter", pronostico: "1+OVER_2.5", quota: "2.10" },
      { partita: "Roma - Lazio", pronostico: "UNDER_2.5", quota: "1.85" },
      { partita: "Napoli - Juventus", pronostico: "X2+OVER_2.5", quota: "3.40" },
    ];
    let msg = "🤖 **Lettura IA Completata!**\n";
    for (const ev of eventi) msg += `- ${escapeMarkdown(ev.partita)} -> ${escapeMarkdown(ev.pronostico)} (@${escapeMarkdown(ev.quota)})\n`;
    expect(msg.replaceAll("\\_", "").split("_").length - 1).toBe(0);
    expect(msg).toContain("**Lettura IA Completata!**");
  });

  it.each(["_", "*", "`", "["])("neutralizza il carattere di formattazione %s", (c) =>
    expect(escapeMarkdown(`Test${c}nome`)).toBe(`Test\\${c}nome`));
  it("testo pulito resta invariato", () => expect(escapeMarkdown("Milan - Inter")).toBe("Milan - Inter"));
  it.each([[null, ""], ["", ""]] as const)("valori vuoti %j", (v, a) => expect(escapeMarkdown(v)).toBe(a));
  it("accetta valori non stringa", () => expect(escapeMarkdown(2.1)).toBe("2.1"));
});

// ---------------------------------------------------------------------------
// test_statistiche_nuove.py — esito_da_testo
// ---------------------------------------------------------------------------
describe("esitoDaTesto", () => {
  it.each([
    ["✅ VINTA", "vinta"], ["❌ PERSA", "persa"], ["⏳ IN CORSO", "in_corso"], ["⏸️ RINVIATA", "rinviata"],
    ["⚠️ DA VERIFICARE", "da_verificare"], ["➖ ANNULLATA", "annullata"], ["", "da_giocare"], ["   ", "da_giocare"],
    [null, "da_giocare"], ["ANNULLATA ECCESSO", "annullata"],
  ] as const)("%j -> %s", (t, a) => expect(esitoDaTesto(t)).toBe(a));

  it("testo sconosciuto non fa mai vincere", () => {
    for (const t of ["boh", "OK", "2X", "SI", "?"]) expect(esitoDaTesto(t)).toBe("da_verificare");
  });
  it("e' idempotente", () => {
    for (const e of ["vinta", "persa", "in_corso", "annullata", "rinviata", "da_verificare", "da_giocare"]) expect(esitoDaTesto(e)).toBe(e);
  });
});

// ---------------------------------------------------------------------------
// test_statistiche_nuove.py — abbina_partita / abbina_partita_con_ordine
// ---------------------------------------------------------------------------
const G1_UFFICIALI: [string, string, string, string][] = [
  ["AS Roma", "Roma", "ACF Fiorentina", "Fiorentina"], ["Atalanta BC", "Atalanta", "US Sassuolo Calcio", "Sassuolo"],
  ["Bologna FC 1909", "Bologna", "SS Lazio", "Lazio"], ["FC Internazionale Milano", "Inter", "AC Monza", "Monza"],
  ["Frosinone Calcio", "Frosinone", "Juventus FC", "Juventus"], ["Genoa CFC", "Genoa", "SSC Napoli", "Napoli"],
  ["Parma Calcio 1913", "Parma", "Cagliari Calcio", "Cagliari"], ["Torino FC", "Torino", "AC Milan", "Milan"],
  ["Udinese Calcio", "Udinese", "Como 1907", "Como 1907"], ["Venezia FC", "Venezia FC", "US Lecce", "Lecce"],
];
const G1_SCRITTURE: Record<number, string[]> = {
  0: ["ROMA - FIORENTINA", "Roma - Fiorentina"],
  1: ["ATALANTA - SASSUOLO", "ATALANTA - SASSUOLO CALCIO", "Atalanta - Sassuolo", "Atalanta - Sassuolo Calcio"],
  2: ["BOLOGNA - LAZIO", "BOLOGNA FC - LAZIO", "Bologna - Lazio", "Bologna FC - Lazio"],
  3: ["INTER - AC MONZA", "INTER - MONZA", "Inter - AC Monza", "Inter - Monza"],
  4: ["FROSINONE - JUVENTUS", "Frosinone - Juventus", "Frosinone Calcio - Juventus"],
  5: ["GENOA - NAPOLI", "Genoa - Napoli"],
  6: ["PARMA - CAGLIARI", "PARMA CALCIO - CAGLIARI", "Parma - Cagliari", "Parma Calcio - Cagliari Calcio"],
  7: ["TORINO - MILAN", "Torino - Milan"],
  8: ["UDINESE - COMO", "Udinese - Como"],
  9: ["VENEZIA - LECCE", "Venezia - Lecce"],
};

const abbina = (testo: unknown, partite: Partita[]) => abbinaPartitaConOrdine(testo, partite)[0];
const idDi = (p: Partita | null) => (p as { id?: number } | null)?.id;

/** partite_g1() di test_statistiche_nuove: formato {casa, ospite} gia' pulito. */
function partiteG1(): Partita[] {
  return G1_UFFICIALI.map(([c, sc, o, so], i) => ({ id: 100 + i, nome: `${c} - ${o}`, casa: { name: c, shortName: sc }, ospite: { name: o, shortName: so }, inizio: null }));
}
const squadraP = (name: string, shortName: string) => ({ name, shortName });

describe("abbinaPartita: formati", () => {
  it.each([
    "Atalanta - Sassuolo", "Atalanta-Sassuolo", "ATALANTA – SASSUOLO", "Atalanta vs Sassuolo", "atalanta VS. sassuolo",
    "Atalanta v Sassuolo", "Atalanta Sassuolo", "ATALANTA SASSUOLO CALCIO", "Atalanta BC Sassuolo", "  Atalanta   -   Sassuolo ",
    "Sassuolo - Atalanta", "Sassuolo Atalanta",
  ])("formati diversi, stessa partita: %j", (t) => expect(idDi(abbina(t, partiteG1()))).toBe(101));

  it("squadre con due parole e senza separatore", () => {
    expect(idDi(abbina("Udinese Como", partiteG1()))).toBe(108);
    expect(idDi(abbina("Venezia FC Lecce", partiteG1()))).toBe(109);
    expect(idDi(abbina("Inter AC Monza", partiteG1()))).toBe(103);
  });

  it("ordine invertito segnalato", () => {
    const g = partiteG1();
    expect(abbinaPartitaConOrdine("Atalanta Sassuolo", g)).toEqual([g[1], false]);
    expect(abbinaPartitaConOrdine("Sassuolo vs Atalanta", g)).toEqual([g[1], true]);
    expect(abbinaPartitaConOrdine("Boh", g)).toEqual([null, false]);
  });

  it("funziona anche sul formato grezzo di Football-Data", () => {
    const grezze: Partita[] = G1_UFFICIALI.map(([c, sc, o, so], i) => ({
      id: 100 + i, homeTeam: squadraP(c, sc), awayTeam: squadraP(o, so), status: "FINISHED", score: { fullTime: { home: 1, away: 0 } },
    }));
    const m = abbina("Atalanta Sassuolo", grezze)!;
    expect(m.homeTeam!.shortName).toBe("Atalanta");
    expect(m.awayTeam!.shortName).toBe("Sassuolo");
  });

  it.each(["", "   ", null, "-", "vs", "Roma", "Pisa Cremo", "Roma Roma", "Roma Lazio", "Roma Fiorentina Inter", "asdf qwer", "12345", "Atalanta - Sassuolo - Roma"])(
    "spazzatura o inesistente non si indovina: %j", (t) => expect(abbina(t, partiteG1())).toBeNull());

  it("candidato non unico non si indovina", () => {
    const doppie: Partita[] = [...partiteG1(), { id: 999, nome: "x", casa: squadraP("Atalanta BC", "Atalanta"), ospite: squadraP("US Sassuolo", "Sassuolo"), inizio: null }];
    expect(abbina("Atalanta Sassuolo", doppie)).toBeNull();
    expect(abbina("Sassuolo - Atalanta", doppie)).toBeNull();
  });

  it("nome ambiguo fra due squadre non si indovina", () => {
    const g: Partita[] = [
      { id: 1, casa: squadraP("AC Milan", "Milano"), ospite: squadraP("Torino FC", "Torino") },
      { id: 2, casa: squadraP("FC Internazionale Milano", "Milano"), ospite: squadraP("Torino FC", "Torino") },
    ];
    expect(abbina("Milano Torino", g)).toBeNull();
  });
});

describe("abbinaPartita: ripiego per prefisso", () => {
  const g = (): Partita[] => [
    { id: 1, casa: squadraP("Juventus FC", "Juventus"), ospite: squadraP("AC Milan", "Milan") },
    { id: 2, casa: squadraP("Hellas Verona FC", "Verona"), ospite: squadraP("Genoa CFC", "Genoa") },
    { id: 3, casa: squadraP("US Cremonese", "Cremonese"), ospite: squadraP("AS Roma", "Roma") },
    { id: 4, casa: squadraP("FC Internazionale Milano", "Inter"), ospite: squadraP("Torino FC", "Torino") },
  ];

  it.each([["Juve - Milan", 1], ["Milan Juve", 1], ["JUVE-MILAN", 1], ["Hellas - Genoa", 2], ["Hellas Genoa", 2], ["Genoa vs Hellas", 2], ["Cremo - Roma", 3]] as const)(
    "nomi abbreviati %s", (t, pid) => expect(idDi(abbina(t, g()))).toBe(pid));
  it("Hellas Verona Genoa", () => expect(idDi(abbina("Hellas Verona Genoa", g()))).toBe(2));

  it("prefisso condiviso da due squadre non si indovina", () => {
    const g2: Partita[] = [...g(),
      { id: 5, casa: squadraP("Veronese FC", "Veronese"), ospite: squadraP("US Lecce", "Lecce") },
      { id: 6, casa: squadraP("Veronetta FC", "Veronetta"), ospite: squadraP("US Lecce", "Lecce") }];
    expect(abbina("Veron - Lecce", g2)).toBeNull();
    expect(idDi(abbina("Veronese - Lecce", g2))).toBe(5);
  });
  it("prefisso troppo corto non basta", () => expect(abbina("Juv - Mil", g())).toBeNull());
  it("il nome esatto di un'altra squadra non si confonde", () => {
    expect(abbina("Milan - Torino", g())).toBeNull();
    expect(idDi(abbina("Inter - Torino", g()))).toBe(4);
  });
  it("l'esatto ha la precedenza", () => expect(idDi(abbina("Juventus - Milan", g()))).toBe(1));
});

describe("abbinaPartita: giornata 1 reale", () => {
  it("tutte le 29 scritture reali", () => {
    let n = 0;
    for (const [indice, scritture] of Object.entries(G1_SCRITTURE)) {
      for (const t of scritture) {
        expect(idDi(abbina(t, partiteG1())), t).toBe(100 + Number(indice));
        n++;
      }
    }
    expect(n).toBe(29);
  });
  it("squadre invertite", () => expect(idDi(abbina("Fiorentina - Roma", partiteG1()))).toBe(100));
  it("coppia che non esiste non si indovina", () => {
    expect(abbina("Lazio - Roma", partiteG1())).toBeNull();
    expect(abbina("Roma - Lazio", partiteG1())).toBeNull();
  });
  it("nessuna sottostringa", () => {
    expect(abbina("Milan - Monza", partiteG1())).toBeNull();
    expect(abbina("Inter Milan - Monza", partiteG1())).toBeNull();
    expect(idDi(abbina("Torino - Milan", partiteG1()))).toBe(107);
  });
  it("testo non riconosciuto", () => {
    for (const t of ["Pisa - Cremo", "", "Roma", "Roma - Fiorentina - Inter", "-", "Roma - "]) expect(abbina(t, partiteG1()), t).toBeNull();
  });
  it("due corrispondenze non si indovina", () => {
    const doppie: Partita[] = [...partiteG1(), { id: 999, nome: "AS Roma - ACF Fiorentina", casa: squadraP("AS Roma", "Roma"), ospite: squadraP("ACF Fiorentina", "Fiorentina"), inizio: null }];
    expect(abbina("Roma - Fiorentina", doppie)).toBeNull();
  });
  it("solo le partite della giornata passata", () => expect(abbina("Roma - Fiorentina", partiteG1().filter((p) => idDi(p) !== 100))).toBeNull());
  it("forma squadra", () => {
    expect(idDi(abbina("A.S. Roma - ACF Fiorentina", partiteG1()))).toBe(100);
    expect(formaSquadra("Bologna FC 1909")).toBe(formaSquadra("Bologna"));
    expect(formaSquadra("Bologna")).toBe("bologna");
    expect(formaSquadra("Como 1907")).toBe("como");
  });
});

// ---------------------------------------------------------------------------
// test_invarianti.py::TestIsolamentoGiornate — riga_e_della_giornata
// ---------------------------------------------------------------------------
function stagioneCompleta(): Cella[][] {
  const righe: Cella[][] = [[...INTESTAZIONE_GIOCATE]];
  for (let g = 1; g <= 38; g++) {
    const [casa, ospite] = g <= 19 ? [MILAN, INTER] : [INTER, MILAN];
    righe.push([`Giornata ${g}`, "MARIO", `${casa[1]} - ${ospite[1]}`, "Fisse", "1", "1,50", "", "", ""]);
  }
  return righe;
}

describe("isolamento delle giornate", () => {
  it.each(Array.from({ length: 38 }, (_, i) => i + 1))("ricalcolare la giornata %i tocca solo la sua riga", (giornata) => {
    const [casa, ospite] = giornata <= 19 ? [MILAN, INTER] : [INTER, MILAN];
    const e = calcola(String(giornata), [partita(casa, ospite, 2, 0)], stagioneCompleta());
    const attesa = giornata + 1; // 1 = intestazione
    expect([...righeTocccate(e)].filter((r) => r !== attesa), `altre giornate toccate`).toEqual([]);
  });

  it("nessuna giornata ne seleziona un'altra", () => {
    for (let g = 1; g <= 38; g++) for (let altra = 1; altra <= 38; altra++) {
      expect(rigaEDellaGiornata(`Giornata ${altra}`, g), `giornata ${g} vs 'Giornata ${altra}'`).toBe(g === altra);
    }
  });
});

// ---------------------------------------------------------------------------
// test_invarianti.py::TestInvariantiPunteggio
// ---------------------------------------------------------------------------
describe("invarianti del punteggio", () => {
  const VALIDI = ["1", "X", "2", "1X", "X2", "12", "GOAL", "NOGOAL", "PARI", "DISPARI", "OVER_2.5", "UNDER_2.5"];
  const risultati = (n: number) => Array.from({ length: n }, (_, a) => Array.from({ length: n }, (_, b) => [a, b] as const)).flat();

  it("ogni pronostico valido ha sempre un esito deciso (0-0 .. 4-4)", () => {
    for (const [gc, go] of risultati(5)) for (const p of VALIDI) {
      expect(["✅ VINTA", "❌ PERSA"], `${p} su ${gc}-${go}`).toContain(controllaEsito(p, gc, go));
    }
  });

  it("esiti complementari: vince esattamente uno (0-0 .. 3-3)", () => {
    for (const [gc, go] of risultati(4)) {
      for (const coppia of [["1", "X", "2"], ["GOAL", "NOGOAL"], ["PARI", "DISPARI"], ["OVER_2.5", "UNDER_2.5"]]) {
        expect(coppia.filter((p) => controllaEsito(p, gc, go).includes("VINTA")).length, `${gc}-${go} ${coppia}`).toBe(1);
      }
    }
  });

  it("la doppia chance vince se vince una delle due", () => {
    for (const [gc, go] of risultati(4)) {
      for (const [doppia, singoli] of [["1X", ["1", "X"]], ["X2", ["X", "2"]], ["12", ["1", "2"]]] as const) {
        const d = controllaEsito(doppia, gc, go).includes("VINTA");
        const s = singoli.some((x) => controllaEsito(x, gc, go).includes("VINTA"));
        expect(d, `${gc}-${go}: ${doppia}`).toBe(s);
      }
    }
  });

  it("i punti non sono mai negativi ne' assurdi", () => {
    for (const quota of ["1,50", "3,49", "3,50", "5,00"]) for (const p of [...VALIDI, "1+GOAL", "X2+OVER_2.5"]) {
      const punti = calcolaPunteggioPartita(p, estraiNumero(quota));
      expect(punti >= 0 && punti <= 12, `${p} @${quota} -> ${punti}`).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// test_invarianti.py::TestInvariantiScritture
// ---------------------------------------------------------------------------
describe("una partita non giocata non paga mai la Cassa", () => {
  it.each(["TIMED", "SCHEDULED", "IN_PLAY", "PAUSED", "POSTPONED", "SUSPENDED", "CANCELLED"])("stato %s", (stato) => {
    const righe: Cella[][] = [[...INTESTAZIONE_GIOCATE], ["Giornata 7", "MARIO", "Milan - Inter", "Fisse", "1", "1,50", "", "1.000,00", ""]];
    const e = calcola("7", [partita(MILAN, INTER, null, null, stato)], righe);
    expect(e.cassaNuove).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// test_invarianti.py::TestInvarianteNomePartitaIllegibile
// ---------------------------------------------------------------------------
describe("nome partita illeggibile", () => {
  it.each(["Boh", "", "Milan - Inter - Roma", "Pippo Pluto", "-", "Milan - Torino"])(
    "le altre righe si calcolano e %j va da verificare", (brutto) => {
      const righe: Cella[][] = [
        [...INTESTAZIONE_GIOCATE],
        ["Giornata 7", "MARIO", "Milan - Inter", "Fisse", "1", "1,50", "", "", ""],
        ["Giornata 7", "GIOVANNI", brutto, "Fisse", "1", "1,50", "", "", ""],
        ["Giornata 7", "LUCA", "Milan Inter", "Fisse", "1", "1,50", "", "", ""], // senza trattino ma leggibile
      ];
      const e = calcola("7", [partita(MILAN, INTER, 2, 0)], righe);
      const v = valori(e);
      expect(String(v["Giocate!G2"])).toContain("VINTA");
      expect(String(v["Giocate!G4"])).toContain("VINTA");
      expect(v["Giocate!G3"]).toBe(ESITO_DA_VERIFICARE);
      expect(v["Giocate!I3"]).toBe(0);
      expect(e.report).toContain("GIOVANNI");
      expect(e.report).toContain("NON INTERPRETABILI");
      expect(e.report.split("GIOVANNI")[1]!.split("\n\n")[0]).not.toContain("CHIUSA");
      expect(e.cassaNuove.every((c) => c[0] !== "Giornata 7" || !String(c[1]).includes("GIOVANNI"))).toBe(true);
    });

  it("riga gia' chiusa con nome illeggibile resta com'e'", () => {
    const righe: Cella[][] = [[...INTESTAZIONE_GIOCATE], ["Giornata 7", "MARIO", "Boh", "Fisse", "1", "1,50", "✅ VINTA", "", "3"]];
    const e = calcola("7", [partita(MILAN, INTER, 0, 2)], righe);
    expect(valori(e)).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// test_invarianti.py::TestInvariantiRitirati
// ---------------------------------------------------------------------------
describe("giocatori ritirati", () => {
  it.each([1, 2, 20])("il ricalcolo della giornata %i non tocca la riga del ritirato", (giornata) => {
    const classifica: Cella[][] = [
      ["Giocatore", "Punti Totali", "Giornata 1", "Giornata 2"],
      ["MARIO", "25", "15", "10"],
      ["MARIO (RITIRATO)", "90", "60", "30"],
    ];
    const [casa, ospite] = giornata <= 19 ? [MILAN, INTER] : [INTER, MILAN];
    const e = calcola(String(giornata), [partita(casa, ospite, 2, 0)], stagioneCompleta(), { righeClassifica: classifica });
    const scritta = e.classifica!;
    expect(scritta).not.toBeNull();
    const ritirato = scritta.filter((r) => r.length && r[0] === "MARIO (RITIRATO)");
    expect(ritirato.length).toBe(1);
    expect(ritirato[0]!.map(String).filter((x) => x !== "")).toEqual(["MARIO (RITIRATO)", "90", "60", "30"]);
    expect(scritta.length, "nessuna riga nuova per un giocatore gia' presente").toBe(3);
  });
});

// ---------------------------------------------------------------------------
// test_invarianti.py::TestInvarianteRigheTroncate
// ---------------------------------------------------------------------------
describe("righe troncate come le restituisce Sheets", () => {
  const RIGHE: Cella[][] = [
    [...INTESTAZIONE_GIOCATE],
    ["Giornata 11", "DARIO", "Milan - Inter", "Fisse", "1", "", "", "1442,78", ""],
    ["Giornata 11", "DARIO", "Juventus - Napoli", "Variabili", "UNDER_2.5", "", "", "", ""],
    ["Giornata 11", "DARIO", "Roma - Lazio", "Fisse", "X", "3,50", "", "", ""],
    ["Giornata 11", "MARIO", "Juventus - Napoli", "Variabili", "UNDER_2.5", "1,80", "", "1200,00", ""],
  ];
  const PARTITE = [partita(MILAN, INTER, 2, 0), partita(JUVENTUS, NAPOLI, 1, 0), partita(ROMA, LAZIO, 1, 1)];
  const calc = (righe: Cella[][]) => valori(calcola("11", PARTITE, righe));

  it("troncate = complete", () => expect(calc(RIGHE.map(troncata))).toEqual(calc(RIGHE)));

  it("la riga del sito senza quota viene calcolata", () => {
    const v = calc(RIGHE.map(troncata));
    expect(String(v["Giocate!G3"])).toContain("VINTA");
    expect(v["Giocate!I3"]).toBe(2);
    expect(String(v["Giocate!G4"])).toContain("VINTA");
    expect(v["Giocate!I4"], "la stella (3,50) deve raddoppiare i punti").toBe(8);
    for (let i = 2; i <= 5; i++) expect(`Giocate!G${i}` in v, `riga ${i} senza esito`).toBe(true);
  });

  it("una riga vuota o senza giocata non diventa un esito", () => {
    const righe = [...RIGHE, ["Giornata 11"], ["Giornata 11", "PAOLO"], ["Giornata 11", "", "Milan - Inter", "", "1"]];
    const v = calc(righe.map(troncata));
    for (const k of ["Giocate!G6", "Giocate!G7", "Giocate!G8"]) expect(k in v, k).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// test_girone_di_ritorno.py
// ---------------------------------------------------------------------------
describe("girone di ritorno", () => {
  it("andata e ritorno indipendenti, ordine diretto", () => {
    const righe: Cella[][] = [
      [...INTESTAZIONE_GIOCATE],
      ["Giornata 5", "MARIO", "Milan - Inter", "Fisse", "1", "1,80", "", "", ""],
      ["Giornata 24", "MARIO", "Inter - Milan", "Fisse", "X", "3,20", "", "", ""],
    ];
    const andata = valori(calcola("5", [partita(MILAN, INTER, 2, 1)], righe));
    expect(andata["Giocate!G2"]).toBe("✅ VINTA");
    expect(andata["Giocate!I2"]).toBe(4);
    expect("Giocate!G3" in andata).toBe(false);

    const ritorno = valori(calcola("24", [partita(INTER, MILAN, 0, 0)], righe));
    expect(ritorno["Giocate!G3"]).toBe("✅ VINTA");
    expect(ritorno["Giocate!I3"]).toBe(4);
    expect("Giocate!G2" in ritorno).toBe(false);
  });

  const riga24 = (): Cella[][] => [[...INTESTAZIONE_GIOCATE], ["Giornata 24", "LUCA", "Milan - Inter", "Fisse", "2", "2,10", "", "", ""]];

  it("ritorno con squadre scritte nell'ordine dell'andata", () => {
    const v = valori(calcola("24", [partita(INTER, MILAN, 0, 0)], riga24()));
    expect(v["Giocate!G2"]).toBe("❌ PERSA");
    expect(v["Giocate!I2"]).toBe(0);
  });

  it("ritorno con ordine vecchio e vittoria della squadra in trasferta", () => {
    expect(valori(calcola("24", [partita(INTER, MILAN, 0, 2)], riga24()))["Giocate!G2"]).toBe("❌ PERSA");
    const v2 = valori(calcola("24", [partita(MILAN, INTER, 0, 1)], riga24()));
    expect(v2["Giocate!G2"]).toBe("✅ VINTA");
    expect(v2["Giocate!I2"]).toBe(4);
  });

  it("nessuna collisione tra prefissi Milan e Inter", () => {
    const righe: Cella[][] = [[...INTESTAZIONE_GIOCATE], ["Giornata 10", "GIULIA", "Inter - Napoli", "Fisse", "1", "1,60", "", "", ""]];
    const v = valori(calcola("10", [partita(MILAN, NAPOLI, 1, 0), partita(INTER, NAPOLI, 3, 0)], righe));
    expect(v["Giocate!G2"]).toBe("✅ VINTA");
  });
});

// ---------------------------------------------------------------------------
// test_risultati_manuali.py
// ---------------------------------------------------------------------------
const VENEZIA = "Venezia FC";
const UDINESE = "Udinese Calcio";
const fd = (status = "TIMED", casa = 0, ospite = 0): Partita => ({
  id: 558537, utcDate: "2026-11-06T19:45:00Z", status,
  homeTeam: { id: 454, name: VENEZIA, shortName: "Venezia", tla: "VEN" },
  awayTeam: { id: 115, name: UDINESE, shortName: "Udinese", tla: "UDI" },
  score: { winner: null, fullTime: { home: casa, away: ospite } },
});
const MANUALE = { casa: VENEZIA, ospite: UDINESE, gol_casa: 2, gol_ospite: 1 };

describe("applicaRisultatiManuali", () => {
  it("sostituisce stato e punteggio e tiene gli altri campi", () => {
    const [m] = applicaRisultatiManuali([fd()], [MANUALE]);
    expect(m!.status).toBe("FINISHED");
    expect(m!.score!.fullTime).toEqual({ home: 2, away: 1 });
    expect(m!.homeTeam!.shortName).toBe("Venezia");
    expect(m!.id).toBe(558537);
  });
  it("vince anche su un FINISHED di Football-Data", () => {
    const [m] = applicaRisultatiManuali([fd("FINISHED", 1, 1)], [MANUALE]);
    expect(m!.score!.fullTime).toEqual({ home: 2, away: 1 });
  });
  it("senza Football-Data aggiunge la partita", () => {
    const [m] = applicaRisultatiManuali([], [MANUALE]);
    expect(m!.homeTeam!.name).toBe(VENEZIA);
    expect(m!.status).toBe("FINISHED");
  });
  it("non tocca l'elenco originale ne' le altre partite", () => {
    const altra: Partita = { ...fd(), id: 1, homeTeam: { name: "AS Roma" }, awayTeam: { name: "SS Lazio" } };
    const originali = [fd(), altra];
    const nuovi = applicaRisultatiManuali(originali, [MANUALE]);
    expect(originali[0]!.status).toBe("TIMED");
    expect(nuovi[1]).toBe(altra);
  });
  it("a parita' di partita vince l'ultimo", () => {
    const [m] = applicaRisultatiManuali([fd()], [MANUALE, { ...MANUALE, gol_casa: 3 }]);
    expect(m!.score!.fullTime).toEqual({ home: 3, away: 1 });
  });
});

describe("risultato manuale memorizzato nel foglio Stato", () => {
  const giocate = (): Cella[][] => [
    ["Giornata", "Giocatore", "Partita", "Tipologia", "Pronostico", "Quota", "Esito", "Vincita", "Punti"],
    ["Giornata 11", "CECILIA", "Venezia - Udinese", "Variabili", "GOAL", "1,87", "", "1613,62", ""],
    ["Giornata 11", "DARIO", "Venezia-Udinese", "Variabili", "UNDER_2.5", "", "", "1442,78", ""], // dal sito: senza quota
    ["Giornata 11", "MIRKO", "Venezia-Udinese", "Variabili", "GOAL", "", "", "", ""],
  ].map(troncata);
  const stato = (v: unknown): Cella[][] => [["Chiave", "Valore"], ["risultati_manuali", typeof v === "string" ? v : JSON.stringify(v)]];

  it("il ricalcolo successivo usa il risultato manuale (caso del 06/11)", () => {
    const v = valori(calcola("11", [fd("TIMED")], giocate(), { righeStato: stato({ "11": [MANUALE] }) }));
    expect(String(v["Giocate!G2"])).toContain("VINTA");
    expect(String(v["Giocate!G3"]), "2-1 sono tre gol: UNDER 2.5 perde").toContain("PERSA");
    expect(String(v["Giocate!G4"])).toContain("VINTA");
    expect(v["Giocate!I4"]).toBe(2);
  });

  it("il manuale di un'altra giornata non conta", () => {
    const v = valori(calcola("11", [fd("TIMED")], giocate(), { righeStato: stato({ "10": [MANUALE] }) }));
    for (const i of [2, 3, 4]) expect(String(v[`Giocate!G${i}`])).toContain("CORSO");
  });

  // applica_risultato_manuale e se_lo_stato_non_si_scrive: in TS il risultato appena inserito arriva come manualiExtra.
  it("il risultato appena inserito (manualiExtra) viene applicato", () => {
    const v = valori(calcola("11", [fd("TIMED")], giocate(), { manualiExtra: [MANUALE] }));
    expect(String(v["Giocate!G2"])).toContain("VINTA");
  });

  it("il risultato appena inserito vince su uno vecchio salvato", () => {
    const vecchio = { ...MANUALE, gol_casa: 0, gol_ospite: 0 };
    const v = valori(calcola("11", [fd("TIMED")], giocate(), { righeStato: stato({ "11": [vecchio] }), manualiExtra: [MANUALE] }));
    expect(String(v["Giocate!G3"]), "ha vinto il vecchio 0-0 salvato").toContain("PERSA");
  });

  it.each(["non json", "[1,2]", '{"11": "x"}', '{"11": [{"casa": "A"}]}'])("un valore rovinato non ferma il calcolo: %s", (rovinato) => {
    const v = valori(calcola("11", [fd("TIMED")], giocate(), { righeStato: stato(rovinato) }));
    for (const i of [2, 3, 4]) expect(String(v[`Giocate!G${i}`])).toContain("CORSO");
  });
});

// ---------------------------------------------------------------------------
// test_consistenza_inserimenti.py — parti che toccano il calcolo
// ---------------------------------------------------------------------------
describe("doppio caricamento e Cassa", () => {
  const MATCH = [partita(MILAN, INTER, 2, 0)];
  const punti = (righe: Cella[][]) => {
    const e = calcola("5", MATCH, [[...INTESTAZIONE_GIOCATE], ...righe]);
    return e.classifica!.find((r) => r[0] === "MARIO")![1];
  };

  it("righe duplicate nel foglio gonfiano i punti (50 -> 90)", () => {
    expect(punti(righeSchedinaVincente("MARIO"))).toBe(50);
    expect(punti([...righeSchedinaVincente("MARIO"), ...righeSchedinaVincente("MARIO")])).toBe(90);
  });

  it("la Cassa non paga due volte la stessa schedina", () => {
    const cassa: Cella[][] = [["Giornata", "Descrizione", "Entrate", "Saldo Totale"]];
    const giocate: Cella[][] = [[...INTESTAZIONE_GIOCATE], ...righeSchedinaVincente("MARIO")];
    const primo = calcola("5", MATCH, giocate, { righeCassa: cassa });
    expect(primo.cassaNuove.length).toBe(1);
    // il secondo giro vede la riga appena aggiunta in Cassa
    const secondo = calcola("5", MATCH, giocate, { righeCassa: [...cassa, ...primo.cassaNuove] });
    expect(secondo.cassaNuove).toEqual([]);
    const pagamenti = [...cassa, ...primo.cassaNuove, ...secondo.cassaNuove].filter((r) => String(r[1]).includes("chiude la schedina"));
    expect(pagamenti.length, "un solo versamento per la stessa schedina chiusa").toBe(1);
  });
});

// ---------------------------------------------------------------------------
// test_importazione_sito.py — punti di una schedina del sito nel foglio
// (le 10 righe sono quelle che importa_schedine_sito scrive, costruite a mano)
// ---------------------------------------------------------------------------
describe("schedina del sito dopo l'importazione", () => {
  it("i punti sono quelli del regolamento con la quota vera", () => {
    const pronostici: [string, string, string][] = [
      ["Combo", "1+UNDER_2.5", "3,75"], ["Fisse", "1", "1,50"], ["Fisse", "1", "1,50"], ["Fisse", "1", "1,50"], ["Fisse", "1", "1,50"],
      ["Doppie Chance", "1X", "1,20"], ["Doppie Chance", "1X", "1,20"], ["Variabili", "UNDER_2.5", "1,80"], ["Variabili", "GOAL", "1,90"], ["Variabili", "PARI", "1,90"],
    ];
    const righe: Cella[][] = [[...INTESTAZIONE_GIOCATE],
      ...pronostici.map(([tip, p, q], i): Cella[] => ["Giornata 5", "MARIO", "Milan-Inter", tip, p, q, "", i === 0 ? "150,50" : "", ""])];
    const e = calcola("5", [partita(MILAN, INTER, 2, 0)], righe);
    // Combo 6x2 (quota 3,75) + 4 fisse x4 + 2 doppie x1 + Under e Pari x2 (Goal perso)
    expect(e.classifica!.find((r) => r[0] === "MARIO")![1]).toBe(12 + 16 + 2 + 4);
  });
});
