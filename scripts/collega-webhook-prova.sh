#!/bin/bash
# Collega il bot Telegram DI PROVA al Worker toto-amici-bot-cf (tappa 3).
# Il token si digita senza eco, il segreto si legge dal file: nessuno dei due compare a schermo.
# MAI usarlo con il token del bot vero: lo script si ferma se lo username non e' quello atteso.
set -euo pipefail

URL_WORKER="https://toto-amici-bot-cf.totoamici.workers.dev/telegram"
FILE_SEGRETO="${FILE_SEGRETO:-$HOME/Backups/Toto_Amici/telegram_secret_prova.txt}"

[ -r "$FILE_SEGRETO" ] || { echo "Non trovo il file del segreto: $FILE_SEGRETO"; exit 1; }
TG_SECRET="$(tr -d '[:space:]' < "$FILE_SEGRETO")"

printf "Incolla il token del bot DI PROVA e premi invio (non si vede): "
read -rs TG_TOKEN; echo

tg() { curl -s --config <(printf 'url = "https://api.telegram.org/bot%s/%s"\n' "$TG_TOKEN" "$1") "${@:2}"; }

echo "1) getMe:"
tg getMe | python3 -c 'import json,sys; r=json.load(sys.stdin)["result"]; print("   username: @"+r["username"], "-", r["first_name"])'
printf "E' il bot DI PROVA? Scrivi si per continuare: "
read -r RISPOSTA
[ "$RISPOSTA" = "si" ] || { echo "Fermato, nessuna modifica."; exit 1; }

echo "2) setWebhook:"
tg setWebhook \
  --data-urlencode "url=$URL_WORKER" \
  --data-urlencode "secret_token=$TG_SECRET" \
  --data-urlencode 'allowed_updates=["message","callback_query"]' \
  -d max_connections=1 -d drop_pending_updates=true
echo

echo "3) getWebhookInfo (url giusto, pending 0, nessun last_error_message):"
tg getWebhookInfo | python3 -c 'import json,sys; r=json.load(sys.stdin)["result"]; print("   url:", r.get("url")); print("   in attesa:", r.get("pending_update_count")); print("   ultimo errore:", r.get("last_error_message","nessuno")); print("   max_connections:", r.get("max_connections")); print("   allowed_updates:", r.get("allowed_updates"))'
