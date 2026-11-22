// BotDO: istanza unica, SQLite. Riceve gli update dal Worker, li gestisce uno alla volta e fa girare la coda dei passi.
// Mai scritture su Sheets o KV, mai Gemini, mai il webhook impostato da qui. Sezioni 1-3 di docs/BOT-CLOUDFLARE-TAPPA3.md.
import { DurableObject } from "cloudflare:workers";
import { escapeMarkdown } from "../calcolo";
import { leggiAmbiente } from "../sheets";
import { accoda, estraiScaduta, prossimoAlarm, type NomePasso, type Voce } from "./coda";
import { giornataCorrente } from "./football";
import { assicuraToken, leggiGiocateAB, scambiaTokenGoogle, type TokenGoogle } from "./google";
import { giocatoriPresenti, testoStatus, TESTO_FOOTBALL_NON_RAGGIUNGIBILE } from "./status";
import { inviaMessaggio, rispondiCallback, type Tastiera } from "./telegram";
import type { Env } from "./index";

const CHIAVE_VISTI = "update_visti";
const FINESTRA_VISTI = 200;
const SCADENZA_VOCE_MS = 10 * 60_000;
const SCADENZA_DATI_MS = 60 * 60_000;
const CHIAVE_TOKEN = "token_google";
const CHIAVE_CODA = "coda";

export const TESTO_NON_DISPONIBILE = "Non ancora disponibile sul bot di prova";
const TESTO_MENU = "👋 *Menu Principale Toto-Amici*\nCosa vuoi fare?";
const TESTO_ANNULLATO = "❌ Operazione annullata. Scrivi /start per riaprire il menu.";
/** Comandi del bot vero non ancora portati: si risponde, non si ignora. */
const NON_PORTATI = new Set(["/setkey", "/diagnostica", "/backup", "/riepilogo", "/pubblica", "/password", "/correggi",
  "/admin", "/schedine", "/importa", "/archiviastagione"]);

// Stessa tastiera di start() in bot_telegram.py; chi scrive qui e' sempre l'owner, quindi c'e' anche il quarto bottone.
const TASTIERA_MENU: Tastiera = [
  [{ text: "📥 Carica Schedina", callback_data: "menu_carica" }],
  [{ text: "⚽ Aggiorna Risultati & Punteggi", callback_data: "menu_aggiorna" }],
  [{ text: "✍️ Inserisci Risultato Manuale", callback_data: "menu_manuale" }],
  [{ text: "⚙️ Cambia Chiave API", callback_data: "menu_cambia_key" }],
];

// ponytail: catena fissa token -> leggi-piccola -> rispondi (solo /status); con piu' catene diventa una tabella per tipo di lavoro.
const SUCCESSIVO: Record<NomePasso, NomePasso | null> = { token: "leggi-piccola", "leggi-piccola": "rispondi", rispondi: null };

interface Update {
  update_id?: unknown;
  message?: { text?: string; from?: { id?: number }; chat?: { id?: number } };
  callback_query?: { id?: string; from?: { id?: number }; message?: { chat?: { id?: number } } };
}

const fetchDelMomento: typeof fetch = (input, init) => fetch(input, init);

export class BotDO extends DurableObject<Env> {
  /** Coda di promise: un update (o un alarm) alla volta, anche se arrivano insieme. */
  private catena: Promise<void> = Promise.resolve();
  private tokenInMemoria: TokenGoogle | null = null;

  /** Mette `lavoro` in fila; non fallisce mai (l'errore si scrive nel log), cosi' la catena non si blocca. */
  private inSerie(lavoro: () => Promise<void>): Promise<void> {
    const p = this.catena.then(async () => {
      try {
        await lavoro();
      } catch (e) {
        console.error("BotDO: lavoro fallito:", e instanceof Error ? e.message : "errore");
      }
    });
    this.catena = p;
    return p;
  }

  /** Entrata dal Worker: mette l'update in fila e torna SUBITO (la waitUntil dura ~30 s, un passo puo' durare di piu'). Al piu' una volta. */
  async riceviUpdate(corpo: string): Promise<void> {
    void this.inSerie(() => this.gestisci(corpo));
  }

  /** Sveglia dal cron: riarma l'alarm, scarta le voci scadute (avvisando l'owner) e pulisce i dati vecchi. */
  async cron(orarioMs: number): Promise<void> {
    await this.inSerie(async () => {
      const scartate: Voce[] = [];
      await this.modificaCoda((coda) => {
        scartate.push(...coda.filter((v) => v.quando < orarioMs - SCADENZA_VOCE_MS));
        return coda.filter((v) => v.quando >= orarioMs - SCADENZA_VOCE_MS);
      });
      for (const v of scartate) {
        await this.avvisa(v, "Richiesta scaduta, riprova");
        await this.ctx.storage.delete(`dati:${(v.argomenti as { giro?: number }).giro}`);
      }
      const dati = await this.ctx.storage.list<{ salvato?: number }>({ prefix: "dati:" });
      for (const [chiave, d] of dati) {
        if (!(typeof d.salvato === "number" && d.salvato >= orarioMs - SCADENZA_DATI_MS)) await this.ctx.storage.delete(chiave);
      }
    });
  }

  private async avvisa(voce: Voce, testo: string): Promise<void> {
    const { chat } = voce.argomenti as { chat?: number };
    const token = this.env.TELEGRAM_TOKEN_PROVA;
    if (!token || typeof chat !== "number") return;
    try {
      await inviaMessaggio(token, chat, testo, fetchDelMomento);
    } catch {
      console.error("BotDO: avviso non inviato");
    }
  }

  private eOwner(idUtente: number | undefined): boolean {
    const owner = Number(this.env.ADMIN_ID);
    return Number.isSafeInteger(owner) && owner > 0 && idUtente === owner;
  }

  private async gestisci(corpo: string): Promise<void> {
    let u: Update;
    try {
      u = JSON.parse(corpo) as Update;
    } catch {
      console.error("BotDO: update non e' JSON");
      return;
    }
    if (typeof u.update_id !== "number") return;
    // Solo l'owner (decisione dell'utente): gli altri si ignorano in silenzio, senza nemmeno scrivere in storage.
    if (!this.eOwner(u.message?.from?.id ?? u.callback_query?.from?.id)) return;
    const token = this.env.TELEGRAM_TOKEN_PROVA;
    if (!token) {
      console.error("BotDO: TELEGRAM_TOKEN_PROVA mancante");
      return;
    }
    // Finestra degli ultimi id visti: scarta un id gia' visto, o piu' vecchio del minimo a finestra piena. Un id fuori ordine passa.
    const visti = (await this.ctx.storage.get<number[]>(CHIAVE_VISTI)) ?? [];
    if (visti.includes(u.update_id) || (visti.length >= FINESTRA_VISTI && u.update_id < Math.min(...visti))) return;
    await this.ctx.storage.put(CHIAVE_VISTI, [...visti, u.update_id].sort((a, b) => a - b).slice(-FINESTRA_VISTI));

    if (u.message?.text) await this.gestisciComando(token, u.update_id, u.message);
    else if (u.callback_query) await this.gestisciCallback(token, u.callback_query);
  }

  private async gestisciComando(token: string, idUpdate: number, m: NonNullable<Update["message"]>): Promise<void> {
    const chat = m.chat?.id ?? m.from?.id;
    if (typeof chat !== "number") return;
    const comando = (m.text ?? "").trim().split(/\s/)[0]!.split("@")[0]!.toLowerCase();
    if (comando === "/start") await inviaMessaggio(token, chat, TESTO_MENU, fetchDelMomento, TASTIERA_MENU);
    else if (comando === "/cancel") await inviaMessaggio(token, chat, TESTO_ANNULLATO, fetchDelMomento);
    else if (comando === "/status") await this.avviaCatena("token", { chat, giro: idUpdate });
    else if (NON_PORTATI.has(comando)) await inviaMessaggio(token, chat, `${TESTO_NON_DISPONIBILE}: usa il bot vero.`, fetchDelMomento);
    // Altro testo, foto, comandi sconosciuti: ignorati, come fa il bot vero fuori da una conversazione.
  }

  private async gestisciCallback(token: string, c: NonNullable<Update["callback_query"]>): Promise<void> {
    if (!c.id) return;
    await rispondiCallback(token, c.id, TESTO_NON_DISPONIBILE, fetchDelMomento);
  }

  // --- Coda e alarm ---

  /** Legge-modifica-scrive la coda con soli await di storage in mezzo (gli input gate la rendono atomica). */
  private async modificaCoda(f: (coda: Voce[]) => Voce[]): Promise<Voce[]> {
    const nuova = f((await this.ctx.storage.get<Voce[]>(CHIAVE_CODA)) ?? []);
    await this.ctx.storage.put(CHIAVE_CODA, nuova);
    const t = prossimoAlarm(nuova);
    if (t === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(t);
    return nuova;
  }

  private avviaCatena(passo: NomePasso, argomenti: Record<string, unknown>): Promise<Voce[]> {
    return this.modificaCoda((coda) => accoda(coda, { quando: Date.now(), passo, argomenti }));
  }

  /** Un passo per alarm: prende la prima voce scaduta, la esegue, accoda il seguente e rimette l'alarm sulla voce piu' vicina. */
  async alarm(): Promise<void> {
    await this.inSerie(async () => {
      let scaduta: Voce | null = null;
      // La voce si toglie PRIMA di eseguirla: al piu' una volta, un passo che muore non si ripete all'infinito.
      await this.modificaCoda((coda) => {
        const s = estraiScaduta(coda, Date.now());
        scaduta = s?.voce ?? null;
        return s ? s.resto : coda;
      });
      if (!scaduta) return;
      const voce: Voce = scaduta;
      try {
        await this.eseguiPasso(voce);
        const dopo = SUCCESSIVO[voce.passo];
        if (dopo) await this.avviaCatena(dopo, voce.argomenti);
      } catch (e) {
        await this.segnalaErrore(voce, e);
      }
    });
  }

  private async segnalaErrore(voce: Voce, e: unknown): Promise<void> {
    const messaggio = e instanceof Error ? e.message : "errore";
    console.error(`BotDO: passo ${voce.passo} fallito: ${messaggio}`);
    await this.ctx.storage.delete(`dati:${(voce.argomenti as { giro?: number }).giro}`);
    await this.avvisa(voce, `❌ Errore durante il controllo dello status: ${escapeMarkdown(messaggio)}`);
  }

  // --- Passi ---

  private async leggiToken(): Promise<TokenGoogle | null> {
    this.tokenInMemoria ??= (await this.ctx.storage.get<TokenGoogle>(CHIAVE_TOKEN)) ?? null;
    return this.tokenInMemoria;
  }

  private async tokenValido(adesso: number): Promise<TokenGoogle> {
    const { credenziali } = leggiAmbiente(this.env);
    const { token, rinnovato } = await assicuraToken(await this.leggiToken(), adesso,
      () => scambiaTokenGoogle(credenziali, adesso, fetchDelMomento));
    this.tokenInMemoria = token;
    if (rinnovato) await this.ctx.storage.put(CHIAVE_TOKEN, token);
    return token;
  }

  private async eseguiPasso(voce: Voce): Promise<void> {
    const { chat, giro } = voce.argomenti as { chat: number; giro: number };
    const adesso = Date.now();
    switch (voce.passo) {
      case "token":
        await this.tokenValido(adesso);
        return;
      case "leggi-piccola": {
        const giornata = await giornataCorrente(this.env.FOOTBALL_DATA_KEY, fetchDelMomento);
        let presenti: string[] = [];
        if (giornata !== null) {
          const token = await this.tokenValido(adesso); // puo' essere scaduto tra un passo e l'altro
          const { idFoglio } = leggiAmbiente(this.env);
          presenti = giocatoriPresenti(await leggiGiocateAB(idFoglio, token.valore, fetchDelMomento), giornata);
        }
        await this.ctx.storage.put(`dati:${giro}`, { giornata, presenti, salvato: adesso });
        return;
      }
      case "rispondi": {
        const dati = await this.ctx.storage.get<{ giornata: number | null; presenti: string[] }>(`dati:${giro}`);
        if (!dati) throw new Error("dati della lettura assenti");
        await this.ctx.storage.delete(`dati:${giro}`);
        const token = this.env.TELEGRAM_TOKEN_PROVA;
        if (!token) throw new Error("TELEGRAM_TOKEN_PROVA mancante");
        const testo = dati.giornata === null ? TESTO_FOOTBALL_NON_RAGGIUNGIBILE : testoStatus(dati.giornata, dati.presenti);
        await inviaMessaggio(token, chat, testo, fetchDelMomento);
        return;
      }
    }
  }
}
