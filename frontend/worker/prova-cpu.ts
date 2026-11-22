// PROVA DI CPU, NON FA PARTE DEL SITO. Serve a misurare quanta CPU costano sul Worker VERO
// (piano gratuito: 10 ms per richiesta) le fasi del futuro bot su Cloudflare. Si pubblica come
// Worker separato `toto-amici-prova-cpu` (config: wrangler.prova-cpu.jsonc, solo workers.dev, senza KV,
// rotte, cron). Mai col wrangler.jsonc predefinito, che e' quello di produzione.
//
// Dati SINTETICI e deterministici (nessun dato del torneo, nessuna chiave vera): una stagione intera
// (~6.200 righe Giocate, 18 giocatori) e una risposta batchGet finta da ~400 KB. La chiave RSA e' usa-e-getta,
// generata a ogni misura da scripts/misura-cpu.sh e passata come variabile CHIAVE_PEM: mai nel repo.
// Dentro un Worker performance.now()/Date.now() NON avanzano durante il calcolo: la CPU si legge da
// Cloudflare (`wrangler tail --format json` -> cpuTime), vedi scripts/misura-cpu.sh.
//
// Endpoint (uno per fase, cosi' ogni richiesta misura una cosa sola): /vuoto /firma /parse /calcolo?g=N /tutto?g=N
import { calcolaGiornata, type Cella, type Partita } from "./calcolo";
import { firmaJwt } from "./sheets";

interface Env { CHIAVE_PEM?: string; }

const GIOCATORI = ["ANNA", "BRUNO", "CARLA", "DARIO", "ELENA", "FABIO", "GIULIA", "HUGO", "IRENE",
  "LUCA", "MARTA", "NICOLA", "OLGA", "PAOLO", "QUINTA", "RITA", "SARA", "TOMMASO"];
const SQUADRE = ["Alfa", "Bravo", "Cobalto", "Delta", "Eco", "Falco", "Gamma", "Hotel", "Iris", "Jolly",
  "Kappa", "Lince", "Mira", "Nord", "Orso", "Pino", "Quarzo", "Rubino", "Sirio", "Tigre"];
const PRONOSTICI = ["1", "X", "2", "1X", "X2", "12", "GOAL", "NOGOAL", "OVER_2.5", "UNDER_2.5", "PARI", "DISPARI"];
const ESITI = ["✅ VINTA", "❌ PERSA"];

let seme = 12345;
const rnd = (n: number) => { seme = (Math.imul(seme, 1664525) + 1013904223) >>> 0; return Math.floor((seme / 2 ** 32) * n); };

/** 10 partite per giornata: accoppiamento a rotazione tra 20 squadre. */
function partiteGiornata(g: number): { casa: string; ospite: string }[] {
  const s = Array.from({ length: 20 }, (_, i) => SQUADRE[(i + g) % 20]!);
  return Array.from({ length: 10 }, (_, i) => ({ casa: s[i]!, ospite: s[19 - i]! }));
}

function costruisciStagione() {
  const righeGiocate: Cella[][] = [["Giornata", "Giocatore", "Partita", "Tipologia", "Pronostico", "Quota", "Esito", "Vincita", "Punti"]];
  for (let g = 1; g <= 38; g++) {
    const partite = partiteGiornata(g);
    GIOCATORI.forEach((gio, k) => {
      const n = 9 + ((k + g) % 2); // 9 o 10 righe: ~6.200 in tutto
      for (let r = 0; r < n; r++) {
        const p = partite[r % 10]!;
        const quota = (1.2 + rnd(300) / 100).toFixed(2).replace(".", ",");
        const finita = g < 38; // l'ultima giornata e' quella da calcolare: Esito/Vincita/Punti vuoti
        const esito = finita ? ESITI[rnd(4) === 0 ? 1 : 0]! : "";
        // Sheets non restituisce le celle vuote in fondo alla riga: la riga puo' essere corta.
        const riga: Cella[] = [`Giornata ${g}`, gio, `${p.casa} - ${p.ospite}`, "Fisse", PRONOSTICI[rnd(PRONOSTICI.length)]!,
          quota, esito, finita && r === 0 ? `${(5 + rnd(200)).toString()},50` : "", finita ? (esito ? String(rnd(15)) : "0") : ""];
        while (riga.length && riga[riga.length - 1] === "") riga.pop();
        righeGiocate.push(riga);
      }
    });
  }
  const righeClassifica: Cella[][] = [["Giocatore", "Punti Totali", ...Array.from({ length: 37 }, (_, i) => `Giornata ${i + 1}`)]];
  for (const gio of GIOCATORI) righeClassifica.push([gio, 500 + rnd(300), ...Array.from({ length: 37 }, () => rnd(40))]);
  const righeCassa: Cella[][] = [["Giornata", "Descrizione", "Entrate", "Saldo Totale"]];
  for (let i = 0; i < 120; i++) righeCassa.push([`Giornata ${1 + (i % 37)}`, `${GIOCATORI[i % 18]} chiude la schedina!`, `${10 + rnd(90)},00 €`, `${1000 + i * 17},00 €`]);
  const righeStato: Cella[][] = [["Chiave", "Valore"], ["risultati_manuali", "[]"], ["ultimo_calcolo", "Giornata 37"]];
  return { righeGiocate, righeClassifica, righeCassa, righeStato };
}

/** Partite Football-Data finte di una giornata, tutte FINISHED. */
function partiteFD(g: number): Partita[] {
  return partiteGiornata(g).map((p) => ({
    homeTeam: { name: `${p.casa} FC`, shortName: p.casa }, awayTeam: { name: `${p.ospite} FC`, shortName: p.ospite },
    status: "FINISHED", score: { fullTime: { home: rnd(5), away: rnd(4) } },
  }));
}

// Preparati nello scope globale (non contano come CPU della richiesta; rete e crypto sono vietate qui).
const STAGIONE = costruisciStagione();
const PARTITE = Object.fromEntries(Array.from({ length: 38 }, (_, i) => [i + 1, partiteFD(i + 1)]));
const TESTO_BATCHGET = JSON.stringify({
  spreadsheetId: "sintetico",
  valueRanges: [STAGIONE.righeGiocate, STAGIONE.righeClassifica, STAGIONE.righeCassa, STAGIONE.righeStato]
    .map((values, i) => ({ range: ["Giocate!A1:I", "Classifica!A1:AM", "Cassa!A1:D", "Stato!A1:B"][i], majorDimension: "ROWS", values })),
});

// Come leggiFogliCalcolo (sheets.ts): JSON.parse + controllo che values sia una matrice, solo senza rete ne' token.
async function parse() {
  const j = (await new Response(TESTO_BATCHGET).json()) as { valueRanges?: { values?: unknown }[] };
  const v = j.valueRanges;
  if (!Array.isArray(v) || v.length !== 4) throw new Error("risposta inattesa");
  const m = (i: number) => {
    const x = v[i]?.values;
    if (!Array.isArray(x) || !x.every(Array.isArray)) throw new Error("non una matrice");
    return x as Cella[][];
  };
  return { righeGiocate: m(0), righeClassifica: m(1), righeCassa: m(2), righeStato: m(3) };
}

const firma = (env: Env) => {
  if (!env.CHIAVE_PEM) throw new Error("CHIAVE_PEM mancante");
  return firmaJwt({ client_email: "prova@sintetico.invalid", private_key: env.CHIAVE_PEM }, 1_700_000_000);
};

const calcolo = (g: number, fogli: Awaited<ReturnType<typeof parse>> | typeof STAGIONE) =>
  calcolaGiornata({ giornata: g, partite: PARTITE[g]!, sheetIdGiocate: 0, ...fogli });

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const g = Math.min(38, Math.max(1, Number(url.searchParams.get("g")) || 38));
    let esito: unknown;
    switch (url.pathname) {
      case "/vuoto": esito = "ok"; break;
      case "/firma": esito = (await firma(env)).length; break;
      case "/parse": esito = (await parse()).righeGiocate.length; break;
      case "/calcolo": { const e = calcolo(g, STAGIONE); esito = [e.celle.length, e.report.length]; break; }
      case "/tutto": { const f = await parse(); const e = calcolo(g, f); esito = [(await firma(env)).length, e.celle.length]; break; }
      default: return new Response("fase sconosciuta", { status: 404 });
    }
    return Response.json({ fase: url.pathname, kb: Math.round(TESTO_BATCHGET.length / 1024), righe: STAGIONE.righeGiocate.length, esito });
  },
};
