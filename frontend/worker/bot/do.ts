// BotDO: istanza unica, SQLite. In questo passo serve solo a misurare la CPU (provaCpu / alarm).
import { DurableObject } from "cloudflare:workers";
import { calcolaGiornata, type Cella, type Partita } from "../calcolo";
import type { Env } from "./index";

const GIOCATORI = ["ANNA", "BRUNO", "CARLA", "DARIO", "ELENA", "FABIO", "GIULIA", "HUGO", "IRENE"];
const SQUADRE = ["Alfa", "Bravo", "Cobalto", "Delta", "Eco", "Falco", "Gamma", "Hotel", "Iris", "Jolly",
  "Kappa", "Lince", "Mira", "Nord", "Orso", "Pino", "Quarzo", "Rubino", "Sirio", "Tigre"];
const PRONOSTICI = ["1", "X", "2", "1X", "X2", "12", "GOAL", "NOGOAL", "OVER_2.5", "UNDER_2.5"];

/** Giro a vuoto deterministico: in un Worker il tempo non avanza durante il calcolo, quindi si conta in iterazioni. */
const ITERAZIONI_PER_MS = 20_000; // stima: la CPU vera si legge dal tail (cpuTime)
function brucia(ms: number): number {
  let x = 1;
  for (let i = 0, n = ms * ITERAZIONI_PER_MS; i < n; i++) x = (Math.imul(x, 1664525) + 1013904223) | 0;
  return x;
}

/** Una giornata sintetica (~90 righe, nessun dato del torneo). */
function datiDiProva(giornata: number) {
  const partite: Partita[] = Array.from({ length: 10 }, (_, i) => ({
    homeTeam: { name: `${SQUADRE[i]} FC`, shortName: SQUADRE[i] }, awayTeam: { name: `${SQUADRE[19 - i]} FC`, shortName: SQUADRE[19 - i] },
    status: "FINISHED", score: { fullTime: { home: (i * 3) % 4, away: (i * 5) % 3 } },
  }));
  const righeGiocate: Cella[][] = [["Giornata", "Giocatore", "Partita", "Tipologia", "Pronostico", "Quota", "Esito", "Vincita", "Punti"]];
  GIOCATORI.forEach((gio, k) => {
    for (let r = 0; r < 10; r++) {
      righeGiocate.push([`Giornata ${giornata}`, gio, `${SQUADRE[r]} - ${SQUADRE[19 - r]}`, "Fisse",
        PRONOSTICI[(k + r) % PRONOSTICI.length]!, `${1 + ((k + r) % 3)},${20 + r}`]);
    }
  });
  const righeClassifica: Cella[][] = [["Giocatore", "Punti Totali"], ...GIOCATORI.map((g): Cella[] => [g, 0])];
  const righeCassa: Cella[][] = [["Giornata", "Descrizione", "Entrate", "Saldo Totale"], ["Giornata 1", "prova", "10,00 €", "10,00 €"]];
  const righeStato: Cella[][] = [["Chiave", "Valore"]];
  return { giornata, partite, sheetIdGiocate: 0, righeGiocate, righeClassifica, righeCassa, righeStato };
}

export class BotDO extends DurableObject<Env> {
  /** Calcolo vero su dati di prova + giro a vuoto di `ms` ms. La CPU esatta si legge dal tail. */
  async provaCpu(ms: number) {
    const e = calcolaGiornata(datiDiProva(9));
    const x = brucia(ms);
    return { fase: "richiesta", ms, celle: e.celle.length, controllo: x };
  }

  /** Programma un alarm che brucia `ms` ms; se arriva a salvare l'esito, il limite di CPU non l'ha interrotto. */
  async provaAlarm(ms: number) {
    await this.ctx.storage.put("prova_ms", ms);
    await this.ctx.storage.setAlarm(Date.now() + 100);
    return { fase: "alarm programmato", ms };
  }

  async alarm(): Promise<void> {
    const ms = (await this.ctx.storage.get<number>("prova_ms")) ?? 50;
    const e = calcolaGiornata(datiDiProva(9));
    brucia(ms);
    await this.ctx.storage.put("prova_esito", { ms, celle: e.celle.length, finito_il: Date.now() });
  }

  /** Sveglia dal cron: per ora non fa niente. */
  async cron(_orarioMs: number): Promise<void> {}
}
