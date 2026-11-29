# Bot su Cloudflare, tappa 3: webhook, conversazioni, lavori programmati

Documento di progetto della tappa 3 (22/11/2026), scritto dall'agente architect (Opus) senza misura della CPU sul Worker vero.
Base letta: branch `bot-cf-tappa2` (worktree `/Users/silviochristianbenanti/Desktop/Toto_Amici_tappa2`), le regole in `docs/REGOLE-OPERATIVE-DETTAGLIO.md` e il TODO in `PROJECT_LOG.md` (righe 1009-1014).

## Decisioni principali

- **Un Worker nuovo e separato**, `toto-amici-bot-cf`, con una configurazione sua (`frontend/wrangler.bot.jsonc`).
  - Non ha binding KV, non ha assets e il suo Cron Trigger è distinto da quello del sito.
  - Il Worker di produzione `toto-amici` resta com'è e non viene ripubblicato.
- **Tutto lo stato sta in un solo Durable Object con SQLite** (`BotDO`, istanza unica): conversazioni, ultimo `update_id`, token Google, segnalibri dei lavori, coda dei passi e risultati intermedi. KV è scartato.
- **Il lavoro pesante si divide in passi brevi, uno per invocazione**, concatenati con l'alarm del DO. Ogni passo deve stare entro 5 ms di CPU (margine del 50%). L'unica eccezione dichiarata è il rinnovo del token: si può ripetere, è isolato e scade solo dopo 60 minuti.
- **Webhook solo su un bot di prova creato con BotFather.** Il bot vero resta in polling su Render (`app.run_polling(timeout=30)`, riga 4773).
- **Il bot di tappa 3 non scrive niente in produzione.**
  - Sheets: si legge con un service account a parte, autorizzato su Google come "Visualizzatore". Così l'impossibilità di scrivere la garantisce Google, non solo il codice.
  - KV: nessun binding.
  - Ogni calcolo diventa un **confronto**: tre minuti dopo il calcolo di Render, il bot rilegge il foglio, ricalcola e conta le differenze. È già il "doppio binario" della tappa 4, ma in sola lettura.
- **Due Cron Trigger su cinque per l'intero account**: il `*/5` del sito, già esistente, più un `*/5` del bot nuovo. Gli orari si decidono nel codice sull'ora di Roma.

## Premessa: limiti del piano gratuito usati in questo progetto

Nessuno è stato riverificato sulla documentazione Cloudflare in questa sessione. La colonna "Certezza" dice quanto ci si può contare.

| Limite | Valore preso | Certezza |
|---|---|---|
| CPU per invocazione Worker (fetch e cron) | 10 ms | Alta: è anche la base delle misure di tappa 2 |
| Richieste Worker al giorno (per account) | 100.000 | Alta, da riverificare |
| Subrequest per invocazione | 50 | Alta, da riverificare |
| Cron Trigger per account | 5 | Alta, da riverificare |
| Scritture KV al giorno (per account, condivise con lo snapshot) | 1.000 | Alta, è già un vincolo noto del progetto (R38) |
| Durable Objects sul piano gratuito | Solo backend SQLite | Media: introdotto nel 2025, da verificare |
| DO: richieste al giorno | 100.000 | Media |
| DO: durata al giorno | 13.000 GB-s | Media |
| DO: righe scritte al giorno | 100.000 | Media |
| DO: righe lette al giorno | 5 milioni | Media |
| DO: spazio | 5 GB | Media |
| **CPU per richiesta DO e per alarm sul piano gratuito** | Sconosciuta: 10 ms o 30 s | **Bassa: si misura alla tappa 3, passo 2** |
| Se il tempo "in memoria senza lavoro" conta nei GB-s | Sconosciuto | Bassa: il progetto evita di svegliare il DO senza motivo |
| CPU di avvio (global scope) esclusa dalla CPU della richiesta | Data per buona in `prova-cpu.ts` | Media, da misurare |
| `ctx.waitUntil` | Tempo reale in più (~30 s), **nessuna CPU in più** | Alta |
| Service binding verso un altro Worker dello stesso account | Gratuito | Media |
| Fetch diretto `workers.dev` → `workers.dev` dello stesso account | Possibile errore 1042 | Bassa: per questo si usa il service binding |
| `crypto.subtle.timingSafeEqual` disponibile nei Workers | Sì | Media |
| Timeout di Telegram per la risposta al webhook | Non documentato con precisione | Bassa: si risponde subito, quindi non conta |
| Queues e Workflows sul piano gratuito | Non so | Non usati |

Misure reali del progetto (tappa 2, `frontend/worker/prova-cpu.ts`, CPU letta da `wrangler tail`):

| Operazione | Freddo | Caldo |
|---|---|---|
| Firma JWT | ~7,9 ms | ~1 ms |
| Parse del batchGet (~400 KB) | ~0,8 ms | |
| `calcolaGiornata` su ~6.200 righe | ~9-10 ms | |

L'attesa delle fetch non conta come CPU.

---

## 1. Budget di CPU e come dividere il lavoro

### Il problema

Un giro di `task_aggiornamento_automatico` (`bot_telegram.py:2751`) fa in sequenza:

- giornata corrente;
- calcolo della giornata N;
- calcolo della giornata N-1 (righe 2774-2776);
- impronta del report (riga 2783).

Su Cloudflare vorrebbe dire, nel caso peggiore e a freddo: token (7,9) + parse (0,8) + due calcoli (9-10 ciascuno), circa 28 ms. Quasi tre volte i 10 ms. Anche un solo calcolo a freddo (9-10 ms) è già al limite, senza margine.

### Opzioni valutate

| Opzione | Pro | Contro | Esito |
|---|---|---|---|
| Token firmato da un cron separato, conservato | Toglie i 7,9 ms dal percorso caldo | Da solo non basta, il calcolo resta a 9-10 | **Preso**, come passo a sé |
| Lettura separata dal calcolo | Il parse e il filtro escono dal passo di calcolo | Serve un posto per il risultato intermedio | **Preso** |
| Calcolo diviso per giornata | N e N-1 in due invocazioni | Nessuno | **Preso** |
| Calcolo diviso per giocatore | Passi piccolissimi | Va cambiato `calcolaGiornata`, verificato con zero differenze su 5.742 scritture (tappa 2). La classifica e la Cassa si calcolano su tutti i giocatori insieme | **Scartato** in tappa 3. Ultima spiaggia, solo se le misure lo impongono |
| Risultati intermedi in KV | Già in uso | Le 1.000 scritture al giorno sono di tutto l'account e servono allo snapshot. Consistenza eventuale | **Scartato** |
| Risultati intermedi nel DO | Consistenza forte, 100.000 righe al giorno, l'alarm fa da catena | Limite di CPU del DO da verificare | **Preso** |
| Auto-fetch (il Worker chiama se stesso) | Ogni chiamata ha CPU nuova | Possibile blocco `workers.dev` verso se stesso (1042), nessuno stato, gestione dei tentativi a mano | Scartato |
| Queues o Workflows | Catena gestita | Disponibilità sul piano gratuito non certa | Scartato: non servono, l'alarm del DO fa lo stesso |
| `ctx.waitUntil` | Allunga il tempo reale | **Nessuna CPU in più** | Usato solo per rispondere subito al webhook (sezione 2), mai per dividere la CPU |

### Scelta: coda di passi nel DO, un passo per alarm

Il DO tiene una lista `coda` di voci `{quando, passo, argomenti}`. L'alarm del DO punta sempre alla voce più vicina. Ogni `alarm()` è un'invocazione nuova, con la sua CPU:

1. prende la prima voce scaduta;
2. la esegue;
3. salva il risultato;
4. accoda il passo seguente e rimette l'alarm.

Un solo percorso di codice va bene in entrambi i casi:

- se la misura del passo 2 (sezione 8) dice che una richiesta DO ha 30 s, la catena funziona lo stesso, al costo di qualche centinaio di millisecondi di attesa tra un passo e l'altro;
- se ha 10 ms, la catena è indispensabile.

Non ci sono due varianti da mantenere.

**Catena del confronto risultati**, che sostituisce un giro di `task_aggiornamento_automatico`:

| Passo | Cosa fa | CPU attesa |
|---|---|---|
| `token` | Se il token Google scade entro 10 minuti: firma il JWT, fa la POST e lo salva. Altrimenti non fa niente | 7,9 freddo / 1 caldo. **Eccezione al 50%**, motivata più sotto |
| `leggi` | Una fetch per la giornata corrente e una per le partite di N e N-1 su Football-Data. Un batchGet con `RANGE_CALCOLO` (`worker/sheets.ts`) e `leggiSheetIdGiocate`. Filtro delle righe di Giocate di N e N-1 con `rigaEDellaGiornata` (`calcolo.ts:324`, R11), salvate come coppie `[indice originale, riga]`. Salva tutto nel DO | 0,8 di parse + filtro: **da misurare** |
| `calcola:N` | Ricostruisce un array **sparso** (`righe[indice] = riga`) e chiama `calcolaGiornata` (`calcolo.ts:438`) senza modificarlo. Il `forEach` della riga 461 salta i buchi, quindi `idx` resta l'indice vero del foglio. Così i range `Giocate!G{idx+1}` e i `startRowIndex` degli stili (riga 456) restano giusti con circa 160 righe al posto di 6.200 | **Da misurare**, obiettivo ≤ 5 |
| `calcola:N-1` | Come sopra | Come sopra |
| `confronta` | Confronta le celle calcolate con i valori attuali di G e I (appena scritti da Render), la classifica calcolata con quella letta, e controlla che `cassaNuove` sia vuoto. Compone il report e lo manda alla chat di prova (Markdown, con fallback senza `parse_mode`, R14) | Meno di 1 |

Altri due accorgimenti sul passo di calcolo, da misurare:

- **JIT caldo all'avvio.** Nel global scope del modulo si esegue una volta `calcolaGiornata` su una giornata sintetica minuscola (calcolo puro, senza I/O), come `prova-cpu.ts` prepara i dati in global scope. Se la CPU di avvio non conta nella richiesta, il primo calcolo vero parte già compilato.
- **Se dopo filtro e riscaldamento un passo di calcolo resta sopra 5 ms**, ci si ferma e si decide con l'utente. Non si tocca `calcolo.ts` in tappa 3.

### Perché il token è un'eccezione accettabile

La firma è isolata in un passo che non fa altro. Se supera il limite, l'alarm viene ritentato e il token vecchio vale ancora fino a 10 minuti, perché il rinnovo parte quando ne mancano 10 alla scadenza di 60. Il fallimento quindi non si vede. Inoltre il `CryptoKey` importato si tiene in memoria del modulo, insieme al token che `ottieniToken` già conserva: a caldo si paga solo la firma (~1 ms).

### Percorsi brevi, senza catena

- **Webhook (Worker):** controlla l'header, chiama il DO in `waitUntil` e risponde 200. Meno di 0,5 ms.
- **Cron (Worker):** calcola l'ora di Roma e consulta la tabella dei lavori. Sveglia il DO solo se un lavoro è dovuto (vedi sezione 4). Meno di 0,5 ms.
- **Passo di conversazione (DO):** parse di un update da pochi KB, un passo della macchina a stati, una `sendMessage`. Meno di 2 ms.
- **Comandi che leggono Sheets** (`/status` e simili): passano per la catena `token` → `leggi-piccola` → `rispondi`.

---

## 2. Webhook Telegram

### Flusso

1. Telegram fa una POST su `/telegram` del Worker `toto-amici-bot-cf`.
2. Il Worker:
   - accetta solo POST su quel percorso: tutto il resto riceve 404;
   - legge l'header `X-Telegram-Bot-Api-Secret-Token`, controlla che la lunghezza sia uguale e lo confronta con `crypto.subtle.timingSafeEqual` contro il segreto `TELEGRAM_SECRET`. Se non corrisponde risponde 403 senza toccare il DO;
   - rifiuta un corpo oltre 1 MB (gli update di testo e callback sono piccoli);
   - con `ctx.waitUntil(stub.riceviUpdate(corpo grezzo))` passa il corpo **senza fare JSON.parse nel Worker**, come `index.ts` già fa con i corpi KV;
   - **risponde subito 200.** La risposta veloce rende irrilevante il timeout di Telegram, che non è documentato bene.
3. Il DO:
   - fa il parse;
   - **dedup:** se `update_id` è minore o uguale a `ultimo_update_id` in memoria, scarta l'update;
   - altrimenti scrive `ultimo_update_id` e lo gestisce.

   Gli update si gestiscono in serie con una catena di promise in memoria del DO. Il DO non blocca da solo durante una fetch (gli input gate tengono solo durante le operazioni sul proprio storage). Senza questa catena, due tocchi rapidi dello stesso admin leggerebbero lo stesso stato e uno dei due andrebbe perso.

### Impostazione con `setWebhook`, che fa l'utente

- `secret_token`: 64 caratteri casuali (`A-Za-z0-9_-`).
- `allowed_updates`: `message` e `callback_query`, gli unici tipi che gestiscono gli handler alle righe 4692-4759.
- `max_connections`: 1. Telegram consegna un update alla volta e in ordine, quindi la dedup sull'ultimo `update_id` è corretta. Con il valore predefinito di 40 consegne in parallelo arriverebbero fuori ordine e verrebbero scartate per errore.
- `drop_pending_updates`: true alla prima impostazione.

### Garanzie e limiti

- **Al più una volta.** Il 200 parte prima che il lavoro sia finito: se il DO fallisce, l'update è perso e si scrive nel log. È lo stesso comportamento del polling di PTB, che conferma l'offset prima di gestire l'update.
- **Il lavoro dentro `waitUntil` ha circa 30 s di tempo reale.** Un passo di conversazione dura uno o due secondi (Football-Data, Telegram). Tutto ciò che può durare di più va nella coda dell'alarm.
- **Autorizzazione:** come sul bot vero, gli update di chi non è admin si ignorano in silenzio (`e_admin`, righe 121-135). Le liste degli ID sono segreti del Worker, nello stesso formato di Render.

### Come provarlo senza toccare il bot vero

- Telegram ammette polling **oppure** webhook per lo stesso bot, non entrambi. Con un webhook impostato, `getUpdates` risponde 409 e il bot su Render si fermerebbe. Quindi **in tappa 3 non si chiama mai `setWebhook` con il token vero.**
  - Il segreto del Worker si chiama `TELEGRAM_TOKEN_PROVA` di proposito.
  - Prima di `setWebhook` l'utente chiama `getMe` con quel token e controlla che lo username sia quello del bot di prova.
- **Bot di prova:** nuovo bot da BotFather (gratuito). Gli admin che devono ricevere i messaggi gli scrivono `/start` una volta, perché un bot non può scrivere per primo (domanda 1).
- **Prove manuali:**
  - `getWebhookInfo`: `pending_update_count` deve essere 0 e `last_error_message` vuoto;
  - una POST senza header o con l'header sbagliato deve ricevere 403;
  - un doppio tocco su un bottone deve produrre una sola risposta.
- **Prove automatiche (vitest):**
  - confronto del segreto: giusto, sbagliato, lunghezza diversa, assente;
  - dedup: update ripetuto, update più vecchio;
  - due update dello stesso utente in parallelo, che devono essere gestiti in serie.

---

## 3. Stato delle conversazioni: Durable Object, non KV

### Come è oggi

- Le conversazioni stanno nella RAM di PTB.
- Due `ConversationHandler`:
  - quello principale (righe 4692-4747), con entry `/start` (2163), `allow_reentry=True` e fallback `/cancel` → `annulla_tutto` (2730);
  - quello di `/archiviastagione` (2044).
- Non c'è `conversation_timeout` e non c'è `persistence` (verificato con grep): una conversazione dura finché Render non riavvia.

### Scelta

Il DO `BotDO` (SQLite, istanza unica `idFromName("bot")`), con l'API chiave-valore di `ctx.storage`, quindi senza scrivere SQL.

| | KV | DO SQLite |
|---|---|---|
| Consistenza | Eventuale (fino a ~60 s tra località) | Forte, istanza unica |
| Scritture gratuite | 1.000 al giorno **per tutto l'account**, già usate da snapshot, segnale, `giornata_aperta`, consegne, password, sessioni admin | 100.000 righe al giorno, solo del DO (da verificare) |
| Alarm, cioè catena di passi e promemoria a un'ora precisa | No | Sì |
| Esecuzione in serie | No | Istanza unica: in serie, con la catena di promise in memoria (sezione 2) |

KV perde su tutti e quattro i fronti. Ad esempio, i soli segnalibri dei cron a ogni tick costerebbero 288 scritture al giorno.

### Contenuto del DO

- **`conv:<chat_id>:<user_id>`:** `{stato, giornata, giocatore, file_id[], partita, risultato, aggiornato_il}`. La chiave è per chat e per utente, come PTB di default.
  - Le foto **non si scaricano**: si tengono solo i `file_id` di Telegram, perché il DO non ha un disco. Oggi `ricevi_foto_multipla` (2205) le scarica su disco.
- **`ultimo_update_id`.**
- **`token_google`:** `{valore, scade}`.
- **`fatto:<lavoro>:<data Roma>:<slot>`:** i segnalibri dei lavori.
- **`coda`:** i passi in attesa, con i risultati intermedi in chiavi separate (`lettura:<id giro>`, `esito:<id giro>:<N>`). Ogni valore resta sulle decine di KB: circa 160 righe di Giocate, la Classifica, la Cassa, Stato e 10 partite.
- **`impronta_confronto`, `anomalie_segnalate`, `ultimo_riepilogo`:** sostituiscono le globali di Render e le chiavi del foglio `Stato`. Il bot di prova non scrive su `Stato`.

### Stati portati in tappa 3

Valgono gli stessi `callback_data` di Render, così le tastiere sono identiche.

| Stato (righe 333-335) | Handler Render | Tappa 3 |
|---|---|---|
| MENU | `gestisci_menu` 2178 | Sì. `menu_cambia_key` risponde "resta sul bot vero" |
| SCELTA_GIORNATA_UPDATE | `scegli_giornata_update` 2555 | Sì, come **confronto** in sola lettura (catena della sezione 1) |
| SCELTA_GIORNATA_MANUALE, SCELTA_PARTITA_MANUALE, ATTESA_RISULTATO_MANUALE | 2565, 2602, 2647 (`leggi_risultato_manuale` 2630) | Sì, fino alla lettura del risultato |
| CONFERMA_RISULTATO_MANUALE | `esegui_conferma_risultato_manuale` 2688 (scrive) | Si ferma: "In tappa 3 non salvo: usa il bot vero" |
| ATTESA_FOTO_MULTIPLE, SCELTA_GIORNATA, SCELTA_GIOCATORE | 2205/2253, 2262/2289/2298, 2304 | Sì: raccolta dei `file_id`, controllo della giornata finita su Football-Data, scelta del giocatore |
| CONFERMA, CONFERMA_LETTURA_IA | `esegui_conferma` 2342 (Gemini), `esegui_salvataggio_ia` 2518 (scrive) | Si ferma prima di Gemini (sezione 5) |
| ATTESA_NUOVA_KEY | `gestisci_testo_chiave` 2153 | No |
| CONFERMA_ARCHIVIA_STAGIONE | 2085/2092 | No (svuota i fogli) |

In ogni stato ci sono `annulla_azione_callback` (2724) e `/cancel`. Un nuovo `/start` riparte da MENU (`allow_reentry`).

### Scritture stimate al giorno

Una `put` vale circa una riga; per prudenza il totale si raddoppia.

| Voce | Al giorno |
|---|---|
| `ultimo_update_id` (uno per update) | 50-300 |
| Passi di conversazione | 50-200 |
| Token (rinnovo ogni ~50 minuti, solo se serve) | ≤ 30 |
| Segnalibri dei lavori (solo quando un lavoro parte, non a ogni tick) | ~15 |
| Coda: 5 confronti × 5 passi × 2 (accoda e togli), più gli altri lavori | ~70 |
| Risultati intermedi (5 confronti × ~6 chiavi) | ~30 |
| Impronte e anomalie | ~10 |
| **Totale** | **~250-650, raddoppiato al massimo ~1.300, cioè circa l'1,3% di 100.000** |

Richieste al DO: circa 50 sveglie dal cron, fino a 300 update e circa 100 alarm, cioè meno di 500 al giorno su 100.000.

---

## 4. Lavori programmati e Cron Trigger

### Meccanismo

- **Un solo cron** nel Worker nuovo: `*/5 * * * *`, in UTC.
- **Il Worker** ricava l'ora di Roma con `Intl.DateTimeFormat` e `timeZone: "Europe/Rome"`, come fa `inPausaNotturna` in `worker/sveglia.ts`. Poi controlla la tabella dei lavori (una funzione pura in `lavori.ts`, condivisa dal Worker e dal DO).
  - **Sveglia il DO solo se c'è uno slot nella finestra di recupero** (fino a 15 minuti dopo l'ora prevista, cioè tre tick). Così il DO non resta in memoria tutto il giorno: non è certo che il tempo inattivo non conti nei GB-s, e 288 sveglie al giorno potrebbero tenerlo sempre attivo.
- **Il DO:** se il segnalibro `fatto:<lavoro>:<data Roma>:<slot>` esiste, non fa niente. Altrimenti lo scrive e accoda la catena.
  - Al più una volta per slot.
  - Se un tick salta, se ne occupa quello dopo.
  - Oltre 15 minuti di ritardo il lavoro si salta e si scrive nel log (domanda 6).
- **La funzione per l'ora di Roma è scritta di nuovo nel bot**, non presa da `sveglia.ts`: estrarla vorrebbe dire modificare e ripubblicare la produzione. Si unifica in tappa 5, quando `sveglia.ts` sparisce.
- **Ora legale.** Il cron in UTC ogni 5 minuti copre tutte le ore di Roma tutto l'anno. Il confronto si fa sull'ora di Roma e il segnalibro è legato alla data di Roma.
  - **Nessun lavoro cade tra le 02:00 e le 02:59**, l'ora che salta il 28/03/2027 e si ripete il 25/10/2026 (e il 31/10/2027). Nessun lavoro viene perso o eseguito due volte.
  - Le prove automatiche coprono quelle tre date.
- **Limite dei cron per l'account:** il `*/5` del sito (`frontend/wrangler.jsonc` su main) più il `*/5` del bot fanno **2 su 5**.
- **Spostamento di +2 o 3 minuti rispetto a Render**, per due motivi:
  - non sommare nello stesso minuto le chiamate a Football-Data di Render, del bot di prova e del `/api/live` del sito (10 al minuto per chiave, R12);
  - rileggere il foglio quando Render ha già scritto, così il confronto ha senso.

### Mappa completa (registrazione in `main()`, righe 4661-4690)

| Lavoro Render | Riga | Orario Render (Roma) | Tappa 3 su CF | Orario CF (Roma) |
|---|---|---|---|---|
| `task_aggiornamento_automatico` | 2751, orari a 3300, registrato a 4661 | 01:00, 08:00, 17:30, 20:30, 23:00 | **Confronto** in sola lettura, catena della sezione 1. Messaggio in prova solo se l'impronta (nel DO) cambia o se ci sono differenze | 01:03, 08:03, 17:33, 20:33, 23:03 |
| `task_schedula_promemoria` | 2855, registrato a 4665 | 10:00 | Stessa logica: partite di oggi (`dateFrom/dateTo`), prima partita TIMED o SCHEDULED. Mette in coda il promemoria con `quando` = prima partita meno 30 minuti; l'alarm del DO lo fa partire a quell'ora esatta | 10:02 |
| `task_controlla_schedine_mancanti` | 2809, `run_once` a 2894 | Prima partita meno 30 minuti | Legge Giocate!A:B e le consegne del sito tramite **service binding** a `toto-amici`, `/api/consegne?giornata=N` (`index.ts:356`). Lì ci sono solo i nomi finché la giornata è aperta (R38), e serve nessun binding KV. Testo identico, sollecito per il gruppo compreso, con il prefisso «[PROVA]». Rispetto a Render l'alarm sopravvive ai riavvii, mentre oggi il `run_once` è in RAM | Ora esatta |
| `task_controlla_anomalie_partite` | 2904, registrato a 4670 | Ogni 4 ore dall'avvio (`first=600`): l'orario dipende da quando Render riparte | Orari fissi, proposta 00:10, 04:10, 08:10, 12:10, 16:10, 20:10 (domanda 4). `ultime_anomalie_segnalate` va nel DO | Vedi proposta |
| `task_backup_periodico` | 2990, registrato a 4686 | Lunedì 09:00 | Facoltativo, ultimo passo (domanda 7): batchGet di 3 fogli e `sendDocument` multipart con `FormData` nativa. Utile per misurare la CPU di uno `stringify` grande prima della tappa 5 | Lunedì 09:05 |
| `task_riepilogo_whatsapp` | 3122, registrato a 4690 | 09:15 | Stessa logica, protezione dai doppioni nel DO (non `CHIAVE_ULTIMO_RIEPILOGO` in Stato) | 09:17 |
| `task_autoping` | 3219, registrato a 4675 | Ogni 5 minuti | **Non si porta**: esiste solo per Render (R29) | |
| `task_importa_schedine_sito` | 4533, registrato a 4681 | Ogni 10 minuti | Resta su Render: scrive su Sheets | |
| `task_pubblica_snapshot` | 3576, registrato a 4682 | :07 :22 :37 :52 | Resta su Render: scrive su KV di produzione | |
| `task_pubblica_dopo_scrittura` | 3584, da `programma_pubblicazione` 3591 | 10 s dopo una scrittura | Resta su Render | |
| Rinnovo del token Google | | | Solo su CF: passo `token` in testa a ogni catena, se mancano meno di 10 minuti alla scadenza | Su richiesta |

**Pausa notturna:** non si applica. Esiste per i limiti di Render (R25). L'unico lavoro notturno sul bot di prova sarebbe l'anomalia delle 04:10 (domanda 5).

---

## 5. Cosa NON passa a Cloudflare in tappa 3 e resta su Render

Su `bot_telegram.py` non cambia niente in tappa 3, quindi nessun redeploy di Render.

- **Tutte le scritture su Sheets:**
  - salvataggio della schedina (`esegui_salvataggio_ia` 2518, dentro `lock_salvataggio_schedina` 249, R19);
  - calcolo con scrittura (`esegui_calcolo_risultati` 1621, chiamato da 2555 e 2766);
  - risultato manuale (`applica_risultato_manuale`, da 2688);
  - importazione delle schedine del sito (4533, `/importa` 4557);
  - `/archiviastagione` (2044).
- **Tutte le scritture su KV di produzione:** snapshot e `segnale` (3576, R37), `giornata_aperta` (3701), `/password` (3732), `/admin` (4097, `admin_sessione_*`), `/pubblica` (3609).
- **`/correggi` (3921 → `esegui_correggi` 3928) e il ponte del sito:** Flask `/admin/chi-sono` (4154) e `/admin/correggi` (4168). `worker/admin.ts` → `inoltraAlBot` continua a puntare a `URL_BOT` su Render (R8).
- **Lettura delle schedine con Gemini:** `esegui_conferma` (2342 → `analizza_schedine_multiple`, `chiama_gemini_con_fallback`, R16 e R17).
  - Sarebbe fattibile su CF, perché è soprattutto attesa di rete e `worker/foto.ts` ha già `leggiConGemini` con la catena `MODELLI_GEMINI`. Ma il suo unico scopo è salvare la schedina, che in tappa 3 non si fa, e consumerebbe la quota condivisa di 20 richieste al giorno per modello.
  - In tappa 4 va in coda tramite alarm, mai dentro il webhook: `TETTO_TOTALE_MS = 55_000` in `foto.ts` supera i ~30 s di `waitUntil`.
  - Da allineare allora: `TIMEOUT_GEMINI_MS = 60000` del bot contro `TIMEOUT_MODELLO_MS = 25_000` di `foto.ts`.
- **La prova dei modelli in `/diagnostica`** (1924, `_prova_modelli_gemini`): su CF `/diagnostica` controlla solo Sheets e Football-Data. Memoria e keep-alive (righe 1937-1957) non hanno senso su CF.
- **`/setkey`** (2135) e **`menu_cambia_key`**.
- **Il polling del bot vero** (4773), **`post_init` e `set_my_commands`** (4611), e **`worker/sveglia.ts`** con il cron del sito.
- **`/api/leggi-foto` del sito** e tutto `frontend/worker/index.ts`: invariati.

Comandi portati sul bot di prova, in sola lettura:

- `/start`, `/cancel`, `/status` (2006), `/diagnostica` ridotta, `/riepilogo` (3211), `/schedine` (4234, tramite service binding) e, se si decide, `/backup` (2037).
- `/password`, `/admin`, `/correggi`, `/importa`, `/pubblica`, `/setkey` e `/archiviastagione` rispondono "resta sul bot vero".

---

## 6. Struttura dei file

Un Worker separato, mai lo stesso `toto-amici`. Pubblicare il bot non deve mai poter ripubblicare il sito, e viceversa.

```
frontend/
  wrangler.bot.jsonc        nuovo: configurazione del solo bot
  worker/bot/
    index.ts                fetch /telegram + scheduled; solo controlli e inoltro al DO
    do.ts                   classe BotDO: riceviUpdate, tick, alarm, coda dei passi
    conversazione.ts        macchina a stati pura (stato, update) -> (nuovo stato, azioni)
    lavori.ts               tabella orari (Roma), ora di Roma, passi delle catene
    telegram.ts             sendMessage/edit/answerCallback/sendDocument, fallback senza parse_mode
    football.ts             giornata corrente + partite, con richiediConRetry
    *.test.ts               vitest
  worker/sheets.ts          riusato com'è (token, batchGet, richiediConRetry)
  worker/calcolo.ts         riusato com'è (calcolaGiornata, rigaEDellaGiornata, escapeMarkdown)
scripts/misura-cpu.sh       nuovo (sezione 7); oggi citato da prova-cpu.ts ma assente
```

`wrangler.bot.jsonc` in sintesi:

- `name`: `toto-amici-bot-cf`. Evita confusione con il servizio Render `toto-amici-bot`.
- `main`: `worker/bot/index.ts`; `compatibility_date` uguale a quella del sito; `workers_dev: true`; `preview_urls: false`; `observability` attiva.
- `triggers.crons`: `["*/5 * * * *"]`.
- `durable_objects.bindings`: `[{ name: "BOT", class_name: "BotDO" }]`; `migrations`: `[{ tag: "v1", new_sqlite_classes: ["BotDO"] }]`.
- `services`: `[{ binding: "SITO", service: "toto-amici" }]`, solo per `/api/consegne`.
- **Niente `kv_namespaces`, niente `assets`.**

Segreti, impostati dall'utente con `npx wrangler secret put NOME --config wrangler.bot.jsonc` e mai nel repo (R4):

- `TELEGRAM_TOKEN_PROVA`, `TELEGRAM_SECRET`;
- gli ID admin, nello stesso formato di Render;
- `GOOGLE_SERVICE_ACCOUNT` del service account nuovo in sola lettura, `SPREADSHEET_ID`;
- `FOOTBALL_DATA_KEY`.

Niente chiave Gemini e niente token API Cloudflare. In locale `.dev.vars`: va controllato che sia in `.gitignore`.

Protezioni della produzione:

1. **Si pubblica solo con `npx wrangler deploy --config wrangler.bot.jsonc`** da `frontend/`, con uno script npm `deploy:bot`. **Mai con `scripts/pubblica.sh`**: fa `wrangler deploy` senza `--config` e pubblica il sito.
2. **Una prova vitest legge `wrangler.bot.jsonc` e fallisce se:**
   - `name` è `toto-amici`;
   - compaiono `kv_namespaces` o `assets`.
3. **Una prova di invariante (R28) cerca in `worker/bot/**` le stringhe di scrittura** (`batchUpdate`, `:append`, `values.update`, `valueInputOption`) e controlla che lo scope usato sia `SCOPE_SOLA_LETTURA`.
4. **`tsconfig.worker.json` include `worker`**, quindi `npm run typecheck` di `pubblica.sh` controlla anche il bot. Un errore di tipo nel bot bloccherebbe la pubblicazione del sito: il branch va tenuto verde. Il bundle del sito parte da `worker/index.ts` e non contiene il bot.
5. **Il lavoro sta sul branch `bot-cf-tappa3`, non su GitLab main**: un push su main ripubblica bot e sito. Il branch parte da **main aggiornato**, non dal worktree di tappa 2, che è indietro: manca `PAUSA_SOSPESA_FINO_AL` in `sveglia.ts`.

Limiti in comune con la produzione, per account:

| Risorsa | Uso del bot di prova |
|---|---|
| Richieste Worker | Circa 600 al giorno su 100.000 |
| Cron | 2 su 5 |
| KV | Zero |
| Subrequest | Ogni passo ne fa al massimo 5 su 50 |

---

## 7. Prove, misura della CPU e criteri di uscita

### Prove automatiche (vitest, `npm test`)

- **`conversazione.ts`:** una tabella di casi per ogni transizione della sezione 3, ricavata dagli handler alle righe indicate. Comprende i rifiuti per i non admin, `/cancel`, `annulla_azione` e il nuovo `/start` a metà conversazione.
- **`lavori.ts`:**
  - slot dovuti per un insieme di istanti UTC, inclusi 25/10/2026, 28/03/2027 e 31/10/2027;
  - finestra di recupero di 15 minuti;
  - nessuno slot doppio.
- **Webhook:** segreto, dedup, gestione in serie (sezione 2).
- **Array sparso:** `calcolaGiornata` su righe filtrate con gli indici originali dà **lo stesso** `EsitoCalcolo` della chiamata sulle righe complete, sui dati sintetici di `prova-cpu.ts` e sulle giornate 1-12 già usate in tappa 2. È la prova che il filtro non cambia niente.
- **Le due prove di protezione** della sezione 6.
- **Python:** `python3 -m pytest tests/ -v` non è toccato, perché `bot_telegram.py` non cambia. Si esegue comunque prima di ogni push (R5).

### Bot di prova

Si crea con BotFather, il webhook sta sull'URL `workers.dev` del Worker nuovo e lo ricevono gli admin che hanno fatto `/start` (domanda 1).

### Misura reale della CPU al primo deploy

Il comando lo lancia l'utente. **Non si usa `pubblica.sh`.**

- **`scripts/misura-cpu.sh <nome-worker>`**, script piccolo e nuovo che sistema anche il riferimento rotto in `prova-cpu.ts`:
  - avvia `npx wrangler tail <nome> --format json`;
  - per ogni evento stampa tipo (fetch, scheduled, alarm), passo, `cpuTime` e `outcome`;
  - alla fine stampa massimo e 95° percentile per passo.
  - `performance.now()` non avanza nei Workers, quindi la fonte resta `cpuTime` del tail.
  - Da verificare: se `tail` mostra anche le invocazioni del DO. In alternativa si leggono i Workers Logs (observability) dalla dashboard.
- **Primo deploy, prima di qualunque logica: la misura decisiva sul DO.**
  - Un endpoint temporaneo protetto dal segreto, `/prova-do?ms=50`, chiede al DO di consumare 50 ms di CPU in una richiesta e poi in un alarm.
  - Se l'esito è "exceeded CPU", il DO ha 10 ms e la catena è indispensabile. Se passa, il margine è ampio.
  - L'endpoint si toglie subito dopo.
- **Campioni:** almeno 20 per passo, metà a freddo (più di 10 minuti di pausa) e metà a caldo. I passi si fanno partire dal menu "Aggiorna risultati" del bot di prova, senza comandi in più.

### Criteri di uscita dalla tappa 3

Tutti devono valere su almeno 2 giornate complete (domanda 11).

1. **CPU:** ogni passo ha il 95° percentile ≤ 5 ms e il massimo < 10 ms. Il passo `token` fa eccezione, con massimo < 10 ms. Nessun errore "exceeded CPU" o 1102 nei log.
2. **Confronto:** 0 differenze non spiegate tra il calcolo CF e il foglio scritto da Render.
   - Una differenza conta come spiegata solo se Football-Data ha cambiato il dato tra i due giri. Va controllato con una seconda fonte (R23) e con `scripts/verifica_punteggi_indipendente.py`.
   - Render può usare dati vecchi fino a 1 ora per la cache in RAM di `partite_football_data` (3376). Questa è la causa più probabile di differenze apparenti.
3. **Testi:** promemoria, sollecito, anomalie e riepilogo identici a quelli di Render (a parte «[PROVA]»), confrontati a mano dall'utente su almeno una giornata.
4. **Webhook:** nessun update perso o doppio nel periodo, `getWebhookInfo` pulito, il 403 verificato.
5. **Zero scritture:** nella cronologia versioni del foglio non c'è nessuna modifica del service account di prova. Il KV di produzione non è collegato.
6. **Consumi:** richieste DO, righe scritte, GB-s e richieste Worker sotto il 10% dei limiti gratuiti (dashboard).
7. **Nessun effetto su Render:** nei log del bot vero non compaiono nuovi 429 da Football-Data.

---

## 8. Passi in ordine

Ogni passo si chiude con un commit sul branch, un deploy con `--config` e la verifica indicata.

| N | Passo | Verifica |
|---|---|---|
| 0 | Branch `bot-cf-tappa3` da main aggiornato, con dentro `sheets.ts`, `calcolo.ts` e le prove di tappa 2 | `npm run typecheck` e `npm test` verdi. `npx wrangler deploy --dry-run` (config del sito) dà lo stesso bundle di main |
| 1 | L'utente crea il bot di prova (BotFather) e il service account in sola lettura (Google Cloud, gratuito, condiviso sul foglio come "Visualizzatore") | `getMe` restituisce lo username di prova. Un tentativo di scrittura con quella credenziale riceve 403 da Google |
| 2 | Scheletro del Worker e del DO, prove di protezione (sezione 6), endpoint `/prova-do` | Deploy con `--config`. `wrangler deployments list` del sito è invariato. **Misura del limite di CPU del DO e dell'alarm.** Endpoint tolto |
| 3 | Webhook: segreto, dedup, gestione in serie, `/start` con il menu | `setWebhook` (sezione 2). Il menu risponde. 403 senza header. Doppio tocco con una sola risposta |
| 4 | Token nel DO e passo `token`, coda e alarm | `cpuTime` del passo `token` freddo e caldo. Il token viene riusato tra un passo e l'altro |
| 5 | `/status` e `/diagnostica` ridotta | Testo uguale a `/status` del bot vero nello stesso momento |
| 6 | Catena del confronto (sezione 1) dal menu "Aggiorna risultati" | Prova dell'array sparso verde. CPU per passo. 0 differenze su una giornata chiusa |
| 7 | Cron e tabella orari, segnalibri, le 5 ore del confronto | Prove sull'ora legale verdi. 2 o 3 giorni di giri senza buchi né doppioni |
| 8 | Promemoria con alarm e service binding a `/api/consegne`, `/schedine` | In un giorno di partite arriva all'ora giusta con gli stessi nomi di Render |
| 9 | Anomalie, riepilogo e, se deciso, backup | Testi uguali a Render. CPU dello `stringify` del backup |
| 10 | Conversazioni foto e risultato manuale fino al punto di scrittura | La prova della tabella di stati è verde. A mano si arriva a "non salvo in tappa 3" |
| 11 | Periodo di osservazione e criteri della sezione 7 | Changelog in `PROJECT_LOG.md` con le misure vere. Decisione sulla tappa 4 |

---

## 9. Domande aperte per l'utente

0. **Scadenza del 30/11, la più urgente.** La tappa 3 non sposta nessun lavoro di scrittura, quindi **non risolve** il problema della sveglia. Dal 01/12 la pausa torna attiva, Render risponde 429 al Worker e il bot potrebbe restare spento al mattino.
   - Tra 8 giorni la tappa 3 non può sostituire Render.
   - Bisogna decidere che cosa fare dal 01/12: prolungare `PAUSA_SOSPESA_FINO_AL` se le ore gratuite di Render bastano, oppure un'altra misura. È una tua decisione.
1. **Chi riceve i messaggi del bot di prova?** Solo l'owner, o tutti gli admin? Gli altri dovrebbero fare `/start` sul bot di prova e riceverebbero ogni messaggio due volte.
2. **Football-Data:** basta la chiave che c'è già, con lo spostamento di 2 o 3 minuti e circa 25 chiamate in più al giorno? O preferisci registrare una seconda chiave gratuita per il bot di prova?
3. **Messaggi del confronto:** solo quando cambia l'impronta, come fa Render, più sempre quando ci sono differenze? Oppure un messaggio a ogni giro, o nessun messaggio e solo la registrazione nel DO?
4. **Anomalie:** ti vanno bene gli orari fissi 00:10, 04:10, 08:10, 12:10, 16:10, 20:10, oppure ne vuoi altri?
5. **Notte:** sul bot di prova va rispettato il silenzio dalle 02:00 alle 07:30 (e quindi niente anomalie alle 04:10)?
6. **Lavoro saltato** (Cloudflare non risponde): si recupera fino a 15 minuti dopo e poi si salta, oppure il calcolo va recuperato anche ore dopo?
7. **Backup del lunedì** in tappa 3: sì o no? Il documento deve avere esattamente lo stesso formato di quello di Render?
8. **Gemini:** confermi che il bot di prova non deve mai usare la quota, né per le foto né per la prova modelli di `/diagnostica`?
9. **Account e segreti:** il bot di prova, il service account in sola lettura e i segreti `wrangler secret put` li crei tu. Io non posso e non devo vedere le chiavi. Va bene un service account nuovo, o preferisci riusare quello di Render con il solo scope in sola lettura (protezione più debole)?
10. **Collegamento al sito:** va bene il service binding che fa leggere al bot di prova `/api/consegne` del sito? In alternativa c'è un binding KV usato solo in lettura, ma un binding KV permette anche di scrivere e lo impedirebbe solo il codice.
11. **Durata dell'osservazione** prima della tappa 4: 2 giornate complete, 3, o altro?
12. **Conversazioni:** su Render si perdono a ogni riavvio, su CF restano finché non si fa `/cancel` o `/start`. Vuoi una scadenza, per esempio 24 ore?
13. **Base del branch:** confermi che `bot-cf-tappa3` parte da main aggiornato e che `bot-cf-tappa2` va unito prima? `scripts/misura-cpu.sh`, citato in `prova-cpu.ts`, non esiste in nessuno dei due: era su un altro branch o va scritto da zero?

### File principali citati

- `/Users/silviochristianbenanti/Desktop/Toto_Amici_tappa2/bot_telegram.py`
- `/Users/silviochristianbenanti/Desktop/Toto_Amici_tappa2/frontend/worker/calcolo.ts`
- `/Users/silviochristianbenanti/Desktop/Toto_Amici_tappa2/frontend/worker/sheets.ts`
- `/Users/silviochristianbenanti/Desktop/Toto_Amici_tappa2/frontend/worker/prova-cpu.ts`
- `/Users/silviochristianbenanti/Desktop/Toto_Amici_tappa2/frontend/wrangler.prova-cpu.jsonc`
- `/Users/silviochristianbenanti/Desktop/Toto_Amici_Progetto/frontend/wrangler.jsonc`
- `/Users/silviochristianbenanti/Desktop/Toto_Amici_Progetto/frontend/worker/index.ts`
- `/Users/silviochristianbenanti/Desktop/Toto_Amici_Progetto/frontend/worker/sveglia.ts`
- `/Users/silviochristianbenanti/Desktop/Toto_Amici_Progetto/frontend/worker/foto.ts`
- `/Users/silviochristianbenanti/Desktop/Toto_Amici_Progetto/frontend/worker/admin.ts`
- `/Users/silviochristianbenanti/Desktop/Toto_Amici_Progetto/scripts/pubblica.sh`
- `/Users/silviochristianbenanti/Desktop/Toto_Amici_Progetto/docs/REGOLE-OPERATIVE-DETTAGLIO.md`
- `/Users/silviochristianbenanti/Desktop/Toto_Amici_tappa2/PROJECT_LOG.md`

## 10. Scrittura in ombra su una copia del foglio (piano di sostituzione, tappa 3 — 29/11/2026)

Il bot di prova può ora scrivere il risultato del calcolo, ma **solo su una copia** del foglio (`SPREADSHEET_ID_COPIA`).

- `worker/bot/scrittura.ts` è l'unico file del bot che scrive su Sheets (4 scritture come `esegui_calcolo_risultati`: Giocate G/I, colori colonna G, `Classifica!A1`, `Cassa!A:D`, tutte USER_ENTERED).
- Guardia: `idCopiaSicuro` rifiuta se l'ID della copia manca o è uguale a `SPREADSHEET_ID`; le funzioni di scrittura accettano solo il tipo `IdCopia` che nasce da lì. In più il service account è Visualizzatore sul foglio vero.
- Token di scrittura (scope `spreadsheets`) a parte (`token_google_scrittura` nel DO) e in un passo a sé: la firma pesa ~8 ms.
- Catena `ombra`: `token → token-scrittura → leggi → scrivi-ombra → verifica-ombra`. `verifica-ombra` rilegge la **copia** e la confronta con il calcolo (`confrontaConFoglio`): «[PROVA] ✍️ Scrittura in ombra G.n … 0 differenze».
- Avvio: `/ombra G<n>` (owner), e dopo ogni giro automatico del confronto se la copia è configurata (avvisa solo se qualcosa è cambiato).
- Prova della tappa: per 2 giornate la copia, dopo la scrittura, torna con 0 differenze; il confronto copia-vs-foglio vero (scritto da Render) resta quello già esistente (calcolo-vs-foglio vero).
- Test: `bot-scrittura.test.ts`, `bot-protezioni.test.ts` (scrittura solo da `scrittura.ts`), `bot-cron.test.ts` («scrittura in ombra»).
