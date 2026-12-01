// Prove della macchina a stati delle conversazioni (passo 10): funzione pura, a tabella.
import { describe, expect, it } from "vitest";
import {
  leggiRisultatoManuale, SCADENZA_CONVERSAZIONE_MS, TESTO_ANNULLATO, TESTO_NO_FOTO,
  transizione, ultimoCalcioInizioPassato, type Evento, type NomeStato, type PartitaFD, type StatoConversazione,
} from "./bot/conversazione";

const T0 = Date.UTC(2026, 10, 22, 12, 0, 0);
const st = (stato: NomeStato, extra: Partial<StatoConversazione> = {}): StatoConversazione =>
  ({ stato, file_id: [], aggiornato_il: T0, ...extra });
const cb = (data: string): Evento => ({ tipo: "callback", data });
const partita = { casa: "Inter", ospite: "Milan", casa_full: "FC Internazionale Milano", ospite_full: "AC Milan" };
const dati: PartitaFD[] = [
  { utcDate: "2026-11-22T14:00:00Z", homeTeam: { name: "FC Internazionale Milano", shortName: "Inter" }, awayTeam: { name: "AC Milan", shortName: "Milan" } },
  { utcDate: "2026-11-22T19:45:00Z", homeTeam: { name: "Juventus FC" }, awayTeam: { name: "SSC Napoli", shortName: "" } },
];

describe("callback: tabella delle transizioni", () => {
  const casi: [string, StatoConversazione, string, NomeStato | null, string?][] = [
    ["menu -> carica", st("MENU"), "menu_carica", "ATTESA_FOTO", "Invio Foto Multiple"],
    ["menu -> aggiorna", st("MENU"), "menu_aggiorna", "SCELTA_GIORNATA_UPDATE", "Quale **Giornata** vuoi aggiornare"],
    ["menu -> manuale", st("MENU"), "menu_manuale", "SCELTA_GIORNATA_MANUALE", "Inserimento Risultato Manuale"],
    ["menu -> chiave: chiude", st("MENU"), "menu_cambia_key", null, "bot vero"],
    ["foto: fine senza foto resta", st("ATTESA_FOTO"), "fine_invio_foto", "ATTESA_FOTO", "Non hai inviato nessuna foto"],
    ["foto: fine con foto", st("ATTESA_FOTO", { file_id: ["a"] }), "fine_invio_foto", "SCELTA_GIORNATA", "A quale **Giornata**"],
    ["giornata: cambia", st("SCELTA_GIORNATA"), "cambia_giornata", "SCELTA_GIORNATA", "A quale **Giornata**"],
    ["giornata ok -> giocatore", st("SCELTA_GIORNATA"), "giornataok_9", "SCELTA_GIOCATORE", "Giornata: 9"],
    ["giocatore -> conferma", st("SCELTA_GIOCATORE", { giornata: "9", file_id: ["a", "b"] }), "giocatore_mario", "CONFERMA",
      "👤 **Mario** - 📅 **Giornata 9** (2 foto)?"],
    ["conferma si: si ferma prima di Gemini", st("CONFERMA", { giornata: "9", giocatore: "mario" }), "conferma_si", null, TESTO_NO_FOTO],
    ["conferma no", st("CONFERMA"), "conferma_no", null, TESTO_ANNULLATO],
    ["manuale: partita -> attesa risultato", st("SCELTA_PARTITA_MANUALE", { giornata: "3", partite: [partita] }), "manualep_0", "ATTESA_RISULTATO", "`golInter-golMilan`"],
    ["conferma manuale si: applica", st("CONFERMA_RISULTATO", { partita, giornata: "3", risultato: { gol_casa: 2, gol_ospite: 1 } }), "confermamanuale_si", null, "Applico il risultato"],
    ["conferma manuale si senza dati: annulla", st("CONFERMA_RISULTATO", { partita }), "confermamanuale_si", null, TESTO_ANNULLATO],
    ["conferma manuale no", st("CONFERMA_RISULTATO", { partita }), "confermamanuale_no", null, TESTO_ANNULLATO],
  ];
  it.each(casi)("%s", (_n, stato, data, atteso, testo) => {
    const e = transizione(stato, cb(data), T0 + 1000);
    expect(e.stato?.stato ?? null).toBe(atteso);
    if (testo) expect(e.risposte[0]!.testo).toContain(testo);
    expect(e.risposte[0]!.modifica).toBe(true);
    if (e.stato) expect(e.stato.aggiornato_il).toBe(T0 + 1000);
  });

  it("giornata scelta: chiede le partite e aspetta i dati, senza rispondere", () => {
    const e = transizione(st("SCELTA_GIORNATA", { file_id: ["a"] }), cb("giornata_7"), T0);
    expect(e.serve).toEqual({ tipo: "partite", giornata: 7 });
    expect(e.stato).toMatchObject({ stato: "SCELTA_GIORNATA", giornata: "7", attesa: "partite_schedina" });
    expect(e.risposte).toEqual([]);
  });
  it("aggiorna: giornata scelta chiude e chiede il confronto", () => {
    const e = transizione(st("SCELTA_GIORNATA_UPDATE"), cb("update_12"), T0);
    expect(e.stato).toBeNull();
    expect(e.serve).toEqual({ tipo: "confronto", giornata: 12 });
  });
  it("manuale: giornata scelta chiede le partite", () => {
    const e = transizione(st("SCELTA_GIORNATA_MANUALE"), cb("manualeg_5"), T0);
    expect(e.serve).toEqual({ tipo: "partite", giornata: 5 });
    expect(e.risposte[0]!.testo).toContain("Recupero le partite della Giornata 5");
  });
});

describe("tastiere identiche al Python", () => {
  it("giornate: righe da 5 e ultima 36-38, poi Annulla", () => {
    const k = transizione(st("MENU"), cb("menu_manuale"), T0).risposte[0]!.tastiera!;
    expect(k).toHaveLength(9);
    expect(k[0]!.map((b) => b.callback_data)).toEqual(["manualeg_1", "manualeg_2", "manualeg_3", "manualeg_4", "manualeg_5"]);
    expect(k[7]!.map((b) => b.text)).toEqual(["36", "37", "38"]);
    expect(k[8]!).toEqual([{ text: "❌ Annulla", callback_data: "annulla_azione" }]);
  });
  it("giocatori: 4 per riga, 16 giocatori, callback minuscolo", () => {
    const k = transizione(st("SCELTA_GIORNATA"), cb("giornataok_2"), T0).risposte[0]!.tastiera!;
    expect(k).toHaveLength(5);
    expect(k[0]!).toEqual([
      { text: "Cecilia", callback_data: "giocatore_cecilia" }, { text: "Dario", callback_data: "giocatore_dario" },
      { text: "Davide", callback_data: "giocatore_davide" }, { text: "Fazio", callback_data: "giocatore_fazio" },
    ]);
  });
  it("/start: il bottone chiave API solo all'owner", () => {
    const righe = (owner: boolean) => transizione(null, { tipo: "comando", comando: "start", owner }, T0).risposte[0]!.tastiera!.length;
    expect(righe(false)).toBe(3);
    expect(righe(true)).toBe(4);
  });
});

describe("raccolta foto", () => {
  it("accumula i file_id e conta", () => {
    let s: StatoConversazione | null = st("ATTESA_FOTO");
    for (const f of ["f1", "f2"]) s = transizione(s, { tipo: "foto", file_id: f }, T0).stato;
    expect(s?.file_id).toEqual(["f1", "f2"]);
    const e = transizione(s, { tipo: "foto", file_id: "f3" }, T0);
    expect(e.risposte[0]!.testo).toBe("📸 Foto #3 ricevuta! Mandane altre oppure clicca **Finito**.");
    expect(e.risposte[0]!.tastiera![0]![0]!.text).toBe("✅ Finito (Inviate 3 foto)");
  });
});

describe("dati delle partite", () => {
  const attendi = (g: string, attesa: "partite_schedina" | "partite_manuale") => st("SCELTA_GIORNATA", { giornata: g, attesa });
  it("schedina: giornata gia' finita -> doppia conferma con ora di Roma", () => {
    const e = transizione(attendi("9", "partite_schedina"), { tipo: "dati", partite: dati }, Date.UTC(2026, 10, 23));
    expect(e.stato?.stato).toBe("SCELTA_GIORNATA");
    expect(e.risposte[0]!.testo).toContain("la Giornata 9 è già finita* (ultima partita iniziata il 22/11 alle 20:45)");
    expect(e.risposte[0]!.tastiera!.map((r) => r[0]!.callback_data)).toEqual(["giornataok_9", "cambia_giornata", "annulla_azione"]);
  });
  it("schedina: giornata non ancora finita, o API muta -> chiede il giocatore", () => {
    for (const partite of [dati, null, []]) {
      const e = transizione(attendi("9", "partite_schedina"), { tipo: "dati", partite }, Date.UTC(2026, 10, 22, 10));
      expect(e.stato?.stato).toBe("SCELTA_GIOCATORE");
      expect(e.stato?.attesa).toBeUndefined();
    }
  });
  it("manuale: elenco partite con shortName o name", () => {
    const e = transizione(attendi("4", "partite_manuale"), { tipo: "dati", partite: dati }, T0);
    expect(e.stato?.stato).toBe("SCELTA_PARTITA_MANUALE");
    expect(e.risposte[0]!.tastiera!.map((r) => r[0]!)).toEqual([
      { text: "Inter - Milan", callback_data: "manualep_0" }, { text: "Juventus FC - SSC Napoli", callback_data: "manualep_1" },
      { text: "❌ Annulla", callback_data: "annulla_azione" },
    ]);
    expect(e.stato?.partite?.[0]?.casa_full).toBe("FC Internazionale Milano");
  });
  it("manuale: API muta -> avviso e conversazione chiusa", () => {
    for (const partite of [null, []]) {
      const e = transizione(attendi("4", "partite_manuale"), { tipo: "dati", partite }, T0);
      expect(e.stato).toBeNull();
      expect(e.risposte[0]!.testo).toContain("Non riesco a recuperare l'elenco partite");
      expect(e.risposte[0]!.modifica).toBeUndefined();
    }
  });
  it("in attesa dei dati ogni altro evento e' ignorato", () => {
    const s = attendi("9", "partite_schedina");
    expect(transizione(s, cb("giornata_3"), T0 + 5)).toEqual({ stato: s, risposte: [] });
  });
  it("ultimoCalcioInizioPassato: orario assente o rotto -> null", () => {
    expect(ultimoCalcioInizioPassato([{ homeTeam: {}, awayTeam: {} }], T0)).toBeNull();
    expect(ultimoCalcioInizioPassato([], T0)).toBeNull();
  });
});

describe("risultato manuale", () => {
  const attesa = st("ATTESA_RISULTATO", { giornata: "3", partita });
  it.each([["2-1", 2, 1], ["2 – 1", 2, 1], ["0:0", 0, 0], ["​3 — 4 ", 3, 4]])("accetta %j", (t, a, b) => {
    const e = transizione(attesa, { tipo: "testo", testo: t }, T0);
    expect(e.stato).toMatchObject({ stato: "CONFERMA_RISULTATO", risultato: { gol_casa: a, gol_ospite: b } });
    expect(e.risposte[0]!.testo).toContain(`**Inter ${a} - ${b} Milan**\n📅 Giornata 3`);
    expect(e.risposte[0]!.tastiera![1]![0]!.callback_data).toBe("confermamanuale_no");
  });
  it("formato non valido: ripete la domanda, escapa il testo", () => {
    const e = transizione(attesa, { tipo: "testo", testo: "ciao_mondo" }, T0 + 9);
    expect(e.stato?.stato).toBe("ATTESA_RISULTATO");
    expect(e.risposte[0]!.testo).toContain("«ciao\\_mondo»");
    expect(e.risposte[0]!.testo).toContain("Riprova per **Inter - Milan**:");
  });
  it("gol non plausibili", () => {
    const e = transizione(attesa, { tipo: "testo", testo: "21-0" }, T0);
    expect(e.stato?.stato).toBe("ATTESA_RISULTATO");
    expect(e.risposte[0]!.testo).toContain("Numero di gol non plausibile");
  });
  it("leggiRisultatoManuale rifiuta il resto", () => {
    for (const t of ["", "2", "2-1-3", "100-1", "a-b", "2 - 1 ok"]) expect(leggiRisultatoManuale(t)).toBeNull();
  });
});

describe("scadenza a 24 ore", () => {
  const s = st("ATTESA_FOTO", { file_id: ["a"] });
  it("23h59 ancora valida", () => {
    const e = transizione(s, { tipo: "foto", file_id: "b" }, T0 + SCADENZA_CONVERSAZIONE_MS - 60_000);
    expect(e.stato?.file_id).toEqual(["a", "b"]);
  });
  it("24h00 scaduta: evento ignorato e stato cancellato", () => {
    const e = transizione(s, { tipo: "foto", file_id: "b" }, T0 + SCADENZA_CONVERSAZIONE_MS);
    expect(e).toEqual({ stato: null, risposte: [] });
  });
  it("/start riparte anche da una conversazione scaduta", () => {
    const e = transizione(s, { tipo: "comando", comando: "start" }, T0 + SCADENZA_CONVERSAZIONE_MS * 3);
    expect(e.stato).toMatchObject({ stato: "MENU", file_id: [] });
  });
});

const TUTTI: NomeStato[] = ["MENU", "ATTESA_FOTO", "SCELTA_GIORNATA", "SCELTA_GIOCATORE", "CONFERMA", "SCELTA_GIORNATA_UPDATE",
  "SCELTA_GIORNATA_MANUALE", "SCELTA_PARTITA_MANUALE", "ATTESA_RISULTATO", "CONFERMA_RISULTATO"];

describe("/cancel e /start", () => {
  it.each(TUTTI)("/cancel da %s chiude con il testo del Python", (nome) => {
    const e = transizione(st(nome, { partita }), { tipo: "comando", comando: "cancel" }, T0);
    expect(e).toEqual({ stato: null, risposte: [{ testo: TESTO_ANNULLATO, modifica: false }] });
  });
  it("/cancel senza conversazione: niente", () => {
    expect(transizione(null, { tipo: "comando", comando: "cancel" }, T0)).toEqual({ stato: null, risposte: [] });
  });
  it.each(TUTTI)("/start da %s riparte da MENU", (nome) => {
    expect(transizione(st(nome), { tipo: "comando", comando: "start" }, T0).stato?.stato).toBe("MENU");
  });
  it.each(TUTTI.filter((n) => n !== "MENU" && n !== "CONFERMA_RISULTATO"))("annulla_azione da %s", (nome) => {
    const e = transizione(st(nome, { partita }), cb("annulla_azione"), T0);
    expect(e).toEqual({ stato: null, risposte: [{ testo: TESTO_ANNULLATO, modifica: true }] });
  });
});

describe("input inatteso: ignorato, stato intatto", () => {
  const inattesi: Evento[] = [cb("boh"), cb("giornata_99"), cb("giocatore_pippo"), { tipo: "foto", file_id: "x" }, { tipo: "testo", testo: "ciao" },
    { tipo: "comando", comando: "status" }, { tipo: "dati", partite: dati }];
  const eccezioni = (n: NomeStato, e: Evento) => (n === "ATTESA_FOTO" && e.tipo === "foto") || (n === "ATTESA_RISULTATO" && e.tipo === "testo");
  for (const nome of TUTTI) {
    it(`in ${nome}`, () => {
      const s = st(nome, { partita, partite: [partita], giornata: "3" });
      for (const ev of inattesi.filter((e) => !eccezioni(nome, e))) expect(transizione(s, ev, T0 + 1)).toEqual({ stato: s, risposte: [] });
    });
  }
  it("annulla_azione in CONFERMA_RISULTATO e in MENU non fa niente (come il Python)", () => {
    for (const n of ["CONFERMA_RISULTATO", "MENU"] as const) {
      const s = st(n, { partita });
      expect(transizione(s, cb("annulla_azione"), T0)).toEqual({ stato: s, risposte: [] });
    }
  });
});

describe("nomi squadra nei messaggi (R14)", () => {
  const strana = { casa: "Atletico_Nord", ospite: "Real*Sud", casa_full: "Atletico_Nord", ospite_full: "Real*Sud" };
  it("fuori dai backtick sono escapati; dentro i backtick non compare nessun backslash", () => {
    const scelta = transizione(st("SCELTA_PARTITA_MANUALE", { partite: [strana] }), cb("manualep_0"), T0);
    const t = scelta.risposte[0]!.testo;
    expect(t).toContain("**Atletico\\_Nord - Real\\*Sud**");
    expect(t).toContain("`golAtletico_Nord-golReal*Sud`");
    const conferma = transizione(st("ATTESA_RISULTATO", { partita: strana, giornata: "9" }), { tipo: "testo", testo: "2-1" }, T0);
    expect(conferma.risposte[0]!.testo).toContain("**Atletico\\_Nord 2 - 1 Real\\*Sud**");
  });
});
