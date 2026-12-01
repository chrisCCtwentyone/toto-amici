# PROJECT_LOG.md — Toto-Amici 2026
> Documento di tracciamento architettura, modifiche e decisioni tecniche del progetto.
> **Aggiornare dopo ogni sessione di sviluppo.**

---

## 🗂️ Architettura del Sistema (Stato Attuale)

### Deploy
| Componente | Piattaforma | Sorgente | Note |
|---|---|---|---|
| Web Dashboard (`app.py`) | **Render** (Web Service, free) | **GitLab** `main` | Pubblica. Si spegne dopo 15 min di inattività e si riaccende da sola alla prima visita (~1 min) |
| Bot Telegram (`bot_telegram.py`) | Render (Web Service) | GitHub `main` | Sveglio grazie a **due** fonti di keep-alive: auto-ping interno ogni 5 min + **Cron Trigger del Worker Cloudflare** ogni 10 min (dal 02/11/2026, al posto di cron-job.org; `frontend/worker/sveglia.ts`). Render spegne dopo 15 min senza traffico **in entrata**. **Dorme di proposito 02:00–07:30** per stare nelle 750 h/mese gratuite (Sessione 26) |
| Database | Google Sheets | — | SPREADSHEET_ID: `1q0aaYXl7VYiUzEbttGaoQjNq7ta5wiHD4Qvg5Si7IvE` |

### Variabili d'Ambiente Necessarie
| Nome | Dove configurare | Descrizione |
|---|---|---|
| `TELEGRAM_TOKEN` | Render (Environment Variables) | Token del bot Telegram |
| `ADMIN_ID` | Render (Environment Variables) | ID Telegram dell'**owner**: l'unico che può usare `/setkey` e `/archiviastagione` |
| `ADMIN_IDS` | Render (Environment Variables, opzionale) | Altri admin autorizzati, separati da virgola (es. `123456,789012`). Fanno tutta la gestione quotidiana; l'owner è sempre incluso anche se non elencato |
| `SPREADSHEET_ID` | Render + Streamlit Secrets | ID del Google Spreadsheet centrale |
| `FOOTBALL_DATA_KEY` | Render + Streamlit Secrets | Chiave API football-data.org |
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_KV_NAMESPACE_ID` | Render (opzionali) | Pubblicazione dello snapshot su Cloudflare KV (Fase 1B del restyling). Senza, la pubblicazione è spenta |
| `gcp_service_account` | Streamlit Secrets (JSON) | Credenziali service account Google Cloud |

### File Credenziali Locali (NON in git, in .gitignore)
| File | Utilizzo |
|---|---|
| `credenziali.json` | Service Account Google per Sheets API (usato dal bot in locale/Render) |
| `chiave_api.txt` | Chiave API Gemini (letta dal bot; aggiornabile via `/setkey` in Telegram) |
| `.env` | Variabili per test locali di `calcola_risultati.py` (archiviato) |

---

## 📁 Struttura File del Progetto

```
Toto_Amici_Progetto/
├── app.py                  # ✅ Web Dashboard Streamlit (produzione)
├── bot_telegram.py         # ✅ Super-Bot Telegram (produzione, Render)
├── requirements.txt        # ✅ Dipendenze per Streamlit Cloud e Render
├── .gitignore              # ✅ Esclude credenziali, .env, cache
├── .env                    # 🔒 Non in git — variabili locali
├── chiave_api.txt          # 🔒 Non in git — chiave Gemini
├── credenziali.json        # 🔒 Non in git — service account GCP
├── PROJECT_LOG.md          # 📋 Questo file — memoria del progetto
├── CLAUDE.md               # 🤖 Punto d'ingresso rapido per Claude Code, rimanda a PROJECT_LOG.md
├── _archivio/              # 📦 Script obsoleti ma recuperabili
│   ├── bot_lettore.py      # Vecchio lettore locale schedine (sostituito dal bot)
│   └── calcola_risultati.py # Vecchio calcolo manuale da CLI (sostituito dal bot)
├── .streamlit/             # 🔒 Non in git — secrets per Streamlit locale
│   └── secrets.toml
├── .claude/launch.json     # ✅ Config locale (nessun segreto) per preview Streamlit in Claude Code
├── schedine_whatsapp/      # 🔒 Non in git — cartella foto locali
├── api_utils.py            # ✅ Chiamate HTTP con retry/backoff (condiviso app+bot)
├── tests/                  # ✅ Test automatici (pytest) — 262 test
│   ├── test_logica_bot.py, test_invarianti.py, test_api_utils.py
│   ├── test_girone_di_ritorno.py, test_backup.py
│   └── test_riepilogo_whatsapp.py, test_archivio_stagione.py
├── requirements-dev.txt    # ✅ Dipendenze di sviluppo (pytest) — la produzione usa solo requirements.txt
└── temp_telegram/          # Cartella temporanea per foto ricevute via Telegram
```

---

## 🏗️ Struttura Google Sheets

| Foglio | Colonne | Descrizione |
|---|---|---|
| `Giocate` | A: Giornata, B: Giocatore, C: Partita, D: Tipologia, E: Pronostico, F: Quota, G: Esito, H: Vincita Potenziale, I: Punti Partita | Archivio analitico di ogni singola selezione giocata |
| `Classifica` | A: Giocatore, B: Punti Totali, C+: Punteggio per Giornata (fino ad AN = Giornata 38: leggere sempre il foglio intero, mai `A:Z`) | Leaderboard generale con storico per giornata |
| `Cassa` | A: Giornata, B: Descrizione, C: Entrate, D: Saldo Totale | Registro movimenti del fondo montepremi |

> **Stagioni passate**: `/archiviastagione` duplica i tre fogli in `«Giocate 2026-27»`, `«Classifica 2026-27»`, `«Cassa 2026-27»` e svuota quelli di lavoro. I fogli senza suffisso sono sempre la stagione in corso.

---

## 🎮 Logica di Business (Regolamento)

### Composizione Obbligatoria Schedina (costo: 5€)
- **1 Combo** (es. 1+OVER_2.5, X+GOAL)
- **4 Fisse** (1, X, 2)
- **2 Doppie Chance** (1X, X2, 12)
- **3 Variabili** (OVER_2.5, UNDER_2.5, GOAL, NOGOAL, PARI, DISPARI)

### Punteggi
| Tipo | Punti base | Con quota ≥ 3.50 |
|---|---|---|
| Combo | 6 | 12 |
| Fisse | 4 | 8 |
| Doppie Chance | 1 | 2 |
| Variabili | 2 | 4 |
| **Bonus chiusura** | **+10** | — |

### Cassa
- Schedina vinta: 50% al giocatore, 50% al Fondo Cassa (aggiornato automaticamente)
- Obiettivo cassa: **3.200€** (soglia impostata in `app.py` → `OBIETTIVO_CASSA`)

### Regola Buona Fede
- OVER_1.5 → convertito in OVER_2.5
- UNDER_3.5 → convertito in UNDER_2.5

### Gestione Eccessi
- Se una categoria supera il limite (es. 5 Fisse invece di 4), le selezioni in eccesso vengono marcate `(ANNULLATA ECCESSO)` → 0 punti, ma la bolletta resta economicamente valida.

---

## 🔄 Changelog Sessioni

### 22/11/2026 — Bot su Cloudflare, tappa 3: progetto (solo documento, nessun deploy)
- **Misura della CPU sul Worker vero non fatta**: `frontend/worker/prova-cpu.ts` e `frontend/wrangler.prova-cpu.jsonc` (Worker di prova `toto-amici-prova-cpu`, stagione sintetica di ~6.200 righe) sono pronti ma non pubblicati, perché l'hook `custode` ammette solo `scripts/pubblica.sh`. L'utente ha scelto di progettare sui numeri di Node: firma JWT ~7,9 ms a freddo e ~1 a caldo, parse ~0,8 ms, calcolo di una giornata ~9-10 ms a freddo, quindi la richiesta unica supera i 10 ms gratuiti.
- **Progetto in `docs/BOT-CLOUDFLARE-TAPPA3.md`** (agente architect, Opus):
  - Worker separato `toto-amici-bot-cf`, con un Durable Object SQLite unico per conversazioni, token e coda di passi; niente KV;
  - lavoro diviso in passi da al massimo 5 ms, concatenati con l'alarm del DO;
  - webhook solo su un bot di prova creato con BotFather;
  - service account Google in sola lettura;
  - un solo cron `*/5` con gli orari decisi sull'ora di Roma;
  - ogni calcolo diventa un confronto con ciò che ha scritto Render.
- **Il documento non risolve la scadenza del 30/11** (fine della sospensione della pausa notturna): va decisa a parte. Nello stesso documento ci sono 13 domande aperte per l'utente.
- **Decisioni dell'utente (22/11)**: sospensione della pausa notturna prolungata al 31/12 (commit `bcaa680` su rilascio-3.0: a dicembre 744 delle 750 ore gratuite, quindi pochi deploy); intanto si costruisce il bot nuovo sul branch `bot-cf-tappa3`. Bot di prova: messaggi solo all'owner; stessa chiave Football-Data; 2 giornate complete senza differenze prima della tappa 4.
- **Passo 2 fatto (22/11, branch `bot-cf-tappa3`, non pubblicato)**: `frontend/wrangler.bot.jsonc` (Worker `toto-amici-bot-cf`, DO SQLite `BotDO`, cron `*/5`, binding `SITO`, niente KV/assets), `frontend/worker/bot/index.ts` (`/telegram` col segreto a tempo costante, per ora risponde solo 200; `/prova-do` TEMPORANEO col calcolo su una giornata sintetica), `frontend/worker/bot/do.ts`, `frontend/worker/bot-protezioni.test.ts` (11 prove: nome, niente KV/assets, niente scritture su Sheets, niente `setWebhook`, 403 senza segreto), `scripts/misura-cpu.sh` (solo HTTP; la CPU vera si legge da `cpuTime` nel tail). 510 test verdi. Prossimo: l'utente crea bot di prova e service account in sola lettura, poi pubblicazione del Worker di prova e misura.
- **Misura della CPU (22/11, Worker di prova pubblicato dall'utente, 5 segreti caricati)**: con `wrangler tail`, il calcolo vero su una giornata sintetica (90 righe, 180 celle) nel Durable Object costa 3-4 ms a caldo e fino a 8-9 ms con il carico; il primo giro a freddo arriva a 18 ms. Tutti gli esiti `ok`, nessun `exceededCpu` neppure a 18 ms, né in richiesta né in alarm. Il Worker esterno sta a 0-1 ms. Il giro a vuoto di `do.ts` brucia molto meno della stima (`ms=500` ≈ 15 ms): per trovare il limite vero andrebbe alzato, ma non serve, perché il progetto a passi da 5 ms regge. Da sapere: `ms=0` diventa 50 (`|| 50`). Corretto anche `scripts/misura-cpu.sh`: l'apostrofo in `${1:?...}` rompeva la bash 3.2 del Mac.
- **Passi 3-5 fatti (22/11, codice NON ancora pubblicato)**: `/prova-do` e `scripts/misura-cpu.sh` tolti. `/telegram` passa il corpo grezzo al DO (`riceviUpdate`, che torna subito) e risponde 200. Nel DO: dedup su una finestra degli ultimi 200 `update_id` (gestisce anche update fuori ordine), gestione in serie con catena di promise, risposta SOLO all'owner (nuovo segreto `ADMIN_ID`, intero come su Render; se manca il bot ignora tutti), `/start` col menu vero (i bottoni rispondono «Non ancora disponibile sul bot di prova»), `/cancel`, `/status` con testo identico a `status_command` (catena `token` → `leggi-piccola` → `rispondi`, lettura `Giocate!A:B` col service account in sola lettura). Coda `{quando, passo, argomenti}` in storage, un passo per alarm; il cron ogni 5 minuti riarma l'alarm, fa scadere le voci oltre 10 minuti (avviso «Richiesta scaduta, riprova») e pulisce i `dati:*` oltre 1 ora. `/diagnostica` saltata (su Render mescola memoria, keep-alive e Gemini). File nuovi in `frontend/worker/bot/`: `coda.ts`, `google.ts`, `football.ts`, `telegram.ts`, `status.ts`; prove in `bot-webhook.test.ts` (una vieta ogni chiamata a Sheets che non sia GET). 545 test verdi. **Da fare dall'utente** (da `frontend/`, sempre con `--config wrangler.bot.jsonc`): segreto `ADMIN_ID`, pubblicazione del Worker di prova, poi `getMe` (username di prova!), `setWebhook` con `secret_token`, `allowed_updates` message+callback_query, `max_connections=1`, `drop_pending_updates=true`, `getWebhookInfo`; poi `/start`, un bottone e `/status` dal bot di prova. **Fatto dall'utente il 22/11 sera**: ADMIN_ID caricato, Worker pubblicato, webhook collegato con `scripts/collega-webhook-prova.sh` (token digitato senza eco, segreto letto dal file nel backup, si ferma se lo username non è quello di prova); /start, bottoni e /status provati: funzionano. **Poi**: passi 6-11 (confronto, cron, promemoria, anomalie/riepilogo/backup, conversazioni, 2 giornate di osservazione).
- **Altre decisioni dell'utente (22/11, domande 3, 4, 5, 7 e 12 del progetto)**:
  - confronto automatico: messaggio solo se l'impronta cambia o se ci sono differenze col foglio;
  - anomalie a orari fissi 00:10, 08:10, 12:10, 16:10, 20:10; il bot di prova tace dalle 02:00 alle 07:30, quindi niente 04:10;
  - backup del lunedì portato, nello stesso formato di Render;
  - le conversazioni a metà scadono dopo 24 ore.
  Senza obiezioni dell'utente valgono le proposte del documento per le domande 6, 8 e 10: recupero di un lavoro entro 15 minuti e poi salto, mai Gemini sul bot di prova, service binding verso `/api/consegne`.
- **Passi 6-10 fatti (22/11, codice NON ancora pubblicato)**. Tutto in `frontend/worker/bot/`, sempre in sola lettura, messaggi solo all'owner con «[PROVA] ».
  - Orari in `lavori.ts`, ora di Roma con l'ora legale, recupero entro 15 minuti; segnalibri `fatto:<lavoro>:<data>:<slot>` scritti prima di partire e potati dopo 7 giorni:
    - confronto: 01:03, 08:03, 17:33, 20:33, 23:03;
    - promemoria: 10:02;
    - anomalie: 00:10, 08:10, 12:10, 16:10, 20:10;
    - riepilogo: 09:17;
    - backup: lunedì 09:05.
  - **Confronto** (`confronto.ts`): Giocate, Classifica e Cassa contro il foglio, tolleranza 0,005, al massimo 10 differenze mostrate. Il giro automatico fa N e N-1 come due catene indipendenti, ciascuna con la sua impronta `impronta:<g>`.
  - **Promemoria** (`promemoria.ts`): alle 10:02 trova la prima partita del giorno e programma l'avviso 30 minuti prima, nella coda del DO, quindi regge un riavvio. Il sollecito con i nomi di chi manca viene da `/api/consegne` tramite service binding.
  - **Anomalie** (`anomalie.ts`): non ripete quelle già segnalate (`ultime_anomalie_segnalate`).
  - **Riepilogo** (`riepilogo.ts`, `ultimo_riepilogo`) e **backup** (`backup.ts`, nello stesso formato di Render). Il backup misurato su un finto fine stagione da 740 KB costa 1,8-2,5 ms.
  - **Comandi** `/riepilogo`, `/backup`, `/schedine [G<n>]`. `/schedine` mostra solo nomi e orari e accetta solo G1-G38.
  - **Conversazioni foto e risultato manuale** (`conversazione.ts`, macchina a stati pura): si fermano prima di Gemini e prima di qualsiasi scrittura («In tappa 3 non salvo: usa il bot vero»), scadono dopo 24 ore.
  - **Revisione TypeScript**: niente di critico. Corretti sei punti:
    - voce in coda prima dell'invio, così un errore di Telegram non blocca la conversazione;
    - nomi squadra escapati (R14);
    - dati arrivati in ritardo per un'altra giornata scartati;
    - `/schedine` con una giornata non valida;
    - N e N-1 indipendenti;
    - un commento sbagliato in `telegram.ts`.
  - **Rimasti di proposito**: più I/O nello stesso passo (conta la CPU, non le attese), backup in un solo valore di storage.
  - **Python**: il backup su Render partiva di domenica (`days=(0,)`: in python-telegram-bot ≥ 20 lo 0 è la domenica). Ora `days=(1,)`, lunedì, come deciso dall'utente, con un test in `tests/test_invarianti.py`.
  - Esito: 743 test vitest e 1163 pytest verdi, typecheck pulito.
  - **Domande aperte per l'utente, non urgenti**:
    - silenziare l'errore Football-Data nei giri automatici delle anomalie (fino a 5 al giorno);
    - `/cancel` e bottoni vecchi senza risposta;
    - `/schedine` usa la giornata corrente e mostra gli orari in UTC.
  - **Prossimo, passo 11 (utente)**: pubblicare con `npx wrangler deploy --config wrangler.bot.jsonc` da `frontend/` e osservare 2 giornate.
- **Cartelle spostate (22/11 sera)**: tutti i progetti ora sono in `~/Desktop/Progetti Claude/`. Il collegamento del worktree tappa 3 è stato rifatto a mano, perché git 2.15 non ha `worktree repair`.

### 22/11/2026 — Bot su Cloudflare, tappa 2: lettura di Google Sheets dal Worker (sola lettura, nessun impatto sulla produzione)

- **Scelta dell'utente**: niente ponte (sveglia su GitLab CI) per la pausa di dicembre, si va avanti con la tappa 2. Rischio noto: dal 10/11 il Worker non riaccende un bot spento e la sospensione della pausa scade il 30/11.
- **Cosa**: `frontend/worker/sheets.ts`, non importato da `index.ts` (sito invariato). Token del service account: JWT RS256 firmato con WebCrypto, scope **`spreadsheets.readonly`** (da qui non si puo' scrivere), cache di modulo fino a scadenza meno 60 s, una sola firma anche con richieste concorrenti (Promise condivisa), su 401 cache azzerata e un solo nuovo tentativo. `leggiFogliCalcolo()` = una `values:batchGet` di `Giocate!A:I`, `Classifica`, `Cassa!A:D`, `Stato!A:B`, FORMATTED_VALUE come il bot (`values` assente = `null`, forma sbagliata = errore chiaro); `leggiSheetIdGiocate()` per i colori. Retry come `num_retries=3`: rete/timeout (15 s per tentativo), 5xx, 408, 429; mai gli altri 4xx. Segreti: `GOOGLE_SERVICE_ACCOUNT` (JSON intero) e `SPREADSHEET_ID`, mai nei messaggi d'errore.
- **Verifica**: 26 test in `frontend/worker/sheets.test.ts` (chiavi RSA generate al volo, nessuna chiave nel repo), 498 test del worker verdi, tsc pulito. Dati veri, sola lettura (`CARTELLA_SEGRETI=<cartella con i segreti> python3 scripts/differenziale_lettura.py`): 17.496 celle lette da TypeScript identiche a quelle lette da Python; `calcolaGiornata` sui dati letti da TS contro il bot Python sugli stessi dati, giornate 1-12, 5.742 scritture, **zero differenze**.
- **Revisione di sicurezza** (agente security-reviewer): nessun problema critico o alto; corretti i medi (timeout, 401, ambiente minimo ai sottoprocessi) e alcuni bassi (firma condivisa, forma delle risposte, file di uscita dello script `0600` e mai dentro il repo). **Rimandati alla tappa 4**: mascherare l'ID del foglio nei messaggi d'errore di Google, limitare `richiediConRetry` a GET (+ POST del token), parsing completo di `.env` negli script.
- **CPU (Node su Mac, da rimisurare sul Worker vero)**: firma del JWT ~7,9 ms a freddo e ~1 ms a caldo, parse della risposta (385 KB) ~0,8 ms. Con il calcolo a freddo (~9-10 ms, tappa 1) il primo giro supera i 10 ms gratuiti: il lavoro va diviso in piu' richieste (es. token in KV o firmato in una richiesta a parte, lettura e calcolo separati). Da misurare con `wrangler dev`/deploy di prova all'inizio della tappa 3.
- **Differenza nota dal bot**: il bot legge `Stato` a parte e, se il foglio manca, usa i valori predefiniti; qui una `Stato` assente fa fallire tutta la batchGet (400). Oggi il foglio esiste; da sistemare quando si collega il modulo.

### 07/11/2026 — Bot su Cloudflare, tappa 1: il calcolo dei risultati in TypeScript (nessun impatto sulla produzione)

- **Cosa**: `frontend/worker/calcolo.ts`, porting fedele (difetti compresi) di `normalizza_pronostico`, `categoria_da_pronostico`, `valuta_singolo_segno`/`controlla_esito`, `calcola_punteggio_partita`, `riga_e_della_giornata`, `escape_markdown`, `leggi_risultati_manuali`/`applica_risultati_manuali`, `saldo_cassa` (bot) e `estrai_numero`, `abbina_partita_con_ordine`, `esito_da_testo` (statistiche). `calcolaGiornata()` e' il ciclo di `esegui_calcolo_risultati` senza I/O: riceve le righe dei fogli e le partite, restituisce le stesse scritture (celle G/I, colori, Classifica riscritta, righe di Cassa) e lo stesso report. Sta nella cartella del Worker per riusare vitest, tsc e wrangler gia' installati; non e' importato da nessuna parte, quindi il sito pubblicato non cambia. `bot_telegram.py` non e' stato toccato.
- **Verifica (a)**: `frontend/worker/calcolo.test.ts`, 322 test vitest riscritti dai test Python esistenti (logica_bot, invarianti, statistiche_nuove, risultati_manuali, girone_di_ritorno, robustezza_ia, riclassifica_categorie, consistenza_inserimenti, importazione_sito). Tutti verdi, nessuna differenza trovata.
- **Verifica (b)**: `scripts/differenziale_calcolo.py` (+ `differenziale_calcolo.mjs`, Node >= 23 esegue il .ts senza build) fa girare Python e TypeScript sugli stessi input e si ferma alla prima differenza. **Zero differenze** su: 17.548 casi di funzioni (ogni pronostico, anche scritto storto, x ogni risultato 0-0..6-6, quote ai bordi 3,49/3,50/"1.674,56", numeri, etichette di giornata, esiti), 847 nomi partita storti e risultati manuali in `Stato`, 3.000 giornate casuali complete (righe corte, esiti gia' scritti, rinvii, Classifica e Cassa), e sui **dati veri**: 11 giornate, 1.771 righe di Giocate, 604 nomi partita veri (anche storpiati). Prova che l'harness morde: con `quota > 3.5` al posto di `>= 3.5` si ferma subito su `["1", 3.5]`. Sui dati veri legge in sola lettura come il dry-run (Sheets + UNA chiamata Football-Data per tutta la stagione); da un worktree la cartella con `.env`/`credenziali.json` si passa in `CARTELLA_SEGRETI`. Tempo: ~7 minuti tutto, ~1 minuto `--solo-veri`.
- **Differenze volute dal Python, documentate nel codice (`ponytail:`)**: cifre Unicode non ASCII (es. "٣") in quote, soglie e Classifica, e un gol scritto `2.0` nel JSON dei risultati manuali. Mai visti nei dati; il bot scrive sempre interi e cifre ASCII. Tre cose invece replicate apposta perche' JS si comporta diversamente: `strip()`/`\s` di Python (diversi da `trim()`), `\b` Unicode nel togliere "vs", e `f"{x:.2f}"` che arrotonda i pareggi al pari (100,25 € / 2 = "50,12 €", `toFixed` darebbe "50,13 €").
- **CPU misurata (Node 25 su questo Mac, Giornata 11 vera)**: a caldo **~1 ms** per calcolare una giornata; a freddo (primo calcolo in un processo nuovo) **~9-10 ms**, piu' **3-6 ms** per leggere il JSON (175 KB). Il costo a freddo e' quasi tutto fisso (V8 che si scalda sulle ~160 righe della giornata: con le sole righe della giornata resta ~9 ms). Con un foglio da stagione intera (6.200 righe simulate) a freddo si arriva a **~11-13 ms + 6-7 ms** di lettura, a caldo ~2,7 ms. Gia' tolto il grosso dello spreco: le forme delle squadre si calcolano una volta per giornata invece che a ogni riga (a freddo da 22,7 a ~9 ms, risultato identico). **Conclusione**: il limite gratuito di 10 ms per richiesta regge a caldo ma **non e' garantito a freddo**, e lo sarebbe sempre meno verso fine stagione. **Decisione dell'utente (07/11/2026): solo piani gratuiti.** Quindi il bot su Cloudflare va progettato per stare sotto i 10 ms: dividere il lavoro in piu' richieste (es. una giornata per richiesta, o la lettura separata dal calcolo), leggere solo le colonne/righe che servono. Da spiegare all'utente con calma alla prossima sessione.
- **Tappa 4, blocco 1 (29/11, branch `bot-cf-tappa3`, commit `9a0128f`, NON pubblicato)**: pubblicazione dello snapshot e `/pubblica` sul KV di PROVA. Il costruttore dello snapshot e' portato in TypeScript (`frontend/worker/bot/snapshot/`, scritto da un sotto-agente): uguale al Python su 5 file di confronto (`snapshot/golden/`, generati da `scripts/genera_golden_snapshot.py`: snapshot, avvisi, impronta, segnale). Passi `pubblica-partite` -> `-leggi` -> `-costruisci` -> `-scrivi` (`passi-pubblica.ts`), slot :07 :22 :37 :52 mai fra 02:00 e 07:30, snapshot spezzato in blocchi da 400.000 caratteri nello storage del DO (limite ~2 MB per valore), segnale scritto a ogni giro e solo dopo lo snapshot, avvisi mandati una volta per insieme (impronta), avviso di fallimento solo al 4o di fila. Guardia del KV in `kv.ts`: si scrive solo in un namespace col marcatore `__kv_di_prova__` (un KV con `snapshot`/`segnale`/`giornata_aperta` e senza marcatore e' RIFIUTATO) e un test vieta l'ID del KV vero in `wrangler.bot.jsonc`. Se il binding `KV_PROVA` manca la pubblicazione resta spenta. 813 test verdi, typecheck pulito.
  - **CPU da verificare sul Worker vero**: in Node la costruzione + impronta costa ~33 ms a freddo a 12 giornate, ~60 ms a 38 (il JSON canonico per l'impronta pesa quasi la meta'). Non sta in 10 ms. Ma il 22/11 il DO ha retto 18 ms a freddo, in richiesta e in alarm, senza `exceededCpu`, e la documentazione Cloudflare da' ai Durable Objects 30 s per invocazione: probabilmente il limite di 10 ms non vale per il DO. Si misura al primo `/pubblica` con `wrangler tail` (`cpuTime`). Se invece da' `exceededCpu`: spezzare `costruisciSnapshotConAvvisi` in sezioni (partite/schedine, statistiche e profili, coppa e classifica) con risultati intermedi nello storage, e/o calcolare l'impronta per sezione.
  - **PROVATO sul Worker vero (29/11 sera, KV di prova `36afa37c…`)**: `/pubblica` dal bot di prova risponde «Snapshot pubblicato (302.9 KB)». Lo snapshot nel KV di prova, confrontato col KV vero (lettura), ha 0 differenze (escluso `generato_il`) e la stessa impronta `d1810f62…`. **CPU misurata con `wrangler tail`: il passo `pubblica-costruisci` costa 60 ms di CPU (alarm del DO), esito `ok`**, gli altri passi 1-7 ms. Quindi il limite di 10 ms NON vale per gli alarm del Durable Object: la costruzione non va spezzata. Da riguardare a fine stagione (stima 38 giornate: circa 2 volte), ma la documentazione Cloudflare dice 30 s per invocazione. Il vincolo dei 10 ms resta per il Worker esterno (richiesta `/telegram`: 0 ms).
  - **Blocco 2 scritto (29/11 sera), NON ancora pubblicato**: `bot/giornata-aperta.ts` (porta pura di `giornata_aperta`: stesso JSON del Python, provato byte per byte su un caso eseguito in Python), `bot/password.ts` (parole, `generaPassword`, impronta come `improntaPassword` del sito), `leggiStatoAB` in `google.ts` (legge `Stato!A:B`, non solleva mai; `schedine_sito_importate` = giornata già chiusa, predefinito 0). `pubblicaScrivi` scrive `giornata_aperta` sul KV di PROVA solo se cambiata o con `/pubblica` (anche se lo snapshot è illeggibile: R37, le due cose sono indipendenti; errori solo loggati). `/password NOME` è un handler solo nel DO: genera, scrive `password_NOME` = `{sale, impronta, creata_il}` e risponde con la password una volta sola (mai nello storage né nei log), con l'avviso che vale solo sul KV di prova. Prove: `bot-giornata-aperta.test.ts` + 3 casi in `bot-pubblica-passi.test.ts` (825 test verdi, typecheck pulito). **PROVATO sul Worker vero (29/11 sera)**: `/pubblica` e `/password nico` rispondono bene; `giornata_aperta` nel KV di prova è IDENTICA, carattere per carattere, a quella del KV vero (G14, scadenza 04/12 19:40Z); `password_NICO` ha solo `{sale, impronta, creata_il}` e l'impronta è lo SHA-256 di sale+password (ricalcolato in Python). Da osservare ancora: un giro automatico degli slot.
  - **Blocco 3 PROVATO sul Worker vero (29/11 sera)**: pubblicato su `toto-amici-bot-cf`; `/admin` scrive nel KV di prova `admin_sessione_<64 esadecimali>` con `{id, nome, creata_il}`; `POST /admin/chi-sono` dà 401 senza accesso e con codice inventato, 405 con GET, 200 col nome con il link vero; `/admin/correggi` con corpo valido dà 501. Scritto cosi': `/admin` e il ponte della pagina admin sul KV di PROVA. `bot/admin.ts`: codice di 24 byte base64url, chiave `admin_sessione_<sha256>` (uguale al Python, provata con hashlib), sessione `{id, nome, creata_il}` con scadenza di 12 ore (`KVMinimo.put` ora accetta `{expirationTtl}`), in KV solo l'impronta, mai il codice; freno ai codici sconosciuti (20 al minuto, globale, in memoria del DO: dopo il limite anche un codice buono prende 429, come il Python); un admin tolto perde l'accesso anche con il link valido (per ora solo l'owner, `e_admin` arriva nel blocco 6). Il router del bot risponde a `POST /admin/chi-sono` e `/admin/correggi`: scarta solo il chiaramente storto (metodo, intestazione, 2000 byte), poi decide il DO (`richiestaAdmin`, R8). `/admin/correggi` valida la richiesta come `correzione_dal_sito` (giocatore noto, giornata 1-38, 1-4 argomenti da massimo 30 caratteri) e poi risponde 501 «non ancora disponibile»: lo applichera' il blocco 5 con lo stesso codice di `/correggi`. Il link dentro Telegram dice che vale SOLO sul KV di prova (il sito vero legge il KV vero e punta ancora a Render fino alla tappa 6). 841 test verdi, typecheck pulito.
  - **Blocco 4 scritto e PUBBLICATO sul Worker (29/11 notte, commit `45d702a` su `bot-cf-tappa3`; la prova col foglio e' da fare)**: `/importa G<n>` e importazione automatica delle schedine del sito ogni 10 minuti (:03 :13 ..., mai di notte), SOLO sulla COPIA del foglio (guardia `idCopiaSicuro`) e col KV di prova. Catena `importa` di 8 passi (`passi-importazione.ts`, funzioni pure in `importazione.ts`): token di scrittura -> scelta della giornata (Football-Data + Stato) -> freno dei tentativi (Stato) -> schedine dal sito (`/api/consegne`, solo giornate chiuse) -> lettura di Giocate + UN append (R19: lettura e append nello stesso passo, il DO esegue un passo alla volta) -> confronto con le schedine gia' nel foglio (vale la foto) -> giornata segnata fatta -> messaggio. Come il Python: giornate dalla 11, chiuse da meno di 4 giorni, freno a 3 tentativi con un solo avviso, `/importa` azzera il contatore, pronostico non riconosciuto = scartata da inserire a mano, righe oltre il limite di categoria = `(ANNULLATA ECCESSO)`, il giro automatico tace se il testo e' uguale all'ultimo e in caso di guasto non avvisa (R37). **Rinviato al passaggio**: il ricalcolo dei punteggi e la pubblicazione dello snapshot dopo una schedina scritta (`ricalcola_dopo_salvataggio` + `programma_pubblicazione`). Una giornata per giro da 10 minuti (il Python le faceva in ciclo). 860 test verdi, typecheck pulito (`bot-importazione.test.ts`: R8, R10, R11, R19, R37, R38). Worker `toto-amici-bot-cf`, Version `ef892df0-9218-4805-bc04-37a651037cb8`.
  - **Blocchi 5 (in parte) e 6 e ricalcolo, scritti e PUBBLICATI sul Worker di prova (1/12, commit `a86ce33` e successivo su `bot-cf-tappa3`; la prova col foglio e' da fare)**: (a) **la copia del foglio si allunga da sola** (`appendDimension` in `scrittura.ts`, commit `4ba8802`): l'errore «Range Giocate!G2082 exceeds grid limits» veniva dal foglio copia piu' corto del vero. (b) **Risultato a mano** (come `applica_risultato_manuale`): la conferma «Si» in `/start` accoda la catena `manuale` (token di scrittura -> `manuale-salva` -> token -> leggi -> scrivi-ombra -> verifica-ombra). Il risultato va in `Stato` (`risultati_manuali`, R9) SOLO sulla COPIA; il calcolo legge lo Stato VERO, quindi in prova il risultato viaggia come `manualiExtra` per quel solo calcolo (i giri automatici seguenti non lo vedono); dopo il passaggio lettura e scrittura coincidono e funziona per davvero. Il report va a chi l'ha inserito. Se Stato non risponde si va avanti (R20). (c) **Piu' admin** (`admins.ts`, come `leggi_admin_ids`/`avvisa_admin`/`traccia_azione`, R18): l'accesso e' dell'owner piu' `ADMIN_IDS` (owner primo, doppioni e valori storti scartati); il bottone chiave API resta solo all'owner; il risultato a mano avvisa gli ALTRI admin («👤 nome ha inserito a mano ...»), un invio fallito non ferma gli altri, mai solleva. **Sul Worker di prova `ADMIN_IDS` NON e' impostato di proposito**: i messaggi vanno solo all'owner. (d) **Dopo l'importazione si ricalcola la giornata** (come `ricalcola_dopo_salvataggio`): `importaInvio` accoda la catena `ombra` automatica (tace se non cambia niente, non fa mai fallire l'importazione, R37). In prova non cambia nulla perche' il calcolo legge il foglio vero. **Ancora da portare**: `/correggi` (+ `/admin/correggi`, oggi 501), la **lettura delle foto con Gemini** (tappa 5), le notifiche automatiche a TUTTI gli admin (oggi ogni messaggio automatico va a `ADMIN_ID`; serve un invio a piu' destinatari nei ~8 punti automatici, da fare con `ADMIN_IDS` impostato), `/setkey`, `/diagnostica`, `/archiviastagione`, la pubblicazione dello snapshot dopo una scrittura. 879 test verdi, typecheck pulito.
  - **`/correggi`, modo vero e script del passaggio (1/12, branch `bot-cf-tappa3`; la prova a mano e' da fare)**: (a) **`/correggi` e `/admin/correggi` portati** (`correggi.ts` pura + `passi-correggi.ts`, catena `correggi` di 6 passi): stessi messaggi del Python, solo giornate CHIUSE (R38), schedina gia' nel foglio = solo la quota esatta (scrive `Giocate!F<riga>` e ricalcola), riga del foglio solo se unica (R24), traccia agli altri admin (R18). **Differenza dal Python, dichiarata**: `/admin/correggi` dal sito risponde subito «presa in carico» e l'esito arriva su Telegram (il Python rispondeva con la schedina nuova). (b) **Modo vero** (`modo.ts`, `wrangler.bot.vero.jsonc`): senza `MODO_VERO="si"` il Worker resta in prova (copia + KV di prova + «[PROVA]» + solo owner); col modo vero scrive sul foglio vero, usa `TELEGRAM_TOKEN`, il KV vero del sito e avvisa tutti gli admin. Il KV si chiama ora `KV_BOT`. (c) **`scripts/passaggio-bot.sh`** (e `... indietro`): passi a mano con conferme, token senza eco; MAI lanciato da Claude. **Non portati**: lettura foto con Gemini (nessuno manda foto, rinviata), `/setkey`, `/diagnostica`, `/archiviastagione`. 904 test verdi, typecheck pulito.
  - **Bottoni sul bot (1/12, `bot-cf-tappa3`)**: per gli admin non serve piu' scrivere i comandi. `/start` (o `/menu`) lascia sotto la chat una tastiera fissa di 9 bottoni (Menu, Stato, Admin, Pubblica, Schedine, Riepilogo, Importa, Correggi, Password): il testo del bottone arriva come messaggio e `menu.ts` lo traduce nel comando. Importa chiede la giornata (1-38), Correggi e Password chiedono il giocatore, con bottoni (`cmd_importa_N`, `cmd_pw_nome`, `cmd_corr_nome`), poi si rifa' esattamente il comando scritto (stessi controlli, stesse protezioni). Le correzioni di pronostico, quota e vincita restano da scrivere (servono valori). 911 test verdi, typecheck pulito.
  - **Lettura foto con Gemini (2/12, `bot-cf-tappa3`, commit `f3125f2`, pubblicata sul Worker di prova, Version `26521f98`; la prova con foto vere e' da fare)**: tappa 5 portata. Due catene: `foto` (token di scrittura, controllo doppioni, partite della giornata, **una foto per passo** con ripetizione, riepilogo con bottoni «Salva»/«Annulla») e `foto-salva` (UN passo: rilettura del foglio + append sulla COPIA nel lock, R19; poi ricalcolo accodato, R37). Riusa `foto.ts` tal quale (catena `MODELLI_GEMINI`, schema, R16/R17). Il base64 non finisce mai nello storage. Quota (429) e sovraccarico hanno testi diversi; se l'IA risponde ma senza eventi il messaggio e' «nessun evento riconosciuto», non «sovraccarico». Senza `GEMINI_API_KEY` il bot lo dice e non legge. **Differenze dal Python, dichiarate**: se Giocate non e' leggibile al salvataggio non si scrive niente (il Python «lasciava passare»); niente controllo `lavorazione_altrui`; niente modello di riserva Cloudflare. **Non portati**: `/setkey`, `/diagnostica`, `/archiviastagione`. 927 test verdi, typecheck pulito (`bot-foto.test.ts`). `scripts/passaggio-bot.sh` ora chiede anche `GEMINI_API_KEY`.
  - **Resta da fare per il blocco 1**: l'utente crea un KV vuoto di prova e dice l'id; si aggiunge `{ "binding": "KV_PROVA", "id": "..." }` a `wrangler.bot.jsonc`; pubblica a mano; prova `/pubblica`; confronto del contenuto con lo snapshot vero del sito.
- **Resta per la tappa 2 (accesso a Google Sheets dal Worker)**: JWT del service account firmato con WebCrypto (RS256) e token in cache; `values.get` / `values.batchUpdate` / `values.update` / `values.append` / `spreadsheets.batchUpdate` via `fetch`, con il retry di `num_retries=3` rifatto a mano (solo 5xx/429, come `richiedi_con_retry`); leggere Giocate, Classifica, Cassa, Stato e passarli a `calcolaGiornata` cosi' come arrivano (`values` assente = `null`). Solo letture finche' la tappa 4 non e' verificata: il primo uso utile e' far girare `calcolaGiornata` nel Worker sui fogli veri e confrontarne le scritture con quelle del bot (stesso spirito del dry-run), senza scrivere niente.

### 20/11/2026 — Bot spento per 10 giorni: la sveglia delle 07:30 non lo riaccendeva

- **Fatti**: metriche Render presenti fino al 10/11 ore 02:00 (inizio pausa), poi niente fino al 20/11 16:42, quando e' stato svegliato a mano (`curl`, risposta in 42 s). Nessun evento Render, servizio non sospeso. Il Worker gira (Cron alle 17:00: «bot sveglio: HTTP 200 in 0.2 s», col bot gia' acceso) e il limite di durata dei Cron sul piano gratuito e' 15 minuti, quindi non e' quello. **Causa del mancato risveglio ancora da capire**: i log del Worker degli ultimi 3 giorni sono nel pannello Cloudflare (Workers & Pages → toto-amici → Logs, cercare «sveglia» fra le 07:30 e le 08:00).
- **Causa trovata (log del Worker + log Render, 20/11)**: col bot addormentato, Render risponde **HTTP 429 in 0,0 s** alla chiamata del Worker e **non accende il servizio**. Worker alle 16:10, 16:20, 16:30, 16:40: «bot NON raggiungibile dopo 2 tentativi: HTTP 429 in 0.0 s». Nei log Render dalle 15:00 alle 15:42 UTC (16:00-16:42 italiane) non c'e' **nessuna riga**: le chiamate non sono mai arrivate al processo (il bot di suo risponde 429 solo su `/admin/*`, mai su `/`). Il `curl` dal PC delle 16:42 invece lo accende (avvio alle 15:42:27 UTC) e dalle 16:50 il Worker riceve 200. Quindi **il Worker tiene sveglio un bot acceso ma non sa riaccenderne uno spento**: Render rifiuta il risveglio quando arriva da un Worker Cloudflare (dal 02/11 al 09/11 funzionava, quindi e' un cambiamento lato Render intorno al 10/11). Conseguenze: con la pausa sospesa il tampone regge finche' il bot non si spegne; se si spegne per qualunque motivo, va svegliato a mano (`curl https://toto-amici-bot.onrender.com/`). La pausa notturna di dicembre non si puo' fare con questa sveglia: serve un risveglio da fuori Cloudflare o il bot su Cloudflare.
- **Tampone**: Cron ogni 5 minuti (era 10: un ping perso faceva superare i 15 minuti di Render) e pausa notturna del Worker sospesa fino al 30/11 (`PAUSA_SOSPESA_FINO_AL` in `frontend/worker/sveglia.ts`): il bot non si spegne piu', quindi non serve risvegliarlo. Le ore gratuite di Render a novembre bastano (il bot e' rimasto spento 10 giorni). **Da dicembre (31 giorni) la pausa torna obbligatoria**: entro il 30/11 va trovata la causa o il bot deve essere su Cloudflare.

### 07/11/2026 — Pagina admin pubblicata; freno ai link admin inventati

- **Pagina admin del sito pubblicata** (codice del 06/11, commit `56000e2`, fatto dal telefono) dopo la verifica di conformita' (nessuna criticita' alta; rapporto aggiornato a `300d7be`).
- **Problema 25 della verifica** (gli indirizzi `/admin/*` del bot sono pubblici su onrender.com e ogni codice inventato costava 2 letture KV): `richiedi_con_retry` non ritenta piu' gli errori 4xx del client (tranne 408 e 429: la stessa richiesta ridarebbe lo stesso errore), quindi un codice sconosciuto costa 1 lettura; e il bot risponde 429 senza leggere KV dopo 20 codici sconosciuti in un minuto (conteggio globale in memoria, non per IP: le richieste vere arrivano tutte dal Worker). Test in `tests/test_api_utils.py` e `tests/test_pagina_admin.py`.

### 06/11/2026 (notte) — Pagina admin sul sito per correggere le schedine

**Richiesta dell'utente**: correzioni delle schedine piu' comode di `/correggi` scritto a mano.

**Come funziona**: l'admin scrive `/admin` al bot e riceve un link personale (`/#admin=<codice>`, 12 ore). La pagina mostra le schedine del sito delle giornate chiuse (gia' pubbliche da `/api/consegne`) con, per ogni riga, quota esatta e pronostico modificabili, piu' la vincita. Ogni pulsante manda al Worker (`/api/admin/correggi`) la stessa correzione di `/correggi`; il Worker la passa al bot (`/admin/correggi` sul server Flask), che controlla il codice e la applica con `esegui_correggi` sul loop del bot (`asyncio.run_coroutine_threadsafe`, cosi' valgono il lock dei salvataggi e gli invii Telegram). Le risposte del bot compaiono nella pagina; gli altri admin ricevono l'avviso «... (dal sito)».

**Scelte**:
- il sito continua a non scrivere su Sheets: il Worker non legge e non scrive niente, scarta solo codici malformati e corpi troppo grandi (2 KB), per non svegliare il bot per niente;
- nessun segreto condiviso Worker-bot da custodire: vale il codice del link, 192 bit; in KV c'e' solo l'impronta (`admin_sessione_<sha256>`) con id e nome, scade da sola; un admin tolto da `ADMIN_IDS` perde l'accesso anche con un link valido;
- il codice sta in `sessionStorage` (sparisce chiudendo la scheda) e viene tolto dall'indirizzo appena letto;
- `correggi_command` e' diventato un involucro di `esegui_correggi(update, context, argomenti, rispondi)`: un solo codice per Telegram e sito.

**Test**: 27 nuovi lato bot (`tests/test_pagina_admin.py`, compreso un percorso completo sito -> foglio sul codice vero con un loop reale in un thread), 8 sul ponte del Worker (`worker/admin.test.ts`), 4 sul codice nel browser (`src/admin/api.test.ts`). Provata con Playwright a 390 px sulle API finte (`dev/mock-api.ts`, ora con le risposte admin): link -> codice tolto dall'indirizzo -> quota salvata -> risposta del bot mostrata; senza codice pagina riservata; ritorno al sito ok; nessun errore in console. Suite: 1158 Python, 150 sito.

### 06/11/2026 (notte) — Quota esatta dal bot; misure di memoria

**Quota esatta**: `/correggi NOME [Gn] <riga> quota 1,85` scrive la quota vera di un evento; la stella (punti doppi) la segue da 3,50 in su. Prima dell'importazione cambia la copia del sito (KV), che `quota_per_foglio` porta nel foglio. **Dopo** l'importazione (il caso della G11, le cui schedine avevano solo la stella) era impossibile: `/correggi` rifiutava ogni correzione rimandando al foglio. Ora la quota esatta e' l'unica eccezione: si scrive SOLO la cella F della riga giusta (giocatore + giornata + partita riconosciuta con `abbina_partita`; se le candidate non sono esattamente una non si scrive niente), dentro `lock_salvataggio_schedina` e rileggendo il foglio subito prima; poi la copia KV; poi si ricalcola la giornata e si pubblica. Se KV fallisce dopo il foglio lo si dice cosi' (i punti sono giusti) e si ricalcola lo stesso. `/correggi NOME <riga> quota` senza numero accende/spegne la stella come prima, ma non su una riga che ha la quota esatta. 30 test in `tests/test_quota_esatta.py`, suite a 1131.

**Memoria (misure, nessuna modifica al codice)**: le 14 uccisioni per memoria del 06/11 (eventi `server_failed` oomKilled, riportati da Render con ~1 h di ritardo) coincidono una a una con il ciclo di riavvii dell'importazione 19:44-20:53 UTC, gia' corretto ("un solo thread"); dalle 21:12 UTC nessun riavvio se non i deploy. Picchi dopo: calcolo 315-369 MB, pubblicazione ~315, importazione 384 (limite 512). Misurato in locale con i dati veri ricostruiti dallo snapshot: import delle librerie 89 MB (google-genai 26, googleapiclient 18, requests 16), costruzione snapshot +4 MB in 0,2 s, calcolo G11 +0 MB in 0,05 s, client Sheets ~1 MB, 40 chiamate HTTPS +9 MB, `MALLOC_ARENA_MAX=2` nessuna differenza su un carico simulato (quindi non proposto). Il +100 MB visto su Render durante calcolo e pubblicazione sta nelle chiamate reali a Google Sheets, non riproducibili senza credenziali: e' il prossimo punto da misurare (con `tracemalloc` intorno a `values().get` / `batchGet` in produzione), non da indovinare.

### 06/11/2026 (sera) — Il risultato inserito a mano ora resta memorizzato

**Sintomo**: dopo la correzione delle righe senza quota e un «Ricalcola», Venezia-Udinese risultava ancora IN CORSO per le 6 schedine del sito; si sono colorate solo reinserendo a mano il 2-1.

**Causa**: `applica_risultato_manuale` usava il risultato solo dentro quella chiamata. Alle 22:39 le 6 schedine non entravano nel calcolo (vedi la voce sotto); il ricalcolo successivo usava Football-Data, che non aveva ancora il risultato. Le 10 righe gia' chiuse erano protette da `gia_finalizzato`, le altre no. Sarebbe successo con qualunque schedina entrata nel foglio dopo un risultato manuale.

**Correzione**: il risultato manuale si salva nel foglio `Stato` (chiave `risultati_manuali`, JSON per giornata) e `esegui_calcolo_risultati` lo applica a OGNI calcolo (job automatico, «Ricalcola», importazione). Scelte:
- vince anche su un FINISHED di Football-Data: e' una decisione esplicita dell'admin e Football-Data a volte tiene un punteggio sbagliato per ore (Parma-Torino, 19/10). Reinserire la stessa partita sostituisce il valore, cosi' un errore di battitura si corregge; l'admin lo legge nel messaggio di conferma;
- la partita di Football-Data si copia intera e cambiano solo stato e punteggio (prima si sostituiva con una partita minima senza `shortName`, che reggeva solo grazie all'abbinamento per prefisso);
- se il foglio `Stato` non si legge o non si scrive, il risultato vale comunque per quel calcolo, come prima; il risultato appena inserito vince su uno vecchio salvato;
- chiave azzerata in `archivia_stagione()`.

15 test nuovi in `tests/test_risultati_manuali.py`, suite a 1101. Il 2-1 di Venezia-Udinese non e' memorizzato (inserito prima di questa versione): non serve, le righe sono gia' chiuse e protette.

### 06/11/2026 — Le schedine del sito non venivano calcolate: righe senza quota scartate

**Sintomo**: Venezia 2-1 Udinese (G11) inserita a mano da Salvatore alle 21:39 UTC; nel Confronto Giocate 10 schedine su 16 colorate, 6 no (DARIO, GIOVANNI, MICHELE, MIRKO, NICO, SIRACUSA).

**Fatti** (snapshot pubblicato + log Render): nello snapshot G11, 60 righe con esito vuoto (`da_giocare`) dopo un calcolo che aveva letto tutte le 1771 righe. Sono **tutte e sole** righe senza quota: 60 su 60. Le righe con la stella (quota 3,50) erano calcolate; le uniche 2 righe senza quota calcolate erano le prime di una schedina, quelle con la vincita in colonna H. Coinvolte 7 schedine, cioè quelle compilate sul sito (anche GIACOMO, che per caso aveva le prime due righe con la stella).

**Causa**: `esegui_calcolo_risultati` scartava le righe con `len(riga) < 6`. Google Sheets non restituisce le celle vuote in fondo a una riga: una riga del sito senza quota e senza esito arriva lunga 5. Con le schedine da foto non succedeva mai (la quota c'e' sempre), per questo e' esploso solo con le prime schedine importate dal sito. Non c'entra il risultato manuale: anche il calcolo automatico le avrebbe saltate. I test non lo vedevano perche' i fogli finti avevano sempre righe complete da 9 celle.

**Correzione**: la riga si completa a 9 celle e si decide sul contenuto: si salta solo se non ha giocatore o non ha ne' partita ne' pronostico. Una quota vuota vale 0 (= senza stella, punti base, come da regolamento). Nuovo invariante in `tests/test_invarianti.py` (`TestInvarianteRigheTroncate`): il calcolo con le righe tagliate come le restituisce Sheets deve essere identico a quello con le righe complete. I due test sul guasto falliscono sul codice vecchio. Suite: 1086 test verdi sulla versione GitLab. Dry-run sui dati veri non eseguito (sessione cloud senza credenziali Google): da fare prima del push.

**Dopo il deploy**: ricalcolare la G11 (se Football-Data riporta gia' Venezia-Udinese FINISHED basta «Aggiorna risultati», altrimenti reinserire a mano 2-1: le 10 righe gia' chiuse restano com'erano).
### 06/11/2026 — Riavvii a catena durante la prima importazione delle schedine del sito

- **Fatti** (log e metriche Render): alla chiusura della Giornata 11 (20:40) `task_importa_schedine_sito` e' partito puntuale, ma da li' il bot e' ripartito («Running 'python bot_telegram.py'») ogni 4-5 minuti, sempre 25-55 s dopo l'avvio dell'importazione, **senza nessun errore nei log** e senza eventi `server_failed`. A ogni giro scriveva qualche schedina e moriva prima di salvare lo stato, quindi ripartiva da capo: gli admin ricevevano a ripetizione «📥 Schedine del sito – Giornata 11» e VINCENZO (ultimo in ordine alfabetico) e' comparso nel foglio solo dopo un'ora. Fermato alle 21:54 scrivendo a mano `schedine_sito_importate = 11` nel foglio `Stato`; da li' nessun riavvio.
- **Causa probabile** (non dimostrata: Render non lascia traccia e la memoria campionata ogni 30 s restava ~150 MB): memoria. La prima versione faceva un `asyncio.to_thread` per giocatore (KV, salvataggio, confronto, piu' di 30 passaggi su thread diversi) e su Linux ogni thread si tiene la sua arena glibc (lo stesso meccanismo della Sessione 18). In locale la sola importazione portava il processo da 113 a 286 MB.
- **Correzioni**: tutto il lavoro in **un solo thread** (`_importa_schedine_sito_bloccante`), con **una** lettura del foglio e controllo «gia' presente» in memoria (si chiama `scrivi_su_sheets_con_regole` solo per le schedine nuove, e lei ricontrolla comunque), lock dei salvataggi per tutta la durata, `libera_memoria_al_sistema_operativo()` e riga di log «Importazione schedine G<n>: memoria X MB -> Y MB dopo il rilascio». **Stato salvato prima dell'avviso**. **Freno**: contatore `importazione_tentativi` («G|n») nel foglio `Stato`; dopo 3 importazioni iniziate e non finite la giornata non si riprova da sola e gli admin ricevono «⛔ Importazione fermata» con `/importa G<n>` (nuovo comando admin, rifa' l'importazione a mano, innocuo se gia' fatta). `faulthandler.enable()` all'avvio: un'uscita improvvisa per errore nativo lascia lo stack nel log.
- **Prova dal vero** con `/importa G11` alle 22:10: nessun riavvio, ma la riga di log diceva «memoria 384 MB -> 171 MB»: il processo partiva gia' da 384 MB su 512 (arene dei thread delle chiamate precedenti). Aggiunto il rilascio anche PRIMA dell'importazione e il picco del processo nella riga di log («prima -> durante -> dopo (picco)»).
- **Alla Giornata 12** (scadenza 21/11 ore 14:55) controllare nei log la riga «Importazione schedine G12: memoria …» e che non ci siano riavvii.
- Test: `tests/test_importazione_sito.py` (24), pytest 1083, dry-run G10 senza differenze (G11: solo righe nuove non ancora calcolate).

### 05/11/2026 (notte) — «Compila dalla foto» nella scheda Gioca

- **Richiesta dell'utente**: il giocatore carica la foto o lo screenshot della bolletta, Gemini riempie carte (pronostico e quota) e vincita, il giocatore confronta con la foto e conferma, oppure corregge a mano.
- **Worker** `POST /api/leggi-foto` (`worker/foto.ts`): corpo = base64 del JPEG in `text/plain`, nome e password nelle intestazioni. Il base64 non passa mai da JSON.parse/stringify (10 ms di CPU del piano gratuito): il corpo per Gemini si costruisce per concatenazione. Prima di chiamare Gemini: giornata aperta, password con `controllaPassword` (stesso contatore dei tentativi), massimo 5 letture per giocatore e giornata (in memoria, per isolate). Catena `MODELLI_GEMINI` copiata dal bot (da tenere allineata), si passa subito al modello dopo su 429/5xx/timeout/risposta inutilizzabile, 25 s per modello e ~55 s in tutto. Il Worker non si fida della risposta: tiene solo righe con partita della giornata (una per partita), pronostico valido e quota valida; il resto torna al giocatore come «non letto». Chiave: secret `GEMINI_API_KEY` del Worker (senza, la funzione risponde «non attiva: compila a mano»).
- **Pagina**: tasto «📷 Compila dalla foto» (galleria, niente `capture`: spesso e' uno screenshot dell'app), foto ridotta nel browser a 1600 px JPEG, riquadro «Controlla la lettura» con la foto ingrandibile e l'elenco di cosa non e' stato letto; nel riepilogo la foto accanto e la casella «Ho confrontato la schedina con la foto della bolletta». Foto e lettura solo in memoria, mai salvate. Lettura simulata in `dev/mock-api.ts` (`?devFoto=errore` per il caso illeggibile).
- Test: `worker/leggi-foto.test.ts` (11). Provato nel browser con la lettura simulata; **la lettura vera con Gemini va provata dopo aver messo la chiave** (`npx wrangler secret put GEMINI_API_KEY` da `frontend/`).

### 05/11/2026 (sera) — Schedine del sito nel foglio alla scadenza, quote vere, «Il mio andamento», sito più veloce

- **Schedine del sito ufficiali** (decisione dell'utente: automatico, senza conferma). `task_importa_schedine_sito` (ogni 10 min, fuori dalla pausa notturna): per l'ultima giornata chiusa da meno di 4 giorni legge `consegna_G<n>_NOME` e scrive ogni schedina con `scrivi_su_sheets_con_regole` dentro `lock_salvataggio_schedina` (formato identico alle foto: `json_da_consegna`). Se la schedina e' gia' nel foglio (foto caricata da un admin, o giro precedente) non scrive niente: vale la foto (decisione del 31/10) e `differenze_sito_foglio` manda agli admin le sole righe diverse (pronostico, stella, partite, vincita). Guasti passeggeri -> si riprova al giro dopo; pronostico non riconosciuto -> «da inserire a mano», mai indovinato. Fatto = chiave `schedine_sito_importate` nel foglio `Stato`, azzerata da `archivia_stagione`; lo stesso avviso non si ripete. Test `tests/test_importazione_sito.py`: punti di una schedina del sito con quota 3,75 calcolati da `esegui_calcolo_risultati` = regolamento; reimportare non raddoppia.
- **Quote vere dal sito** (decisione dell'utente): ogni carta ha il campo «Quota» (formato italiano, il punto e' sempre decimale: una quota e' < 1000); la stella «punti doppi» si accende da sola da 3,50 e il Worker ricalcola `quota_alta` dalla quota, ignorando il client. Le consegne della Giornata 11 fatte prima hanno solo la stella: importate con 3,50 se accesa, vuota altrimenti, e l'avviso agli admin chiede la quota vera.
- **`/correggi`** rifiuta se la schedina e' gia' nel foglio (i punti si calcolano da li': si corregge il foglio). **`/schedine`** dice anche chi e' gia' nel foglio e chi ha caricato solo la foto. Il testo della schedina nel bot mostra la quota.
- **Promemoria 30 minuti prima**: chi ha consegnato sul sito non risulta mancante; secondo messaggio senza formattazione, pronto da incollare nel gruppo WhatsApp (solo i nomi e il link #gioca, mai pronostici).
- **Menu «/» del bot** vuoto per chi non e' admin (`delete_my_commands`), problema 19 della verifica di conformita'.
- **Scheda Gioca**: campo utente nascosto `autocomplete=username` cosi' i gestori di password del telefono propongono la password; tasto «Riprendi la mia schedina» (`POST /api/mia-schedina`, solo la propria e solo con la password giusta, stesso contatore dei tentativi dell'invio tramite `controllaPassword`); testo «e' una prova» sostituito («alla scadenza viene registrata; se e' diversa dalla bolletta vale la bolletta»).
- **Nuova scheda «Il mio andamento»**: posizione giornata per giornata, migliore/peggiore, percentuali per tipo e per pronostico, schedine e cassa, squadre che portano bene/male (min. 3 pronostici). Calcolata in `statistiche.py` (`profili_giocatori`, sezione opzionale `profili` dello snapshot, ~2 KB gzip), schema §8bis. Test `tests/test_profili.py`.
- **Velocita'**: preload di segnale, snapshot e font in `index.html`; il blocco della scheda iniziale parte prima del render (`carica` nel registro schede, unica fonte per gli import); `/assets/*` in cache un anno (`immutable`, nomi con hash); ultimo snapshot salvato in localStorage e mostrato subito alla visita dopo (`snapshotSalvato.ts`), con intestazione «Aggiornamento in corso…» finche' arriva il fresco e avvisi onesti se non arriva. LazyMotion misurato e scartato: -13,5 KB gzip solo togliendo l'animazione della barra schede.
- Verifiche: pytest 1075, vitest 127, typecheck e build, dry-run G9-G10 senza differenze, schede provate nel browser a 375 px.

### 05/11/2026 — Admin: tutte le schedine dal sito con /schedine; tasto «Cancella e ricomincia»

- **Richiesta dei giocatori**: un admin deve poter controllare che le schedine consegnate dal sito siano a posto **prima** della scadenza. Nuovo comando **`/schedine`** (o `/schedine G10`): senza argomento mostra la giornata aperta (altrimenti l'ultima chiusa), con «Consegnate X su 16», chi manca e ogni schedina con righe numerate e orario di consegna. Legge `consegna_G<n>_NOME` per ogni giocatore; i messaggi si spezzano sotto i 4096 caratteri di Telegram (`blocchi_messaggio`). Va solo a chi lo chiede; se la giornata è ancora aperta gli altri admin ricevono «ha guardato le schedine… ancora aperta» (il rischio «gli admin possono leggere il deposito» era già accettato nell'analisi, con questo avviso come contrappeso). `/correggi` resta solo per le giornate chiuse: prima della scadenza il giocatore corregge da solo rimandando.
- **Regola cambiata**: la schedina ora è segreta agli **altri giocatori** fino alla scadenza, non più a tutti; i testi della scheda «Gioca» lo dicono.
- **Sito, scheda «Gioca»**: tasto **«Cancella e ricomincia»** accanto a «Controlla la schedina», con conferma; svuota pronostici e vincita (restano nome e password), disattivato se non c'è niente da cancellare. Non tocca una schedina già consegnata: vale finché non se ne invia un'altra.
- Test: `tests/test_schedine_sito.py::TestSchedineAdmin` (4). Tasto provato nel browser con una giornata finta.

### 02/11/2026 — Il bot non si risvegliava dopo la pausa notturna: sveglia dal Worker Cloudflare

- **Fatti** (dalla nota lasciata da una sessione da telefono, che ha letto log ed eventi Render): la pausa notturna ha funzionato per la prima volta (ultimo ping di cron-job.org all'01:50, ultimo `task_autoping` all'01:59:55, "Application is stopping" alle 02:14:55). Dalle 02:15 alle 14:50 zero righe di log: i ping di cron-job.org dalle 07:00 non hanno mai riacceso il container, sono falliti tutti e cron-job.org ha disattivato il job. Svegliato a mano alle 14:50: 53 s fra avvio Render e risposta.
- **Causa**: cron-job.org gratuito si arrende a 30 s, il bot ne impiega ~53 per partire; il risveglio delle 07:30 progettato in Sessione 26 non era mai stato collaudato (a ottobre il bot non dormiva mai).
- **Fix**: Cron Trigger `*/10 * * * *` nel Worker `toto-amici` (`frontend/wrangler.jsonc`), handler `scheduled` in `worker/index.ts`, logica in `worker/sveglia.ts`: fuori dalla pausa [02:00, 07:30) ora italiana (calcolata con `Intl` su Europe/Rome, mai UTC) fa una GET al bot aspettando fino a 120 s, con un secondo tentativo; esito nei log del Worker (`sveglia: ...`). La CPU del Worker non conta l'attesa di rete. Test vitest dei confini 02:00/07:30 con ora legale e solare. Provato in locale con `wrangler dev --test-scheduled` e `/cdn-cgi/handler/scheduled` (la vecchia `/__scheduled` qui la prende il fallback SPA degli asset): "bot sveglio: HTTP 200 in 0.3 s".
- **Da fare dopo il collaudo** (prima mattina dopo il deploy, "Running 'python bot_telegram.py'" fra le 07:30 e le 07:40 nei log Render): lasciare disattivato o cancellare il job di cron-job.org.

### 01/11/2026 — Render sospeso per ore esaurite: la pausa notturna non funzionava

- **Fatti** (eventi e metriche Render): `suspender_added` "Free Tier Usage Exceeded" il 31/10 alle 23:53 UTC (00:53 italiane del 01/11), `service_resumed` alle 01:19 UTC con le ore del nuovo mese. La memoria del bot e' presente in OGNI fascia di due ore di tutto ottobre, notte compresa: il processo non si e' mai spento. Nei log del 30/10 ping in entrata ogni ~600 s anche fra le 02:00 e le 07:30: e' cron-job.org, che pinga ogni 10 minuti 24/7 (il `task_autoping` interno salta correttamente la pausa).
- **Conti**: ottobre = 31 giorni = 744 ore del solo bot, piu' le sovrapposizioni dei deploy (due istanze per qualche minuto a ogni push) e il vecchio sito Streamlit acceso i primi giorni del mese: oltre le 750 ore gratuite dell'account. Settembre (30 giorni, 720 ore) era rimasto sotto per poco.
- **Effetti collaterali**: cron-job.org ha disattivato il job dopo i fallimenti; il 01/11 Render ha riattivato il servizio ma nessuno lo ha svegliato alle 07:30 (svegliato a mano con una richiesta HTTP).
- **Rimedio** (lato utente, su cron-job.org): riattivare il job e limitarlo alle ore 0-1 e 7-23, fuso Europe/Rome. Con la pausa vera: circa 18,5 ore al giorno = ~555 ore a novembre, ~573 a dicembre.

### 31/10/2026 — Confronto Giocate: nomi fissi in alto, colonne piu' strette, «rimanenti» corretto
- I nomi dei giocatori restano in cima scorrendo verso il basso; colonne giocatore da 128 a 112 px.
- «rimanenti» ora conta solo i punti delle partite non ancora decise (prima includeva anche quelli gia' fatti, quindi per chi non aveva perso nulla restava uguale al massimo e sembrava non funzionare). Fatti + rimanenti = massimo ancora raggiungibile; a giornata finita vale 0.

### 31/10/2026 — Schedine segrete: scheda «Gioca» per comporre la schedina sul sito (in prova)

- **Problema** (segnalato dall'utente): i giocatori in alto aspettavano gli ultimi minuti per pubblicare la bolletta nel gruppo e copiavano quelle già pubblicate. Analisi, opzioni a confronto, limiti dei servizi gratuiti con le fonti e tutte le decisioni dell'utente in `docs/ANALISI-SCHEDINE-SEGRETE.md`. Scelta la proposta di Salvatore: la schedina si compone sul sito con i pulsanti e resta segreta fino alla scadenza.
- **Trovato durante l'analisi**: il sito mostrava già un pronostico appena salvato dall'admin, anche prima del calcio d'inizio (snapshot senza filtro). Da chiudere nella fase 2 (opzione F del documento).
- **Bot**: `giornata_aperta()` (prima giornata con scadenza futura; scadenza = prima partita di tutta la giornata meno 5 minuti) pubblicata in KV da `pubblica_giornata_aperta()` a ogni giro di pubblicazione, solo se cambiata, senza mai sollevare. Nuovo comando admin **`/password NOME`**: password tipo `tigre-lago-pino-42` mandata solo a chi la chiede, in KV solo sale + impronta SHA-256, gli altri admin ricevono «ha creato una nuova password per NOME». Test: `tests/test_schedine_sito.py` (11).
- **Worker**: `GET /api/giornata-aperta`, `POST /api/schedina` (forma, scadenza con l'ora del server, composizione, 5 tentativi sbagliati per nome e IP = 15 minuti di blocco in memoria, password), `GET /api/consegne` (prima della scadenza solo nomi e orari). Regole in `worker/schedina.ts`, condivise con la pagina; il vettore dell'impronta è lo stesso nei test Python e TypeScript.
- **Sito**: scheda **«Gioca»** (seconda): nome, contatori fissi in alto, una carta per partita con pulsanti e interruttore Combo, casella «quota ≥ 3,50», vincita potenziale (formato italiano), password, riepilogo con conteggi verde/rosso e casella «Ho controllato», ricevuta con l'orario, «Chi ha consegnato» (e chi manca); dopo la scadenza le schedine di tutti. Nel browser resta solo il nome scelto.
- **Verificato in locale** (`wrangler dev` con dati finti, telefono, tema chiaro e scuro): invio riuscito, password sbagliata, blocco dopo 5 tentativi, schedina incompleta respinta con gli errori, segreto prima della scadenza, elenco completo dopo. 1029 test del bot e 98 del sito verdi, build ok.
- **Correzioni dal bot** (chieste dall'utente lo stesso giorno, prima della prova): `/correggi NOME` mostra la schedina del sito dell'ultima giornata chiusa con le righe numerate; `/correggi NOME vincita 150,50`, `/correggi NOME 3 quota` (stella quota ≥ 3,50), `/correggi NOME 3 X` (pronostico, stesse regole della scheda Gioca; `G10` dopo il nome per un'altra giornata). Solo dopo la scadenza: su una giornata aperta il comando non legge niente, nemmeno per gli admin. Ogni correzione resta nella schedina (`correzioni`: chi, quando, cosa) e l'altro admin riceve l'avviso. Nuova `leggi_kv()`; `scrivi_kv()` accetta una scadenza (60 giorni, come il Worker). Test: 12 in piu' in `tests/test_schedine_sito.py`.
- **In prova**: per i punti conta ancora la bolletta pubblicata nel gruppo; il bot non legge le schedine del sito. **Fase 2** (dopo la prova): il bot preleva le schedine del sito e le scrive su Giocate; correzioni dal bot di vincita potenziale e caselle ≥ 3,50 con avviso all'altro admin; giocate nascoste sullo snapshot fino alla scadenza; regolamento; `docs/CONFORMITA-SICUREZZA.md`.

### 31/10/2026 — Cassa: versamenti reali di VINCENZO e DAVIDE (Giornata 8), importi arrotondati

- Il bot aveva scritto la meta' esatta della vincita: VINCENZO 156,74 EUR, DAVIDE 151,55 EUR. Versato davvero: **150,00 EUR a testa** (comunicato dall'utente). Corrette a mano le celle `Cassa!C3:D4` (Entrate 150/150, Saldo Totale 580/730). **Fondo attuale: 730,00 EUR** (430 + 150 + 150).
- **Confronto Giocate, riga "Punti fatti"**: ora `fatti/massimo della giornata pt` (massimo = tutti i pronostici azzeccati, fisso, annullate escluse: `puntiMassimiGiornata()`) e sotto, in piccolo, `rimanenti N pt` (il massimo ancora raggiungibile, che scende a ogni persa: `puntiRimanenti()`, il valore che prima stava dopo la barra). Bonus di chiusura sempre escluso.
- **Regola**: gli importi della Cassa sono **arrotondati a mano** dagli admin rispetto alla meta' esatta calcolata dal bot (gia' successo con PAOLO G1, 427,85 -> 430). Annotato in CLAUDE.md: non "correggerli" e non segnalarli come errori.

### 25/10/2026 — Storico ordinabile per giornata, grafici dell'andamento in Statistiche

- **Storico punteggi per giornata** (Classifica): toccando l'intestazione G1, G2... o Tot. la tabella si ordina per quella colonna (prima dal piu' alto, al secondo tocco dal piu' basso); "Giocatore" torna all'ordine della Classifica. Chi non ha giocato quella giornata va in fondo, i ritirati restano dopo gli attivi, a parita' vale l'ordine di Classifica. `aria-sort` sulle intestazioni, colonna scelta evidenziata. Logica in `classifica-cassa-regolamento/storico.ts` (+ test). Aggiunto anche `isolate` al contenitore (stessa sovrapposizione della colonna fissa di Confronto Giocate).
- **Statistiche, "L'andamento giornata per giornata"**: due grafici a linee (`statistiche-coppa/AndamentoGrafici.tsx` + `GraficoLinee.tsx`, logica in `andamento.ts` + 14 test), SVG scritto a mano, nessuna dipendenza nuova.
  - *Punti in classifica* (somma progressiva, `null` = 0) e *Posizione in classifica* (asse invertito; a pari punti stessa posizione, 1-1-3; nell'ultima giornata la `posizione` ufficiale dello snapshot, cosi' coincide con la Classifica).
  - Forma "enfasi" (skill dataviz): tutti i giocatori in grigio, fino a 4 evidenziati con `--serie-1..4` (blu, arancio, acqua, giallo; validati con `validate_palette.js` su #ffffff e #0a1438: tutti i controlli superati, in chiaro acqua e giallo < 3:1 quindi nome a fine linea e vista tabella obbligatori). Il colore segue la persona. Default: primi 3 della Classifica; "Tutti" azzera; scelta ricordata in `localStorage` (`andamento-giocatori`).
  - Scorrimento orizzontale con asse y fisso, apertura sulle ultime giornate; riquadro dei valori al tocco/passaggio, frecce da tastiera, "Mostra come tabella".
  - Eccezione dichiarata alla regola di `GUIDA-SCHEDE.md` (niente calcoli nel React): somme e posizioni servono solo al disegno, i numeri ufficiali restano quelli dello snapshot.
  - Limite noto: su telefono con "Tutti" il riquadro di 16 righe copre parte del grafico mentre si tocca.

### 24/10/2026 — Sito: ricarica automatica se una scheda non si trova dopo un deploy

- **Problema**: con la pagina aperta da prima di un deploy, aprire una scheda chiede un blocco di codice (`Statistiche-xxxx.js`) che il deploy ha cancellato; il fallback SPA risponde con l'HTML e l'import fallisce ("MIME type text/html"). Senza un riquadro d'errore React smonta tutto: pagina bianca.
- **Fix**: `src/lib/ricaricaDopoDeploy.ts`, installato in `main.tsx`. Sull'evento `vite:preloadError` (Vite lo emette anche per gli `import()` delle schede, verificato nella build) ricarica la pagina **una volta**: orario dell'ultima ricarica in `sessionStorage` (`toto-ricarica-dopo-deploy`), niente seconda ricarica entro 60 s (con 10 s una connessione lenta poteva ricaricare in ciclo su un deploy rotto), quindi un deploy davvero rotto non manda in ciclo. Se `sessionStorage` non funziona non ricarica (meglio una scheda rotta che un ciclo). Test: `ricaricaDopoDeploy.test.ts`.
- **Verificato con il Worker vero in locale** (nuova configurazione di anteprima `sito-worker`: `wrangler dev --local`, snapshot finto caricato nel KV locale con `npx wrangler kv key put snapshot --path ../restyling/snapshot-locale.json --binding SNAPSHOT --local`, idem `segnale`): pagina aperta, blocco di Statistiche rinominato come farebbe un deploy, clic sulla scheda → una ricarica, scheda aperta col blocco nuovo e `#statistiche` conservato. Blocco tolto del tutto → una sola ricarica, poi niente ciclo.
- **404 per `/assets/*` mancanti: valutato e non fatto.** Servirebbe `run_worker_first` anche su `/assets/*`, cioè far passare dal Worker ogni file del sito (oggi gratis e senza Worker); la ricarica scatta lo stesso, sia con l'HTML sia con un 404. Il fallback HTML su `/assets/` ha `max-age=0, must-revalidate`, quindi non resta in cache.
- **Riquadro d'errore** (richiesta dell'utente, stessa sera): `src/shell/ErroreScheda.tsx`, un `ErrorBoundary` attorno al `Suspense` della scheda in `Schede.tsx`. Quando la ricarica non scatta (o una scheda va in errore per altri motivi) mostra «Il sito è stato aggiornato: ricarica la pagina» con il pulsante, invece della pagina bianca; barra delle schede e altre schede restano usabili (sta dentro il pannello con `key` = scheda, quindi cambiando scheda riparte da zero). Verificato con `sito-worker`: blocco di Coppa tolto → una ricarica automatica, poi il riquadro; Regolamento si apre normalmente.
- **Non coperto**: se manca lo script **principale** (HTML vecchio da una cache, il caso del browser di prova) il codice non parte, quindi né ricarica né riquadro.

### 24/10/2026 — Confronto Giocate: punti fatti/massimo e colonna fissa sotto la barra

- **Sovrapposizione**: la cella "Partita" (sticky, `z-20`) scorrendo passava sopra la barra delle schede (anch'essa `z-20`, ma prima nel DOM) e la colonna fissa (`z-10`) sopra il ticker. Fix: `isolate` sul contenitore della tabella, cosi' le z-index della colonna fissa restano dentro la tabella.
- **Punti fatti** ora mostra `fatti/massimo pt`: massimo = punti fatti + punti delle righe non ancora decise come se fossero vinte (`puntiMassimi()` in `live-confronto/dati.ts`, con `regole.punti` e `soglia_quota_doppia` dallo snapshot, tipologia ricavata dal pronostico come fa il bot). **Senza** bonus di chiusura (scelta dell'utente). Perse e annullate a zero; a giornata finita massimo = fatti. Verificato sul sito vero (es. DARIO G8 8/30).
- Verifica di conformita' 24/10: nessuna criticita'; `npm audit` segnala 7 avvisi solo negli strumenti di sviluppo (0 nel sito).
- Nota: il browser di prova ha mostrato pagina bianca caricando un HTML vecchio rimasto in memoria (chiedeva `index-DTYjBD6o.js`, non piu' sul server: il fallback SPA risponde HTML e il modulo non parte). Il server serve sempre l'HTML nuovo (`max-age=0, must-revalidate`), ma un giocatore con una scheda aperta da prima di un deploy potrebbe avere lo stesso problema aprendo una scheda caricata a richiesta. Possibile rimedio: ricarica automatica su `vite:preloadError`.

### 24/10/2026 — Risultato manuale: "formato non valido" per qualsiasi testo

- **Sintomo**: le partite di sabato pomeriggio (Cagliari-Bologna, Como-Sassuolo, Napoli-Roma) non si aggiornavano. **Causa**: Football-Data le ha rimesse TIMED senza punteggio verso le 17 e le 20 dopo averle date FINISHED. Cagliari-Bologna e Napoli-Roma erano gia' state chiuse dal bot e sono rimaste protette (`gia_finalizzato`); Como-Sassuolo e' rimasta IN CORSO. Il bot non aveva errori.
- **Secondo guasto, vero bug**: un admin ha provato il risultato manuale e riceveva sempre "formato non valido". La validazione accettava solo `2-1` con il trattino ASCII e senza spazi; le tastiere dei telefoni mettono lineette (– — −), spazi e caratteri invisibili. Nei log non c'era traccia, perche' il rifiuto non logga nulla.
- **Fix**: `leggi_risultato_manuale()` accetta qualsiasi trattino, i due punti, spazi e caratteri invisibili, sempre e solo "numero separatore numero" (1-2 cifre; testo extra, `=`, tre numeri ancora rifiutati; i gol restano int). Il messaggio d'errore ora ripete il testo ricevuto, cosi' la prossima volta si capisce subito. Test aggiornati (due vecchi test pretendevano il rifiuto di `2 - 1` e `2:1`). Suite 1018.

### 23/10/2026 — Caricamento schedina: doppia conferma se la giornata e' gia' finita

- Richiesta dell'utente: un clic sbagliato sulla giornata (7 invece di 8, con la 8 che inizia oggi) non deve passare in silenzio.
- `scegli_giornata`: legge le partite della giornata scelta (`partite_della_giornata`, una chiamata a Football-Data) e, se **l'ultima partita e' gia' iniziata** (`ultimo_calcio_inizio_passato`), mostra "la Giornata N e' gia' finita (ultima partita iniziata il ...)" con tre pulsanti: *Si', e' la Giornata N* / *Scegli un'altra giornata* / *Annulla*. Doppia conferma e non blocco: una schedina vera caricata in ritardo resta possibile.
- Se Football-Data non risponde, o una partita non ha orario (rinvio), **nessun avviso**: e' un aiuto contro il clic sbagliato, non una guardia da cui dipende il caricamento (stessa regola del controllo anticipato dei doppioni).
- Verificato sui dati veri: Giornata 7 -> avviso (ultima partita 19/10 20:45), Giornata 8 -> nessun avviso. Test: `tests/test_giornata_passata.py` (9). Suite 1008 -> 1017.
- Non coperto: il clic su una giornata FUTURA (es. 9 invece di 8).

**Stessa sera — lettura sbagliata del modello lite (Giornata 8, DARIO).** La combo Inter-Fiorentina e' stata letta `1+UNDER_2.5` invece di `1+OVER_2.5` (quota 1,72; gli altri 8 giocatori con `1+OVER_2.5` erano a 1,65-1,72). Letta da `gemini-3.5-flash-lite`, primo della catena dal pomeriggio. Corretta a mano la cella `Giocate!E1232` alle 22:52 su richiesta dell'utente, partita non ancora valutata (nessun punto da rifare). Il confronto delle quote fra giocatori aveva segnalato anche due doppie chance `12` di DARIO con la quota di `X2`/`1X`: l'utente ha confermato che erano giuste. Idea per il futuro: avviso all'admin quando una quota letta coincide con quella di un ALTRO pronostico della stessa partita nelle schedine gia' salvate.

### 23/10/2026 — Lettura schedine: i modelli "lite" passano davanti, regola sulle doppie chance a parole

- **Sintomo** (segnalato dall'utente): la lettura delle schedine fallisce spesso e riprovando funziona. **Causa probabile** (log di Render non disponibili, 503 del loro servizio): i "lite" erano in fondo alla catena e con i flash saturi (503, o 60 s di timeout ciascuno) il tetto di `TEMPO_MAX_SCANSIONE_S` (180 s) finiva prima di raggiungerli. Durante la prova `gemini-3.5-flash` rispondeva proprio 503 "high demand".
- **Tutti i modelli sono gratuiti** (la chiave non ha fatturazione): la differenza e' solo la quota separata (20/giorno per modello) e la congestione.
- **Prova di qualita'** (`scripts/prova_qualita_lettura.py`, 16 schedine vere della Giornata 1): `gemini-3.5-flash-lite` 128/130 pronostici, 130/130 quote, ~15 s. I 2 errori erano entrambi di NICO (bet365): "Venezia o Lecce" e "Parma o Cagliari" letti `1X` invece di `12`.
- **Prompt**: nuova regola sulle doppie chance scritte a parole (conta chi c'e' nella frase: casa o ospite = `12`). Dopo: NICO 10/10, DAVIDE e DARIO 10/10 (`gemini-3.5-flash-lite`); `gemini-flash-lite-latest` 30/30 su NICO, DAVIDE e PAOLO ma ~31 s.
- **Nuovo ordine** `MODELLI_GEMINI`: `gemini-3.5-flash-lite`, `gemini-flash-lite-latest`, poi i cinque flash come riserva. Test 1008 verdi.
- Da verificare alla prossima giornata: nei log `Gemini: risposta ottenuta dal modello di riserva` deve diventare raro, e nessuna lettura deve fallire per "tempo massimo di scansione raggiunto".

### 20/10/2026 — Parma-Torino: Football-Data cambia idea per ore (falso allarme sui punteggi)

**Cosa e' successo.** L'utente ha segnalato il NOGOAL di SIRACUSA vinto su Parma-Torino "finita 1-3". Football-Data quella notte ha cambiato il risultato piu' volte: **0-3 FINISHED alle 23:00** (il bot ha calcolato su questo), **1-3 dalle 00:25**, poi TIMED senza punteggio verso le 01:05, di nuovo 1-3 alle 01:09, e **0-3 definitivo alle 02:20** (primo tempo 0-2). Il risultato ufficiale e' 0-3: il calcolo del bot era giusto fin dall'inizio e sul foglio non e' mai stato scritto nulla di sbagliato.

**Errore nostro.** Il controllo e' stato fatto sul solo Football-Data mentre dava 1-3, e ha "trovato" 7 righe sbagliate che non lo erano. Per fortuna il risultato manuale 1-3 inserito dall'admin non e' arrivato al bot (pulsanti di un menu aperto prima del riavvio del deploy, ignorati in silenzio). Lezione in CLAUDE.md: prima di dichiarare un errore di punteggio, confrontare con una seconda fonte.

**Cosa resta nel codice.**
- `task_aggiornamento_automatico` ricalcola anche la **giornata precedente** a ogni giro: prima solo la corrente, quindi un dato sbagliato di Football-Data letto all'ultimo giro prima del cambio di giornata sarebbe rimasto per sempre. Il report della precedente entra nell'impronta (avviso agli admin se cambia). Due test in `test_pausa_notturna.py`.
- Un'**attesa di 4 ore dal calcio d'inizio** prima di assegnare i punti e' stata aggiunta e poi **tolta** su richiesta dell'utente: non avrebbe protetto da questo caso (il dato falso e' durato fino a 5h35 dal via) e ritardava i risultati.
- **Verificatore indipendente** dei punteggi, scritto dalle regole del regolamento senza usare il codice del bot: `scripts/scarica_dati_verifica.py` (sola lettura) + `scripts/verifica_punteggi_indipendente.py`. Controllo totale del 20/10 alle 13:11 con lo 0-3: giornate 1-7, 1.120 righe, Classifica e Cassa tutte corrette. Cassa G1 PAOLO 430,00 EUR contro 427,85 (meta' della Vincita Potenziale 855,70): **arrotondamento voluto** (confermato dall'utente il 20/10). Il bot scrive la meta' esatta, quindi l'arrotondamento e' fatto a mano sul foglio; il verificatore lo segnala come differenza d'importo, e va ignorata.
- Nota per il sito: «Punti fatti» (Live/Confronto) somma i Punti Partita e **non** include il bonus +10 di chiusura; era la differenza PAOLO G1 30/40 annotata il 17/10, non un errore.

### 17/10/2026 — Sito: storico giornate scorrevole, punti fatti in Confronto e Live

- **Storico punteggi per giornata bloccato sulle prime giornate (telefono)**: in `ClassificaCassa.tsx` le due griglie avevano la colonna implicita `auto`, quindi la card della classifica si allargava alla larghezza della tabella e `Schede.tsx` (`overflow-x-clip`) la tagliava: la regione `overflow-x-auto` non aveva mai niente da scorrere. Fix: `grid-cols-[minmax(0,1fr)]` come gia' in `Coppa.tsx`/`Statistiche.tsx`. Regola: ogni griglia di scheda che contiene una tabella larga vuole `minmax(0,1fr)`, mai la colonna implicita.
- **Confronto Giocate**: riga «Punti fatti» in fondo alla tabella, per giocatore.
- **Schedine Live**: riquadro «Punti fatti» sotto Vinte/Perse/In corso.
- Entrambi sommano `righe[].punti` (i «Punti Partita» del bot) con `puntiSchedina()` in `live-confronto/dati.ts`: nessun calcolo di dominio nel sito, quindi i punti salgono quando il bot ricalcola, come il contatore «Vinte». Verificato sullo snapshot di produzione: la somma coincide con `punti_per_giornata` in 111 schedine su 112; l'unica differenza e' PAOLO G1 (30 dalle righe, 40 in Classifica), da controllare nel foglio.
- **Sito fuori dai motori di ricerca** (verifica conformita' 17/10, problema medio): `public/robots.txt` con `Disallow: /` + `X-Robots-Tag: noindex, nofollow` in `_headers` e nel Worker. Se un giorno il sito risultasse indicizzato, togliere temporaneamente il `Disallow` (altrimenti Google non legge il `noindex`).
- Nuovo `scripts/pubblica.sh` (typecheck, test, build, `wrangler deploy`): e' l'unico modo di pubblicare il sito ammesso dal controllo `custode`.

### 16/10/2026 — Quota Gemini: modelli lite e categoria dedotta dal pronostico

- **La quota gratuita è di 20 richieste al giorno PER MODELLO** (lo dice il 429 con `quotaId` per giorno): ridurre le foto non serve. Aggiunti in coda alla catena `gemini-3.8-flash`, `gemini-flash-lite-latest`, `gemini-3.5-flash-lite` (quota separata; alla prova sulle foto vere 30/30 pronostici e quote). Commit `91d0384`.
- **Il lite metteva GOAL tra le Fisse**: la prova controllava pronostici e quote ma non la categoria. Ora la categoria **non la decide più il modello**: `categoria_da_pronostico()` la ricava dal pronostico normalizzato secondo il regolamento (combo con il segno più → Combo; 1/X/2 → Fisse; 1X/X2/12 → Doppie Chance; OVER/UNDER/GOAL/NOGOAL/PARI/DISPARI → Variabili; non riconosciuto → resta, e va DA VERIFICARE). Agganciata dopo la lettura (riepilogo, avvisi, eccessi) e di nuovo in `scrivi_su_sheets_con_regole`. Invariante in `tests/test_invarianti.py`. `scripts/prova_qualita_lettura.py` ora conta anche le categorie esatte.
- Riserva Cloudflare Workers AI provata e **lasciata spenta**: Llama 4 Scout 0/10 sulla schedina bet365 a parole, Mistral Small risponde in testo libero.

### 16/10/2026 — Meno quota Gemini per schedina + piano B Cloudflare Workers AI (spento di default)
- **Foto piu' leggere (Gemini)**, entrambe configurabili e con default INVARIATI: `DIMENSIONE_MAX_FOTO_PX` (lato max, default 1000) e `GEMINI_MEDIA_RESOLUTION` (LOW/MEDIUM/HIGH, vuota = non si passa niente; enum `types.MediaResolution.MEDIA_RESOLUTION_*`). Si abbassano solo dopo `scripts/prova_qualita_lettura.py`. La lettura e' stata spezzata in `prepara_foto`, `config_lettura_gemini`, `leggi_con_gemini` (e `PROMPT_LETTURA_SCHEDINA`); `ultima_lettura_ia["token_ingresso"]` registra i token in ingresso per misurare il risparmio.
- **Piano B**: se TUTTA la catena Gemini fallisce con `GeminiSovraccarico`/`GeminiQuotaEsaurita` e sono impostati `LETTURA_RISERVA_CLOUDFLARE=1` (interruttore, default spento), `CLOUDFLARE_AI_TOKEN` (permesso Workers AI) e `CLOUDFLARE_ACCOUNT_ID`, si prova Workers AI via REST: `@cf/meta/llama-4-scout-17b-16e-instruct` (`response_format` json_schema) poi `@cf/mistralai/mistral-small-3.1-24b-instruct` (`guided_json`). Immagini come `image_url` data URI base64 (gli URL http non sono accettati), `max_tokens` 2048 (il default 256 tronca il JSON), timeout 40 s, `richiedi_con_retry` POST. Scartato Llama 3.2 Vision: niente JSON mode e richiede la richiesta "agree" alla licenza Meta. Quota gratuita: 10.000 neuron/giorno, reset 00:00 UTC (circa 160 neuron a schedina con Scout, stima).
- **Sicurezza della lettura**: l'output passa da `valida_lettura_riserva` (JSON valido, `estrai_eventi_per_categoria`, almeno un evento, ogni evento con partita+pronostico+quota) e poi dallo stesso percorso di Gemini; vuoto/malformato = `LetturaRiservaFallita`, si rilancia l'errore Gemini e l'admin legge che anche la riserva non e' riuscita. Se funziona il riepilogo dice "Letta con il modello di riserva Cloudflare... controlla con attenzione". Token e account id mai nei log (`_senza_segreti_ai`). Senza interruttore/token comportamento identico a prima.
- Test: `tests/test_lettura_riserva.py` (31, tutti con mock). Suite 949 -> 980; dry-run G1-5: 0 differenze su 1600 celle.

### 16/10/2026 — Gemini: quota esaurita distinta dal sovraccarico
- **Problema**: la scansione foto falliva in pochi secondi con "tutti i modelli sovraccarichi". `/diagnostica`: `gemini-3.5-flash` dava 429 RESOURCE_EXHAUSTED (quota gratuita della chiave finita), non un sovraccarico; il bot trattava il 429 come un 503 e bruciava i 2 tentativi a 2 s.
- **Fix** (`bot_telegram.py`, `chiama_gemini_con_fallback`): sul 429 si legge il `retryDelay` di Google; se e' <= 45 s si aspetta UNA volta e si riprova lo stesso modello, altrimenti (quota giornaliera) si passa subito al successivo. Attese di quota sommate <= 90 s; nessuna nuova chiamata parte se non puo' finire entro 180 s. 503/500/timeout/404/chiave non valida invariati. Se un modello ha dato 429 l'eccezione e' `GeminiQuotaEsaurita` (sottoclasse di `GeminiSovraccarico`, con `attesa_suggerita`, `limiti`) e l'admin legge "Quota Gemini esaurita sulla chiave" invece di "sovraccarico".
- **Quale limite**: `descrivi_quota()` estrae `quotaId`/`quotaMetric`/`quotaValue` e li traduce (es. "richieste al giorno, limite 20, si azzera alle 09:00 italiane" / "token al minuto"); compare nel messaggio all'admin, in `/diagnostica` e nel log. Serve a decidere come risparmiare quota senza pagare. Se i campi mancano non succede nulla.
- `/diagnostica` mostra "quota esaurita (riprova fra Xs): ..." e avverte che consuma la stessa quota. Test: `tests/test_robustezza_ia.py` (classi `TestQuotaEsaurita`, `TestDescriviQuota`).

### 10/10/2026 — Nomi partita senza trattino (incidente Giornata 6)

**Causa.** La notte del 09/10 Gemini ha letto la schedina di GIOVANNI con i nomi partita senza trattino ("Atalanta Venezia", "Como Roma"...). `normalizza_nomi_partite` li normalizzava solo `if "-" in partita`, quindi sono stati salvati grezzi. Conseguenze: in `esegui_calcolo_risultati` il `split('-')` dava `ValueError` e faceva saltare il calcolo dell'**intera giornata per tutti**; lo snapshot marcava le 10 righe come non ufficiali (10 avvisi). Le 10 celle sono state corrette a mano sul foglio.

**Correzione alla radice.** Un solo abbinamento condiviso: `statistiche.abbina_partita_con_ordine(testo, partite_giornata)` -> `(partita, invertito)` (e `abbina_partita`, che ne restituisce solo la partita). Prova tutti i punti di taglio fra le parole, quindi accetta "A - B", "A-B", "A vs B", "A B" senza separatore, maiuscole, suffissi (FC, Calcio, anni), ordine invertito; uguaglianza di forme normalizzate (non sottostringa); partita solo se il candidato e' UNICO, altrimenti `None`. Accetta sia le partite di `partite_della_stagione` sia quelle grezze di Football-Data. Lo usano: `normalizza_nomi_partite` (scrive "shortName casa - shortName ospite" anche senza trattino), `esegui_calcolo_risultati` (con `ordine_invertito`) e `task_controlla_anomalie_partite`. Lo snapshot lo usava gia'.
- **Riga con partita non riconosciuta nel calcolo**: non fa piu' fallire il calcolo; diventa `ESITO_DA_VERIFICARE` (0 punti, la schedina non si chiude, niente Cassa) e compare nel report all'admin (`da_verificare_dettaglio`). Una riga gia' VINTA/PERSA/ANNULLATA con nome illeggibile resta com'e'. Prima una riga non abbinata veniva saltata in silenzio.
- Tolleranza del vecchio prefisso mantenuta come RIPIEGO: se l'uguaglianza esatta non trova nessun candidato, vale un prefisso di almeno 4 lettere all'inizio di una parola di name/shortName ("Juve", "Hellas", "Cremo"), sempre e solo con candidato UNICO, e non per un testo che e' gia' il nome esatto di un'altra squadra della giornata ("Milan" non diventa l'Inter di "Internazionale Milano"). Dry-run G1-5 senza differenze.

**Test.** 878 -> 928 (nuovi: formati e ambiguita' in `test_statistiche_nuove.py`, invariante "nome partita illeggibile non ferma le altre righe e finisce DA VERIFICARE" in `test_invarianti.py`; 8 di questi falliscono sul codice vecchio). Dry-run G1-5: 0 differenze su 1600 celle; G6 gira senza eccezioni (40 differenze attese: righe non ancora calcolate -> IN CORSO, nessuna DA VERIFICARE); snapshot locale: 0 avvisi.

### 04/10/2026 — Sessione 29, Fase 2-4 (Toto-Amici 3.0 rilasciato)

**Sito Streamlit su Render sospeso alle 23:15** (`toto-amici-sito`, Settings → Suspend Web Service; reversibile con Resume). Il bot `toto-amici-bot` resta attivo e pubblica lo snapshot. Da qui in poi un push su `main` ridistribuisce solo il bot. Icona da app e manifest aggiunti al sito nuovo (commit ceb1196).

**Indirizzo cambiato alle 22:55**: il sottodominio dell'account Cloudflare era `benanti64.workers.dev` e mostrava il nome dell'account nel link; cambiato in `totoamici.workers.dev` dal pannello (Workers & Pages → Account details → Subdomain). Vale per tutti i Worker dell'account (oggi solo questo; gli altri siti sono su pages.dev e non cambiano). Il vecchio link ha smesso di funzionare subito.

**Toto-Amici 3.0 rilasciato alle 22:45, su richiesta dell'utente senza aspettare la Giornata 6.** `app.py` 3.0.0: pagina «Toto-Amici 3.0 è qui» col link nuovo, non legge più Sheets. Piè di pagina del sito nuovo «Toto-Amici 3.0». Decisioni dell'utente: nessuna nota privacy, il vecchio token Telegram nella storia git era già stato rigenerato, il tetto a Football-Data per istanza basta.

**Il sito nuovo è online in prova: https://toto-amici.totoamici.workers.dev** (Cloudflare Worker `toto-amici`, deploy con `npx wrangler deploy` da `frontend/` dopo `wrangler login` dell'utente). Il sito vecchio su Render resta quello ufficiale finché non si annuncia il 3.0.
- Sei schede in stile Diretta, verificate sui dati veri (commit 79352da → 5278ce3), poi verifica GDPR/sicurezza (22385f8, rapporto in `docs/CONFORMITA-SICUREZZA.md`): font ospitati in locale (nessuna chiamata a Google), CSP senza domini esterni, header di sicurezza, `/api/live` validato e con tetto di 4 chiamate/min a Football-Data per istanza.
- Segreto `FOOTBALL_DATA_KEY` caricato con `wrangler secret put` (letto da `frontend/.dev.vars`, mai stampato).
- Controllato sul sito pubblicato: header presenti, snapshot 114.704 byte, segnale aggiornato, `/api/live?giornata=abc` → 400, POST → 405, nessuna richiesta fuori dall'origine, console senza errori.
- **Lavorare un agente alla volta**: il flusso in parallelo si è interrotto per i limiti d'uso lasciando tre schede a metà; con un agente per coppia di schede e commit a fine lavoro non si perde nulla.

### 04/10/2026 — Sessione 29 (Bot ricollegato a GitLab, fix Classifica in produzione, Fase 0 del restyling)

**Il bot è di nuovo aggiornabile.** Il servizio `toto-amici-bot` su Render è stato ricollegato da GitHub (account sospeso) a `gitlab.com/benanti64/toto-amici1`, branch `main`, con la funzione «cambia repository di un servizio esistente» introdotta da Render l'11/05/2026 (Settings → Build → Source). Fatto dall'utente dal pannello: il salvataggio fa partire subito un deploy.
- Prima del cambio verificato che il codice del bot su GitLab `main` fosse identico al deploy live del 01/10 (`git diff 71f63f4..gitlab/main` vuoto sui file del bot): il primo deploy da GitLab ha ricostruito lo stesso bot.
- Deploy live alle 14:50 UTC. Nei log solo due `409 Conflict` nei 4 secondi di sovrapposizione fra istanza vecchia e nuova, come in ogni deploy. Variabili d'ambiente e file segreti mantenuti (il bot non partirebbe senza). URL invariato, quindi cron-job.org e `task_autoping` non vanno toccati.
- **Conseguenza da ricordare**: ogni push su `main` di GitLab ridistribuisce il bot (e il sito). Pubblicare lontano dalle partite e dagli orari del calcolo (8:00, 17:30, 20:30, 23:00).

**Fix della Classifica (Sessione 28) in produzione** alle 17:00 italiane, prima del calcolo delle 17:30: 522 test verdi, dry-run giornate 1-3 (960 celle) e 4-6 (640 celle) senza differenze. Deploy di bot e sito riusciti; `409` solo nei ~10 secondi di sovrapposizione.

**Copia locale del progetto**: dopo la sospensione di GitHub, il repo ha un secondo remote `backup` (repo bare in `~/Backups/Toto_Amici/toto-amici1.git`) e i file segreti sono copiati in `~/Backups/Toto_Amici/segreti/`. Si aggiorna con `scripts/backup_locale.sh`.

**Restyling, Fase 0**: decisioni sullo snapshot, KV, Vite + React su Workers, stile grafico «Diretta». Tutto in [RESTYLING.md](RESTYLING.md).

### 04/10/2026 — Sessione 29, Fase 1B (il bot pubblica lo snapshot su Cloudflare KV)

**In produzione dal 04/10/2026 alle 18:10** (commit `8c3e6a3`, su GitLab `main`). Archivio KV `toto-amici` creato, token con solo il permesso «Workers KV Storage: Edit». Prima pubblicazione con `/pubblica` alle 18:21: 114.704 byte, 0 avvisi. Controllo automatico delle 18:22: «invariato», scritto solo il segnale. **Memoria misurata su Render**: 202 → 125 MB e 249 → 127 MB dopo il rilascio: scende da sola, lontano dai 512 MB.
- Inciampo da ricordare: due variabili erano state scritte `CLOUDFARE_…` (senza la L) e il bot all'avvio diceva «spenta (variabili mancanti)». Il log di avvio della pubblicazione è il primo posto da guardare. Il token è stato poi rigenerato (Roll) perché era finito in uno screenshot.

**Aggiunta, non modifica**: la logica di calcolo del bot non è cambiata. Dettagli e variabili in [RESTYLING.md](RESTYLING.md), Fase 1.
- **Cosa fa** (`bot_telegram.py`, sezione «Pubblicazione dello snapshot su Cloudflare KV»): legge Classifica (foglio intero), `Cassa!A:D`, `Giocate!A:I` con una batchGet, le 380 partite con **una** chiamata a Football-Data tenuta 60 minuti in RAM (ridotta ai soli campi usati), costruisce lo snapshot con `costruisci_snapshot_con_avvisi` e scrive su KV `snapshot` (solo se l'impronta cambia, o con `/pubblica`) e `segnale` (a ogni controllo). Spenta se manca una delle tre variabili `CLOUDFLARE_*`.
- **Quando**: job ogni 15 minuti (`task_pubblica_snapshot`, non gira nella pausa notturna) e `programma_pubblicazione(context)` dopo `scegli_giornata_update`, `task_aggiornamento_automatico`, `esegui_conferma_risultato_manuale`, `esegui_salvataggio_ia`, `verifica_codice_archiviazione`: una `run_once` fra 10 secondi, una sola anche con più scritture ravvicinate. Un `asyncio.Lock` evita pubblicazioni sovrapposte.
- **Regola di errore**: ogni eccezione si logga e si ferma lì. Se i dati sono illeggibili o lo snapshot non si scrive, **il segnale non si scrive** (§4: «ho verificato e sono allineato» sarebbe falso); il sito mostra da solo «dati vecchi» dopo 2 ore. Dopo 4 controlli falliti di fila (~1 ora) un solo avviso agli admin. Se Football-Data cade si usa la copia in cache fino a 6 ore.
- **Avvisi** di `costruisci_snapshot_con_avvisi` agli admin con `avvisa_admin()` (testo da `escape_markdown`), deduplicati sul foglio `Stato` (chiave `avvisi_snapshot`, azzerata in `archivia_stagione()`): una volta sola, anche dopo un riavvio; se il problema sparisce e ritorna, di nuovo.
- **`/pubblica`** (admin): forza snapshot + segnale (e rilegge Football-Data), risponde a chi l'ha lanciato con esito, KB e avvisi.
- **`api_utils.richiedi_con_retry`** accetta `metodo` e `dati` (per il PUT); senza, è identica a prima.
- **Test**: 784 → **859 verdi** (70 in `tests/test_pubblicazione_snapshot.py`, 3 in `test_api_utils.py`, 2 invarianti: «una pubblicazione che fallisce non cambia ciò che `esegui_calcolo_risultati` scrive»). Dry-run giornate 1-5: 1.600 celle, 0 differenze. Prova locale sui dati veri (sola lettura, PUT finto): snapshot 114.704 byte, segnale 281 byte, impronta identica fra due giri.
- **Client Sheets privato** (richiesta del coordinatore, risolve il rischio httplib2 non thread-safe): la pubblicazione costruisce a ogni giro `nuovo_client_sheets()` (scope readonly, `cache_discovery=False`) e lo chiude; il foglio Stato per la deduplica ne usa un secondo a scope completo, costruito solo quando serve. `leggi_stato`/`scrivi_stato` hanno un parametro `service` opzionale (retrocompatibile). Un test fa sollevare `connetti_sheets()` se la pubblicazione lo tocca. Costo misurato in locale: client ~0,85 MB di heap Python (tracemalloc), +0-0,7 MB di RSS, rilasciato a fine giro. Test: 868 verdi. Regola aggiunta a `CLAUDE.md`.
- **Memoria**: il job dei 15 minuti gira ai minuti :07 :22 :37 :52 (`first` calcolato da `prossimo_orario_pubblicazione`, orari dei calcoli in `ORARI_CALCOLO_RISULTATI`), a ≥7 minuti da ogni calcolo schedulato, così il picco della pubblicazione non cade sopra quello del calcolo. La pubblicazione aspetta un salvataggio in corso (prende e rilascia `lock_salvataggio_schedina()`); per il calcolo non esiste un flag e non è stato aggiunto. Test: 878 verdi.
- **Da fare a mano**: creare namespace KV e token, impostare le tre variabili su Render, poi `/pubblica`. Fra archiviazione e prima schedina della nuova stagione lo snapshot è vuoto ma valido (si pubblica).

### 04/10/2026 — Sessione 28 (Classifica letta solo fino alla colonna Z: Giornate 25-38 a rischio)

**Bug trovato leggendo il codice, prima che facesse danni.** La Classifica cresce per colonne (Giocatore, Punti Totali, poi una colonna per giornata: 2 + 38 = 40, fino ad **AN**), ma veniva letta con `"Classifica!A:Z"` in quattro punti: `esegui_calcolo_risultati` (`bot_telegram.py`), il backup JSON, il riepilogo WhatsApp e `carica_dati()` in `app.py`. `A:Z` tiene solo le Giornate 1-24.
- **Verificato sul foglio vero**: l'intestazione ha *già* «Giornata 1»…«Giornata 38» scritte fino ad AN, e nessun dato di giocatore oltre la Z (nessuna riparazione necessaria). Con l'intestazione troncata il bot non trova «Giornata 26» fra le colonne lette, la accoda in AA **sopra la Giornata 25** e ricalcola Punti Totali senza quei punti — senza nessun errore. La 25 si sarebbe salvata per caso (finisce proprio in AA), dalla 26 in poi no. Il sito non avrebbe mai visto le Giornate 25-38, quindi niente Coppa (35ª-38ª, `statistiche.py`).
- **Fix**: tutte le letture usano il foglio intero, `range="Classifica"`: nessun tetto di colonne da ricordarsi.
- **Stesso tetto in `archivia_stagione()`**: svuotava `"{foglio}!A2:Z"`, quindi a fine stagione avrebbe lasciato i punti delle Giornate 25-38 nelle righe della Classifica, e la stagione dopo li avrebbe attribuiti ai giocatori *per posizione di riga*. Ora legge il foglio intero e svuota le righe intere `"{foglio}!2:N"` (N = ultima riga letta). Su Giocate e Cassa cancella anche eventuali colonne oltre la I/D: la copia archiviata le conserva comunque.
- **Test di invariante** in `tests/test_invarianti.py`: legge il sorgente di `bot_telegram.py` e `app.py` e fallisce se un range `Classifica!…:X` si ferma prima della 40ª colonna. Verificato che fallisce sul codice vecchio. Adeguato `tests/test_archivio_stagione.py` al nuovo range di cancellazione. **522 test verdi**, dry-run `1 2 3`: 960 celle, 0 differenze. Controllato anche sul foglio vero che oggi il foglio intero restituisce gli stessi dati di `A:Z` più le 14 intestazioni nascoste, e sulla dashboard locale che Classifica, Statistiche e Coppa si caricano.
- **Pubblicato da solo il 04/10/2026 alle 17:00** (commit `b992ac1`, nella Sessione 29), invece di aspettare il rilascio 3.0: era l'unica correzione con una scadenza. Le prossime modifiche non urgenti restano sul branch `rilascio-3.0`, come deciso.

### 01/10/2026 — Sessione 26 (Pausa notturna del bot: rientrare nelle 750 ore gratuite di Render)

**Problema: email di Render "ti stai avvicinando al limite mensile del free tier".** Misurato sull'account (MCP Render): il limite che si avvicina sono le **ore-istanza** (750/mese per workspace), non la banda (~0,16 GB su 5, ~3%) né i minuti di build (~62 su 500). Un solo servizio nel workspace, sempre acceso per scelta (keep-alive): 720 h a settembre, **744 h a ottobre** — margine di 6 ore, che i deploy (vecchia e nuova istanza insieme per qualche secondo) erodono. Oltre le 750 Render sospende il bot fino al mese dopo.

**Soluzione scelta dall'utente: il bot dorme ogni notte dalle 02:00 alle 07:30 (ora italiana).** Risparmio ~170 h/mese → ~575 h. Fascia scelta perché non contiene nessun job: l'AUTO UPDATE delle 01:00 (partite finite dopo mezzanotte) resta, il successivo è alle 08:00. Scartata la fascia 23:30–07:30 (~500 h): avrebbe perso proprio il job delle 01:00.
- `PAUSA_NOTTURNA_INIZIO/FINE`, `in_pausa_notturna()`, `buco_spiegato_da_pausa()` in `bot_telegram.py`.
- `task_autoping` non pinga in pausa: altrimenti il bot generava da solo il traffico in entrata e Render non lo spegneva mai.
- L'**allarme keep-alive** non scatta per un buco fra ping che attraversa la pausa (voluto). `last_ping_time` è ora un datetime con fuso (adeguato anche `/diagnostica`).
- **AUTO UPDATE deduplicato sul foglio `Stato`** (chiave `ultimo_auto_update`, valore `giornata|hash del report`), non più in RAM: senza, ogni mattina al risveglio la variabile era vuota e alle 08:00 partiva un doppione. Stessa regola del riepilogo: se lo Stato non si legge/scrive, il messaggio parte comunque. Azzerata in `archivia_stagione()`.
- **Lato cron-job.org (a mano, account dell'utente)**: il job di ping va limitato agli orari 07:30–01:59 (fuso Europe/Rome). È lui a risvegliare il bot alle 07:30: un messaggio Telegram da solo **non** lo sveglia, perché il bot usa il polling.
- Effetti accettati: un admin che scrive di notte riceve risposta dopo il risveglio (Telegram tiene gli update in coda fino a 24 h e il bot non li scarta: `drop_pending_updates` non è impostato). `ultime_anomalie_segnalate` resta in RAM: un'anomalia ancora aperta può essere ri-segnalata una volta al mattino.
- 26 test nuovi in `tests/test_pausa_notturna.py` (520 totali, verdi). Restano in `tests/test_risparmio_risorse.py` tre test `TestAutoUpdateNonSiRipete` ormai tautologici (assegnano `bt.ultimo_report_inviato`, che non esiste più): passano, da eliminare.

### 04/10/2026 — Sessione 27 (Account GitHub sospeso: sito indipendente dall'host)

**ESITO: migrazione completata, sito di nuovo online** → **https://toto-amici-sito.onrender.com**

- **Repo su GitLab**: `git@gitlab.com:benanti64/toto-amici1.git`, **privato** (meglio del vecchio su GitHub, che era pubblico — è così che in passato sono trapelate delle chiavi). 101 commit, verificato che nessun file di credenziali sia finito dentro. Autenticazione via **chiave SSH**, che a differenza dei token di GitLab **non scade** (GitLab.com impone un massimo di 365 giorni sui personal access token).
- **Sito su Render**, secondo servizio free dallo stesso workspace del bot. Il deploy automatico da GitLab funziona: un push fa partire il build da solo.
- **Credenziali Google via Secret File**, non via variabile d'ambiente: Render li mette in `/etc/secrets/`, e `_get_credentials()` cerca in entrambi i posti. Più semplice e meno fragile che incollare 2,3 KB di JSON in un campo env.
- **Verificato sul sito vero**: Classifica, Cassa, Statistiche e Confronto Giocate caricano i dati reali. Tempi a caldo **0,24–0,31s**, cioè gli stessi del bot sullo stesso piano (0,37s): a regime non è più lento di prima. Cambia solo il primo accesso dopo 15 minuti di inattività (~1 min di riaccensione) — che su Streamlit Cloud costava comunque un risveglio, con in più un bottone da premere.
- **Piè di pagina**: tolti i due link a GitHub, ora morti (account sospeso, e il repo nuovo è privato). Un link che dà 404 è peggio di nessun link.

**Ancora da fare**: ripuntare il **bot** da GitHub a GitLab. Finché non si fa, il bot continua a girare (Render esegue l'immagine già costruita) ma **non è aggiornabile**.



**L'account GitHub dell'utente è stato sospeso per abuse.** Questo spiega anche il «Oh no. Error running app.» del sito indagato il 03/10: Streamlit Cloud non riusciva più a leggere il repo sospeso. Il codice era sano — verificato allora su streamlit 1.65 e pandas 3.0.6, tutte le schede, dati veri.

**Cosa NON si è perso, verificato:**
- Il clone locale è completo e integro: 100 commit, allineato a `origin/main`. GitHub era una copia, non l'originale.
- **Il bot è rimasto online per tutto il tempo**: `https://toto-amici-bot.onrender.com` risponde HTTP 200 in 0,25s, deploy del 01/10 `live`. Render esegue l'**immagine già costruita**: GitHub gli serve solo per deploy *nuovi*. Il campionato poteva ripartire senza toccare niente.
- Backup su `~/Desktop/toto-amici-backup-20261004/`: bundle git con tutta la storia (`git bundle verify`: "records a complete history"), più credenziali e le variabili pronte da incollare.

**Da non fare, finché il repo non ha un remote raggiungibile:** nessun *Manual Deploy* / *Clear build cache* su Render. Proverebbe a clonare il repo sospeso e fallirebbe, facendo cadere un bot che invece funziona. Un *Restart* è sicuro (riusa l'immagine).

**Streamlit Community Cloud deploya SOLO da GitHub.** Niente GitLab, niente Bitbucket, e non è in programma. Quindi senza GitHub il sito non può restare lì: non è un problema di configurazione, è un vincolo della piattaforma.

**Hugging Face Spaces scartato dopo verifica**, non per gusto: la documentazione dice che gli SDK sono Gradio, Docker e HTML statico, e che gli Spaces con compute **richiedono un piano a pagamento** per gli account personali. Sembrava la risposta ovvia (gratis, Streamlit nativo, git proprio) e non lo era.

**Scelto Render**, che l'utente ha già: supporta GitHub, GitLab e Bitbucket, e il bot con la pausa notturna lascia libere circa 195 delle 750 ore mensili — un sito che dorme quando non è usato ci sta comodo.

**La modifica vera: `segreto()` in `app.py`.** Streamlit Cloud passa i segreti con `secrets.toml`, Render come variabili d'ambiente, e `st.secrets` **non legge l'ambiente**. Peggio: senza il file dei segreti `st.secrets` **solleva** invece di restituire vuoto — infatti il vecchio `except KeyError` non avrebbe intercettato niente. Ora la stessa `app.py` gira su Streamlit Cloud, su Render e in locale senza modifiche; `_get_credentials()` accetta il service account sia come tabella (secrets.toml) sia come JSON in una stringa (variabile d'ambiente), e `segreto()` prova anche il nome in MAIUSCOLO perché è la convenzione dei pannelli env.
- **Verificato davvero**: sito avviato in una cartella **senza `secrets.toml` e senza `credenziali.json`**, con le sole variabili d'ambiente — Classifica, Cassa, Statistiche, dati veri. Provato con entrambe le convenzioni di nome.

**Scoperta collaterale, da ricordare: la `private_key` dentro `.streamlit/secrets.toml` è corrotta** — 1707 caratteri e 27 a capo contro i 1704 e 28 di `credenziali.json`. In locale non se ne accorge nessuno perché `credenziali.json` ha la precedenza, e il primo test di migrazione è fallito proprio lì. **Per configurare un host nuovo usare `credenziali.json`, mai quel `secrets.toml`.**

Sito a **2.11.4**. Test: **520** (il totale era salito a 520 con i 26 test della pausa notturna di Sessione 26).

### 26/09/2026 — Sessione 25 (Riepilogo non più duplicato dopo un riavvio, e i numeri veri di Render/Streamlit)

**Domanda dell'utente: due settimane di pausa nazionali creano problemi di attività, stato online o spegnimento automatico?** Risposta misurata, non ipotizzata — e le due piattaforme si comportano in modo opposto.

**Render (bot): nessun problema.** Lo spegnimento dopo 15 minuti dipende dal traffico **in entrata**, e a generarlo sono `task_autoping` e cron-job.org, che girano da soli. Verificato sull'account vero:
- **un solo servizio free** (`toto-amici-bot`, Frankfurt, `not_suspended`);
- **memoria degli ultimi 7 giorni fra ~146 e ~277 MB su 512** (54% al picco), con il dente di sega quotidiano del rilascio — i picchi più alti cadono sulle giornate con le partite;
- **un solo riavvio in 7 giorni**, ed era il deploy della Sessione 24: nessun crash. Conferma sul campo la chiusura del problema memoria (Sessione 18).
- **Vincolo da ricordare, non legato alla pausa**: il limite Render è **750 ore-istanza al mese per workspace**. Un servizio 24/7 ne consuma 720 a settembre e 744 a ottobre: ci sta, ma un secondo servizio free nello stesso workspace farebbe sospendere **tutto** fino al mese dopo.

**Streamlit: la soglia non è più 7 giorni, è 12 ore.** Community Cloud addormenta le app dopo 12 ore senza visite (era 7 giorni, poi 72 ore): quindi il sito si addormenta **già ora, praticamente ogni notte**, e la pausa non introduce niente di nuovo. Il primo che torna vede la pagina «This app has gone to sleep» con un bottone che **può premere chiunque**, non serve l'account del proprietario; poi riparte normalmente in qualche decina di secondi. Nessun dato si perde: i dati stanno su Sheets, il sito è solo la vetrina. Restare addormentato 12 ore o tre settimane è lo stesso stato: il risveglio è identico.

**Scoperta che evita una trappola: un ping HTTP NON sveglia un'app Streamlit, e fallisce in silenzio.** La soluzione ovvia — aggiungere un job su cron-job.org che chiama l'URL del sito, come già si fa per il bot — **sembra funzionare e non fa niente**: un `GET` riceve `200` da un guscio statico React senza mai raggiungere il container dell'app, perché il contatore di traffico segue le sessioni browser reali (websocket), non le richieste HTTP. Per svegliarla davvero serve un browser headless (Playwright/Selenium), tipicamente da GitHub Actions. **Scartato di proposito**: Chromium sul piano free di Render (512 MB) è esattamente il tipo di consumo che faceva uccidere il processo, e tenere sveglia 24/7 un'app che serve solo nei giorni di partita consuma risorse condivise per niente. La soluzione pratica resta aprire il sito a mano una volta prima della ripresa.

**Sistemato il riepilogo WhatsApp duplicato dopo un riavvio.** `ultima_giornata_riepilogo_inviata` viveva solo in RAM: a ogni riavvio di Render si azzerava e il riepilogo di una giornata già conclusa ripartiva da capo, identico, senza che fosse cambiato niente. Il disco di Render è effimero, quindi l'unico posto stabile è lo spreadsheet.
- Nuovo foglio **`Stato`** (due colonne, Chiave/Valore), creato **automaticamente** dal bot al primo salvataggio: non c'è niente da preparare a mano. Lo scrive solo il bot.
- Si riscrive **per intero a ogni salvataggio, mai per indice di riga**: è minuscolo, e così non si tocca la meccanica che causò la riscrittura di 13 giornate. Un valore vuoto vale come "non impostato", quindi il foglio non si accorcia mai e non restano righe orfane.
- **Doppia memoria**: la variabile in RAM resta come via veloce (nel caso normale non si legge nemmeno il foglio), il foglio copre il riavvio. Basta che una delle due dica "già mandato".
- **Lo stato non è mai più importante del lavoro**: se il foglio non si legge o non si scrive, il riepilogo parte lo stesso — si perde la protezione contro il doppio invio, non il messaggio.
- `/riepilogo` non azzera più la variabile globale da fuori: ha un parametro `forza=True` esplicito.
- `archivia_stagione()` azzera la chiave. Senza, il riepilogo della **Giornata 5 della stagione nuova** verrebbe scambiato per già mandato: è lo stesso numero.
- **Restano in RAM di proposito** `ultimo_report_inviato` (AUTO UPDATE) e `ultime_anomalie_segnalate`: un loro doppione dopo un riavvio è un messaggio in più, non un testo lungo da incollare su WhatsApp. Se dessero fastidio, ora c'è il meccanismo pronto.

**Test: 494 totali** (erano 478). Nuovo `tests/test_stato_persistente.py` (16 test). Quello centrale simula il riavvio come avviene davvero — variabile in RAM azzerata, foglio che ricorda — ed è stato **verificato togliendo il controllo sul foglio**: senza, il riepilogo riparte e il test fallisce. Dry-run: 960 celle, 0 differenze.

### 19/09/2026 — Sessione 24 (Multi-admin: owner + admin, notifiche a tutti, tracciabilità in chat)

**Domanda dell'utente subito dopo: «e se due admin scannerizzano la stessa schedina insieme?»** La risposta si è divisa in tre casi, non uno — e solo il primo era già coperto.

1. **«L'ha già caricata lui dieci minuti fa»**: già bloccato dal commit `16f856d` (blocco anti-doppione, arrivato sopra il commit multi-admin nella stessa giornata). `scrivi_su_sheets_con_regole` rilegge `Giocate!A:B` prima di scrivere e solleva `SchedinaGiaPresente`. Nato per il doppio caricamento della stessa persona, copre gratis anche due admin diversi.
2. **Lo stesso istante.** Fra quella rilettura e la scrittura passa circa un secondo: due «Salva» premuti insieme trovano **entrambi** il posto libero e scrivono entrambi — il controllo non serve proprio nel caso che doveva coprire. Chiuso con `lock_salvataggio_schedina()`, un `asyncio.Lock` attorno a rilettura + controllo + scrittura. Il bot è un processo solo su Render, quindi serializzare qui basta: un lock distribuito sarebbe sproporzionato. Non copre una modifica fatta a mano sul foglio nello stesso istante, e non è il caso in questione.
3. **Nessuno dei due ha ancora salvato**, perché stanno entrambi caricando le foto — che è **letteralmente lo scenario chiesto dall'utente**, ed è il più largo dei tre: su Sheets non c'è ancora niente da trovare, quindi nessun controllo può accorgersene. Se ne accorgevano alla fine, e chi perdeva aveva buttato via la lettura IA e l'attesa. Coperto da `LAVORAZIONI_IN_CORSO`, un registro in memoria `(giornata, giocatore) -> (admin, nome, inizio)`: quando l'altro admin sceglie la stessa coppia, la schermata di conferma lo avvisa **prima** di chiamare Gemini.

**Il registro è un avviso, non un lucchetto**, e la scelta è deliberata: l'altro admin potrebbe abbandonare a metà, e bloccare una schedina per un lavoro che non arriverà mai sarebbe peggio del problema. Una lavorazione scade dopo 15 minuti e viene tolta dalla memoria; si libera da sola a fine caricamento o su `/cancel`, e `libera_lavorazione()` toglie **solo la propria** — annullare il proprio caricamento non deve sbloccare quello di un altro.

**Controllo anticipato anche su Sheets** (`schedina_gia_nel_foglio()`): la stessa lettura `A:B` fatta *prima* della chiamata IA invece che dopo. Scoprire il doppione alla fine significa aver speso una chiamata a Gemini e una ventina di secondi. **Se il foglio non risponde si procede lo stesso**: questo è un anticipo, la guardia vera resta quella al salvataggio, e un errore di lettura qui deve al massimo far perdere il vantaggio — mai impedire di caricare una schedina.

**Test: 478 totali.** Nuovo `tests/test_lavoro_parallelo.py` (17 test). Quello centrale lancia due `esegui_salvataggio_ia` con `asyncio.gather` su un foglio finto che riproduce la finestra vera fra controllo e scrittura: **verificato togliendo il lock**, senza il quale la schedina viene scritta due volte e il test fallisce. Uniformato anche il messaggio «Schedina già presente», che in una copia era scritto senza accenti.


> *Nota di numerazione: i test di consistenza sugli inserimenti (`tests/test_consistenza_inserimenti.py`, commit `74af8ee`) si dichiarano "Sessione 23" ma non hanno un proprio blocco qui.*

**Il bot riconosceva un solo `ADMIN_ID`. Ora riconosce una lista, con due livelli.** Implementato il TODO analizzato in Sessione 17 senza scriverlo. Le due decisioni che erano rimaste aperte, prese dall'utente all'inizio della sessione:

- **Due livelli, non uno.** `ADMIN_ID` resta l'**owner**: è l'unico che può usare `/setkey` (tocca una credenziale) e `/archiviastagione` (l'unica operazione che cancella dati). Gli altri admin, elencati nella nuova variabile `ADMIN_IDS`, fanno **tutta la gestione quotidiana**: caricamento schedine, aggiornamento risultati, correzioni manuali, `/status`, `/diagnostica`, `/backup`, `/riepilogo`.
- **Tracciabilità in chat, non su Sheets.** Chi compie un'azione che tocca punteggi o Cassa riceve l'esito completo; gli **altri** admin ricevono una riga breve — «👤 *Dario* ha inserito a mano Inter 2-1 Roma (Giornata 5)». Niente colonne nuove sul foglio: avrebbe voluto dire toccare la scrittura per indice di riga, la stessa area del bug che riscrisse 13 giornate (Sessione 13). Tracciate: correzione manuale di un risultato, ricalcolo di una giornata, archiviazione stagione. Ogni azione finisce anche nei log di Render (`AZIONE ADMIN — ...`).

**La parte che non si vede: le 18 notifiche automatiche.** Il lavoro vero non erano i 10 controlli d'accesso (sostituzione meccanica con `e_admin`/`e_owner`), ma il capire, riga per riga, a chi debba arrivare ogni messaggio. Sono emerse tre categorie, che prima coincidevano perché il destinatario era sempre lo stesso:
- **Notifiche schedulate** (AUTO UPDATE, anomalie partite, schedine mancanti, keep-alive) → a **tutti** gli admin.
- **Risposte a un'azione** (esito di un ricalcolo, elenco partite per la correzione manuale, errori) → **solo a chi ha agito**. Prima andavano a `chat_id=ADMIN_ID` anche quando erano la risposta a un bottone premuto: con un secondo admin, la sua correzione gli sarebbe sparita davanti agli occhi per comparire nella chat di un altro.
- **Funzioni a doppio uso**: `task_backup_periodico` e `task_riepilogo_whatsapp` sono chiamate **sia** da un job schedulato **sia** da un comando. Hanno ora un parametro `destinatari`: `None` per il job (tutti), l'id di chi ha scritto per il comando. Il riepilogo WhatsApp fa eccezione e va comunque a tutti anche se lo forza uno solo — è il testo da incollare, e può averlo in mano chiunque dei due.

**Due garanzie dentro `avvisa_admin()`**, entrambe da incidenti già visti:
1. **Un invio fallito non ferma gli altri.** Basta che un admin abbia bloccato il bot (Telegram risponde 403) perché un `send_message` in cima al giro faccia sparire l'avviso anche a chi l'avrebbe ricevuto. Il `try` sta **dentro** il ciclo, non attorno.
2. **Se Telegram rifiuta la formattazione, il testo parte lo stesso senza `parse_mode`.** Un underscore dispari (`OVER_2.5`) rompe il Markdown legacy e fa rifiutare l'intero messaggio (Sessione 15): un errore di formattazione non deve far buttare via il contenuto.
Stessa logica per il backup: il file viene **riaperto per ogni destinatario** (Telegram consuma lo stream, riusare l'handle manderebbe un allegato vuoto dal secondo admin in poi), e se non arriva a **nessuno** parte comunque un messaggio di avviso — un allegato può fallire dove un testo passa.

**Nascondere un bottone non è un controllo d'accesso.** Il menu `/start` non mostra più «Cambia Chiave API» a chi non è owner, e Telegram mostra due liste di comandi diverse (`BotCommandScopeChat`): proporre nel menu un comando che poi risponde «riservato» è un invito a premerlo. Ma il controllo vero resta nell'handler, perché un `callback_data` si può rimandare da un messaggio di ieri — c'è un test che lo fa.

**Un admin che sbaglia comando riceve una spiegazione; un estraneo resta senza risposta.** «🔒 Questo comando è riservato all'amministratore principale» a chi è admin ma non owner; silenzio totale per tutti gli altri, come prima — spiegare a uno sconosciuto che esiste un «amministratore principale» non serve a niente.

**Robustezza della configurazione.** `ADMIN_IDS` accetta virgole, punti e virgola, spazi e a capo; l'owner è sempre il primo della lista (è l'ordine di invio) e non ci sono duplicati. Un valore non numerico viene **ignorato con un warning invece di far fallire l'avvio**: una virgola di troppo incollata nel pannello Render terrebbe il bot giù fino al prossimo intervento manuale, che è molto peggio di un admin in meno per un giro. Lo `0` non entra mai: è il valore che `ADMIN_ID` assume quando la variabile manca, e **con la lista vuota `e_admin` dice no a chiunque** — meglio un bot muto che un bot aperto a tutti. `/diagnostica` mostra ora quanti admin sono attivi: un `ADMIN_IDS` scritto male non dà nessun errore, e senza quella riga lo si scoprirebbe solo quando il secondo admin prova a usare il bot.

**Carico su Render: irrilevante, verificato sui numeri** (domanda esplicita dell'utente). Con 2 admin le chiamate uscenti verso Telegram aumentano di **5-15 al giorno nel caso peggiore** (AUTO UPDATE manda solo se il report è cambiato, le anomalie solo se la situazione cambia), su un traffico di ~2.880 richieste di polling al giorno. Soprattutto: **le chiamate in uscita non contano per lo spegnimento dopo 15 minuti**, che dipende solo dal traffico **in entrata** — il keep-alive non è toccato. In memoria si aggiunge una lista di due interi, e il backup tiene aperto un file alla volta, non uno per admin.

**Test: 454 totali** (erano 419). Il file nuovo `tests/test_multi_admin.py` ne contiene 35, scritti attorno alle proprietà più che ai casi: un bot non configurato non autorizza nessuno; un invio fallito non ferma gli altri; le operazioni riservate restano riservate anche arrivando da un bottone vecchio; il rifiuto di `/setkey` **non scrive** la chiave, non si limita a rispondere male. Due test guardano il **sorgente** invece del comportamento — nessun `chat_id=ADMIN_ID` e nessun `effective_user.id != ADMIN_ID` devono sopravvivere: è la regressione più facile da introdurre (si aggiunge un handler copiando una riga esistente, e il secondo admin smette di ricevere quella notifica senza nessun errore e senza niente nei log), ed è invisibile ai test sul comportamento perché l'handler nuovo non ce l'ha ancora nessuno.
- Nuovo `tests/conftest.py`: i test girano senza variabili d'ambiente, quindi senza configurazione `ADMIN_IDS` resterebbe vuota e tutti i test che simulano un admin fallirebbero per il motivo sbagliato. Configura un bot a un solo admin, la situazione storica che i test esistenti danno per scontata.
- **Dry-run di non regressione superato** sui dati veri: giornate 1-2-3, 960 celle confrontate, **0 differenze**.

**Da fare lato utente (pannello Render):** aggiungere la variabile `ADMIN_IDS` con l'ID Telegram del secondo admin. Senza quella variabile il comportamento è identico a prima, con un solo admin. Il secondo admin deve scrivere almeno una volta al bot perché Telegram gli associ la lista comandi ridotta (il bot lo gestisce da solo: se non ci riesce scrive un warning e parte lo stesso).

### 19/09/2026 — Sessione 23 (Consistenza degli inserimenti: doppia schedina bloccata)

**Domanda dell'utente**: «se carico una schedina per un giocatore che ce l'ha gia', cosa succede? si sovrascrive? si blocca tutto?». Risposta misurata, non dedotta: **si accodava in silenzio**.
- **Il buco**: `scrivi_su_sheets_con_regole` faceva un `append` puro, senza nessun controllo. Il secondo caricamento aggiungeva un secondo blocco di righe, senza errori ne' avvisi. Effetto misurato eseguendo il vero `esegui_calcolo_risultati` su un foglio finto: una schedina da **50 punti ne faceva 90** (20 eventi contati invece di 10, piu' il bonus chiusura). Nel Confronto Giocate il giocatore comparirebbe con i pronostici doppi nella stessa cella.
- **Cosa regge invece**: la Cassa non paga due volte (la guardia sulla descrizione gia' presente funziona), gli eventi oltre il limite restano marcati `(ANNULLATA ECCESSO)` e valgono 0, una lettura IA vuota non scrive nulla, un JSON malformato solleva prima di scrivere, il risultato manuale accetta solo `cifre-trattino-cifre` (nessuna formula puo' finire in una cella), e chi non e' admin non ottiene niente.
- **Correzione**: nuove `righe_schedina_esistente()` (confronto per numero di giornata, mai per sottostringa) e `SchedinaGiaPresente`, controllate **prima di qualunque scrittura** leggendo solo `Giocate!A:B`. Il gestore mostra un messaggio che dice quante righe esistono, dove stanno nel foglio, che **non e' stato salvato niente** e cosa fare.
- **Perche' NON la sostituzione automatica**, valutata e scartata con l'utente: cancellare righe significa `deleteDimension` per indice di riga, in ordine decrescente, sulla stessa area del bug che riscrisse 13 giornate (Sessione 13). L'asimmetria decide: il doppio caricamento e' **frequente e invisibile**, la cancellazione e' **rara e irreversibile**. Il blocco toglie il 100% del danno con rischio zero; la cancellazione a mano sul foglio resta all'admin, che vede cosa sta togliendo e ha la cronologia di Google alle spalle.
- Corretto anche un dettaglio: il nome del giocatore ora passa da `strip().upper()`. Prima gli spazi restavano (`' mario '` -> `' MARIO '`) e quel nome non avrebbe coinciso con la Classifica.
- **33 test** in `tests/test_consistenza_inserimenti.py` (totale progetto **461**), dry-run sui dati veri: 960 celle, 0 differenze.
- Nota di coordinamento: i test sono stati scritti mentre un'altra sessione implementava il multi-admin. La fixture `admin` patcha sia `ADMIN_ID` sia `ADMIN_IDS`, quindi regge entrambe le forme del controllo d'accesso.

### 18/09/2026 — Sessione 22 (Confronto cronologico, sito a prova di errore, bot alleggerito)

**Le partite erano in ordine alfabetico.** `pivot_table` ordina l'indice per nome, quindi la prima partita della giornata poteva finire in fondo alla tabella. Ora le righe seguono il calcio d'inizio, preso dagli orari della stessa chiamata API gia' fatta in quella scheda (nessuna richiesta in piu'). `ordina_partite_per_orario()` in `statistiche.py`, 4 test.
- **Le partite senza orario non si perdono**: un nome che l'API non riconosce, o l'API non raggiungibile, mandano la riga in fondo in ordine alfabetico invece di farla sparire.
- Verificato sui dati veri della Giornata 5: l'ordine della dashboard coincide con quello dell'API (Monza-Sassuolo venerdi' 20:45 → Milan-Lecce domenica 20:45).
- **Trovato un errore nei dati**: in Giocate, Giornata 5, c'e' una riga `Prosinone - Como 1907` (refuso per Frosinone). Il matching del bot usa i primi 5 caratteri del nome, quindi quella riga non verra' mai agganciata e resta IN CORSO per sempre, bloccando la chiusura della schedina. Nel Confronto compare in fondo tra le non riconosciute. Da correggere sul foglio.

**Sito down per la seconda volta con lo stesso ImportError** (18/09, dashboard 2.11.2). Dopo il push della 2.11.1 Streamlit Cloud ha rieseguito il nuovo `app.py` con la vecchia copia di `statistiche.py` in memoria: `ordina_partite_per_orario` non esisteva e i giocatori hanno visto la schermata rossa con il traceback. Si risolve con "Reboot app", ma andava reso innocuo:
- `.streamlit/config.toml`: `client.showErrorDetails = "none"`, così un errore qualsiasi non mostra più dettagli tecnici a chi visita il sito (in locale si riattiva con `--client.showErrorDetails=full`).
- `app.py`: l'import di `statistiche.py` è dentro un `try/except ImportError` che mostra una pagina "Aggiornamento in corso" e scrive il dettaglio nei log. **La modalità manutenzione non poteva intercettarlo**: l'errore avviene sugli import, prima che il codice la legga.
- Verificato simulando il guasto vero: `AppTest` con un modulo `statistiche` vuoto al posto di quello buono → nessuna eccezione mostrata, compare il messaggio, nessun dettaglio tecnico in pagina.

**Analisi del progetto su richiesta dell'utente: cosa pesa e cosa no.**
- **Non pesa niente di quello che conserviamo**: 741 righe in Giocate, 17 in Classifica, 1 in Cassa; le stagioni passate vanno in fogli separati; i backup temporanei vengono cancellati dopo l'invio; nessun import o costante morta (tranne una funzione, vedi sotto). Memoria del bot fra 166 e 278 MB su 512, in calo spontaneo.
- **Pesa davvero il `requirements.txt` unico**: il bot installa streamlit (35 MB), pandas (72), pyarrow (127), numpy (60), altair (10) e non li importa mai. Attenzione: sono *installati*, non caricati, quindi separarli **non rende il bot più veloce né più leggero in RAM** — accorcia il deploy (oggi ~80s) e lo spazio occupato. Richiede un `requirements-bot.txt` e il cambio del comando di build su Render (lato utente). **Non fatto**, in attesa di decisione.
- **Rumore nei log**: `httpx` scriveva una riga per ogni chiamata a Telegram, circa **8.600 al giorno**, dentro cui andava cercato l'errore vero. Portato a WARNING.
- **Pulizia fatta**: rimossa la funzione mai usata `chiave_api_da_env`; la cartella delle foto passa dalla costante `CARTELLA_FOTO`; nuova `pulisci_foto_residue()` chiamata all'avvio per le foto di un caricamento interrotto (3 test). Il disco di Render è effimero e le avrebbe tolte comunque al riavvio: qui è esplicito e vale anche in locale.
- **Non fatto di proposito**: la chiamata a Sheets per l'anagrafica del foglio, ripetuta a ogni calcolo risultati (5-6 al giorno), si potrebbe tenere in memoria; da sola non vale il rischio di toccare `esegui_calcolo_risultati`.
- **Errore nei dati corretto sul foglio**: `Giocate!C655` da `PROSINONE - COMO` a `Frosinone - Como 1907` (Giornata 5, MARIO). Con il refuso quella riga non sarebbe mai stata agganciata e la schedina non avrebbe potuto chiudersi.

**Ottimizzazioni misurate, non ipotizzate** (dashboard 2.11.3). Misure di partenza: dashboard 3,5s a freddo e 0,26s a caldo in locale; nel profilo a caldo il tempo e' quasi tutto dentro Streamlit (scansione dei pacchetti installati), non nel nostro codice. Un caricamento a freddo fa **4 chiamate di rete**: 1 batchGet a Sheets e 3 a Football-Data (giornata corrente, giornata 1 **solo per il timer**, elenco squadre).
- **`orari_partite_giornata()` con cache 24h** (`app.py`): il timer guarda una giornata gia' conclusa, i cui orari non cambiano piu', mentre `scarica_risultati_api` ha cache 3 minuti perche' segue i risultati in diretta. Il primissimo caricamento fa comunque quella chiamata; il risparmio e' sulle ripetizioni, che erano una ogni 3 minuti **per ogni visitatore** — con 16 giocatori e un limite di 10 richieste/minuto, era la pressione piu' inutile che avessimo.
- **Polling Telegram da 10 a 30 secondi** (`app.run_polling(timeout=30)`): e' polling lungo, quindi le risposte restano immediate, ma le richieste passano da ~8.640 a ~2.880 al giorno.
- **`id_foglio_giocate()`**: l'anagrafica del file veniva richiesta a Google a ogni calcolo risultati solo per leggere un identificativo che non cambia mai. Ora una volta per processo (1 test).
- **`requirements-bot.txt` creato ma non ancora attivo**: contiene solo le dipendenze che il bot importa davvero (verificato scansionando gli import di `bot_telegram.py`, `api_utils.py`, `statistiche.py`). Per usarlo serve cambiare il comando di build su Render in `pip install -r requirements-bot.txt` — operazione del pannello, lato utente. Ripetuto perche' e' la parte che si fraintende: **non rende il bot piu' veloce ne' piu' leggero in RAM**, accorcia il deploy e lo spazio occupato. **Attivato dall'utente lo stesso giorno**, e qui i numeri veri: deploy da 79s, 91s e 76s con il file unico, **68s** con `requirements-bot.txt`. Guadagno reale ma modesto (~10-15%): il tempo di deploy non e' solo `pip install`, e Render ha il profilo di cache disattivato. Al riavvio compare un `telegram.error.Conflict: terminated by other getUpdates request`: e' la vecchia istanza che sta ancora interrogando Telegram mentre parte la nuova (visto nelle metriche: sovrapposizione di pochi secondi), si esaurisce da solo.

**Analisi richiesta dall'utente: si possono avere i risultati LIVE come SofaScore?** Misurato, non ipotizzato.
- **Football-Data piano gratuito: niente minuto, niente eventi.** I campi di una partita sono solo `status`, `score.fullTime`, `score.halfTime`, `lastUpdated`: nessun minuto di gioco, nessun marcatore, nessun cartellino. La pagina prezzi conferma: il gratuito ha "Scores delayed", il live vero costa 12 €/mese, marcatori e cartellini 29 €/mese.
- **Ritardo misurato in diretta** su Groningen-Zwolle (Eredivisie, 18/09): gol al 20' (visto su ESPN alle 18:20 UTC), Football-Data lo mostrava ancora 0-0 alle 18:26:10 e 1-0 alle 18:26:55. **Ritardo di circa 5-6 minuti.**
- **Fonte alternativa**: l'endpoint pubblico di ESPN (`site.api.espn.com/.../soccer/ita.1/scoreboard`) dà minuto, punteggio live ed eventi (gol con marcatore) gratis, ma e' **non documentato e non ufficiale**: puo' cambiare o essere bloccato senza preavviso. Utilizzabile al massimo come fonte "best effort" con fallback, mai per dati che contano.
- **Il sito regge il carico?** Sì, con due vincoli. `st.cache_data` e' **condiviso fra tutti i visitatori** (documentazione Streamlit), quindi le chiamate all'API dipendono dalla frequenza di aggiornamento, **non** da quante persone sono collegate: con cache di 60s si resta a 1 chiamata/minuto contro un limite di 10 (condiviso col bot). Memoria della dashboard misurata: **311 MB** dopo un caricamento completo, dentro i limiti di Community Cloud (690 MB - 2,7 GB). Il vincolo vero e' la CPU: l'allocazione parte da **0,078 core**, cioe' ~4,7s di CPU al minuto, mentre un rerun a caldo costa 0,15s in locale. Con 16 visitatori e aggiornamento ogni 30s si arriverebbe a sfiorare il tetto; con `st.fragment(run_every=60)` sul solo pannello live si resta molto sotto.
- **Conclusione proposta**: non replicare SofaScore (con il piano gratuito non e' possibile, e con 29 €/mese si otterrebbe comunque una copia peggiore). Il valore nostro e' **tradurre i risultati in punti e schedine in tempo reale** — chi sta vincendo la giornata, quali schedine sono ancora vive — cosa che nessun sito di risultati puo' fare. Resta valida la regola del progetto: **i punti ufficiali li scrive solo il bot**, il sito mostrerebbe una stima provvisoria dichiarata come tale, con l'ora dell'ultimo aggiornamento.

### 16/09/2026 — Sessione 21 (Coppa: tabellone con i nomi, dalla classifica attuale)

**Il tabellone della Coppa non nascondeva nomi veri.** I "nomi sfocati" erano barre di caratteri pieni scritte a mano nel codice, e gli accoppiamenti non esistevano da nessuna parte (criterio ancora "da decidere" nel TODO). Togliere la sfocatura non bastava: serviva una regola. Scelta dell'utente, fra tre proposte: **tabellone provvisorio dalla classifica attuale**, 1° contro 16°, 2° contro 15° e così via, aggiornato a ogni giornata finché la Coppa non parte. Scartati "solo i 16 partecipanti, accoppiamenti da sorteggiare" e "coppie vicine (1°-2°, 3°-4°)".
- **Schema classico dei tornei a 16** (`ORDINE_TABELLONE_16` in `statistiche.py`): 1-16, 8-9, 5-12, 4-13 nella prima metà, 6-11, 3-14, 7-10, 2-15 nella seconda. I primi due si incontrano solo in finale, 1° e 4° al massimo in semifinale.
- **Stesso elenco della scheda Classifica** (`df_classifica`, già ordinata con lo spareggio sui pronostici vinti e senza ritirati): la posizione accanto al nome nel tabellone coincide con quella che i giocatori vedono in classifica. PULIZZER (ritirato) è fuori, SIRACUSA dentro.
- `tabellone_ottavi()` restituisce None se i partecipanti non sono esattamente 16: il tabellone è fatto per 16 e non si indovina chi escludere o ripescare. In quel caso la scheda mostra "Da definire" e un avviso.
- Quarti, semifinali e finale mostrano "Vincente ottavo 1", "Vincente quarto 1"... Nomi passati da `html.escape`. Il riquadro "Il sorteggio" è diventato "Gli accoppiamenti", con la regola spiegata ai giocatori.
- 5 test nuovi in `tests/test_statistiche.py`, fra cui la classifica vera del 16/09 (PAOLO–NICO, VILLARI–MICHELE).
- Tocca `statistiche.py`: dopo il push serve **"Reboot app"** su Streamlit Cloud (vedi Sessione 20).

**Seconda richiesta, nella stessa sessione: calendario della Coppa e passaggi di turno** (dashboard 2.11.0). L'utente ha confermato che la Coppa si gioca sulle **ultime 4 giornate** di Serie A (38): ottavi alla 35ª, quarti alla 36ª, semifinali alla 37ª, finale alla 38ª (costanti `TURNI_COPPA`, `PRIMA_GIORNATA_COPPA`, `ULTIMA_GIORNATA_TABELLONE` in `statistiche.py`).
- **Tabellone fisso dalla 34ª**: `classifica_per_coppa()` somma solo i punti delle giornate 1–34, e lo spareggio sui pronostici vinti conta solo le stesse giornate. Fino alla 34ª coincide con la scheda Classifica (test sui dati veri del 16/09); dalla 35ª i punti nuovi non spostano più nessuno. La scheda passa da "provvisorio" a "definitivo" appena in Giocate compare una giornata dalla 35ª in poi.
- **Passaggi di turno automatici** (`turni_coppa()`), con la regola già scritta nella scheda: passa chi fa più punti nella giornata del turno. A parità passa chi era più in alto nella classifica del tabellone: nella pratica coincide con "più in alto in classifica generale", perché due giocatori pari nella giornata non cambiano ordine fra loro. Durante il turno la sfida mostra i punti che maturano (colonna "Giornata N" della Classifica; cella vuota = nessun punto ancora, diverso da 0).
- **Nessun vincente a giornata aperta**: `giornate_concluse()` considera conclusa una giornata solo se tutte le sue righe in Giocate sono VINTA, PERSA o ANNULLATA. Basta una riga in corso, rinviata, da verificare o senza esito per non dichiarare niente: i punti potrebbero ancora cambiare. Stessa prudenza di "mai vincere per default". A giornata conclusa, chi non ha punti ne ha fatti 0.
- Vincitori evidenziati in verde, eliminati in trasparenza, campione sotto il trofeo. Ogni colonna mostra la giornata del turno.
- 15 test nuovi in `tests/test_statistiche.py`. Verificato sulla dashboard vera con i dati di oggi (tabellone provvisorio, nessun turno giocato); la parte con i risultati è coperta dai test e da una **simulazione**: `app.py` eseguito per intero con `streamlit.testing.v1.AppTest`, sostituendo solo `punti_per_giornata` e `giornate_concluse` con dati finti (ottavi conclusi, quarti in corso), poi l'HTML del tabellone iniettato nella dashboard vera per vederlo con i suoi stili. Risultato atteso e ottenuto: NICO (16°) elimina PAOLO 14-10, DARIO e MARIO pari a 10 → passa DARIO (8°), quarti con i punti ma senza vincitore. Nota: il pannello del browser mostra copie non aggiornate dei file HTML locali, per questo la verifica è stata fatta iniettando l'HTML nella pagina vera. Corretto anche il trofeo, che la colonna della finale spingeva in fondo: ora sta in un blocco unico con la sfida.

### 16/09/2026 — Sessione 20 (Cambio giocatore: Pulizzer sostituito da Siracusa)

**Siracusa prende il posto di Pulizzer, storico compreso.** Il bot e la dashboard identificano un giocatore solo dal nome (in maiuscolo nella colonna `Giocatore` di Giocate e nella colonna A di Classifica), quindi è bastato rinominare le celle perché punti e schedine passassero a Siracusa, senza toccare altro.
- `bot_telegram.py`: `GIOCATORI` ora contiene `siracusa` al posto di `pulizzer` (ordine alfabetico: cambia di un posto la tastiera di scelta giocatore).
- Google Sheets: `findReplace` con `matchEntireCell` su tutti i fogli → 41 celle (40 in Giocate, 1 in Classifica), nessuna in Cassa. Verificato con un confronto cella per cella contro un backup preso subito prima: cambiate solo quelle 41 celle. Classifica di Siracusa: 90 punti, invariati.
- Dry-run su G.1–3: 960 celle, 0 differenze.
- Il file locale `giocate_completate.txt` (fuori da git, non usato da nessuno script) cita ancora il vecchio nome: è un residuo del vecchio flusso WhatsApp.

**Seconda richiesta, nella stessa sessione: Pulizzer resta in classifica come ritirato** (dashboard 2.9.0). In Classifica c'è una riga in più, `PULIZZER (RITIRATO)`: una copia congelata della riga di Siracusa al momento del cambio (90 punti). Giocate resta tutto a nome SIRACUSA, perché le schedine passate sono ormai sue: le statistiche della dashboard calcolate da Giocate valgono per lui.
- **Il ritiro sta nel nome, non in una riga vuota nel foglio.** `esegui_calcolo_risultati` riscrive l'intera Classifica e costruisce la mappa dei nomi con `r[0]`: una riga vuota (che l'API restituisce come `[]`) lo farebbe andare in errore. Con il suffisso, il nome non coincide con nessun giocatore di Giocate, quindi il bot non tocca mai quella riga. Invariante bloccato in `TestInvariantiRitirati` (`tests/test_invarianti.py`), anche nel caso in cui il nome senza suffisso coincida con un giocatore attivo.
- `statistiche.py`: `SUFFISSO_RITIRATO`, `e_ritirato()`, `nome_senza_ritiro()`, usate da entrambe le parti.
- `app.py`: i ritirati escono da podio, posizioni, frecce di tendenza e "Giornata da incorniciare". In Classifica completa compaiono in fondo, dopo una riga "—", con posizione "Ritirato"; nello storico per giornata come "PULIZZER (ritirato)". Verificato sulla dashboard vera.
- Riepilogo WhatsApp: i ritirati vanno in fondo dopo una riga `———`, con 🚪 e senza medaglia.
- Per ritirare un giocatore in futuro: rinominare le sue celle in Giocate e Classifica con il nome del sostituto, aggiornare `GIOCATORI`, aggiungere in fondo a Classifica la copia della riga con il suffisso ` (RITIRATO)` e registrare la coppia in `SOSTITUTI_DEI_RITIRATI` (`statistiche.py`).

**ImportError sul sito dopo il deploy della 2.9.0.** Il codice su GitHub era corretto: Streamlit Cloud aveva rieseguito il nuovo `app.py` tenendo in memoria il vecchio `statistiche.py`, che non aveva ancora le funzioni importate. Risolto con "Reboot app". Regola aggiunta a `CLAUDE.md`.

**Pulizzer anche nella tabella completa delle Statistiche** (dashboard 2.9.1). Le sue schedine in Giocate sono ormai a nome Siracusa, quindi la riga "PULIZZER (ritirato)" si calcola sulle schedine di Siracusa fino all'ultima giornata con punti nella riga congelata della Classifica (oggi la 4). Da quella dopo in poi le statistiche sono solo di Siracusa. Nuove funzioni pure `ultima_giornata_con_punti()` e `righe_del_ritirato()` (confronto per numero di giornata, mai per sottostringa), con test. Il ritirato resta fuori dai premi "I protagonisti". Verificato sulla dashboard vera.

### 14/09/2026 — Sessione 19 (Timer dall'ultima schedina vinta, righe del Confronto Giocate)

**Confronto Giocate: righe invisibili nella colonna partite.** Il bordo delle celle lo disegna lo Styler di Pandas, che però tocca solo le celle dati (`td`). La colonna con i nomi delle partite è l'**indice** della pivot, e Pandas la rende come celle `th`: nessuno stile la raggiungeva. Aggiunta una regola CSS `.confronto-scroll th` con lo stesso bordo delle celle (vale anche per l'intestazione con i nomi dei giocatori).

**Trappola trovata verificando sulla dashboard vera, non su una copia: DOMPurify scarta un intero blocco `style` se il suo testo contiene qualcosa che somiglia a un tag.** La prima versione della correzione era stata verificata su un HTML ricostruito a parte, dove funzionava. Sulla dashboard vera il bordo risultava ancora `0px none`: nella pagina non c'era **nessuna** delle regole di `.confronto-scroll`. `st.html` passa l'HTML da DOMPurify (configurazione letta nel frontend installato: `USE_PROFILES: html`, `FORCE_BODY: true`), che elimina un elemento il cui testo contiene una parentesi angolare seguita da lettera o barra. Il commento CSS aggiunto con la correzione citava letteralmente i tag delle celle, e così è sparito l'intero blocco: non solo il nuovo bordo, ma anche la **colonna partite fissa** durante lo scorrimento orizzontale, che prima funzionava. Riscritto il commento senza parentesi angolari; controllati tutti gli altri blocchi `style` passati a `st.html` (nessuno a rischio). Una prima ipotesi ("uno `style` in apertura viene scartato") era sbagliata ed è stata esclusa misurando: lo `style` dello Styler, nella stessa posizione, sopravviveva. Regola aggiunta a `CLAUDE.md`. Lezione: la verifica su una copia isolata non vale come verifica sulla pagina vera, perché la copia saltava proprio il passaggio (la sanificazione) che rompeva tutto.

**Nuova statistica: "Tempo passato dall'ultima schedina vinta"** (`app.py` 2.8.0) — un conteggio in settimane, giorni, ore, minuti e secondi che scorre nel browser e si azzera alla schedina vinta successiva.
- **Il problema vero non era il timer, ma il momento di partenza: i fogli non hanno una colonna data.** Chi ha vinto e in quale giornata lo dice `Cassa` (la riga "X chiude la schedina!", scritta dal bot solo dopo tutti i controlli: niente righe perse, in corso, rinviate o da verificare). La dashboard non ricalcola da sola la chiusura, per non dichiarare vinta una schedina che il bot non ha chiuso. Il **momento** si stima come inizio dell'ultima partita di quella schedina (orario da Football-Data) **+ 2 ore**. Se anche una sola partita della schedina non ha un orario noto, il timer non viene mostrato: proprio quella potrebbe essere l'ultima, e un tempo sbagliato è il tipo di errore che nessuno nota.
- **Logica pura in un modulo nuovo, `statistiche.py`**, con 14 test in `tests/test_statistiche.py`: `app.py` esegue Streamlit al momento dell'import e non si può testare. La giornata si confronta per **numero** (`numero_giornata`), mai per sottostringa (vedi Sessione 13), e "Giornata 10" viene correttamente dopo "Giornata 9".
- **Verificato sui dati veri**: l'unica schedina chiusa finora è PAOLO in Giornata 1; tutte e 10 le sue partite riconosciute, ultima Roma-Fiorentina lunedì 24/08 alle 20:45, quindi timer dalle 22:45 del 24/08.
- **Trappole di `st.iframe` trovate misurando nel browser** (serve l'iframe: `st.html` non esegue JavaScript): `height="content"` non ha effetto e l'iframe resta ai 150px di default del browser; ridimensionare l'iframe via JavaScript non basta, perché il contenitore di Streamlit resta all'altezza passata in Python (spazio vuoto sotto i riquadri da telefono). Soluzione deterministica: riquadri ad **altezza fissa, identica da desktop e da telefono** (`ALTEZZA_TIMER_PX`), passata anche a `st.iframe`. L'iframe non eredita il tema: il colore del testo viene letto dalla dashboard **a ogni secondo**, perché letto una volta sola restava chiaro su fondo chiaro dopo un cambio di tema a pagina aperta (visto nel browser).
**Nuova statistica: "Per un soffio"** — tabella delle schedine perse per un solo evento: giocatore, giornata, partita, pronostico e quota dell'evento sbagliato. Conta solo una schedina **già decisa del tutto**: esattamente una riga PERSA, tutte le altre VINTA o ANNULLATA (le annullate non contano né a favore né contro), almeno una vinta. Basta una riga in corso, rinviata o da verificare per escluderla, altrimenti una schedina ancora aperta comparirebbe come "persa per un soffio" e potrebbe bruciarsi alla partita dopo. Logica in `statistiche.py` (`schedine_perse_per_un_soffio`), 7 test. Sui dati veri al 14/09 c'è un solo caso: VINCENZO, Giornata 3, Fiorentina - Torino, X a quota 3,2. Il timer resta di proposito solo nelle Statistiche, non in prima pagina: vederlo appena si apre il sito potrebbe infastidire.

**Confronto Giocate: colonna "Scelta del gruppo"**, l'ultima, dopo tutti i giocatori: per ogni partita il pronostico più giocato e da quanti ("1 · 5 su 7"), con le parità mostrate entrambe ("1 / X · 3 su 7") e "Tutti diversi" se nessuno coincide. Ogni giocatore conta una volta per pronostico; conta solo il pronostico identico (`1+OVER_2.5` non vale come `1`). Scartata, su scelta dell'utente, la variante con un contorno sulle celle di chi ha seguito il gruppo: le celle sono già colorate per esito, e da telefono avrebbe fatto confusione. La colonna va aggiunta **dopo** la riga delle vincite potenziali, che è costruita sulle colonne dei giocatori: prima, in fondo alla colonna sarebbe comparso "0,00 €". Logica in `statistiche.py` (`scelta_del_gruppo`), 5 test. Verificato sulla dashboard vera da desktop e da telefono (375x812, tema scuro): colonna in fondo, riga delle vincite vuota, nessuno scorrimento laterale della pagina.

**Test**: 26 nuovi test in `tests/test_statistiche.py`, totale progetto **353**, tutti verdi. Il calcolo dei risultati del bot non è stato toccato, quindi il dry-run di non-regressione non era necessario.

- `scarica_risultati_api` restituisce ora anche l'orario UTC grezzo (`"utc"`): il campo `"data"` è solo testo da mostrare e non contiene l'anno.

### 09/09/2026 — Sessione 18 (La correzione sulla memoria ha funzionato: i numeri di Render)

**La verifica in sospeso dalla Sessione 17.** La correzione (`libera_memoria_al_sistema_operativo()`, pubblicata il 04/09) era stata dichiarata "non verificabile in locale": `malloc_trim` esiste solo su glibc/Linux, e la prova poteva arrivare solo dalla produzione. È arrivata, grazie al server MCP di Render appena disponibile — metriche e log letti direttamente, senza doverli far copiare all'utente.

**Prima della correzione** (27/08 → 03/09): **8 mail** "exceeded its memory limit" in 8 giorni. Le metriche mostrano il profilo tipico del problema: la memoria **saliva in modo monotono** fino a 490–533 MB, il processo veniva ucciso, ripartiva, e ricominciava a salire. Non scendeva **mai** se non per un riavvio.

**Dopo la correzione** (04/09 17:00 → 09/09 12:00):
- **Zero mail di allarme in 5 giorni** (prima ne arrivava circa una al giorno).
- **Zero riavvii**: la stessa istanza (`9jtnq`) è viva ininterrottamente da 5 giorni. Prima nessuna istanza superava le ~24 ore.
- La memoria ora **oscilla e scende da sola**: 320 MB alle 15:30 dell'08/09, 222 MB alle 18:30 — un centinaio di MB restituiti al sistema operativo senza alcun riavvio. È esattamente ciò che `malloc_trim` doveva fare.
- Il picco si è **stabilizzato a 409–414 MB** invece di continuare a salire verso il limite.

**Sfumatura sulla causa, ora che ci sono i dati.** Cinque delle otto mail sono arrivate a orari che coincidono al secondo con i job schedulati (21:00 UTC = 23:00 CEST, 18:30 UTC = 20:30 CEST). In Sessione 15 questa coincidenza era stata ipotizzata e poi archiviata come "mai supportata da un numero"; i numeri ora ci sono, ma il quadro completo è più preciso di entrambe le ipotesi precedenti: **la causa di fondo era la crescita continua** (memoria non restituita all'OS dalle arene dei thread), **il job schedulato era solo la goccia** che di volta in volta faceva traboccare un vaso già pieno. Ecco perché intervenire sulla crescita ha risolto, mentre nè ottimizzare le foto nè spostare l'orario del job avrebbero funzionato.

**Buco nella strumentazione, trovato cercando la prova.** La riga di log `... -> ... MB dopo il rilascio` non compariva **mai** nei log di produzione: era stata messa solo in `analizza_schedine_multiple` (una schedina si carica una volta a giornata), non in `esegui_calcolo_risultati` (che gira più volte al giorno). Corretto: ora il punto più frequente è quello strumentato, e la prossima verifica non richiederà l'accesso alle metriche.

**Nuovo strumento nel repo: `scripts/dry_run_non_regressione.py`.** Il dry-run contro i dati di produzione veniva riscritto a mano in una cartella temporanea a ogni sessione, e ogni volta andava perso (in questa sessione lo scratchpad era di nuovo vuoto). Ora è uno script del progetto: legge i dati veri, ricalcola le giornate scelte, intercetta **ogni** scrittura senza eseguirla e confronta cella per cella. Esce con codice 1 se trova differenze, quindi è usabile anche in un controllo automatico. Verificato: 960 celle su 3 giornate, 0 differenze.

### 04/09/2026 — Sessione 17 (489 MB su 512: non erano le foto)

**Sintomo**: `/diagnostica` (appena introdotto in Sessione 16) ha misurato **489 MB su 512** subito dopo il caricamento di una schedina — 95% del limite, un solo picco dal disastro.

**La spiegazione della Sessione 16 non regge fino in fondo**: il calcolo dei "46,7 MB per foto" era su un file 4032x3024 **non compresso**. Verificato il codice: l'unico handler registrato per ricevere le foto è `filters.PHOTO`, non `filters.Document` — significa che **Telegram comprime sempre le foto a ~1280px prima di consegnarle al bot**, il caso "file grezzo" della Sessione 16 semplicemente non si presenta mai nell'uso reale. Tre foto reali costano una frazione di quei 140 MB stimati, non abbastanza per spiegare 489.

**Il sospetto vero**: comportamento noto di Python su Linux (glibc). Quando un thread libera memoria, l'interprete non la restituisce sempre al sistema operativo — la tiene riservata nell'arena di quel thread per riusarla. Il bot passa **ogni** operazione pesante da `asyncio.to_thread` (lettura foto, calcolo risultati, chiamate API): ogni thread che ha fatto un lavoro grosso può restare con memoria "intrappolata" nella propria arena anche a oggetto Python già liberato — senza che sia un leak vero, e senza che `gc.collect()` da solo la riporti indietro (ripulisce i cicli di riferimento, non tocca l'allocatore sottostante).

**Correzione — `libera_memoria_al_sistema_operativo()`**: `gc.collect()` seguito da `malloc_trim(0)`, la chiamata di glibc che chiede esplicitamente all'OS di riprendersi la memoria libera in cima alle arene. Richiamata in due punti, subito dopo `del` sugli oggetti grandi appena diventati inutili:
- `analizza_schedine_multiple`, dopo aver ottenuto la risposta da Gemini (le immagini decodificate non servono più).
- `esegui_calcolo_risultati`, dopo aver finito di scrivere su Sheets (le righe di Giocate/Classifica lette non servono più).

Entrambi i punti loggano memoria **prima e dopo** il rilascio: la correzione si autoverifica nei log di produzione, invece di restare una teoria. Non testabile fino in fondo in locale — `malloc_trim` è una funzione di glibc, assente su macOS (dove girano lo sviluppo e i test): lì fallisce silenziosamente per costruzione, ed è il comportamento corretto.

**Onestà sui limiti**: non c'è la controprova su Render che il numero scenda davvero. La prossima volta che il bot elabora una schedina in produzione, la riga di log `Analisi schedina completata: memoria X MB -> Y MB dopo il rilascio` dice se l'ipotesi era giusta. Se Y resta vicino a X, il sospetto era sbagliato e si torna a guardare altrove — con un dato in mano, non un'altra ipotesi.

**Verifiche**: 323 test verdi; dry-run di non-regressione su dati di produzione (352 celle, 0 differenze); percorso reale (`analizza_schedine_multiple` con foto e chiamata Gemini vera) eseguito end-to-end con il log visibile.

**`/archiviastagione` — da un tap a un codice digitato.** Analizzando cosa servirebbe per un secondo admin (vedi TODO "Multi-admin"), l'utente ha fatto notare che l'unica operazione del progetto che cancella dati era protetta da un solo bottone "Sì" — già con backup automatico e testo esplicito, ma comunque un tap distratto di distanza dallo svuotare i fogli di lavoro. La conferma ora richiede di **digitare un codice a 6 cifre generato al momento** e mostrato solo in quel messaggio: non è sicurezza contro un attaccante (bisogna già essere admin per arrivarci), è un freno contro il tap a vuoto — costringe a fermarsi e leggere. Un codice sbagliato non fa uscire dalla conversazione (si può ritentare o `/cancel`), e `/cancel` ora ripulisce anche lo stato dell'archiviazione in sospeso, che prima restava appeso in `user_data`. 5 nuovi test in `tests/test_archivio_stagione.py` (totale progetto: **327**).

### 04/09/2026 — Sessione 16 (Memoria: l'ipotesi era sbagliata, la misura l'ha smentita)

**L'ipotesi da verificare** (da Sessione 15): "la memoria cresce con l'accumularsi delle giornate, prima o poi Render ucciderà il bot". Sembrava solidissima: tre funzioni rileggono tutto `Giocate` a ogni chiamata, e le righe crescono di 160 a giornata.

**La misura l'ha demolita in due minuti**:

| cosa | costo reale in memoria |
|---|---|
| una **stagione intera** di Giocate (6080 righe) | **1,6 MB** |
| **una sola foto** 4032x3024 al momento della decodifica | **46,7 MB** |
| la stessa foto con `draft()` | **~0 MB** |

Una singola foto di schedina costa **quasi 30 volte** tutti i dati di un campionato. Tre foto caricate insieme fanno ~140 MB di picco su un piano da 512 — mentre l'intero storico delle giocate, quello che temevamo, ne occupa meno di due. La direzione in cui stavamo per lavorare era quella sbagliata.

**Cosa è stato fatto, di conseguenza**:
- **`draft()` nella lettura delle foto**: dice al decoder JPEG di produrre già l'immagine ridotta invece di decodificarla a piena risoluzione per poi rimpicciolirla. È il cambio con il rapporto beneficio/rischio più alto dell'intera sessione: due righe, ~47 MB di picco risparmiati per foto.
- **NON è stato fatto** il refactor "leggi solo le righe della giornata": avrebbe richiesto di toccare la scrittura per indice di riga in `esegui_calcolo_risultati` — la stessa area del bug che in Sessione 13 riscrisse 13 giornate — per guadagnare 1,6 MB. Rischio alto, beneficio misurato irrilevante.
- **Strumentazione**: `memoria_mb()` (attuale, da `/proc/self/status`) e `memoria_picco_mb()` (massimo storico, da `getrusage`) loggate all'analisi schedina e al calcolo risultati. Distinguerle è essenziale: `ru_maxrss` non scende **mai**, quindi da sola farebbe sembrare critico un bot in salute.
- **Controllo anomalie da 2h a 4h**: era il più frequente dei lavori che rileggono tutto Giocate (12 volte al giorno), ed è un avviso preventivo che non serve al minuto.

**Comando `/diagnostica`** — nato dal dolore delle Sessioni 14-15, dove per scoprire che un modello metteva 96s a rispondere è servito scrivere script in locale con la chiave API. Controlla in un colpo solo: memoria (attuale e picco), ultimo ping keep-alive, Google Sheets (righe e latenza), Football-Data (giornata e latenza), e ogni modello della catena IA con i tempi reali.
> **Ha mentito al primo test, ed è stato corretto prima di pubblicarlo.** Con la soglia a 10s (il minimo consentito dall'API) bocciava tutti e quattro i modelli — mentre in realtà tre rispondevano in 2,6s, 8,7s e 15,6s. Soglia portata a 30s, oltre la peggiore latenza valida osservata, e prove eseguite **in parallelo** (caso peggiore 30s invece di due minuti). Una diagnostica che grida al lupo è peggio di nessuna diagnostica.

**Altre due migliorie richieste**:
- **"L'IA ha faticato" nel riepilogo**: se ha risposto un modello di riserva, o se la lettura ha superato i 30s, ora te lo dice nel messaggio invece di lasciarlo solo nei log di Render. È il primo segnale che i modelli stanno peggiorando.
- **Auto update che non si ripete**: il ricalcolo avviene sempre (è quello che aggiorna Sheets), ma il messaggio parte solo se è cambiato qualcosa rispetto all'ultimo inviato. Un messaggio identico ogni sera smette di essere letto, e quando poi cambia davvero non lo noti più.

**Dashboard più usabile da telefono** (`app.py` 2.7.1) — verificata nel browser a 375x812, non a occhio. Streamlit impila le colonne sotto i ~640px ma **non riduce i caratteri**: le tre metriche del Fondo Cassa diventavano una colonna di riquadri altissimi. Una media query `max-width: 640px` riduce metriche, titoli, margini laterali, schede e tabelle. Misurato disattivando e riattivando la regola sullo stesso viewport: la scheda Classifica passa da **2105px a 1925px** (-180px, -9%), e soprattutto podio completo e inizio classifica ora entrano in una sola schermata. Desktop verificato invariato (metriche di nuovo a 31,5px, margini a 70px).

**Rimosso `RISULTATI_MANUALI`** da `app.py`: verificato in diretta sull'API che tutte e quattro le partite ora risultano `FINISHED` con risultati **identici** a quelli scritti a mano. Toppa nata in Sessione 6, rimossa a rischio zero.

**Verifiche**: 318 test verdi; dry-run di non-regressione su dati di produzione (640 celle confrontate, **0 differenze**); `/diagnostica` eseguito per davvero contro Sheets, Football-Data e Gemini reali.

**Lezione**: l'ipotesi sulla memoria era mia, era plausibile e l'utente l'aveva fatta propria come priorità numero uno. Bastavano due minuti di misura per scoprire che il bersaglio era un altro. Prima di ottimizzare, misurare — anche quando la spiegazione "ha senso".

### 02/09/2026 — Sessione 15 (Caricamento schedina bloccato: Markdown e Gemini 503)

**Sintomo**: impossibile caricare le schedine di Giornata 3. Due errori diversi, entrambi mostrati come *"❌ Errore durante l'elaborazione IA"*:
1. `Can't parse entities: can't find end of the entity starting at byte offset 522`
2. `503 UNAVAILABLE ... This model is currently experiencing high demand` (due tentativi di fila)

**Causa 1 — non era l'IA, era la formattazione.** Il prompt di `analizza_schedine_multiple` impone all'IA di restituire pronostici normalizzati come `OVER_2.5`, `UNDER_2.5`, `1+OVER_2.5`: **contengono underscore per costruzione**. Il riepilogo veniva inviato con `parse_mode="Markdown"`, dove l'underscore apre il corsivo. Con un numero **dispari** di underscore nel messaggio, Telegram non trova la chiusura e **rifiuta l'intero messaggio**. Ricostruendo un riepilogo realistico (10 eventi secondo `LIMITI_SCHEDINA`, 3 pronostici con underscore) si ottengono **520 byte** con l'ultimo underscore spaiato in coda — l'errore reale indicava il byte 522. Riscontro quantitativo, non solo plausibile.
> Il danno vero: la lettura IA era **corretta**, ma il `try` di `esegui_conferma` avvolgeva anche l'invio, quindi il fallimento di formattazione veniva etichettato come errore dell'IA e `pulisci_dati()` buttava via il lavoro, costringendo a ricaricare le foto.

**Causa 2 — Gemini senza retry, e poi: il retry non bastava.** `client.models.generate_content` era l'**unica** chiamata esterna del progetto rimasta senza retry (Football-Data ha `richiedi_con_retry()`, Sheets ha `num_retries=3`). Prima correzione: 3 tentativi con backoff 2s/4s. **Non ha funzionato** — l'errore si è ripresentato identico al primo caricamento successivo.

**Perché non bastava** (misurato interrogando l'API con la chiave del progetto, non ipotizzato): `gemini-3.6-flash` non era *giù*, era **saturo in modo cronico** — ha risposto a un banale "dì solo OK" in **96 secondi**. Riprovare lo stesso modello 3 volte in 6 secondi non poteva servire a niente: la congestione dura minuti, non secondi. Misure sullo stesso identico carico (immagine + JSON):

| modello | esito |
|---|---|
| `gemini-3.8-flash` | 503 UNAVAILABLE (il più recente, sempre saturo) |
| `gemini-3.7-flash` | 38s |
| `gemini-3.6-flash` ← era il primario | 96s, oppure 503 |
| `gemini-3.5-flash` | 18s sulla schedina completa, **10/10 pronostici corretti** |
| `gemini-flash-latest` | 2s in un test, **503 dieci minuti dopo** |

Il dato decisivo è l'ultima riga: **la congestione si sposta da un modello all'altro nel giro di minuti**. Nessun singolo modello è affidabile da solo, quindi la soluzione non era cambiare modello ma avere una **catena di riserve**.

**Correzione definitiva**:
- **`chiama_gemini_con_fallback()`** su `MODELLI_GEMINI` (3.5-flash → flash-latest → 3.7-flash → 3.6-flash), con tre comportamenti distinti: errore transitorio (503/429/500/timeout) → riprova, poi cambia modello; modello ritirato (404, come `gemini-2.5-flash` che è già "no longer available") → passa oltre subito senza sprecare tentativi; errore definitivo (chiave non valida) → rilancia subito invece di far aspettare l'admin per 4 modelli.
- **Timeout di 60s per richiesta** (`http_options`): senza tetto, un modello congestionato tiene il bot occupato per 96s mentre l'admin fissa "L'IA sta analizzando le foto...". Il minimo accettato dall'API è 10s.
- **Eccezione dedicata `GeminiSovraccarico`**: se tutta la catena è satura, l'admin riceve *"Gemini è sovraccarico, non è un problema del bot né delle tue foto, riprova tra qualche minuto"* invece del JSON grezzo del 503.
- **Verifica di qualità prima del cambio di modello**: `gemini-3.5-flash` è stato scelto dopo averlo testato con il **prompt reale** su una schedina sintetica a 10 eventi contenente le insidie note (`U 2.5`, `Entrambe segnano: Sì`, `GG`, `1 + Over 2.5`): 10/10 pronostici normalizzati correttamente, vincita letta giusta. Poi verifica end-to-end sulla vera `analizza_schedine_multiple`: 15,4s, 10/10. Un modello più veloce ma che legge peggio sarebbe stato un downgrade mascherato da fix.

**Correzioni**:
- **`escape_markdown()`**: neutralizza `_`, `*`, `` ` ``, `[` in **qualsiasi** testo non scritto da noi (output IA: partita, pronostico, quota, vincita) prima di inserirlo in un messaggio Markdown. Il grassetto scritto da noi continua a funzionare.
- **Fallback in testo semplice**: se Telegram rifiuta comunque la formattazione, il riepilogo viene rimandato senza `parse_mode` invece di distruggere una lettura riuscita. Un problema di *visualizzazione* non deve più costare il lavoro dell'IA.
- **`chiama_gemini_con_retry()`**: 3 tentativi con backoff 2s/4s, ma **solo** sugli errori transitori (503/UNAVAILABLE, 429/RESOURCE_EXHAUSTED, 500/INTERNAL). Una chiave sbagliata viene rilanciata subito, senza far aspettare l'admin per un guasto che riprovare non risolve.
- **`import time`** aggiunto: c'era solo l'alias `dt_time` da `datetime`, quindi `time.sleep()` sarebbe esploso con `NameError` al primo retry.
- **42 nuovi test** in `tests/test_robustezza_ia.py` (totale: **304**), incluso il caso reale con numero dispari di underscore e la distinzione tra errore transitorio e definitivo.

**Causa 3 (la più grave) — 0 eventi riconosciuti su una schedina piena.** Dopo le correzioni sopra, la scansione è andata a buon fine ma il bot ha mostrato `0/1, 0/4, 0/2, 0/3`, **con il tasto "Conferma e Salva" attivo**: un clic distratto avrebbe scritto una schedina vuota in Giocate. Non era il modello che leggeva male: il codice pretendeva le chiavi JSON **esatte** (`dati.get("eventi", dati).get("Doppie Chance", [])`), e bastava una forma leggermente diversa per trovare 0 eventi **senza sollevare nessun errore**. Verificato interrogando l'API: lo stesso `gemini-3.5-flash` restituisce le categorie dentro `eventi` in una richiesta e al primo livello in quella successiva — **la forma non è deterministica**, e cambiando modello cambiano anche i nomi delle chiavi.

**Correzione, su tre livelli**:
- **`SCHEMA_SCHEDINA` passato come `response_schema`**: la struttura non è più una gentile concessione del modello, è imposta dall'API. Verificato su più modelli e più giri: forma sempre identica (`['vincita_potenziale', 'eventi']`), 10/10 eventi.
- **`estrai_eventi_per_categoria()`**: difesa in profondità se un modello ignorasse lo schema. Riconosce le categorie a prescindere da maiuscole, spazi e underscore ("Doppia Chance" = "doppie_chance" = "DOPPIE CHANCE"), gestisce sia il wrapper `eventi` sia le categorie al primo livello sia una lista piatta con campo `categoria`, e restituisce **sempre** tutte e quattro le chiavi. Sostituisce i **tre** punti del codice che facevano il lookup fragile (`normalizza_nomi_partite`, `scrivi_su_sheets_con_regole`, `esegui_conferma`).
- **Zero eventi = errore, non risultato**: il bot si ferma, spiega cosa può essere andato storto e **logga il JSON grezzo**. Prima un fallimento silenzioso era indistinguibile da una schedina vuota; ora è diagnosticabile al primo colpo.
- **Timeout non ritentato sullo stesso modello**: un 503 arriva in una frazione di secondo, un timeout ha già bruciato 60s — riprovare lo stesso modello congestionato ne brucerebbe altri 60 (l'utente ha aspettato oltre due minuti).

**Nota su un punto lasciato com'è**: in `esegui_calcolo_risultati` il report include il pronostico non interpretabile racchiuso tra backtick (`` `{pron}` ``), dove in Markdown legacy gli underscore sono letterali — per questo quel percorso non ha mai dato problemi nonostante contenga gli stessi `OVER_2.5`. Resta un punto da ricordare se un giorno quei backtick venissero tolti.

### 01/09/2026 — Sessione 14 (Il bot cadeva e non si rialzava: keep-alive irrobustito)
**Sintomo**: da tre giorni il bot spariva e serviva riavviarlo a mano da Render. Errore mostrato: `Exited with status 137`.

**Cosa NON era** (verificato, non ipotizzato):
- **Non la memoria**: misurata, 96 MB a riposo su 512 disponibili, e 98 MB stabili dopo 300 cicli di ricalcolo con una stagione intera di dati. Nessuna perdita.
- **Non un crash del codice**: i log di Render mostravano `Application is stopping` — lo spegnimento *ordinato* di python-telegram-bot su SIGTERM — senza alcun traceback, con `getUpdates` a 200 OK fino all'ultimo secondo. Era Render a fermarlo.
- **Non il nostro endpoint**: interrogandolo dal vivo risponde 200 OK, 69 byte, 0,25s, senza redirect.

**Causa reale** (emersa dallo screenshot di cron-job.org fornito dall'utente): **tutte** le esecuzioni del pinger fallivano con *"output troppo grande"*. Trovando il servizio già spento, il ping riceveva la pagina d'errore di Render, molto più grande dei nostri 69 byte. Da cui il **circolo vizioso**: servizio giù → ping riceve pagina d'errore → fallisce → non lo risveglia → resta giù per sempre. Ecco perché serviva sempre l'intervento manuale.
> Nota: il salvataggio delle risposte su cron-job.org era **già disattivato**, quindi non è una impostazione regolabile — la pagina d'errore di Render è grande di suo.

**Correzioni**:
- **`task_autoping`**: il bot chiama il proprio indirizzo pubblico (`RENDER_EXTERNAL_URL`, impostata da Render) generando da sé il traffico in entrata che impedisce lo spegnimento. Non resuscita un processo morto, ma toglie il **punto singolo di rottura**: finché il bot è vivo basta che funzioni una delle due fonti, invece di dipendere solo da un servizio esterno.
- **Intervallo di 5 minuti, non 10**: Render spegne dopo 15 minuti di silenzio, quindi con intervallo di 10 minuti **un solo ping perso** crea un buco di 20 minuti e uccide il servizio. A 5 minuti ne sopravvive due consecutivi.
- **Il ping usa `richiedi_con_retry`**: un blip di rete non deve valere come ping perso, perché ogni ping perso avvicina lo spegnimento.
- **Server web esplicitamente multi-thread**: una richiesta lenta non deve impedire di rispondere ai ping successivi.
- **Log dei ping in entrata** con l'intervallo dal precedente: prima la diagnosi richiedeva di dedurre il problema dall'*assenza* di righe nei log. Allarme Telegram abbassato da 30 a 15 minuti, cioè la soglia reale oltre cui Render spegne (a 30 il servizio era già morto da un pezzo).
- Il messaggio di avvio passa da `print()` a `logging`: senza flush restava nel buffer e compariva nei log solo allo spegnimento, facendo sembrare un riavvio che non c'era stato.

**Lezione**: in questa sessione ho sbagliato **due ipotesi** dette con troppa sicurezza (esaurimento delle ore mensili del piano gratuito; intervallo del ping troppo lungo — era già a 10 minuti). In entrambi i casi è stato un dato fornito dall'utente (log di Render, poi screenshot di cron-job.org) a dare la risposta vera. Davanti a un guasto di piattaforma, chiedere i dati grezzi prima di teorizzare.

### 31/08/2026 — Sessione 13 (Revisione Opus: bug critico, invarianti, multi-stagione, Coppa)
Seconda revisione completa con Opus. Ne è uscito **un bug critico con la miccia già accesa**, più quattro lavori richiesti dall'utente.

**🔴 1. La giornata veniva confrontata per SOTTOSTRINGA**
- In 5 punti il bot filtrava le righe con `str(giornata) in str(riga[0])`: cerca `"1"` *dentro* `"Giornata 1"`, ma `"1"` è contenuto anche in **"Giornata 12"**, "Giornata 13", "Giornata 21"… Ricalcolare la Giornata 1 selezionava righe di **13 giornate diverse** (la 2 idem, la 3 ne tocca 12).
- **Danno dimostrato eseguendo la funzione vera**: una riga della Giornata 12 già vinta (2 punti) veniva riscritta a **PERSA con 0 punti**, perché agganciata al risultato della Giornata 1 tramite il fallback sull'ordine invertito — andata e ritorno hanno le stesse due squadre scambiate, quindi il fallback le considera la stessa partita. In più i punti delle righe estranee finivano sommati nella colonna della giornata ricalcolata in Classifica.
- Non se n'erano accorti perché **il problema scatta dalla Giornata 10 in poi** (circa due mesi).
- **Correzione**: nuova `riga_e_della_giornata()` con confronto esatto sul numero, applicata a tutti e 5 i punti.
- **Aggravante correlata corretta**: `ottieni_giornata_corrente()` ripiegava su `1` quando l'API non risponde, ed è usata da 4 job — un singolo errore di rete avrebbe fatto ricalcolare la Giornata 1, cioè 13 giornate. Ora ritorna `None` e tutti i chiamanti saltano il giro.

**🟠 2. Partite rinviate distinte da "in corso"**
- Tutto ciò che non era `FINISHED` diventava IN CORSO, comprese POSTPONED/SUSPENDED/CANCELLED. Ma il riepilogo di fine giornata parte solo quando nessuna riga è IN CORSO: **una partita rinviata lo avrebbe bloccato indefinitamente**.
- Nuovo esito `⏸️ RINVIATA`: 0 punti, non conta come persa, impedisce di dichiarare chiusa la schedina e di pagare la Cassa finché il recupero non è giocato (regolamento: "per i punti si aspetta il recupero"). Il riepilogo ora parte lo stesso segnalando gli eventi in attesa. Badge viola in Schedine Live.

**🟠 3. Test di invariante** (`tests/test_invarianti.py`, 101 test)
- Il bug della sottostringa è passato inosservato pur con 145 test verdi, perché ogni test guardava *un* caso e nessuno chiedeva la *proprietà*: «ricalcolare la giornata N può toccare righe di un'altra giornata?».
- Invarianti coperte: isolamento delle 38 giornate (su una stagione con andata/ritorno invertiti), nessuna giornata riconosce l'etichetta di un'altra (38×38), ogni pronostico valido ha sempre un esito deciso, gli esiti complementari (1/X/2, GOAL/NOGOAL, PARI/DISPARI, OVER/UNDER) ne hanno sempre esattamente uno vincente, le doppie chance vincono esattamente quando vince uno dei due singoli, i punti restano fra 0 e 12, nessuno stato diverso da FINISHED può pagare la Cassa.
- **Validati reintroducendo il bug**: 10 test falliscono subito. Non sono verdi per caso.

**🟡 4. Cassa: saldo ricalcolato invece che ereditato**
- Prima il saldo si leggeva dall'ultima riga e ci si sommava sopra: una correzione manuale (come i 430 € di Paolo, arrotondati sui 427,85 calcolati) o una riga fuori ordine faceva divergere il saldo in silenzio, e ogni movimento successivo ereditava l'errore. Nuova `saldo_cassa()` che somma le entrate: autocorrettiva. Verificato sul foglio vero — vecchio e nuovo metodo danno entrambi 430,00.

**🏆 5. Coppa: tabellone pronto, sfidanti sfocati**
- Il tab non è più un placeholder: tabellone completo (ottavi → quarti → semifinali → finale con trofeo) con i nomi **volutamente sfocati via CSS**, su richiesta dell'utente: la struttura è decisa e visibile, il mistero resta solo su chi incontra chi.
- Formato proposto (da confermare dal creatore del torneo): tutti e 16 i giocatori, ultime 4 giornate, ogni turno è uno scontro diretto su una giornata, parità risolta dalla classifica generale, nessuna schedina extra.

**📚 6. Supporto multi-stagione**
- La Serie A va da agosto a maggio: `etichetta_stagione()` ricava "2026-27" dalla data di inizio riportata dall'API (un input malformato dà `None` invece di un'etichetta plausibile ma sbagliata — debolezza scoperta proprio da un test).
- Nuovo comando **`/archiviastagione`**: manda prima un backup di sicurezza, chiede conferma esplicita, poi duplica Giocate/Classifica/Cassa in fogli `«... 2026-27»` e svuota quelli di lavoro lasciando le intestazioni.
- **Sicurezza dell'operazione** (l'unica che cancella dati): prima duplica *tutti* i fogli, poi **verifica che le copie esistano davvero**, e solo allora cancella. Si rifiuta di partire se un foglio manca o se l'archivio di quella stagione esiste già. Testato anche il caso in cui la duplicazione fallisce: nessuna cancellazione.

**Verifiche**: suite da 145 a **262 test**, tutti verdi. Dry-run su Giornate 1-2 ripetuto dopo *ogni* modifica: 576 celle, 0 differenze ogni volta. Sito verificato dal vivo. Versione app **2.7.0**.

**Idea scartata**: pagina profilo per giocatore (l'utente non l'ha voluta).

### 31/08/2026 — Sessione 12 (Retry mancante su Google Sheets: l'utente ha beccato l'errore in flagrante)
L'utente ha catturato uno screenshot con l'errore in diretta: `HttpError 503 ... "The service is currently unavailable."` sulla `batchGet` di Google Sheets in `app.py`. A differenza degli episodi precedenti (dove i log non bastavano a essere certi della causa), qui il messaggio è inequivocabile: è un **503 di Google Sheets stesso**, non un blip generico di piattaforma.

**Causa della lacuna**: il retry con backoff aggiunto in Sessione 10 (`api_utils.richiedi_con_retry`) copre solo le chiamate a Football-Data.org via `requests.get()`. Le chiamate a Google Sheets passano da un client completamente diverso (`googleapiclient`), che non transita mai da quella funzione — quindi restavano scoperte, ed è bastato un 503 per far fallire il caricamento dell'intera pagina.

**Correzione**: `googleapiclient` ha un meccanismo di retry integrato apposta per errori 5xx, semplicemente non lo stavamo usando — basta passare `num_retries=N` a `.execute()` (retry con backoff esponenziale e jitter, gestito internamente dalla libreria). Aggiunto `num_retries=3` a **tutte** le chiamate `.execute()`: 1 in `app.py`, 16 in `bot_telegram.py`.

**Verifiche**: aggiornati i mock nei test (accettano ora `**kwargs` su `execute()`, dato che il codice reale ora passa `num_retries`) — 145 test ancora verdi. Dry-run completo su Giornate 1-2 rifatto: 576 celle, 0 differenze. Sito e bot ricontrollati dal vivo dopo la modifica.

**Nota per il futuro**: se un'altra chiamata a Sheets viene aggiunta in seguito, ricordarsi `num_retries=3` — vedi anche la regola aggiunta in `CLAUDE.md`.

### 31/08/2026 — Sessione 11 (Frontend: frecce di tendenza, riepilogo automatico per WhatsApp, skeleton di caricamento)
Su richiesta dell'utente, tre migliorie frontend/UX dopo il giro sulla robustezza backend. Prima di proporre altre idee ho fatto una ricerca web su cosa permette Streamlit 2026 a livello grafico e cosa fanno bene le app di leghe fantasy — da lì sono nate le proposte poi accettate/scartate sotto.

**1) Frecce di tendenza in classifica** (`app.py`)
- Nuova colonna "Tend." nella Classifica completa: 🟢▲N / 🔴▼N / ⚪– per il cambio di posizione rispetto alla giornata precedente. Calcolata dai dati già in `Classifica` (nessuna chiamata API in più). Verificato a mano contro i dati reali (4 giocatori, incluso il caso estremo Michele -11 posizioni) — tutti corretti. Testati i casi limite (una sola giornata, classifica vuota): nessun crash.

**2) Riepilogo automatico di fine giornata, pronto per WhatsApp** (`bot_telegram.py`)
- Ogni mattina alle 09:15 il bot controlla se la giornata corrente è completamente conclusa (nessuna riga IN CORSO in `Giocate` — si basa sui nostri dati già protetti dall'anti-regressione, non su una nuova chiamata a Football-Data che potrebbe essere di nuovo bloccata) e, se non l'ha già mandato, invia all'admin il riepilogo: classifica ordinata con punti guadagnati in giornata, chi ha chiuso la schedina, saldo Cassa.
- **Dettaglio pensato apposta**: il messaggio usa `*grassetto*` con un solo asterisco (sintassi di WhatsApp) ed è inviato su Telegram **senza** `parse_mode`, così gli asterischi restano testo letterale invece di essere "consumati" dal rendering di Telegram — copiato e incollato su WhatsApp, il grassetto funziona lì.
- Nuovo comando **`/riepilogo`** per forzarlo a mano (utile per testare, o rimandarlo), con messaggi espliciti sul perché non ha inviato nulla (partite ancora in corso, già mandato, nessun dato).
- **Bug trovato e corretto durante il test con dati finti**: se `Cassa` ha solo la riga di intestazione (nessun movimento ancora), il codice leggeva quella riga come se fosse un dato reale, mostrando "Saldo Totale" (il nome della colonna) invece di un importo — stesso tipo di guardia già presente altrove nel codice, mancava qui.
- 16 nuovi test (funzione di costruzione del messaggio + il job schedulato con Sheets/Telegram mockati).

**Suite di test**: da 129 a **145 test**, tutti verdi. Dry-run completo su Giornate 1-2 rifatto dopo tutte le modifiche: 576 celle, 0 differenze.

**3) Skeleton animato al caricamento dati** (`app.py`)
- `carica_tutti_i_dati()` (la chiamata batchGet a Google Sheets, prima di tutto il resto della pagina) ora gira dentro `with st.skeleton(height=420):` — funzionalità nativa di Streamlit 2026, nessuna libreria esterna. Mostra un placeholder animato al posto di una pagina bianca quando il caricamento richiede un attimo percepibile (cache scaduta dopo 3 minuti, o dopo aver premuto "Aggiorna"); se la cache è calda, Streamlit lo salta da solo senza sfarfallio.
- **Verificato dal vivo iniettando un ritardo artificiale** (15s, poi rimosso) per catturare lo skeleton a schermo, dato che il caricamento reale è troppo rapido per osservarlo altrimenti: confermato che appare correttamente e sparisce da solo a fine caricamento, poi ripristinato il codice originale e ricontrollato che il comportamento normale (veloce, senza flash) resti intatto.

**Idee scartate dopo discussione**: grafico andamento punti nel tempo, countdown prossima partita, notifiche push in tempo reale per ogni evento (troppo rumore per un gruppo di 16 amici che si coordina già su Telegram/WhatsApp).

### 31/08/2026 — Sessione 10 (Robustezza backend: retry, girone di ritorno, backup)
Su richiesta dell'utente, tre migliorie mirate a "irrobustire" backend e sito, dopo aver valutato e **scartato** il passaggio a un database vero (nessuno degli incidenti finora è nato da Google Sheets; il costo di migrazione sarebbe alto per 16 utenti, vedi discussione in chat).

**1) Retry con backoff su tutte le chiamate a Football-Data.org**
- Nuovo modulo condiviso `api_utils.py` (`richiedi_con_retry`), usato sia da `app.py` che da `bot_telegram.py`: fino a 3 tentativi con attesa crescente prima di rilanciare l'eccezione al chiamante — copre i blip di rete transitori (come nell'incidente del 30/08) senza mascherare un guasto vero.
- Sostituite tutte le chiamate dirette `requests.get()` a Football-Data (2 in `app.py`, 7 in `bot_telegram.py`).
- 6 nuovi test con rete mockata + verifica contro l'API reale + dry-run completo (576 celle, 0 differenze).

**2) Test dedicato al girone di ritorno** (`tests/test_girone_di_ritorno.py`)
- 4 test: andata/ritorno della stessa coppia di squadre segnate in modo indipendente senza contaminazione reciproca; il ritorno scritto con l'ordine "vecchio" (quello dell'andata) viene comunque valutato correttamente grazie al fallback sull'ordine invertito (Sessione 7); nessuna collisione tra i prefissi "Milan"/"Inter" nel matching.
- **Validati non banali**: ho iniettato deliberatamente un bug nello scambio dei gol e verificato che il test lo intercetti (fallisce come previsto), prima di ripristinare il codice corretto — non erano verdi per caso.

**3) Backup settimanale automatico** (`task_backup_periodico`)
- Ogni lunedì alle 09:00 (fuso Europe/Rome), il bot esporta Giocate/Classifica/Cassa in un JSON e lo manda come documento all'admin su Telegram — una copia dei dati fuori da Google, richiamabile anche a mano col nuovo comando **`/backup`**.
- Il file locale viene sempre cancellato dopo l'invio (anche se l'invio fallisce, grazie a un `finally`): su Render il disco è comunque effimero, Telegram è la copia che conta. `backup_toto_amici_*.json` aggiunto a `.gitignore` come rete di sicurezza.
- Verificato con dati reali (321 righe Giocate, 17 Classifica, 2 Cassa esportate correttamente) sia il percorso di successo che quello di fallimento (nessun file orfano, admin avvisato). 5 test automatici aggiunti in `tests/test_backup.py`.

**Suite di test**: da 114 a **129 test**, tutti verdi.

### 31/08/2026 — Sessione 9 (Riavvio inatteso del bot su Render)
**Segnalato dall'utente**: alle 07:18 (05:18 UTC) il bot su Render è andato in "instance failed" e si è riavviato da solo. Anche il sito ha dato "Service Unavailable" per un momento nella stessa giornata, ma senza nulla nei log di Streamlit Cloud — verosimilmente un blip infrastrutturale non riconducibile al nostro codice (non genera mai quel messaggio).

**Analisi del log Render fornito dall'utente**: l'ultima riga prima del riavvio è `file_cache is only supported with oauth2client<4.0.0` — stampata sempre da `googleapiclient` quando costruisce un client Sheets da zero — seguita subito da `==> Running 'python bot_telegram.py'` (il marcatore di Render per un riavvio del processo), **senza nessun traceback Python in mezzo**. L'assenza di un errore Python gestito è il segnale tipico di un kill esterno (OOM o riavvio forzato dalla piattaforma), non di un'eccezione nel nostro codice. Il timing coincide esattamente con `task_controlla_anomalie_partite` (schedulata ogni 2 ore) che chiama `connetti_sheets()`.

**Trovato e corretto**: `connetti_sheets()` **ricostruiva l'intero client Google Sheets da zero ad ogni chiamata** (rilettura credenziali + `build()`, che ri-scopre l'API), invece di riusare un'istanza — lo stesso problema già risolto in `app.py` con `@st.cache_resource`, mai applicato al bot. Con job schedulati fino a ~20+ volte/giorno (monitoraggio ogni 2h, calcolo risultati 5x/giorno, comandi manuali), è un carico ripetuto e non necessario su un piano Render da 512MB — una causa plausibile (non certa: non ho accesso alle metriche di memoria di Render) del riavvio.

**Correzione**: `connetti_sheets()` ora costruisce il client una sola volta e lo riusa (stesso pattern di `app.py`); il token OAuth del service account si rinnova comunque da solo quando serve, quindi è sicuro. Verificato: `build()` chiamata 1 sola volta su 3 richieste consecutive, stessa istanza riusata, connessione funzionante. Dry-run completo su Giornate 1 e 2 dopo la modifica: **576 celle ricalcolate, 0 differenze**.

**Nota per il futuro**: non ho accesso ai log/metriche di Streamlit Cloud né di Render (nessuna credenziale per quelle piattaforme in questo ambiente) — l'analisi si è basata solo sul frammento di log incollato dall'utente. Se il riavvio si ripete anche dopo questa correzione, andrebbe controllato il grafico di utilizzo memoria nel pannello Render per confermare o escludere l'OOM.

### 30/08/2026 — Sessione 8 (Revisione con Opus: due bug latenti gravi, primi test automatici)
Sessione nata da una richiesta di idee/migliorie, trasformata in revisione del codice. Sono emersi **due bug latenti mai andati in produzione ma già armati**, entrambi corretti.

**🔴 1. Il calcolo esiti assegnava VINTA a qualsiasi pronostico non riconosciuto** (`controlla_esito`)
- La funzione partiva da `vinta = True` e la smentiva solo se una regola nota falliva: se **nessuna** regola corrispondeva, l'esito restava "vinto". Quindi `SI`, `2X`, `X1`, `OVER 2.5` (con spazio), un mercato nuovo, o **un pronostico vuoto** (lettura IA fallita) diventavano punti regalati **in silenzio**.
- **I bug "SI" e "2X" delle Sessioni 6/7 non erano due incidenti separati: erano lo stesso difetto strutturale manifestatosi due volte.** Ogni volta si era aggiunto l'alias mancante, lasciando la trappola armata per il formato successivo.
- **Correzione**: logica invertita. Nuova `valuta_singolo_segno()` che ritorna `True`/`False`/`None`; `None` = segno sconosciuto → l'intero pronostico diventa `ESITO_DA_VERIFICARE` ("⚠️ DA VERIFICARE"), 0 punti, cella gialla, e il report Telegram elenca esattamente le righe da correggere.
- **Protezioni a valle** (la parte più delicata): una riga da verificare **non** conta come persa (non marcherebbe la schedina "bruciata" a torto) e **blocca la dichiarazione di schedina chiusa** — altrimenti +10 punti e un pagamento in Cassa sarebbero partiti su dati non verificati. Verificato end-to-end con uno scenario costruito apposta.

**🔴 2. Le vincite a quattro cifre finivano in Cassa divise per mille** (`estrai_numero`)
- `estrai_numero` faceva solo `replace(',', '.')`: `"1.674,56"` diventava `"1.674.56"` e il match si fermava a **1.674**. La stessa funzione legge la Vincita Potenziale da cui si calcola il 50% da versare in Cassa → alla prima schedina chiusa sopra i mille euro, in Cassa sarebbero finiti **0,84 €** invece di 837,28 €.
- Nessun dato storico intaccato: l'unica schedina chiusa finora (Paolo, 855,70) era sotto la soglia. Ma nel foglio ci sono già vincite potenziali da 1.008,29 / 1.674,56 / 2.414,56.
- **Correzione**: parsing esplicito del formato italiano (punto = migliaia, virgola = decimali). È lo stesso difetto corretto in `app.py` in Sessione 6, che era rimasto nel bot.

**🟠 3. Semper Fidelis: una chiamata API per giornata, sarebbe esplosa a metà stagione**
- La statistica iterava sulle giornate chiamando `scarica_risultati_api` per ciascuna. Con 2 giornate = 2 chiamate; dalla **giornata ~11** avrebbe superato il rate limit di **10 richieste/minuto**, e i risultati vuoti sarebbero stati messi in cache 180s degradando anche gli altri tab.
- **Correzione**: nuova `scarica_squadre_serie_a()` — endpoint `/competitions/SA/teams`, **una sola chiamata** per l'intera stagione (cache 24h), dato che i nomi squadra non cambiano. Verificato: stesso identico risultato (GIOVANNI → Juventus FC, 2×) con 1 chiamata invece di N.

**🟠 4. Primi test automatici del progetto** (`tests/test_logica_bot.py`, 114 test)
- Coprono `normalizza_pronostico`, `valuta_singolo_segno`, `controlla_esito`, `calcola_punteggio_partita`, `estrai_numero`, con test di regressione espliciti legati a ogni incidente realmente accaduto (SI, 2X, migliaia, ordine invertito).
- Aggiunto `requirements-dev.txt` (la produzione continua a usare solo `requirements.txt`). Eseguire con `python3 -m pytest tests/ -v`.

**🟡 5. Chiave Gemini resa stabile ai riavvii**
- `/setkey` scrive su `chiave_api.txt`, ma su Render il filesystem è effimero e i Secret File sono in sola lettura: la chiave nuova sarebbe tornata silenziosamente a quella vecchia al riavvio. `leggi_chiave_api()` ora legge **prima** la variabile d'ambiente `GEMINI_API_KEY` (stabile fra i riavvii) e usa il file come fallback; i messaggi di `/setkey` avvisano di questo.
- **Azione consigliata per l'utente**: impostare `GEMINI_API_KEY` come variabile d'ambiente su Render.

**Verifiche eseguite prima del push** (nessuna modifica ai dati reali):
- 114 test unitari verdi
- Dry-run completo di `esegui_calcolo_risultati` su Giornate 1 e 2 dopo *tutte* le modifiche: **512 celle ricalcolate, 0 differenze**, 0 cambiamenti in Classifica, 0 movimenti di Cassa spuri
- Scenario costruito: schedina vincente con una riga non interpretabile → confermato 0 punti, niente "chiusa", niente +10, niente pagamento in Cassa
- `applica_risultato_manuale` ancora idempotente; monitoraggio anomalie e deduplica avvisi funzionanti
- Tutti e 6 i tab del sito renderizzati senza errori in console né nei log del server

**Valutato e scartato**: tracciare le quote di partecipazione (200€ a testa) — il gruppo si vede di persona, la rigidità non serve.

### 30/08/2026 — Sessione 7 (Versionamento, changelog in-app, monitoraggio, fix ordine invertito)
- ✅ **Versione app**: aggiunto `VERSIONE_APP` + lista `NOVITA` in `app.py`, mostrati sotto al titolo in un expander pensato per i giocatori (linguaggio semplice, non tecnico). Versione attuale calcolata ripercorrendo le sessioni: **2.5.0** (2.0.0 = redesign Sessione 2, poi una minor per sessione di funzionalità). Convenzione documentata in `CLAUDE.md`: aggiornare ad ogni release.
- ✅ **Monitoraggio automatico anomalie** (`bot_telegram.py`, `task_controlla_anomalie_partite`, ogni 2 ore): avvisa l'admin se una partita è iniziata da oltre 3 ore senza risultare FINISHED, oppure se una riga di Giocate ancora IN CORSO non trova corrispondenza in nessuna partita ufficiale della giornata.
- ✅ **Fix bug ordine invertito** (`esegui_calcolo_risultati`): il matching partita controllava solo l'ordine diretto (squadra scritta per prima = casa secondo l'API) — se la normalizzazione falliva all'upload e l'ordine restava invertito, la riga restava IN CORSO per sempre senza errori. Ora si ritenta con l'ordine scambiato e si scambiano di conseguenza i gol per calcolare correttamente l'esito. **Verificato con un dry-run completo su Giornata 1 e 2** (320+192 celle ricalcolate, zero differenze rispetto ai dati già salvati) prima di pubblicare.
- ✅ Rimosse dalla TODO le statistiche avanzate non volute dall'utente.
- ✅ **Comando admin "Inserisci Risultato Manuale"** implementato: menu → giornata → partita (bottoni) → risultato in formato rigido `N-M` (regex, blocca a priori qualsiasi "formula injection" su Sheets) → conferma esplicita → `applica_risultato_manuale()` forza solo quella partita mantenendo intatte le altre della giornata, riusando `esegui_calcolo_risultati` (ora accetta `matches_api` opzionale). Verificato in dry-run: idempotente su risultati già corretti, tocca solo le righe giuste su un risultato nuovo. Il Flusso 1 (correzione di un singolo pronostico già scritto) resta solo progettato, non implementato — utile se serve in futuro.
- ✅ **Orari extra di verifica automatica**: aggiunti 01:00 e 08:00 ai tre già esistenti (17:30/20:30/23:00), per avere più occasioni di catturare un dato corretto prima di un'eventuale rielaborazione notturna lato Football-Data. Totale stimato ~35 chiamate/giorno all'API, ampiamente sotto i limiti free tier.
- ✅ **Deduplica avvisi anomalie**: `task_controlla_anomalie_partite` avvisava ad ogni controllo (ogni 2 ore) anche per la stessa anomalia persistente — rumoroso quando un problema dura giorni come quello del 30/08. Ora confronta contro l'ultimo set di anomalie segnalate (identità stabile, non il testo con le ore trascorse) e avvisa solo su cambiamento (nuova anomalia, o risoluzione di una precedente).

### 30/08/2026 — Sessione 6 (Incidente dati Football-Data, manutenzione, fix normalizzazione)
**Incidente — dati Football-Data.org regrediti su Giornata 2:**
- ⚠️ Scoperto che football-data.org restituiva `TIMED`/punteggio `null` per partite di Giornata 2 già `FINISHED` in run precedenti (Sassuolo-Torino, Monza-Udinese, Fiorentina-Frosinone, Juventus-Parma). Confermato **non** essere un problema del nostro account: stessa risposta sbagliata sia con la chiave nuova che con quella vecchia. Colpiva solo il turno "corrente"/appena concluso — Giornata 1 (archiviata) e dati storici di altre competizioni restavano perfetti sulle stesse chiavi. Ipotesi più probabile: problema temporaneo di elaborazione lato loro sul turno live, non un difetto strutturale del provider — **non è stato deciso di cambiare provider**, da rivalutare solo se il pattern si ripete nei prossimi turni.
- ✅ **Sito messo in manutenzione temporanea** (`app.py`, flag `MANUTENZIONE`) finché i dati non sono stati verificati — poi rimesso online lo stesso giorno.
- ✅ **Blindato `esegui_calcolo_risultati`** (`bot_telegram.py`): se una riga ha già un esito finale (VINTA/PERSA/ANNULLATA) e l'API dice che la partita non è FINISHED, non si retrocede più il dato — si mantiene quello già salvato. Non risolve il problema a monte (partite mai processate restano IN CORSO finché l'API non guarisce).
- ✅ **Ripristinati manualmente i risultati reali delle 4 partite** (Sassuolo-Torino 2-1, Monza-Udinese 2-3, Fiorentina-Frosinone 0-3, Juventus-Parma 2-0, verificati incrociando pronostici/punti già salvati per altri giocatori) rieseguendo `esegui_calcolo_risultati` con l'API mockata sui risultati reali invece che chiamare l'endpoint rotto — stessa logica del bot, nessuna scorciatoia manuale sui punteggi.
- ✅ **Fix UI**: in Schedine Live, se l'Esito è già finale ma il live-fetch dice ancora "Da giocare" (disallineamento con l'incidente sopra), il badge "Risultato" contraddittorio ora viene nascosto invece di mostrare un'informazione fuorviante.

**Bug di normalizzazione confermati e corretti:**
- ✅ Pronostici doppia chance scritti in ordine invertito (`2X`, `X1`, `21`) non venivano riconosciuti da `controlla_esito` → sarebbero sempre risultati vinti a prescindere dal risultato reale. Aggiunti gli alias (`normalizza_pronostico`), sia per pronostici singoli che dentro le combo. Corretta anche la riga già salvata di Michele (Sassuolo-Torino, era ancora IN CORSO, nessun ricalcolo necessario).

**Altri fix minori:**
- ✅ Confronto giocate: la riga "Vincita potenziale" mostrava 0€ per vincite oltre i 1.000€ — il parsing non gestiva il punto delle migliaia del formato italiano (`1.674,56` → `1.674.56`, non convertibile). Aggiunto anche il separatore delle migliaia in visualizzazione.
- ✅ Semper Fidelis: ora anche le doppie chance (1X/X2) contano come voto per la squadra corrispondente, non solo le fisse pure (1/2) — "12" resta escluso (non favorisce una squadra specifica). Rimossa la spiegazione ridondante sotto la card.
- ✅ Cassa Giornata 1: corretto manualmente a 430,00€ (Paolo ha versato in contanti una cifra arrotondata, non i 427,85€ calcolati) — **solo** su `Entrate`/`Saldo Totale` in Cassa, la Vincita Potenziale in Giocate resta quella reale (855,70€).

**Idea proposta, in attesa di decisione:** comando admin per inserire/correggere dati a mano dal bot (vedi TODO) — utile visto l'incidente di oggi.

### 29-30/08/2026 — Sessione 5 (Sicurezza, rotazione chiavi, UI/statistiche, fix bot)
**Sicurezza:**
- ✅ Rigenerati `TELEGRAM_TOKEN` (via @BotFather) e `FOOTBALL_DATA_KEY` (nuovo account football-data.org, il piano free non ha un vero "rigenera token"), aggiornati su Render, Streamlit Cloud e file locali (`.env`, `.streamlit/secrets.toml`)
- ✅ Eliminato `test_api.py` (conteneva una API key api-sports.io in chiaro, pubblica su GitHub)
- ✅ Corretta manualmente su Google Sheets la riga Michele/Giornata 2/Lazio-Genoa: pronostico `SI` → `GOAL`

**UI (`app.py`):**
- ✅ Rimossa la classifica live provvisoria (quella definitiva si aggiorna già ad ogni evento concluso)
- ✅ Confronto giocate: asterisco sulle quote ≥3.50 (punti doppi), riga totale vincita potenziale per giocatore, prima colonna (partita) fissa durante lo scroll orizzontale — testato su mobile
- ✅ Regolamento: sezioni riordinate per leggersi 1-2-3-4 anche su mobile, tipologie di giocata in ordine crescente (Combo, Doppie Chance, Variabili, Fisse)
- ✅ Menu "Giocatore" in Schedine Live: da dropdown a `st.pills` (chip toccabili, niente tastiera su mobile) — testato dal vivo
- ✅ Statistiche: aggiunte "Quello che ha bisogno di una benedizione" (contrario del Cecchino, win rate più basso), "Giornata da incorniciare" (record punti in una singola giornata, con nome giocatore e giornata), "Semper Fidelis" (giocatore che ripete più spesso lo stesso segno sulla stessa squadra, con spiegazione visibile in pagina); "La squadra maledetta" ora con `delta_color="inverse"` come "benedizione"
- ✅ Fondo Cassa: mini grafico a barre dei versamenti per giornata (incluse le giornate a zero), dentro l'expander "Movimenti di cassa" — attenzione, `st.bar_chart` ordina alfabeticamente un indice stringa ("Giornata 10" prima di "Giornata 2"): risolto usando il numero di giornata come indice
- ✅ Nuovo tab "Coppa": placeholder "In arrivo prossimamente..." in attesa del formato eliminazione diretta (vedi TODO)
- ✅ Deciso di **non** aggiungere badge emoji 🔥/❄️ per striscia vincente/perdente in classifica: essendo pronostici calcio, la maggior parte del tempo il segnale sarebbe negativo per la maggioranza dei giocatori — scartata

**Bot (`bot_telegram.py`):**
- ✅ **Fix bug promemoria schedine mancanti**: `task_schedula_promemoria` cercava le partite per "giornata corrente" (`ottieni_giornata_corrente()`), che può restare ferma sulla giornata precedente per ore dopo l'inizio del turno — causa nota di un alert arrivato di sabato invece che venerdì. Ora cerca le partite di oggi per **data** (`dateFrom`/`dateTo`) e legge la giornata dal campo `matchday` della partita stessa, passandola esplicitamente al job successivo
- ✅ Rafforzato il prompt IA e aggiunto fallback in `normalizza_pronostico` contro pronostici bare "SI"/"NO"/"SÌ" (bug di normalizzazione sui mercati Sì/No tipo "Entrambe le squadre segnano")
- ✅ **Fix bug "il bot si blocca"**: le chiamate sincrone e lente (lettura IA Gemini, `esegui_calcolo_risultati`, scritture Sheets) bloccavano l'intero event loop del bot, rendendolo non responsivo finché non finivano — spostate su thread separati con `asyncio.to_thread`
- ✅ Nuovo comando `/status`: giornata corrente e schedine mancanti a colpo d'occhio, senza aprire la dashboard

**Note tecniche:**
- Aggiunto `.claude/launch.json` per avviare l'anteprima Streamlit locale da Claude Code (nessun segreto, committato)

### 28/08/2026 — Sessione 4 (UX avanzata, Classifica Live, Notifica Schedine)
**Operazioni eseguite:**
- ✅ Notifica Schedine Mancanti (`bot_telegram.py`): ogni giorno alle 10:00 il bot controlla se ci sono partite in giornata e schedula un promemoria 30 minuti prima della prima partita, avvisando l'admin con la lista di chi non ha ancora caricato la schedina.
- ✅ Indicatore Ultimo Aggiornamento (`app.py`): timestamp "Agg. HH:MM" accanto al pulsante Aggiorna per sapere quanto sono freschi i dati.
- ✅ KPI Cassa migliorato (`app.py`): aggiunto label esplicito `€ X / € Y` sopra la progress bar del montepremi.
- ✅ Colori Esiti nel Confronto (`app.py`): nella tabella pivot del tab Confronto, le celle sono ora colorate verde (semi-trasparente) per pronostici vinti e rosso per persi. Funziona sia in dark che in light mode. Aggiunta anche icona ✅/❌.
- ✅ Gestione Errori API Football-Data (`app.py`): messaggio di warning esplicito "Dati live non disponibili momentaneamente" se l'API non risponde o restituisce errore.
- ✅ Tiebreaker Classifica (`app.py`): in caso di parità di punti, il giocatore con più pronostici vinti si posiziona sopra.
- ✅ Classifica Live Provvisoria (`app.py`): nuovo expander "Classifica provvisoria di giornata" sotto il podio che mostra i punti provvisori delle partite in corso sommati ai definitivi. Appare solo durante le partite.
- ✅ Avvisi Intelligenti nel Bot (`bot_telegram.py`): nel riepilogo post-lettura IA, il bot ora segnala automaticamente anomalie: vincita non rilevata, eventi mancanti, eccessi per categoria, totale eventi < 10.
- ✅ Numerazione ordinale classifica (`app.py`): aggiunto 🥇 1°, 🥈 2°, 🥉 3°, 4°... nella tabella classifica.
- ✅ Fix Confronto (`app.py`): rimosse le emoji (✅/❌) dalle celle della tabella pivot per risparmiare spazio, mantenendo solo i colori verde/rosso. Aggiunti bordi alle celle per migliorare la leggibilità.
- ✅ Fix Schedine Live (`app.py`): le partite ora sono mostrate in ordine di orario di inizio.
- ✅ Fix Podio (`app.py`): rimosso il grafico a barre sparkline per migliorare la resa estetica con poche giornate giocate.
- ✅ Normalizzazione Pronostici Avanzata (`bot_telegram.py`): aggiornato il `PROMPT_IA` per forzare Gemini a restituire solo formati puliti ed esatti (es. `1`, `OVER_2.5`, `X2+GOAL`), vietando l'uso di prefissi (es. "ESITO FINALE:") o nomi di squadre.
- ✅ Pulizia Storico DB Avanzata: eseguito un secondo script (`fix_sheets_v2.py`) che ha intersecato i nomi delle squadre con i dati dell'API Football-Data per mappare correttamente "MILAN", "ROMA", ecc. nei rispettivi segni `1` o `2` e ripulire tutte le vecchie bollette sporche della Giornata 2.

- ✅ Fix Confronto (`app.py`): rimosso il testo `Partita_Pulita` dall'intestazione della tabella pivot per pulire l'interfaccia.

**Reminders:**
- ⚠️ Ricordare al creatore del torneo di aggiungere nel regolamento ufficiale la gestione dei pareggi (il tiebreaker basato sul maggior numero di pronostici vinti).
- ⚠️ Se il creatore approva la regola sui pareggi, aggiungerla anche nella pagina Regolamento (`app.py`) dell'app.

### 27/08/2026 — Sessione 3 (Sicurezza e Human-in-the-loop)
**Operazioni eseguite:**
- ✅ Implementata Conferma Umana IA (`bot_telegram.py`): ora Gemini restituisce un riepilogo testuale formattato (invece di scrivere direttamente su Sheets). L'admin deve premere "✅ Conferma e Salva" (o "❌ Annulla") prima di confermare.
- ✅ Implementato Health-Check (`bot_telegram.py`): aggiunto un controllo nel server Flask. Se il bot non riceve un ping (es. da cron-job.org) per più di 30 minuti, alla prima accensione utile manda un allarme su Telegram all'admin avvisando del downtime.
- ✅ Aggiunte Data e Orari in Schedine Live (`app.py`): il frontend estrae ora `utcDate` dalle API di Football-Data, le converte al fuso `Europe/Rome` e le mostra accanto alle partite in diretta (es. 🗓️ 27/08 20:45).
- ✅ Ottimizzazione UI e UX (`app.py`): convertiti tutti gli `st.dataframe` in `st.table` (tabelle native HTML) per disabilitare la fastidiosa selezione azzurra delle celle su mobile durante lo scrolling.
- ✅ Ottimizzazione Caching (`app.py`): regolato il TTL della cache a 180 secondi (3 minuti). Bilanciamento perfetto tra reattività immediata per l'utente e bassissimo impatto sui limiti della API gratuita di Football-Data (massimo 1 richiesta API ogni 3 minuti per view). L'utente può comunque usare il tasto "Aggiorna" per forzare un refresh.

### 27/08/2026 — Sessione 2 (Redesign Web App)
**Operazioni eseguite:**
- ✅ Redesign completo `app.py`: tema scuro, card con bordi, podio con sparkline, badge nativi, icone Material Symbols
- ✅ Creato `.streamlit/config.toml` con tema scuro + chiaro automatico (segue sistema operativo utente)
- ✅ Fix `.gitignore`: ora esclude solo `secrets.toml`, non tutta la cartella `.streamlit/` → `config.toml` viene committato e visto da Streamlit Cloud
- ✅ Performance: `@st.cache_resource` per il service Sheets + singola chiamata `batchGet` (1 richiesta invece di 3)
- ✅ Fix bug win rate: esclude esiti IN CORSO e vuoti dal calcolo percentuale
- ✅ Fix squadra maledetta: delta allineato visivamente alle altre statistiche
- ✅ Fix ArrowInvalid: colonne numeriche miste nella tabella punteggi ora tutte stringhe
- ✅ Credenziali: doppio livello locale (`credenziali.json`) / cloud (`st.secrets`) per sviluppo senza problemi di parsing TOML

**Note architettura:**
- Il tema light/dark segue automaticamente il sistema dell'utente (iPhone dark → app dark, iPhone light → app light)
- Il toggle manuale è accessibile da ⋮ → Settings → Theme (nascosto dall'header CSS, ma il sistema auto funziona)

**Operazioni eseguite:**
- ✅ Analisi completa del codebase e dell'architettura
- ✅ Confermata obsolescenza di `bot_lettore.py` e `calcola_risultati.py` (funzioni migrate in `bot_telegram.py`)
- ✅ Archiviati `bot_lettore.py` e `calcola_risultati.py` in `_archivio/` (rimosso SPREADSHEET_ID hardcoded da `bot_lettore.py`, aggiunto header di archivio a entrambi)
- ✅ Eliminato `info project.txt` (note personali non aggiornate)
- ✅ Creato `PROJECT_LOG.md` (questo file) come memoria persistente del progetto

**Scoperte sicurezza (risolte il 29-30/08/2026, vedi Sessione 5):**
- ⚠️ Trovati nella history git (commit storici pubblici su GitHub): `TELEGRAM_TOKEN` e `FOOTBALL_DATA_KEY` in chiaro in vari commit — **entrambe le chiavi sono state rigenerate e sostituite** su Render/Streamlit Cloud/locale. Le vecchie chiavi restano nella history git ma sono ormai revocate e innocue.
- ⚠️ `test_api.py` (tracciato in git, pubblico) conteneva una API key di api-sports.io in chiaro — file eliminato.
- **File attuali**: nessuna credenziale in chiaro nel codice corrente.

---

## 📋 TODO / Azioni Pendenti

### 🔴 Priorità Alta — Da fare ASAP
- [ ] **Pubblicare la pagina admin del sito** (codice pronto e su GitLab dal 06/11/2026, commit `56000e2`; il lato bot e' gia' online): `bash scripts/pubblica.sh`. Dalla sessione cloud il deploy e' fallito con «No access to the specified service»: il token `CLOUDFLARE_API_TOKEN` dell'ambiente cloud legge l'account ma non ha il permesso *Workers Scripts: Edit*. Da PC con `wrangler login` funziona; per farlo da cloud serve un token con quel permesso. Finche' non e' pubblicata, il link di `/admin` apre il sito normale (nessun danno).
- [ ] **Bot su Cloudflare (richiesta dell'utente, 06/11/2026)** — obiettivo: togliere Render (memoria 512 MB, 750 ore, pausa notturna, risvegli). E' una **riscrittura**, non uno spostamento: il bot (~6.200 righe di Python con python-telegram-bot, googleapiclient, google-genai, APScheduler) non gira sui Worker; va riscritto in TypeScript come il sito. **Mai spegnere il bot su Render finche' il nuovo non da' risultati identici sui dati veri.** Piano a tappe, ognuna verificabile e reversibile:
  1. ✅ *Fatta il 07/11/2026 sul branch `bot-cf-tappa1`* (vedi changelog: zero differenze, CPU misurata). **Nucleo del calcolo in TypeScript con test differenziali** (prima tappa, zero impatto sulla produzione): portare `normalizza_pronostico`, `categoria_da_pronostico`, `controlla_esito`, `calcola_punteggio_partita`, `estrai_numero`, `riga_e_della_giornata`, `abbina_partita_con_ordine`, `esito_da_testo` e il ciclo di `esegui_calcolo_risultati` (con risultati manuali da `Stato`, `gia_finalizzato`, righe corte completate a 9). Verifica **doppia**: (a) i test Python esistenti riscritti in vitest; (b) un harness che fa girare Python e TypeScript sugli stessi input — tutte le combinazioni pronostico x risultato 0-0..6-6, quote ai bordi (3,49/3,50), nomi partita storti, formato italiano dei numeri, piu' **tutte le righe vere della stagione** ricostruite dallo snapshot — e fallisce alla prima differenza.
  2. **Accesso a Google Sheets dal Worker**: JWT del service account firmato con WebCrypto (RS256), `values.get`/`batchUpdate` via fetch, `num_retries` rifatto a mano. Solo letture finche' la tappa 4 non e' verificata.
  3. **Telegram via webhook** (niente polling): le conversazioni a piu' passaggi (caricamento schedina, risultato manuale) con lo stato in KV o in un Durable Object, non in RAM. I job schedulati diventano Cron Trigger (orari in ora italiana, attenzione all'ora legale come in `sveglia.ts`).
  4. **Doppio binario**: il bot Cloudflare calcola su una COPIA del foglio (o in sola lettura, scrivendo il risultato in KV) e si confronta cella per cella con quello di Render per almeno 2-3 giornate (stesso spirito di `scripts/dry_run_non_regressione.py`). Solo con zero differenze si passa la scrittura al nuovo e si spegne Render.
  - **Limiti da verificare prima**: piano gratuito Workers = 10 ms di CPU per richiesta (l'attesa di rete non conta): misurare il calcolo di una giornata (in Python 0,05 s, in JS probabilmente pochi ms, ma con 1.800+ righe e' da misurare); 1.000 scritture KV al giorno condivise con lo snapshot; Gemini e' gia' chiamato dal Worker (`frontend/worker/foto.ts`), si riusa. Se il CPU non basta si divide il lavoro: l'utente usa **solo piani gratuiti** (07/11/2026), il piano da 5 $/mese e' escluso.
  - Da non perdere nella riscrittura: tutte le regole di `CLAUDE.md` (mai vincere per default, formato italiano, giornata mai per sottostringa, risultati manuali persistenti, multi-admin, lock dei salvataggi, schedine segrete fino alla scadenza).
- [x] ~~**Rimuovere `RISULTATI_MANUALI` da `app.py`**~~ — fatto in Sessione 16: verificato in diretta che l'API riporta ora tutte e quattro le partite come `FINISHED` con risultati identici alla toppa, quindi rimossa senza alcun cambiamento visibile ai giocatori. Testo originale: (aggiunta in Sessione 6) non appena Football-Data.org torna a riportare correttamente le 4 partite di Giornata 2 (Sassuolo-Torino, Monza-Udinese, Fiorentina-Frosinone, Juventus-Parma) — è una toppa temporanea con punteggi scritti a mano, non deve restare nel codice più del necessario.
- [x] ~~**STRESS TEST REVISIONE CLAUDE**~~ — svolto in Sessione 8: revisione completa che ha portato alla luce due bug latenti gravi (esiti "vinti per default", vincite a quattro cifre in Cassa) e alla prima suite di test automatici.
- [x] ~~**Impostare `GEMINI_API_KEY` come variabile d'ambiente su Render**~~ — fatto dall'utente (confermato in Sessione 16).
- [ ] **Coppa a eliminazione diretta** (nuova, priorità alta in vista del finale di campionato): ottavi, quarti, semifinale, finale tra i migliori giocatori. Il tab "Coppa" in `app.py` mostra per ora solo un placeholder "In arrivo prossimamente...". **Da decidere prima di poter implementare:** criterio di qualificazione/seeding (es. classifica generale?), come si estraggono gli accoppiamenti, formato delle singole sfide (una schedina di sfida diretta? somma punti su più giornate?), quando parte rispetto alla fine del campionato.
  - *Aggiornamento Sessione 21*: il criterio degli accoppiamenti è deciso (tabellone dalla classifica, 1° contro 16°, provvisorio fino all'inizio della Coppa). Poi deciso anche il calendario: ultime 4 giornate (35ª–38ª), tabellone definitivo dopo la 34ª, passaggi di turno automatici. Resta solo la conferma del regolamento da parte del creatore del torneo.

### 🟡 Priorità Media — Prossime sessioni
- [ ] **Front-end nuovo su Cloudflare Pages** — piano completo in **[RESTYLING.md](RESTYLING.md)**. In breve: il piano free di Cloudflare dà **10 ms di CPU per richiesta**, quindi il calcolo non può starci; il bot pubblica uno **snapshot JSON** e il sito statico lo legge. `statistiche.py` resta Python (58 test da non rimettere in gioco), il bot non si tocca, e il sito smette di spegnersi dopo 15 minuti perché diventa statico su CDN. Il carico non è mai stato il problema: 16-20 persone sono tre ordini di grandezza sotto i limiti.
- [x] ~~**Ripuntare il bot da GitHub a GitLab**~~ — **fatto il 04/10/2026** (Sessione 29) dall'utente, da Render → Settings → Build → Source. Stesso servizio, stesso URL, stesse variabili. Da allora **ogni push su `main` di GitLab ridistribuisce il bot** (auto-deploy a ogni commit).
- [ ] **Hosting del sito: restare su Render free o valutare alternative** — deciso in Sessione 27 di **lasciare così e aspettare**. Il sito si spegne dopo 15 minuti di inattività e si riaccende in ~1 minuto alla prima visita. Non è un guasto: il sito non ha lavori programmati (al contrario del bot), quindi dormire non gli fa perdere niente — solo le cache ripartono fredde. Le tre strade già analizzate: (a) lasciar perdere, visto che ogni visita azzera i 15 minuti e quindi in una serata di partite paga l'attesa solo il primo che arriva; (b) ping mirato nelle finestre delle partite — **tecnicamente possibile su Render**, dove un GET funziona davvero (al contrario di Streamlit Cloud), ma starebbe entro ~176 ore/mese residue e **sfiorare il tetto delle 750 ore sospende anche il bot**: rischio sproporzionato per risparmiare un minuto; (c) Render Starter a 7 $/mese, sempre acceso, che permetterebbe anche di togliere la pausa notturna al bot. **Da rivalutare se esce un hosting gratuito che regge Streamlit senza spegnersi** — già escluse: Streamlit Community Cloud (solo GitHub), Hugging Face Spaces (gli Spaces con compute richiedono un piano a pagamento).
- [x] ~~**Crescita memoria con l'accumularsi delle giornate**~~ — **ipotesi smentita dalla misura** in Sessione 16: una stagione intera di Giocate occupa 1,6 MB, mentre una singola foto di schedina ne costava 46,7 in fase di decodifica. Risolto alla radice con `draft()` (~0 MB) invece che con il rischioso refactor delle letture. Restano strumentazione nei log e `/diagnostica` per vedere i numeri veri al prossimo episodio.
- [ ] **Secondo controllore esterno (UptimeRobot o simile)** — deciso in Sessione 14 di **non** farlo per ora, ma tenerlo pronto. Oggi le fonti di keep-alive sono due (auto-ping interno + cron-job.org); un terzo controllore gratuito indipendente (ping ogni 5 min) coprirebbe anche il caso in cui il processo muore davvero, che l'auto-ping per definizione non può gestire. Da valutare se il problema si ripresenta.
- [x] ~~**Girone di ritorno**~~ — svolto in Sessione 10 (`tests/test_girone_di_ritorno.py`, 4 test): andata/ritorno indipendenti senza contaminazione, ordine invertito nel ritorno gestito correttamente (verificato iniettando il bug e controllando che il test lo scopra), nessuna collisione di prefisso Milan/Inter. Resta genericamente da tenere d'occhio la robustezza con moli di dati molto più grandi (fine campionato).
- [x] ~~**Multi-admin**~~ — **fatto in Sessione 24**. `ADMIN_ID` resta l'owner (`/setkey` e `/archiviastagione`), gli altri admin si aggiungono con `ADMIN_IDS` e fanno tutta la gestione quotidiana. Le due domande lasciate aperte in Sessione 17 sono state decise dall'utente: **due livelli** (non pari funzionalità) e **tracciabilità in chat** (riga «X ha fatto Y» agli altri admin + log su Render), non su Sheets. Le ~18 notifiche automatiche sono state divise fra schedulate (a tutti) e risposte a un'azione (a chi ha agito); `task_backup_periodico` e `task_riepilogo_whatsapp`, chiamate sia da job sia da comando, hanno un parametro `destinatari`. 33 test nuovi, dry-run di non regressione superato. **Resta da fare lato utente**: aggiungere `ADMIN_IDS` su Render con l'ID del secondo admin — senza quella variabile il comportamento è identico a prima. La convenzione per non agire in contemporanea sulle operazioni delicate resta un accordo fra persone, non un lock nel codice: sproporzionato per due.
- [ ] **Modifica dati anche dalla web app** — valutato in Sessione 7, **sconsigliato per ora**: la Web App oggi è pubblica, senza alcun sistema di login, e legge Sheets in sola lettura (`spreadsheets.readonly`); aggiungere una modalità di scrittura richiederebbe (a) costruire un sistema di autenticazione admin dentro Streamlit da zero, (b) dare a un'app pubblica credenziali di scrittura su Sheets, aumentando la superficie d'attacco rispetto al bot Telegram (che ha già l'identità admin gratis tramite `ADMIN_ID`), (c) duplicare la logica di correzione in due posti invece di uno, con rischio di comportamenti divergenti. Il comando admin nel bot copre già il bisogno pratico. Da rivalutare solo se emerge un'esigenza che il bot non riesce a coprire.

### 🟢 Idee Future
- [ ] Pagina pubblica per ogni giocatore con le sue statistiche personali
- [ ] ~~Integrazione con calendario Serie A (avvisi pre-partita)~~ — scartata, valore aggiunto marginale rispetto a Schedine Live + promemoria schedine mancanti già esistenti

---

## 🤖 Note per Agenti IA Futuri

- Il **bot Telegram** è il cuore operativo del sistema. Contiene tutta la logica di: lettura IA schedine, validazione regole, scrittura su Sheets, calcolo risultati, aggiornamento classifica e cassa.
- La **Web App** è read-only: legge da Sheets e mostra dati. Non scrive mai nulla.
- I **file archiviati** in `_archivio/` sono intenzionalmente obsoleti ma mantenuti come backup manuale.
- Le **credenziali GCP** (`credenziali.json`) vengono iniettate come Secret File su Render e come `gcp_service_account` (JSON inline) su Streamlit Secrets.
- La **chiave Gemini** viene letta dal file `chiave_api.txt` (su Render è un Secret File), aggiornabile al volo via comando Telegram `/setkey`.
