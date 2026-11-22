// Lato TypeScript di scripts/differenziale_lettura.py: legge i fogli veri con
// frontend/worker/sheets.ts (SOLA LETTURA, scope readonly) e scrive il risultato
// in un file JSON. Misura anche il CPU di firma JWT e parse della risposta.
// Node >= 23 esegue il .ts direttamente.
//
//   CARTELLA_SEGRETI=/percorso node scripts/differenziale_lettura.mjs uscita.json
//
// Legge le credenziali del service account e SPREADSHEET_ID dalla configurazione locale
// in CARTELLA_SEGRETI (o dalla radice del repo). Non stampa mai segreti: scrive solo
// i valori dei fogli e i tempi.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import * as s from "../frontend/worker/sheets.ts";

const radice = dirname(dirname(fileURLToPath(import.meta.url)));
const cartella = process.env.CARTELLA_SEGRETI || radice;

// L'uscita contiene i dati privati del torneo: percorso obbligatorio e mai dentro il repo.
if (!process.argv[2]) throw new Error("Uso: node differenziale_lettura.mjs <file-di-uscita.json> (fuori dal repo)");
const uscita = resolve(process.argv[2]);
const rel = relative(radice, uscita);
if (!rel.startsWith("..") && !isAbsolute(rel)) throw new Error("Il file di uscita contiene dati privati: non scriverlo dentro il repo");

function idDaConfigurazione() {
  for (const riga of readFileSync(join(cartella, ".env"), "utf8").split("\n")) {
    const m = riga.trim().match(/^SPREADSHEET_ID=(.*)$/);
    if (m) return m[1].trim().replace(/^["']|["']$/g, "");
  }
  throw new Error("SPREADSHEET_ID non trovato nella configurazione locale");
}

const cpuMs = (prima) => { const d = process.cpuUsage(prima); return (d.user + d.system) / 1000; };
function misura(fn, n = 1) {
  const t = process.cpuUsage();
  for (let i = 0; i < n; i++) fn();
  return cpuMs(t) / n;
}

const ambiente = { GOOGLE_SERVICE_ACCOUNT: readFileSync(join(cartella, "credenziali.json"), "utf8"), SPREADSHEET_ID: idDaConfigurazione() };
const { credenziali } = s.leggiAmbiente(ambiente);

// fetch che conserva il testo grezzo della risposta batchGet, per misurarne il parse.
let rispostaBatch = "";
const fetchRegistra = async (url, init) => {
  const r = await fetch(url, init);
  if (String(url).includes("values:batchGet")) rispostaBatch = await r.clone().text();
  return r;
};

// CPU della firma del JWT: a freddo (primo uso del processo: importKey + sign) e a caldo.
const ora = Math.floor(Date.now() / 1000);
let t = process.cpuUsage();
await s.firmaJwt(credenziali, ora);
const firmaFreddo = cpuMs(t);
const N = 50;
t = process.cpuUsage();
for (let i = 0; i < N; i++) await s.firmaJwt(credenziali, ora);
const firmaCaldo = cpuMs(t) / N;

const fogli = await s.leggiFogliCalcolo(ambiente, fetchRegistra);
const sheetIdGiocate = await s.leggiSheetIdGiocate(ambiente, fetchRegistra);

// Parse della risposta batchGet (a freddo: primo parse; a caldo: media su 200).
const parseFreddo = misura(() => JSON.parse(rispostaBatch));
const parseCaldo = misura(() => JSON.parse(rispostaBatch), 200);

writeFileSync(uscita, JSON.stringify({
  fogli: { Giocate: fogli.righeGiocate, Classifica: fogli.righeClassifica, Cassa: fogli.righeCassa, Stato: fogli.righeStato },
  sheetIdGiocate,
  cpu: { kb_risposta: Math.round(rispostaBatch.length / 1024), firma_jwt_freddo_ms: firmaFreddo, firma_jwt_caldo_ms: firmaCaldo,
         parse_batchget_freddo_ms: parseFreddo, parse_batchget_caldo_ms: parseCaldo },
}), { mode: 0o600 });
