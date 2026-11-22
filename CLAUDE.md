# CLAUDE.md — Toto-Amici

Punto d'ingresso rapido per Claude Code su questo repo. Per l'architettura completa, il changelog per sessione e i TODO aggiornati, leggi sempre **[PROJECT_LOG.md](PROJECT_LOG.md)** — è la memoria persistente del progetto e va aggiornata dopo ogni sessione di sviluppo.

## ⏰ PROMEMORIA PER L'UTENTE — dillo SUBITO, nel primo messaggio della sessione
L'utente l'ha chiesto il 06/11/2026: appena apre Claude Code dal PC, prima di qualunque altra cosa, ricordagli questi punti. Togli questa sezione (o le singole voci) solo quando l'utente conferma che sono fatti.
1. **Pubblicare la pagina admin del sito**: il codice è su GitLab (commit `56000e2`) e il lato bot è già online, ma il sito no (dalla sessione cloud mancava il permesso Cloudflare). Dal PC: `git pull`, poi `bash scripts/pubblica.sh` (serve `wrangler login`). Poi provarla: `/admin` al bot e aprire il link.
2. **Revocare il token GitLab** `claude-toto-amici`, incollato in chat il 06/11: https://gitlab.com/-/user_settings/personal_access_tokens
3. **Spostare il bot su Cloudflare — DA DOMENICA 22/11/2026 in poi ricordalo per primo** (deciso dall'utente il 20/11: «dalla prossima settimana pensiamo a spostare il bot su cloudflare»). Motivo: dal 10/11 Render risponde 429 al Worker e non riaccende il bot spento, quindi la pausa notturna (obbligatoria da dicembre, 31 giorni) non ha più una sveglia; la sospensione della pausa, prolungata il 22/11, scade il 31/12 (`PAUSA_SOSPESA_FINO_AL` in `frontend/worker/sveglia.ts`). Piano a tappe in `PROJECT_LOG.md`, sezione TODO; il nucleo del calcolo in TypeScript esiste già (branch `bot-cf-tappa1`), solo piani gratuiti.
4. (Facoltativo) **Riallineare GitHub** a GitLab, che è avanti di diversi giorni: `git push <remote-github> main:rilascio-3.0`.

## Cos'è il progetto
Torneo di pronostici Serie A tra amici. Due componenti in produzione:
- **Sito (dal 04/10/2026, Toto-Amici 3.0)**: `frontend/` — React statico su Cloudflare Workers (https://toto-amici.totoamici.workers.dev), legge lo snapshot che il bot pubblica su Cloudflare KV; si pubblica con `npx wrangler deploy` da `frontend/`. Schema in `restyling/snapshot-schema.md`, guida in `frontend/GUIDA-SCHEDE.md`. `app.py` (Streamlit su Render) ora è solo una pagina che rimanda al sito nuovo: le regole qui sotto su Streamlit valgono solo se lo si riattiva.
- `bot_telegram.py` — Bot Telegram (cuore operativo: lettura IA schedine via Gemini, scrittura su Sheets, calcolo risultati/classifica/cassa)

Database: Google Sheets (nessun DB tradizionale).

## Regole operative
Versione breve. Il testo completo di ogni regola (con storia e misure) è in `docs/REGOLE-OPERATIVE-DETTAGLIO.md`, voce indicata tra parentesi: leggila prima di modificare l'area che la regola tocca.
- La Web App non scrive **mai** su Sheets — solo il bot Telegram scrive.
- `_archivio/` contiene script obsoleti tenuti come backup manuale — non sono più in uso, non reintrodurli.
- Non committare mai `credenziali.json`, `chiave_api.txt`, `.env`, `.streamlit/secrets.toml` (già in `.gitignore`).
- Il repo è pubblico su GitHub: mai chiavi/API key hardcoded, nemmeno nei test (vedi "Scoperte sicurezza" in `PROJECT_LOG.md`). (→ R4)
- **Prima di ogni push che tocca la logica del bot, esegui i test**: `python3 -m pytest tests/ -v` (prima `pip3 install -r requirements-dev.txt`). (→ R5)
- **Mai far "vincere per default"**: un pronostico non riconosciuto dà `ESITO_DA_VERIFICARE` e il bot avvisa l'admin; una schedina con righe da verificare non si chiude e non paga in Cassa. (→ R6)
- **Formato numerico italiano** (`1.674,56`): usa `estrai_numero()` lato bot, mai `float(x.replace(',', '.'))`. (→ R7)
- **Pagina admin del sito (`#admin`): il Worker è solo un ponte, decide il bot.** Una funzione nuova per gli admin va prima in `esegui_correggi` (lo stesso codice di `/correggi`): mai una seconda implementazione nel Worker, mai il Worker che scrive su Sheets. (→ R8)
- **I risultati inseriti a mano valgono a ogni calcolo**: foglio `Stato` (`risultati_manuali`), applicati da `esegui_calcolo_risultati` anche su un FINISHED. (→ R9)
- **Mai decidere su `len(riga)` per una riga letta da Sheets**: completala (`riga + [""] * (9 - len(riga))`) e decidi sul contenuto; nei test usa righe tagliate. (→ R10)
- **Mai filtrare una giornata per sottostringa**: usa `riga_e_della_giornata()`. (→ R11)
- **Rate limit Football-Data: 10 richieste/minuto.** Mai l'API dentro un ciclo sulle giornate: per i nomi squadra `scarica_squadre_serie_a()` (una chiamata per stagione). (→ R12)
- **Chiamate a servizi esterni**: sempre `richiedi_con_retry()` da `api_utils.py`, mai `requests.get()` diretto (in `app.py` e `bot_telegram.py`). (→ R13)
- **Testo non scritto da noi in un messaggio Markdown**: passa da `escape_markdown()` e prevedi un fallback senza `parse_mode`. (→ R14)
- **CSS dentro `st.html`: niente parentesi angolari nei commenti** (DOMPurify elimina l'intero `style` in silenzio). Verifica con `preview_start` `dashboard`. (→ R15)
- **JSON dell'IA: mai fidarsi della forma.** Passa `response_schema=SCHEMA_SCHEDINA`, leggi gli eventi solo con `estrai_eventi_per_categoria()`; un risultato vuoto è un fallimento da segnalare. (→ R16)
- **Chiamate a Gemini**: solo `chiama_gemini_con_fallback()` (catena `MODELLI_GEMINI`, mai ridotta a un modello) con `http_options=types.HttpOptions(timeout=TIMEOUT_GEMINI_MS)`; il 429 (`GeminiQuotaEsaurita`) è «quota», non «sovraccarico». (→ R17)
- **Gli admin sono più di uno: mai `ADMIN_ID` in un handler** (è solo l'owner): `e_admin()`/`e_owner()`; notifica schedulata con `avvisa_admin(context, testo)`, risposta a un'azione con `destinatari=update.effective_user.id`; azioni su punteggi o Cassa: `traccia_azione()`. (→ R18)
- **Ogni scrittura di una schedina va dentro `lock_salvataggio_schedina()`**; `LAVORAZIONI_IN_CORSO` è solo un avviso; `schedina_gia_nel_foglio()` se Sheets non risponde lascia passare. (→ R19)
- **Stato che deve sopravvivere a un riavvio: foglio `Stato`** (`leggi_stato()` / `scrivi_stato()`), mai una variabile globale; se non risponde l'operazione va avanti; azzeralo in `archivia_stagione()`. (→ R20)
- **Svegliare il sito Streamlit con un ping HTTP non funziona** (serve un browser headless, non sul bot): per una data, aprilo a mano. (→ R21)
- **Gli importi della Cassa sono arrotondati a mano, di proposito**: non riportarli alla metà esatta né segnalarli come errore. (→ R22)
- **Football-Data può cambiare un risultato FINISHED per ore, anche in modo sbagliato.** Prima di dichiarare un errore di punteggio confronta con una seconda fonte; controllo totale: `scripts/scarica_dati_verifica.py` + `scripts/verifica_punteggi_indipendente.py`. (→ R23)
- **Il nome partita si abbina SOLO con `statistiche.abbina_partita_con_ordine()` (o `abbina_partita`), mai con `split('-')`**: se non è unica, `ESITO_DA_VERIFICARE`. (→ R24)
- **Il bot dorme di proposito dalle 02:00 alle 07:30** (`PAUSA_NOTTURNA_*` e `INIZIO/FINE_PAUSA_MIN` in `frontend/worker/sveglia.ts`: cambiali insieme). Niente job né stato in RAM in quella fascia; risveglio solo dal Cron Trigger del Worker, mai cron-job.org. Pausa sospesa fino al 31/12 (a dicembre pochi deploy: margine di 6 ore su 750); bot spento: `curl https://toto-amici-bot.onrender.com/`. (→ R25)
- **La configurazione del sito si legge con `segreto()`, mai con `st.secrets[...]` diretto.** (→ R26)
- **Chiamate a Google Sheets**: passa sempre `num_retries=3` a `.execute()` (non `richiedi_con_retry()`). (→ R27)
- **Quando correggi un bug, chiediti se esiste una *proprietà* più generale da bloccare** in `tests/test_invarianti.py`. (→ R28)
- **Il bot su Render si spegne dopo 15 minuti senza traffico HTTP in ENTRATA**: non allungare `task_autoping` (5 min) né il Cron Trigger del Worker (10 min). (→ R29)
- **Memoria: le foto si aprono con `originale.draft('RGB', DIMENSIONE_MAX_FOTO)` prima di `convert()`**; non ottimizzare le letture di Sheets per la memoria. (→ R30)
- **Il problema di memoria su Render è RISOLTO.** Se si ripresentasse cerca nei log `memoria X MB -> Y MB dopo il rilascio`; non riesumare le ipotesi già escluse. (→ R31)
- **Prima di ogni push che tocca il calcolo dei risultati, esegui il dry-run**: `python3 scripts/dry_run_non_regressione.py 1 2 3` (dati VERI, non scrive). (→ R32)
- **Prima di ottimizzare, misura**; verifica che un allarme diagnostico sia vero prima di pubblicarlo. (→ R33)
- **Il sito non deve mai mostrare un errore tecnico ai giocatori**: `client.showErrorDetails = "none"` e import di `statistiche.py` in `try/except ImportError`. (→ R34)
- **Streamlit Cloud non ricarica i moduli importati da `app.py`**: se un push cambia `statistiche.py` o `api_utils.py`, ricorda all'utente il **"Reboot app"**. (→ R35)
- **Giocatori ritirati**: in Classifica con suffisso ` (RITIRATO)`, mai con una riga vuota di separazione nel foglio (la separazione la fanno sito e riepilogo WhatsApp). (→ R36)
- **La pubblicazione dello snapshot su Cloudflare KV non deve mai far fallire il lavoro**: eccezioni solo loggate; snapshot non allineato = `segnale` NON scritto; usa `nuovo_client_sheets()`, mai `connetti_sheets()`; dopo una scrittura che cambia dati visibili: `programma_pubblicazione(context)`. (→ R37)
- **Schedine dal sito: mai leggibili dagli altri prima della scadenza** (prima partita meno 5 minuti). `/api/consegne` dà solo nomi e orari finché la giornata è aperta; scadenza sull'ora del server. Password solo dal bot (`/password NOME`), in KV solo l'impronta; tentativi sbagliati in memoria, mai in KV. Importazione: `task_importa_schedine_sito` (un solo `to_thread`, `/importa G<n>`, via `scrivi_su_sheets_con_regole` nel lock). Modelli di `worker/foto.ts` allineati a `MODELLI_GEMINI`. `/correggi` solo su giornate chiuse e non ancora nel foglio. Schedine aperte agli admin solo con `/schedine`, mai su un endpoint. (→ R38)
- Dopo ogni sessione di modifiche rilevanti, aggiorna il changelog in `PROJECT_LOG.md`.
- Ad ogni release su `app.py` aggiorna `VERSIONE_APP` e la lista `NOVITA` (MAJOR.MINOR.PATCH); `NOVITA` è per i giocatori: linguaggio semplice, niente dettagli tecnici. (→ R40)

## Modelli (regola valida per tutti i progetti)
- La sessione principale e l'esecuzione girano su Sonnet.
- Haiku per i lavori meccanici: lanciare test, ricerche nel codice, documentazione, rinomine.
- Opus per progettare, risolvere bug difficili e attività complesse non adatte a Sonnet o Haiku.
- Il capo progetto sceglie l'agente e il modello di ogni compito, coordina e non scrive codice.

## ECC — Everything Claude Code (16/11/2026)

Scelta dell'utente: il pacchetto **ECC** (plugin `ecc@ecc`, repo `affaan-m/ECC`, v2.2.3)
è attivo per intero in questo progetto: 71 agenti, ~400 skill, comandi e hook.

- **Installazione**: dichiarata in `.claude/settings.json` (`extraKnownMarketplaces` +
  `enabledPlugins`), quindi una sessione nuova la installa da sola. Se in una sessione
  locale non compare: `/plugin install ecc@ecc`. Regole ECC copiate in
  `.claude/rules/ecc/` (`common` + `python`), come indica ECC: un solo pacchetto di linguaggio.
  Il 22/11 tolte git-workflow, testing, development-workflow e python/testing (le scavalcava questo file: commit, prove, soglia 80%), per alleggerire il contesto; tolte anche performance, patterns, hooks e python/hooks, python/patterns (generiche, mai usate); si recuperano da git.
- **PRIORITÀ A ECC.** Quando una skill o un agente ECC e uno di un altro
  pacchetto fanno la stessa cosa, si usa quello ECC. Riferimenti principali:
  - agenti: `planner` e `architect` (prima di un lavoro non banale), `code-reviewer` e
    `python-reviewer` (dopo ogni modifica), `security-reviewer` (dati personali, login,
    chiavi), `tdd-guide`, `build-error-resolver`, `e2e-runner`, `refactor-cleaner`,
    `performance-optimizer`, `doc-updater`;
  - skill: `plan`, `tdd-workflow`, `verification-loop`, `code-review`, `security-review`,
    `e2e-testing`, `deployment-patterns`, `python-patterns`, `python-testing`.
  Le altre skill del progetto restano per ciò che ECC non copre.
- **Le regole di questo file vincono su ECC** in caso di conflitto: lingua italiana,
  "chiedere quando non si sa", stile dei commit (ECC propone `feat:`/`fix:`, qui
  resta lo stile già in uso), procedure di test e pubblicazione. ECC è uno
  strumento, non sostituisce le decisioni dell'utente.
- **Hook ECC (profilo `standard`)**: `gateguard` blocca la PRIMA modifica a ogni file e
  il primo comando Bash di ogni sessione finché non si presentano i fatti richiesti
  (chi usa il file, l'istruzione dell'utente citata): è voluto, si rispondono i fatti e
  si riprova. I dev server (`npm run dev`) partono dentro `tmux`. Per spegnerli in una
  sessione: `ECC_GATEGUARD=off`, oppure `ECC_HOOK_PROFILE=minimal`.
- **Costo**: il plugin completo aggiunge ~48k token fissi a ogni sessione (l'utente lo
  sa e l'ha scelto). Se il contesto diventa un problema, l'alternativa è l'installazione
  selettiva di ECC (`install.sh --target claude-project --profile ...`).
