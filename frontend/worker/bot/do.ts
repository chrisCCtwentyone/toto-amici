// BotDO: istanza unica, SQLite. Riceve gli update dal Worker, li gestisce uno alla volta e fa girare la coda dei passi.
// Su Sheets scrive solo in ombra su una copia (scrittura.ts); sul KV solo quello di PROVA (kv.ts); mai Gemini, mai il webhook impostato da qui. Sezioni 1-3 di docs/BOT-CLOUDFLARE-TAPPA3.md.
import { DurableObject } from "cloudflare:workers";
import { calcolaGiornata, escapeMarkdown, rigaEDellaGiornata, type Cella, type EsitoCalcolo, type Partita, type RisultatoManuale } from "../calcolo";
import { leggiAmbiente, SCOPE_SCRITTURA } from "../sheets";
import { accoda, catenaDi, eScaduta, estraiScaduta, passoSuccessivo, prossimoAlarm, type NomePasso, type Voce } from "./coda";
import { transizione, type Evento, type StatoConversazione } from "./conversazione";
import { confrontaConFoglio, testoConfronto } from "./confronto";
import { giornataCorrente, partiteGiornata } from "./football";
import { oraDiRoma, type LavoroDovuto } from "./lavori";
import { applicaEsito, chiaveConversazione, eseguiPassoLavoro, testoErrore, type Contesto } from "./passi-lavori";
import {
  assicuraToken, leggiFogliCalcoloConToken, leggiGiocateAB, leggiSheetIdGiocateConToken, scambiaTokenGoogle, type TokenGoogle,
} from "./google";
import { leggiAdminIds, tracciaAzione } from "./admins";
import { creaSessioneAdmin, FrenoCodici, gestisciRichiestaAdmin, linkAdmin, nomeAttore, type RispostaAdmin } from "./admin";
import { kvDiProvaSicuro } from "./kv";
import { manualeSalva } from "./manuale";
import { eModoVero, impostaModo, prefisso, scritturaAttiva, tokenTelegramDi } from "./modo";
import { nuovaPassword } from "./password";
import { leggiComando, testoIstruzioni } from "./correggi";
import { PASSI_CORREGGI } from "./passi-correggi";
import { PASSI_FOTO } from "./passi-foto";
import { PASSI_IMPORTA } from "./passi-importazione";
import { contaFallimento, pubblicaCostruisci, pubblicaLeggi, pubblicaPartite, pubblicaScrivi, ultimoEsitoPubblicazione } from "./passi-pubblica";
import { testoEsitoPubblica } from "./pubblicazione";
import { idCopiaSicuro, scriviEsitoSuCopia } from "./scrittura";
import { GIOCATORI, giocatoriPresenti, testoStatus, TESTO_FOOTBALL_NON_RAGGIUNGIBILE } from "./status";
import { comandoDaBottone, comandoDaScelta, domandaPerComando, TASTIERA_FISSA, TESTO_MENU } from "./menu";
import { inviaConTastieraFissa, inviaMessaggio, inviaMessaggioSenzaFormato, modificaMessaggio, rispondiCallback, TUTTI_GLI_ADMIN } from "./telegram";
import type { Env } from "./index";

const CHIAVE_VISTI = "update_visti";
const FINESTRA_VISTI = 200;
const SCADENZA_DATI_MS = 60 * 60_000;
const CHIAVE_TOKEN = "token_google";
const CHIAVE_TOKEN_SCRITTURA = "token_google_scrittura";
const CHIAVE_CODA = "coda";
const GIORNI_SEGNALIBRI = 7;
const TESTO_RICONTROLLO = "🔁 *Ricontrollo giornata precedente*";
const testoPromemoriaSaltato = (): string => `${prefisso()}Promemoria schedine saltato: il bot era in ritardo di oltre 25 minuti sull'orario previsto.`;

export const TESTO_NON_DISPONIBILE = "Non ancora disponibile sul bot di prova";
/** Comandi del bot vero non ancora portati: si risponde, non si ignora. */
const NON_PORTATI = new Set(["/setkey", "/diagnostica", "/archiviastagione"]);

interface Update {
  update_id?: unknown;
  message?: { text?: string; photo?: { file_id?: string }[]; from?: { id?: number; first_name?: string; last_name?: string }; chat?: { id?: number } };
  callback_query?: { id?: string; data?: string; from?: { id?: number; first_name?: string; last_name?: string }; message?: { message_id?: number; chat?: { id?: number } } };
}

const fetchDelMomento: typeof fetch = (input, init) => fetch(input, init);

/** Quello che `leggi` salva e `calcola`/`confronta` rileggono. */
interface DatiLettura {
  giornata: number;
  partite: Partita[];
  /** Coppie [indice originale nel foglio Giocate, riga] delle sole righe della giornata. */
  giocate: (readonly [number, Cella[]])[];
  classifica: Cella[][] | null;
  cassa: Cella[][] | null;
  stato: Cella[][] | null;
  sheetId: number;
  salvato: number;
}

/** Primi 16 caratteri esadecimali dello SHA-256, come hashlib.sha256(...).hexdigest()[:16] del Python. */
async function sha256Corto(testo: string): Promise<string> {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(testo));
  return [...new Uint8Array(h)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class BotDO extends DurableObject<Env> {
  /** Coda di promise: un update (o un alarm) alla volta, anche se arrivano insieme. */
  private catena: Promise<void> = Promise.resolve();
  private tokenInMemoria: TokenGoogle | null = null;
  private tokenScritturaInMemoria: TokenGoogle | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    impostaModo(env, leggiAdminIds(env.ADMIN_ID, env.ADMIN_IDS));
  }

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

  /** Sveglia dal cron (solo se c'e' uno slot): scarta le voci scadute (avvisando l'owner), pulisce i dati vecchi e avvia i lavori dovuti. */
  async cron(orarioMs: number, dovuti: readonly LavoroDovuto[] = []): Promise<void> {
    await this.inSerie(async () => {
      const scartate: Voce[] = [];
      // Scaduta = pronta da troppo tempo (coda.ts): una voce nel futuro, come il promemoria programmato per ore, non lo e' mai.
      await this.modificaCoda((coda) => {
        scartate.push(...coda.filter((v) => eScaduta(v, orarioMs)));
        return coda.filter((v) => !eScaduta(v, orarioMs));
      });
      for (const v of scartate) {
        await this.avvisa(v, v.argomenti.programmato === true ? testoPromemoriaSaltato() : "Richiesta scaduta, riprova");
        await this.pulisci(v);
      }
      const dati = await this.ctx.storage.list<{ salvato?: number }>({ prefix: "dati:" });
      for (const [chiave, d] of dati) {
        if (!(typeof d.salvato === "number" && d.salvato >= orarioMs - SCADENZA_DATI_MS)) await this.ctx.storage.delete(chiave);
      }
      await this.cancellaSegnalibriVecchi(orarioMs);
      for (const l of dovuti) await this.avviaLavoro(l);
    });
  }

  /** Toglie i segnalibri `fatto:<lavoro>:<data>:<slot>` con data di Roma piu' vecchia di 7 giorni. */
  private async cancellaSegnalibriVecchi(orarioMs: number): Promise<void> {
    const limite = oraDiRoma(orarioMs - GIORNI_SEGNALIBRI * 86_400_000).data;
    const vecchi = [...(await this.ctx.storage.list({ prefix: "fatto:" })).keys()].filter((k) => (k.split(":")[2] ?? "") < limite);
    if (vecchi.length) await this.ctx.storage.delete(vecchi);
  }

  /** Al piu' una volta per slot: il segnalibro si scrive PRIMA di avviare il lavoro (se questo muore, non si ripete). */
  private async avviaLavoro(l: LavoroDovuto): Promise<void> {
    if ((await this.ctx.storage.get(l.chiave)) !== undefined) return;
    await this.ctx.storage.put(l.chiave, Date.now());
    const chat = Number(this.env.ADMIN_ID);
    if (!Number.isSafeInteger(chat) || chat <= 0) {
      console.error("BotDO: ADMIN_ID mancante, lavoro automatico non avviato");
      return;
    }
    // `giro` stringa: non collide mai con gli update_id (numeri) dei giri manuali; gli slot dei lavori sono tutti diversi.
    // Dopo il passaggio gli avvisi automatici vanno a tutti gli admin (come avvisa_admin del bot Python); in prova solo all'owner.
    const base = { chat: eModoVero() ? TUTTI_GLI_ADMIN : chat, giro: `auto-${l.data}-${l.slot}`, automatico: true };
    switch (l.lavoro) {
      case "confronto": await this.avviaCatena("giornata", { ...base, catena: "giornata" }); break;
      case "promemoria": await this.avviaCatena("programma", { ...base, catena: "programma" }); break;
      case "anomalie": await this.avviaCatena("anomalie-partite", { ...base, catena: "anomalie" }); break;
      case "riepilogo": await this.avviaCatena("token", { ...base, catena: "riepilogo" }); break;
      case "backup": await this.avviaCatena("token", { ...base, catena: "backup" }); break;
      // Solo sulla COPIA: senza SPREADSHEET_ID_COPIA il giro automatico non parte (e non dice niente: ogni 10 minuti sarebbe rumore).
      case "importa": if (scritturaAttiva(this.env)) await this.avviaCatena("token-scrittura", { ...base, catena: "importa" }); break;
      // Senza KV di prova configurato non c'e' niente da pubblicare: si salta in silenzio (R37: mai un errore per questo).
      case "pubblica": if (this.env.KV_BOT) await this.avviaCatena("token", { ...base, catena: "pubblica" }); break;
    }
  }

  private async avvisa(voce: Voce, testo: string): Promise<void> {
    const { chat } = voce.argomenti as { chat?: number };
    const token = tokenTelegramDi(this.env);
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

  private eAdmin(idUtente: number | undefined): boolean {
    return idUtente !== undefined && leggiAdminIds(this.env.ADMIN_ID, this.env.ADMIN_IDS).includes(idUtente);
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
    // Solo gli admin (l'owner piu' ADMIN_IDS): gli altri si ignorano in silenzio, senza nemmeno scrivere in storage.
    if (!this.eAdmin(u.message?.from?.id ?? u.callback_query?.from?.id)) return;
    const token = tokenTelegramDi(this.env);
    if (!token) {
      console.error("BotDO: token Telegram mancante");
      return;
    }
    // Finestra degli ultimi id visti: scarta un id gia' visto, o piu' vecchio del minimo a finestra piena. Un id fuori ordine passa.
    const visti = (await this.ctx.storage.get<number[]>(CHIAVE_VISTI)) ?? [];
    if (visti.includes(u.update_id) || (visti.length >= FINESTRA_VISTI && u.update_id < Math.min(...visti))) return;
    await this.ctx.storage.put(CHIAVE_VISTI, [...visti, u.update_id].sort((a, b) => a - b).slice(-FINESTRA_VISTI));

    if (u.message) await this.gestisciMessaggio(token, u.update_id, u.message);
    else if (u.callback_query) await this.gestisciCallback(token, u.update_id, u.callback_query);
  }

  private async gestisciMessaggio(token: string, idUpdate: number, m: NonNullable<Update["message"]>): Promise<void> {
    const chat = m.chat?.id ?? m.from?.id;
    const utente = m.from?.id;
    if (typeof chat !== "number" || typeof utente !== "number") return;
    let testo = (m.text ?? "").trim();
    // Bottone della tastiera fissa: il suo testo vale il comando. Quelli che vogliono un argomento chiedono con i bottoni.
    const daBottone = comandoDaBottone(testo);
    if (daBottone) {
      const domanda = domandaPerComando(daBottone);
      if (domanda) {
        await inviaMessaggioSenzaFormato(token, chat, prefisso() + domanda.testo, fetchDelMomento, domanda.tastiera);
        return;
      }
      testo = daBottone;
    }
    if (!testo.startsWith("/")) {
      // Testo libero e foto: contano solo dentro una conversazione (il resto la macchina a stati lo ignora, come il bot vero).
      const fileId = m.photo?.at(-1)?.file_id;
      if (testo) await this.conversazione(chat, utente, undefined, idUpdate, { tipo: "testo", testo });
      else if (fileId) await this.conversazione(chat, utente, undefined, idUpdate, { tipo: "foto", file_id: fileId });
      return;
    }
    const [primo = "", argomento] = testo.split(/\s+/);
    const comando = primo.split("@")[0]!.toLowerCase();
    const giro = idUpdate;
    if (comando === "/menu") await inviaConTastieraFissa(token, chat, prefisso() + TESTO_MENU, TASTIERA_FISSA, fetchDelMomento);
    else if (comando === "/start" || comando === "/cancel") {
      await this.conversazione(chat, utente, undefined, idUpdate, { tipo: "comando", comando: comando.slice(1), owner: this.eOwner(utente) });
      // I bottoni fissi arrivano dopo il menu: una volta sulla chat restano finche' non li si toglie.
      if (comando === "/start") await inviaConTastieraFissa(token, chat, prefisso() + TESTO_MENU, TASTIERA_FISSA, fetchDelMomento);
    } else if (comando === "/status") await this.avviaCatena("token", { chat, giro, catena: "status" });
    else if (comando === "/riepilogo") await this.avviaCatena("token", { chat, giro, catena: "riepilogo", forza: true });
    else if (comando === "/backup") await this.avviaCatena("token", { chat, giro, catena: "backup" });
    else if (comando === "/pubblica") {
      if (!this.env.KV_BOT) await inviaMessaggioSenzaFormato(token, chat, `${prefisso()}KV di prova non configurato: niente da pubblicare.`, fetchDelMomento);
      else await this.avviaCatena("token", { chat, giro, catena: "pubblica", forza: true, manuale: true });
    }
    else if (comando === "/password") await this.passwordGiocatore(token, chat, argomento);
    else if (comando === "/admin") await this.paginaAdmin(token, chat, { id: utente, first_name: m.from?.first_name, last_name: m.from?.last_name });
    else if (comando === "/schedine") {
      const g = /^[Gg](\d{1,2})$/.exec(argomento ?? "")?.[1];
      const n = Number(g);
      if (argomento !== undefined && !(g && n >= 1 && n <= 38)) {
        await inviaMessaggioSenzaFormato(token, chat, "Giornata non valida: usa /schedine G<numero da 1 a 38>", fetchDelMomento);
        return;
      }
      await this.avviaCatena("schedine", { chat, giro, catena: "schedine", ...(g ? { giornata: n } : {}) });
    } else if (comando === "/ombra") {
      const g = /^[Gg](\d{1,2})$/.exec(argomento ?? "")?.[1];
      const n = Number(g);
      if (!(g && n >= 1 && n <= 38)) {
        await inviaMessaggioSenzaFormato(token, chat, "Usa /ombra G<numero da 1 a 38>: scrive il calcolo sulla copia del foglio e la rilegge.", fetchDelMomento);
        return;
      }
      await this.avviaCatena("token", { chat, giro, catena: "ombra", giornata: n });
    } else if (comando === "/importa") {
      const g = /^[Gg](\d{1,2})$/.exec(argomento ?? "")?.[1];
      const n = Number(g);
      if (!(g && n >= 1 && n <= 38)) {
        await inviaMessaggioSenzaFormato(token, chat, `${prefisso()}Uso: /importa G11 (scrive sulla copia del foglio le schedine del sito di una giornata gia' chiusa)`, fetchDelMomento);
      } else if (!scritturaAttiva(this.env)) {
        await inviaMessaggioSenzaFormato(token, chat, `${prefisso()}Copia del foglio non configurata: niente da importare.`, fetchDelMomento);
      } else await this.avviaCatena("token-scrittura", { chat, giro, catena: "importa", giornata: n, forza: true });
    } else if (comando === "/correggi") {
      const c = leggiComando(testo.split(/\s+/).slice(1));
      if (c.tipo === "istruzioni") await inviaMessaggioSenzaFormato(token, chat, `${prefisso()}${testoIstruzioni()}`, fetchDelMomento);
      else if (!scritturaAttiva(this.env)) await inviaMessaggioSenzaFormato(token, chat, `${prefisso()}Copia del foglio non configurata: niente da correggere.`, fetchDelMomento);
      else await this.avviaCatena("token-scrittura", { chat, giro, catena: "correggi", giocatore: c.nome, giornata: c.giornata, args: c.args, utente, nome: nomeAttore({ id: utente, first_name: m.from?.first_name, last_name: m.from?.last_name }) });
    } else if (NON_PORTATI.has(comando)) await inviaMessaggio(token, chat, `${TESTO_NON_DISPONIBILE}: usa il bot vero.`, fetchDelMomento);
    // Comandi sconosciuti: ignorati, come fa il bot vero.
  }

  /**
   * /password NOME: nuova password per la scheda «Gioca» (la vecchia non vale piu'). Un solo handler: la password nasce, va in KV
   * come impronta e torna a chi l'ha chiesta, senza passare dallo storage del DO ne' dai log. Solo sul KV di PROVA.
   */
  private async passwordGiocatore(token: string, chat: number, argomento: string | undefined): Promise<void> {
    const nome = (argomento ?? "").trim().toLowerCase();
    const invia = (t: string) => inviaMessaggioSenzaFormato(token, chat, prefisso() + t, fetchDelMomento);
    if (!(GIOCATORI as readonly string[]).includes(nome)) {
      await invia(`Uso: /password NOME\nGiocatori: ${GIOCATORI.map((g) => g.toUpperCase()).join(", ")}`);
      return;
    }
    let password: string;
    try {
      const nuova = await nuovaPassword(Date.now());
      await (await kvDiProvaSicuro(this.env.KV_BOT)).put(`password_${nome.toUpperCase()}`, nuova.corpo);
      password = nuova.password;
    } catch (e) {
      console.error("BotDO: password di", nome.toUpperCase(), "non salvata:", e instanceof Error ? e.message : "errore");
      await invia(`❌ Password di ${nome.toUpperCase()} non salvata sul KV di prova, riprova fra poco.`);
      return;
    }
    await invia(`🔑 Nuova password di ${nome.toUpperCase()}:\n\n${password}\n\nVale SOLO sul KV di prova: il sito vero non la riconosce ancora (la tappa 6 lo collega al bot nuovo).`);
  }

  /** /admin: link personale alla pagina admin del sito (12 ore). In KV solo l'impronta del codice; il codice esce solo in questa risposta. */
  private async paginaAdmin(token: string, chat: number, da: { id: number; first_name?: string; last_name?: string }): Promise<void> {
    const invia = (t: string) => inviaMessaggioSenzaFormato(token, chat, prefisso() + t, fetchDelMomento);
    let codice: string;
    try {
      codice = await creaSessioneAdmin(await kvDiProvaSicuro(this.env.KV_BOT), { id: da.id, nome: nomeAttore(da) }, Date.now());
    } catch (e) {
      console.error("BotDO: sessione admin non creata:", e instanceof Error ? e.message : "errore");
      await invia("❌ Non riesco a preparare il link sul KV di prova, riprova fra poco.");
      return;
    }
    await invia(
      `🔐 La tua pagina admin (vale 12 ore, e' solo tua: non inoltrarla):\n${linkAdmin(codice)}\n\n` +
      "Il link vale SOLO sul KV di prova: il sito vero non lo riconosce ancora (la tappa 6 lo collega al bot nuovo). Per un link nuovo riscrivi /admin.",
    );
  }

  private readonly frenoCodici = new FrenoCodici();

  /** Chiamato dal Worker per /admin/chi-sono e /admin/correggi: decide il bot (R8), il Worker del sito e' solo un ponte. */
  async richiestaAdmin(percorso: "chi-sono" | "correggi", autorizzazione: string | null, corpo: string): Promise<RispostaAdmin> {
    try {
      return await gestisciRichiestaAdmin(percorso, autorizzazione, corpo, {
        kv: await kvDiProvaSicuro(this.env.KV_BOT), eAdmin: (id) => this.eAdmin(id), freno: this.frenoCodici, adessoMs: Date.now(), giocatori: GIOCATORI,
        avviaCorrezione: async (sessione, c) => {
          if (!scritturaAttiva(this.env)) throw new Error("copia del foglio non configurata");
          await this.avviaCatena("token-scrittura", { chat: sessione.id, giro: `sito-${Date.now()}`, catena: "correggi", giocatore: c.giocatore, giornata: c.giornata, args: c.argomenti, utente: sessione.id, nome: sessione.nome });
        },
      });
    } catch (e) {
      console.error("BotDO: richiesta admin non verificabile:", e instanceof Error ? e.message : "errore");
      return { stato: 503, corpo: { errore: "Non riesco a verificare il link: riprova fra poco." } };
    }
  }

  private async gestisciCallback(token: string, idUpdate: number, c: NonNullable<Update["callback_query"]>): Promise<void> {
    if (!c.id) return;
    await rispondiCallback(token, c.id, undefined, fetchDelMomento);
    const chat = c.message?.chat?.id ?? c.from?.id;
    const utente = c.from?.id;
    if (typeof chat !== "number" || typeof utente !== "number") return;
    // Scelte dei bottoni dei comandi (giornata, giocatore): si rifa' il comando che avresti scritto.
    const data = c.data ?? "";
    if (data.startsWith("cmd_")) {
      const comando = data === "cmd_annulla" ? null : comandoDaScelta(data);
      const idMsg = c.message?.message_id;
      if (idMsg !== undefined) await modificaMessaggio(token, chat, idMsg, comando ? `✅ ${comando}` : "❌ Annullato", fetchDelMomento).catch(() => undefined);
      if (comando) await this.gestisciMessaggio(token, idUpdate, { text: comando, from: c.from, chat: { id: chat } });
      return;
    }
    await this.conversazione(chat, utente, c.message?.message_id, idUpdate, { tipo: "callback", data: c.data ?? "" }, nomeAttore({ id: utente, first_name: c.from?.first_name, last_name: c.from?.last_name }));
  }

  /** Un evento alla macchina a stati: legge `conv:<chat>:<utente>`, applica la transizione, salva (o cancella) e risponde. */
  private async conversazione(chat: number, utente: number, idMessaggio: number | undefined, giro: number, evento: Evento, nome?: string): Promise<void> {
    const stato = (await this.ctx.storage.get<StatoConversazione>(chiaveConversazione(chat, utente))) ?? null;
    await applicaEsito(this.contesto(), chat, utente, idMessaggio, giro, transizione(stato, evento, Date.now()), nome);
  }

  private contesto(): Contesto {
    const adesso = Date.now();
    return { env: this.env, storage: this.ctx.storage, adesso, token: () => this.tokenValido(adesso), tokenScrittura: () => this.tokenScrittura(adesso), accoda: (p, a, q) => this.avviaCatena(p, a, q) };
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

  private avviaCatena(passo: NomePasso, argomenti: Record<string, unknown>, quando = Date.now()): Promise<Voce[]> {
    return this.modificaCoda((coda) => accoda(coda, { quando, passo, argomenti }));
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
        if ((await this.eseguiPasso(voce)) === "ripeti") return;
        const dopo = passoSuccessivo(catenaDi(voce.argomenti), voce.passo);
        // `programmato` vale solo per la prima voce (tolleranza di ritardo): i passi dopo sono voci normali.
        const { programmato: _programmato, ...argomenti } = voce.argomenti;
        if (dopo) await this.avviaCatena(dopo, argomenti);
      } catch (e) {
        await this.segnalaErrore(voce, e);
      }
    });
  }

  private async segnalaErrore(voce: Voce, e: unknown): Promise<void> {
    const messaggio = e instanceof Error ? e.message : "errore";
    console.error(`BotDO: passo ${voce.passo} fallito: ${messaggio}`);
    await this.pulisci(voce);
    const { giornata, automatico } = voce.argomenti as { giornata?: number; automatico?: boolean };
    // Importazione automatica: un blip non merita un messaggio ogni 10 minuti; il freno a 3 tentativi avvisa quando serve (R37).
    if (catenaDi(voce.argomenti) === "importa" && automatico) return;
    if (catenaDi(voce.argomenti) === "pubblica" && voce.argomenti.manuale !== true) {
      // Giro automatico: un blip isolato non merita un messaggio, il quarto di fila si'.
      const f = await contaFallimento(this.contesto(), messaggio);
      if (f.avvisa) await this.avvisa(voce, prefisso() + f.testo);
      return;
    }
    await this.avvisa(voce, testoErrore(catenaDi(voce.argomenti), messaggio, { giornata, automatico }));
  }

  /** Toglie dallo storage i dati intermedi di un giro (lettura e esito). */
  private async pulisci(voce: Voce): Promise<void> {
    const { giro } = voce.argomenti as { giro?: number | string };
    await this.ctx.storage.delete([`dati:${giro}`, `dati:${giro}:esito`]);
    // Un passo della conversazione che muore o scade lascia lo stato in attesa: lo si cancella, /start riparte da zero.
    const { chat, utente } = voce.argomenti as { chat?: number; utente?: number };
    if (catenaDi(voce.argomenti) === "partite" && typeof chat === "number" && typeof utente === "number") {
      await this.ctx.storage.delete(chiaveConversazione(chat, utente));
    }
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

  /** Come `tokenValido`, ma con lo scope di scrittura (usato solo dalla scrittura in ombra). */
  private async tokenScrittura(adesso: number): Promise<TokenGoogle> {
    const { credenziali } = leggiAmbiente(this.env);
    this.tokenScritturaInMemoria ??= (await this.ctx.storage.get<TokenGoogle>(CHIAVE_TOKEN_SCRITTURA)) ?? null;
    const { token, rinnovato } = await assicuraToken(this.tokenScritturaInMemoria, adesso,
      () => scambiaTokenGoogle(credenziali, adesso, fetchDelMomento, SCOPE_SCRITTURA));
    this.tokenScritturaInMemoria = token;
    if (rinnovato) await this.ctx.storage.put(CHIAVE_TOKEN_SCRITTURA, token);
    return token;
  }

  /** Il calcolo della giornata dai dati letti (array SPARSO: i buchi li salta calcolaGiornata, cosi' idx e' l'indice vero del foglio). */
  private calcolaDaDati(dati: DatiLettura, manualiExtra?: RisultatoManuale[]): EsitoCalcolo {
    const righeGiocate: Cella[][] = [];
    for (const [i, r] of dati.giocate) righeGiocate[i] = [...r];
    return calcolaGiornata({
      giornata: dati.giornata, partite: dati.partite, righeStato: dati.stato, righeGiocate,
      righeClassifica: dati.classifica, righeCassa: dati.cassa, sheetIdGiocate: dati.sheetId, manualiExtra,
    });
  }

  /** "ripeti" = il passo si e' riaccodato da solo (una foto per passo): la catena non avanza. */
  private async eseguiPasso(voce: Voce): Promise<void | "ripeti"> {
    const { chat, giro } = voce.argomenti as { chat: number; giro: number | string };
    const adesso = Date.now();
    switch (voce.passo) {
      case "giornata": {
        // Football-Data non risponde: si salta il giro e si avvisa l'owner (mai calcolare una giornata a caso).
        const n = await giornataCorrente(this.env.FOOTBALL_DATA_KEY, fetchDelMomento);
        if (n === null) throw new Error("giornata corrente non disponibile (Football-Data)");
        // Dopo il passaggio il giro SCRIVE sul foglio vero (come esegui_calcolo_risultati) per N e N-1: niente confronto, la verifica rilegge.
        if (eModoVero()) {
          // Le due catene scrivono la Classifica INTERA: se girassero insieme la seconda (letta prima della scrittura della prima) cancellerebbe i punti
          // appena scritti. Perciò N-1 parte solo dopo la scrittura di N (la avvia `verifica-ombra` di N, argomento `poi`).
          await this.avviaCatena("token", { chat, giro: `${giro}-ombra-${n}`, catena: "ombra", giornata: n, automatico: true, ...(n > 1 ? { poi: n - 1 } : {}) });
          return;
        }
        // N e N-1 sono due catene indipendenti (come nel bot Python): se N fallisce, N-1 gira lo stesso.
        await this.avviaCatena("token", { chat, giro: `${giro}-${n}`, catena: "confronto", giornata: n, automatico: true });
        if (n > 1) await this.avviaCatena("token", { chat, giro: `${giro}-${n - 1}`, catena: "confronto", giornata: n - 1, automatico: true, precedente: true });
        // Scrittura in ombra solo se c'e' una copia configurata (idCopiaSicuro nei passi rifiuta comunque l'ID del foglio vero).
        if (scritturaAttiva(this.env)) {
          await this.avviaCatena("token", { chat, giro: `${giro}-ombra-${n}`, catena: "ombra", giornata: n, automatico: true });
        }
        return;
      }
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
      case "leggi": {
        const { giornata } = voce.argomenti as { giornata: number };
        const token = await this.tokenValido(adesso);
        const { idFoglio } = leggiAmbiente(this.env);
        const partite = await partiteGiornata(this.env.FOOTBALL_DATA_KEY, giornata, fetchDelMomento);
        const fogli = await leggiFogliCalcoloConToken(idFoglio, token.valore, fetchDelMomento);
        const sheetId = await leggiSheetIdGiocateConToken(idFoglio, token.valore, fetchDelMomento);
        // Di Giocate si tengono solo le righe della giornata, con l'indice originale (i range G{idx+1} devono restare giusti).
        const giocate = (fogli.righeGiocate ?? []).flatMap((r, i) => (r.length && rigaEDellaGiornata(r[0], giornata) ? [[i, r] as const] : []));
        const dati: DatiLettura = { giornata, partite, giocate, classifica: fogli.righeClassifica, cassa: fogli.righeCassa, stato: fogli.righeStato, sheetId, salvato: adesso };
        await this.ctx.storage.put(`dati:${giro}`, dati);
        return;
      }
      case "calcola": {
        const dati = await this.ctx.storage.get<DatiLettura>(`dati:${giro}`);
        if (!dati) throw new Error("dati della lettura assenti");
        const { stili: _stili, ...esito } = this.calcolaDaDati(dati);
        // Gli stili (colori) non servono al confronto e pesano: non si salvano.
        await this.ctx.storage.put(`dati:${giro}:esito`, { ...esito, salvato: adesso } satisfies Omit<EsitoCalcolo, "stili"> & { salvato: number });
        return;
      }
      case "confronta": {
        const dati = await this.ctx.storage.get<DatiLettura>(`dati:${giro}`);
        const esito = await this.ctx.storage.get<Omit<EsitoCalcolo, "stili">>(`dati:${giro}:esito`);
        if (!dati || !esito) throw new Error("dati del calcolo assenti");
        await this.pulisci(voce);
        const token = tokenTelegramDi(this.env);
        if (!token) throw new Error("token Telegram mancante");
        const diff = confrontaConFoglio(esito, dati.giocate, dati.classifica);
        const { automatico, precedente } = voce.argomenti as { automatico?: boolean; precedente?: boolean };
        if (!automatico) {
          // Il giro manuale manda sempre tutto; nel bot vero non tocca l'impronta (solo l'auto update la usa).
          await inviaMessaggio(token, chat, `${prefisso()}${esito.report}`, fetchDelMomento);
          await inviaMessaggio(token, chat, `${prefisso()}${testoConfronto(dati.giornata, diff)}`, fetchDelMomento);
          return;
        }
        // Giro automatico: come task_aggiornamento_automatico, ma l'impronta e' per giornata (N e N-1 sono due giri separati).
        const impronta = `${dati.giornata}|${await sha256Corto(esito.report)}`;
        const chiave = `impronta:${dati.giornata}`;
        if (impronta !== (await this.ctx.storage.get<string>(chiave)) || diff.length) {
          const testo = precedente ? `${TESTO_RICONTROLLO}\n${esito.report}` : `⏰ **AUTO UPDATE (G.${dati.giornata})**\n\n${esito.report}`;
          await inviaMessaggio(token, chat, `${prefisso()}${testo}`, fetchDelMomento);
          await inviaMessaggio(token, chat, `${prefisso()}${testoConfronto(dati.giornata, diff)}`, fetchDelMomento);
          await this.ctx.storage.put(chiave, impronta); // dopo l'invio, come il Python: se l'invio fallisce si riprova al giro dopo
        }
        return;
      }
      case "token-scrittura":
        idCopiaSicuro(this.env); // senza copia valida non si firma nemmeno il token di scrittura
        await this.tokenScrittura(adesso);
        return;
      case "scrivi-ombra": {
        const dati = await this.ctx.storage.get<DatiLettura>(`dati:${giro}`);
        if (!dati) throw new Error("dati della lettura assenti");
        const { risultato } = voce.argomenti as { risultato?: RisultatoManuale };
        const esito = this.calcolaDaDati(dati, risultato && [risultato]);
        const idCopia = idCopiaSicuro(this.env);
        await scriviEsitoSuCopia(idCopia, esito, (await this.tokenScrittura(adesso)).valore, fetchDelMomento);
        const { stili: _stili, ...senzaStili } = esito;
        await this.ctx.storage.put(`dati:${giro}:esito`, { ...senzaStili, salvato: adesso } satisfies Omit<EsitoCalcolo, "stili"> & { salvato: number });
        return;
      }
      case "verifica-ombra": {
        const dati = await this.ctx.storage.get<DatiLettura>(`dati:${giro}`);
        const esito = await this.ctx.storage.get<Omit<EsitoCalcolo, "stili">>(`dati:${giro}:esito`);
        if (!dati || !esito) throw new Error("dati della scrittura in ombra assenti");
        await this.pulisci(voce);
        // La scrittura di questa giornata e' finita: ora puo' partire la precedente (vedi il caso "giornata").
        const { poi } = voce.argomenti as { poi?: number };
        if (typeof poi === "number") await this.avviaCatena("token", { chat, giro: `${giro}-poi`, catena: "ombra", giornata: poi, automatico: true, precedente: true });
        const token = tokenTelegramDi(this.env);
        if (!token) throw new Error("token Telegram mancante");
        // Rilegge la COPIA (non il foglio vero) e confronta quello che c'e' scritto con quello calcolato: prova che la scrittura e' arrivata uguale.
        const copia = await leggiFogliCalcoloConToken(idCopiaSicuro(this.env), (await this.tokenValido(adesso)).valore, fetchDelMomento);
        const giocateCopia = (copia.righeGiocate ?? []).flatMap((r, i) => (r.length && rigaEDellaGiornata(r[0], dati.giornata) ? [[i, r] as const] : []));
        const diff = confrontaConFoglio(esito, giocateCopia, copia.righeClassifica);
        const { automatico, risultato, precedente } = voce.argomenti as { automatico?: boolean; risultato?: RisultatoManuale; precedente?: boolean };
        // Risultato a mano: il report del ricalcolo va a chi l'ha inserito, sempre (come `report` di applica_risultato_manuale).
        if (risultato) {
          await inviaMessaggio(token, chat, `${prefisso()}${esito.report}`, fetchDelMomento);
          // Gli altri admin vedono chi ha toccato i punteggi (R18). Non solleva mai.
          const { utente, nome } = voce.argomenti as { utente?: number; nome?: string };
          if (typeof utente === "number") {
            const r = risultato;
            await tracciaAzione(token, leggiAdminIds(this.env.ADMIN_ID, this.env.ADMIN_IDS), { id: utente, nome: nome ?? `Admin ${utente}` },
              `ha inserito a mano ${escapeMarkdown(r.casa)} ${r.gol_casa}-${r.gol_ospite} ${escapeMarkdown(r.ospite)} (Giornata ${dati.giornata}).`);
          }
        }
        const impronta = `${dati.giornata}|${await sha256Corto(JSON.stringify([esito.celle, esito.classifica, esito.cassaNuove]))}`;
        const chiave = `impronta-ombra:${dati.giornata}`;
        // Giro automatico: si scrive a ogni giro, ma si avvisa solo se qualcosa e' cambiato o la rilettura non torna.
        if (automatico && impronta === (await this.ctx.storage.get<string>(chiave)) && !diff.length) return;
        if (eModoVero()) {
          // Come task_aggiornamento_automatico: il report (e il ricontrollo della precedente) a tutti gli admin, solo se e' cambiato.
          // Con un risultato a mano il report e' gia' partito sopra, a chi l'ha inserito.
          const a = risultato ? chat : TUTTI_GLI_ADMIN;
          if (!risultato) await inviaMessaggio(token, a, precedente ? `${TESTO_RICONTROLLO}\n${esito.report}` : `⏰ **AUTO UPDATE (G.${dati.giornata})**\n\n${esito.report}`, fetchDelMomento);
          if (diff.length) await inviaMessaggio(token, a, `⚠️ ${testoConfronto(dati.giornata, diff)}`, fetchDelMomento);
          await this.ctx.storage.put(chiave, impronta);
          return;
        }
        const riga = `${esito.celle.length / 2} righe di Giocate, ${esito.classifica?.length ?? 0} di Classifica, ${esito.cassaNuove.length} nuove di Cassa`;
        await inviaMessaggio(token, chat, `${prefisso()}✍️ Scrittura in ombra G.${dati.giornata} sulla COPIA del foglio: ${riga}.\n${testoConfronto(dati.giornata, diff)}`, fetchDelMomento);
        await this.ctx.storage.put(chiave, impronta);
        return;
      }
      case "rispondi": {
        const dati = await this.ctx.storage.get<{ giornata: number | null; presenti: string[] }>(`dati:${giro}`);
        if (!dati) throw new Error("dati della lettura assenti");
        await this.ctx.storage.delete(`dati:${giro}`);
        const token = tokenTelegramDi(this.env);
        if (!token) throw new Error("token Telegram mancante");
        const testo = dati.giornata === null ? TESTO_FOOTBALL_NON_RAGGIUNGIBILE : testoStatus(dati.giornata, dati.presenti);
        await inviaMessaggio(token, chat, testo, fetchDelMomento);
        return;
      }
      case "importa-scelta": case "importa-stato": case "importa-sito": case "importa-scrivi":
      case "importa-confronta": case "importa-chiudi": case "importa-invio":
        await PASSI_IMPORTA[voce.passo](this.contesto(), voce.argomenti); return;
      case "correggi-scelta": case "correggi-leggi": case "correggi-applica": case "correggi-salva": case "correggi-invio":
        await PASSI_CORREGGI[voce.passo](this.contesto(), voce.argomenti); return;
      case "foto-controllo": case "foto-partite": case "foto-leggi": case "foto-invio": case "foto-scrivi": case "foto-fine":
        return PASSI_FOTO[voce.passo](this.contesto(), voce.argomenti);
      case "manuale-salva": await manualeSalva(this.contesto(), voce.argomenti); return;
      case "pubblica-partite": await pubblicaPartite(this.contesto(), voce.argomenti); return;
      case "pubblica-leggi": await pubblicaLeggi(this.contesto(), voce.argomenti); return;
      case "pubblica-costruisci": await pubblicaCostruisci(this.contesto(), voce.argomenti); return;
      case "pubblica-scrivi": {
        await pubblicaScrivi(this.contesto(), voce.argomenti);
        if (voce.argomenti.manuale !== true) return;
        const esito = await ultimoEsitoPubblicazione(this.ctx, giro);
        const t = tokenTelegramDi(this.env);
        if (esito && t) await inviaMessaggioSenzaFormato(t, chat, prefisso() + testoEsitoPubblica(esito), fetchDelMomento);
        return;
      }
      default:
        await eseguiPassoLavoro(this.contesto(), voce.passo, voce.argomenti);
    }
  }
}
