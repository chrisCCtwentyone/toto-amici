// Lato TypeScript di scripts/differenziale_calcolo.py: legge i casi, li fa
// calcolare a frontend/worker/calcolo.ts e scrive i risultati. Node >= 23
// esegue il .ts direttamente (type stripping), senza build.
//
//   node scripts/differenziale_calcolo.mjs casi.json risultati.json
//   node scripts/differenziale_calcolo.mjs --misura dati_giornata.json
import { readFileSync, writeFileSync } from "node:fs";
import * as c from "../frontend/worker/calcolo.ts";

const FUNZIONI = {
  normalizza: c.normalizzaPronostico,
  categoria: c.categoriaDaPronostico,
  esito: c.controllaEsito,
  punteggio: c.calcolaPunteggioPartita,
  numero: c.estraiNumero,
  giornata: c.rigaEDellaGiornata,
  abbina: (nome, partite) => {
    const [m, invertito] = c.abbinaPartitaConOrdine(nome, partite);
    return [m ? partite.indexOf(m) : null, invertito];
  },
  esito_testo: c.esitoDaTesto,
  escape: c.escapeMarkdown,
  manuali: c.leggiRisultatiManuali,
  calcolo: c.calcolaGiornata,
};

function cpuMs(prima) {
  const d = process.cpuUsage(prima);
  return (d.user + d.system) / 1000;
}

if (process.argv[2] === "--misura") {
  // Il Worker paga anche il JSON.parse delle risposte di Sheets: lo si misura insieme.
  const testo = readFileSync(process.argv[3], "utf8");
  let t = process.cpuUsage();
  const dati = JSON.parse(testo);
  const parse = cpuMs(t);
  t = process.cpuUsage();
  c.calcolaGiornata(dati);
  const primo = cpuMs(t);
  const N = 200;
  t = process.cpuUsage();
  for (let i = 0; i < N; i++) c.calcolaGiornata(dati);
  const medio = cpuMs(t) / N;
  console.log(JSON.stringify({ kb: Math.round(testo.length / 1024), parse_ms: parse, primo_calcolo_ms: primo, calcolo_medio_ms: medio }));
} else {
  const casi = JSON.parse(readFileSync(process.argv[2], "utf8"));
  const risultati = casi.map(({ f, a }) => {
    try {
      return FUNZIONI[f](...a);
    } catch {
      return { errore: true };
    }
  });
  writeFileSync(process.argv[3], JSON.stringify(risultati));
}
