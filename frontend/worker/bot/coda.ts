// Coda dei passi del bot (docs/BOT-CLOUDFLARE-TAPPA3.md, sezione 1). Funzioni pure: il DO le salva in storage.
// Una voce e' {quando, passo, argomenti}; l'alarm del DO punta sempre alla voce piu' vicina, un passo per alarm.

export type NomePasso =
  | "token" | "token-scrittura" | "scrivi-ombra" | "verifica-ombra" | "leggi-piccola" | "rispondi" | "leggi" | "calcola" | "confronta" | "giornata"
  | "programma" | "promemoria-giocate" | "promemoria-consegne" | "promemoria-invio"
  | "anomalie-partite" | "anomalie-giocate" | "anomalie-invio"
  | "riepilogo-leggi" | "riepilogo-invio" | "backup-leggi" | "backup-invio"
  | "partite" | "schedine" | "pubblica-partite" | "pubblica-leggi" | "pubblica-costruisci" | "pubblica-scrivi"
  | "importa-scelta" | "importa-stato" | "importa-sito" | "importa-scrivi" | "importa-confronta" | "importa-chiudi" | "importa-invio" | "manuale-salva"
  | "correggi-scelta" | "correggi-leggi" | "correggi-applica" | "correggi-salva" | "correggi-invio"
  | "foto-controllo" | "foto-partite" | "foto-leggi" | "foto-invio" | "foto-scrivi" | "foto-fine";
export type Catena = "status" | "confronto" | "ombra" | "giornata" | "programma" | "promemoria" | "anomalie" | "riepilogo" | "backup" | "partite" | "schedine" | "pubblica" | "importa" | "manuale" | "correggi" | "foto" | "foto-salva";

/** I passi di ogni tipo di lavoro, in ordine: la voce porta `catena` negli argomenti (se manca, "status"). Un solo I/O per passo (10 ms di CPU). */
const CATENE: Record<Catena, readonly NomePasso[]> = {
  status: ["token", "leggi-piccola", "rispondi"],
  confronto: ["token", "leggi", "calcola", "confronta"],
  // Scrittura in ombra su una COPIA del foglio (scrittura.ts): il token di scrittura ha un passo a se' (la firma Google pesa ~8 ms).
  ombra: ["token", "token-scrittura", "leggi", "scrivi-ombra", "verifica-ombra"],
  // Giro automatico: un solo passo che legge la giornata corrente e poi avvia le catene "confronto" per N e N-1.
  giornata: ["giornata"],
  // 10:02: cerca la prima partita di oggi e programma la voce `promemoria` all'orario giusto (resta in storage fino a li').
  programma: ["programma"],
  promemoria: ["token", "promemoria-giocate", "promemoria-consegne", "promemoria-invio"],
  anomalie: ["anomalie-partite", "token", "anomalie-giocate", "anomalie-invio"],
  riepilogo: ["token", "riepilogo-leggi", "riepilogo-invio"],
  backup: ["token", "backup-leggi", "backup-invio"],
  // Conversazione: scarica le partite e richiama la macchina a stati.
  partite: ["partite"],
  schedine: ["schedine"],
  // Snapshot sul KV di PROVA (passi-pubblica.ts): costruire e scrivere lo snapshot sono due passi, per i 10 ms di CPU.
  pubblica: ["token", "pubblica-partite", "pubblica-leggi", "pubblica-costruisci", "pubblica-scrivi"],
  // Importazione delle schedine del sito sulla COPIA (passi-importazione.ts). Lettura e scrittura della schedina stanno nello STESSO passo
  // (importa-scrivi): il DO esegue un passo alla volta, quindi il ricontrollo «gia' nel foglio?» e l'append sono il lock di salvataggio (R19).
  // Tutto sulla COPIA (Giocate e Stato): un solo token, quello di scrittura, che legge anche.
  importa: ["token-scrittura", "importa-scelta", "importa-stato", "importa-sito", "importa-scrivi", "importa-confronta", "importa-chiudi", "importa-invio"],
  // Risultato inserito a mano: lo memorizza in Stato (COPIA), poi rifa il calcolo e la scrittura in ombra col risultato in piu' (manualiExtra).
  manuale: ["token-scrittura", "manuale-salva", "token", "leggi", "scrivi-ombra", "verifica-ombra"],
  // /correggi e /admin/correggi (passi-correggi.ts): schedina del sito corretta sul KV; la quota di una schedina gia' nel foglio anche sul foglio.
  correggi: ["token-scrittura", "correggi-scelta", "correggi-leggi", "correggi-applica", "correggi-salva", "correggi-invio"],
  // Lettura delle foto di una schedina con Gemini (passi-foto.ts): una foto per passo di `foto-leggi` (che si riaccoda da solo).
  // Il token di scrittura serve alla lettura di Giocate (doppioni) sulla COPIA; il salvataggio e' una catena a parte, dopo il «si» dell'utente.
  foto: ["token-scrittura", "foto-controllo", "foto-partite", "foto-leggi", "foto-invio"],
  "foto-salva": ["token-scrittura", "foto-scrivi", "foto-fine"],
};

export const catenaDi = (argomenti: Record<string, unknown>): Catena =>
  typeof argomenti.catena === "string" && argomenti.catena in CATENE ? (argomenti.catena as Catena) : "status";

/** Dopo quanto una voce pronta e non eseguita si butta (il cron la scarta). */
export const SCADENZA_VOCE_MS = 10 * 60_000;
/** Il promemoria e' programmato per ore: se il DO lo esegue con piu' di 25 minuti di ritardo la scadenza (prima partita meno 5) e' passata. */
export const SCADENZA_PROMEMORIA_MS = 25 * 60_000;

/** Una voce e' scaduta se e' pronta da troppo tempo; una voce nel futuro non lo e' mai (il promemoria aspetta per ore). */
export const eScaduta = (v: Voce, adesso: number): boolean =>
  v.quando < adesso - (v.argomenti.programmato === true ? SCADENZA_PROMEMORIA_MS : SCADENZA_VOCE_MS);

/** Il passo dopo `passo` nella sua catena, o null se e' l'ultimo. */
export const passoSuccessivo = (catena: Catena, passo: NomePasso): NomePasso | null => CATENE[catena][CATENE[catena].indexOf(passo) + 1] ?? null;

export interface Voce {
  /** Millisecondi Unix: da quel momento la voce e' pronta. */
  quando: number;
  passo: NomePasso;
  argomenti: Record<string, unknown>;
}

/** Nuova coda con la voce aggiunta, ordinata per `quando` (a parita' resta prima la piu' vecchia). */
export function accoda(coda: readonly Voce[], voce: Voce): Voce[] {
  const dopo = coda.findIndex((v) => v.quando > voce.quando);
  return dopo === -1 ? [...coda, voce] : [...coda.slice(0, dopo), voce, ...coda.slice(dopo)];
}

/** Istante a cui deve scattare l'alarm: la voce piu' vicina, o null se la coda e' vuota. */
export function prossimoAlarm(coda: readonly Voce[]): number | null {
  return coda.length ? Math.min(...coda.map((v) => v.quando)) : null;
}

/** La prima voce gia' scaduta e la coda senza di lei; null se nessuna e' pronta. */
export function estraiScaduta(coda: readonly Voce[], adesso: number): { voce: Voce; resto: Voce[] } | null {
  const i = coda.findIndex((v) => v.quando <= adesso);
  return i === -1 ? null : { voce: coda[i]!, resto: [...coda.slice(0, i), ...coda.slice(i + 1)] };
}
