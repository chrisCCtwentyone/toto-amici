#!/usr/bin/env bash
# Misura la CPU del Durable Object del bot su Cloudflare chiamando /prova-do di un Worker GIA' pubblicato.
# Non pubblica niente e non tocca l'account: fa solo richieste HTTP.
#
# Uso:   PROVA_SECRET=... bash scripts/misura-cpu.sh https://toto-amici-bot-cf.<account>.workers.dev [ms] [giri]
# - PROVA_SECRET: lo stesso valore di TELEGRAM_SECRET del Worker (da variabile d'ambiente, mai da riga di comando).
# - ms: CPU da consumare per giro (default 50); giri: quante chiamate (default 5).
# Il tempo stampato e' quello di RETE visto da qui; la CPU vera sta nel campo cpuTime di
# `npx wrangler tail toto-amici-bot-cf --format json` (in un Worker performance.now() non avanza durante il calcolo).
# Se una chiamata risponde 5xx / "exceeded CPU", il limite del DO e' 10 ms.
set -euo pipefail

URL="${1:?manca l'URL del Worker, es. https://toto-amici-bot-cf.<account>.workers.dev}"
MS="${2:-50}"
GIRI="${3:-5}"
: "${PROVA_SECRET:?manca la variabile PROVA_SECRET}"

for modo in richiesta alarm; do
  extra=""; [ "$modo" = "alarm" ] && extra="&alarm=1"
  echo "== $modo (ms=$MS) =="
  for i in $(seq 1 "$GIRI"); do
    curl -sS -o /tmp/misura-cpu.out -w "giro $i: HTTP %{http_code}, %{time_total}s  " \
      -H "X-Prova-Secret: $PROVA_SECRET" "${URL%/}/prova-do?ms=$MS$extra" || echo -n "(curl fallito) "
    head -c 200 /tmp/misura-cpu.out; echo
    sleep 1
  done
done
rm -f /tmp/misura-cpu.out
