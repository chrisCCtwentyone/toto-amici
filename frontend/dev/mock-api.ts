/**
 * API finte per `npm run dev` (nessun Cloudflare, nessuna chiamata a Football-Data).
 * Legge lo snapshot VERO locale (restyling/snapshot-locale.json, gitignored: genera con
 * `python3 scripts/genera_snapshot_locale.py`, una volta) e simula Worker e segnale del bot.
 *
 * Prove utili, aggiungendo un parametro all'indirizzo della pagina:
 *   ?devEta=300        il segnale risulta di 300 minuti fa (per vedere l'avviso "dati vecchi")
 *   ?devSegnale=assente   /api/segnale risponde 404
 *   ?devSnapshot=errore   /api/snapshot risponde 500
 *   ?devFoto=errore       /api/leggi-foto risponde 422 (bolletta illeggibile)
 *
 * Scheda «Gioca»: giornata aperta finta (10 partite, id 1-10, scadenza fra 5 ore), nessuna consegna,
 * e «Compila dalla foto» che dopo ~1,5 s restituisce righe plausibili (9 su 10: la decima resta da scrivere).
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Plugin } from "vite";

const FILE = resolve(import.meta.dirname, "../../restyling/snapshot-locale.json");

interface PartitaMin { id: number; giornata: number; inizio_il: string | null; ufficiale: boolean }

function json(res: import("node:http").ServerResponse, corpo: unknown, status = 200) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(typeof corpo === "string" ? corpo : JSON.stringify(corpo));
}

/** Risultato finto ma coerente con l'orario: passato = finita, in corso = IN_PLAY, futuro = TIMED. */
function liveFinto(partite: PartitaMin[], giornata: number, adesso: number) {
  return partite
    .filter((p) => p.giornata === giornata && p.ufficiale && p.id > 0)
    .map((p) => {
      const inizio = p.inizio_il ? Date.parse(p.inizio_il) : NaN;
      const min = (adesso - inizio) / 60_000;
      const gol = (s: number) => (p.id * s + 7) % 4; // deterministico
      if (Number.isNaN(inizio) || min < 0) {
        return { id: p.id, stato: "TIMED", gol_casa: null, gol_ospite: null, inizio_il: p.inizio_il };
      }
      if (min < 115) {
        return { id: p.id, stato: min >= 47 && min <= 62 ? "PAUSED" : "IN_PLAY", gol_casa: gol(3) % 3, gol_ospite: gol(5) % 2, inizio_il: p.inizio_il, minuto: Math.min(90, Math.floor(min)) };
      }
      return { id: p.id, stato: "FINISHED", gol_casa: gol(3), gol_ospite: gol(5) % 3, inizio_il: p.inizio_il };
    });
}

function schedinaAdminFinta(giornata: number) {
  const partite = ["Venezia-Udinese", "Cagliari-Frosinone", "Torino-Lecce", "Parma-Bologna", "Roma-Sassuolo", "Napoli-Lazio", "Monza-Atalanta", "Genoa-Milan", "Inter-Como", "Fiorentina-Juventus"];
  const pron = ["UNDER_2.5", "12", "1", "12", "1", "OVER_2.5", "OVER_2.5", "2", "1", "2+GOAL"];
  return {
    giocatore: "PAOLO", giornata, vincita: 1442.78, consegnata_il: "2026-11-06T19:30:00Z",
    righe: partite.map((p, i) => ({ partita_id: 100 + i, partita: p, pronostico: pron[i]!, quota_alta: i === 9, quota: undefined as number | undefined })),
  };
}

export function apiFinte(): Plugin {
  return {
    name: "toto-api-finte",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        if (!url.pathname.startsWith("/api/")) return next();

        if (url.pathname === "/api/giornata-aperta") {
          const sc = new Date(Date.now() + 5 * 3600_000).toISOString();
          const squadre = ["Milan-Como", "Inter-Lecce", "Roma-Genoa", "Juventus-Torino", "Napoli-Parma", "Lazio-Verona", "Atalanta-Cagliari", "Fiorentina-Bologna", "Udinese-Sassuolo", "Pisa-Cremonese"];
          return json(res, {
            giornata: 12, scadenza_il: sc, giocatori: ["PAOLO", "VILLARI", "GIOVANNI"],
            partite: squadre.map((n, i) => ({ id: i + 1, casa: n.split("-")[0], ospite: n.split("-")[1], inizio_il: sc })),
          });
        }
        if (url.pathname === "/api/consegne") {
          const g = Number(url.searchParams.get("giornata"));
          if (g >= 12) return json(res, { giornata: 12, chiusa: false, consegnate: [] });
          return json(res, { giornata: g, chiusa: true, schedine: [schedinaAdminFinta(g)] });
        }
        // Pagina admin (#admin=...): qualunque codice ben formato vale; la correzione torna applicata.
        if (url.pathname === "/api/admin/chi-sono" && req.method === "POST") return json(res, { nome: "Silvio" });
        if (url.pathname === "/api/admin/correggi" && req.method === "POST") {
          let corpo = "";
          req.on("data", (c) => (corpo += c));
          req.on("end", () => {
            const { giornata, argomenti } = JSON.parse(corpo) as { giornata: number; argomenti: string[] };
            const s = schedinaAdminFinta(giornata);
            if (argomenti[1] === "quota") s.righe[Number(argomenti[0]) - 1]!.quota = Number(argomenti[2]!.replace(",", "."));
            setTimeout(() => json(res, { corretta: true, consegna: s,
              messaggi: [`✅ Corretto: riga ${argomenti[0]}: ${argomenti.slice(1).join(" ")} (foglio Giocate, riga 1712)`, "🔄 Punti della Giornata ricalcolati con la nuova quota."] }), 600);
          });
          return;
        }
        if (url.pathname === "/api/leggi-foto" && req.method === "POST") {
          req.resume();
          const errore = String(req.headers.referer ?? "").includes("devFoto=errore");
          setTimeout(() => {
            if (errore) return json(res, { errore: "Non riesco a leggere la bolletta da questa foto: prova con uno screenshot più nitido o compila a mano." }, 422);
            const pron = ["1", "X2", "OVER_2.5", "GOAL", "2", "1+OVER_2.5", "PARI", "12", "NOGOAL"];
            const quote = [1.65, 1.4, 1.85, 1.7, 3.75, 3.5, 1.9, 1.25, 2.1];
            json(res, {
              righe: pron.map((p, i) => ({ partita_id: i + 1, pronostico: p, quota: quote[i] })),
              vincita: 1674.56, non_riconosciute: ["Pisa-Cremonese: quota non valida (1,0)"], modello: "finto",
            });
          }, 1500);
          return;
        }

        if (!existsSync(FILE)) {
          return json(res, { errore: "manca restyling/snapshot-locale.json: python3 scripts/genera_snapshot_locale.py" }, 503);
        }
        const testo = readFileSync(FILE, "utf8");
        const snap = JSON.parse(testo) as { generato_il: string; partite: PartitaMin[] };

        if (url.pathname === "/api/snapshot") {
          return url.searchParams.get("devSnapshot") === "errore" ? json(res, { errore: "finto" }, 500) : json(res, testo);
        }
        if (url.pathname === "/api/segnale") {
          if (url.searchParams.get("devSegnale") === "assente") return json(res, { errore: "finto" }, 404);
          const eta = Number(url.searchParams.get("devEta") ?? 0);
          const ultimo = new Date(Date.now() - (Number.isFinite(eta) ? eta : 0) * 60_000).toISOString().replace(/\.\d+Z$/, "Z");
          // impronta stabile finche' il file non cambia: il sito non riscarica lo snapshot a ogni controllo
          const impronta = createHash("sha256").update(testo).digest("hex");
          return json(res, {
            versione_schema: 1,
            ultimo_controllo_il: ultimo,
            generato_il: snap.generato_il,
            impronta,
            soglia_allarme_minuti: 120,
            pausa_notturna: { inizio: "02:00", fine: "07:30", fuso: "Europe/Rome" },
          });
        }
        if (url.pathname === "/api/live") {
          const g = Number(url.searchParams.get("giornata"));
          if (!Number.isInteger(g) || g < 1 || g > 38) return json(res, { errore: "giornata non valida (1-38)" }, 400);
          return json(res, { giornata: g, partite: liveFinto(snap.partite, g, Date.now()) });
        }
        return json(res, { errore: "non trovato" }, 404);
      });
    },
  };
}
