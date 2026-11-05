// «Compila dalla foto»: lettura della bolletta con Gemini (REST, dal Worker: la chiave non esce mai).
// Logica pura (prompt, catena modelli, filtro della risposta), provata in leggi-foto.test.ts.
// Regola del progetto: la risposta dell'IA non e' un dato finche' una persona non la conferma, e il Worker
// non si fida di niente: tiene solo cio' che passa le stesse regole della schedina scritta a mano.
import { quotaValida, tipoDi, VINCITA_MAX, type GiornataAperta } from "./schedina";

/** Da tenere allineata a MODELLI_GEMINI del bot (bot_telegram.py). */
export const MODELLI_GEMINI = [
  "gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemini-3.5-flash",
  "gemini-flash-latest", "gemini-3.7-flash", "gemini-3.6-flash", "gemini-3.8-flash",
] as const;
export const TIMEOUT_MODELLO_MS = 25_000;
export const TETTO_TOTALE_MS = 55_000;
const MIN_TENTATIVO_MS = 3_000;

export const PROMPT_BASE = `Sei un assistente esperto nell'analisi di schedine di scommesse sportive. Analizza questa immagine (una foto o uno screenshot della bolletta) con estrema attenzione.

1. "vincita_potenziale": cerca la vincita totale stimata, vincita massima o potenziale in fondo alla schedina. Restituisci SOLO il valore numerico finale in euro come testo con il punto decimale (es. "72.50"), senza simboli. Se non la trovi, stringa vuota.

2. "righe": una riga per OGNI evento della bolletta, con le chiavi esatte "partita_id", "pronostico", "quota".
   - "partita_id": l'id della partita della giornata (elenco qui sotto) che corrisponde all'evento. Le squadre sulla bolletta possono essere scritte in modo diverso (abbreviazioni, maiuscole) o in ordine invertito: abbinale comunque alla partita giusta dell'elenco. Se l'evento non e' in elenco, NON inventare: ometti la riga.
   - "quota": la quota dell'evento, come testo con il punto decimale (es. "3.75").
   - "pronostico": devi normalizzarlo restituendo ESCLUSIVAMENTE uno di questi valori esatti: 1, X, 2, 1X, X2, 12, OVER_2.5, UNDER_2.5, GOAL, NOGOAL, PARI, DISPARI.
     Per le combo unisci con +, ad esempio: 1+OVER_2.5, X2+GOAL, 2+UNDER_2.5 (combo valida = 1, X o 2 piu' Over, Under, Goal o NoGoal; mai Pari/Dispari).
     - NON includere mai prefissi o diciture come 'ESITO FINALE:', 'DOPPIA CHANCE:', '1X2:'.
     - NON includere mai nomi di squadre nel pronostico: sostituiscili con 1 (squadra di casa) o 2 (ospite), X per 'PAREGGIO'.
     - 'O' o 'U' (o Over/Under 2.5) diventano OVER_2.5 o UNDER_2.5. 'GG' o 'G' diventa GOAL, 'NG' diventa NOGOAL.
     - Doppia chance scritta a parole (es. "Venezia o Lecce"): conta CHI c'e' nella frase, non l'ordine. Casa O ospite = 12; casa O pareggio = 1X; pareggio O ospite = X2. "Venezia o Lecce" con Venezia in casa e' 12, MAI 1X.
     - Non restituire mai 'SI', 'SÌ' o 'NO' da soli: guarda il nome del mercato. Per "Entrambe le squadre segnano": Sì = GOAL, No = NOGOAL. Stesso ragionamento per ogni altro mercato Sì/No.
   - Se non riesci a leggere un evento, omettilo: non indovinare.`;

export function promptLettura(aperta: GiornataAperta): string {
  const elenco = aperta.partite.map((p) => `${p.id}: ${p.casa} - ${p.ospite}`).join("\n");
  return `${PROMPT_BASE}\n\nPartite della giornata (id: Casa - Ospite):\n${elenco}`;
}

const SCHEMA = {
  type: "OBJECT",
  properties: {
    vincita_potenziale: { type: "STRING" },
    righe: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: { partita_id: { type: "INTEGER" }, pronostico: { type: "STRING" }, quota: { type: "STRING" } },
        required: ["partita_id", "pronostico", "quota"],
      },
    },
  },
  required: ["vincita_potenziale", "righe"],
};

/** Corpo della richiesta per concatenazione: il base64 (fino a ~1,5 MB) non passa mai da JSON.parse/stringify (10 ms di CPU). */
export function corpoGemini(prompt: string, base64: string): string {
  return (
    `{"contents":[{"parts":[{"text":${JSON.stringify(prompt)}},{"inline_data":{"mime_type":"image/jpeg","data":"${base64}"}}]}],` +
    `"generationConfig":{"responseMimeType":"application/json","responseSchema":${JSON.stringify(SCHEMA)}}}`
  );
}

export interface RigaLetta { partita_id: number; pronostico: string; quota: number }
export interface Lettura { righe: RigaLetta[]; vincita: number | null; non_riconosciute: string[] }

const corto = (x: unknown) => String(x ?? "").replace(/\s+/g, " ").slice(0, 40);

function numeroDaTesto(t: unknown): number | null {
  if (typeof t === "number") return Number.isFinite(t) ? t : null;
  if (typeof t !== "string") return null;
  let s = t.replace(/[€\s]/g, "");
  if (s.includes(",")) s = s.replace(/\./g, "").replace(",", ".");
  return /^\d+(\.\d+)?$/.test(s) ? Number(s) : null;
}

/** Dal testo della risposta alle sole righe credibili. null = JSON malformato (si passa al modello dopo). */
export function filtraLettura(testo: string, aperta: GiornataAperta): Lettura | null {
  let dati: unknown;
  try {
    dati = JSON.parse(testo.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch {
    return null;
  }
  const d = dati as { righe?: unknown; vincita_potenziale?: unknown } | null;
  if (!d || typeof d !== "object" || !Array.isArray(d.righe)) return null;

  const ids = new Set(aperta.partite.map((p) => p.id));
  const conta = new Map<number, number>();
  for (const r of d.righe as Record<string, unknown>[]) {
    if (r && typeof r.partita_id === "number") conta.set(r.partita_id, (conta.get(r.partita_id) ?? 0) + 1);
  }
  const righe: RigaLetta[] = [];
  const non: string[] = [];
  for (const r of d.righe as Record<string, unknown>[]) {
    if (!r || typeof r !== "object" || typeof r.partita_id !== "number" || !ids.has(r.partita_id)) {
      non.push(`Evento non della giornata (${corto(r && (r as Record<string, unknown>).partita_id)})`);
      continue;
    }
    const nome = aperta.partite.find((p) => p.id === r.partita_id)!;
    const dove = `${nome.casa}-${nome.ospite}`;
    if (conta.get(r.partita_id)! > 1) {
      non.push(`${dove}: letta due volte, controllala`);
      continue;
    }
    const pronostico = typeof r.pronostico === "string" ? r.pronostico.replace(/\s+/g, "").toUpperCase() : "";
    const quota = numeroDaTesto(r.quota);
    if (tipoDi(pronostico) === null) non.push(`${dove}: pronostico non riconosciuto (${corto(r.pronostico)})`);
    else if (!quotaValida(quota)) non.push(`${dove}: quota non valida (${corto(r.quota)})`);
    else righe.push({ partita_id: r.partita_id, pronostico, quota });
  }
  const v = numeroDaTesto(d.vincita_potenziale);
  const vincita = v !== null && v > 0 && v <= VINCITA_MAX ? Math.round(v * 100) / 100 : null;
  return { righe, vincita, non_riconosciute: non };
}

export type EsitoGemini =
  | { ok: true; lettura: Lettura; modello: string }
  | { ok: false; quota: boolean; vuota: boolean };

/**
 * Scorre la catena: 429 (quota) e 5xx/timeout (sovraccarico) sono guasti diversi ma in entrambi i casi
 * si passa SUBITO al modello dopo (niente attese nel Worker). Risposta malformata o senza righe valide = modello dopo.
 * La chiave sta solo nell'intestazione: mai in log o messaggi.
 */
export async function leggiConGemini(base64: string, aperta: GiornataAperta, chiave: string): Promise<EsitoGemini> {
  const corpo = corpoGemini(promptLettura(aperta), base64);
  const inizio = Date.now();
  let ultima429 = false;
  let ultimaVuota = false;
  for (const modello of MODELLI_GEMINI) {
    const resta = TETTO_TOTALE_MS - (Date.now() - inizio);
    if (resta < MIN_TENTATIVO_MS) break;
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modello}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": chiave },
        body: corpo,
        signal: AbortSignal.timeout(Math.min(TIMEOUT_MODELLO_MS, resta)),
      });
      if (!r.ok) {
        ultima429 = r.status === 429;
        ultimaVuota = false;
        continue;
      }
      const risp = (await r.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
      const testo = risp.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
      const lettura = filtraLettura(testo, aperta);
      if (lettura && lettura.righe.length > 0) return { ok: true, lettura, modello };
      ultima429 = false;
      ultimaVuota = lettura !== null; // risposta leggibile ma senza righe valide: la foto non e' leggibile
      // Gli altri modelli leggerebbero la stessa foto: fermarsi qui risparmia la quota gratuita,
      // condivisa con il bot se la chiave e' la stessa (verifica del 05/11/2026, problema 22).
      if (ultimaVuota) break;
    } catch {
      ultima429 = false; // timeout o rete: sovraccarico
      ultimaVuota = false;
    }
  }
  return { ok: false, quota: ultima429, vuota: ultimaVuota };
}
