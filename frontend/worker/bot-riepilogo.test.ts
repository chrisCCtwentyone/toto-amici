// Prove del riepilogo di fine giornata (testi attesi scritti a mano seguendo costruisci_riepilogo_whatsapp di bot_telegram.py).
import { describe, expect, it } from "vitest";
import { costruisciRiepilogo, decidiRiepilogo } from "./bot/riepilogo";
import { inviaMessaggioSenzaFormato } from "./bot/telegram";

const CLASSIFICA = [
  ["Giocatore", "Punti Totali", "Giornata 1", "Giornata 2"],
  ["MARIO", "45", "10", "20"],
  ["luigi", "50", "30", "20"],
  ["ANNA", "40", "0", "0"],
  ["", "", ""],
  ["PULIZZER (RITIRATO)", "12", "5"],
];
const CASSA = [
  ["Data", "Descrizione", "Importo", "Saldo"],
  ["Giornata 2", "mario chiude la schedina", "+10", "1.674,56"],
];

describe("costruisciRiepilogo", () => {
  it("caso completo con ritirato, schedina chiusa e cassa", () => {
    expect(costruisciRiepilogo(2, CLASSIFICA, CASSA)).toBe(
      "📊 *Giornata 2 — Riepilogo finale*\n\n🥇 Luigi - 50 pt (+20)\n🥈 Mario - 45 pt (+20)\n🥉 Anna - 40 pt\n———\n🚪 Pulizzer (ritirato) - 12 pt\n\n🏆 *Schedina chiusa:* Mario (+10 pt bonus)\n💰 *Fondo Cassa:* 1.674,56\n\n⚽ Prossima giornata in arrivo!",
    );
  });
  it("righe tagliate, rinviate al singolare, 4 giocatori, ultima riga cassa Saldo Totale", () => {
    const cl = [["Giocatore", "Punti", "Giornata 3"], ["A", "10"], ["B", "9", "3"], ["C", "8", "0"], ["D"]];
    expect(costruisciRiepilogo(3, cl, [["x", "y", "z", "Saldo Totale"]], 1)).toBe(
      "📊 *Giornata 3 — Riepilogo finale*\n\n🥇 A - 10 pt\n🥈 B - 9 pt (+3)\n🥉 C - 8 pt\n4° D - 0 pt\n\n⏸️ _1 evento in attesa di recupero: i punti verranno assegnati a partita giocata._\n\n⚽ Prossima giornata in arrivo!",
    );
    expect(costruisciRiepilogo(3, cl, [], 2)).toContain("2 eventi in attesa");
  });
  it("niente testo: classifica vuota, senza colonna della giornata, solo ritirati", () => {
    expect(costruisciRiepilogo(2, null, CASSA)).toBeNull();
    expect(costruisciRiepilogo(2, [["Giocatore"]], CASSA)).toBeNull();
    expect(costruisciRiepilogo(9, CLASSIFICA, CASSA)).toBeNull();
    expect(costruisciRiepilogo(2, [["G", "P", "Giornata 2"], ["X (RITIRATO)", "5"]], CASSA)).toBeNull();
  });
  it("a pari punti resta l'ordine del foglio; Giornata 1 non confonde Giornata 12", () => {
    const cl = [["G", "P", "Giornata 12"], ["B", "5", "1"], ["A", "5", "2"]];
    expect(costruisciRiepilogo(12, cl, [["Giornata 1", "z chiude la schedina"]])).toBe(
      "📊 *Giornata 12 — Riepilogo finale*\n\n🥇 B - 5 pt (+1)\n🥈 A - 5 pt (+2)\n\n⚽ Prossima giornata in arrivo!",
    );
  });
});

describe("decidiRiepilogo", () => {
  const g = (esito: string | undefined, giornata = "Giornata 2") => (esito === undefined ? [giornata, "", "P"] : [giornata, "", "P", "", "", "", esito]);
  const base = { giornata: 2, righeClassifica: CLASSIFICA, righeCassa: CASSA, ultimoInviato: null };

  it("tutto concluso: invia", () => {
    const r = decidiRiepilogo({ ...base, righeGiocate: [g("✅ VINTA"), g("❌ PERSA")] });
    expect(r).toEqual({ invia: true, testo: costruisciRiepilogo(2, CLASSIFICA, CASSA, 0) });
  });
  it("nessuna schedina (foglio vuoto o altra giornata)", () => {
    for (const righeGiocate of [null, [], [g("✅ VINTA", "Giornata 12")]]) {
      expect(decidiRiepilogo({ ...base, righeGiocate })).toMatchObject({ invia: false, motivo: "nessuna_schedina", messaggio: "ℹ️ Nessuna schedina ancora caricata per la Giornata 2." });
    }
  });
  it("eventi in corso: conta quelli ancora aperti", () => {
    expect(decidiRiepilogo({ ...base, righeGiocate: [g("⏳ IN CORSO"), g("✅ VINTA"), g("⏳ IN CORSO")] })).toMatchObject({
      invia: false, motivo: "in_corso", messaggio: "⏳ Giornata 2 non ancora conclusa: 2 eventi ancora IN CORSO.",
    });
  });
  it("riga tagliata senza esito: non e' IN CORSO", () => {
    expect(decidiRiepilogo({ ...base, righeGiocate: [g(undefined)] })).toMatchObject({ invia: true });
  });
  it("doppioni: gia' mandato, a meno di forza", () => {
    const righeGiocate = [g("✅ VINTA")];
    expect(decidiRiepilogo({ ...base, righeGiocate, ultimoInviato: "2" })).toMatchObject({ invia: false, motivo: "gia_mandato", messaggio: "ℹ️ Il riepilogo della Giornata 2 è già stato mandato." });
    expect(decidiRiepilogo({ ...base, righeGiocate, ultimoInviato: 2 })).toMatchObject({ invia: false, motivo: "gia_mandato" });
    expect(decidiRiepilogo({ ...base, righeGiocate, ultimoInviato: 2, forza: true })).toMatchObject({ invia: true });
    expect(decidiRiepilogo({ ...base, righeGiocate, ultimoInviato: 1 })).toMatchObject({ invia: true });
  });
  it("rinviate contate nel testo; classifica senza la giornata: silenzio", () => {
    const r = decidiRiepilogo({ ...base, righeGiocate: [g("✅ VINTA"), g("⏸️ RINVIATA")] });
    expect(r).toMatchObject({ invia: true });
    expect((r as { testo: string }).testo).toContain("1 evento in attesa");
    expect(decidiRiepilogo({ ...base, righeClassifica: null, righeGiocate: [g("✅ VINTA")] })).toEqual({ invia: false, motivo: "senza_testo", messaggio: null });
  });
});

describe("inviaMessaggioSenzaFormato", () => {
  it("niente parse_mode", async () => {
    const corpi: unknown[] = [];
    const f = (async (_u: unknown, init: RequestInit) => { corpi.push(JSON.parse(String(init.body))); return new Response("{}"); }) as typeof fetch;
    await inviaMessaggioSenzaFormato("T", 5, "*x*", f);
    expect(corpi).toEqual([{ chat_id: 5, text: "*x*" }]);
  });
});
