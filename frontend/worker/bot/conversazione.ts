// Macchina a stati PURA delle conversazioni del bot di prova: "carica foto" e "risultato manuale"
// (piu' i menu che le aprono). Replica il ConversationHandler principale di bot_telegram.py (righe 4692-4747),
// testi, tastiere e callback_data identici. Nessun I/O: il DO legge lo stato da `conv:<chat_id>:<user_id>`,
// chiama transizione(), salva `stato` (o cancella la chiave se e' null) e manda le `risposte`.
//
// DATI ESTERNI: scelta "richiesta" (la piu' semplice, e il DO ha gia' football.ts). Quando serve l'elenco partite
// la transizione restituisce `serve: {tipo:"partite", giornata}` e lo stato con `attesa` valorizzato; il DO scarica
// le partite e richiama transizione() con l'evento {tipo:"dati", partite} (null se Football-Data non risponde).
// Ogni partita deve avere anche utcDate (partiteGiornata di football.ts oggi lo scarta: va aggiunto).
// `serve: {tipo:"confronto", giornata}` = "Aggiorna risultati": lo stato e' gia' chiuso, il resto lo fa il DO.
//
// Risposte: `modifica: true` = editMessageText del messaggio del bottone premuto (query.edit_message_text),
// altrimenti un messaggio nuovo (reply_text / send_message). Il DO manda tutto con Markdown + ripiego (R14).
// Scadenza: aggiornato_il piu' vecchio di 24 ore = conversazione assente (decisione dell'utente, il Python non ne ha).
// Chi non e' admin lo scarta il DO prima (e_admin); l'evento comando "start" porta `owner` per il bottone chiave API.
import { escapeMarkdown } from "../calcolo";
import { GIOCATORI } from "./status";
import type { Tastiera } from "./telegram";

export const SCADENZA_CONVERSAZIONE_MS = 24 * 3600 * 1000;
export const TESTO_ANNULLATO = "❌ Operazione annullata. Scrivi /start per riaprire il menu.";
const TESTO_NO_CHIAVE = "In tappa 3 non cambio la chiave: usa il bot vero.";

export type NomeStato =
  | "MENU" | "ATTESA_FOTO" | "SCELTA_GIORNATA" | "SCELTA_GIOCATORE" | "CONFERMA"
  | "SCELTA_GIORNATA_UPDATE" | "SCELTA_GIORNATA_MANUALE" | "SCELTA_PARTITA_MANUALE"
  | "ATTESA_RISULTATO" | "CONFERMA_RISULTATO" | "CONFERMA_LETTURA";

/** Quello che l'IA ha letto da una schedina, in attesa del «Conferma e Salva». */
export type LetturaSalvata = { righe: { partita_id: number; partita: string; pronostico: string; quota: number }[]; vincita: number | null };
export type PartitaScelta = { casa: string; ospite: string; casa_full: string; ospite_full: string };
/** Partita come arriva da Football-Data, ridotta ai campi che servono qui. */
export type PartitaFD = {
  utcDate?: string;
  homeTeam: { name?: string; shortName?: string };
  awayTeam: { name?: string; shortName?: string };
};
export type StatoConversazione = {
  stato: NomeStato;
  giornata?: string;
  giocatore?: string;
  file_id: string[];
  partite?: PartitaScelta[]; // elenco mostrato nella scelta partita (manuale_matches)
  partita?: PartitaScelta;
  risultato?: { gol_casa: number; gol_ospite: number };
  attesa?: "partite_schedina" | "partite_manuale"; // sto aspettando {tipo:"dati"} dal DO
  lettura?: LetturaSalvata;
  aggiornato_il: number;
};
export type Evento =
  | { tipo: "callback"; data: string }
  | { tipo: "testo"; testo: string }
  | { tipo: "foto"; file_id: string }
  | { tipo: "comando"; comando: string; owner?: boolean }
  | { tipo: "dati"; partite: PartitaFD[] | null };
export type Risposta = { testo: string; tastiera?: Tastiera; modifica?: boolean };
export type Richiesta = { tipo: "partite"; giornata: number } | { tipo: "confronto"; giornata: number }
  | { tipo: "manuale"; giornata: number; casa: string; ospite: string; gol_casa: number; gol_ospite: number }
  | { tipo: "foto"; giornata: number; giocatore: string; file_id: string[] }
  | { tipo: "foto-salva"; giornata: number; giocatore: string; lettura: LetturaSalvata };
export type Esito = { stato: StatoConversazione | null; risposte: Risposta[]; serve?: Richiesta };

const bottone = (text: string, callback_data: string) => ({ text, callback_data });
const ANNULLA = bottone("❌ Annulla", "annulla_azione");
const TASTIERA_ANNULLA: Tastiera = [[ANNULLA]];

/** Righe da 5 (1-5 ... 31-35) e ultima 36-38, come range(1, 39, 5) + kb[-1] del Python. */
function tastieraGiornate(prefisso: string): Tastiera {
  const righe: Tastiera = [];
  for (let r = 1; r < 39; r += 5) {
    const fine = r === 36 ? 38 : r + 4;
    const riga = [];
    for (let i = r; i <= fine; i++) riga.push(bottone(String(i), `${prefisso}_${i}`));
    righe.push(riga);
  }
  righe.push([ANNULLA]);
  return righe;
}

const capitalizza = (g: string) => g.charAt(0).toUpperCase() + g.slice(1).toLowerCase();
const nomeSquadra = (s: { name?: string; shortName?: string }) => s.shortName || s.name || "";

function tastieraGiocatori(): Tastiera {
  const righe: Tastiera = [];
  for (let r = 0; r < GIOCATORI.length; r += 4)
    righe.push(GIOCATORI.slice(r, r + 4).map((g) => bottone(capitalizza(g), `giocatore_${g}`)));
  righe.push([ANNULLA]);
  return righe;
}

/** Orario (ms) dell'ultima partita se e' GIA' iniziata, altrimenti null (come ultimo_calcio_inizio_passato). */
export function ultimoCalcioInizioPassato(partite: PartitaFD[], adesso: number): number | null {
  const orari: number[] = [];
  for (const m of partite) {
    const t = typeof m.utcDate === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(m.utcDate) ? Date.parse(m.utcDate) : NaN;
    if (Number.isNaN(t)) return null;
    orari.push(t);
  }
  if (!orari.length) return null;
  const ultimo = Math.max(...orari);
  return ultimo < adesso ? ultimo : null;
}

/** "%d/%m alle %H:%M" in ora di Roma. */
function quandoRoma(ms: number): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat("it-IT", {
    timeZone: "Europe/Rome", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.day}/${p.month} alle ${p.hour}:${p.minute}`;
}

/** Come leggi_risultato_manuale: due numeri da 1-2 cifre e un separatore (anche lineette e spazi invisibili). */
export function leggiRisultatoManuale(testo: string): [number, number] | null {
  const t = String(testo).replace(/[\u200b\u200c\u200d\u200e\u200f\u2060\ufeff\u00a0]/g, " ").trim();
  const m = /^(\d{1,2})\s*[-–—−‐‑‒:]\s*(\d{1,2})$/.exec(t);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/** Dentro i backtick l'escape non vale (il backslash resterebbe visibile): basta che il nome non contenga backtick. */
const dentroCodice = (t: string): string => t.replaceAll("`", "'");
const giornataValida = (s: string | undefined): s is string => !!s && /^\d{1,2}$/.test(s) && +s >= 1 && +s <= 38;
const chiudi = (risposte: Risposta[], serve?: Richiesta): Esito => ({ stato: null, risposte, ...(serve ? { serve } : {}) });
const annullato = (modifica: boolean): Esito => chiudi([{ testo: TESTO_ANNULLATO, modifica }]);

function menu(owner: boolean): Risposta {
  const tastiera: Tastiera = [
    [bottone("📥 Carica Schedina", "menu_carica")],
    [bottone("⚽ Aggiorna Risultati & Punteggi", "menu_aggiorna")],
    [bottone("✍️ Inserisci Risultato Manuale", "menu_manuale")],
  ];
  if (owner) tastiera.push([bottone("⚙️ Cambia Chiave API", "menu_cambia_key")]);
  return { testo: "👋 *Menu Principale Toto-Amici*\nCosa vuoi fare?", tastiera };
}

const testoAnalisi = (nFoto: number, giocatore: string): string => `⏳ L'IA Gemini sta analizzando le foto (${nFoto}) di ${capitalizza(giocatore)}...`;
const DOMANDA_GIORNATA_FOTO = "📅 A quale **Giornata** si riferisce questa bolletta?";

function chiediGiocatore(s: StatoConversazione, adesso: number): Esito {
  return {
    stato: { ...s, stato: "SCELTA_GIOCATORE", attesa: undefined, aggiornato_il: adesso },
    risposte: [{ testo: `✅ Giornata: ${s.giornata}\n\n👤 Di chi è?`, tastiera: tastieraGiocatori(), modifica: true }],
  };
}

/** Risposta ai dati delle partite, sia per la schedina (controllo giornata finita) sia per il risultato manuale. */
function conDati(s: StatoConversazione, partite: PartitaFD[] | null, adesso: number): Esito {
  if (s.attesa === "partite_schedina") {
    // Football-Data non risponde: si lascia passare (e' un aiuto contro il clic sbagliato, non una guardia).
    const ultimo = partite ? ultimoCalcioInizioPassato(partite, adesso) : null;
    if (ultimo === null) return chiediGiocatore(s, adesso);
    const g = s.giornata;
    return {
      stato: { ...s, attesa: undefined, aggiornato_il: adesso },
      risposte: [{
        testo: `⚠️ *Attenzione: la Giornata ${g} è già finita* (ultima partita iniziata il ${quandoRoma(ultimo)}).\n\n` +
          `Sei sicuro che questa bolletta sia della *Giornata ${g}*?`,
        tastiera: [
          [bottone(`✅ Sì, è la Giornata ${g}`, `giornataok_${g}`)],
          [bottone("🔙 Scegli un'altra giornata", "cambia_giornata")],
          [ANNULLA],
        ],
        modifica: true,
      }],
    };
  }
  // partite_manuale
  if (!partite || !partite.length) {
    return chiudi([{
      testo: "⚠️ Non riesco a recuperare l'elenco partite per questa giornata (l'API non risponde). Riprova più tardi.",
      tastiera: TASTIERA_ANNULLA,
    }]);
  }
  const elenco: PartitaScelta[] = partite.map((m) => ({
    casa: nomeSquadra(m.homeTeam), ospite: nomeSquadra(m.awayTeam),
    casa_full: m.homeTeam.name ?? "", ospite_full: m.awayTeam.name ?? "",
  }));
  return {
    stato: { ...s, stato: "SCELTA_PARTITA_MANUALE", attesa: undefined, partite: elenco, aggiornato_il: adesso },
    risposte: [{
      testo: `✍️ Giornata ${s.giornata} — quale partita vuoi inserire?`,
      tastiera: [...elenco.map((p, i) => [bottone(`${p.casa} - ${p.ospite}`, `manualep_${i}`)]), [ANNULLA]],
    }],
  };
}

function callback(s: StatoConversazione, data: string, adesso: number): Esito | null {
  const resta = (parziale: Partial<StatoConversazione>, risposte: Risposta[], serve?: Richiesta): Esito =>
    ({ stato: { ...s, ...parziale, aggiornato_il: adesso }, risposte, ...(serve ? { serve } : {}) });
  const annulla = data === "annulla_azione";
  switch (s.stato) {
    case "MENU":
      if (data === "menu_carica") {
        return resta({ stato: "ATTESA_FOTO", file_id: [] }, [{
          testo: "📸 **Invio Foto Multiple**\nMandami pure una o più foto della bolletta. Quando hai finito, clicca su **Finito / Avanti**!",
          tastiera: [[bottone("✅ Finito / Avanti", "fine_invio_foto")], [ANNULLA]], modifica: true,
        }]);
      }
      if (data === "menu_aggiorna") {
        return resta({ stato: "SCELTA_GIORNATA_UPDATE" }, [{
          testo: "📅 Quale **Giornata** vuoi aggiornare e calcolare?", tastiera: tastieraGiornate("update"), modifica: true,
        }]);
      }
      if (data === "menu_manuale") {
        return resta({ stato: "SCELTA_GIORNATA_MANUALE" }, [{
          testo: "✍️ **Inserimento Risultato Manuale**\nPer quale **Giornata**?", tastiera: tastieraGiornate("manualeg"), modifica: true,
        }]);
      }
      // Come il Python per un non-owner; in tappa 3 anche per l'owner la chiave resta sul bot vero.
      if (data === "menu_cambia_key") return chiudi([{ testo: TESTO_NO_CHIAVE, modifica: true }]);
      return null;
    case "ATTESA_FOTO":
      if (annulla) return annullato(true);
      if (data === "fine_invio_foto") {
        if (!s.file_id.length) {
          return resta({}, [{ testo: "⚠️ Non hai inviato nessuna foto! Mandane almeno una.", tastiera: TASTIERA_ANNULLA, modifica: true }]);
        }
        return resta({ stato: "SCELTA_GIORNATA" }, [{ testo: DOMANDA_GIORNATA_FOTO, tastiera: tastieraGiornate("giornata"), modifica: true }]);
      }
      return null;
    case "SCELTA_GIORNATA": {
      if (annulla) return annullato(true);
      const [prefisso, g] = data.split("_");
      if (prefisso === "giornata" && giornataValida(g)) {
        return resta({ giornata: g, attesa: "partite_schedina" }, [], { tipo: "partite", giornata: Number(g) });
      }
      if (data === "cambia_giornata") {
        return resta({}, [{ testo: DOMANDA_GIORNATA_FOTO, tastiera: tastieraGiornate("giornata"), modifica: true }]);
      }
      if (prefisso === "giornataok" && giornataValida(g)) return chiediGiocatore({ ...s, giornata: g }, adesso);
      return null;
    }
    case "SCELTA_GIOCATORE": {
      if (annulla) return annullato(true);
      const g = /^giocatore_([^_]+)$/.exec(data)?.[1];
      if (!g || !GIOCATORI.includes(g)) return null;
      return resta({ stato: "CONFERMA", giocatore: g }, [{
        testo: `⚠️ Vuoi elaborare:\n👤 **${capitalizza(g)}** - 📅 **Giornata ${s.giornata}** (${s.file_id.length} foto)?`,
        tastiera: [[bottone("✅ Conferma", "conferma_si")], [bottone("❌ Annulla", "conferma_no")]], modifica: true,
      }]);
    }
    case "CONFERMA":
      if (annulla || data === "conferma_no") return annullato(true);
      // Doppioni e lettura con Gemini li fa la catena "foto" (passi-foto.ts); lo stato riparte da CONFERMA_LETTURA.
      if (data === "conferma_si" && s.giocatore && giornataValida(s.giornata)) {
        return chiudi([{ testo: testoAnalisi(s.file_id.length, s.giocatore), modifica: true }],
          { tipo: "foto", giornata: Number(s.giornata), giocatore: s.giocatore, file_id: s.file_id });
      }
      return null;
    case "CONFERMA_LETTURA": {
      if (annulla || data === "salva_ia_no") return chiudi([{ testo: "❌ Salvataggio annullato. Carica foto più chiare o correggi a mano.", modifica: true }]);
      if (data !== "salva_ia_si" || !s.lettura || !s.giocatore || !giornataValida(s.giornata)) return null;
      return chiudi([{ testo: "⏳ Scrittura su Google Sheets in corso...", modifica: true }],
        { tipo: "foto-salva", giornata: Number(s.giornata), giocatore: s.giocatore, lettura: s.lettura });
    }
    case "SCELTA_GIORNATA_UPDATE": {
      if (annulla) return annullato(true);
      const g = /^update_(\d+)$/.exec(data)?.[1];
      if (!giornataValida(g)) return null;
      return chiudi([{ testo: `⏳ Aggiornamento manuale Giornata ${g}...`, modifica: true }], { tipo: "confronto", giornata: Number(g) });
    }
    case "SCELTA_GIORNATA_MANUALE": {
      if (annulla) return annullato(true);
      const g = /^manualeg_(\d+)$/.exec(data)?.[1];
      if (!giornataValida(g)) return null;
      return resta({ giornata: g, attesa: "partite_manuale" },
        [{ testo: `⏳ Recupero le partite della Giornata ${g}...`, modifica: true }], { tipo: "partite", giornata: Number(g) });
    }
    case "SCELTA_PARTITA_MANUALE": {
      if (annulla) return annullato(true);
      const i = /^manualep_(\d+)$/.exec(data)?.[1];
      const p = i === undefined ? undefined : s.partite?.[Number(i)];
      if (!p) return null;
      return resta({ stato: "ATTESA_RISULTATO", partita: p }, [{
        testo: `✍️ **${escapeMarkdown(p.casa)} - ${escapeMarkdown(p.ospite)}**\n\n` +
          `Scrivimi il risultato finale in **questo formato esatto**, solo numeri e un trattino, senz'altro testo:\n\n` +
          `\`gol${dentroCodice(p.casa)}-gol${dentroCodice(p.ospite)}\`\n\n` +
          `Esempio: se ${escapeMarkdown(p.casa)} ha vinto 2 a 1, scrivi \`2-1\``,
        tastiera: TASTIERA_ANNULLA, modifica: true,
      }]);
    }
    case "ATTESA_RISULTATO":
      return annulla ? annullato(true) : null;
    case "CONFERMA_RISULTATO":
      // Qui il Python ha solo confermamanuale_*: annulla_azione non e' tra i callback ammessi.
      if (data === "confermamanuale_no") return annullato(true);
      if (data === "confermamanuale_si") {
        const giornata = Number(s.giornata);
        if (!s.partita || !s.risultato || !Number.isInteger(giornata)) return annullato(true);
        return chiudi([{ testo: "⏳ Applico il risultato e ricalcolo i punteggi...", modifica: true }],
          { tipo: "manuale", giornata, casa: s.partita.casa_full, ospite: s.partita.ospite_full, ...s.risultato });
      }
      return null;
  }
}

function testo(s: StatoConversazione, t: string, adesso: number): Esito | null {
  if (s.stato !== "ATTESA_RISULTATO" || !s.partita) return null;
  const { casa, ospite } = s.partita;
  const ripeti = (msg: string): Esito => ({ stato: { ...s, aggiornato_il: adesso }, risposte: [{ testo: msg }] });
  const gol = leggiRisultatoManuale(t.trim());
  if (!gol) {
    return ripeti(`⚠️ Formato non valido (ho ricevuto: «${escapeMarkdown(Array.from(t.trim()).slice(0, 20).join(""))}»). ` +
      `Scrivi due numeri separati da un trattino, es. \`2-1\`.\n\nRiprova per **${escapeMarkdown(casa)} - ${escapeMarkdown(ospite)}**:`);
  }
  const [gol_casa, gol_ospite] = gol;
  if (gol_casa > 20 || gol_ospite > 20) return ripeti(`⚠️ Numero di gol non plausibile. Riprova per **${escapeMarkdown(casa)} - ${escapeMarkdown(ospite)}**:`);
  return {
    stato: { ...s, stato: "CONFERMA_RISULTATO", risultato: { gol_casa, gol_ospite }, aggiornato_il: adesso },
    risposte: [{
      testo: `⚠️ Stai per registrare:\n\n**${escapeMarkdown(casa)} ${gol_casa} - ${gol_ospite} ${escapeMarkdown(ospite)}**\n📅 Giornata ${s.giornata}\n\n` +
        `Verranno segnate tutte le schedine con questa partita ancora IN CORSO. Le partite di questa giornata già segnate non verranno toccate.\n\n` +
        `Il risultato resta memorizzato: vale anche per i ricalcoli e per le schedine del sito importate dopo. Se sbagli, reinseriscilo giusto.\n\n` +
        `Confermi?`,
      tastiera: [[bottone("✅ Conferma", "confermamanuale_si")], [bottone("❌ Annulla", "confermamanuale_no")]],
    }],
  };
}

/**
 * Un passo della conversazione. `stato` e' quello letto dal DO (null se assente); `adesso` in ms.
 * Evento non previsto nello stato corrente: lo stato resta com'e' (senza toccare aggiornato_il) e nessuna risposta.
 */
export function transizione(stato: StatoConversazione | null, evento: Evento, adesso: number): Esito {
  const vivo = stato && adesso - stato.aggiornato_il < SCADENZA_CONVERSAZIONE_MS ? stato : null;
  // /start vale sempre (allow_reentry) e riparte da MENU, anche con la conversazione scaduta.
  if (evento.tipo === "comando" && evento.comando === "start") {
    return {
      stato: { stato: "MENU", file_id: [], aggiornato_il: adesso },
      risposte: [menu(!!evento.owner)],
    };
  }
  if (!vivo) return { stato: null, risposte: [] };
  if (evento.tipo === "comando") return evento.comando === "cancel" ? annullato(false) : { stato: vivo, risposte: [] };
  if (vivo.attesa) {
    // Aspetto i dati dal DO: nel frattempo solo /start e /cancel (sopra) hanno effetto.
    return evento.tipo === "dati" ? conDati(vivo, evento.partite, adesso) : { stato: vivo, risposte: [] };
  }
  let esito: Esito | null = null;
  if (evento.tipo === "callback") esito = callback(vivo, evento.data, adesso);
  else if (evento.tipo === "testo") esito = testo(vivo, evento.testo, adesso);
  else if (evento.tipo === "foto" && vivo.stato === "ATTESA_FOTO") {
    const file_id = [...vivo.file_id, evento.file_id];
    const tot = file_id.length;
    esito = {
      stato: { ...vivo, file_id, aggiornato_il: adesso },
      risposte: [{
        testo: `📸 Foto #${tot} ricevuta! Mandane altre oppure clicca **Finito**.`,
        tastiera: [[bottone(`✅ Finito (Inviate ${tot} foto)`, "fine_invio_foto")], [ANNULLA]],
      }],
    };
  }
  return esito ?? { stato: vivo, risposte: [] };
}
