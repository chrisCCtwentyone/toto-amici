# Piano a tappe: dal bot su Render al bot su Cloudflare

Scritto il 29/11/2026. Obiettivo: spegnere Render e far fare tutto al bot su Cloudflare (Worker `toto-amici-bot-cf`), solo piani gratuiti.

**Come si legge.** Ogni tappa ha: chi fa cosa (**TU** = azioni tue, **IO** = Claude), come si capisce che è andata bene, come si torna indietro. Non si passa alla tappa dopo se la prova della tappa prima non è verde.

**Regola d'oro.** Il bot su Render NON si tocca finché la tappa 6 non dice di farlo. Fino ad allora i giocatori non vedono nessuna differenza.

**Scadenza.** La pausa notturna di Render è sospesa fino al **31/12/2026** (`PAUSA_SOSPESA_FINO_AL` in `frontend/worker/sveglia.ts`). Il passaggio (tappa 6) va fatto **entro il 20/12**, per avere ancora 10 giorni di margine se qualcosa va storto.

---

## Tappa 1 — Pubblicare la correzione del promemoria (oggi, 5 minuti)

Il bot di prova avvisa «si chiudono fra 25 minuti» anche a giornata già iniziata. La correzione è pronta (commit `7137628`, branch `bot-cf-tappa3`) ma non è pubblicata.

- **TU**, da Terminale:
  ```bash
  cd "/Users/silviochristianbenanti/Desktop/Progetti Claude/Toto_Amici_tappa3/frontend"
  npx wrangler deploy --config wrangler.bot.jsonc
  ```
  Mai `scripts/pubblica.sh` qui: pubblicherebbe il sito.
- **Va bene se**: wrangler scrive «Deployed toto-amici-bot-cf» e il bot di prova risponde a `/status`.
- **Indietro**: non serve, è solo un bot di prova.

## Tappa 2 — Osservare (2 giornate complete, nessun lavoro per te)

- **IO**: a ogni giornata guardo i messaggi «[PROVA]» che incolli, o i log, e confronto con Render.
- **TU**: incolla qui i messaggi del bot di prova quando ti chiedo; non serve altro.
- **Va bene se**, per 2 giornate di fila: report «AUTO UPDATE» con **0 differenze**; sono arrivati almeno una volta i messaggi di **anomalie**, **riepilogo WhatsApp** e il **backup del lunedì (09:05)**, che finora nessuno ha visto; il promemoria arriva 30 minuti prima della prima partita di tutta la giornata, mai a giornata iniziata.
- **Se c'è una differenza**: si ferma tutto, trovo la causa, si riparte dal conteggio di 2 giornate.

## Tappa 3 — Scrittura in ombra su una COPIA del foglio (si può preparare mentre si osserva)

**Stato 29/11**: codice pubblicato (branch `bot-cf-tappa3`, commit `ad9dc7c`), segreto `SPREADSHEET_ID_COPIA` impostato. `/ombra G12`, `G11` e `G10`: 160 righe di Giocate e 18 di Classifica scritte sulla copia, riletta con 0 differenze (giornate già chiuse). **Manca**: 2 giornate NUOVE scritte in automatico dal bot, sempre con 0 differenze.

Il bot nuovo oggi ha il permesso di sola lettura. Gli diamo la scrittura, ma solo su una copia, così il foglio vero non rischia nulla.

- **TU**:
  1. Su Google Sheets: File → Crea una copia del foglio del torneo. Chiamala «Toto-Amici COPIA PROVA».
  2. Condividila come **Editor** con l'email del service account nuovo (quello in sola lettura del bot di prova; l'email è dentro il suo file JSON, campo `client_email`).
  3. Mi dai l'ID della copia (la parte lunga nel link).
  4. Quando ti dico che il codice è pronto: `npx wrangler secret put SPREADSHEET_ID_COPIA --config wrangler.bot.jsonc` e incolli l'ID.
- **IO**: scrivo la scrittura (Giocate, Classifica, Cassa, Stato) in TypeScript, con gli stessi controlli di Python (mai «vincere per default», righe corte completate, lock). Per sicurezza la scrittura è **bloccata a livello di codice** sull'ID della copia: se per errore le si desse l'ID del foglio vero, rifiuta di scrivere. Aggiungo il test che lo verifica.
- **Va bene se**, per 2 giornate: dopo ogni calcolo il bot nuovo scrive sulla copia, e un confronto **cella per cella** tra copia e foglio vero (scritto da Render) dà **0 differenze** (uso la stessa logica di `scripts/dry_run_non_regressione.py`).
- **Indietro**: si toglie il permesso di scrittura al service account. Il foglio vero non è mai stato toccato.

## Tappa 4 — Collegare bot nuovo e sito (KV, `/password`, `/admin`, importazione)

Oggi lo snapshot, la «giornata aperta», le password dei giocatori e la pagina admin del sito dipendono dal bot su Render.

**Stato 29/11 sera**: **blocco 1 FATTO**. Pubblicato sul Worker di prova con un KV di PROVA (`toto-amici-bot-prova`): `/pubblica` risponde «Snapshot pubblicato (302.9 KB)», e lo snapshot nel KV di prova ha 0 differenze con quello vero del sito (stessa impronta). CPU misurata: la costruzione costa 60 ms in un alarm del Durable Object, esito ok, quindi non va spezzata (il limite di 10 ms vale per le richieste del Worker esterno, non per gli alarm). Da osservare ancora: un giro automatico (minuti :07 :22 :37 :52). **Blocco 2 FATTO e provato sul Worker (29/11 sera)**: `giornata_aperta` identica a quella del KV vero, `/password NOME` con impronta verificata. **Blocco 3 FATTO e provato sul Worker (29/11 sera)** (401/405 senza link, 200 col nome col link vero, 501 su `/admin/correggi`): `/admin` crea il link sul KV di prova, `/admin/chi-sono` lo verifica, `/admin/correggi` valida e risponde «non ancora disponibile» (lo porta il blocco 5). Prossimo: blocco 4.

**Blocco 4 scritto e PUBBLICATO sul Worker (29/11 notte, commit `45d702a` su `bot-cf-tappa3`; la prova col foglio e' da fare)**: `/importa G<n>` e importazione automatica delle schedine del sito ogni 10 minuti (:03 :13 ..., mai di notte), SOLO sulla COPIA del foglio (guardia `idCopiaSicuro`) e col KV di prova. Catena `importa` di 8 passi (`passi-importazione.ts`, funzioni pure in `importazione.ts`): token di scrittura -> scelta della giornata (Football-Data + Stato) -> freno dei tentativi (Stato) -> schedine dal sito (`/api/consegne`, solo giornate chiuse) -> lettura di Giocate + UN append (R19: lettura e append nello stesso passo, il DO esegue un passo alla volta) -> confronto con le schedine gia' nel foglio (vale la foto) -> giornata segnata fatta -> messaggio. Come il Python: giornate dalla 11, chiuse da meno di 4 giorni, freno a 3 tentativi con un solo avviso, `/importa` azzera il contatore, pronostico non riconosciuto = scartata da inserire a mano, righe oltre il limite di categoria = `(ANNULLATA ECCESSO)`, il giro automatico tace se il testo e' uguale all'ultimo e in caso di guasto non avvisa (R37). **Rinviato al passaggio**: il ricalcolo dei punteggi e la pubblicazione dello snapshot dopo una schedina scritta (`ricalcola_dopo_salvataggio` + `programma_pubblicazione`). Una giornata per giro da 10 minuti (il Python le faceva in ciclo). 860 test verdi, typecheck pulito (`bot-importazione.test.ts`: R8, R10, R11, R19, R37, R38). Worker `toto-amici-bot-cf`, Version `ef892df0-9218-4805-bc04-37a651037cb8`.

**Blocchi 5 (in parte) e 6 e ricalcolo, scritti e PUBBLICATI sul Worker di prova (1/12, commit `a86ce33` e successivo su `bot-cf-tappa3`; la prova col foglio e' da fare)**: (a) **la copia del foglio si allunga da sola** (`appendDimension` in `scrittura.ts`, commit `4ba8802`): l'errore «Range Giocate!G2082 exceeds grid limits» veniva dal foglio copia piu' corto del vero. (b) **Risultato a mano** (come `applica_risultato_manuale`): la conferma «Si» in `/start` accoda la catena `manuale` (token di scrittura -> `manuale-salva` -> token -> leggi -> scrivi-ombra -> verifica-ombra). Il risultato va in `Stato` (`risultati_manuali`, R9) SOLO sulla COPIA; il calcolo legge lo Stato VERO, quindi in prova il risultato viaggia come `manualiExtra` per quel solo calcolo (i giri automatici seguenti non lo vedono); dopo il passaggio lettura e scrittura coincidono e funziona per davvero. Il report va a chi l'ha inserito. Se Stato non risponde si va avanti (R20). (c) **Piu' admin** (`admins.ts`, come `leggi_admin_ids`/`avvisa_admin`/`traccia_azione`, R18): l'accesso e' dell'owner piu' `ADMIN_IDS` (owner primo, doppioni e valori storti scartati); il bottone chiave API resta solo all'owner; il risultato a mano avvisa gli ALTRI admin («👤 nome ha inserito a mano ...»), un invio fallito non ferma gli altri, mai solleva. **Sul Worker di prova `ADMIN_IDS` NON e' impostato di proposito**: i messaggi vanno solo all'owner. (d) **Dopo l'importazione si ricalcola la giornata** (come `ricalcola_dopo_salvataggio`): `importaInvio` accoda la catena `ombra` automatica (tace se non cambia niente, non fa mai fallire l'importazione, R37). In prova non cambia nulla perche' il calcolo legge il foglio vero. **Ancora da portare**: `/correggi` (+ `/admin/correggi`, oggi 501), la **lettura delle foto con Gemini** (tappa 5), le notifiche automatiche a TUTTI gli admin (oggi ogni messaggio automatico va a `ADMIN_ID`; serve un invio a piu' destinatari nei ~8 punti automatici, da fare con `ADMIN_IDS` impostato), `/setkey`, `/diagnostica`, `/archiviastagione`, la pubblicazione dello snapshot dopo una scrittura. 879 test verdi, typecheck pulito.

**Blocco 5 completo (1/12)**: (a) **`/correggi` e `/admin/correggi` portati** (`correggi.ts` pura + `passi-correggi.ts`, catena `correggi` di 6 passi): stessi messaggi del Python, solo giornate CHIUSE (R38), schedina gia' nel foglio = solo la quota esatta (scrive `Giocate!F<riga>` e ricalcola), riga del foglio solo se unica (R24), traccia agli altri admin (R18). **Differenza dal Python, dichiarata**: `/admin/correggi` dal sito risponde subito «presa in carico» e l'esito arriva su Telegram (il Python rispondeva con la schedina nuova). (b) **Modo vero** (`modo.ts`, `wrangler.bot.vero.jsonc`): senza `MODO_VERO="si"` il Worker resta in prova (copia + KV di prova + «[PROVA]» + solo owner); col modo vero scrive sul foglio vero, usa `TELEGRAM_TOKEN`, il KV vero del sito e avvisa tutti gli admin. Il KV si chiama ora `KV_BOT`. (c) **`scripts/passaggio-bot.sh`** (e `... indietro`): passi a mano con conferme, token senza eco; MAI lanciato da Claude. **Non portati**: lettura foto con Gemini (nessuno manda foto, rinviata), `/setkey`, `/diagnostica`, `/archiviastagione`. 904 test verdi, typecheck pulito.

- **IO**, uno alla volta, ciascuno provato prima con un bot di prova e un KV di prova, non quello vero:
  1. pubblicazione dello snapshot e `/pubblica`;
  2. «giornata aperta» e `/password NOME` (in KV solo l'impronta della password, come oggi);
  3. `/admin` e il ponte della pagina admin del sito, che oggi punta a Render: dopo la prova punterà al bot nuovo (il Worker resta solo un ponte, decide il bot: regola R8);
  4. `/importa G<n>` e importazione automatica delle schedine dal sito ogni 10 minuti (via lock di salvataggio);
  5. `/correggi` e risultati manuali (foglio `Stato`);
  6. supporto di **tutti gli admin**, non solo l'owner (`e_admin`/`e_owner`), e `traccia_azione`.
- **TU**: pubblicare il Worker (`npx wrangler deploy --config wrangler.bot.jsonc`) quando ti dico che un blocco è pronto; poi una prova a mano che ti descrivo (es. «manda `/password PROVA`»).
- **Va bene se**: ogni blocco funziona sulla copia del foglio e su un KV di prova, e le regole R8, R19, R37, R38 di `CLAUDE.md` hanno un test che le protegge.
- **Indietro**: finché il passaggio non c'è, Render resta il bot vero: si ignora il nuovo.

## Tappa 5 — Lettura delle schedine dalle foto con Gemini

**STATO (2/12): CODICE FATTO e pubblicato sul Worker di prova** (branch `bot-cf-tappa3`, commit `f3125f2`). Manca solo la prova con foto vere: serve la chiave sul Worker di prova (`npx wrangler secret put GEMINI_API_KEY --config wrangler.bot.jsonc`) e 3-4 foto vecchie. Non portati: `/setkey`, `/diagnostica`, `/archiviastagione`, controllo `lavorazione_altrui`, modello di riserva Cloudflare. Lo script del passaggio chiede anche `GEMINI_API_KEY`.

- **IO**: porto la lettura foto nel bot nuovo riusando `frontend/worker/foto.ts`. Pillow non esiste su Cloudflare: uso la versione piccola della foto che Telegram già manda. Rispetto catena `MODELLI_GEMINI`, schema, controllo «risultato vuoto = fallimento», conferma prima di salvare.
- **TU**: `npx wrangler secret put GEMINI_API_KEY --config wrangler.bot.jsonc` (la stessa chiave di Render). Poi mandi 3-4 foto di schedine vecchie al bot di prova.
- **Va bene se**: le foto vecchie danno le stesse righe che oggi sono nel foglio, e una foto illeggibile dà un avviso, non una schedina vuota.
- **Nota**: `/setkey` (cambiare la chiave da Telegram) non si può fare dentro un Worker. Resta il comando `secret put` da Terminale. Se la chiave si esaurisce non cambia nulla per il resto.
- **Indietro**: come tappa 4.

## Tappa 6 — Il passaggio vero (una sera senza partite, metà settimana)

**STATO (3/12): FATTA.** Passaggio eseguito la sera del 03/12 (Version `b52797da`), Render sospeso, sito ripubblicato con `URL_BOT` sul Worker e service binding `BOT`. Schedine vere (4/12): importazione ok; trovato e corretto il ritardo di pubblicazione dopo l'importazione (commit `1841618`, da pubblicare con la config vera). Resta `ADMIN_IDS`.

Prima: tappe 2-5 tutte verdi e **nessuna partita** nelle 12 ore successive. In ordine, senza saltare passi:

1. **TU**: `bash scripts/backup_locale.sh` (copia del foglio e dei segreti).
2. **IO**: ti preparo uno script unico, come `collega-webhook-prova.sh`, con i controlli e che non scrive a schermo i segreti.
3. **TU**: su Render, **Suspend** del servizio `toto-amici-bot` (non Delete). Così il bot vecchio non risponde più.
4. **TU**: `npx wrangler secret put` per `TELEGRAM_TOKEN` (il token vero del bot dei giocatori) e per `SPREADSHEET_ID` (il foglio vero). **Il permesso di scrittura va al service account solo adesso.**
5. **TU**: lanci lo script del punto 2: collega il webhook del bot vero al Worker.
6. **TU**: prove nell'ordine che ti do: `/start`, `/status`, una schedina di prova con foto, un «Aggiorna punteggi». Poi controlli sul foglio che sia una riga sola.
7. **TU**: pubblicare il sito con `bash scripts/pubblica.sh` (il ponte admin ora punta al bot nuovo) e provare `/admin`.
8. **IO**: tolgo il prefisso «[PROVA]» dai messaggi e il blocco «solo all'owner».
- **Va bene se**: i punti 6 e 7 vanno e un giocatore di fiducia manda una schedina vera senza problemi.
- **Indietro** (si fa in 5 minuti): `deleteWebhook` del bot vero, **Resume** del servizio su Render, `bash scripts/pubblica.sh` col ponte che torna a Render. Per questo Render non si cancella.

## Tappa 7 — Pulizia (dopo 7 giorni di funzionamento senza guai)

- **IO**: tolgo `sveglia.ts` e il Cron di sveglia, l'auto-ping, `PAUSA_SOSPESA_FINO_AL`; aggiorno `CLAUDE.md` (regole R25 e R29 non servono più), `PROJECT_LOG.md`, i test.
- **TU**: cancella il servizio su Render, revoca le sue variabili d'ambiente, e la chiave Gemini vecchia solo se vuoi cambiarla.
- **Indietro**: da qui in poi si torna solo da un backup; per questo la settimana di attesa.

---

## Cose che restano come sono

- Il bot nuovo manda ancora i messaggi solo a chi ha fatto `/start`, e ignora in silenzio chi non è admin.
- I limiti gratuiti restano: 10 ms di CPU per richiesta (il lavoro è già diviso a passi), 100.000 richieste al giorno, 1.000 scritture KV al giorno. La firma Google della scrittura (circa 8 ms a freddo) sta in un passo a sé.
- Nessun piano a pagamento: se un limite non bastasse, ti avviso e decidi tu, non lo attivo io.

## Riassunto: cosa devi fare tu, in ordine

1. Ora: un comando (tappa 1).
2. Poi: incollarmi i messaggi del bot di prova per 2 giornate (tappa 2).
3. Una copia del foglio, condivisa, e il suo ID (tappa 3).
4. Qualche `wrangler deploy` e `wrangler secret put` quando ti dico (tappe 3-5).
5. Una sera di passaggio con me (tappa 6).
6. Dopo una settimana: cancellare Render (tappa 7).
