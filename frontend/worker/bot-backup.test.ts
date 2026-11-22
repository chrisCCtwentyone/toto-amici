// Prove del backup del lunedi': formato uguale a task_backup_periodico, invio del documento, costo di CPU.
import { describe, expect, it } from "vitest";
import { costruisciBackup } from "./bot/backup";
import { leggiFogliBackupConToken } from "./bot/google";
import { costruisciRiepilogo, decidiRiepilogo } from "./bot/riepilogo";
import { inviaDocumento } from "./bot/telegram";

describe("costruisciBackup", () => {
  it("caso piccolo: nome, JSON con indent 2, didascalia (data di Roma)", () => {
    // 2026-12-14 23:30:05 UTC = 15/12 00:30:05 a Roma (inverno, UTC+1): conta la data di Roma.
    const r = costruisciBackup({ giocate: [["Giornata 1", "è"], ["x"]], classifica: [], cassa: [["a", "b"]] }, Date.UTC(2026, 11, 14, 23, 30, 5));
    expect(r.nomeFile).toBe("backup_toto_amici_2026-12-15.json");
    expect(r.didascalia).toBe("💾 Backup — 2026-12-15\n2 righe in Giocate.");
    expect(r.contenuto).toBe(
      '{\n  "esportato_il": "2026-12-15 00:30:05",\n  "giocate": [\n    [\n      "Giornata 1",\n      "è"\n    ],\n    [\n      "x"\n    ]\n  ],\n  "classifica": [],\n  "cassa": [\n    [\n      "a",\n      "b"\n    ]\n  ]\n}',
    );
  });
  it("fogli vuoti", () => {
    const r = costruisciBackup({ giocate: [], classifica: [], cassa: [] }, Date.UTC(2027, 6, 5, 7, 0, 0));
    expect(r.didascalia).toBe("💾 Backup — 2027-07-05\n0 righe in Giocate.");
    expect(JSON.parse(r.contenuto)).toEqual({ esportato_il: "2027-07-05 09:00:00", giocate: [], classifica: [], cassa: [] });
  });
});

describe("leggiFogliBackupConToken", () => {
  it("una GET sui tre range; un foglio senza values e' []", async () => {
    const chiamate: { url: string; init: RequestInit }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      chiamate.push({ url, init });
      return new Response(JSON.stringify({ valueRanges: [{ values: [["a"]] }, {}, { values: [["c"]] }] }));
    }) as unknown as typeof fetch;
    expect(await leggiFogliBackupConToken("ID", "tok", f)).toEqual({ giocate: [["a"]], classifica: [], cassa: [["c"]] });
    expect(chiamate).toHaveLength(1);
    expect(chiamate[0]!.url).toBe("https://sheets.googleapis.com/v4/spreadsheets/ID/values:batchGet?ranges=Giocate!A%3AI&ranges=Classifica&ranges=Cassa!A%3AD");
    expect(chiamate[0]!.init.method).toBeUndefined();
    expect((chiamate[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
  });
  it("risposta inattesa: errore", async () => {
    const f = (async () => new Response(JSON.stringify({ valueRanges: [] }))) as unknown as typeof fetch;
    await expect(leggiFogliBackupConToken("ID", "tok", f)).rejects.toThrow("inattesa");
  });
});

describe("inviaDocumento", () => {
  it("multipart con chat_id, caption, parse_mode e il file", async () => {
    const viste: { url: string; body: FormData }[] = [];
    const f = (async (url: string, init: RequestInit) => { viste.push({ url, body: init.body as FormData }); return new Response("{}"); }) as unknown as typeof fetch;
    await inviaDocumento("T", 42, "b.json", '{"a":1}', "💾 Backup", f);
    expect(viste).toHaveLength(1);
    expect(viste[0]!.url).toBe("https://api.telegram.org/botT/sendDocument");
    const b = viste[0]!.body;
    expect(b.get("chat_id")).toBe("42");
    expect(b.get("caption")).toBe("💾 Backup");
    expect(b.get("parse_mode")).toBe("Markdown");
    const file = b.get("document") as File;
    expect(file.name).toBe("b.json");
    expect(await file.text()).toBe('{"a":1}');
  });
  it("400 sul Markdown: riprova senza parse_mode; altri errori salgono", async () => {
    const viste: FormData[] = [];
    let n = 0;
    const f = (async (_u: string, init: RequestInit) => {
      viste.push(init.body as FormData);
      return n++ === 0 ? new Response("{}", { status: 400 }) : new Response("{}");
    }) as unknown as typeof fetch;
    await inviaDocumento("T", 1, "b.json", "x", "c_", f);
    expect(viste).toHaveLength(2);
    expect(viste[1]!.has("parse_mode")).toBe(false);
    expect(viste[1]!.get("caption")).toBe("c_");
    expect(await (viste[1]!.get("document") as File).text()).toBe("x");
    const f403 = (async () => new Response("{}", { status: 403 })) as unknown as typeof fetch;
    await expect(inviaDocumento("T", 1, "b.json", "x", "c", f403)).rejects.toThrow("403");
  });
});

describe("costo di CPU (fine stagione sintetica)", () => {
  const giocate: string[][] = [["Giornata", "Giocatore", "Partita", "Pronostico", "Quota", "Punti", "Esito", "Data", "Note"]];
  for (let g = 1; g <= 38; g++) for (let p = 0; p < 10; p++) for (let r = 0; r < 10; r++) {
    giocate.push([`Giornata ${g}`, `GIOCATORE${p}`, `Squadra Casa ${r} - Squadra Ospite ${r}`, "1X + Over 1,5", "1,85", "1,85", "✅ VINTA", "2026-10-03", ""]);
  }
  const classifica = [["Giocatore", "Punti Totali", ...Array.from({ length: 38 }, (_, i) => `Giornata ${i + 1}`)],
    ...Array.from({ length: 10 }, (_, p) => [`GIOCATORE${p}`, String(100 + p), ...Array.from({ length: 38 }, () => "3")])];
  const cassa = [["Data", "Descrizione", "Importo", "Saldo"], ...Array.from({ length: 200 }, (_, i) => [`Giornata ${(i % 38) + 1}`, "x", "-2,00", "1.674,56"])];

  it("misura costruisciBackup e riepilogo (stampa i ms)", () => {
    costruisciBackup({ giocate, classifica, cassa }, Date.now()); // riscaldamento
    const prova = <T,>(f: () => T) => { const t = performance.now(); f(); return performance.now() - t; };
    const ms = (v: number[]) => (v.sort((a, b) => a - b)[Math.floor(v.length / 2)] ?? 0).toFixed(2);
    const backup = Array.from({ length: 11 }, () => prova(() => costruisciBackup({ giocate, classifica, cassa }, Date.now())));
    const riep = Array.from({ length: 11 }, () => prova(() => decidiRiepilogo({ giornata: 38, righeGiocate: giocate, righeClassifica: classifica, righeCassa: cassa, ultimoInviato: null })));
    const solo = Array.from({ length: 11 }, () => prova(() => costruisciRiepilogo(38, classifica, cassa)));
    const kb = (costruisciBackup({ giocate, classifica, cassa }, 0).contenuto.length / 1024).toFixed(0);
    console.log(`CPU (mediana su 11): backup ${ms(backup)} ms (${giocate.length} righe, ${kb} KB), decidiRiepilogo ${ms(riep)} ms, costruisciRiepilogo ${ms(solo)} ms`);
    expect(giocate.length).toBe(3801);
  });
});
