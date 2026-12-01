import { escapeMarkdown } from "../calcolo";
import { inviaMessaggio } from "./telegram";
import { prefisso } from "./modo";

const fetchDelMomento: typeof fetch = (input, init) => fetch(input, init);

// Piu' admin (R18): l'owner piu' quelli di ADMIN_IDS. Come leggi_admin_ids del bot Python.

/** L'owner sempre primo, nessun doppione; un valore non numerico si scarta (una virgola di troppo non deve fermare il bot). */
export function leggiAdminIds(owner: string | undefined, grezzo: string | undefined): number[] {
  const ids: number[] = [];
  for (const pezzo of [owner ?? "", ...(grezzo ?? "").split(/[,;\s]+/)]) {
    if (!/^-?\d+$/.test(pezzo)) continue;
    const n = Number(pezzo);
    if (Number.isSafeInteger(n) && n > 0 && !ids.includes(n)) ids.push(n);
  }
  return ids;
}

/** Chi riceve un messaggio: `destinatari` assente = tutti gli admin; `escludi` toglie chi ha fatto l'azione. */
export function destinatariNotifica(admin: readonly number[], destinatari?: number | readonly number[], escludi?: number): number[] {
  const lista = destinatari === undefined ? [...admin] : typeof destinatari === "number" ? [destinatari] : [...destinatari];
  return lista.filter((i) => i !== escludi);
}

/** Manda a ciascuno; un invio fallito (es. 403: ha bloccato il bot) non ferma gli altri. Torna quanti l'hanno ricevuto. */
export async function avvisaAdmin(token: string, admin: readonly number[], testo: string, opzioni: { destinatari?: number | readonly number[]; escludi?: number } = {}): Promise<number> {
  let inviati = 0;
  for (const chat of destinatariNotifica(admin, opzioni.destinatari, opzioni.escludi)) {
    try {
      await inviaMessaggio(token, chat, testo, fetchDelMomento);
      inviati++;
    } catch {
      console.error("avvisaAdmin: notifica non riuscita");
    }
  }
  return inviati;
}

/** Avvisa gli ALTRI admin di un'azione su punteggi o dati. Non solleva mai: l'operazione e' gia' andata a buon fine. */
export async function tracciaAzione(token: string, admin: readonly number[], attore: { id: number; nome: string }, testo: string): Promise<number> {
  try {
    console.log(`AZIONE ADMIN — ${attore.nome} (id ${attore.id}): ${testo}`);
    return await avvisaAdmin(token, admin, `${prefisso()}👤 *${escapeMarkdown(attore.nome)}* ${testo}`, { escludi: attore.id });
  } catch {
    console.error("Tracciabilita' non riuscita (l'operazione era andata a buon fine)");
    return 0;
  }
}
