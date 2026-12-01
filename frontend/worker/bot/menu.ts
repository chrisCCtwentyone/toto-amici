// Bottoni del bot per gli admin: la tastiera fissa sotto la chat (un tocco = un comando) e le scelte con bottoni (giornata, giocatore)
// per i comandi che vogliono un argomento. Il testo del bottone arriva come un messaggio normale: qui si traduce in comando.
import type { Tastiera } from "./telegram";
import { GIOCATORI } from "./status";

/** Etichette della tastiera fissa -> comando. Niente "/" da scrivere. */
export const BOTTONI_MENU: readonly (readonly { testo: string; comando: string }[])[] = [
  [{ testo: "🏠 Menu", comando: "/start" }, { testo: "📊 Stato", comando: "/status" }, { testo: "🔐 Admin", comando: "/admin" }],
  [{ testo: "📣 Pubblica", comando: "/pubblica" }, { testo: "📋 Schedine", comando: "/schedine" }, { testo: "📝 Riepilogo", comando: "/riepilogo" }],
  [{ testo: "📥 Importa", comando: "/importa" }, { testo: "✏️ Correggi", comando: "/correggi" }, { testo: "🔑 Password", comando: "/password" }],
];

const DA_ETICHETTA = new Map(BOTTONI_MENU.flat().map((b) => [b.testo, b.comando]));

/** «📊 Stato» -> «/status»; qualunque altro testo -> null. */
export const comandoDaBottone = (testo: string): string | null => DA_ETICHETTA.get(testo) ?? null;

export const TASTIERA_FISSA = BOTTONI_MENU.map((riga) => riga.map((b) => ({ text: b.testo })));

export const TESTO_MENU = "Usa i bottoni qui sotto: niente da scrivere.";

const ANNULLA = { text: "❌ Annulla", callback_data: "cmd_annulla" };
const capitalizza = (g: string) => g.charAt(0).toUpperCase() + g.slice(1).toLowerCase();

/** Giornate 1-38, righe da 5 (come il menu del bot vero). `azione` e' importa. */
export function sceltaGiornata(azione: string): Tastiera {
  const righe: Tastiera = [];
  for (let r = 1; r < 39; r += 5) {
    const riga = [];
    for (let i = r; i <= Math.min(r + 4, 38); i++) riga.push({ text: String(i), callback_data: `cmd_${azione}_${i}` });
    righe.push(riga);
  }
  righe.push([ANNULLA]);
  return righe;
}

/** Giocatori, 4 per riga. `azione` e' pw (password) o corr (correggi). */
export function sceltaGiocatore(azione: string): Tastiera {
  const righe: Tastiera = [];
  for (let r = 0; r < GIOCATORI.length; r += 4) righe.push(GIOCATORI.slice(r, r + 4).map((g) => ({ text: capitalizza(g), callback_data: `cmd_${azione}_${g}` })));
  righe.push([ANNULLA]);
  return righe;
}

/** Cosa chiedere con i bottoni per un comando che vuole un argomento; null se il comando parte da solo. */
export function domandaPerComando(comando: string): { testo: string; tastiera: Tastiera } | null {
  if (comando === "/importa") return { testo: "📥 Di quale giornata importo le schedine del sito?", tastiera: sceltaGiornata("importa") };
  if (comando === "/password") return { testo: "🔑 Per chi faccio la nuova password?", tastiera: sceltaGiocatore("pw") };
  if (comando === "/correggi") return { testo: "✏️ Di chi vuoi vedere la schedina?", tastiera: sceltaGiocatore("corr") };
  return null;
}

/** «cmd_importa_13» -> «/importa G13»; «cmd_pw_silvio» -> «/password silvio»; null se non e' una scelta valida. */
export function comandoDaScelta(data: string): string | null {
  const m = /^cmd_(importa|pw|corr)_(\w+)$/.exec(data);
  if (!m) return null;
  const [, azione, valore] = m as unknown as [string, string, string];
  if (azione === "importa") {
    const n = Number(valore);
    return Number.isInteger(n) && n >= 1 && n <= 38 ? `/importa G${n}` : null;
  }
  if (!(GIOCATORI as readonly string[]).includes(valore)) return null;
  return `${azione === "pw" ? "/password" : "/correggi"} ${valore}`;
}
