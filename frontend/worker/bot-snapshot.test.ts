// Prove del costruttore dello snapshot (porting di statistiche.py): i file golden sono l'uscita del Python sugli stessi dati.
// Lo snapshot deve essere identico (toEqual), con gli stessi avvisi, la stessa impronta e lo stesso segnale.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { costruisciSegnale, costruisciSnapshotConAvvisi, improntaSnapshot, serializzaSnapshot } from "./bot/snapshot";

type Golden = {
  input: { classifica: string[][]; cassa: string[][]; giocate: string[][]; partiteFd: unknown; adesso: string };
  snapshot: Record<string, unknown>; avvisi: string[]; impronta: string; segnale: Record<string, unknown>; adessoSegnale: string;
};
const NOMI = ["base", "stagione-5", "stagione-12", "stagione-20-senza-ritirato", "stagione-38"] as const;
const carica = (nome: string): Golden => JSON.parse(readFileSync(join(__dirname, "bot", "snapshot", "golden", `${nome}.json`), "utf8")) as Golden;
const copia = <T>(v: T): T => structuredClone(v);

describe("costruttore dello snapshot: uguale al Python sui golden", () => {
  for (const nome of NOMI) {
    describe(nome, () => {
      const g = carica(nome);
      const { classifica, cassa, giocate, partiteFd, adesso } = g.input;
      const costruito = costruisciSnapshotConAvvisi(classifica, cassa, giocate, partiteFd, new Date(adesso));

      it("snapshot identico", () => expect(costruito.snapshot).toEqual(g.snapshot));
      it("stessi avvisi, nello stesso ordine", () => expect(costruito.avvisi).toEqual(g.avvisi));
      it("stessa impronta", async () => expect(await improntaSnapshot(costruito.snapshot)).toBe(g.impronta));
      it("stesso segnale (sincrono con l'impronta, asincrono senza)", async () => {
        const impronta = await improntaSnapshot(costruito.snapshot);
        const adessoSegnale = new Date(g.adessoSegnale);
        expect(costruisciSegnale(costruito.snapshot, adessoSegnale, impronta)).toEqual(g.segnale);
        expect(await costruisciSegnale(costruito.snapshot, adessoSegnale)).toEqual(g.segnale);
      });
      it("non cambia gli input e il testo da pubblicare si rilegge uguale", () => {
        expect(g.input.classifica).toEqual(carica(nome).input.classifica);
        expect(JSON.parse(serializzaSnapshot(costruito.snapshot))).toEqual(JSON.parse(JSON.stringify(g.snapshot)));
      });
    });
  }
});

describe("costruttore dello snapshot: dati illeggibili = Error (come il ValueError)", () => {
  const g = carica("stagione-12");
  const { classifica, cassa, giocate, partiteFd, adesso } = g.input;
  const costruisci = (c = classifica, ca = cassa, gi = giocate, p: unknown = partiteFd, a = new Date(adesso)) =>
    costruisciSnapshotConAvvisi(c, ca, gi, p, a);

  it("Classifica vuota", () => expect(() => costruisci([])).toThrow(/Classifica/));
  it("Giocate vuoto", () => expect(() => costruisci(classifica, cassa, [])).toThrow(/Giocate/));
  it("adesso non valido", () => expect(() => costruisci(classifica, cassa, giocate, partiteFd, new Date(NaN))).toThrow(/fuso/));
  it("partite senza stagione", () => {
    const p = copia(partiteFd) as { matches: Record<string, unknown>[] };
    for (const m of p.matches) m["season"] = {};
    expect(() => costruisci(classifica, cassa, giocate, p)).toThrow(/stagione/);
  });
  it("giocatore duplicato in Classifica", () => {
    const c = copia(classifica);
    c.push([...c[1]!]);
    expect(() => costruisci(c)).toThrow(/compare due volte/);
  });
  it("importo di Cassa illeggibile", () => {
    const ca = copia(cassa);
    ca[1]![3] = "???";
    expect(() => costruisci(classifica, ca)).toThrow(/Cassa/);
  });
  for (const p of [{ matches: [] }, {}, []]) {
    it(`Football-Data vuoto ${JSON.stringify(p)}`, () => expect(() => costruisci(classifica, cassa, giocate, p)).toThrow(/Football-Data/));
  }
  it("una cella di Classifica non numerica NON lancia: vale 0 e diventa un avviso", () => {
    const c = copia(classifica);
    const colonna = c[0]!.findIndex((h) => /^Giornata 1$/i.test(h));
    c[1]![colonna] = "abc";
    const { avvisi } = costruisci(c);
    expect(avvisi.some((a) => a.includes("valore non numerico 'abc'"))).toBe(true);
  });
});
