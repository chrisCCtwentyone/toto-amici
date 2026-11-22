# Regole operative — testo completo

Testo completo delle regole operative; in `CLAUDE.md` c'è la versione breve.
Ogni voce `R<n>` corrisponde al rimando `(→ R<n>)` della versione breve.

### R1

- La Web App non scrive **mai** su Sheets — solo il bot Telegram scrive.

### R2

- `_archivio/` contiene script obsoleti tenuti come backup manuale — non sono più in uso, non reintrodurli.

### R3

- Non committare mai `credenziali.json`, `chiave_api.txt`, `.env`, `.streamlit/secrets.toml` (già in `.gitignore`).

### R4

- Prima di aggiungere una chiave/API key hardcoded in qualsiasi script di test, ricorda: il repo è pubblico su GitHub — vedi la sezione "Scoperte sicurezza" in `PROJECT_LOG.md` per i precedenti (chiavi trapelate in commit storici, mai completamente rimovibili dalla history senza rewrite).

### R5

- **Prima di ogni push che tocca la logica del bot, esegui i test**: `python3 -m pytest tests/ -v` (dipendenze: `pip3 install -r requirements-dev.txt`). Coprono normalizzazione pronostici, calcolo esiti, punteggi e parsing importi — cioè i punti dove il progetto ha già subito regressioni sui dati reali.

### R6

- **Mai far "vincere per default"**: se il codice non riconosce un pronostico, non deve indovinare. `controlla_esito` restituisce `ESITO_DA_VERIFICARE` e il bot avvisa l'admin; una schedina con righe da verificare non può essere dichiarata chiusa né generare pagamenti in Cassa.

### R7

- **Attenzione al formato numerico italiano** (`1.674,56`): usa sempre `estrai_numero()` lato bot, mai `float(x.replace(',', '.'))` — il punto delle migliaia ha già causato due bug, uno dei quali sugli importi in Cassa.

### R8

- **Pagina admin del sito (`#admin`): il Worker è solo un ponte, decide il bot.** Il link viene da `/admin` (codice casuale, 12 ore; in KV solo l'impronta SHA-256 in `admin_sessione_<hash>`, con chi l'ha chiesto). `/api/admin/*` passa la richiesta così com'è al bot (`/admin/chi-sono`, `/admin/correggi`), che controlla il codice e che quell'admin sia ancora in `ADMIN_IDS`, e applica con `esegui_correggi`: lo **stesso** codice di `/correggi`. Una funzione nuova per gli admin va prima in `esegui_correggi` (o in un nucleo condiviso simile) e poi esposta da entrambe le parti: mai una seconda implementazione nel Worker, e mai il Worker che scrive su Sheets.

### R9

- **I risultati inseriti a mano valgono a ogni calcolo**: stanno nel foglio `Stato` (`risultati_manuali`) e `esegui_calcolo_risultati` li applica sopra Football-Data, anche su un FINISHED. Non applicare un risultato manuale solo dentro una chiamata: il 06/11/2026 il 2-1 di Venezia-Udinese non ha raggiunto 6 schedine entrate nel calcolo dopo.

### R10

- **Mai decidere su `len(riga)` per una riga letta da Sheets**: `values.get` non restituisce le celle vuote in fondo, quindi una riga valida può arrivare corta. Completala (`riga + [""] * (9 - len(riga))`) e decidi sul contenuto. `len(riga) < 6` scartava in silenzio le schedine del sito, che non hanno la quota: 60 righe di G11 mai calcolate (06/11/2026). Nei test usa righe tagliate come le restituisce Sheets, non complete.

### R11

- **Mai filtrare una giornata per sottostringa**: usa `riga_e_della_giornata()`. `str(giornata) in str(cella)` trova "1" dentro "Giornata 12" — ha causato un bug che riscriveva gli esiti di 13 giornate (Sessione 13).

### R12

- **Rate limit Football-Data: 10 richieste/minuto.** Non chiamare l'API dentro un ciclo sulle giornate: per i nomi squadra usa `scarica_squadre_serie_a()` (una sola chiamata per stagione).

### R13

- **Chiamate a servizi esterni**: usa sempre `richiedi_con_retry()` da `api_utils.py` invece di `requests.get()` diretto — copre i blip di rete transitori con retry/backoff, sia in `app.py` che in `bot_telegram.py`.

### R14

- **Testo non scritto da noi in un messaggio Markdown**: passa sempre da `escape_markdown()` (output IA, nomi partita, pronostici). I pronostici normalizzati contengono underscore per costruzione (`OVER_2.5`, `1+OVER_2.5`) e in Markdown legacy l'underscore apre il corsivo: con un numero dispari Telegram rifiuta l'intero messaggio ("can't find end of the entity"). Ha bloccato il caricamento delle schedine di Giornata 3 (Sessione 15). Regola generale: un errore di *formattazione* non deve mai far buttare via un lavoro riuscito — prevedi un fallback senza `parse_mode`.

### R15

- **CSS dentro `st.html`: niente parentesi angolari nei commenti.** `st.html` passa da DOMPurify, che elimina l'**intero** blocco `style` se il suo testo contiene qualcosa che somiglia a un tag (una parentesi angolare seguita da lettera o barra), per esempio un commento che cita le celle `th`/`td` scritte come tag. Non dà nessun errore: le regole semplicemente non arrivano nella pagina. Ha fatto sparire bordi e colonna fissa del Confronto Giocate (Sessione 19). Una modifica estetica va verificata sulla dashboard vera (`preview_start` con `dashboard`), non su un HTML ricostruito a parte, che salta proprio la sanificazione.

### R16

- **JSON dell'IA: mai fidarsi della forma.** Passa sempre `response_schema=SCHEMA_SCHEDINA` nella chiamata e leggi gli eventi **solo** con `estrai_eventi_per_categoria()`, mai con `dati.get("eventi", dati).get(categoria, [])`. Lo stesso modello restituisce le categorie dentro `eventi` in una richiesta e al primo livello in quella dopo; un lookup a chiave esatta trova 0 eventi **senza errore**, e il bot presenta una schedina piena come vuota con il tasto "Salva" attivo (Sessione 15). Regola generale: un risultato vuoto dall'IA va trattato come **fallimento da segnalare e loggare**, mai come dato valido da confermare.

### R17

- **Chiamate a Gemini**: usa `chiama_gemini_con_fallback()`, che scorre la catena `MODELLI_GEMINI`. Non passa né da `richiedi_con_retry()` né da `num_retries` — è un terzo client ancora diverso (SDK `google-genai`). **Non ridurre la catena a un solo modello**: il 02/09/2026 la congestione si spostava tra i modelli nel giro di minuti (`gemini-flash-latest`: 2s in un test, 503 dieci minuti dopo), quindi riprovare *lo stesso* modello non serve — il primo tentativo di correzione, 3 retry in 6 secondi, non risolse nulla. **Quota esaurita (429) e sovraccarico (503) sono due guasti diversi**: sul 429 si aspetta il `retryDelay` di Google (solo se ≤ 45 s, una volta) o si passa subito al modello dopo, mai 2 retry a 2 s; l'errore finale è `GeminiQuotaEsaurita` (sottoclasse di `GeminiSovraccarico`) e va detto all'admin come "quota", non "sovraccarico" (16/10/2026). Ogni chiamata deve avere `http_options=types.HttpOptions(timeout=TIMEOUT_GEMINI_MS)`: senza tetto un modello saturo blocca il bot per oltre un minuto e mezzo (96s misurati). Prima di cambiare il modello primario verifica la **qualità di lettura**, non solo la velocità: c'è uno script di riferimento nel changelog di Sessione 15 (schedina sintetica a 10 eventi con le insidie note — "U 2.5", "Entrambe segnano: Sì", "GG").

### R18

- **Gli admin sono più di uno: mai `ADMIN_ID` in un handler.** `ADMIN_ID` è solo l'**owner** (`/setkey` e `/archiviastagione`); chi può usare il bot lo dicono `e_admin()` e `e_owner()`, e le notifiche passano da `avvisa_admin()`. Prima di scrivere un `send_message`, chiediti a chi serve quel messaggio: una **notifica schedulata** va a tutti (`avvisa_admin(context, testo)`), la **risposta a un'azione** va a chi l'ha fatta (`destinatari=update.effective_user.id`) — mandarla a `ADMIN_ID` significa far sparire la correzione dagli occhi di chi l'ha appena fatta. Se l'azione tocca punteggi o Cassa, aggiungi `traccia_azione()` per gli altri. Due test in `tests/test_multi_admin.py` leggono il **sorgente** e falliscono se ricompare `chat_id=ADMIN_ID` o `effective_user.id != ADMIN_ID`: è una regressione che non dà nessun errore a runtime — il secondo admin semplicemente smette di ricevere quella notifica.

### R19

- **Due admin possono lavorare insieme: il controllo anti-doppione da solo non basta.** `scrivi_su_sheets_con_regole` rilegge il foglio e poi scrive: fra le due cose passa circa un secondo, e due salvataggi simultanei trovavano entrambi il posto libero. Ogni scrittura di una schedina va dentro `lock_salvataggio_schedina()` — il bot è un processo solo, non serve altro. Il caso più frequente però è un altro: due admin che caricano **prima** di salvare, quando su Sheets non c'è ancora niente da trovare; lo copre il registro `LAVORAZIONI_IN_CORSO`, che è un **avviso e non un lucchetto** (chi sta caricando può abbandonare, e bloccare la schedina sarebbe peggio del problema). Il controllo anticipato `schedina_gia_nel_foglio()` serve solo a non sprecare una chiamata a Gemini: se Sheets non risponde **deve lasciar passare**, perché la guardia vera è quella al salvataggio.

### R20

- **Stato che deve sopravvivere a un riavvio: foglio `Stato`, non una variabile globale.** Su Render il disco è effimero e il processo riparte a ogni deploy, quindi una variabile di deduplica in RAM si azzera e il bot rimanda cose già mandate (è successo al riepilogo WhatsApp). Usa `leggi_stato()` / `scrivi_stato()`, che tengono un foglio a due colonne riscritto **per intero** — mai per indice di riga. Regola: **lo stato non è mai più importante del lavoro**. Se il foglio non si legge o non si scrive, l'operazione va avanti lo stesso: si perde la protezione contro il doppio invio, non il messaggio. E quando lo stato è legato alla stagione (un numero di giornata), azzeralo in `archivia_stagione()`, altrimenti la Giornata 5 dell'anno dopo viene scambiata per già fatta.

### R21

- **Svegliare il sito Streamlit con un ping HTTP non funziona, e fallisce in silenzio.** Streamlit Community Cloud addormenta un'app dopo **12 ore senza visite**, e conta le sessioni browser reali, non le richieste HTTP: un `GET` all'URL riceve `200` da un guscio statico senza mai raggiungere il container, quindi un cron che "pinga il sito" sembra funzionare e non fa niente. Serve un browser headless (Playwright/Selenium), che **non va messo sul bot**: Chromium su 512 MB di Render è esattamente il tipo di consumo che faceva uccidere il processo. Se il sito deve essere sveglio per una data, aprilo a mano.

### R22

- **Gli importi della Cassa sono arrotondati a mano, di proposito.** Il bot scrive in Cassa la metà esatta della vincita potenziale; poi gli admin correggono l'importo con quanto il giocatore ha versato davvero, arrotondato (G1 PAOLO 427,85 → 430,00; G8 VINCENZO 156,74 → 150,00 e DAVIDE 151,55 → 150,00, con «Saldo Totale» ricalcolato). Non riportare mai un importo alla metà esatta e non segnalarlo come errore: il verificatore indipendente (`scripts/verifica_punteggi_indipendente.py`) mostra queste righe come differenza d'importo, ed è atteso. Il fondo vero è la somma delle «Entrate» del foglio Cassa (il bot non riscrive righe già presenti: la deduplica è sulla descrizione).

### R23

- **Football-Data può cambiare un risultato FINISHED per ore, anche in modo sbagliato.** Parma-Torino del 19/10/2026: 0-3 alle 23:00, 1-3 (falso) dalle 00:25, poi «da giocare», di nuovo 1-3, e 0-3 definitivo solo alle 02:20. Per questo `task_aggiornamento_automatico` ricalcola anche la **giornata precedente** a ogni giro: un dato sbagliato letto in un momento sfortunato si corregge al giro dopo. Un'attesa fissa dal calcio d'inizio fu provata e tolta (non garantiva nulla: il dato falso è durato fino a 5h35 dal via). **Prima di dichiarare un errore di punteggio, confronta il risultato con una seconda fonte** (sito della Serie A): il 20/10 un controllo basato solo su Football-Data segnalò 7 "errori" che non esistevano. Per un controllo totale: `scripts/scarica_dati_verifica.py` + `scripts/verifica_punteggi_indipendente.py`.

### R24

- **Il nome partita si abbina SOLO con `statistiche.abbina_partita_con_ordine()` (o `abbina_partita`), mai con `split('-')` o prefissi.** Gemini a volte omette il trattino ("Atalanta Venezia"): un `split('-')` sollevava `ValueError` e faceva saltare il calcolo dell'intera giornata per tutti (Giornata 6, 09/10/2026). La funzione accetta ogni separatore (o nessuno), suffissi e ordine invertito, e restituisce `None` se la partita non e' UNICA: nel calcolo quella riga diventa `ESITO_DA_VERIFICARE`, mai vinta per default e mai un'eccezione che ferma le altre righe (invariante in `tests/test_invarianti.py`).

### R25

- **Il bot dorme di proposito dalle 02:00 alle 07:30** (`PAUSA_NOTTURNA_*`, Sessione 26): tenuto sveglio 24/7 consuma 744 delle 750 ore gratuite mensili di Render. Non mettere job schedulati in quella fascia (non girerebbero: `run_daily` non recupera gli orari persi), e non rimettere stato di deduplica in RAM: il processo riparte ogni mattina, quindi va nel foglio `Stato`. Il risveglio lo fa il **Cron Trigger del Worker Cloudflare** (`frontend/worker/sveglia.ts`, ogni 10 minuti fuori dalla pausa, attesa fino a 2 minuti) — un messaggio Telegram non basta, il bot usa il polling. **Ma dal 10/11/2026 Render risponde 429 al Worker e NON accende un bot spento** (verificato il 20/11 sui log di Worker e Render): il Worker tiene sveglio un bot acceso, non ne riaccende uno spento. Per questo la pausa è sospesa fino al 31/12 (prolungata il 22/11: a dicembre 744 ore delle 750, quindi pochi deploy); un bot spento si sveglia a mano con `curl https://toto-amici-bot.onrender.com/`. **La fascia della pausa è scritta in due posti** (`PAUSA_NOTTURNA_*` nel bot e `INIZIO/FINE_PAUSA_MIN` in `sveglia.ts`): se cambia, cambiala in entrambi. cron-job.org **non** va usato per il risveglio: gratuito si arrende a 30 s e il bot ne impiega ~53 per partire (02/11/2026, bot rimasto spento fino alle 14:50). **Attenzione: la pausa funziona solo se cron-job.org NON pinga di notte.** Ad ottobre 2026 cron-job.org pingava ogni 10 minuti 24 ore su 24: il bot non ha mai dormito (memoria presente in ogni fascia oraria, ping alle 02:00-07:30 nei log), ha consumato tutte le 744 ore del mese e Render l'ha sospeso alle 00:53 del 01/11 ("Free Tier Usage Exceeded"); cron-job.org, trovando il servizio giù, ha disattivato il job. Dal 02/11 il ping esterno lo fa il Worker (cron-job.org da lasciare disattivato). Mesi da 31 giorni senza pausa = 744 ore + le sovrapposizioni dei deploy: oltre il limite.

### R26

- **La configurazione del sito si legge con `segreto()`, mai con `st.secrets[...]` diretto.** Streamlit Cloud passa i segreti via `secrets.toml`, Render e gli altri host come variabili d'ambiente, e `st.secrets` **non** legge l'ambiente. Peggio: senza il file dei segreti `st.secrets` **solleva** invece di restituire vuoto, quindi una riga scoperta fa morire l'intera pagina. `segreto()` prova entrambe le fonti (e anche il nome in MAIUSCOLO, convenzione dei pannelli env). Serve davvero: il 04/10/2026 l'account GitHub è stato sospeso, Streamlit Cloud ha smesso di poter leggere il repo — **deploya solo da GitHub, non supporta GitLab né Bitbucket** — e il sito ha dovuto cambiare host di corsa.

### R27

- **Chiamate a Google Sheets**: passa sempre `num_retries=3` a `.execute()` (es. `service.spreadsheets().values().get(...).execute(num_retries=3)`). Non passa da `richiedi_con_retry()` — è un client HTTP diverso (`googleapiclient`) con un proprio meccanismo di retry integrato. Dimenticarlo ha causato un 503 in produzione (Sessione 12).

### R28

- **Quando correggi un bug, chiediti se esiste una *proprietà* più generale da bloccare** in `tests/test_invarianti.py` (es. "ricalcolare la giornata N non tocca altre giornate"), oltre al test sul caso specifico: il bug della sottostringa è sopravvissuto a 145 test perché nessuno verificava l'invariante.

### R29

- **Il bot su Render viene spento dopo 15 minuti senza traffico HTTP in ENTRATA** (le chiamate che il bot fa *verso* Telegram non contano). Lo tengono vivo `task_autoping` ogni 5 min e il Cron Trigger del Worker ogni 10 min: non allungare quell'intervallo, con 10 min basta un ping perso per superare i 15 e far spegnere il servizio (Sessione 14).

### R30

- **Memoria: le foto, non i dati — ma solo in teoria.** Misurato in Sessione 16: una stagione intera di `Giocate` (6080 righe) occupa **1,6 MB**, una foto 4032x3024 **non compressa** ne costa **46,7** nel momento della decodifica. Le foto vanno comunque aperte con `originale.draft('RGB', DIMENSIONE_MAX_FOTO)` **prima** di `convert()` — resta corretto farlo, è gratis e riduce il caso peggiore. Ma **quel caso peggiore non si verifica mai nell'uso reale**: l'unico handler di ricezione è `filters.PHOTO` (non `filters.Document`), quindi Telegram comprime sempre le foto a ~1280px prima di consegnarle al bot (Sessione 17). Non ottimizzare le letture di Sheets per risparmiare memoria: il guadagno è irrilevante e si toccherebbe la scrittura per indice di riga, la stessa area del bug che riscrisse 13 giornate.

### R31

- **Il problema di memoria su Render è RISOLTO, e verificato con i dati** (Sessione 18): prima della correzione la memoria saliva senza mai scendere fino a 490–533 MB e il processo veniva ucciso circa una volta al giorno; dopo, oscilla fra 150 e 320 MB scendendo da sola, con picco stabile a ~410 MB e **zero riavvii in 5 giorni**. La causa era la memoria non restituita all'OS dalle arene dei thread glibc; i job schedulati erano solo la goccia finale, non la causa. Se il problema si ripresentasse, cerca nei log `memoria X MB -> Y MB dopo il rilascio` (scritta da `esegui_calcolo_risultati`, che gira più volte al giorno): se Y non scende mai sotto X su Linux, allora `malloc_trim` ha smesso di funzionare e va indagato da capo — **non** riesumare le ipotesi già escluse con misure (foto grandi, Sessione 16; orario dei job, Sessioni 15 e 18).

### R32

- **Prima di ogni push che tocca il calcolo dei risultati, esegui il dry-run**: `python3 scripts/dry_run_non_regressione.py 1 2 3`. Ricalcola le giornate indicate sui dati VERI e confronta cella per cella con quanto già scritto, senza scrivere nulla. I test in `tests/` girano su dati finti: questo è il controllo che intercetta le regressioni sulle combinazioni reali (Sessione 18).

### R33

- **Prima di ottimizzare, misura.** In Sessione 16 l'ipotesi "la memoria cresce con le giornate" era plausibile, condivisa e sbagliata: due minuti di misura hanno spostato il lavoro sul bersaglio giusto. Vale anche per gli strumenti diagnostici: `/diagnostica` al primo test dichiarava morti tutti i modelli IA con una soglia troppo stretta — verifica sempre che un allarme sia vero prima di pubblicarlo, perché uno strumento che grida al lupo è peggio di nessuno strumento.

### R34

- **Il sito non deve mai mostrare un errore tecnico ai giocatori.** `.streamlit/config.toml` ha `client.showErrorDetails = "none"` (in locale si riattiva con `--client.showErrorDetails=full`) e l'import di `statistiche.py` in `app.py` è dentro un `try/except ImportError` che mostra una pagina "Aggiornamento in corso". La modalità manutenzione (`MANUTENZIONE`) **non** copre questo caso: l'errore avviene sugli import, prima che il codice arrivi a leggerla.

### R35

- **Streamlit Cloud non ricarica i moduli importati da `app.py`** (es. `statistiche.py`): dopo il push riesegue il nuovo `app.py` con la vecchia copia del modulo in memoria, e se `app.py` importa una funzione nuova il sito va in `ImportError` (Sessione 20). Quando un push cambia `statistiche.py` o `api_utils.py`, ricorda all'utente di fare **"Reboot app"** da Streamlit Cloud.

### R36

- **Giocatori ritirati**: restano in Classifica con il suffisso ` (RITIRATO)` nel nome, mai con una riga vuota di separazione nel foglio (manderebbe in errore la riscrittura della Classifica del bot). La separazione la fanno sito e riepilogo WhatsApp. Procedura completa nel changelog di Sessione 20.

### R37

- **La pubblicazione dello snapshot su Cloudflare KV non deve mai far fallire il lavoro** (calcolo, salvataggio schedina, job): ogni eccezione si logga e si ferma lì, e senza le tre variabili `CLOUDFLARE_*` è spenta in silenzio. **Se lo snapshot non è allineato (dati illeggibili, scrittura KV fallita) il `segnale` NON si scrive**: `ultimo_controllo_il` dice «ho verificato e sono allineato», e scriverlo lo stesso nasconderebbe il guasto all'avviso «dati vecchi» del sito, che deve scattare da solo dopo 2 ore. La pubblicazione usa un **client Sheets suo** (`nuovo_client_sheets()`, costruito a ogni giro e chiuso), mai `connetti_sheets()`: httplib2 non è thread-safe e la pubblicazione gira in un thread che può sovrapporsi al calcolo, cioè al percorso che scrive punti e Cassa. Nuove scritture del bot che cambiano dati visibili: aggiungi `programma_pubblicazione(context)` dopo la scrittura riuscita.

### R38

- **Schedine dal sito (scheda «Gioca», in prova dal 31/10/2026): una schedina non deve MAI essere leggibile dagli altri giocatori prima della scadenza** (prima partita della giornata meno 5 minuti): è l'unico motivo per cui la funzione esiste (i giocatori copiavano le schedine pubblicate prima). Il Worker le tiene in KV (`consegna_G<n>_NOME`) e `/api/consegne` restituisce solo nomi e orari finché la giornata è aperta; la scadenza la controlla l'ora del **server**, mai quella del browser. Giornata aperta e scadenza le calcola il bot (`giornata_aperta()`, sulla prima partita di **tutta** la giornata, così un recupero futuro non riapre una giornata vecchia) e le pubblica in KV a ogni giro di pubblicazione. Le password le crea solo il bot (`/password NOME`), in KV c'è solo l'impronta (SHA-256 di sale + password, uguale in `impronta_password` e `improntaPassword`: un test in Python e uno in TypeScript usano lo stesso vettore); la password in chiaro va solo all'admin che l'ha chiesta. Contatore dei tentativi sbagliati **in memoria**, mai in KV: uno spam brucerebbe le 1.000 scritture/giorno che servono allo snapshot. **Alla scadenza le schedine del sito vanno nel foglio da sole** (`task_importa_schedine_sito`, ogni 10 min, idempotente, **tutto in un solo `to_thread`**: un thread per giocatore ha fatto riavviare il bot ogni 4-5 minuti il 06/11/2026; freno di 3 tentativi nel foglio `Stato` e `/importa G<n>` per riprovare; passa sempre da `scrivi_su_sheets_con_regole` dentro il lock, quindi una schedina gia' nel foglio non si raddoppia; se c'e' gia' la foto vale la foto e si segnalano le differenze). «Compila dalla foto» (`/api/leggi-foto`, `worker/foto.ts`): il Worker chiama Gemini con la sua catena di modelli (**da tenere allineata a `MODELLI_GEMINI` del bot**), non fa mai JSON.parse del base64 (10 ms di CPU) e scarta tutto cio' che non passa le regole della schedina; la lettura riempie solo il modulo, il giocatore deve confrontarla con la foto e confermare. La quota la scrive il giocatore per ogni partita; `quota_alta` lo ricalcola il Worker, mai fidarsi del client. Correzioni degli admin con `/correggi NOME ...` (vincita, quota esatta `R quota 1,85`, stella quota ≥ 3,50, pronostico: «vale la bolletta»), **solo per giornate già chiuse e non ancora nel foglio** (dopo l'importazione si corregge il foglio). Unica eccezione la quota esatta, ammessa anche dopo l'importazione: va **prima nel foglio** (solo la cella F della riga trovata con `abbina_partita`, dentro `lock_salvataggio_schedina`), poi nella copia KV, poi si ricalcola la giornata. Gli admin vedono tutte le schedine, anche a giornata aperta, solo con `/schedine` (richiesta dei giocatori, 05/11/2026), che avvisa gli altri admin: mai esporle su un endpoint del sito. Analisi e decisioni in `docs/ANALISI-SCHEDINE-SEGRETE.md`.

### R39

- Dopo ogni sessione di modifiche rilevanti, aggiorna il changelog in `PROJECT_LOG.md`.

### R40

- Ad ogni release pubblicata su `app.py`, aggiorna anche `VERSIONE_APP` e la lista `NOVITA` in cima al file (schema MAJOR.MINOR.PATCH: MAJOR = redesign importante, MINOR = nuove funzionalità, PATCH = fix minori). `NOVITA` è per i giocatori: linguaggio semplice, niente dettagli tecnici — quelli restano nel changelog di `PROJECT_LOG.md`.
