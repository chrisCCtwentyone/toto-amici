// Password dei giocatori per la scheda «Gioca» (tappa 4, blocco 2). Rifa' genera_password / impronta_password di bot_telegram.py.
// In KV va SOLO {sale, impronta, creata_il}: la password in chiaro esce una volta, nella risposta all'admin, e non resta in nessun
// altro posto (ne' storage del DO, ne' log).
import { improntaPassword } from "../schedina";

/** Parole corte, senza accenti: si dettano a voce. Una prova le confronta con PAROLE_PASSWORD del Python. */
export const PAROLE_PASSWORD = [
  "ape", "arco", "baia", "bosco", "cane", "capra", "cielo", "cigno", "corvo", "duna",
  "faro", "fiume", "foca", "gatto", "gufo", "isola", "lago", "lama", "lepre", "lince",
  "luna", "lupo", "mare", "melo", "monte", "mora", "neve", "noce", "nube", "oca",
  "onda", "orso", "pera", "pino", "porto", "prato", "rana", "riva", "rosa", "sole",
  "tigre", "topo", "torre", "trota", "vela", "vento", "volpe", "zebra",
] as const;

/** Intero casuale in [0, n) senza distorsione (scarta i valori che farebbero preferire i numeri bassi). */
export function interoCasuale(n: number, bytes: (a: Uint32Array) => Uint32Array = (a) => crypto.getRandomValues(a)): number {
  const limite = Math.floor(2 ** 32 / n) * n;
  for (;;) {
    const v = bytes(new Uint32Array(1))[0]!;
    if (v < limite) return v % n;
  }
}

/** «tigre-lago-pino-42»: tre parole e un numero di due cifre (~10 milioni di combinazioni). */
export function generaPassword(): string {
  const parole = Array.from({ length: 3 }, () => PAROLE_PASSWORD[interoCasuale(PAROLE_PASSWORD.length)]);
  return `${parole.join("-")}-${interoCasuale(90) + 10}`;
}

export const nuovoSale = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

/** La password nuova e il corpo da scrivere in KV (`password_NOME`), come il Python. */
export async function nuovaPassword(adessoMs: number): Promise<{ password: string; corpo: string }> {
  const password = generaPassword();
  const sale = nuovoSale();
  const corpo = JSON.stringify({
    sale, impronta: await improntaPassword(sale, password), creata_il: new Date(adessoMs).toISOString().replace(/\.\d{3}Z$/, "Z"),
  });
  return { password, corpo };
}
