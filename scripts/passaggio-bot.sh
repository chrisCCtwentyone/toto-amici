#!/bin/bash
# IL PASSAGGIO (tappa 6): il bot vero dei giocatori passa da Render al Worker toto-amici-bot-cf. SI LANCIA SOLO INSIEME A CLAUDE,
# una sera senza partite. Passi a mano, uno alla volta: ogni "si" e' una conferma tua. Token e segreti si digitano senza eco.
#   bash scripts/passaggio-bot.sh            -> il passaggio
#   bash scripts/passaggio-bot.sh indietro   -> il ritorno a Render (5 minuti)
set -euo pipefail
cd "$(dirname "$0")/.."

URL_WORKER="https://toto-amici-bot-cf.totoamici.workers.dev/telegram"
FILE_SEGRETO="${FILE_SEGRETO:-$HOME/Backups/Toto_Amici/telegram_secret_prova.txt}"
[ -r "$FILE_SEGRETO" ] || { echo "Non trovo il file del segreto: $FILE_SEGRETO"; exit 1; }
TG_SECRET="$(tr -d '[:space:]' < "$FILE_SEGRETO")"

chiedi() { printf "%s Scrivi si per continuare: " "$1"; read -r R; [ "$R" = "si" ] || { echo "Fermato. Nessun'altra modifica."; exit 1; }; }
tg() { curl -s --config <(printf 'url = "https://api.telegram.org/bot%s/%s"\n' "$TG_TOKEN" "$1") "${@:2}"; }
leggi_token() { printf "Incolla il token del bot VERO dei giocatori e premi invio (non si vede): "; read -rs TG_TOKEN; echo; }
mostra_webhook() { tg getWebhookInfo | python3 -c 'import json,sys; r=json.load(sys.stdin)["result"]; print("   url:", r.get("url") or "(nessuno)"); print("   in attesa:", r.get("pending_update_count")); print("   ultimo errore:", r.get("last_error_message","nessuno"))'; }

if [ "${1:-}" = "indietro" ]; then
  echo "RITORNO A RENDER. Prima il webhook, poi Render, poi il Worker torna in prova."
  leggi_token
  echo "1) tolgo il webhook dal bot vero:"; tg deleteWebhook -d drop_pending_updates=false; echo
  chiedi "2) Ora su Render fai RESUME del servizio toto-amici-bot e aspetta che sia 'Live'. Fatto?"
  echo "3) Il Worker torna in modo prova:"
  (cd frontend && npx wrangler deploy --config wrangler.bot.jsonc)
  echo "4) Se avevi gia' cambiato il ponte del sito: rimetti URL_BOT su Render in frontend/worker/sveglia.ts e ripubblica il sito."
  echo "Finito. Il bot vero e' di nuovo quello di Render."
  exit 0
fi

echo "== PASSAGGIO DEL BOT VERO DA RENDER A CLOUDFLARE =="
chiedi "0) Siamo in una sera SENZA partite nelle prossime 12 ore e Claude e' con te?"
echo "1) Backup:"; bash scripts/backup_locale.sh
chiedi "2) Ora su Render fai SUSPEND (non Delete) del servizio toto-amici-bot. Fatto?"
leggi_token
echo "3) Controllo che il token sia quello del bot VERO:"
tg getMe | python3 -c 'import json,sys; r=json.load(sys.stdin)["result"]; print("   username: @"+r["username"], "-", r["first_name"])'
chiedi "   E' il bot dei giocatori?"
echo "4) Segreti sul Worker:"
echo "   - TELEGRAM_TOKEN (il token che hai appena incollato):"
(cd frontend && printf '%s' "$TG_TOKEN" | npx wrangler secret put TELEGRAM_TOKEN --config wrangler.bot.vero.jsonc)
echo "   - SPREADSHEET_ID (l'ID del foglio VERO, incollalo quando lo chiede):"
(cd frontend && npx wrangler secret put SPREADSHEET_ID --config wrangler.bot.vero.jsonc)
echo "   - GEMINI_API_KEY (la chiave Gemini per leggere le foto, incollala quando la chiede):"
(cd frontend && npx wrangler secret put GEMINI_API_KEY --config wrangler.bot.vero.jsonc)
chiedi "5) Ora, su Google, da' al service account il permesso di MODIFICA (Editor) sul foglio vero. Fatto?"
chiedi "6) Metto il Worker in MODO VERO (scrive sul foglio vero, parla con tutti gli admin)."
(cd frontend && npx wrangler deploy --config wrangler.bot.vero.jsonc)
echo "7) Collego il webhook del bot vero al Worker:"
tg setWebhook --data-urlencode "url=$URL_WORKER" --data-urlencode "secret_token=$TG_SECRET" \
  --data-urlencode 'allowed_updates=["message","callback_query"]' -d max_connections=1 -d drop_pending_updates=true
echo; echo "8) Controllo (url giusto, in attesa 0, nessun errore):"; mostra_webhook
cat <<'TESTO'

FATTO IL COLLEGAMENTO. Ora le prove, con Claude, in quest'ordine:
  /start  -  /status  -  Aggiorna punteggi  -  /admin (e il link)  -  una schedina vera di un giocatore di fiducia
poi controlla sul foglio che sia UNA riga sola.
Infine il sito: in frontend/worker/admin.ts e sveglia.ts l'indirizzo URL_BOT passa al Worker, poi si ripubblica il sito.
Se qualcosa non va:  bash scripts/passaggio-bot.sh indietro
TESTO
