/**
 * Sveglia del bot (Cron Trigger del Worker, ogni 10 minuti). Sostituisce cron-job.org, che il
 * 02/11/2026 non riusciva a riaccendere il bot dopo la pausa notturna: il bot impiega ~53 s a
 * partire su Render free e cron-job.org gratuito si arrende a 30 s. Il Worker puo' aspettare
 * la risposta fino a 2 minuti (l'attesa di rete non conta nei 10 ms di CPU del piano free).
 *
 * La pausa e' la stessa del bot (PAUSA_NOTTURNA_INIZIO / PAUSA_NOTTURNA_FINE in bot_telegram.py):
 * se cambia li', va cambiata anche qui. Fuori pausa ogni chiamata tiene sveglio il bot (Render lo
 * spegne dopo 15 minuti senza traffico in entrata); in pausa non lo si chiama, cosi' dorme.
 */
// Dal 03/12/2026 il bot vero e' il Worker Cloudflare (non dorme: la sveglia qui sotto non serve piu', la toglie la tappa 7).
// Per tornare a Render: "https://toto-amici-bot.onrender.com/" e ripubblicare il sito.
export const URL_BOT = "https://toto-amici-bot-cf.totoamici.workers.dev/";
const INIZIO_PAUSA_MIN = 2 * 60; // 02:00 ora italiana
const FINE_PAUSA_MIN = 7 * 60 + 30; // 07:30 ora italiana (esclusa)
const ATTESA_MAX_MS = 120_000;
// Dal 10/11/2026 la sveglia delle 07:30 non riaccendeva piu' il bot (spento 10 giorni, scoperto il 20/11;
// causa ancora da capire). Fino a questa data il Worker lo tiene sveglio ANCHE di notte: niente risveglio
// da fare. Le ore gratuite di Render bastano (a novembre il bot ne ha usate poche). Da dicembre (31 giorni)
// la pausa sarebbe obbligatoria, ma la sveglia non funziona ancora: il 22/11 l'utente ha deciso di prolungare la
// sospensione a tutto dicembre (744 ore delle 750 gratuite: margine di 6 ore, quindi pochi deploy a dicembre).
// Entro gennaio il bot deve essere su Cloudflare (docs/BOT-CLOUDFLARE-TAPPA3.md sul branch bot-cf-tappa2).
export const PAUSA_SOSPESA_FINO_AL = new Date("2027-01-01T00:00:00+01:00");

const orarioRoma = new Intl.DateTimeFormat("it-IT", { timeZone: "Europe/Rome", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** True se `quando` cade nella pausa notturna [02:00, 07:30) ora italiana. Mai l'ora UTC: con l'ora legale cambia. */
export function inPausaNotturna(quando: Date): boolean {
  const parti = orarioRoma.formatToParts(quando);
  const ora = Number(parti.find((p) => p.type === "hour")?.value);
  const minuti = Number(parti.find((p) => p.type === "minute")?.value);
  const totale = ora * 60 + minuti;
  return totale >= INIZIO_PAUSA_MIN && totale < FINE_PAUSA_MIN;
}

/**
 * Chiama il bot e aspetta che risponda (un secondo tentativo se il primo fallisce).
 * Restituisce l'esito da scrivere nei log del Worker; non solleva mai.
 */
export async function svegliaBot(quando: Date, chiama: typeof fetch = fetch): Promise<string> {
  if (inPausaNotturna(quando) && quando >= PAUSA_SOSPESA_FINO_AL) return "pausa notturna: il bot dorme, nessuna chiamata";
  let ultimo = "";
  for (let tentativo = 1; tentativo <= 2; tentativo++) {
    const inizio = Date.now();
    try {
      const r = await chiama(URL_BOT, {
        headers: { "user-agent": "toto-amici-worker-cron/1.0" },
        signal: AbortSignal.timeout(ATTESA_MAX_MS),
      });
      const secondi = ((Date.now() - inizio) / 1000).toFixed(1);
      if (r.ok) return `bot sveglio: HTTP ${r.status} in ${secondi} s (tentativo ${tentativo})`;
      ultimo = `HTTP ${r.status} in ${secondi} s`;
    } catch (e) {
      ultimo = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    }
  }
  return `bot NON raggiungibile dopo 2 tentativi: ${ultimo}`;
}
