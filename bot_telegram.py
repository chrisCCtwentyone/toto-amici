import os
import sys
import gc
import faulthandler
import hashlib
import ctypes
import json
import logging
import random
import secrets
import re
import io
import base64
import time
import resource
import asyncio
import requests
from api_utils import richiedi_con_retry
from statistiche import (abbina_partita, abbina_partita_con_ordine, e_ritirato, estrai_numero, etichetta_stagione, nome_senza_ritiro,
                         costruisci_snapshot_con_avvisi, costruisci_segnale, impronta_snapshot, leggi_orario_utc)
from datetime import time as dt_time, datetime, timedelta
import pytz
import threading
from flask import Flask, jsonify, request as richiesta_web
from types import SimpleNamespace
from PIL import Image
from google import genai
from google.genai import types
from google.oauth2.service_account import Credentials
from googleapiclient.discovery import build

from telegram import Update, InlineKeyboardButton, InlineKeyboardMarkup, BotCommand, BotCommandScopeChat
from telegram.ext import Application, CommandHandler, MessageHandler, CallbackQueryHandler, filters, ContextTypes, ConversationHandler

# ==========================================
# VARIABILI D'AMBIENTE (SICUREZZA CLOUD)
# ==========================================
TOKEN = os.environ.get("TELEGRAM_TOKEN")
# ADMIN_ID resta l'OWNER: l'unico che puo' cambiare la chiave API e archiviare
# la stagione (le due operazioni che non sono "gestione quotidiana"). Gli altri
# admin si aggiungono con ADMIN_IDS, e hanno tutto il resto. Vedi e_admin/e_owner.
ADMIN_ID = int(os.environ.get("ADMIN_ID", "0"))
SPREADSHEET_ID = os.environ.get("SPREADSHEET_ID")
FOOTBALL_DATA_KEY = os.environ.get("FOOTBALL_DATA_KEY")
SERVICE_ACCOUNT_FILE = 'credenziali.json'

# Fogli di lavoro della stagione IN CORSO. Le stagioni passate restano nello
# stesso spreadsheet con il suffisso dell'annata (es. "Giocate 2026-27"),
# create da /archiviastagione. Vedi PROJECT_LOG.md, Sessione 13.
FOGLI_STAGIONE = ("Giocate", "Classifica", "Cassa")

TZ_ROMA = pytz.timezone('Europe/Rome')

# Pausa notturna: il piano gratuito di Render da' 750 ore al mese, e un bot
# tenuto sveglio 24/7 ne consuma 744 in un mese da 31 giorni: zero margine.
# Di notte nessuno gioca, quindi il bot dorme: la sveglia del Worker (frontend/worker/sveglia.ts) smette di pingare
# in questa fascia (e lo risveglia alle 07:30), task_autoping fa lo stesso, e
# Render lo spegne da solo dopo 15 minuti senza richieste in entrata.
PAUSA_NOTTURNA_INIZIO = dt_time(2, 0)
PAUSA_NOTTURNA_FINE = dt_time(7, 30)


def in_pausa_notturna(momento):
    """True se `momento` (datetime con fuso) cade in [02:00, 07:30) ora italiana.

    Si converte sempre in Europe/Rome: sul server l'ora locale e' UTC, e con
    l'ora legale la stessa 02:00 italiana cade a ore UTC diverse.
    """
    ora = momento.astimezone(TZ_ROMA).time()
    return PAUSA_NOTTURNA_INIZIO <= ora < PAUSA_NOTTURNA_FINE


def buco_spiegato_da_pausa(da, a):
    """True se un qualunque istante dell'intervallo [da, a] cade nella pausa.

    Serve all'allarme keep-alive: un buco di ore fra due ping e' voluto se
    attraversa la notte, e non va segnalato come un guasto di cron-job.org.
    Un buco di 24 ore o piu' contiene per forza una pausa intera.
    """
    if a - da >= timedelta(hours=24):
        return True
    if in_pausa_notturna(da) or in_pausa_notturna(a):
        return True
    # Ne' l'inizio ne' la fine sono in pausa: l'intervallo la copre solo se
    # contiene un intero inizio-pausa, cioe' il primo dopo `da` e' <= `a`.
    locale = da.astimezone(TZ_ROMA)
    giorno = locale.date()
    inizio = TZ_ROMA.localize(datetime.combine(giorno, PAUSA_NOTTURNA_INIZIO))
    if inizio <= da:
        inizio = TZ_ROMA.localize(datetime.combine(giorno + timedelta(days=1), PAUSA_NOTTURNA_INIZIO))
    return inizio <= a


def leggi_admin_ids(owner_id, grezzo):
    """Lista degli ID autorizzati: l'owner piu' quelli elencati in ADMIN_IDS.

    L'owner e' sempre il primo, e la lista non ha duplicati: l'ordine conta,
    perche' e' l'ordine in cui partono le notifiche broadcast.

    Un valore non numerico viene ignorato con un warning invece di far
    esplodere l'avvio: una virgola di troppo incollata nel pannello Render
    non deve impedire al bot di partire — resterebbe giu' fino al prossimo
    intervento manuale, che e' molto peggio di un admin in meno per un giro.
    """
    ids = []
    if owner_id:
        ids.append(owner_id)
    for pezzo in re.split(r"[,;\s]+", str(grezzo or "")):
        if not pezzo:
            continue
        try:
            valore = int(pezzo)
        except ValueError:
            logging.warning("ADMIN_IDS: ignoro il valore non numerico %r", pezzo)
            continue
        if valore and valore not in ids:
            ids.append(valore)
    return ids


OWNER_ID = ADMIN_ID
ADMIN_IDS = leggi_admin_ids(OWNER_ID, os.environ.get("ADMIN_IDS", ""))


def e_admin(user_id):
    """True se l'utente puo' usare il bot. Con ADMIN_ID non configurato la
    lista e' vuota e qui non passa nessuno: meglio un bot muto che un bot
    aperto a chiunque."""
    return user_id in ADMIN_IDS


def e_owner(user_id):
    """True solo per ADMIN_ID. Serve alle due operazioni riservate:
    /setkey (tocca una credenziale) e /archiviastagione (svuota i fogli)."""
    return bool(OWNER_ID) and user_id == OWNER_ID


def nome_attore(update):
    """Nome leggibile di chi ha lanciato l'azione, per la riga di tracciabilita'
    mandata agli altri admin. Con piu' di una persona al comando, «e' stato
    ricalcolato» non basta piu': serve sapere da chi."""
    utente = getattr(update, "effective_user", None)
    if utente is None:
        return "Admin"
    nome = (getattr(utente, "full_name", None) or getattr(utente, "first_name", None) or "").strip()
    return nome or f"Admin {utente.id}"


def destinatari_notifica(destinatari=None, escludi=None):
    """Chi deve ricevere un messaggio. None = tutti gli admin.

    `escludi` serve alle righe di tracciabilita': chi ha appena fatto
    l'operazione ha gia' l'esito completo nella sua chat, ricevere anche
    l'avviso «X ha fatto Y» sarebbe solo rumore.
    """
    lista = list(ADMIN_IDS) if destinatari is None else (
        [destinatari] if isinstance(destinatari, int) else list(destinatari)
    )
    if escludi is not None:
        lista = [i for i in lista if i != escludi]
    return lista


async def avvisa_admin(context, testo, destinatari=None, escludi=None, parse_mode="Markdown", **kwargs):
    """Manda un messaggio agli admin e restituisce quanti l'hanno ricevuto.

    Due garanzie, entrambe nate da incidenti gia' visti:

    1. Un invio fallito non ferma gli altri. Basta che UN admin abbia bloccato
       il bot (Telegram risponde 403) perche' un `send_message` in cima al giro
       faccia saltare la notifica anche a chi l'avrebbe ricevuta: l'avviso di
       anomalia che nessuno legge e' peggio di nessun avviso.
    2. Se Telegram rifiuta la formattazione, il testo parte lo stesso senza
       parse_mode. Il Markdown legacy si rompe su un underscore dispari — i
       pronostici normalizzati ne sono pieni per costruzione (`OVER_2.5`) — e
       un errore di formattazione non deve far buttare via il contenuto
       (Sessione 15).
    """
    # parse_mode=None non viene passato affatto, invece che passato a None:
    # e' la stessa cosa per Telegram, ma lascia la chiamata identica a un
    # send_message normale.
    extra = dict(kwargs)
    if parse_mode:
        extra["parse_mode"] = parse_mode

    inviati = 0
    for chat_id in destinatari_notifica(destinatari, escludi):
        try:
            await context.bot.send_message(chat_id=chat_id, text=testo, **extra)
            inviati += 1
            continue
        except Exception as e:
            errore = e
        if parse_mode:
            try:
                await context.bot.send_message(chat_id=chat_id, text=testo, **kwargs)
                inviati += 1
                logging.warning("Notifica a %s inviata senza formattazione: %s", chat_id, errore)
                continue
            except Exception as e:
                errore = e
        logging.error("Notifica all'admin %s non riuscita: %s", chat_id, errore)
    return inviati


async def traccia_azione(update, context, testo):
    """Avvisa gli ALTRI admin di un'azione che tocca punteggi, Cassa o dati.

    Non e' un registro a prova di contestazione: e' la convenzione minima che
    serve a due persone per non pestarsi i piedi — vedere passare «Silvio ha
    inserito Inter-Roma 2-1» evita di rifare la stessa correzione due volte, o
    di cercare per mezz'ora chi ha cambiato un punteggio. Resta nella chat, dove
    gli admin guardano gia'; niente colonne nuove su Sheets, che vorrebbe dire
    toccare la scrittura per indice di riga (il bug delle 13 giornate).
    """
    try:
        logging.info("AZIONE ADMIN — %s (id %s): %s",
                     nome_attore(update), getattr(getattr(update, "effective_user", None), "id", "?"), testo)
        attore_id = getattr(getattr(update, "effective_user", None), "id", None)
        if len(destinatari_notifica(escludi=attore_id)) == 0:
            return 0
        return await avvisa_admin(
            context,
            f"👤 *{escape_markdown(nome_attore(update))}* {testo}",
            escludi=attore_id,
        )
    except Exception as e:
        # Non solleva mai: viene chiamata subito dopo operazioni che hanno GIA'
        # scritto su Sheets, e un problema nell'avvisare gli altri non deve far
        # credere a chi ha agito che il lavoro sia fallito.
        logging.error("Tracciabilita' non riuscita (l'operazione era andata a buon fine): %s", e)
        return 0

# ==========================================
# LAVORO IN PARALLELO FRA PIU' ADMIN
# ==========================================
# Il controllo anti-doppione vero sta in scrivi_su_sheets_con_regole (rilegge
# il foglio e rifiuta una schedina gia' presente). Qui ci sono i due pezzi che
# quel controllo da solo non puo' coprire:
#
#   1. la finestra fra la sua lettura e la sua scrittura (~1s), in cui due
#      salvataggi simultanei trovano entrambi il posto libero -> lock_salvataggio_schedina;
#   2. il caso in cui nessuno dei due ha ancora salvato perche' stanno
#      entrambi caricando le foto -> LAVORAZIONI_IN_CORSO.

_lock_salvataggio = None


def lock_salvataggio_schedina():
    """Serializza «rileggi il foglio, controlla, scrivi» fra tutti gli admin.

    Senza, con due "Salva" premuti nello stesso secondo entrambi i controlli
    rileggono Giocate prima che l'altro abbia scritto, entrambi trovano il
    posto libero, e la schedina finisce nel foglio due volte — che e'
    esattamente il caso che il controllo doveva impedire (i punti verrebbero
    contati due volte, misurato: 50 diventano 90).

    Il bot e' un processo solo su Render, quindi basta serializzare qui: un
    lock distribuito sarebbe sproporzionato. Non protegge da una modifica
    fatta a mano sul foglio nello stesso istante, ma quello non e' il caso
    che stiamo coprendo.

    Creato alla prima chiamata, cioe' dentro un event loop gia' avviato.
    """
    global _lock_salvataggio
    if _lock_salvataggio is None:
        _lock_salvataggio = asyncio.Lock()
    return _lock_salvataggio


# (giornata, giocatore) -> (admin_id, nome, momento_di_inizio)
LAVORAZIONI_IN_CORSO = {}
SCADENZA_LAVORAZIONE_S = 900  # 15 minuti


def chiave_lavorazione(giornata, giocatore):
    return (str(giornata).strip(), str(giocatore).strip().lower())


def segna_lavorazione(giornata, giocatore, admin_id, nome, adesso=None):
    """Registra che un admin ha iniziato a caricare questa schedina."""
    adesso = time.time() if adesso is None else adesso
    # Le lavorazioni scadute si buttano qui: un flusso abbandonato a meta'
    # (app chiusa, foto mai confermate) non deve restare nel registro per
    # sempre ne' tenere occupata una schedina.
    for chiave, (_, _, inizio) in list(LAVORAZIONI_IN_CORSO.items()):
        if adesso - inizio > SCADENZA_LAVORAZIONE_S:
            del LAVORAZIONI_IN_CORSO[chiave]
    LAVORAZIONI_IN_CORSO[chiave_lavorazione(giornata, giocatore)] = (admin_id, nome, adesso)


def lavorazione_altrui(giornata, giocatore, admin_id, adesso=None):
    """Chi ALTRI sta gia' caricando questa schedina: (nome, secondi) oppure None.

    E' un avviso, non un lucchetto: l'altro admin potrebbe abbandonare a meta',
    e bloccare la schedina per un lavoro che non arrivera' mai sarebbe peggio
    del problema. Chi legge l'avviso decide.
    """
    adesso = time.time() if adesso is None else adesso
    voce = LAVORAZIONI_IN_CORSO.get(chiave_lavorazione(giornata, giocatore))
    if voce is None:
        return None
    chi, nome, inizio = voce
    if chi == admin_id or adesso - inizio > SCADENZA_LAVORAZIONE_S:
        return None
    return nome, int(adesso - inizio)


def libera_lavorazione(giornata, giocatore, admin_id):
    """Toglie la lavorazione, ma solo se e' la propria: annullare il proprio
    caricamento non deve sbloccare quello di un altro."""
    chiave = chiave_lavorazione(giornata, giocatore)
    voce = LAVORAZIONI_IN_CORSO.get(chiave)
    if voce is not None and voce[0] == admin_id:
        del LAVORAZIONI_IN_CORSO[chiave]


def da_quanto(secondi):
    """«da meno di un minuto» invece di «da 0 min»."""
    return "da meno di un minuto" if secondi < 60 else f"da {secondi // 60} min"


GIOCATORI = [
    "cecilia", "dario", "davide", "fazio", 
    "gaetano", "giacomo", "giovanni", "mario", 
    "michele", "mirko", "nico", "paolo", 
    "silvio", "siracusa", "villari", "vincenzo"
]

LIMITI_SCHEDINA = {"Combo": 1, "Fisse": 4, "Doppie Chance": 2, "Variabili": 3}

# Stati Conversazione
(MENU, ATTESA_FOTO_MULTIPLE, SCELTA_GIORNATA, SCELTA_GIOCATORE, CONFERMA, CONFERMA_LETTURA_IA,
 SCELTA_GIORNATA_UPDATE, ATTESA_NUOVA_KEY, SCELTA_GIORNATA_MANUALE, SCELTA_PARTITA_MANUALE,
 ATTESA_RISULTATO_MANUALE, CONFERMA_RISULTATO_MANUALE, CONFERMA_ARCHIVIA_STAGIONE) = range(13)

logging.basicConfig(format='%(asctime)s - %(name)s - %(levelname)s - %(message)s', level=logging.INFO)
# httpx registra OGNI chiamata a Telegram: con il polling sono circa 8.600 righe
# al giorno, tutte uguali, dentro cui va poi cercato l'errore vero. Restano i
# suoi WARNING e ERROR, che sono gli unici utili.
logging.getLogger("httpx").setLevel(logging.WARNING)

# Foto delle schedine scaricate da Telegram, cancellate a fine caricamento.
CARTELLA_FOTO = "temp_telegram"


def pulisci_foto_residue(cartella=CARTELLA_FOTO):
    """Cancella le foto rimaste da un caricamento interrotto e ne restituisce il numero.

    Le foto si cancellano a fine flusso (conferma o annullamento): se l'admin ne
    manda qualcuna e poi abbandona, restano li'. Il disco di Render e' effimero,
    quindi un riavvio le porterebbe via comunque: questa e' la stessa pulizia
    fatta in modo esplicito, utile anche in locale.
    """
    if not os.path.isdir(cartella):
        return 0
    cancellate = 0
    for nome in os.listdir(cartella):
        percorso = os.path.join(cartella, nome)
        if os.path.isfile(percorso):
            try:
                os.remove(percorso)
                cancellate += 1
            except OSError:
                logging.warning("Non sono riuscito a cancellare la foto residua %s", percorso)
    return cancellate

if not TOKEN or not SPREADSHEET_ID or not FOOTBALL_DATA_KEY or ADMIN_ID == 0:
    logging.warning("⚠️ ATTENZIONE: Variabili d'ambiente mancanti. Il bot potrebbe non funzionare correttamente!")

last_ping_time = None
ultime_anomalie_segnalate = set()  # chiavi stabili delle anomalie dell'ultimo avviso inviato (per non ripetere lo stesso avviso ad ogni controllo)
ultima_giornata_riepilogo_inviata = None  # per non rimandare due volte il riepilogo della stessa giornata

# ==========================================
# SERVER WEB PER MANTENERE IL BOT SVEGLIO (TRUCCO RENDER)
# ==========================================
app_web = Flask(__name__)

@app_web.route('/')
def home():
    """Endpoint di keep-alive. Render spegne un servizio gratuito dopo 15 MINUTI
    senza traffico HTTP IN ENTRATA: i ping esterni (cron-job.org) servono a questo.

    Ogni ping viene registrato nel log con l'intervallo dal precedente: senza
    questa riga, dai log non si distingueva un servizio spento da Render per
    mancanza di ping da un crash del bot (incidente del 01/09/2026, in cui
    l'assenza di richieste in entrata nei log e' stata l'indizio decisivo).
    """
    global last_ping_time
    from datetime import datetime
    # Aware (non datetime.now() naive): serve a confrontare il buco fra due ping
    # con la pausa notturna, che e' espressa in ora italiana.
    now = datetime.now(TZ_ROMA)
    if last_ping_time is None:
        logging.info("PING keep-alive ricevuto (primo dall'avvio)")
    else:
        logging.info(f"PING keep-alive ricevuto ({int((now - last_ping_time).total_seconds())}s dal precedente)")
    if last_ping_time is not None:
        delta = (now - last_ping_time).total_seconds()
        # Un buco che attraversa la pausa notturna e' voluto (il bot dorme per
        # risparmiare le ore di Render): niente allarme al risveglio delle 07:30.
        if delta > 900 and not buco_spiegato_da_pausa(last_ping_time, now):  # > 15 minuti: oltre questa soglia Render spegne il servizio
            # Girano nel thread di Flask, senza il `context` di python-telegram-bot:
            # qui l'invio e' una POST diretta. Un fallimento su un admin non deve
            # impedire l'allarme agli altri, quindi il try sta DENTRO il ciclo.
            testo_allarme = (
                f"⚠️ **ALLARME KEEP-ALIVE**\nSono passati {int(delta/60)} minuti dall'ultimo ping "
                f"(Render spegne il servizio dopo 15).\nControlla nei log del Worker Cloudflare che la sveglia (Cron Trigger ogni 10 minuti) risponda «bot sveglio»."
            )
            for admin_id in ADMIN_IDS:
                try:
                    requests.post(
                        f"https://api.telegram.org/bot{TOKEN}/sendMessage",
                        json={
                            "chat_id": admin_id,
                            "text": testo_allarme,
                            "parse_mode": "Markdown"
                        }
                    )
                except Exception as e:
                    logging.error(f"Errore invio alert Telegram a {admin_id}: {e}")
    last_ping_time = now
    return "✅ Il Bot Toto-Amici è online e sta funzionando perfettamente 24/7!"

def run_web_server():
    port = int(os.environ.get("PORT", 10000))
    app_web.run(host="0.0.0.0", port=port, threaded=True)

# ==========================================
# FUNZIONI CORE DEL BOT
# ==========================================
def leggi_chiave_api():
    """Chiave Gemini: prima la variabile d'ambiente, poi il file locale.

    Su Render il filesystem e' effimero e i Secret File sono in sola lettura:
    una chiave cambiata con /setkey vive solo fino al riavvio successivo, poi
    si torna silenziosamente a quella vecchia. Con GEMINI_API_KEY impostata
    come variabile d'ambiente il valore e' invece stabile fra i riavvii; il
    file resta come fallback per l'uso in locale e per /setkey al volo.
    """
    chiave_env = os.environ.get("GEMINI_API_KEY", "").strip()
    if chiave_env:
        return chiave_env
    try:
        with open('chiave_api.txt', 'r') as f: return f.read().strip()
    except: return ""

def get_gemini_client():
    chiave = leggi_chiave_api()
    return genai.Client(api_key=chiave) if chiave else None

_sheets_service_cache = None

def connetti_sheets():
    """Client Sheets riusato invece di ricostruito ad ogni chiamata.

    Prima si rifaceva Credentials.from_service_account_file() + build() ogni
    volta — chiamato da job schedulati fino a ~20+ volte/giorno (monitoraggio
    ogni 2h, calcolo risultati 5x/giorno, /status, ecc.). Ogni build() rilegge
    il file di credenziali e ricostruisce l'intero client scoprendo l'API da
    zero: costoso su un piano Render da 512MB. Il token OAuth del service
    account si rinnova comunque da solo quando serve, quindi riusare
    l'istanza e' sicuro (stesso pattern gia' in uso in app.py per la web app).
    Vedi PROJECT_LOG.md, Sessione 9 (riavvio inatteso su Render, 31/08/2026).
    """
    global _sheets_service_cache
    if _sheets_service_cache is None:
        creds = Credentials.from_service_account_file(SERVICE_ACCOUNT_FILE, scopes=['https://www.googleapis.com/auth/spreadsheets'])
        _sheets_service_cache = build('sheets', 'v4', credentials=creds)
    return _sheets_service_cache

CATEGORIE_SCHEDINA = ("Combo", "Fisse", "Doppie Chance", "Variabili")

# Schema imposto all'API: la forma del JSON non deve dipendere dal modello che
# risponde. Il 02/09/2026 lo stesso gemini-3.5-flash ha restituito le categorie
# dentro "eventi" in una richiesta e al primo livello in quella dopo; un modello
# di riserva ha risposto con una forma che il codice non riconosceva, e il bot
# ha mostrato "0 eventi" su una schedina piena, senza alcun errore (Sessione 15).
_SCHEMA_EVENTO = {
    "type": "object",
    "properties": {
        "partita": {"type": "string"},
        "pronostico": {"type": "string"},
        "quota": {"type": "string"},
    },
    "required": ["partita", "pronostico", "quota"],
}
SCHEMA_SCHEDINA = {
    "type": "object",
    "properties": {
        "vincita_potenziale": {"type": "string"},
        "eventi": {
            "type": "object",
            "properties": {c: {"type": "array", "items": _SCHEMA_EVENTO} for c in CATEGORIE_SCHEDINA},
            "required": list(CATEGORIE_SCHEDINA),
        },
    },
    "required": ["vincita_potenziale", "eventi"],
}


def _chiave_categoria(testo):
    """'Doppia Chance', 'doppie_chance', 'DOPPIE CHANCE' -> 'doppiechance'."""
    return re.sub(r"[^a-z]", "", str(testo).lower())


_ALIAS_CATEGORIE = {_chiave_categoria(c): c for c in CATEGORIE_SCHEDINA}
_ALIAS_CATEGORIE.update({
    "doppiachance": "Doppie Chance",
    "doppiechances": "Doppie Chance",
    "doppie": "Doppie Chance",
    "combinate": "Combo",
    "combo": "Combo",
    "fissa": "Fisse",
    "variabile": "Variabili",
})


def estrai_eventi_per_categoria(dati):
    """Riporta il JSON dell'IA alla forma attesa dal resto del codice, comunque
    sia arrivato: {"Combo": [...], "Fisse": [...], ...}.

    Difesa in profondita' accanto a SCHEMA_SCHEDINA: lo schema impedisce il
    problema a monte, questa funzione lo sopravvive se un modello lo ignora.
    Prima il codice faceva `dati.get("eventi", dati).get(categoria, [])`, cioe'
    pretendeva le chiavi ESATTE: bastava "Doppia Chance" al posto di "Doppie
    Chance" per far leggere 0 eventi senza sollevare nessun errore — che e' il
    modo peggiore di fallire, perche' sembra una schedina vuota invece di un
    bug (Sessione 15).

    Forme gestite:
    - {"eventi": {"Combo": [...]}}          (quella dichiarata nello schema)
    - {"Combo": [...], "Fisse": [...]}      (categorie al primo livello)
    - chiavi con maiuscole/spazi/underscore diversi
    - {"eventi": [{"categoria": "Combo", ...}]}  (lista piatta)
    """
    risultato = {c: [] for c in CATEGORIE_SCHEDINA}
    if not isinstance(dati, dict):
        return risultato

    contenitore = dati.get("eventi", dati)

    if isinstance(contenitore, list):
        for evento in contenitore:
            if not isinstance(evento, dict):
                continue
            etichetta = evento.get("categoria") or evento.get("tipo") or ""
            canonica = _ALIAS_CATEGORIE.get(_chiave_categoria(etichetta))
            if canonica:
                risultato[canonica].append(evento)
        return risultato

    if not isinstance(contenitore, dict):
        return risultato

    for chiave, valore in contenitore.items():
        canonica = _ALIAS_CATEGORIE.get(_chiave_categoria(chiave))
        if canonica and isinstance(valore, list):
            risultato[canonica].extend(v for v in valore if isinstance(v, dict))
    return risultato


def escape_markdown(testo):
    """Neutralizza i caratteri che Telegram interpreta come formattazione.

    Serve per QUALSIASI testo che non abbiamo scritto noi (output dell'IA, nomi
    partita, pronostici) prima di infilarlo in un messaggio con
    parse_mode="Markdown". I pronostici normalizzati contengono underscore per
    costruzione — `OVER_2.5`, `UNDER_2.5`, `1+OVER_2.5` (vedi il prompt di
    analizza_schedine_multiple) — e in Markdown legacy l'underscore apre il
    corsivo: con un numero dispari di underscore nel messaggio, Telegram
    risponde "Can't parse entities: can't find end of the entity" e RIFIUTA
    l'intero messaggio. E' successo il 02/09/2026 caricando una schedina della
    Giornata 3: la lettura IA era perfetta, ma il riepilogo non partiva e il
    lavoro veniva buttato via (Sessione 15).
    """
    if testo is None:
        return ""
    testo = str(testo)
    for carattere in ("_", "*", "`", "["):
        testo = testo.replace(carattere, "\\" + carattere)
    return testo


ERRORI_GEMINI_TRANSITORI = ("503", "UNAVAILABLE", "429", "RESOURCE_EXHAUSTED", "500", "INTERNAL", "504", "DEADLINE", "TIMED OUT", "TIMEOUT")
ERRORI_MODELLO_NON_DISPONIBILE = ("404", "NOT_FOUND", "NOT FOUND")
# Un 503 arriva in una frazione di secondo: riprovare lo stesso modello costa
# nulla. Un timeout invece ha gia' bruciato 60 secondi, e riprovare lo stesso
# modello congestionato quasi certamente ne brucia altri 60 mentre l'admin
# aspetta. In quel caso conviene cambiare modello subito.
ERRORI_SENZA_SECONDO_TENTATIVO = ("504", "DEADLINE", "TIMED OUT", "TIMEOUT")

# Catena di modelli, provati in quest'ordine. NON e' ridondanza per eccesso di
# zelo: misurazioni del 02/09/2026 sullo stesso identico carico (immagine +
# risposta JSON) con la chiave del progetto:
#   gemini-3.8-flash    -> 503 UNAVAILABLE (il piu' recente, sempre saturo)
#   gemini-3.6-flash    -> 96s su un prompt banale, oppure 503  <- era il primario
#   gemini-3.7-flash    -> 38s
#   gemini-3.5-flash    -> 18s sulla schedina completa, 10/10 pronostici corretti
#   gemini-flash-latest ->  2s in un test, 503 dieci minuti dopo
# La congestione SI SPOSTA da un modello all'altro nel giro di minuti: nessun
# singolo modello e' affidabile da solo, per questo serve una catena e non
# semplicemente un modello diverso (Sessione 15).
# 23/10/2026: i "lite" passano DAVANTI. In coda non venivano quasi mai raggiunti:
# con i flash saturi (503 o 60s di timeout ciascuno) il tetto di TEMPO_MAX_SCANSIONE_S
# finiva prima, la lettura falliva e riprovando funzionava. Tutti i modelli sono
# gratuiti, con quota separata (20/giorno ciascuno). Prova sulle 16 schedine vere
# della Giornata 1 (scripts/prova_qualita_lettura.py): gemini-3.5-flash-lite
# 160/160 pronostici e quote, ~15s; gemini-flash-lite-latest 30/30 ma ~31s.
# 160/160 solo DOPO la regola sulle doppie chance a parole nel prompt: senza,
# il lite leggeva "Venezia o Lecce" (bet365) come 1X invece di 12.
MODELLI_GEMINI = ("gemini-3.5-flash-lite", "gemini-flash-lite-latest",
                  "gemini-3.5-flash", "gemini-flash-latest", "gemini-3.7-flash", "gemini-3.6-flash", "gemini-3.8-flash")

# Il minimo accettato dall'API e' 10s. Senza un tetto, un modello congestionato
# tiene occupato il bot per oltre un minuto e mezzo (96s misurati) mentre
# l'admin aspetta davanti a "L'IA sta analizzando le foto...".
TIMEOUT_GEMINI_MS = 60000

# Risoluzione a cui vengono ridotte le foto delle schedine prima di mandarle
# all'IA. Oltre questa soglia non si guadagna in accuratezza di lettura, ma si
# paga molta memoria (vedi il commento in analizza_schedine_multiple).
# Configurabile (16/10/2026, quota Gemini gratuita che finiva presto): variabile
# d'ambiente DIMENSIONE_MAX_FOTO_PX (lato massimo in pixel, 200-4000). Il default
# NON cambia finche' scripts/prova_qualita_lettura.py non dimostra che si puo'
# scendere senza perdere pronostici o quote.
def dimensione_foto_da_ambiente(valore, predefinita=1000):
    try:
        px = int(str(valore).strip())
    except (TypeError, ValueError):
        return (predefinita, predefinita)
    return (px, px) if 200 <= px <= 4000 else (predefinita, predefinita)


DIMENSIONE_MAX_FOTO = dimensione_foto_da_ambiente(os.environ.get("DIMENSIONE_MAX_FOTO_PX"))


def media_resolution_da_nome(nome):
    """'low' / 'MEDIUM' / 'MEDIA_RESOLUTION_HIGH' -> types.MediaResolution; None se
    vuoto o non valido (nel qual caso NON si passa niente a Gemini: comportamento di sempre).
    Controlla quanti token costa ogni immagine: LOW e' la piu' economica."""
    nome = str(nome or "").strip().upper()
    if not nome:
        return None
    if not nome.startswith("MEDIA_RESOLUTION_"):
        nome = "MEDIA_RESOLUTION_" + nome
    valore = getattr(types.MediaResolution, nome, None)
    if valore is None or valore == types.MediaResolution.MEDIA_RESOLUTION_UNSPECIFIED:
        if nome != "MEDIA_RESOLUTION_UNSPECIFIED":
            logging.warning("GEMINI_MEDIA_RESOLUTION non valida (%s): ignorata", nome)
        return None
    return valore


# Variabile d'ambiente GEMINI_MEDIA_RESOLUTION = LOW | MEDIUM | HIGH. Vuota = non
# si passa nulla (default invariato).
MEDIA_RESOLUTION_GEMINI = media_resolution_da_nome(os.environ.get("GEMINI_MEDIA_RESOLUTION"))


def memoria_picco_mb():
    """Massima memoria mai occupata dal processo da quando e' partito, in MB.

    E' il numero che conta per capire perche' Render ha ucciso il bot: e' il
    picco a sfondare il limite, non la media. Ma NON scende mai, quindi da solo
    non dice come stiamo adesso — per quello c'e' memoria_mb().

    Usa `resource`, che e' nella libreria standard: nessuna dipendenza in piu'
    da installare su Render. ru_maxrss e' in byte su macOS e in kilobyte su
    Linux (dove gira il bot), da cui la distinzione.
    """
    try:
        grezzo = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return grezzo / (1024 * 1024) if sys.platform == "darwin" else grezzo / 1024
    except Exception:
        return 0.0


def memoria_mb():
    """Memoria occupata dal processo IN QUESTO MOMENTO (RSS), in MB.

    Serve a smettere di indovinare: il 01/09/2026 Render ha ucciso il bot per
    superamento del limite di memoria e la diagnosi si e' basata su una
    coincidenza di orari, non su un numero.

    Su Linux (dove gira il bot) il valore attuale si legge da /proc/self/status.
    Altrove — cioe' in locale su macOS durante i test — quel file non esiste e
    si ripiega sul picco, che e' comunque meglio di niente: l'importante e' che
    la funzione non sollevi mai, perche' viene chiamata dentro i log e da
    /diagnostica.
    """
    try:
        with open("/proc/self/status") as f:
            for riga in f:
                if riga.startswith("VmRSS:"):
                    return int(riga.split()[1]) / 1024  # il valore e' in kB
    except Exception:
        pass
    return memoria_picco_mb()


def libera_memoria_al_sistema_operativo():
    """Chiede esplicitamente all'allocatore di restituire all'OS la memoria
    liberata, invece di lasciare che il processo se la tenga "in cassa".

    Perche' serve: quando un oggetto Python viene liberato, l'interprete NON
    restituisce sempre quella memoria al sistema operativo — su Linux (dove
    gira il bot) la tiene riservata nell'arena di glibc per riusarla nelle
    allocazioni successive. Con thread diversi (ogni chiamata passa da
    asyncio.to_thread) glibc puo' arrivare a creare un'arena per thread: una
    volta che un thread ha allocato memoria per un'operazione pesante, quella
    memoria puo' restare "intrappolata" nella sua arena anche dopo che
    l'oggetto Python e' stato liberato, senza che sia un vero leak — e senza
    che gc.collect() da solo la riporti indietro, perche' gc.collect() ripulisce
    i cicli di riferimento, non tocca l'allocatore sottostante.

    Misurato con /diagnostica il 04/09/2026: 489 MB su 512 subito dopo il
    caricamento di una schedina (Sessione 17) — troppo alto per essere
    spiegato dalle sole foto, che Telegram comprime gia' a ~1280px prima di
    consegnarle al bot (il caso da 46,7 MB per foto misurato in Sessione 16
    era un file non compresso, un percorso che questo bot non riceve mai:
    l'unico handler registrato e' filters.PHOTO, non filters.Document).

    malloc_trim(0) e' la chiamata di glibc che chiede all'OS di riprendersi
    la memoria libera in cima alle arene. Esiste solo su Linux: su macOS (dove
    girano i test) fallisce silenziosamente, e va bene cosi'.
    """
    gc.collect()
    try:
        ctypes.CDLL("libc.so.6").malloc_trim(0)
    except Exception:
        pass


# Ultimo modello che ha risposto e quanto ci ha messo: serve a dire all'admin
# "l'IA ha faticato" nel riepilogo, invece di lasciarlo solo nei log di Render.
ultima_lettura_ia = {"modello": None, "secondi": 0.0, "di_riserva": False, "cloudflare": False, "token_ingresso": None}


class GeminiSovraccarico(Exception):
    """Tutti i modelli della catena sono congestionati: e' un problema di Google,
    non del bot, e si risolve solo aspettando. Distinta dalle altre eccezioni per
    poter mostrare all'admin un messaggio utile invece del JSON grezzo del 503."""


class GeminiQuotaEsaurita(GeminiSovraccarico):
    """Almeno un modello ha risposto 429 RESOURCE_EXHAUSTED: la QUOTA della chiave
    (limite gratuito di Google) e' finita, non i server congestionati. Sottoclasse
    di GeminiSovraccarico cosi' i chiamanti esistenti restano validi.
    `attesa_suggerita` = secondi indicati da Google (None se non indicati)."""

    def __init__(self, messaggio, attesa_suggerita=None, anche_sovraccarico=False, limiti=None):
        super().__init__(messaggio)
        self.attesa_suggerita = attesa_suggerita
        self.anche_sovraccarico = anche_sovraccarico
        self.limiti = limiti or {}  # modello -> limite colpito, a parole (puo' mancare)


# Quota esaurita (429) e sovraccarico (503) NON sono la stessa cosa: il 503 passa
# da solo in minuti e un secondo tentativo dopo 2s ha senso; il 429 dice quando
# riprovare (retryDelay) e prima di allora ogni tentativo e' sprecato. Il
# 16/10/2026 la quota di gemini-3.5-flash era finita e il bot bruciava tutti i
# tentativi in pochi secondi dichiarando "sovraccarichi".
MAX_ATTESA_QUOTA_S = 45         # oltre, e' la quota giornaliera: inutile aspettare
MAX_ATTESA_QUOTA_TOTALE_S = 90  # tetto alle attese di quota sommate su tutta la catena
TEMPO_MAX_SCANSIONE_S = 180     # nessuna nuova chiamata parte se non puo' finire entro qui
# Conto del tempo massimo: una chiamata dura al piu' TIMEOUT_GEMINI_MS (60s) e
# parte solo se (tempo trascorso + 60s) <= 180s, quindi la scansione finisce
# sempre entro 180s. Nel caso reale (429/503 = risposte in <1s) pesano solo le
# attese: <= 90s di quota + 4 modelli x 2s di backoff 503 = ~100s.


def e_quota_esaurita(testo):
    t = str(testo).upper()
    return "RESOURCE_EXHAUSTED" in t or re.search(r"\b429\b", t) is not None


def ritardo_quota_secondi(testo):
    """Secondi di attesa suggeriti da Google in un 429 ("retryDelay": "37s" oppure
    "Please retry in 37.2s"), o None se non ci sono (tipico della quota giornaliera)."""
    m = (re.search(r"retryDelay\W+(\d+(?:\.\d+)?)s", str(testo))
         or re.search(r"retry in (\d+(?:\.\d+)?)s", str(testo), re.IGNORECASE))
    return float(m.group(1)) if m else None


def ora_azzeramento_quota_giornaliera(adesso=None):
    """Ora italiana (HH:MM) della prossima mezzanotte del Pacifico, quando Google
    azzera le quote giornaliere (09:00 in Italia con entrambi gli orari legali)."""
    pacifico = pytz.timezone("America/Los_Angeles")
    adesso = (adesso or datetime.now(pytz.utc)).astimezone(pacifico)
    domani = pacifico.localize(datetime.combine(adesso.date() + timedelta(days=1), dt_time(0, 0)))
    return domani.astimezone(TZ_ROMA).strftime("%H:%M")


def descrivi_quota(testo):
    """Quale limite e' stato colpito, a parole, leggendo i campi quotaId /
    quotaMetric / quotaValue del 429 (es. 'GenerateRequestsPerDayPerProjectPerModel-FreeTier').
    Stringa vuota se i campi mancano: serve solo a informare, non deve mai rompere niente."""
    try:
        testo = str(testo)
        campo = lambda nome: re.findall(nome + r"""\W+([^'",}\s]+)""", testo)
        ids, metriche, valori = campo("quotaId"), campo("quotaMetric"), campo("quotaValue")
        parti = []
        for i in range(max(len(ids), len(metriche))):
            chiave = ((ids[i] if i < len(ids) else "") + " " + (metriche[i] if i < len(metriche) else "")).lower()
            cosa = "token" if "token" in chiave else ("richieste" if "request" in chiave else "quota")
            quando = "al giorno" if ("perday" in chiave or "per_day" in chiave) else (
                "al minuto" if ("perminute" in chiave or "per_minute" in chiave) else "")
            extra = [f"limite {valori[i]}"] if i < len(valori) else []
            if quando == "al giorno":
                extra.append(f"si azzera alle {ora_azzeramento_quota_giornaliera()} italiane")
            parti.append(" ".join(x for x in (cosa, quando) if x) + (", " + ", ".join(extra) if extra else ""))
        return "; ".join(dict.fromkeys(parti))
    except Exception:
        return ""


def chiama_gemini_con_fallback(chiamata, modelli=MODELLI_GEMINI, tentativi_per_modello=2, backoff_base=2.0):
    """Esegue `chiamata(modello)` scorrendo la catena finche' uno risponde.

    Perche' non basta richiedi_con_retry() di api_utils: quello avvolge
    requests.get(), mentre Gemini passa dall'SDK google-genai — client HTTP
    diverso, stessa identica situazione di googleapiclient per Sheets (vedi
    la regola su num_retries=3 in CLAUDE.md).

    Quattro comportamenti distinti, perche' non tutti gli errori vanno trattati
    allo stesso modo:
    - sovraccarico (503/500/timeout): riprova sullo stesso modello, poi
      passa al successivo. Riprovare *lo stesso* modello saturo non basta:
      la prima versione di questo retry (3 tentativi in 6 secondi) non ha
      risolto niente, perche' la saturazione dura minuti, non secondi.
    - quota esaurita (429): se Google indica un retryDelay <= MAX_ATTESA_QUOTA_S
      si aspetta quel tempo UNA volta e si riprova; altrimenti (quota
      giornaliera) si passa subito al modello dopo, senza dormire.
    - modello non disponibile (404): passa subito al successivo senza
      riprovare. I modelli vengono ritirati (gemini-2.5-flash e' gia'
      "no longer available"): la catena non deve morire per questo.
    - qualsiasi altro errore (chiave non valida, prompt rifiutato): rilanciato
      subito, perche' riprovare non lo risolve e farebbe solo aspettare.
    """
    ultimo_errore = None
    inizio = time.time()
    quota_vista = False
    attese_viste = []
    limiti = {}
    attesa_residua = MAX_ATTESA_QUOTA_TOTALE_S
    for modello in modelli:
        if time.time() - inizio + TIMEOUT_GEMINI_MS / 1000 > TEMPO_MAX_SCANSIONE_S:
            logging.warning(f"Gemini: tempo massimo di scansione raggiunto, salto '{modello}' e i successivi")
            break
        aspettato = False
        for tentativo in range(1, tentativi_per_modello + 1):
            try:
                risposta = chiamata(modello)
                di_riserva = modello != modelli[0]
                ultima_lettura_ia.update(modello=modello, secondi=time.time() - inizio, di_riserva=di_riserva, cloudflare=False)
                if di_riserva:
                    logging.warning(f"Gemini: risposta ottenuta dal modello di riserva '{modello}'")
                return risposta
            except Exception as e:
                ultimo_errore = e
                testo_errore = str(e).upper()
                if any(codice in testo_errore for codice in ERRORI_MODELLO_NON_DISPONIBILE):
                    logging.warning(f"Gemini: modello '{modello}' non disponibile, passo al successivo")
                    break
                if not any(codice in testo_errore for codice in ERRORI_GEMINI_TRANSITORI):
                    raise
                logging.warning(f"Gemini: '{modello}' non disponibile (tentativo {tentativo}/{tentativi_per_modello}): {str(e)[:120]}")
                if e_quota_esaurita(e):
                    quota_vista = True
                    ritardo = ritardo_quota_secondi(e)
                    if ritardo is not None:
                        attese_viste.append(ritardo)
                    limite = descrivi_quota(e)
                    if limite:
                        limiti[modello] = limite
                        logging.warning(f"Gemini: limite di quota colpito da '{modello}': {limite}")
                    if (ritardo is not None and ritardo <= MAX_ATTESA_QUOTA_S
                            and ritardo <= attesa_residua and not aspettato
                            and tentativo < tentativi_per_modello):
                        aspettato = True
                        attesa_residua -= ritardo
                        logging.warning(f"Gemini: quota di '{modello}' esaurita, aspetto {ritardo:.0f}s come indicato da Google")
                        time.sleep(ritardo + 1)
                        continue
                    logging.warning(f"Gemini: quota di '{modello}' esaurita (attesa {ritardo}s), passo al successivo")
                    break
                if any(codice in testo_errore for codice in ERRORI_SENZA_SECONDO_TENTATIVO):
                    logging.warning(f"Gemini: '{modello}' ha superato il tempo massimo, passo al successivo senza riprovarlo")
                    break
                if tentativo < tentativi_per_modello:
                    time.sleep(backoff_base ** tentativo)
    if quota_vista:
        raise GeminiQuotaEsaurita(
            f"Quota Gemini esaurita sulla chiave ({', '.join(modelli)}). Ultimo errore: {ultimo_errore}",
            attesa_suggerita=min(attese_viste) if attese_viste else None,
            anche_sovraccarico=not e_quota_esaurita(ultimo_errore),
            limiti=limiti,
        )
    raise GeminiSovraccarico(
        f"Tutti i modelli Gemini provati sono sovraccarichi ({', '.join(modelli)}). "
        f"Ultimo errore: {ultimo_errore}"
    )


PROMPT_LETTURA_SCHEDINA = """
    Sei un assistente esperto nell'analisi di schedine di scommesse sportive. Analizza queste immagini con estrema attenzione (potrebbero essere più schermate della stessa bolletta).

    1. **VINCITA POTENZIALE ("vincita_potenziale"):**
       - Cerca la dicitura relativa alla vincita totale stimata, vincita massima, o potenziale rimborso in fondo alla schedina.
       - Restituisci SOLO IL VALORE NUMERICO FINALE IN EURO (es. "72.50"). Niente simboli o testo.

    2. **EVENTI DELLA SCHEDINA:**
       Estrai la lista di TUTTI gli eventi presenti nelle immagini dividendola tassativamente in queste 4 categorie: "Combo", "Fisse", "Doppie Chance", "Variabili".
       Per ogni evento fornisci le chiavi esatte: "partita", "pronostico", "quota".
       
       **IMPORTANTE: REGOLE PER IL CAMPO "pronostico":**
       Devi normalizzare i pronostici restituendo ESCLUSIVAMENTE uno dei seguenti valori esatti: `1`, `X`, `2`, `1X`, `X2`, `12`, `OVER_2.5`, `UNDER_2.5`, `GOAL`, `NOGOAL`, `PARI`, `DISPARI`.
       Per le combo usa il formato esatto unendo con `+`, ad esempio: `1+OVER_2.5`, `X2+GOAL`, `2+UNDER_2.5`.
       - NON INCLUDERE MAI prefissi o diciture lunghe come 'ESITO FINALE:', 'DOPPIA CHANCE:', '1X2:', 'U/OVER_2.5:'.
       - NON INCLUDERE MAI i nomi delle squadre (es. 'MILAN', 'ROMA') nel pronostico. Sostituisci il nome con il segno `1` o `2` corrispondente, o `X` se c'è scritto 'PAREGGIO'.
       - Converti qualsiasi abbreviazione come 'O' o 'U' in 'OVER_2.5' o 'UNDER_2.5'.
       - Converti 'GG' o 'G' in 'GOAL', e 'NG' in 'NOGOAL'.
       - DOPPIA CHANCE SCRITTA A PAROLE (es. bet365 "Venezia o Lecce", mercato "Doppia chance"): conta CHI c'e' nella frase, non l'ordine. Squadra di casa O squadra ospite = `12`; squadra di casa O pareggio = `1X`; pareggio O squadra ospite = `X2`. "Venezia o Lecce" con Venezia in casa e Lecce fuori e' `12`, MAI `1X`.
       - NON RESTITUIRE MAI un pronostico bare come 'SI', 'SÌ' o 'NO': alcuni bookmaker mostrano il mercato "Entrambe le squadre segnano" come una domanda con risposta Sì/No. In quel caso guarda il nome del mercato nella schermata e converti: 'Sì' → `GOAL`, 'No' → `NOGOAL`. Applica lo stesso ragionamento per qualsiasi altro mercato mostrato come Sì/No: individua a cosa si riferisce e restituisci sempre uno dei valori esatti elencati sopra, mai la risposta letterale.
    """


class LetturaRiservaFallita(Exception):
    """La lettura di riserva (Cloudflare Workers AI) non ha prodotto una schedina
    valida. Mai trasformata in una schedina vuota: chi la riceve segnala l'errore."""


# Piano B GRATUITO quando l'intera catena Gemini fallisce per quota/sovraccarico
# (16/10/2026). Cloudflare Workers AI: 10.000 neuron/giorno gratis, reset 00:00 UTC
# (developers.cloudflare.com/workers-ai/platform/pricing/). Modelli scelti dalla
# documentazione ufficiale (schemi JSON dei modelli, repo cloudflare-docs): entrambi
# accettano immagini come messages[].content[].image_url.url in data URI base64
# ("HTTP URL will not be accepted"); Scout supporta response_format json_schema,
# Mistral Small 3.1 il solo guided_json. Llama 3.2 Vision e' escluso: niente JSON
# mode e richiede di accettare la licenza Meta con una richiesta "agree".
MODELLI_CLOUDFLARE_AI = (
    ("@cf/meta/llama-4-scout-17b-16e-instruct", "response_format"),
    ("@cf/mistralai/mistral-small-3.1-24b-instruct", "guided_json"),
)
TIMEOUT_CLOUDFLARE_AI_S = 90  # misurato il 16/10: Llama 4 Scout legge una schedina in 60-80 s
MAX_TOKEN_CLOUDFLARE_AI = 2048  # il default di Workers AI e' 256: tronca un JSON da 10 eventi


def lettura_riserva_attiva():
    """Interruttore LETTURA_RISERVA_CLOUDFLARE (default spento) + credenziali presenti."""
    acceso = os.environ.get("LETTURA_RISERVA_CLOUDFLARE", "").strip().lower() in ("1", "true", "si", "sì", "on", "yes")
    return bool(acceso and os.environ.get("CLOUDFLARE_AI_TOKEN", "").strip()
                and os.environ.get("CLOUDFLARE_ACCOUNT_ID", "").strip())


def _senza_segreti_ai(testo):
    """Toglie token e account id Cloudflare da un messaggio d'errore (l'URL di requests li contiene)."""
    testo = str(testo)
    for riservato in (os.environ.get("CLOUDFLARE_AI_TOKEN", "").strip(), os.environ.get("CLOUDFLARE_ACCOUNT_ID", "").strip()):
        if riservato:
            testo = testo.replace(riservato, "***")
    return testo[:300]


def immagine_a_data_uri(img):
    buffer = io.BytesIO()
    img.save(buffer, format="JPEG", quality=85)
    return "data:image/jpeg;base64," + base64.b64encode(buffer.getvalue()).decode()


def valida_lettura_riserva(grezzo):
    """Dal testo (o oggetto) del modello di riserva al JSON-stringa che il resto del
    bot si aspetta. Solleva LetturaRiservaFallita se non e' una schedina credibile:
    vuota, malformata o con righe senza partita/pronostico/quota. Un risultato vuoto
    dall'IA e' un fallimento da segnalare, mai un dato da confermare (CLAUDE.md)."""
    dati = grezzo
    if isinstance(grezzo, str):
        testo = re.sub(r"^```(?:json)?\s*|\s*```$", "", grezzo.strip())
        try:
            dati = json.loads(testo)
        except ValueError:
            raise LetturaRiservaFallita("risposta non in formato JSON")
    if not isinstance(dati, dict):
        raise LetturaRiservaFallita("JSON non e' un oggetto")
    eventi = estrai_eventi_per_categoria(dati)
    tutti = [ev for c in CATEGORIE_SCHEDINA for ev in eventi[c]]
    if not tutti:
        raise LetturaRiservaFallita("nessun evento riconosciuto")
    for ev in tutti:
        if not all(str(ev.get(k, "")).strip() for k in ("partita", "pronostico", "quota")):
            raise LetturaRiservaFallita("evento senza partita, pronostico o quota")
    return json.dumps(dati)


def chiama_cloudflare_ai(modello, formato, prompt, immagini):
    """Una richiesta a Workers AI. Restituisce il contenuto grezzo della risposta (str o dict)."""
    token = os.environ.get("CLOUDFLARE_AI_TOKEN", "").strip()
    account = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "").strip()
    contenuto = [{"type": "text", "text": prompt}] + [
        {"type": "image_url", "image_url": {"url": immagine_a_data_uri(i)}} for i in immagini]
    corpo = {"messages": [{"role": "user", "content": contenuto}],
             "max_tokens": MAX_TOKEN_CLOUDFLARE_AI, "temperature": 0}
    if formato == "response_format":
        corpo["response_format"] = {"type": "json_schema", "json_schema": SCHEMA_SCHEDINA}
    else:
        corpo["guided_json"] = SCHEMA_SCHEDINA
    r = richiedi_con_retry(
        f"https://api.cloudflare.com/client/v4/accounts/{account}/ai/run/{modello}",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        timeout=TIMEOUT_CLOUDFLARE_AI_S, tentativi=1, metodo="POST", dati=json.dumps(corpo))
    j = r.json()
    if not isinstance(j, dict) or j.get("success") is False:
        raise LetturaRiservaFallita("risposta Cloudflare con success=false")
    risultato = j.get("result") or {}
    if isinstance(risultato, dict):
        if risultato.get("response") is not None:
            return risultato["response"]
        scelte = risultato.get("choices") or []
        if scelte and isinstance(scelte[0], dict):
            return (scelte[0].get("message") or {}).get("content")
    return None


def leggi_con_cloudflare(prompt, immagini, modelli=None):
    """Prova i modelli Workers AI in ordine. Restituisce (json_str, modello); se nessuno
    da' una schedina valida solleva LetturaRiservaFallita. Ogni errore e' loggato senza segreti."""
    inizio = time.time()
    problemi = []
    for modello, formato in (modelli or MODELLI_CLOUDFLARE_AI):
        try:
            testo = valida_lettura_riserva(chiama_cloudflare_ai(modello, formato, prompt, immagini))
            ultima_lettura_ia.update(modello=modello, secondi=time.time() - inizio, di_riserva=True, cloudflare=True)
            logging.warning(f"Lettura di riserva Cloudflare riuscita con '{modello}'")
            return testo, modello
        except Exception as e:
            problemi.append(f"{modello}: {_senza_segreti_ai(e)}")
            logging.warning(f"Lettura di riserva Cloudflare: '{modello}' non riuscita: {_senza_segreti_ai(e)}")
    raise LetturaRiservaFallita("; ".join(problemi))


def prepara_foto(lista_percorsi_foto, dimensione=None):
    """Foto aperte e ridotte (draft + thumbnail: vedi il commento sulla memoria)."""
    dimensione = dimensione or DIMENSIONE_MAX_FOTO
    immagini = []
    for percorso in lista_percorsi_foto:
        with Image.open(percorso) as originale:
            # draft() dice al decoder JPEG di produrre GIA' l'immagine ridotta,
            # invece di decodificarla a piena risoluzione per poi rimpicciolirla.
            # Misurato il 04/09/2026: una foto 4032x3024 (inviata come "file"
            # invece che come "foto" compressa da Telegram) costa 46,7 MB di
            # picco senza draft() e ~0 MB con draft(). Con tre foto sono oltre
            # 140 MB su un piano Render da 512 — molto piu' di tutti i dati
            # della stagione messi insieme, che pesano 1,6 MB (Sessione 16).
            originale.draft('RGB', dimensione)
            img = originale.convert('RGB')
        img.thumbnail(dimensione)
        immagini.append(img)
    return immagini


def config_lettura_gemini(media_resolution=None):
    """GenerateContentConfig della lettura schedine. `media_resolution` None = quella
    configurata (GEMINI_MEDIA_RESOLUTION); se non c'e' nulla non si passa, come sempre."""
    mr = media_resolution if media_resolution is not None else MEDIA_RESOLUTION_GEMINI
    extra = {} if mr in (None, types.MediaResolution.MEDIA_RESOLUTION_UNSPECIFIED) else {"media_resolution": mr}
    return types.GenerateContentConfig(
        response_mime_type="application/json",
        response_schema=SCHEMA_SCHEDINA,
        http_options=types.HttpOptions(timeout=TIMEOUT_GEMINI_MS),
        **extra,
    )


def leggi_con_gemini(client, immagini, media_resolution=None, modelli=None):
    config = config_lettura_gemini(media_resolution)
    kwargs = {"modelli": modelli} if modelli else {}
    response = chiama_gemini_con_fallback(lambda modello: client.models.generate_content(
        model=modello, contents=[PROMPT_LETTURA_SCHEDINA] + immagini, config=config), **kwargs)
    # Token in ingresso della chiamata: serve a misurare il risparmio di foto piu' piccole.
    ultima_lettura_ia["token_ingresso"] = getattr(getattr(response, "usage_metadata", None), "prompt_token_count", None)
    return response.text


def analizza_schedine_multiple(lista_percorsi_foto):
    client = get_gemini_client()
    if not client: raise Exception("Chiave API Gemini non configurata o vuota!")

    immagini_ottimizzate = prepara_foto(lista_percorsi_foto)

    logging.info(f"Analisi schedina: {len(immagini_ottimizzate)} foto pronte, memoria {memoria_mb():.0f} MB (picco {memoria_picco_mb():.0f})")
    try:
        testo = leggi_con_gemini(client, immagini_ottimizzate)
    except GeminiSovraccarico as errore_gemini:
        # Quota o sovraccarico su TUTTA la catena: se l'interruttore e' acceso si
        # prova il piano B gratuito. Senza interruttore/token il comportamento e'
        # quello di sempre (l'eccezione sale al chiamante).
        if not lettura_riserva_attiva():
            raise
        logging.warning("Gemini non disponibile, provo la lettura di riserva Cloudflare")
        try:
            testo, _ = leggi_con_cloudflare(PROMPT_LETTURA_SCHEDINA, immagini_ottimizzate)
        except LetturaRiservaFallita:
            errore_gemini.riserva_fallita = True  # il chiamante lo dice all'admin
            raise errore_gemini
    # Le immagini decodificate non servono piu': e' il punto giusto per
    # restituire la memoria all'OS invece di lasciarla intrappolata nell'arena
    # del thread che ha appena fatto il lavoro pesante (vedi il commento di
    # libera_memoria_al_sistema_operativo). Il log prima/dopo rende l'effetto
    # verificabile in produzione, non solo teorico.
    del immagini_ottimizzate
    prima = memoria_mb()
    libera_memoria_al_sistema_operativo()
    logging.info(f"Analisi schedina completata: memoria {prima:.0f} MB -> {memoria_mb():.0f} MB dopo il rilascio")
    return testo

def normalizza_nomi_partite(dati_json, giornata_num):
    try:
        url = f"https://api.football-data.org/v4/competitions/SA/matches?matchday={giornata_num}"
        matches = richiedi_con_retry(url, headers={"X-Auth-Token": FOOTBALL_DATA_KEY}).json().get("matches", [])
        if not matches: return dati_json
        
        dati = json.loads(dati_json)
        # Gli eventi restituiti sono gli stessi oggetti contenuti in `dati`:
        # modificarli qui aggiorna il JSON che viene poi riserializzato.
        eventi_per_categoria = estrai_eventi_per_categoria(dati)
        for cat in CATEGORIE_SCHEDINA:
            for ev in eventi_per_categoria.get(cat, []):
                # Qualunque forma ("A - B", "A-B", "A vs B", "A B" senza separatore:
                # Gemini ha omesso il trattino il 09/10/2026) si riconduce alla partita
                # ufficiale; se non e' UNA sola il testo resta com'e' e il calcolo
                # la segnalera' DA VERIFICARE.
                m = abbina_partita(ev.get("partita", ""), matches)
                if m:
                    ev["partita"] = f"{m['homeTeam'].get('shortName') or m['homeTeam']['name']} - {m['awayTeam'].get('shortName') or m['awayTeam']['name']}"
        return json.dumps(dati)
    except: return dati_json

def normalizza_pronostico(pronostico_raw):
    """
    Pulisce e standardizza le diciture dei pronostici per evitare discrepanze.
    """
    p = str(pronostico_raw).upper().strip()
    
    # Rimuovi spazi extra tra simboli e numeri (es "O 2.5" -> "O2.5", "1 +" -> "1+")
    p = re.sub(r'\s+', ' ', p)
    
    # Alias GOAL / NOGOAL
    if p in ["GG", "GOAL/GOAL", "G/G", "G", "GOL", "SI", "SÌ"]:
        p = "GOAL"
    elif p in ["NG", "NOGOAL", "NO GOAL", "NO/GOAL", "N/G", "NO"]:
        p = "NOGOAL"

    # Alias doppie chance scritte in ordine invertito (es. "2X" -> "X2")
    if p == "2X":
        p = "X2"
    elif p == "X1":
        p = "1X"
    elif p == "21":
        p = "12"
        
    # Alias OVER / UNDER
    # Mappa roba tipo "PIU DI 2.5", "O2.5", "+2.5", "OVER 2,5" in "OVER_2.5"
    p = p.replace(",", ".")
    p = re.sub(r'(?:O|OVER|PI[UÙ]\s*DI|\+)\s*2\.5', 'OVER_2.5', p)
    p = re.sub(r'(?:U|UNDER|MENO\s*DI|\-)\s*2\.5', 'UNDER_2.5', p)
    
    # Sostituzioni classiche di "buona fede" (over 1.5 e under 3.5 = 2.5)
    p = re.sub(r'(?:O|OVER|PI[UÙ]\s*DI|\+)\s*1\.5', 'OVER_2.5', p)
    p = re.sub(r'(?:U|UNDER|MENO\s*DI|\-)\s*3\.5', 'UNDER_2.5', p)

    # Gestione Combo (es "1+O2.5" -> "1+OVER_2.5")
    # Facciamo una passata per espandere componenti comuni
    if "+" in p or "&" in p or " E " in p:
        p = p.replace("&", "+").replace(" E ", "+")
        parti = [part.strip() for part in p.split("+")]
        nuove_parti = []
        for part in parti:
            if part in ["GG", "G"]: part = "GOAL"
            elif part in ["NG"]: part = "NOGOAL"
            elif part in ["O2.5", "O 2.5", "+2.5"]: part = "OVER_2.5"
            elif part in ["U2.5", "U 2.5", "-2.5"]: part = "UNDER_2.5"
            elif part == "2X": part = "X2"
            elif part == "X1": part = "1X"
            elif part == "21": part = "12"
            nuove_parti.append(part)
        p = "+".join(nuove_parti)

    return p

_CATEGORIA_PER_PRONOSTICO = {
    "1": "Fisse", "X": "Fisse", "2": "Fisse",
    "1X": "Doppie Chance", "X2": "Doppie Chance", "12": "Doppie Chance",
    "OVER_2.5": "Variabili", "UNDER_2.5": "Variabili", "GOAL": "Variabili",
    "NOGOAL": "Variabili", "PARI": "Variabili", "DISPARI": "Variabili",
}


def categoria_da_pronostico(pronostico_normalizzato):
    """Categoria prevista dal regolamento per un pronostico GIA' normalizzato, o
    None se non lo riconosce (in quel caso vale la categoria data dal modello: il
    calcolo lo segnalera' DA VERIFICARE, mai indovinare). La categoria non la
    decide l'IA: gemini-flash-lite-latest metteva GOAL in "Fisse" (16/10/2026)."""
    p = str(pronostico_normalizzato).strip()
    if "+" in p:
        return "Combo"
    return _CATEGORIA_PER_PRONOSTICO.get(p)


def riclassifica_eventi(eventi_per_categoria, modello=None):
    """Sposta ogni evento nella categoria del regolamento, conservando l'ordine
    di lettura. Gli eventi non riconosciuti restano dove li ha messi il modello.
    Va chiamata sull'output di estrai_eventi_per_categoria."""
    risultato = {c: [] for c in CATEGORIE_SCHEDINA}
    for categoria in CATEGORIE_SCHEDINA:
        for ev in eventi_per_categoria.get(categoria, []):
            giusta = categoria_da_pronostico(normalizza_pronostico(ev.get("pronostico", ""))) or categoria
            if giusta != categoria:
                logging.info(f"Riclassificato ({modello or 'modello sconosciuto'}): "
                             f"{ev.get('partita', '???')} {ev.get('pronostico', '')}: {categoria} -> {giusta}")
            risultato[giusta].append(ev)
    return risultato


def riclassifica_json(dati_json, modello=None):
    """Come riclassifica_eventi, ma da JSON-stringa a JSON-stringa nella forma dello schema.
    Se qualcosa va storto restituisce l'originale: la riclassifica non deve mai far perdere una lettura."""
    try:
        dati = json.loads(dati_json)
        return json.dumps({"vincita_potenziale": dati.get("vincita_potenziale", "0"),
                           "eventi": riclassifica_eventi(estrai_eventi_per_categoria(dati), modello)})
    except Exception:
        logging.exception("riclassifica_json fallita, tengo le categorie del modello")
        return dati_json


class SchedinaGiaPresente(Exception):
    """Quel giocatore ha gia' righe in Giocate per quella giornata.

    Senza questo controllo il secondo caricamento si limitava ad accodare le
    righe: nessun errore, nessun avviso, e la giornata veniva contata due volte.
    Misurato su dati finti: una schedina da 50 punti ne faceva 90 (Sessione 23).
    """

    def __init__(self, giocatore, giornata, righe):
        self.giocatore = giocatore
        self.giornata = giornata
        self.righe = righe
        super().__init__(
            f"{giocatore} ha gia' {len(righe)} righe per la Giornata {giornata} "
            f"(righe {righe[0]}-{righe[-1]} del foglio)"
        )


def righe_schedina_esistente(righe_giocate, giocatore, giornata):
    """Numeri di riga del foglio (1 = intestazione) gia' occupati da quel
    giocatore in quella giornata.

    Il confronto sulla giornata passa da riga_e_della_giornata: mai per
    sottostringa, altrimenti la Giornata 1 troverebbe anche la 12 (Sessione 13).
    """
    nome = str(giocatore).strip().upper()
    return [
        numero for numero, riga in enumerate(righe_giocate, start=1)
        if len(riga) > 1
        and riga_e_della_giornata(riga[0], giornata)
        and str(riga[1]).strip().upper() == nome
    ]


def scrivi_su_sheets_con_regole(nome_giocatore, giornata_num, json_data):
    sheets_service = connetti_sheets()
    dati = json.loads(json_data)

    # Controllo PRIMA di scrivere qualunque cosa: una schedina gia' caricata non
    # va sovrascritta di nascosto ne' raddoppiata. Si legge solo A:B, le due
    # colonne che servono (giornata e giocatore).
    esistenti = righe_schedina_esistente(
        sheets_service.spreadsheets().values().get(
            spreadsheetId=SPREADSHEET_ID, range="Giocate!A:B"
        ).execute(num_retries=3).get('values', []),
        nome_giocatore, giornata_num,
    )
    if esistenti:
        raise SchedinaGiaPresente(str(nome_giocatore).strip().upper(), giornata_num, esistenti)
    
    vincita_raw = str(dati.get("vincita_potenziale", "0")).replace(',', '.')
    try:
        vincita = f"{float(vincita_raw):.2f}".replace('.', ',')
    except: vincita = "0,00"

    eventi = riclassifica_eventi(estrai_eventi_per_categoria(dati))
    righe_da_inserire = []
    prima_riga = True
    
    for categoria in ["Combo", "Fisse", "Doppie Chance", "Variabili"]:
        eventi_cat = eventi.get(categoria, [])
        for idx, evento in enumerate(eventi_cat):
            pronostico = normalizza_pronostico(evento.get("pronostico", ""))
            
            if idx >= LIMITI_SCHEDINA[categoria]:
                pronostico += " (ANNULLATA ECCESSO)"
                
            quota_raw = str(evento.get("quota", "")).replace('.', ',')
            
            riga = [f"Giornata {giornata_num}", nome_giocatore.strip().upper(), evento.get("partita", ""), categoria, pronostico, quota_raw]
            
            if prima_riga:
                riga.extend(["", vincita])
                prima_riga = False
            righe_da_inserire.append(riga)

    if righe_da_inserire:
        body = {'values': righe_da_inserire}
        sheets_service.spreadsheets().values().append(
            spreadsheetId=SPREADSHEET_ID, range="Giocate!A:I",
            valueInputOption="USER_ENTERED", body=body
        ).execute(num_retries=3)
        return True
    return False

# ==========================================
# CALCOLO RISULTATI E API
# ==========================================
def riga_e_della_giornata(valore_cella, giornata):
    """True solo se la cella "Giornata" di una riga si riferisce ESATTAMENTE a quella giornata.

    NON usare `str(giornata) in str(cella)`: e' una ricerca per sottostringa, quindi
    la giornata "1" verrebbe trovata anche dentro "Giornata 12", "Giornata 13",
    "Giornata 21"... Con quel confronto, ricalcolare la Giornata 1 riscriveva gli
    esiti di 13 giornate diverse (dimostrato: una riga gia' vinta della Giornata 12
    diventava PERSA con 0 punti, perche' agganciata al risultato della Giornata 1
    tramite il fallback sull'ordine invertito, dato che andata e ritorno hanno le
    stesse due squadre). Il problema sarebbe esploso dalla Giornata 10 in poi.
    Vedi PROJECT_LOG.md, Sessione 13.
    """
    testo = str(valore_cella).strip().lower()
    if not testo.startswith("giornata"):
        return False
    return testo.replace("giornata", "").strip() == str(giornata).strip()

def ottieni_giornata_corrente():
    """Giornata corrente secondo Football-Data, o None se l'API non risponde.

    Ritorna None (non 1) di proposito: prima un errore di rete faceva ripiegare
    sulla Giornata 1, e i job schedulati finivano per ricalcolare/controllare la
    giornata sbagliata. Ogni chiamante deve gestire il None saltando il giro.
    """
    try:
        res = richiedi_con_retry("https://api.football-data.org/v4/competitions/SA", headers={"X-Auth-Token": FOOTBALL_DATA_KEY}).json()
        giornata = res.get('currentSeason', {}).get('currentMatchday')
        return giornata if giornata else None
    except Exception:
        logging.error("ottieni_giornata_corrente: API non raggiungibile, giro saltato")
        return None

def stagione_corrente():
    """Etichetta della stagione in corso secondo Football-Data, o None."""
    try:
        res = richiedi_con_retry(
            "https://api.football-data.org/v4/competitions/SA",
            headers={"X-Auth-Token": FOOTBALL_DATA_KEY}
        ).json()
        return etichetta_stagione(res.get("currentSeason", {}).get("startDate"))
    except Exception:
        return None

# ==========================================
# STATO PERSISTENTE FRA UN RIAVVIO E L'ALTRO
# ==========================================
# Le variabili di deduplica (quale riepilogo ho gia' mandato, quali anomalie ho
# gia' segnalato) vivevano solo in RAM: a ogni riavvio di Render si azzeravano e
# il bot rimandava cose gia' mandate. Il disco di Render e' effimero, quindi
# l'unico posto stabile e' lo spreadsheet, dove sta gia' tutto il resto.
#
# Il foglio "Stato" e' due colonne (Chiave, Valore) e lo scrive solo il bot.
# Viene riscritto per intero a ogni salvataggio, mai per indice di riga: e'
# minuscolo, e cosi' non si tocca la meccanica che causo' il bug delle 13
# giornate. Un valore vuoto vale come "non impostato", quindi il foglio non si
# accorcia mai e non restano righe orfane.
NOME_FOGLIO_STATO = "Stato"
CHIAVE_ULTIMO_RIEPILOGO = "ultima_giornata_riepilogo"
CHIAVE_ULTIMO_AUTO_UPDATE = "ultimo_auto_update"
CHIAVE_AVVISI_SNAPSHOT = "avvisi_snapshot"  # impronta degli avvisi gia' mandati agli admin (Fase 1B)
CHIAVE_SCHEDINE_SITO_IMPORTATE = "schedine_sito_importate"  # ultima giornata le cui schedine del sito sono nel foglio
CHIAVE_TENTATIVI_IMPORTAZIONE = "importazione_tentativi"    # "G|n": importazioni iniziate e non finite (freno ai riavvii)
CHIAVE_RISULTATI_MANUALI = "risultati_manuali"  # JSON {"11": [{casa, ospite, gol_casa, gol_ospite}]}: risultati inseriti a mano


def leggi_stato(chiave, default=None, service=None):
    """Valore salvato per quella chiave, o `default`.

    Non solleva mai: se il foglio non c'e' o non e' leggibile restituisce il
    default. Chi la usa deve poter continuare — una deduplica che non funziona
    fa mandare un messaggio in piu', mentre un errore qui bloccherebbe il
    lavoro vero.
    """
    try:
        service = service or connetti_sheets()
        righe = service.spreadsheets().values().get(
            spreadsheetId=SPREADSHEET_ID, range=f"{NOME_FOGLIO_STATO}!A:B"
        ).execute(num_retries=3).get("values", [])
    except Exception as e:
        logging.warning("Foglio Stato non leggibile (%s): uso il default", e)
        return default
    for riga in righe:
        if riga and str(riga[0]).strip() == chiave:
            valore = str(riga[1]).strip() if len(riga) > 1 else ""
            return valore or default
    return default


def scrivi_stato(chiave, valore, service=None):
    """Salva (o azzera, con valore vuoto) una chiave nel foglio Stato.

    Crea il foglio se non esiste: cosi' non c'e' niente da preparare a mano,
    ne' ora ne' quando si aggiungera' un'altra chiave.
    """
    service = service or connetti_sheets()
    meta = service.spreadsheets().get(spreadsheetId=SPREADSHEET_ID).execute(num_retries=3)
    titoli = {f["properties"]["title"] for f in meta.get("sheets", [])}

    righe = []
    if NOME_FOGLIO_STATO not in titoli:
        service.spreadsheets().batchUpdate(
            spreadsheetId=SPREADSHEET_ID,
            body={"requests": [{"addSheet": {"properties": {"title": NOME_FOGLIO_STATO}}}]}
        ).execute(num_retries=3)
    else:
        righe = service.spreadsheets().values().get(
            spreadsheetId=SPREADSHEET_ID, range=f"{NOME_FOGLIO_STATO}!A:B"
        ).execute(num_retries=3).get("values", [])

    valori = {str(r[0]).strip(): (str(r[1]).strip() if len(r) > 1 else "")
              for r in righe[1:] if r and str(r[0]).strip()}
    valori[chiave] = str(valore)

    service.spreadsheets().values().update(
        spreadsheetId=SPREADSHEET_ID, range=f"{NOME_FOGLIO_STATO}!A1",
        valueInputOption="RAW",
        body={"values": [["Chiave", "Valore"]] + [[k, v] for k, v in sorted(valori.items())]}
    ).execute(num_retries=3)


def archivia_stagione(etichetta):
    """Congela la stagione conclusa e prepara i fogli per quella nuova.

    Per ogni foglio di lavoro: ne crea una copia rinominata "<Nome> <etichetta>"
    e poi svuota l'originale lasciando la riga di intestazione.

    L'ordine conta: prima si duplicano TUTTI i fogli e si verifica che le copie
    esistano davvero, e solo dopo si cancella qualcosa. Se una duplicazione
    fallisce si interrompe senza aver toccato i dati.

    Ritorna un riepilogo testuale di cosa e' stato fatto.
    """
    service = connetti_sheets()
    meta = service.spreadsheets().get(spreadsheetId=SPREADSHEET_ID).execute(num_retries=3)
    fogli = {f["properties"]["title"]: f["properties"]["sheetId"] for f in meta.get("sheets", [])}

    # 1) Controlli preliminari: niente sovrascritture accidentali
    for nome in FOGLI_STAGIONE:
        if nome not in fogli:
            raise Exception(f"Foglio '{nome}' non trovato: archiviazione annullata.")
        if f"{nome} {etichetta}" in fogli:
            raise Exception(f"Esiste gia' un foglio '{nome} {etichetta}': archiviazione gia' fatta?")

    # 2) Duplicazione di tutti i fogli
    richieste = [{
        "duplicateSheet": {
            "sourceSheetId": fogli[nome],
            "newSheetName": f"{nome} {etichetta}",
        }
    } for nome in FOGLI_STAGIONE]
    service.spreadsheets().batchUpdate(
        spreadsheetId=SPREADSHEET_ID, body={"requests": richieste}
    ).execute(num_retries=3)

    # 3) Verifica che le copie ci siano DAVVERO prima di cancellare
    meta_dopo = service.spreadsheets().get(spreadsheetId=SPREADSHEET_ID).execute(num_retries=3)
    titoli_dopo = {f["properties"]["title"] for f in meta_dopo.get("sheets", [])}
    mancanti = [f"{n} {etichetta}" for n in FOGLI_STAGIONE if f"{n} {etichetta}" not in titoli_dopo]
    if mancanti:
        raise Exception(f"Copie non create ({', '.join(mancanti)}): NON ho cancellato nulla.")

    # 4) Solo ora si svuotano i fogli di lavoro, mantenendo l'intestazione
    righe_archiviate = {}
    for nome in FOGLI_STAGIONE:
        valori = service.spreadsheets().values().get(
            spreadsheetId=SPREADSHEET_ID, range=nome
        ).execute(num_retries=3).get("values", [])
        righe_archiviate[nome] = max(0, len(valori) - 1)
        if len(valori) > 1:
            service.spreadsheets().values().clear(
                spreadsheetId=SPREADSHEET_ID, range=f"{nome}!2:{len(valori)}", body={}
            ).execute(num_retries=3)

    # Senza questo, il riepilogo della Giornata 5 della stagione NUOVA verrebbe
    # scambiato per gia' mandato (e' lo stesso numero di giornata).
    # Idem per l'ultimo AUTO UPDATE: stessa giornata e stesso report nell'anno
    # nuovo (es. tutti a 0 punti) verrebbero scambiati per gia' mandati.
    # Idem per gli avvisi dello snapshot (deduplica per testo, ma i testi nominano giornate).
    global _avvisi_visti
    _avvisi_visti = None
    # Idem per l'importazione delle schedine del sito: la Giornata 1 dell'anno dopo non e' gia' importata.
    for chiave in (CHIAVE_ULTIMO_RIEPILOGO, CHIAVE_ULTIMO_AUTO_UPDATE, CHIAVE_AVVISI_SNAPSHOT,
                   CHIAVE_SCHEDINE_SITO_IMPORTATE, CHIAVE_TENTATIVI_IMPORTAZIONE,
                   CHIAVE_RISULTATI_MANUALI):  # la Giornata 11 dell'anno dopo e' un'altra partita
        try:
            scrivi_stato(chiave, "")
        except Exception as e:
            logging.error("Stato '%s' non azzerato dopo l'archiviazione: %s", chiave, e)

    dettaglio = "\n".join(f"- {n}: {righe_archiviate[n]} righe → «{n} {etichetta}»" for n in FOGLI_STAGIONE)
    return f"✅ *Stagione {etichetta} archiviata.*\n\n{dettaglio}\n\nI fogli di lavoro sono ora vuoti e pronti per la nuova stagione."

def saldo_cassa(righe_cassa):
    """Saldo del fondo cassa, RICALCOLATO sommando tutte le entrate.

    Prima si leggeva il saldo dall'ultima riga ("Saldo Totale") e ci si sommava
    sopra il nuovo movimento. Funziona finche' nessuno tocca il foglio a mano: ma
    basta una riga inserita fuori ordine, una correzione manuale di un importo
    (come i 430 EUR di Paolo, arrotondati rispetto ai 427,85 calcolati) o un
    riordino delle righe perche' il saldo diverga in silenzio, e da li' in poi
    ogni movimento successivo eredita l'errore.

    Ricalcolarlo dalla somma delle entrate lo rende autocorrettivo: se una riga
    viene corretta a mano, il saldo si riallinea da solo al movimento dopo.
    Vedi PROJECT_LOG.md, Sessione 13.
    """
    totale = 0.0
    for i, riga in enumerate(righe_cassa):
        if i == 0 and len(riga) > 2 and str(riga[2]).strip() == "Entrate":
            continue  # riga di intestazione
        if len(riga) > 2 and str(riga[2]).strip():
            totale += estrai_numero(riga[2])
    return totale

ESITO_DA_VERIFICARE = "⚠️ DA VERIFICARE"
ESITO_RINVIATA = "⏸️ RINVIATA"
# Stati Football-Data che indicano una partita non giocata e rimandata: il
# regolamento dice di aspettare il recupero per assegnare i punti.
STATI_PARTITA_RINVIATA = ("POSTPONED", "SUSPENDED", "CANCELLED")

def valuta_singolo_segno(p, gol_casa, gol_ospite):
    """Valuta UN singolo segno (senza '+'). Ritorna:
       True  = vinto
       False = perso
       None  = segno NON riconosciuto (non si indovina: va segnalato all'admin)

    Il valore None e' il punto centrale di questa funzione. La versione precedente
    di controlla_esito() considerava vinto tutto cio' che non riconosceva, quindi
    un pronostico mai visto ("SI", "2X", una lettura IA vuota...) diventava punti
    regalati in silenzio. Vedi PROJECT_LOG.md, Sessione 8.
    """
    tot = gol_casa + gol_ospite
    segno = "1" if gol_casa > gol_ospite else ("2" if gol_ospite > gol_casa else "X")
    entrambe = "GOAL" if (gol_casa > 0 and gol_ospite > 0) else "NOGOAL"

    if p in ("1", "X", "2"): return p == segno
    if p == "1X": return segno in ("1", "X")
    if p == "X2": return segno in ("X", "2")
    if p == "12": return segno in ("1", "2")
    if p == "GOAL": return entrambe == "GOAL"
    if p == "NOGOAL": return entrambe == "NOGOAL"
    if p == "PARI": return (tot % 2) == 0
    if p == "DISPARI": return (tot % 2) != 0

    # OVER_x / UNDER_x con soglia esplicita. Le soglie in uso sono .5 (mai pareggio
    # esatto col totale gol); si mantengono >= e <= per replicare esattamente il
    # comportamento storico anche su eventuali soglie intere.
    m = re.match(r'^(OVER|UNDER)_(\d+(?:\.\d+)?)$', p)
    if m:
        soglia = float(m.group(2))
        return tot >= soglia if m.group(1) == "OVER" else tot <= soglia

    return None

def controlla_esito(pronostico, gol_casa, gol_ospite):
    """Esito di un pronostico completo (eventualmente combo con '+').
    Se anche un solo segno non e' riconosciuto, l'intero pronostico finisce in
    DA VERIFICARE: mai assegnare punti su qualcosa che non sappiamo interpretare."""
    if "ANNULLATA" in str(pronostico): return "➖ ANNULLATA"

    segni = [p.strip() for p in str(pronostico).split('+')]
    if not any(segni): return ESITO_DA_VERIFICARE

    vinta = True
    for p in segni:
        risultato = valuta_singolo_segno(p, gol_casa, gol_ospite)
        if risultato is None:
            return ESITO_DA_VERIFICARE
        if not risultato:
            vinta = False
    return "✅ VINTA" if vinta else "❌ PERSA"

def calcola_punteggio_partita(pronostico, quota):
    if "ANNULLATA" in pronostico: return 0
    punti = 6 if "+" in pronostico else (4 if pronostico in ["1","X","2"] else (1 if pronostico in ["1X","X2","12"] else 2))
    return punti * 2 if quota >= 3.50 else punti

_id_foglio_giocate_cache = None


def id_foglio_giocate(service):
    """Identificativo interno del foglio Giocate, letto una volta per processo.

    Serve solo a colorare le celle. Non cambia mai per un foglio dato, mentre
    prima veniva richiesto a Google a ogni calcolo risultati (5-6 volte al
    giorno) insieme all'anagrafica completa del file.
    """
    global _id_foglio_giocate_cache
    if _id_foglio_giocate_cache is None:
        fogli = service.spreadsheets().get(spreadsheetId=SPREADSHEET_ID).execute(num_retries=3).get('sheets', [])
        _id_foglio_giocate_cache = next(
            f['properties']['sheetId'] for f in fogli if f['properties']['title'].lower() == 'giocate'
        )
    return _id_foglio_giocate_cache


def esegui_calcolo_risultati(giornata, matches_api=None, manuali_extra=None):
    """Se matches_api non e' fornita, la scarica da Football-Data come sempre.
    Un chiamante puo' passarla gia' pronta (es. applica_risultato_manuale) per
    forzare il risultato di una partita specifica senza duplicare tutta la logica
    di matching/punteggio/scrittura sottostante."""
    service = connetti_sheets()
    if matches_api is None:
        url = f"https://api.football-data.org/v4/competitions/SA/matches?matchday={giornata}"
        try: matches_api = richiedi_con_retry(url, headers={"X-Auth-Token": FOOTBALL_DATA_KEY}).json().get("matches", [])
        except: return "Errore di connessione a Football-Data API."

    # I risultati inseriti a mano valgono a OGNI calcolo, non solo in quello lanciato
    # dall'admin: il 06/11/2026 il 2-1 di Venezia-Udinese non ha raggiunto 6 schedine
    # del sito entrate nel foglio dopo, e il «Ricalcola» successivo (Football-Data
    # ancora senza il risultato) le ha lasciate IN CORSO.
    # `manuali_extra` (il risultato appena inserito) va in fondo: a parita' di partita vince lui.
    matches_api = applica_risultati_manuali(matches_api, leggi_risultati_manuali(giornata, service) + list(manuali_extra or []))

    if not matches_api: return "Nessuna partita trovata per questa giornata."

    righe_giocate = service.spreadsheets().values().get(spreadsheetId=SPREADSHEET_ID, range="Giocate!A:I").execute(num_retries=3).get('values', [])
    logging.info(f"Calcolo G.{giornata}: lette {len(righe_giocate)} righe da Giocate, memoria {memoria_mb():.0f} MB (picco {memoria_picco_mb():.0f})")
    classifica, aggiornamenti_testo, richieste_stile = {}, [], []
    da_verificare_dettaglio = []
    colore_verde, colore_rosso, colore_grigio = {"red":0.85,"green":0.95,"blue":0.85}, {"red":0.95,"green":0.85,"blue":0.85}, {"red":0.90,"green":0.90,"blue":0.90}
    colore_giallo = {"red":1.0,"green":0.95,"blue":0.70}
    sheet_id_giocate = id_foglio_giocate(service)

    def segna_riga(idx, testo_esito, punti_partita, col):
        aggiornamenti_testo.extend([{'range': f"Giocate!G{idx+1}", 'values': [[testo_esito]]}, {'range': f"Giocate!I{idx+1}", 'values': [[punti_partita]]}])
        richieste_stile.append({"repeatCell": {"range": {"sheetId": sheet_id_giocate, "startRowIndex": idx, "endRowIndex": idx+1, "startColumnIndex": 6, "endColumnIndex": 7}, "cell": {"userEnteredFormat": {"backgroundColor": col}}, "fields": "userEnteredFormat.backgroundColor"}})

    for idx, riga in enumerate(righe_giocate):
        if not riga or not riga_e_della_giornata(riga[0], giornata): continue
        # Google Sheets NON restituisce le celle vuote in fondo a una riga: una
        # schedina compilata sul sito non ha la quota (solo la stella, che diventa
        # 3,50), quindi le sue righe senza stella e ancora senza esito arrivano
        # lunghe 5 invece di 9. Il vecchio `len(riga) < 6` le scartava in silenzio:
        # il 06/11/2026 il risultato manuale di Venezia-Udinese ha segnato 10
        # schedine su 16 e lasciato vuote 60 righe di 7 giocatori (G11). Si
        # completa la riga e si decide sul contenuto, non sulla lunghezza.
        riga = list(riga) + [""] * (9 - len(riga))
        if not str(riga[1]).strip() or not (str(riga[2]).strip() or str(riga[4]).strip()):
            continue  # niente giocatore, o ne' partita ne' pronostico: non e' una giocata
        gio, partita, pron, quota = str(riga[1]).strip(), str(riga[2]).strip(), str(riga[4]).strip().upper(), estrai_numero(riga[5])
        vincita = estrai_numero(riga[7]) if len(riga) > 7 else 0.0
        esito_salvato = str(riga[6]).strip() if len(riga) > 6 else ""

        if gio not in classifica: classifica[gio] = {"punti": 0, "vinte": 0, "perse": 0, "in_corso": 0, "da_verificare": 0, "rinviate": 0, "cassa": vincita}
        elif vincita > 0: classifica[gio]["cassa"] = vincita

        match, ordine_invertito = abbina_partita_con_ordine(partita, matches_api)
        # Se l'esito era gia stato finalizzato (VINTA/PERSA/ANNULLATA) in un run precedente
        # e l'API ora dice che la partita non e' FINISHED, non ci si fida del regresso:
        # l'API a volte torna indietro su partite gia concluse (visto il 30/08/2026 su
        # Giornata 2, football-data.org). Si mantiene il dato gia salvato e non si riscrive nulla.
        gia_finalizzato = any(tag in esito_salvato for tag in ("VINTA", "PERSA", "ANNULLATA"))

        if gia_finalizzato and (not match or match["status"] != "FINISHED"):
            punti_partita = int(estrai_numero(riga[8])) if len(riga) > 8 else 0
            if "VINTA" in esito_salvato: classifica[gio]["punti"] += punti_partita; classifica[gio]["vinte"] += 1
            elif "PERSA" in esito_salvato: classifica[gio]["perse"] += 1
            continue  # nessuna scrittura su Sheets: la riga resta com'era

        if not match:
            # Nome partita illeggibile o ambiguo (es. "Atalanta Venezia" senza trattino,
            # 09/10/2026): MAI far saltare le altre righe e MAI indovinare. Come un
            # pronostico non interpretabile: DA VERIFICARE, 0 punti, la schedina non si
            # chiude e l'admin riceve l'avviso nel report.
            classifica[gio]["da_verificare"] += 1
            da_verificare_dettaglio.append(f"{gio.upper()} · {escape_markdown(partita) or '(vuota)'} · partita non riconosciuta tra quelle della giornata")
            segna_riga(idx, ESITO_DA_VERIFICARE, 0, colore_giallo)
            continue

        punti_partita = 0
        if match["status"] in STATI_PARTITA_RINVIATA:
            # Regolamento: "per i punti si aspetta il recupero". Distinta da
            # IN CORSO perche' l'attesa puo' durare settimane: se restasse
            # IN CORSO, il riepilogo di fine giornata non partirebbe mai.
            testo_esito, col = ESITO_RINVIATA, colore_grigio
            classifica[gio]["rinviate"] += 1
        elif match["status"] != "FINISHED":
            testo_esito, col = "⏳ IN CORSO", colore_grigio
            classifica[gio]["in_corso"] += 1
        else:
            gol_home, gol_away = match["score"]["fullTime"]["home"], match["score"]["fullTime"]["away"]
            gol_casa_riga, gol_ospite_riga = (gol_away, gol_home) if ordine_invertito else (gol_home, gol_away)
            testo_esito = controlla_esito(pron, gol_casa_riga, gol_ospite_riga)
            if "VINTA" in testo_esito: col, punti_partita = colore_verde, calcola_punteggio_partita(pron, quota); classifica[gio]["punti"] += punti_partita; classifica[gio]["vinte"] += 1
            elif "ANNULLATA" in testo_esito: col = colore_grigio
            elif testo_esito == ESITO_DA_VERIFICARE:
                # Pronostico non interpretabile: 0 punti, e NON conta come persa
                # (altrimenti marcherebbe la schedina come "bruciata" senza motivo).
                col = colore_giallo
                classifica[gio]["da_verificare"] += 1
                da_verificare_dettaglio.append(f"{gio.upper()} · {partita} · pronostico: `{pron or '(vuoto)'}`")
            else: col = colore_rosso; classifica[gio]["perse"] += 1

        segna_riga(idx, testo_esito, punti_partita, col)

    if aggiornamenti_testo:
        service.spreadsheets().values().batchUpdate(spreadsheetId=SPREADSHEET_ID, body={'valueInputOption': 'USER_ENTERED', 'data': aggiornamenti_testo}).execute(num_retries=3)
        service.spreadsheets().batchUpdate(spreadsheetId=SPREADSHEET_ID, body={"requests": richieste_stile}).execute(num_retries=3)

    vincitori, report = [], f"📊 *REPORT GIORNATA {giornata}*\n\n"
    for gio, dati in classifica.items():
        if (dati["vinte"] + dati["perse"] + dati["in_corso"] + dati["da_verificare"] + dati["rinviate"]) == 0: continue
        if dati["perse"] > 0: stato = "❌ Bruciata"
        # Una schedina con righe non interpretabili NON puo' essere dichiarata chiusa:
        # bloccherebbe +10 punti e un pagamento in Cassa su dati non verificati.
        elif dati["da_verificare"] > 0: stato = f"⚠️ Da verificare ({dati['da_verificare']})"
        elif dati["rinviate"] > 0: stato = f"⏸️ In attesa di recupero ({dati['rinviate']})"
        elif dati["in_corso"] > 0: stato = f"⏳ In attesa ({dati['in_corso']})"
        else:
            stato, dati["punti"] = "🏆 CHIUSA! (+10 Pt)", dati["punti"] + 10
            v_euro = dati["cassa"] / 2.0
            if v_euro > 0: vincitori.append({"nome": gio, "importo": v_euro})
        report += f"👤 *{gio.upper()}* - {dati['punti']} Pt\n({dati['vinte']} V | {dati['perse']} P | {dati['in_corso']} C) -> {stato}\n\n"

    if da_verificare_dettaglio:
        report += "\n⚠️ *PRONOSTICI O PARTITE NON INTERPRETABILI — nessun punto assegnato:*\n"
        report += "\n".join(f"- {d}" for d in da_verificare_dettaglio)
        report += "\n\nIl bot non sa interpretare queste righe, quindi non ha assegnato nulla. Correggile sul foglio Giocate (colonna Pronostico, oppure Partita nel formato \"Casa - Ospite\") e poi rilancia *Aggiorna Risultati*.\n"

    righe_class = service.spreadsheets().values().get(spreadsheetId=SPREADSHEET_ID, range="Classifica").execute(num_retries=3).get('values', [["Giocatore", "Punti Totali"]])
    col_g = f"Giornata {giornata}"
    if col_g not in righe_class[0]: righe_class[0].append(col_g)
    idx_g = righe_class[0].index(col_g)
    mappa = {str(r[0]).strip().lower(): i for i, r in enumerate(righe_class) if i > 0}
    
    for gio, dati in classifica.items():
        if gio.lower() not in mappa:
            righe_class.append([gio.upper(), 0] + [""] * (len(righe_class[0]) - 2))
            mappa[gio.lower()] = len(righe_class) - 1
        while len(righe_class[mappa[gio.lower()]]) <= idx_g: righe_class[mappa[gio.lower()]].append("")
        righe_class[mappa[gio.lower()]][idx_g] = dati['punti']
        righe_class[mappa[gio.lower()]][1] = sum([int(str(x)) for x in righe_class[mappa[gio.lower()]][2:] if str(x).isdigit()])
    service.spreadsheets().values().update(spreadsheetId=SPREADSHEET_ID, range="Classifica!A1", valueInputOption="USER_ENTERED", body={"values": righe_class}).execute(num_retries=3)

    if vincitori:
        res_cassa = service.spreadsheets().values().get(spreadsheetId=SPREADSHEET_ID, range="Cassa!A:D").execute(num_retries=3)
        righe_cassa = res_cassa.get('values', []) or [["Giornata", "Descrizione", "Entrate", "Saldo Totale"]]
        saldo = saldo_cassa(righe_cassa)
        nuove = []
        for v in vincitori:
            descr = f"{v['nome'].upper()} chiude la schedina!"
            if not any(len(r) > 1 and r[0] == f"Giornata {giornata}" and r[1] == descr for r in righe_cassa):
                saldo += v["importo"]
                nuove.append([f"Giornata {giornata}", descr, f"{v['importo']:.2f} €".replace(".", ","), f"{saldo:.2f} €".replace(".", ",")])
                righe_cassa.append(nuove[-1])
        if nuove:
            service.spreadsheets().values().append(spreadsheetId=SPREADSHEET_ID, range="Cassa!A:D", valueInputOption="USER_ENTERED", body={"values": nuove}).execute(num_retries=3)
            report += "💰 *Vincite registrate in Cassa!*\n"
    del righe_giocate, righe_class
    # Il log prima/dopo serve QUI piu' che nell'analisi schedina: questa
    # funzione gira piu' volte al giorno (job schedulati + comando manuale),
    # mentre una schedina si carica una volta a giornata. Cercando "dopo il
    # rilascio" nei log di Render il 09/09/2026 non c'era nemmeno una riga,
    # proprio perche' l'unico punto strumentato era quello sbagliato.
    prima = memoria_mb()
    libera_memoria_al_sistema_operativo()
    logging.info(f"Calcolo G.{giornata} completato: memoria {prima:.0f} MB -> {memoria_mb():.0f} MB dopo il rilascio")
    return report

def leggi_risultati_manuali(giornata, service=None):
    """Risultati inseriti a mano per quella giornata (lista, anche vuota).

    Non solleva mai: se il foglio Stato non si legge o il valore e' rovinato, si
    va avanti con Football-Data come prima (le righe gia' chiuse restano protette
    da `gia_finalizzato`)."""
    try:
        tutti = json.loads(leggi_stato(CHIAVE_RISULTATI_MANUALI, "{}", service=service) or "{}")
        risultati = tutti.get(str(int(giornata)), []) if isinstance(tutti, dict) else []
        return [r for r in risultati
                if isinstance(r, dict) and r.get("casa") and r.get("ospite")
                and isinstance(r.get("gol_casa"), int) and isinstance(r.get("gol_ospite"), int)]
    except Exception as e:
        logging.warning("Risultati manuali G%s non leggibili (%s): uso solo Football-Data", giornata, e)
        return []


def salva_risultato_manuale(giornata, casa_nome, ospite_nome, gol_casa, gol_ospite, service=None):
    """Memorizza il risultato nel foglio Stato. Reinserire la stessa partita lo sostituisce
    (cosi' un errore di battitura si corregge rimettendo il risultato giusto)."""
    try:
        tutti = json.loads(leggi_stato(CHIAVE_RISULTATI_MANUALI, "{}", service=service) or "{}")
        if not isinstance(tutti, dict):
            tutti = {}
    except ValueError:
        tutti = {}
    chiave = str(int(giornata))
    altri = [r for r in tutti.get(chiave, []) if isinstance(r, dict)
             and not (r.get("casa") == casa_nome and r.get("ospite") == ospite_nome)]
    tutti[chiave] = altri + [{"casa": casa_nome, "ospite": ospite_nome,
                              "gol_casa": int(gol_casa), "gol_ospite": int(gol_ospite)}]
    scrivi_stato(CHIAVE_RISULTATI_MANUALI, json.dumps(tutti, ensure_ascii=False, separators=(",", ":")), service=service)


def applica_risultati_manuali(matches, manuali):
    """Le partite di Football-Data con i risultati manuali al posto dei loro.

    La partita giusta si trova per nome ESATTO (i nomi vengono dall'elenco di
    Football-Data mostrato all'admin) e se ne tiene una copia con tutti i campi
    (shortName, id, orario): cambiano solo stato e punteggio, cosi' l'abbinamento
    dei nomi del foglio funziona come per un risultato vero. Se la partita non c'e'
    (Football-Data non ha risposto) se ne aggiunge una minima, come si e' sempre fatto.
    Il risultato manuale vince anche su un FINISHED di Football-Data: e' una scelta
    esplicita dell'admin, e Football-Data a volte tiene per ore un punteggio sbagliato
    (Parma-Torino, 19/10/2026)."""
    if not manuali:
        return matches
    risultato = list(matches or [])
    for r in manuali:
        punteggio = {"home": r["gol_casa"], "away": r["gol_ospite"]}
        for i, m in enumerate(risultato):
            if (m.get("homeTeam") or {}).get("name") == r["casa"] and (m.get("awayTeam") or {}).get("name") == r["ospite"]:
                risultato[i] = {**m, "status": "FINISHED", "score": {**(m.get("score") or {}), "fullTime": punteggio}}
                break
        else:
            risultato.append({
                "homeTeam": {"name": r["casa"], "shortName": r["casa"]},
                "awayTeam": {"name": r["ospite"], "shortName": r["ospite"]},
                "status": "FINISHED",
                "score": {"fullTime": punteggio},
            })
    return risultato


def applica_risultato_manuale(giornata, casa_nome, ospite_nome, gol_casa, gol_ospite):
    """Inserisce a mano il risultato di UNA partita (quando Football-Data non lo
    riporta correttamente), lo MEMORIZZA nel foglio Stato e ricalcola la giornata
    con esegui_calcolo_risultati cosi' com'e' — stessa logica, stessa protezione
    anti-regressione, nessuna scorciatoia.

    Memorizzato perche' deve valere anche nei calcoli successivi (job automatico,
    «Ricalcola», schedine del sito importate dopo). Regola dello stato persistente:
    se il foglio Stato non si scrive, il risultato si applica lo stesso, come prima."""
    try:
        salva_risultato_manuale(giornata, casa_nome, ospite_nome, gol_casa, gol_ospite)
    except Exception as e:
        logging.error("Risultato manuale G%s %s-%s non memorizzato (vale solo per questo calcolo): %s",
                      giornata, casa_nome, ospite_nome, e)
    url = f"https://api.football-data.org/v4/competitions/SA/matches?matchday={giornata}"
    try:
        matches_reali = richiedi_con_retry(url, headers={"X-Auth-Token": FOOTBALL_DATA_KEY}).json().get("matches", [])
    except Exception:
        matches_reali = []
    manuale = [{"casa": casa_nome, "ospite": ospite_nome, "gol_casa": int(gol_casa), "gol_ospite": int(gol_ospite)}]
    return esegui_calcolo_risultati(giornata, matches_api=matches_reali, manuali_extra=manuale)

# ==========================================
# GESTIONE TELEGRAM E MENU CON PULSANTE KEY
# ==========================================
# Soglia della prova di /diagnostica. NON e' il minimo consentito dall'API (10s):
# con 10s la diagnostica bocciava TUTTI i modelli mentre in realta' tre su
# quattro rispondevano in 2,6s / 8,7s / 15,6s. Una diagnostica che grida al
# lupo e' peggio di nessuna diagnostica, quindi la soglia sta sopra la peggiore
# latenza osservata per una risposta valida (Sessione 16).
TIMEOUT_PROVA_MODELLO_MS = 30000


def _prova_un_modello(modello):
    """Interroga un modello con una richiesta minima. Restituisce (nome, secondi, problema)."""
    client = get_gemini_client()
    if not client:
        return (modello, 0.0, "nessuna chiave configurata")
    inizio = time.time()
    try:
        client.models.generate_content(
            model=modello, contents=["Rispondi solo: OK"],
            config=types.GenerateContentConfig(
                http_options=types.HttpOptions(timeout=TIMEOUT_PROVA_MODELLO_MS)),
        )
        return (modello, time.time() - inizio, None)
    except Exception as e:
        testo = str(e)
        if e_quota_esaurita(testo):
            ritardo = ritardo_quota_secondi(testo)
            motivo = f"quota esaurita (riprova fra {ritardo:.0f}s)" if ritardo is not None else "quota esaurita"
            limite = descrivi_quota(testo)
            if limite:
                motivo += f": {limite}"
                logging.warning(f"Diagnostica: limite di quota colpito da '{modello}': {limite}")
        elif "503" in testo or "UNAVAILABLE" in testo.upper():
            motivo = "sovraccarico"
        elif "404" in testo or "NOT_FOUND" in testo.upper():
            motivo = "non piu' disponibile"
        elif "DEADLINE" in testo.upper() or "timed out" in testo.lower():
            motivo = f"oltre {TIMEOUT_PROVA_MODELLO_MS // 1000}s"
        else:
            motivo = testo[:40]
        return (modello, time.time() - inizio, motivo)


async def _prova_modelli_gemini():
    """Prova tutti i modelli IN PARALLELO.

    In sequenza il comando avrebbe richiesto fino a due minuti (4 modelli per
    30s di timeout); in parallelo il caso peggiore resta 30s.
    """
    return await asyncio.gather(*(asyncio.to_thread(_prova_un_modello, m) for m in MODELLI_GEMINI))


async def diagnostica_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """Controllo completo di tutti i pezzi da cui dipende il bot, in un colpo solo.

    Nasce dalle Sessioni 14-15: per scoprire che un modello Gemini metteva 96
    secondi a rispondere e' servito scrivere script sul computer dell'admin con
    la chiave API. Questo comando da' la stessa risposta da Telegram in pochi
    secondi, ed e' la prima mossa da fare quando qualcosa non va.
    """
    if not e_admin(update.effective_user.id): return
    messaggio = await update.message.reply_text("🔍 Controllo in corso... (i modelli IA richiedono qualche secondo)")

    righe = [f"🩺 *DIAGNOSTICA* — {datetime.now(pytz.timezone('Europe/Rome')).strftime('%d/%m %H:%M')}\n"]

    # --- Memoria ---
    # Il piano gratuito di Render da' 512 MB: superarli significa processo ucciso.
    # Il picco conta quanto l'attuale, perche' e' il picco che fa scattare il kill.
    usata, picco = memoria_mb(), memoria_picco_mb()
    percentuale = picco / 512 * 100
    icona = "✅" if percentuale < 60 else ("⚠️" if percentuale < 85 else "🔴")
    righe.append(f"{icona} *Memoria*: {usata:.0f} MB ora, picco {picco:.0f} MB su 512 ({percentuale:.0f}%)")

    # --- Accessi ---
    if len(ADMIN_IDS) == 1:
        righe.append("✅ *Admin*: 1 (solo l'amministratore principale)")
    else:
        righe.append(f"✅ *Admin*: {len(ADMIN_IDS)} autorizzati ({len(ADMIN_IDS) - 1} oltre al principale)")

    # --- Keep-alive ---
    if last_ping_time is None:
        righe.append("⚠️ *Keep-alive*: nessun ping ricevuto dall'avvio")
    else:
        da_quanto = (datetime.now(TZ_ROMA) - last_ping_time).total_seconds()
        icona = "✅" if da_quanto < 600 else "🔴"
        righe.append(f"{icona} *Keep-alive*: ultimo ping {int(da_quanto/60)} min fa (Render spegne a 15)")

    # --- Google Sheets ---
    inizio = time.time()
    try:
        service = await asyncio.to_thread(connetti_sheets)
        valori = await asyncio.to_thread(
            lambda: service.spreadsheets().values().get(
                spreadsheetId=SPREADSHEET_ID, range="Giocate!A:A"
            ).execute(num_retries=3).get('values', [])
        )
        righe.append(f"✅ *Google Sheets*: {len(valori)} righe in Giocate, risposta in {time.time()-inizio:.1f}s")
    except Exception as e:
        righe.append(f"🔴 *Google Sheets*: {escape_markdown(str(e)[:60])}")

    # --- Football-Data ---
    inizio = time.time()
    giornata = await asyncio.to_thread(ottieni_giornata_corrente)
    if giornata is None:
        righe.append("🔴 *Football-Data*: non raggiungibile")
    else:
        righe.append(f"✅ *Football-Data*: giornata corrente {giornata}, risposta in {time.time()-inizio:.1f}s")

    # --- Gemini ---
    righe.append("\n*Modelli IA* (in ordine di utilizzo):")
    esiti = await _prova_modelli_gemini()
    for modello, durata, problema in esiti:
        if problema is None:
            # Sotto i 10s e' pronto; tra 10 e 30 funziona ma si sente l'attesa.
            icona = "✅" if durata < 10 else "⚠️"
            righe.append(f"{icona} `{modello}` — {durata:.1f}s")
        else:
            righe.append(f"🔴 `{modello}` — {escape_markdown(problema)}")

    righe.append("_Nota: ogni /diagnostica consuma un po' della stessa quota Gemini del caricamento schedine._")
    funzionanti = [e for e in esiti if e[2] is None]
    if not funzionanti:
        # "Fallirebbe" sarebbe troppo netto: il caricamento vero concede 60s,
        # il doppio della soglia usata qui, quindi potrebbe ancora farcela.
        righe.append("\n🔴 _Nessun modello ha risposto entro "
                     f"{TIMEOUT_PROVA_MODELLO_MS // 1000}s: il caricamento di una schedina "
                     "sarebbe molto lento o fallirebbe. Riprova tra qualche minuto._")
    elif len(funzionanti) < len(esiti):
        righe.append(f"\n✅ _{len(funzionanti)} modelli su {len(esiti)} disponibili: "
                     "il caricamento schedine funziona._")

    await messaggio.edit_text("\n".join(righe), parse_mode="Markdown")


async def status_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """Riepilogo rapido: giornata corrente e chi non ha ancora caricato la schedina."""
    if not e_admin(update.effective_user.id): return
    try:
        giornata = await asyncio.to_thread(ottieni_giornata_corrente)
        if giornata is None:
            await update.message.reply_text("⚠️ Non riesco a contattare Football-Data per sapere la giornata corrente. Riprova fra poco.")
            return
        service = await asyncio.to_thread(connetti_sheets)
        righe = await asyncio.to_thread(
            lambda: service.spreadsheets().values().get(
                spreadsheetId=SPREADSHEET_ID, range="Giocate!A:B"
            ).execute(num_retries=3).get('values', [])
        )

        giocatori_presenti = set()
        for riga in righe:
            if len(riga) >= 2 and riga_e_della_giornata(riga[0], giornata):
                giocatori_presenti.add(str(riga[1]).strip().lower())

        mancanti = [g.capitalize() for g in GIOCATORI if g.lower() not in giocatori_presenti]

        msg = f"📊 *Status Toto-Amici*\n\n📅 Giornata corrente: *{giornata}*\n"
        if mancanti:
            msg += f"⚠️ Schedine mancanti ({len(mancanti)}):\n" + "\n".join(f"- {n}" for n in mancanti)
        else:
            msg += "✅ Tutte le schedine caricate per questa giornata."
        await update.message.reply_text(msg, parse_mode="Markdown")
    except Exception as e:
        await update.message.reply_text(f"❌ Errore durante il controllo dello status: {e}")

async def backup_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """Esporta subito Giocate/Classifica/Cassa e le manda come documento —
    stessa logica del backup automatico del lunedì, richiamabile a mano."""
    if not e_admin(update.effective_user.id): return
    await update.message.reply_text("⏳ Preparo il backup...")
    await task_backup_periodico(context, destinatari=update.effective_user.id)

async def archivia_stagione_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """Avvia l'archiviazione della stagione. Operazione che SVUOTA i fogli di
    lavoro, quindi: backup automatico prima, poi conferma con codice.

    Un bottone "Sì" e' un solo tap distratto di distanza dallo svuotamento dei
    fogli di lavoro — troppo poco per l'unica operazione del progetto che
    cancella dati, specialmente ora che l'accesso admin potrebbe non restare
    per sempre a una sola persona (Sessione 17). La conferma richiede di
    DIGITARE un codice a 6 cifre generato li' per li' e mostrato solo in
    questo messaggio: non e' un tentativo di sicurezza crittografica (chi
    arriva fin qui e' gia' un admin autorizzato), e' un freno contro il tap
    a vuoto — costringe a fermarsi e leggere, non solo a toccare uno schermo."""
    if not e_owner(update.effective_user.id):
        if e_admin(update.effective_user.id):
            await update.message.reply_text(
                "🔒 Questo comando è riservato all'amministratore principale."
            )
        return

    etichetta = await asyncio.to_thread(stagione_corrente)
    if not etichetta:
        await update.message.reply_text("⚠️ Non riesco a determinare la stagione corrente (API non raggiungibile). Riprova più tardi.")
        return

    codice = f"{random.randint(0, 999999):06d}"
    context.user_data['stagione_da_archiviare'] = etichetta
    context.user_data['codice_conferma_archiviazione'] = codice
    await update.message.reply_text("💾 Prima di tutto ti mando un backup di sicurezza...")
    await task_backup_periodico(context, destinatari=update.effective_user.id)

    kb = [[InlineKeyboardButton("❌ Annulla", callback_data="archivia_no")]]
    await update.message.reply_text(
        f"⚠️ *Archiviazione stagione {etichetta}*\n\n"
        f"Farò una copia di Giocate, Classifica e Cassa nei fogli «... {etichetta}», "
        f"poi *svuoterò i fogli di lavoro* per la nuova stagione.\n\n"
        f"I dati storici restano consultabili nello spreadsheet, e hai appena ricevuto il backup qui sopra.\n\n"
        f"Per confermare, scrivi questo codice: `{codice}`",
        reply_markup=InlineKeyboardMarkup(kb), parse_mode="Markdown"
    )
    return CONFERMA_ARCHIVIA_STAGIONE

async def annulla_archiviazione(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query; await query.answer()
    context.user_data.pop('stagione_da_archiviare', None)
    context.user_data.pop('codice_conferma_archiviazione', None)
    await query.edit_message_text("❌ Archiviazione annullata. Nessun dato è stato toccato.")
    return ConversationHandler.END

async def verifica_codice_archiviazione(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """Confronta il testo digitato con il codice mostrato. Un codice sbagliato
    non fa uscire dalla conversazione: si puo' ritentare o usare /cancel,
    esattamente come capiterebbe rileggendo il messaggio con piu' calma."""
    codice_atteso = context.user_data.get('codice_conferma_archiviazione')
    digitato = (update.message.text or "").strip()

    if digitato != codice_atteso:
        await update.message.reply_text(
            "❌ Codice non corretto. Ricontrolla il messaggio qui sopra e ridigitalo, "
            "oppure /cancel per annullare."
        )
        return CONFERMA_ARCHIVIA_STAGIONE

    etichetta = context.user_data.get('stagione_da_archiviare')
    await update.message.reply_text(f"⏳ Codice corretto. Archivio la stagione {etichetta}...")
    archiviata = False
    try:
        esito = await asyncio.to_thread(archivia_stagione, etichetta)
        archiviata = True
        programma_pubblicazione(context)
        await avvisa_admin(context, esito, destinatari=update.effective_user.id)
    except Exception as e:
        await avvisa_admin(context, f"❌ Archiviazione fallita: {e}",
                           destinatari=update.effective_user.id, parse_mode=None)
    if archiviata:
        # Fuori dal try: l'archiviazione svuota i fogli di lavoro, ed e' l'unica
        # operazione dopo la quale un altro admin, trovando la Classifica vuota,
        # penserebbe a un guasto. Ma un problema nell'avvisarlo non deve far
        # dichiarare fallita un'archiviazione riuscita.
        await traccia_azione(update, context,
                             f"ha archiviato la stagione {escape_markdown(str(etichetta))} e azzerato i fogli di lavoro.")
    context.user_data.pop('stagione_da_archiviare', None)
    context.user_data.pop('codice_conferma_archiviazione', None)
    return ConversationHandler.END

AVVISO_CHIAVE_SALVATA = (
    "✅ **Chiave API Gemini salvata.**\n\n"
    "⚠️ Su Render questo file può essere azzerato al prossimo riavvio: se vuoi che "
    "la chiave resti per sempre, impostala anche come variabile d'ambiente "
    "`GEMINI_API_KEY` nel pannello Render (ha la precedenza su questo file)."
)

async def set_api_key_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not e_owner(update.effective_user.id):
        if e_admin(update.effective_user.id):
            await update.message.reply_text(
                "🔒 Questo comando è riservato all'amministratore principale."
            )
        return
    args = context.args
    if not args:
        await update.message.reply_text("⚠️ Uso corretto: `/setkey <tua_chiave_api>`", parse_mode="Markdown")
        return
    nuova_chiave = args[0].strip()
    try:
        with open('chiave_api.txt', 'w') as f: f.write(nuova_chiave)
        await update.message.reply_text(AVVISO_CHIAVE_SALVATA, parse_mode="Markdown")
    except Exception as e:
        await update.message.reply_text(f"❌ Errore: {e}\n\nSe il filesystem è in sola lettura, aggiorna la variabile d'ambiente `GEMINI_API_KEY` su Render.", parse_mode="Markdown")

async def gestisci_testo_chiave(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not e_owner(update.effective_user.id): return ConversationHandler.END
    nuova_chiave = update.message.text.strip()
    try:
        with open('chiave_api.txt', 'w') as f: f.write(nuova_chiave)
        await update.message.reply_text(AVVISO_CHIAVE_SALVATA + "\n\nScrivi /start per tornare al menu.", parse_mode="Markdown")
    except Exception as e:
        await update.message.reply_text(f"❌ Errore: {e}\n\nSe il filesystem è in sola lettura, aggiorna la variabile d'ambiente `GEMINI_API_KEY` su Render.", parse_mode="Markdown")
    return ConversationHandler.END

async def start(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not e_admin(update.effective_user.id): return
    kb = [
        [InlineKeyboardButton("📥 Carica Schedina", callback_data="menu_carica")],
        [InlineKeyboardButton("⚽ Aggiorna Risultati & Punteggi", callback_data="menu_aggiorna")],
        [InlineKeyboardButton("✍️ Inserisci Risultato Manuale", callback_data="menu_manuale")],
    ]
    # La chiave API e' una credenziale: il bottone lo vede solo l'owner. Meglio
    # non mostrarlo affatto che mostrarlo e poi rifiutare — un bottone che non
    # funziona sembra un guasto.
    if e_owner(update.effective_user.id):
        kb.append([InlineKeyboardButton("⚙️ Cambia Chiave API", callback_data="menu_cambia_key")])
    await update.message.reply_text("👋 *Menu Principale Toto-Amici*\nCosa vuoi fare?", reply_markup=InlineKeyboardMarkup(kb), parse_mode="Markdown")
    return MENU

async def gestisci_menu(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query; await query.answer()
    if query.data == "menu_carica":
        context.user_data['foto_ricevute'] = []
        kb = [[InlineKeyboardButton("✅ Finito / Avanti", callback_data="fine_invio_foto")], [InlineKeyboardButton("❌ Annulla", callback_data="annulla_azione")]]
        await query.edit_message_text("📸 **Invio Foto Multiple**\nMandami pure una o più foto della bolletta. Quando hai finito, clicca su **Finito / Avanti**!", reply_markup=InlineKeyboardMarkup(kb), parse_mode="Markdown")
        return ATTESA_FOTO_MULTIPLE
    elif query.data == "menu_aggiorna":
        kb = [[InlineKeyboardButton(str(i), callback_data=f"update_{i}") for i in range(r, r+5)] for r in range(1, 39, 5)]
        kb[-1] = [InlineKeyboardButton(str(i), callback_data=f"update_{i}") for i in range(36, 39)]
        kb.append([InlineKeyboardButton("❌ Annulla", callback_data="annulla_azione")])
        await query.edit_message_text("📅 Quale **Giornata** vuoi aggiornare e calcolare?", reply_markup=InlineKeyboardMarkup(kb), parse_mode='Markdown')
        return SCELTA_GIORNATA_UPDATE
    elif query.data == "menu_cambia_key":
        if not e_owner(update.effective_user.id):
            await query.edit_message_text("🔒 La chiave API la cambia solo l'amministratore principale.")
            return ConversationHandler.END
        kb = [[InlineKeyboardButton("❌ Annulla", callback_data="annulla_azione")]]
        await query.edit_message_text("🔑 **Cambio Chiave API**\nIncolla qui sotto la tua nuova chiave API di Google AI Studio (Gemini) come un normale messaggio di testo:", reply_markup=InlineKeyboardMarkup(kb), parse_mode="Markdown")
        return ATTESA_NUOVA_KEY
    elif query.data == "menu_manuale":
        kb = [[InlineKeyboardButton(str(i), callback_data=f"manualeg_{i}") for i in range(r, r+5)] for r in range(1, 39, 5)]
        kb[-1] = [InlineKeyboardButton(str(i), callback_data=f"manualeg_{i}") for i in range(36, 39)]
        kb.append([InlineKeyboardButton("❌ Annulla", callback_data="annulla_azione")])
        await query.edit_message_text("✍️ **Inserimento Risultato Manuale**\nPer quale **Giornata**?", reply_markup=InlineKeyboardMarkup(kb), parse_mode='Markdown')
        return SCELTA_GIORNATA_MANUALE

async def ricevi_foto_multipla(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not e_admin(update.effective_user.id): return
    photo_file = await update.message.photo[-1].get_file()
    if not os.path.exists(CARTELLA_FOTO): os.makedirs(CARTELLA_FOTO)
    
    percorso_foto = f"{CARTELLA_FOTO}/schedina_{len(context.user_data.get('foto_ricevute', [])) + 1}.jpg"
    await photo_file.download_to_drive(percorso_foto)
    
    if 'foto_ricevute' not in context.user_data: context.user_data['foto_ricevute'] = []
    context.user_data['foto_ricevute'].append(percorso_foto)
    
    tot = len(context.user_data['foto_ricevute'])
    kb = [
        [InlineKeyboardButton(f"✅ Finito (Inviate {tot} foto)", callback_data="fine_invio_foto")],
        [InlineKeyboardButton("❌ Annulla", callback_data="annulla_azione")]
    ]
    await update.message.reply_text(f"📸 Foto #{tot} ricevuta! Mandane altre oppure clicca **Finito**.", reply_markup=InlineKeyboardMarkup(kb), parse_mode="Markdown")

def tastiera_giornate_schedina():
    kb = [[InlineKeyboardButton(str(i), callback_data=f"giornata_{i}") for i in range(r, r+5)] for r in range(1, 39, 5)]
    kb[-1] = [InlineKeyboardButton(str(i), callback_data=f"giornata_{i}") for i in range(36, 39)]
    kb.append([InlineKeyboardButton("❌ Annulla", callback_data="annulla_azione")])
    return InlineKeyboardMarkup(kb)


def ultimo_calcio_inizio_passato(matches, adesso=None):
    """Orario (datetime UTC) dell'ultima partita della giornata se e' GIA' iniziata,
    altrimenti None. Serve a fermare un clic sbagliato sulla giornata (es. 7 invece
    di 8, 23/10/2026): una giornata la cui ultima partita e' iniziata e' finita, e
    caricarci una schedina e' quasi sempre un errore. Una partita senza orario o
    rinviata a data futura tiene la giornata aperta: nessun avviso."""
    orari = []
    for m in matches:
        try:
            orari.append(datetime.strptime(m["utcDate"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=pytz.UTC))
        except (KeyError, TypeError, ValueError):
            return None
    if not orari:
        return None
    ultimo = max(orari)
    return ultimo if ultimo < (adesso or datetime.now(pytz.UTC)) else None


def partite_della_giornata(giornata):
    url = f"https://api.football-data.org/v4/competitions/SA/matches?matchday={giornata}"
    return richiedi_con_retry(url, headers={"X-Auth-Token": FOOTBALL_DATA_KEY}).json().get("matches", [])


async def fine_invio_foto_callback(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query; await query.answer()
    if not context.user_data.get('foto_ricevute'):
        await query.edit_message_text("⚠️ Non hai inviato nessuna foto! Mandane almeno una.", reply_markup=InlineKeyboardMarkup([[InlineKeyboardButton("❌ Annulla", callback_data="annulla_azione")]]))
        return ATTESA_FOTO_MULTIPLE
        
    await query.edit_message_text("📅 A quale **Giornata** si riferisce questa bolletta?", reply_markup=tastiera_giornate_schedina(), parse_mode='Markdown')
    return SCELTA_GIORNATA

async def scegli_giornata(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query; await query.answer()
    giornata = query.data.split('_')[1]
    context.user_data['giornata'] = giornata

    # Blocco di sicurezza: giornata gia' finita -> doppia conferma, non un blocco
    # (una schedina vera caricata in ritardo deve restare possibile). Se
    # Football-Data non risponde si lascia passare: e' un aiuto contro il clic
    # sbagliato, non una guardia da cui dipenda il caricamento.
    try:
        ultimo = ultimo_calcio_inizio_passato(await asyncio.to_thread(partite_della_giornata, giornata))
    except Exception as e:
        logging.warning("Controllo giornata conclusa non riuscito (si procede): %s", e)
        ultimo = None
    if ultimo:
        quando = ultimo.astimezone(TZ_ROMA).strftime('%d/%m alle %H:%M')
        kb = [[InlineKeyboardButton(f"✅ Sì, è la Giornata {giornata}", callback_data=f"giornataok_{giornata}")],
              [InlineKeyboardButton("🔙 Scegli un'altra giornata", callback_data="cambia_giornata")],
              [InlineKeyboardButton("❌ Annulla", callback_data="annulla_azione")]]
        await query.edit_message_text(
            f"⚠️ *Attenzione: la Giornata {giornata} è già finita* (ultima partita iniziata il {quando}).\n\n"
            f"Sei sicuro che questa bolletta sia della *Giornata {giornata}*?",
            reply_markup=InlineKeyboardMarkup(kb), parse_mode='Markdown')
        return SCELTA_GIORNATA
    return await chiedi_giocatore(query, context)


async def conferma_giornata_passata(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query; await query.answer()
    if query.data == "cambia_giornata":
        await query.edit_message_text("📅 A quale **Giornata** si riferisce questa bolletta?", reply_markup=tastiera_giornate_schedina(), parse_mode='Markdown')
        return SCELTA_GIORNATA
    context.user_data['giornata'] = query.data.split('_')[1]
    return await chiedi_giocatore(query, context)


async def chiedi_giocatore(query, context):
    kb = [[InlineKeyboardButton(GIOCATORI[i].capitalize(), callback_data=f"giocatore_{GIOCATORI[i]}") for i in range(r, r+4)] for r in range(0, len(GIOCATORI), 4)]
    kb.append([InlineKeyboardButton("❌ Annulla", callback_data="annulla_azione")])
    await query.edit_message_text(text=f"✅ Giornata: {context.user_data['giornata']}\n\n👤 Di chi è?", reply_markup=InlineKeyboardMarkup(kb))
    return SCELTA_GIOCATORE

async def scegli_giocatore(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query; await query.answer()
    context.user_data['giocatore'] = query.data.split('_')[1]
    
    # Se l'altro admin sta gia' caricando questa stessa schedina, va detto ORA:
    # e' il momento in cui fermarsi costa zero. Al salvataggio sarebbe troppo
    # tardi — uno dei due avrebbe gia' aspettato la lettura IA per niente.
    altro = lavorazione_altrui(context.user_data['giornata'], context.user_data['giocatore'],
                               update.effective_user.id)
    avviso = ""
    if altro:
        nome_altro, secondi = altro
        avviso = (f"\n\n🔸 *{escape_markdown(nome_altro)}* sta già caricando questa stessa schedina "
                  f"({da_quanto(secondi)}). Sentitevi prima di procedere: se la salva lui, "
                  f"il tuo salvataggio verrà rifiutato.")

    kb = [[InlineKeyboardButton("✅ Conferma", callback_data="conferma_si")], [InlineKeyboardButton("❌ Annulla", callback_data="conferma_no")]]
    await query.edit_message_text(text=f"⚠️ Vuoi elaborare:\n👤 **{context.user_data['giocatore'].capitalize()}** - 📅 **Giornata {context.user_data['giornata']}** ({len(context.user_data.get('foto_ricevute', []))} foto)?{avviso}", reply_markup=InlineKeyboardMarkup(kb), parse_mode='Markdown')
    return CONFERMA

async def schedina_gia_nel_foglio(giocatore, giornata):
    """Righe gia' presenti in Giocate per quel giocatore in quella giornata.

    E' la stessa lettura che fa scrivi_su_sheets_con_regole prima di scrivere,
    ma anticipata: scoprire il doppione DOPO la lettura IA significa aver
    buttato via una chiamata a Gemini e una ventina di secondi di attesa.
    Il controllo che conta resta quello al salvataggio — questo serve solo a
    non far lavorare a vuoto.
    """
    service = await asyncio.to_thread(connetti_sheets)
    righe = await asyncio.to_thread(
        lambda: service.spreadsheets().values().get(
            spreadsheetId=SPREADSHEET_ID, range="Giocate!A:B"
        ).execute(num_retries=3).get('values', [])
    )
    return righe_schedina_esistente(righe, giocatore, giornata)


async def esegui_conferma(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query; await query.answer()
    if query.data == "conferma_no":
        await pulisci_dati(context)
        await query.edit_message_text("❌ Operazione annullata. Scrivi /start per riaprire il menu.")
        return ConversationHandler.END

    gio, giorn, foto_lista = context.user_data['giocatore'], context.user_data['giornata'], context.user_data.get('foto_ricevute', [])

    # Il doppione si scopre prima di chiamare l'IA, non dopo.
    try:
        esistenti = await schedina_gia_nel_foglio(gio, giorn)
    except Exception as e:
        # Se il foglio non risponde NON si blocca il caricamento: il controllo
        # che conta e' quello dentro scrivi_su_sheets_con_regole, che rifiuta
        # comunque. Qui un errore di lettura deve al massimo far perdere il
        # vantaggio dell'anticipo, non impedire di lavorare.
        logging.warning("Controllo anticipato doppioni non riuscito (si procede): %s", e)
        esistenti = []
    if esistenti:
        await query.edit_message_text(
            f"⚠️ *Schedina già presente*\n\n"
            f"{escape_markdown(gio.upper())} ha già *{len(esistenti)} righe* per la "
            f"*Giornata {escape_markdown(str(giorn))}* (righe {esistenti[0]}-{esistenti[-1]} del foglio Giocate).\n\n"
            f"Non ho letto le foto e non ho salvato niente. Se questa è la versione giusta, "
            f"cancella prima quelle righe dal foglio e ricarica.",
            parse_mode="Markdown"
        )
        await pulisci_dati(context)
        return ConversationHandler.END

    segna_lavorazione(giorn, gio, update.effective_user.id, nome_attore(update))
    context.user_data['lavorazione_admin_id'] = update.effective_user.id

    await query.edit_message_text(f"⏳ L'IA Gemini sta analizzando le foto ({len(foto_lista)}) di {gio.capitalize()}...")
    
    try:
        risultato_json_raw = await asyncio.to_thread(analizza_schedine_multiple, foto_lista)
        risultato_json = await asyncio.to_thread(normalizza_nomi_partite, risultato_json_raw, giorn)
        risultato_json = riclassifica_json(risultato_json, ultima_lettura_ia.get('modello'))
        
        # Salva in sessione per dopo
        context.user_data['risultato_json'] = risultato_json
        
        # Genera riepilogo per admin
        dati = json.loads(risultato_json)
        vincita = dati.get("vincita_potenziale", "0")
        eventi = estrai_eventi_per_categoria(dati)

        # Zero eventi NON e' un risultato da mostrare come se fosse una lettura
        # riuscita: e' un fallimento. Il 02/09/2026 il bot ha presentato una
        # schedina piena come "0/1, 0/4, 0/2, 0/3" con il tasto "Conferma e
        # Salva" attivo — un clic distratto avrebbe scritto una schedina vuota
        # in Giocate. Meglio fermarsi e loggare il JSON grezzo per la diagnosi.
        if not any(eventi.get(c) for c in CATEGORIE_SCHEDINA):
            logging.error(f"Lettura IA senza eventi. JSON grezzo ricevuto: {risultato_json[:1500]}")
            await query.edit_message_text(
                "❌ *Lettura non riuscita: nessun evento riconosciuto.*\n\n"
                "Le foto sono arrivate e l'IA ha risposto, ma non ho trovato nessun pronostico. "
                "Di solito succede se la schermata è tagliata, molto sfocata o mostra solo il riepilogo finale.\n\n"
                "Riprova con /start allegando la schermata che elenca gli eventi. "
                "Ho salvato la risposta grezza nei log per capire cosa è andato storto.",
                parse_mode="Markdown"
            )
            await pulisci_dati(context)
            return ConversationHandler.END


        msg_riepilogo = f"🤖 **Lettura IA Completata!**\n\n"
        msg_riepilogo += f"💰 **Vincita Potenziale:** {escape_markdown(vincita)} €\n"
        
        # Avvisi intelligenti
        avvisi = []
        totale_eventi = 0
        try:
            vincita_num = float(str(vincita).replace(',', '.'))
        except:
            vincita_num = 0.0
        if vincita_num == 0:
            avvisi.append("⚠️ Vincita potenziale non rilevata — foto sfocata?")
        
        for categoria in ["Combo", "Fisse", "Doppie Chance", "Variabili"]:
            evs = eventi.get(categoria, [])
            totale_eventi += len(evs)
            limite = LIMITI_SCHEDINA.get(categoria, 0)
            if evs:
                msg_riepilogo += f"\n📌 **{categoria} ({len(evs)}/{limite}):**\n"
                for ev in evs:
                    # escape_markdown su tutti e tre: arrivano dall'IA, non da noi.
                    msg_riepilogo += f"- {escape_markdown(ev.get('partita', '???'))} -> {escape_markdown(ev.get('pronostico', ''))} (@{escape_markdown(ev.get('quota', ''))})\n"
            if len(evs) > limite:
                avvisi.append(f"⚠️ {categoria}: trovati {len(evs)} eventi su {limite} consentiti — {len(evs) - limite} verranno annullati")
            elif len(evs) < limite:
                avvisi.append(f"⚠️ {categoria}: trovati solo {len(evs)} su {limite} previsti — potrebbe mancare qualcosa")
        
        if totale_eventi < 10:
            avvisi.append(f"⚠️ Trovati solo {totale_eventi} eventi su 10 totali previsti")
        
        if avvisi:
            msg_riepilogo += "\n🚨 **ATTENZIONE:**\n"
            for a in avvisi:
                msg_riepilogo += f"{a}\n"

        # Se l'IA ha faticato l'admin deve saperlo qui, non nei log di Render:
        # e' il primo segnale che i modelli stanno peggiorando, e spiega anche
        # perche' la lettura ha richiesto piu' tempo del solito (Sessione 16).
        if ultima_lettura_ia.get("cloudflare"):
            msg_riepilogo += (f"\n⚠️ _Letta con il modello di riserva Cloudflare "
                              f"({escape_markdown(ultima_lettura_ia['modello'])}): Gemini non era disponibile. "
                              f"Controlla con attenzione ogni riga prima di salvare._\n")
        elif ultima_lettura_ia["di_riserva"]:
            msg_riepilogo += (f"\n🐢 _Letta dal modello di riserva "
                              f"{escape_markdown(ultima_lettura_ia['modello'])} "
                              f"in {ultima_lettura_ia['secondi']:.0f}s — i modelli principali erano occupati._\n")
        elif ultima_lettura_ia["secondi"] > 30:
            msg_riepilogo += f"\n🐢 _Lettura lenta ({ultima_lettura_ia['secondi']:.0f}s): i server IA sono carichi._\n"

        kb = [
            [InlineKeyboardButton("✅ Conferma e Salva su Sheets", callback_data="salva_ia_si")],
            [InlineKeyboardButton("❌ Annulla (Lettura Errata)", callback_data="salva_ia_no")]
        ]
        # Un problema di FORMATTAZIONE non deve mai buttare via una lettura IA
        # riuscita: se Telegram rifiuta il Markdown, si rimanda lo stesso
        # riepilogo in testo semplice e l'admin puo' comunque confermare, invece
        # di dover ricaricare le foto da capo (Sessione 15).
        try:
            await query.edit_message_text(msg_riepilogo, reply_markup=InlineKeyboardMarkup(kb), parse_mode="Markdown")
        except Exception as errore_formattazione:
            logging.warning(f"Riepilogo rifiutato da Telegram in Markdown, rimando in testo semplice: {errore_formattazione}")
            testo_semplice = msg_riepilogo.replace("**", "").replace("\\", "")
            await query.edit_message_text(testo_semplice, reply_markup=InlineKeyboardMarkup(kb))
        return CONFERMA_LETTURA_IA

    except GeminiQuotaEsaurita as e:
        # Quota della chiave finita (429), non server congestionati: dirlo
        # con le parole giuste, altrimenti l'admin riprova a vuoto.
        logging.warning(f"Lettura schedina non riuscita: quota Gemini esaurita (attesa suggerita {e.attesa_suggerita})")
        quando = (f"Google indica di riprovare fra circa {e.attesa_suggerita:.0f} secondi."
                  if e.attesa_suggerita is not None else
                  "Se è il limite giornaliero può servire molto di più (si azzera col nuovo giorno di Google).")
        extra = "\nAlcuni modelli erano anche sovraccarichi." if e.anche_sovraccarico else ""
        if getattr(e, "riserva_fallita", False):
            extra += "\nHo provato anche il modello di riserva Cloudflare: non è riuscito (dettagli nei log)."
        if e.limiti:
            extra += "\n\nLimite colpito:\n" + "\n".join(
                f"• {escape_markdown(m)}: {escape_markdown(l)}" for m, l in e.limiti.items())
        testo_quota = ("⏳ *Quota Gemini esaurita sulla chiave* (limite gratuito di Google).\n\n"
                       "Non è un problema del bot né delle tue foto. " + quando + extra +
                       "\n\nRiprova più tardi con /start.")
        try:
            await query.edit_message_text(testo_quota, parse_mode="Markdown")
        except Exception:
            await query.edit_message_text(testo_quota.replace("*", ""))
        await pulisci_dati(context)
        return ConversationHandler.END

    except GeminiSovraccarico as e_ia:
        # Non e' un guasto del bot: sono i server di Google congestionati.
        # L'admin deve sapere che basta riprovare, non che c'e' da riparare qualcosa.
        logging.warning("Lettura schedina non riuscita: tutti i modelli Gemini sovraccarichi")
        await query.edit_message_text(
            "⏳ *Gemini è sovraccarico in questo momento.*\n\n"
            "Ho provato tutti i modelli disponibili, sono tutti congestionati lato Google — "
            "non è un problema del bot né delle tue foto.\n\n"
            "Riprova tra qualche minuto con /start: di solito rientra da solo."
            + ("\n\nHo provato anche il modello di riserva Cloudflare: non è riuscito." if getattr(e_ia, "riserva_fallita", False) else ""),
            parse_mode="Markdown"
        )
        await pulisci_dati(context)
        return ConversationHandler.END

    except Exception as e:
        await query.edit_message_text(f"❌ Errore durante l'elaborazione IA: {e}")
        await pulisci_dati(context)
        return ConversationHandler.END

async def ricalcola_dopo_salvataggio(giornata):
    """Dopo una schedina nuova nel foglio ricalcola subito la giornata: una schedina
    aggiunta a partite gia' giocate resterebbe IN CORSO (0 punti sul sito) fino al
    calcolo automatico successivo. Mai far fallire il salvataggio per questo (R37)."""
    try:
        esito = await asyncio.to_thread(esegui_calcolo_risultati, giornata)
        if isinstance(esito, str) and esito.startswith(("Errore", "Nessuna partita")):
            logging.warning("Ricalcolo dopo il salvataggio (G%s): %s", giornata, esito)
    except Exception as e:
        logging.warning("Ricalcolo dopo il salvataggio (G%s) non riuscito: %s", giornata, e)


async def esegui_salvataggio_ia(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query; await query.answer()
    if query.data == "salva_ia_no":
        await pulisci_dati(context)
        await query.edit_message_text("❌ Salvataggio annullato. Carica foto più chiare o correggi a mano.")
        return ConversationHandler.END
        
    gio, giorn = context.user_data['giocatore'], context.user_data['giornata']
    risultato_json = context.user_data.get('risultato_json')
    
    await query.edit_message_text("⏳ Scrittura su Google Sheets in corso...")
    try:
        # Il lock copre rilettura + controllo + scrittura: e' l'unico modo per
        # cui due "Salva" simultanei non trovino entrambi il posto libero.
        async with lock_salvataggio_schedina():
            successo = await asyncio.to_thread(scrivi_su_sheets_con_regole, gio, giorn, risultato_json)
        if successo:
            await ricalcola_dopo_salvataggio(giorn)
            programma_pubblicazione(context)
        msg = f"✅ Schedina salvata definitivamente nel Database!" if successo else "⚠️ Errore durante la scrittura su Sheets."
        await query.edit_message_text(msg)
    except SchedinaGiaPresente as gia:
        # Niente e' stato scritto: meglio fermarsi e far decidere a un umano che
        # accodare una seconda copia (i punti verrebbero contati due volte).
        await query.edit_message_text(
            f"⚠️ *Schedina già presente*\n\n"
            f"{escape_markdown(gia.giocatore)} ha già *{len(gia.righe)} righe* per la "
            f"*Giornata {escape_markdown(str(gia.giornata))}* (righe {gia.righe[0]}-{gia.righe[-1]} del foglio Giocate).\n\n"
            f"*Non ho salvato niente.* Se questa è la versione giusta, cancella prima "
            f"quelle righe dal foglio e ricarica la foto.",
            parse_mode="Markdown"
        )
    except Exception as e:
        await query.edit_message_text(f"❌ Errore durante la scrittura: {e}")
        
    await pulisci_dati(context)
    return ConversationHandler.END

async def scegli_giornata_update(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query; await query.answer()
    giornata = query.data.split('_')[1]
    await query.edit_message_text(f"⏳ Aggiornamento manuale Giornata {giornata}...")
    report = await asyncio.to_thread(esegui_calcolo_risultati, giornata)
    programma_pubblicazione(context)
    await avvisa_admin(context, report, destinatari=update.effective_user.id)
    await traccia_azione(update, context, f"ha ricalcolato i punteggi della Giornata {escape_markdown(str(giornata))}.")
    return ConversationHandler.END

async def scegli_giornata_manuale(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query; await query.answer()
    giornata = query.data.split('_')[1]
    context.user_data['manuale_giornata'] = giornata
    await query.edit_message_text(f"⏳ Recupero le partite della Giornata {giornata}...")

    url = f"https://api.football-data.org/v4/competitions/SA/matches?matchday={giornata}"
    try:
        matches = await asyncio.to_thread(
            lambda: richiedi_con_retry(url, headers={"X-Auth-Token": FOOTBALL_DATA_KEY}).json().get("matches", [])
        )
    except Exception:
        matches = []

    if not matches:
        kb = [[InlineKeyboardButton("❌ Annulla", callback_data="annulla_azione")]]
        await context.bot.send_message(
            chat_id=update.effective_chat.id,
            text="⚠️ Non riesco a recuperare l'elenco partite per questa giornata (l'API non risponde). Riprova più tardi.",
            reply_markup=InlineKeyboardMarkup(kb)
        )
        return ConversationHandler.END

    context.user_data['manuale_matches'] = matches
    kb = []
    for i, m in enumerate(matches):
        casa = m['homeTeam'].get('shortName') or m['homeTeam']['name']
        ospite = m['awayTeam'].get('shortName') or m['awayTeam']['name']
        kb.append([InlineKeyboardButton(f"{casa} - {ospite}", callback_data=f"manualep_{i}")])
    kb.append([InlineKeyboardButton("❌ Annulla", callback_data="annulla_azione")])
    await context.bot.send_message(
        chat_id=update.effective_chat.id,
        text=f"✍️ Giornata {giornata} — quale partita vuoi inserire?",
        reply_markup=InlineKeyboardMarkup(kb)
    )
    return SCELTA_PARTITA_MANUALE

async def scegli_partita_manuale(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query; await query.answer()
    idx = int(query.data.split('_')[1])
    m = context.user_data['manuale_matches'][idx]
    casa = m['homeTeam'].get('shortName') or m['homeTeam']['name']
    ospite = m['awayTeam'].get('shortName') or m['awayTeam']['name']
    context.user_data['manuale_casa'] = casa
    context.user_data['manuale_ospite'] = ospite
    context.user_data['manuale_casa_full'] = m['homeTeam']['name']
    context.user_data['manuale_ospite_full'] = m['awayTeam']['name']

    kb = [[InlineKeyboardButton("❌ Annulla", callback_data="annulla_azione")]]
    await query.edit_message_text(
        f"✍️ **{casa} - {ospite}**\n\n"
        f"Scrivimi il risultato finale in **questo formato esatto**, solo numeri e un trattino, senz'altro testo:\n\n"
        f"`gol{casa}-gol{ospite}`\n\n"
        f"Esempio: se {casa} ha vinto 2 a 1, scrivi `2-1`",
        reply_markup=InlineKeyboardMarkup(kb), parse_mode='Markdown'
    )
    return ATTESA_RISULTATO_MANUALE

# Il 24/10/2026 un admin non riusciva a inserire un risultato a mano: qualunque cosa
# scrivesse tornava "formato non valido". Si accettava solo "2-1" col trattino ASCII,
# ma le tastiere dei telefoni mettono lineette (– — −), spazi e caratteri invisibili.
_SEPARATORI_RISULTATO = "-–—−‐‑‒:"
_INVISIBILI = dict.fromkeys(map(ord, "\u200b\u200c\u200d\u200e\u200f\u2060\ufeff\u00a0"), " ")


def leggi_risultato_manuale(testo):
    """(gol_casa, gol_ospite) da "2-1", "2 – 1", "2:1"..., oppure None.

    Resta rigida su cio' che conta: solo due numeri da 1-2 cifre e un separatore,
    niente altro testo. I gol diventano int, quindi nulla di scritto dall'utente
    finisce come testo su Sheets.
    """
    t = str(testo).translate(_INVISIBILI).strip()
    m = re.fullmatch(rf"(\d{{1,2}})\s*[{re.escape(_SEPARATORI_RISULTATO)}]\s*(\d{{1,2}})", t)
    if not m:
        return None
    try:
        return int(m.group(1)), int(m.group(2))
    except ValueError:
        return None


async def ricevi_risultato_manuale(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not e_admin(update.effective_user.id): return
    casa = context.user_data.get('manuale_casa', '')
    ospite = context.user_data.get('manuale_ospite', '')
    testo = update.message.text.strip()

    gol = leggi_risultato_manuale(testo)
    if gol is None:
        await update.message.reply_text(
            f"⚠️ Formato non valido (ho ricevuto: «{escape_markdown(testo[:20])}»). "
            f"Scrivi due numeri separati da un trattino, es. `2-1`.\n\n"
            f"Riprova per **{casa} - {ospite}**:",
            parse_mode='Markdown'
        )
        return ATTESA_RISULTATO_MANUALE

    gol_casa, gol_ospite = gol
    if gol_casa > 20 or gol_ospite > 20:
        await update.message.reply_text(
            f"⚠️ Numero di gol non plausibile. Riprova per **{casa} - {ospite}**:",
            parse_mode='Markdown'
        )
        return ATTESA_RISULTATO_MANUALE

    context.user_data['manuale_gol_casa'] = gol_casa
    context.user_data['manuale_gol_ospite'] = gol_ospite
    giornata = context.user_data.get('manuale_giornata')

    kb = [
        [InlineKeyboardButton("✅ Conferma", callback_data="confermamanuale_si")],
        [InlineKeyboardButton("❌ Annulla", callback_data="confermamanuale_no")]
    ]
    await update.message.reply_text(
        f"⚠️ Stai per registrare:\n\n**{casa} {gol_casa} - {gol_ospite} {ospite}**\n📅 Giornata {giornata}\n\n"
        f"Verranno segnate tutte le schedine con questa partita ancora IN CORSO. Le partite di questa giornata già segnate non verranno toccate.\n\n"
        f"Il risultato resta memorizzato: vale anche per i ricalcoli e per le schedine del sito importate dopo. Se sbagli, reinseriscilo giusto.\n\n"
        f"Confermi?",
        reply_markup=InlineKeyboardMarkup(kb), parse_mode='Markdown'
    )
    return CONFERMA_RISULTATO_MANUALE

async def esegui_conferma_risultato_manuale(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query; await query.answer()
    if query.data == "confermamanuale_no":
        context.user_data.clear()
        await query.edit_message_text("❌ Operazione annullata. Scrivi /start per riaprire il menu.")
        return ConversationHandler.END

    giornata = context.user_data.get('manuale_giornata')
    casa_full = context.user_data.get('manuale_casa_full')
    ospite_full = context.user_data.get('manuale_ospite_full')
    gol_casa = context.user_data.get('manuale_gol_casa')
    gol_ospite = context.user_data.get('manuale_gol_ospite')

    await query.edit_message_text("⏳ Applico il risultato e ricalcolo i punteggi...")
    applicato = False
    try:
        report = await asyncio.to_thread(applica_risultato_manuale, giornata, casa_full, ospite_full, gol_casa, gol_ospite)
        applicato = True
        programma_pubblicazione(context)
        await avvisa_admin(context, report, destinatari=update.effective_user.id)
    except Exception as e:
        await avvisa_admin(context, f"❌ Errore durante l'applicazione del risultato: {e}",
                           destinatari=update.effective_user.id, parse_mode=None)
    if applicato:
        # Fuori dal try: una correzione a mano tocca punteggi e Cassa, e l'altro
        # admin deve saperlo — ma il risultato e' gia' scritto su Sheets, quindi
        # un errore qui non puo' essere riportato come "risultato non applicato".
        await traccia_azione(
            update, context,
            f"ha inserito a mano {escape_markdown(f'{casa_full} {gol_casa}-{gol_ospite} {ospite_full}')} "
            f"(Giornata {escape_markdown(str(giornata))})."
        )

    context.user_data.clear()
    return ConversationHandler.END

async def annulla_azione_callback(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query; await query.answer()
    await pulisci_dati(context)
    await query.edit_message_text("❌ Operazione annullata. Scrivi /start per riaprire il menu.")
    return ConversationHandler.END

async def annulla_tutto(update: Update, context: ContextTypes.DEFAULT_TYPE):
    await pulisci_dati(context)
    await update.message.reply_text("❌ Operazione annullata. Scrivi /start per riaprire il menu.")
    return ConversationHandler.END

async def pulisci_dati(context: ContextTypes.DEFAULT_TYPE):
    if 'foto_ricevute' in context.user_data:
        for foto in context.user_data['foto_ricevute']:
            if os.path.exists(foto): os.remove(foto)
        del context.user_data['foto_ricevute']
    # Caricamento finito o abbandonato: la schedina torna libera per l'altro
    # admin subito, senza aspettare la scadenza dei 15 minuti.
    if 'lavorazione_admin_id' in context.user_data:
        libera_lavorazione(context.user_data.get('giornata'), context.user_data.get('giocatore'),
                           context.user_data.pop('lavorazione_admin_id'))
    # /cancel come fallback generico deve poter interrompere anche
    # l'archiviazione a meta': altrimenti il codice resterebbe appeso in
    # user_data pronto per essere confermato per sbaglio in una sessione dopo.
    context.user_data.pop('stagione_da_archiviare', None)
    context.user_data.pop('codice_conferma_archiviazione', None)

async def task_aggiornamento_automatico(context: ContextTypes.DEFAULT_TYPE):
    """Ricalcola la giornata corrente e avvisa l'admin SOLO se e' cambiato qualcosa.

    Il ricalcolo viene fatto comunque (e' quello che aggiorna Sheets): a essere
    condizionato e' l'invio del messaggio. Prima arrivava ogni sera comunque,
    anche a giornata conclusa e immutata da giorni: un messaggio che si ripete
    identico smette di essere letto, e quando poi cambia davvero qualcosa non lo
    noti piu'. Stessa logica gia' usata da task_controlla_anomalie_partite
    (Sessione 16).
    """
    giornata = await asyncio.to_thread(ottieni_giornata_corrente)
    if giornata is None:
        # Meglio saltare il giro che ricalcolare la giornata sbagliata.
        logging.warning("task_aggiornamento_automatico: giornata corrente sconosciuta, giro saltato")
        return
    report = await asyncio.to_thread(esegui_calcolo_risultati, giornata)
    # Anche la giornata precedente: Football-Data cambia idea anche ore dopo il
    # FINISHED. Parma-Torino del 19/10/2026: 0-3 alle 23:00, 1-3 (sbagliato) dalle
    # 00:25, poi "da giocare", di nuovo 1-3, e 0-3 definitivo solo alle 02:20.
    # Ricalcolando a ogni giro anche la precedente, un dato sbagliato letto in un
    # momento sfortunato viene rimesso a posto dal giro dopo, anche quando la
    # giornata corrente e' gia' avanzata. Il suo report entra nell'impronta: se
    # cambia qualcosa, gli admin lo vedono.
    if giornata > 1:
        report_prec = await asyncio.to_thread(esegui_calcolo_risultati, giornata - 1)
        report = f"{report}\n\n🔁 *Ricontrollo giornata precedente*\n{report_prec}"
    programma_pubblicazione(context)

    # L'impronta sta nel foglio Stato, non in RAM: il bot dorme ogni notte
    # (pausa notturna) e al risveglio una variabile globale sarebbe vuota, quindi
    # alle 08:00 gli admin riceverebbero ogni giorno lo stesso report. Si salva
    # un hash e non il testo, che e' troppo lungo per una cella.
    impronta = f"{giornata}|{hashlib.sha256(report.encode()).hexdigest()[:16]}"
    try:
        salvata = await asyncio.to_thread(leggi_stato, CHIAVE_ULTIMO_AUTO_UPDATE)
    except Exception as e:
        # Lo stato non e' mai piu' importante del lavoro: se non si legge, il
        # messaggio parte (al peggio un doppione).
        logging.warning("Stato AUTO UPDATE non leggibile (%s): invio comunque", e)
        salvata = None
    if impronta == salvata:
        logging.info(f"Auto update G.{giornata}: nessuna novita' rispetto all'ultimo invio, non lo ripeto")
        return

    await avvisa_admin(context, f"⏰ **AUTO UPDATE (G.{giornata})**\n\n{report}")
    try:
        await asyncio.to_thread(scrivi_stato, CHIAVE_ULTIMO_AUTO_UPDATE, impronta)
    except Exception as e:
        # Il report e' gia' partito: si perde solo la protezione dal doppio invio.
        logging.error("Non ho potuto salvare lo stato dell'AUTO UPDATE: %s", e)

def testo_sollecito_gruppo(giornata, mancanti):
    """Testo per il gruppo WhatsApp: niente pronostici, solo chi manca."""
    return (f"⏰ Giornata {giornata}: fra circa 25 minuti si chiudono le schedine sul sito!\n"
            f"Mancano ancora: {', '.join(mancanti)}.\n"
            "Compilatela nella scheda «Gioca»: https://toto-amici.totoamici.workers.dev/#gioca")


async def task_controlla_schedine_mancanti(context: ContextTypes.DEFAULT_TYPE):
    """Controlla chi non ha ancora caricato la schedina per la giornata corrente.
    Viene chiamata da un job schedulato 30 min prima della prima partita.
    La giornata da controllare arriva da context.job.data, calcolata da
    task_schedula_promemoria a partire dalla stessa partita usata per lo scheduling
    (evita disallineamenti con ottieni_giornata_corrente(), che può aggiornarsi
    con ritardo rispetto al calendario reale)."""
    try:
        giornata = context.job.data
        service = connetti_sheets()
        righe = service.spreadsheets().values().get(
            spreadsheetId=SPREADSHEET_ID, range="Giocate!A:B"
        ).execute(num_retries=3).get('values', [])
        
        giocatori_presenti = set()
        for riga in righe:
            if len(riga) >= 2 and riga_e_della_giornata(riga[0], giornata):
                giocatori_presenti.add(str(riga[1]).strip().lower())
        # Dal 05/11/2026 le schedine arrivano soprattutto dal sito e finiscono nel
        # foglio solo alla scadenza: chi ha consegnato sul sito non manca. Se KV non
        # risponde si avvisa lo stesso, solo con il foglio (lo dice il messaggio).
        sito_ok = False
        if pubblicazione_attiva():
            try:
                giocatori_presenti |= {n.lower() for n in await asyncio.to_thread(consegne_della_giornata, giornata)}
                sito_ok = True
            except Exception as e:
                logging.warning("Promemoria: consegne del sito non leggibili: %s", _errore_leggibile(e))

        mancanti = [g.capitalize() for g in GIOCATORI if g.lower() not in giocatori_presenti]
        
        if mancanti:
            msg = f"⏰ **PROMEMORIA GIORNATA {giornata}**\n\n"
            msg += f"⚠️ Mancano **{len(mancanti)} schedine** a meno di 30 minuti dalla prima partita!\n\n"
            msg += "\n".join([f"❌ {nome}" for nome in mancanti])
            if pubblicazione_attiva() and not sito_ok:
                msg += "\n\n(Il sito non risponde: controllato solo il foglio Google.)"
            msg += "\n\nQui sotto il messaggio pronto da incollare nel gruppo."
            await avvisa_admin(context, msg)
            # Messaggio a parte, senza formattazione: si copia con un tocco.
            await avvisa_admin(context, testo_sollecito_gruppo(giornata, mancanti), parse_mode=None)
        else:
            await avvisa_admin(context, f"✅ **Giornata {giornata}**: tutte le schedine sono state caricate!")
    except Exception as e:
        logging.error(f"Errore controlla_schedine_mancanti: {e}")

async def task_schedula_promemoria(context: ContextTypes.DEFAULT_TYPE):
    """Job giornaliero: controlla se ci sono partite di Serie A OGGI e schedula
    il promemoria 30 min prima della prima di esse.

    NOTA: la ricerca partite avviene per DATA (dateFrom/dateTo=oggi), non per
    'giornata corrente' (ottieni_giornata_corrente()). Quel valore, riportato
    dall'API, può restare fermo sulla giornata precedente ancora per qualche ora
    dopo l'inizio del turno (es. il venerdì sera, prima che le altre partite del
    weekend abbiano un pronostico associato) — usarlo qui avrebbe fatto perdere
    del tutto la prima partita del turno, facendo scattare il promemoria un
    giorno dopo quello giusto. La giornata di riferimento viene invece letta
    direttamente dal campo 'matchday' della partita trovata."""
    try:
        tz = pytz.timezone('Europe/Rome')
        oggi_str = datetime.now(tz).date().strftime("%Y-%m-%d")

        url = f"https://api.football-data.org/v4/competitions/SA/matches?dateFrom={oggi_str}&dateTo={oggi_str}"
        matches = richiedi_con_retry(url, headers={"X-Auth-Token": FOOTBALL_DATA_KEY}).json().get("matches", [])
        if not matches:
            return  # Nessuna partita oggi, nessun promemoria

        # Trova la prima partita di oggi non ancora iniziata
        orari_oggi = []
        for m in matches:
            utc_str = m.get("utcDate", "")
            if utc_str and m["status"] in ["TIMED", "SCHEDULED"]:
                utc_dt = datetime.strptime(utc_str, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=pytz.UTC)
                ita_dt = utc_dt.astimezone(tz)
                orari_oggi.append((ita_dt, m.get("matchday")))

        if not orari_oggi:
            return

        _, giornata = min(orari_oggi, key=lambda x: x[0])
        # Il promemoria e' per la prima partita di TUTTA la giornata, non di oggi: a
        # giornata gia' iniziata le schedine sono chiuse e scriverlo e' fuorviante.
        url_giornata = f"https://api.football-data.org/v4/competitions/SA/matches?matchday={giornata}"
        partite_giornata = richiedi_con_retry(url_giornata, headers={"X-Auth-Token": FOOTBALL_DATA_KEY}).json().get("matches", [])
        orario_promemoria = orario_promemoria_giornata(partite_giornata, giornata)
        if orario_promemoria is None:
            return
        orario_promemoria = orario_promemoria.astimezone(tz)
        ora_corrente = datetime.now(tz)

        if orario_promemoria > ora_corrente:
            secondi_mancanti = (orario_promemoria - ora_corrente).total_seconds()
            context.job_queue.run_once(
                task_controlla_schedine_mancanti,
                when=secondi_mancanti,
                data=giornata,
                name=f"promemoria_g{giornata}"
            )
            logging.info(f"Promemoria schedine (Giornata {giornata}) schedulato alle {orario_promemoria.strftime('%H:%M')} (tra {int(secondi_mancanti/60)} min)")
    except Exception as e:
        logging.error(f"Errore task_schedula_promemoria: {e}")

async def task_controlla_anomalie_partite(context: ContextTypes.DEFAULT_TYPE):
    """Monitoraggio periodico della Giornata corrente: avvisa l'admin invece di
    lasciare che se ne accorga da solo controllando la dashboard. Due controlli:

    1) Partite con calcio d'inizio da oltre 3 ore ma stato ancora diverso da
       FINISHED secondo Football-Data — possibile problema dati lato API
       (visto il 30/08/2026 su Giornata 2).
    2) Righe di Giocate ancora IN CORSO la cui Partita non trova corrispondenza
       in nessuna partita ufficiale della giornata — probabile nome squadra
       scritto in modo insolito: a differenza del caso (1),
       questa non si risolve da sola nemmeno quando l'API torna a funzionare
       (stesso abbinamento di esegui_calcolo_risultati: statistiche.abbina_partita).
    """
    try:
        giornata = await asyncio.to_thread(ottieni_giornata_corrente)
        if giornata is None:
            return
        url = f"https://api.football-data.org/v4/competitions/SA/matches?matchday={giornata}"
        matches = await asyncio.to_thread(
            lambda: richiedi_con_retry(url, headers={"X-Auth-Token": FOOTBALL_DATA_KEY}).json().get("matches", [])
        )
        if not matches:
            return

        tz = pytz.timezone('Europe/Rome')
        ora = datetime.now(tz)

        bloccate = []
        chiavi_bloccate = set()
        for m in matches:
            utc_str = m.get("utcDate", "")
            if not utc_str:
                continue
            utc_dt = datetime.strptime(utc_str, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=pytz.UTC)
            ita_dt = utc_dt.astimezone(tz)
            ore_passate = (ora - ita_dt).total_seconds() / 3600
            if ore_passate > 3 and m["status"] != "FINISHED":
                nome_match = f"{m['homeTeam']['name']} - {m['awayTeam']['name']}"
                bloccate.append(f"{nome_match} (iniziata {ore_passate:.0f}h fa, stato: {m['status']})")
                chiavi_bloccate.add(f"bloccata:{nome_match}")

        service = await asyncio.to_thread(connetti_sheets)
        righe = await asyncio.to_thread(
            lambda: service.spreadsheets().values().get(
                spreadsheetId=SPREADSHEET_ID, range="Giocate!A:G"
            ).execute(num_retries=3).get('values', [])
        )
        non_riconosciute = set()
        for riga in righe:
            if len(riga) < 3 or not riga_e_della_giornata(riga[0], giornata):
                continue
            esito = str(riga[6]).strip() if len(riga) > 6 else ""
            if "CORSO" not in esito:
                continue
            partita = str(riga[2]).strip()
            if not abbina_partita(partita, matches):
                non_riconosciute.add(partita)

        global ultime_anomalie_segnalate
        chiavi_attuali = chiavi_bloccate | {f"non_riconosciuta:{p}" for p in non_riconosciute}

        if chiavi_attuali == ultime_anomalie_segnalate:
            return  # stessa situazione dell'ultimo avviso: non ripetere lo stesso messaggio

        if not chiavi_attuali:
            # le anomalie precedenti si sono risolte da sole
            await avvisa_admin(context, f"✅ Giornata {giornata}: le anomalie segnalate in precedenza risultano risolte.")
            ultime_anomalie_segnalate = set()
            return

        msg = f"🔍 *Controllo automatico Giornata {giornata}*\n\n"
        if bloccate:
            msg += "⚠️ *Partite iniziate da tempo ma non ancora concluse secondo l'API:*\n"
            msg += "\n".join(f"- {b}" for b in bloccate)
            msg += "\n\nPotrebbe essere lo stesso problema del 30/08 — controlla prima di lanciare Aggiorna Risultati.\n\n"
        if non_riconosciute:
            msg += "⚠️ *Partite in bolletta non riconosciute tra quelle ufficiali della giornata:*\n"
            msg += "\n".join(f"- {escape_markdown(p)}" for p in non_riconosciute)
            msg += "\n\nProbabile nome squadra insolito o scritto male — non verranno segnate automaticamente finché non le correggi a mano."
        msg += "\n\n_(Non ripeterò questo stesso avviso finché la situazione non cambia.)_"

        await avvisa_admin(context, msg)
        ultime_anomalie_segnalate = chiavi_attuali
    except Exception as e:
        logging.error(f"Errore task_controlla_anomalie_partite: {e}")

async def task_backup_periodico(context: ContextTypes.DEFAULT_TYPE, destinatari=None):
    """Backup settimanale: esporta Giocate/Classifica/Cassa in un file JSON e
    lo manda agli admin come documento Telegram.

    destinatari: None (job schedulato) = tutti gli admin; un ID = solo a lui.
    Lo passa /backup e lo passa /archiviastagione, dove il backup e' la rete di
    sicurezza di CHI sta archiviando: deve arrivargli subito, non riempire la
    chat degli altri di file che non hanno chiesto.

    Perche' serve anche se Google Sheets ha gia' una cronologia versioni
    (File -> Cronologia delle versioni): quella protegge da modifiche errate
    ma resta dentro lo stesso account Google. Questo backup vive nella chat
    Telegram dell'admin, un posto completamente separato — se mai ci fossero
    problemi di accesso all'account Google, i dati restano comunque recuperabili
    da li'. Il file locale viene cancellato subito dopo l'invio: su Render il
    disco e' comunque effimero, Telegram e' la copia che conta.
    """
    percorso_file = None
    try:
        service = await asyncio.to_thread(connetti_sheets)
        risultato = await asyncio.to_thread(
            lambda: service.spreadsheets().values().batchGet(
                spreadsheetId=SPREADSHEET_ID,
                ranges=["Giocate!A:I", "Classifica", "Cassa!A:D"]
            ).execute(num_retries=3)
        )
        value_ranges = risultato.get("valueRanges", [])
        backup = {
            "esportato_il": datetime.now(pytz.timezone('Europe/Rome')).strftime("%Y-%m-%d %H:%M:%S"),
            "giocate": value_ranges[0].get("values", []) if len(value_ranges) > 0 else [],
            "classifica": value_ranges[1].get("values", []) if len(value_ranges) > 1 else [],
            "cassa": value_ranges[2].get("values", []) if len(value_ranges) > 2 else [],
        }

        data_str = datetime.now(pytz.timezone('Europe/Rome')).strftime("%Y-%m-%d")
        percorso_file = f"backup_toto_amici_{data_str}.json"
        with open(percorso_file, "w", encoding="utf-8") as f:
            json.dump(backup, f, ensure_ascii=False, indent=2)

        n_giocate = len(backup["giocate"])
        inviati, ultimo_errore = 0, None
        for chat_id in destinatari_notifica(destinatari):
            # Il file va riaperto per ogni invio: Telegram consuma lo stream, e
            # riusare lo stesso handle manderebbe un allegato vuoto dal secondo
            # admin in poi. Un invio fallito non deve fermare gli altri.
            try:
                with open(percorso_file, "rb") as f:
                    await context.bot.send_document(
                        chat_id=chat_id,
                        document=f,
                        filename=percorso_file,
                        caption=f"💾 Backup — {data_str}\n{n_giocate} righe in Giocate."
                    )
                inviati += 1
            except Exception as e:
                ultimo_errore = e
                logging.error(f"Invio backup a {chat_id} non riuscito: {e}")
        if inviati == 0 and ultimo_errore is not None:
            # Il backup e' stato costruito ma non e' arrivato a NESSUNO: va detto.
            # Un allegato puo' fallire (dimensione, formato) dove un testo passa,
            # quindi vale la pena provare comunque con un messaggio.
            await avvisa_admin(context, f"⚠️ Backup fallito: {ultimo_errore}", destinatari=destinatari)
    except Exception as e:
        logging.error(f"Errore task_backup_periodico: {e}")
        await avvisa_admin(context, f"⚠️ Backup fallito: {e}", destinatari=destinatari)
    finally:
        if percorso_file and os.path.exists(percorso_file):
            os.remove(percorso_file)

def costruisci_riepilogo_whatsapp(giornata, righe_classifica, righe_cassa, n_rinviate=0):
    """Testo del riepilogo di fine giornata, pronto da incollare su WhatsApp.

    Usa grassetto con un solo asterisco (*testo*) di proposito: e' la stessa
    sintassi che usa WhatsApp per il grassetto. Il messaggio viene inviato su
    Telegram SENZA parse_mode (vedi task_riepilogo_whatsapp), cosi' gli
    asterischi restano testo letterale nel messaggio invece di essere
    "consumati" dal rendering di Telegram — copiandolo e incollandolo su
    WhatsApp, la formattazione funziona li' invece che sparire.
    """
    if not righe_classifica or len(righe_classifica) < 2:
        return None
    header = righe_classifica[0]
    col_g = f"Giornata {giornata}"
    if col_g not in header:
        return None
    idx_g = header.index(col_g)

    giocatori = []
    ritirati = []
    for riga in righe_classifica[1:]:
        if not riga or not str(riga[0]).strip():
            continue
        nome = str(riga[0]).strip()
        punti_tot = int(estrai_numero(riga[1])) if len(riga) > 1 else 0
        if e_ritirato(nome):
            ritirati.append((nome_senza_ritiro(nome), punti_tot))
            continue
        punti_giornata = int(estrai_numero(riga[idx_g])) if len(riga) > idx_g else 0
        giocatori.append((nome, punti_tot, punti_giornata))
    if not giocatori:
        return None

    giocatori.sort(key=lambda x: -x[1])
    medaglie = ["🥇", "🥈", "🥉"]
    righe_testo = []
    for i, (nome, tot, pg) in enumerate(giocatori):
        pos = medaglie[i] if i < len(medaglie) else f"{i + 1}°"
        variazione = f" (+{pg})" if pg > 0 else ""
        righe_testo.append(f"{pos} {nome.capitalize()} - {tot} pt{variazione}")

    if ritirati:
        righe_testo.append("———")
        righe_testo += [f"🚪 {nome.capitalize()} (ritirato) - {tot} pt" for nome, tot in ritirati]

    testo = f"📊 *Giornata {giornata} — Riepilogo finale*\n\n" + "\n".join(righe_testo)
    if n_rinviate:
        testo += f"\n\n⏸️ _{n_rinviate} event{'o' if n_rinviate == 1 else 'i'} in attesa di recupero: i punti verranno assegnati a partita giocata._"

    vincitori = [
        str(r[1]) for r in righe_cassa
        if len(r) > 1 and str(r[0]).strip() == col_g and "chiude la schedina" in str(r[1])
    ]
    if vincitori:
        nomi_vincitori = [v.split(" chiude")[0].capitalize() for v in vincitori]
        testo += "\n\n🏆 *Schedina chiusa:* " + ", ".join(nomi_vincitori) + " (+10 pt bonus)"

    if righe_cassa and len(righe_cassa[-1]) > 3 and righe_cassa[-1][3] != "Saldo Totale":
        testo += f"\n💰 *Fondo Cassa:* {righe_cassa[-1][3]}"

    testo += "\n\n⚽ Prossima giornata in arrivo!"
    return testo

async def task_riepilogo_whatsapp(context: ContextTypes.DEFAULT_TYPE, notifica_se_non_pronto=False, destinatari=None, forza=False):
    """Ogni mattina controlla se la giornata corrente e' completamente
    conclusa (nessuna riga ancora IN CORSO in Giocate) e, se non l'ha gia'
    fatto, manda all'admin il riepilogo pronto da incollare su WhatsApp.

    La "conclusione" si basa sui NOSTRI dati (Giocate), non su una nuova
    chiamata a Football-Data: una volta che una partita e' stata segnata
    correttamente resta protetta dall'anti-regressione (Sessione 6), quindi
    e' una base piu' affidabile di un controllo live che potrebbe trovare
    l'API di nuovo bloccata (vedi incidente 30/08/2026).

    notifica_se_non_pronto: se True (usato da /riepilogo), spiega all'admin
    perche' non ha mandato nulla invece di restare silenzioso.
    destinatari: None (job schedulato) = tutti gli admin; un ID = solo a lui.
    Le spiegazioni del "perche' non l'ho mandato" vanno sempre e solo a chi ha
    chiesto: sono la risposta a un comando, non una notizia per tutti.
    forza: ignora la deduplica e rimanda comunque (usato da /riepilogo).
    """
    global ultima_giornata_riepilogo_inviata
    try:
        giornata = await asyncio.to_thread(ottieni_giornata_corrente)
        if giornata is None:
            if notifica_se_non_pronto:
                await avvisa_admin(context, "⚠️ Non riesco a contattare Football-Data per sapere la giornata corrente. Riprova fra poco.", destinatari=destinatari, parse_mode=None)
            return

        service = await asyncio.to_thread(connetti_sheets)
        righe_giocate = await asyncio.to_thread(
            lambda: service.spreadsheets().values().get(
                spreadsheetId=SPREADSHEET_ID, range="Giocate!A:G"
            ).execute(num_retries=3).get('values', [])
        )
        righe_giornata = [
            r for r in righe_giocate
            if len(r) >= 7 and riga_e_della_giornata(r[0], giornata)
        ]
        if not righe_giornata:
            if notifica_se_non_pronto:
                await avvisa_admin(context, f"ℹ️ Nessuna schedina ancora caricata per la Giornata {giornata}.", destinatari=destinatari, parse_mode=None)
            return
        if any("CORSO" in str(r[6]) for r in righe_giornata):
            if notifica_se_non_pronto:
                n_in_corso = sum(1 for r in righe_giornata if "CORSO" in str(r[6]))
                await avvisa_admin(context, f"⏳ Giornata {giornata} non ancora conclusa: {n_in_corso} eventi ancora IN CORSO.", destinatari=destinatari, parse_mode=None)
            return

        # Due memorie, perche' coprono guasti diversi: la globale e' immediata ma
        # muore al riavvio di Render (ed e' cosi' che arrivava due volte lo stesso
        # riepilogo); il foglio Stato sopravvive al riavvio ma potrebbe non essersi
        # scritto. Basta che una delle due dica "gia' mandato".
        gia_mandato = str(giornata) == str(ultima_giornata_riepilogo_inviata)
        if not gia_mandato and not forza:
            salvato = await asyncio.to_thread(leggi_stato, CHIAVE_ULTIMO_RIEPILOGO)
            gia_mandato = salvato is not None and str(giornata) == str(salvato)
        if gia_mandato and not forza:
            if notifica_se_non_pronto:
                await avvisa_admin(context, f"ℹ️ Il riepilogo della Giornata {giornata} è già stato mandato.", destinatari=destinatari, parse_mode=None)
            return

        righe_classifica = await asyncio.to_thread(
            lambda: service.spreadsheets().values().get(
                spreadsheetId=SPREADSHEET_ID, range="Classifica"
            ).execute(num_retries=3).get('values', [])
        )
        righe_cassa = await asyncio.to_thread(
            lambda: service.spreadsheets().values().get(
                spreadsheetId=SPREADSHEET_ID, range="Cassa!A:D"
            ).execute(num_retries=3).get('values', [])
        )

        n_rinviate = sum(1 for r in righe_giornata if ESITO_RINVIATA in str(r[6]))
        testo = costruisci_riepilogo_whatsapp(giornata, righe_classifica, righe_cassa, n_rinviate)
        if not testo:
            return

        # Il riepilogo va a TUTTI gli admin anche quando lo forza uno solo: e' il
        # testo da incollare su WhatsApp, e chiunque dei due puo' essere quello che
        # in quel momento ha il telefono in mano.
        await avvisa_admin(context, testo, parse_mode=None)  # niente parse_mode: vedi costruisci_riepilogo_whatsapp
        ultima_giornata_riepilogo_inviata = str(giornata)
        try:
            await asyncio.to_thread(scrivi_stato, CHIAVE_ULTIMO_RIEPILOGO, giornata)
        except Exception as e:
            # Il riepilogo e' gia' partito: qui si perde solo la protezione
            # contro il doppio invio dopo un riavvio, non il lavoro.
            logging.error("Non ho potuto salvare lo stato del riepilogo: %s", e)
    except Exception as e:
        logging.error(f"Errore task_riepilogo_whatsapp: {e}")

async def riepilogo_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """Forza subito il controllo/invio del riepilogo, senza aspettare la mattina
    (utile per testare, o per rimandarlo se serve). Ignora la deduplica."""
    if not e_admin(update.effective_user.id): return
    await update.message.reply_text("⏳ Controllo se la giornata è conclusa...")
    await task_riepilogo_whatsapp(context, notifica_se_non_pronto=True,
                                  destinatari=update.effective_user.id, forza=True)

async def task_autoping(context: ContextTypes.DEFAULT_TYPE):
    """Il bot chiama il proprio indirizzo pubblico per generare traffico in entrata.

    Perche' serve: Render spegne un servizio gratuito dopo 15 minuti senza
    richieste HTTP in ENTRATA, e finora l'unica cosa che le generava era un
    servizio esterno (cron-job.org). Il 01/09/2026 quel servizio ha iniziato a
    fallire ogni esecuzione ("output troppo grande": trovando il servizio gia'
    giu' riceveva la pagina d'errore di Render, molto piu' grande dei 69 byte
    che restituiamo noi) e il bot e' rimasto spento finche' non e' stato
    riavviato a mano.

    Questo job non sostituisce il pinger esterno - se il processo e' morto non
    puo' certo risvegliarsi da solo - ma toglie il punto singolo di rottura
    finche' il bot e' vivo: basta che UNA delle due fonti funzioni.

    RENDER_EXTERNAL_URL viene impostata automaticamente da Render.

    Di notte (pausa notturna, 02:00-07:30 ora italiana) NON pinga: il bot deve
    poter dormire per restare dentro le 750 ore gratuite al mese di Render. Se
    questo job continuasse a generare traffico in entrata, Render non lo
    spegnerebbe mai.
    """
    url = os.environ.get("RENDER_EXTERNAL_URL")
    if not url:
        return  # in locale non serve
    if in_pausa_notturna(datetime.now(TZ_ROMA)):
        return
    try:
        # richiedi_con_retry riprova da solo: un blip di rete non deve valere
        # come ping perso, perche' ogni ping perso avvicina lo spegnimento.
        await asyncio.to_thread(lambda: richiedi_con_retry(url, timeout=20))
        logging.info("Auto-ping keep-alive eseguito")
    except Exception as e:
        logging.warning(f"Auto-ping fallito: {e}")

# ==========================================
# PUBBLICAZIONE DELLO SNAPSHOT SU CLOUDFLARE KV (Fase 1B del restyling)
# ==========================================
# Il sito nuovo non calcola niente: legge due documenti JSON gia' pronti su
# Cloudflare Workers KV (schema in restyling/snapshot-schema.md, §2 e §4).
#   `snapshot` : tutto il contenuto, riscritto SOLO se la sua impronta cambia;
#   `segnale`  : segnale di vita, riscritto a OGNI controllo.
# Qui il bot AGGIUNGE la pubblicazione e basta: la logica di calcolo non si tocca.
#
# Regola d'oro, la stessa dello stato persistente: la pubblicazione non e' mai
# piu' importante del lavoro. Niente di quello che segue deve poter far fallire
# un calcolo, un salvataggio o un job: ogni eccezione si logga e si ferma qui.
#
# Variabili d'ambiente (Render). Se ne manca una la pubblicazione e' spenta:
# niente chiamate, niente errori, niente avvisi agli admin.
CLOUDFLARE_API_TOKEN = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
CLOUDFLARE_ACCOUNT_ID = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "").strip()
CLOUDFLARE_KV_NAMESPACE_ID = os.environ.get("CLOUDFLARE_KV_NAMESPACE_ID", "").strip()
VARIABILI_CLOUDFLARE = ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_KV_NAMESPACE_ID")

TIMEOUT_CLOUDFLARE_S = 20
TIMEOUT_FOOTBALL_DATA_S = 30        # la risposta intera e' ~350 KB
INTERVALLO_PUBBLICAZIONE_S = 900    # il controllo periodico: 15 minuti
# Il controllo gira ai minuti :07 :22 :37 :52, mai vicino ai calcoli (:00 e :30):
# il picco di memoria della pubblicazione (~58 MB per le letture) non deve cadere
# sopra quello del calcolo risultati, su 512 MB con un picco noto di ~410.
MINUTI_PUBBLICAZIONE = (7, 22, 37, 52)
RITARDO_PUBBLICAZIONE_S = 10        # dopo una scrittura su Sheets: raggruppa scritture ravvicinate
CACHE_PARTITE_FD_S = 3600           # orari e id cambiano raramente; i punteggi live li da' il Worker
CACHE_PARTITE_FD_MAX_VECCHIA_S = 6 * 3600  # se Football-Data non risponde si usa la copia, ma non per sempre
FALLIMENTI_PER_AVVISO = 4           # ~1 ora di controlli falliti di fila prima di disturbare gli admin
MAX_AVVISI_NEL_MESSAGGIO = 15

# Tutto lo stato qui sotto sta in RAM di proposito: dopo un riavvio si
# ripubblica una volta (una scrittura KV in piu', invisibile ai giocatori) e
# si rilegge Stato una volta. Costa meno che mantenerlo su Sheets.
_ultima_pubblicazione = {"impronta": None, "generato_il": None}
_cache_partite_fd = {"quando": 0.0, "matches": None}
_avvisi_visti = None              # impronta degli avvisi gia' segnalati (la verita' e' nel foglio Stato)
_fallimenti_consecutivi = 0
_pubblicazione_programmata = False
_lock_pubblicazione = None


# Orari (ora italiana) dei calcoli risultati schedulati: li legge main() e li
# legge il test che li tiene lontani dalla pubblicazione.
ORARI_CALCOLO_RISULTATI = [(1, 0), (8, 0), (17, 30), (20, 30), (23, 0)]


def prossimo_orario_pubblicazione(adesso):
    """Primo istante (UTC, secondi a zero) con minuto in MINUTI_PUBBLICAZIONE,
    almeno 60 secondi dopo `adesso`. Si ragiona in UTC: gli scarti di fuso sono
    ore intere, quindi i minuti sono gli stessi in ora italiana anche con
    l'ora legale. L'intervallo di 900 s mantiene poi l'allineamento."""
    base = adesso.astimezone(pytz.UTC).replace(second=0, microsecond=0)
    for passo in range(1, 62):
        candidato = base + timedelta(minutes=passo)
        if candidato.minute in MINUTI_PUBBLICAZIONE and candidato - adesso >= timedelta(seconds=60):
            return candidato


def pubblicazione_attiva():
    return bool(CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_KV_NAMESPACE_ID)


def lock_pubblicazione():
    """Una pubblicazione alla volta (il bot e' un processo solo). Creato alla
    prima chiamata, cioe' dentro un event loop gia' avviato."""
    global _lock_pubblicazione
    if _lock_pubblicazione is None:
        _lock_pubblicazione = asyncio.Lock()
    return _lock_pubblicazione


def _errore_leggibile(e):
    """Testo dell'eccezione senza token ne' id Cloudflare (l'URL e' nel messaggio di requests)."""
    testo = f"{type(e).__name__}: {e}"
    for riservato in (CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_KV_NAMESPACE_ID):
        if riservato:
            testo = testo.replace(riservato, "***")
    return testo[:300]


def _url_kv(chiave):
    return (f"https://api.cloudflare.com/client/v4/accounts/{CLOUDFLARE_ACCOUNT_ID}"
            f"/storage/kv/namespaces/{CLOUDFLARE_KV_NAMESPACE_ID}/values/{chiave}")


def scrivi_kv(chiave, corpo, scadenza_s=None):
    """PUT di un valore (bytes) su Workers KV, con retry e timeout espliciti.
    Corpo grezzo (application/octet-stream), come previsto dalla documentazione.
    `scadenza_s`: il valore sparisce da solo dopo quei secondi (expiration_ttl)."""
    url = _url_kv(chiave) + (f"?expiration_ttl={int(scadenza_s)}" if scadenza_s else "")
    richiedi_con_retry(
        url, metodo="PUT", dati=corpo, timeout=TIMEOUT_CLOUDFLARE_S,
        headers={"Authorization": f"Bearer {CLOUDFLARE_API_TOKEN}", "Content-Type": "application/octet-stream"},
    )


def leggi_kv(chiave):
    """GET di un valore da Workers KV: bytes, oppure None se la chiave non esiste."""
    try:
        return richiedi_con_retry(
            _url_kv(chiave), timeout=TIMEOUT_CLOUDFLARE_S, tentativi=2,
            headers={"Authorization": f"Bearer {CLOUDFLARE_API_TOKEN}"},
        ).content
    except requests.HTTPError as e:
        if e.response is not None and e.response.status_code == 404:
            return None
        raise


def _partita_ridotta(m):
    """Solo i campi che statistiche.partite_della_stagione legge: 380 partite
    intere pesano qualche MB, queste poche centinaia di KB, e restano in cache."""
    ridotta = {k: m[k] for k in ("id", "matchday", "utcDate") if k in m}
    for squadra in ("homeTeam", "awayTeam"):
        ridotta[squadra] = {k: v for k, v in (m.get(squadra) or {}).items() if k in ("name", "shortName")}
    ridotta["season"] = {"startDate": (m.get("season") or {}).get("startDate")}
    return ridotta


def partite_football_data(aggiorna=False):
    """Le 380 partite della stagione: UNA chiamata, tenuta in RAM per 60 minuti
    (limite Football-Data: 10 richieste/minuto, condiviso col resto del bot).
    Se la chiamata fallisce si usa la copia vecchia (fino a 6 ore); senza copia
    l'errore sale e la pubblicazione salta il giro."""
    ora = time.time()
    cache = _cache_partite_fd
    if cache["matches"] is not None and not aggiorna and ora - cache["quando"] < CACHE_PARTITE_FD_S:
        return cache["matches"]
    try:
        risposta = richiedi_con_retry(
            "https://api.football-data.org/v4/competitions/SA/matches",
            headers={"X-Auth-Token": FOOTBALL_DATA_KEY}, timeout=TIMEOUT_FOOTBALL_DATA_S,
        ).json()
        matches = [_partita_ridotta(m) for m in risposta.get("matches", [])]
        del risposta
        if not matches:
            raise ValueError("Football-Data ha risposto senza partite")
    except Exception as e:
        if cache["matches"] is not None and ora - cache["quando"] < CACHE_PARTITE_FD_MAX_VECCHIA_S:
            logging.warning("Football-Data non risponde (%s): uso la copia di %d minuti fa",
                            _errore_leggibile(e), int((ora - cache["quando"]) / 60))
            return cache["matches"]
        raise
    cache["quando"], cache["matches"] = ora, matches
    return matches


def nuovo_client_sheets(sola_lettura=True):
    """Un client Sheets PRIVATO della pubblicazione, costruito a ogni uso e poi buttato.

    Perche' non connetti_sheets(): quel client e' uno solo, condiviso, e httplib2
    (sotto googleapiclient) NON e' thread-safe. La pubblicazione gira in un thread
    e puo' sovrapporsi al calcolo risultati o a un salvataggio: due thread sullo
    stesso client possono mescolare le risposte, e il calcolo e' proprio il
    percorso che scrive punti e Cassa. Con un client a parte la pubblicazione non
    puo' toccare quel percorso nemmeno per sbaglio. Scope readonly per le
    letture; serve quello completo solo per il foglio Stato (deduplica avvisi).
    cache_discovery=False: niente file di cache su un disco effimero.
    """
    scope = "https://www.googleapis.com/auth/spreadsheets" + (".readonly" if sola_lettura else "")
    creds = Credentials.from_service_account_file(SERVICE_ACCOUNT_FILE, scopes=[scope])
    return build('sheets', 'v4', credentials=creds, cache_discovery=False)


def leggi_fogli_per_snapshot():
    """Classifica (foglio intero, come dopo la Sessione 28), Cassa, Giocate: UNA
    batchGet con il client privato (vedi nuovo_client_sheets), rilasciato all'uscita."""
    service = nuovo_client_sheets()
    try:
        risposta = service.spreadsheets().values().batchGet(
            spreadsheetId=SPREADSHEET_ID, ranges=["Classifica", "Cassa!A:D", "Giocate!A:I"]
        ).execute(num_retries=3)
    finally:
        service.close()
    trovati = [v.get("values", []) for v in risposta.get("valueRanges", [])]
    return (trovati + [[], [], []])[:3]


def pubblica_snapshot_bloccante(forza=False):
    """Costruisce lo snapshot dai fogli e lo pubblica. NON SOLLEVA MAI.

    Restituisce {"stato", "byte", "avvisi", "errore"}; `stato`:
      "pubblicato"        snapshot (se cambiato o `forza`) e segnale scritti;
      "invariato"         impronta uguale all'ultima pubblicazione: scritto solo il segnale;
      "dati_illeggibili"  costruisci_snapshot ha sollevato: non si pubblica NIENTE;
      "errore"            Sheets, Football-Data o Cloudflare non hanno risposto.
    `errore` non e' None quando qualcosa e' andato storto, anche se lo snapshot e' passato
    ma il segnale no.

    Il segnale NON si scrive quando snapshot o dati non sono a posto (§4): vuol
    dire «ho verificato i fogli e lo snapshot e' allineato», e dirlo mentre non
    lo e' nasconderebbe il guasto. Lasciandolo invecchiare, il sito mostra da
    solo l'avviso «dati vecchi» dopo 2 ore: che e' esattamente la verita'.
    Va nell'ordine snapshot -> segnale: il sito riscarica lo snapshot quando il
    segnale annuncia un'impronta nuova, che quindi deve gia' esserci.
    """
    esito = {"stato": "errore", "byte": 0, "avvisi": [], "errore": None}
    try:
        adesso = datetime.now(pytz.UTC)
        classifica, cassa, giocate = leggi_fogli_per_snapshot()
        partite = partite_football_data(aggiorna=forza)
        pubblica_giornata_aperta(partite, adesso, forza)
        try:
            snapshot, esito["avvisi"] = costruisci_snapshot_con_avvisi(classifica, cassa, giocate, partite, adesso)
        except Exception as e:  # ValueError di norma: dati vuoti o illeggibili (§17.13)
            esito.update(stato="dati_illeggibili", errore=_errore_leggibile(e))
            logging.error("Snapshot non costruito, tengo quello precedente: %s", esito["errore"])
            return esito
        # I fogli letti non servono piu': meno memoria in giro (512 MB su Render).
        del classifica, cassa, giocate, partite

        impronta = impronta_snapshot(snapshot)
        if forza or impronta != _ultima_pubblicazione["impronta"]:
            corpo = json.dumps(snapshot, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            scrivi_kv("snapshot", corpo)
            esito["byte"] = len(corpo)
            _ultima_pubblicazione.update(impronta=impronta, generato_il=snapshot["generato_il"])
            esito["stato"] = "pubblicato"
            del corpo
        else:
            esito["stato"] = "invariato"

        # Il segnale riporta il generato_il dello snapshot GIA' pubblicato, che
        # se l'impronta e' uguale non e' quello appena costruito.
        segnale = costruisci_segnale({**snapshot, "generato_il": _ultima_pubblicazione["generato_il"]}, adesso)
        del snapshot
        try:
            scrivi_kv("segnale", json.dumps(segnale, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
        except Exception as e:
            esito["errore"] = "segnale non scritto: " + _errore_leggibile(e)
            logging.error("Pubblicazione: %s", esito["errore"])
        logging.info("Pubblicazione snapshot: %s (%d byte, %d avvisi)", esito["stato"], esito["byte"], len(esito["avvisi"]))
    except Exception as e:
        esito.update(stato="errore", errore=_errore_leggibile(e))
        logging.error("Pubblicazione snapshot non riuscita: %s", esito["errore"])
    finally:
        prima = memoria_mb()
        libera_memoria_al_sistema_operativo()
        logging.info("Pubblicazione snapshot: memoria %.0f MB -> %.0f MB dopo il rilascio", prima, memoria_mb())
    return esito


async def segnala_avvisi_snapshot(context, avvisi):
    """Manda agli admin gli avvisi di costruisci_snapshot, UNA volta.

    La deduplica sta nel foglio Stato (impronta dell'insieme di avvisi): lo
    stesso avviso non riparte ogni 15 minuti ne' a ogni riavvio. Quando gli
    avvisi spariscono la chiave si azzera, cosi' un problema che ritorna viene
    segnalato di nuovo. Se lo Stato non si legge o non si scrive il messaggio
    parte comunque: si perde la protezione dal doppio invio, non l'avviso.
    """
    global _avvisi_visti
    impronta = hashlib.sha256("\n".join(sorted(avvisi)).encode()).hexdigest()[:16] if avvisi else ""
    if impronta == _avvisi_visti:
        return
    # Anche lo Stato col client privato: stesso motivo di leggi_fogli_per_snapshot.
    # Se non si riesce a costruirlo NON si ripiega sul client globale: l'avviso
    # parte comunque (senza deduplica), che e' il compromesso gia' previsto.
    try:
        servizio = await asyncio.to_thread(nuovo_client_sheets, False)
    except Exception as e:
        logging.warning("Client Sheets per lo Stato non costruito (%s): avviso senza deduplica", _errore_leggibile(e))
        servizio = None
    try:
        salvata = "" if servizio is None else await asyncio.to_thread(leggi_stato, CHIAVE_AVVISI_SNAPSHOT, "", servizio)
        if impronta != salvata:
            if avvisi:
                righe = [f"- {escape_markdown(a)}" for a in avvisi[:MAX_AVVISI_NEL_MESSAGGIO]]
                if len(avvisi) > MAX_AVVISI_NEL_MESSAGGIO:
                    righe.append(f"... e altri {len(avvisi) - MAX_AVVISI_NEL_MESSAGGIO}")
                await avvisa_admin(context, f"⚠️ *Snapshot del sito: {len(avvisi)} avvisi*\n" + "\n".join(righe))
            if servizio is not None:
                try:
                    await asyncio.to_thread(scrivi_stato, CHIAVE_AVVISI_SNAPSHOT, impronta, servizio)
                except Exception as e:
                    logging.error("Non ho potuto salvare lo stato degli avvisi snapshot: %s", e)
    finally:
        if servizio is not None:
            servizio.close()
    _avvisi_visti = impronta


async def pubblica_snapshot(context, forza=False):
    """Pubblica e gestisce gli avvisi. Non solleva mai: restituisce l'esito."""
    global _fallimenti_consecutivi
    try:
        async with lock_pubblicazione():
            # Se un admin sta salvando una schedina si aspetta che finisca (si prende
            # e si rilascia subito il lock dei salvataggi: NON lo si tiene durante la
            # pubblicazione, che con Cloudflare giu' puo' durare un minuto e
            # bloccherebbe i salvataggi). Per il calcolo risultati non esiste un
            # flag: lo coprono gli orari del job (MINUTI_PUBBLICAZIONE) e il ritardo di
            # RITARDO_PUBBLICAZIONE_S dopo la scrittura.
            async with lock_salvataggio_schedina():
                pass
            esito = await asyncio.to_thread(pubblica_snapshot_bloccante, forza)
        if esito["stato"] == "dati_illeggibili":
            _fallimenti_consecutivi = 0
            await segnala_avvisi_snapshot(context, [f"Snapshot NON pubblicato, dati illeggibili: {esito['errore']}"])
        else:
            if esito["errore"] is None:
                _fallimenti_consecutivi = 0
            else:
                # Un blip isolato non merita un messaggio: il sito avvisa da solo
                # dopo 2 ore. Un guasto che dura (token scaduto...) si'.
                _fallimenti_consecutivi += 1
                if _fallimenti_consecutivi == FALLIMENTI_PER_AVVISO:
                    await avvisa_admin(
                        context,
                        f"⚠️ La pubblicazione dello snapshot e' fallita {FALLIMENTI_PER_AVVISO} volte di fila: "
                        f"{escape_markdown(esito['errore'])}\nIl sito nuovo mostra dati che invecchiano.")
            if esito["stato"] in ("pubblicato", "invariato"):
                await segnala_avvisi_snapshot(context, esito["avvisi"])
        return esito
    except Exception as e:
        logging.error("Pubblicazione snapshot: errore inatteso: %s", _errore_leggibile(e))
        return {"stato": "errore", "byte": 0, "avvisi": [], "errore": _errore_leggibile(e)}


async def task_pubblica_snapshot(context: ContextTypes.DEFAULT_TYPE):
    """Ogni 15 minuti. Di notte NON gira (pausa notturna): il bot dorme, e il
    sito non avvisa «dati vecchi» in quella fascia (schema §4)."""
    if not pubblicazione_attiva() or in_pausa_notturna(datetime.now(TZ_ROMA)):
        return
    await pubblica_snapshot(context)


async def task_pubblica_dopo_scrittura(context: ContextTypes.DEFAULT_TYPE):
    global _pubblicazione_programmata
    # Prima di pubblicare: una scrittura che arriva mentre si pubblica ne programma un'altra.
    _pubblicazione_programmata = False
    await pubblica_snapshot(context)


def programma_pubblicazione(context, ritardo=RITARDO_PUBBLICAZIONE_S):
    """Da chiamare DOPO una scrittura riuscita su Sheets che cambia dati visibili.

    Non pubblica subito: fra qualche secondo, e una sola volta anche se le
    scritture sono tre di fila. NON SOLLEVA MAI, e se la pubblicazione e'
    spenta non fa niente. Se la scrittura non porta mai qui (eccezione a meta'),
    ci pensa il controllo dei 15 minuti: l'impronta sara' cambiata.
    """
    global _pubblicazione_programmata
    try:
        if not pubblicazione_attiva() or _pubblicazione_programmata:
            return
        context.job_queue.run_once(task_pubblica_dopo_scrittura, ritardo)
        _pubblicazione_programmata = True
    except Exception as e:
        logging.warning("Pubblicazione dopo la scrittura non programmata: %s", e)


async def pubblica_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """Forza una pubblicazione (anche se l'impronta e' uguale, e con Football-Data
    riletto) e risponde a chi l'ha lanciata, con esito, dimensione e avvisi."""
    if not e_admin(update.effective_user.id): return
    chi = update.effective_user.id
    if not pubblicazione_attiva():
        mancanti = [n for n in VARIABILI_CLOUDFLARE if not os.environ.get(n, "").strip()]
        await avvisa_admin(context, "ℹ️ La pubblicazione non e' attiva: mancano le variabili d'ambiente "
                           + ", ".join(mancanti) + ".", destinatari=chi, parse_mode=None)
        return
    await update.message.reply_text("⏳ Pubblico lo snapshot...")
    esito = await pubblica_snapshot(context, forza=True)
    if esito["stato"] == "pubblicato":
        testo = f"✅ Snapshot pubblicato: {esito['byte'] / 1024:.1f} KB."
        if esito["errore"]:
            testo += f"\n⚠️ {esito['errore']}"
    else:
        testo = f"❌ Snapshot non pubblicato ({esito['stato']}): {esito['errore']}"
    if esito["avvisi"]:
        testo += f"\n\nAvvisi ({len(esito['avvisi'])}):\n" + "\n".join(f"- {a}" for a in esito["avvisi"][:MAX_AVVISI_NEL_MESSAGGIO])
        if len(esito["avvisi"]) > MAX_AVVISI_NEL_MESSAGGIO:
            testo += f"\n... e altri {len(esito['avvisi']) - MAX_AVVISI_NEL_MESSAGGIO}"
    await avvisa_admin(context, testo, destinatari=chi, parse_mode=None)

# ==========================================
# SCHEDINE DAL SITO (prova dal 31/10/2026, docs/ANALISI-SCHEDINE-SEGRETE.md)
# ==========================================
# Il giocatore compone la schedina sulla scheda «Gioca» del sito; il Worker la
# tiene segreta in KV fino alla scadenza. Il bot fa due cose sole:
# 1. pubblica in KV la giornata aperta (partite, orari, scadenza, giocatori),
#    che il Worker usa per controllare scadenza e composizione;
# 2. crea le password dei giocatori (/password NOME).
# In prova i punti si calcolano ancora dalle foto: il bot non legge le schedine del sito.

MINUTI_PROMEMORIA_PRIMA = 30   # il promemoria parte 30 minuti prima della prima partita della giornata
MINUTI_SCADENZA_SCHEDINA = 5   # regolamento: bolletta 5 minuti prima della prima partita
# Parole corte, senza accenti e senza doppie ambigue: si dettano a voce e si scrivono dal telefono.
PAROLE_PASSWORD = (
    "ape", "arco", "baia", "bosco", "cane", "capra", "cielo", "cigno", "corvo", "duna",
    "faro", "fiume", "foca", "gatto", "gufo", "isola", "lago", "lama", "lepre", "lince",
    "luna", "lupo", "mare", "melo", "monte", "mora", "neve", "noce", "nube", "oca",
    "onda", "orso", "pera", "pino", "porto", "prato", "rana", "riva", "rosa", "sole",
    "tigre", "topo", "torre", "trota", "vela", "vento", "volpe", "zebra",
)
_ultima_giornata_aperta = {"corpo": None}


def _partite_per_giornata(partite):
    per_giornata = {}
    for m in partite:
        if m.get("matchday"):
            per_giornata.setdefault(m["matchday"], []).append(m)
    return per_giornata


def scadenze_schedine(partite):
    """{giornata: scadenza UTC} = prima partita di TUTTA la giornata meno 5 minuti.
    Le giornate senza nessun orario noto non compaiono."""
    scadenze = {}
    for numero, lista in _partite_per_giornata(partite).items():
        orari = [o for o in (leggi_orario_utc(m.get("utcDate")) for m in lista) if o]
        if orari:
            scadenze[numero] = min(orari) - timedelta(minutes=MINUTI_SCADENZA_SCHEDINA)
    return scadenze


def orario_promemoria_giornata(partite, giornata):
    """Quando mandare il promemoria: 30 minuti prima della prima partita di TUTTA la
    giornata (la scadenza e' 5 minuti prima). None se la giornata non ha orari."""
    scadenza = scadenze_schedine(partite).get(giornata)
    if scadenza is None:
        return None
    return scadenza + timedelta(minutes=MINUTI_SCADENZA_SCHEDINA - MINUTI_PROMEMORIA_PRIMA)


def giornata_aperta(partite, adesso, giocatori=None, gia_chiusa=0):
    """La prima giornata la cui scadenza (prima partita meno 5 minuti) e' ancora
    futura, con le sue partite in ordine d'orario. None a stagione finita.

    La scadenza si calcola su TUTTE le partite della giornata: un recupero di
    una giornata vecchia, che cade nel futuro, non la fa sembrare aperta perche'
    le altre sue partite sono gia' nel passato. Una partita senza orario non
    conta per la scadenza ma resta nella schedina (va pronosticata comunque)."""
    per_giornata = _partite_per_giornata(partite)
    for numero, scadenza in sorted(scadenze_schedine(partite).items()):
        # gia_chiusa: le sue schedine sono nel foglio e sul sito. Se la prima partita
        # viene rinviata la scadenza si sposta avanti, ma riaprire la giornata farebbe
        # copiare le schedine ormai visibili (verifica del 05/11/2026, problema 9).
        if scadenza <= adesso or numero <= gia_chiusa:
            continue
        lista = sorted(per_giornata[numero], key=lambda m: m.get("utcDate") or "9999")
        nome = lambda squadra: squadra.get("shortName") or squadra.get("name") or "?"
        return {
            "giornata": numero,
            "scadenza_il": scadenza.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "partite": [{"id": m["id"], "casa": nome(m.get("homeTeam") or {}), "ospite": nome(m.get("awayTeam") or {}),
                         "inizio_il": m.get("utcDate")} for m in lista],
            "giocatori": [g.upper() for g in (giocatori or GIOCATORI)],
        }
    return None


def pubblica_giornata_aperta(partite, adesso, forza=False):
    """Scrive in KV la giornata aperta se e' cambiata. NON SOLLEVA MAI: come lo
    snapshot, la pubblicazione non deve far fallire nient'altro."""
    try:
        # ponytail: il ricordo e' quello in RAM dell'importazione, riletto dal foglio Stato al
        # primo giro dopo l'avvio (3 minuti): un rinvio proprio in quei minuti non e' coperto.
        aperta = giornata_aperta(partite, adesso, gia_chiusa=_ultima_importazione["giornata"] or 0)
        if aperta is None:
            return
        corpo = json.dumps(aperta, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if forza or corpo != _ultima_giornata_aperta["corpo"]:
            scrivi_kv("giornata_aperta", corpo)
            _ultima_giornata_aperta["corpo"] = corpo
            logging.info("Giornata aperta pubblicata: G%s, scadenza %s", aperta["giornata"], aperta["scadenza_il"])
    except Exception as e:
        logging.error("Giornata aperta non pubblicata: %s", _errore_leggibile(e))


def genera_password():
    """Tipo «tigre-lago-pino-42»: ~10 milioni di combinazioni. Con due parole sole (~200.000)
    il blocco dei tentativi, che conta per nome e IP, si aggirava cambiando indirizzo (verifica
    di conformita' del 31/10/2026, problema 7)."""
    parole = "-".join(secrets.choice(PAROLE_PASSWORD) for _ in range(3))
    return f"{parole}-{secrets.randbelow(90) + 10}"


def impronta_password(sale, password):
    """La stessa di improntaPassword in frontend/worker/schedina.ts: SHA-256 di sale + password."""
    return hashlib.sha256((sale + password).encode("utf-8")).hexdigest()


async def password_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """/password NOME: nuova password per la scheda «Gioca» del sito. La vecchia
    smette di valere. La password arriva solo a chi l'ha chiesta; gli altri admin
    vedono che e' stata cambiata, non la password."""
    if not e_admin(update.effective_user.id): return
    chi = update.effective_user.id
    nome = (context.args[0] if context.args else "").strip().lower()
    if nome not in GIOCATORI:
        await avvisa_admin(context, "Uso: /password NOME\nGiocatori: " + ", ".join(g.upper() for g in GIOCATORI),
                           destinatari=chi, parse_mode=None)
        return
    if not pubblicazione_attiva():
        await avvisa_admin(context, "ℹ️ Il collegamento con il sito non e' attivo (mancano le variabili Cloudflare).",
                           destinatari=chi, parse_mode=None)
        return
    password, sale = genera_password(), secrets.token_hex(16)
    corpo = json.dumps({"sale": sale, "impronta": impronta_password(sale, password),
                        "creata_il": datetime.now(pytz.UTC).strftime("%Y-%m-%dT%H:%M:%SZ")}).encode("utf-8")
    try:
        await asyncio.to_thread(scrivi_kv, f"password_{nome.upper()}", corpo)
    except Exception as e:
        logging.error("Password di %s non salvata: %s", nome.upper(), _errore_leggibile(e))
        await avvisa_admin(context, f"❌ Password di {nome.upper()} non salvata, riprova fra poco.",
                           destinatari=chi, parse_mode=None)
        return
    await avvisa_admin(context, f"🔑 Nuova password di {nome.upper()}:\n\n{password}\n\n"
                       "Girala al giocatore in privato. Funziona dopo circa un minuto e NON scade: "
                       "resta valida finche' non ne crei una nuova. Quella di prima non vale piu'.",
                       destinatari=chi, parse_mode=None)
    await traccia_azione(update, context, f"ha creato una nuova password per {nome.upper()}")


# ------------------------------------------
# /correggi: gli admin correggono una schedina del sito DOPO la scadenza
# ------------------------------------------
# Regola dell'utente (31/10/2026): se schedina del sito e bolletta non
# coincidono vale la bolletta; gli errori di inserimento li corregge un admin.
# Prima della scadenza la schedina e' segreta anche per gli admin, quindi qui
# non si legge ne' si corregge niente di una giornata ancora aperta.
DURATA_CONSEGNA_S = 60 * 24 * 3600   # come DURATA_CONSEGNA_S in frontend/worker/index.ts
_COMBO_FISSE = ("1", "X", "2")
_COMBO_VARIABILI = ("OVER_2.5", "UNDER_2.5", "GOAL", "NOGOAL")

ISTRUZIONI_CORREGGI = (
    "Correzioni delle schedine del sito (solo dopo la scadenza):\n"
    "/correggi NOME  -> mostra la schedina, righe numerate\n"
    "/correggi NOME vincita 150,50  -> cambia la vincita potenziale\n"
    "/correggi NOME 3 quota 1,85  -> scrive la quota esatta della riga 3 (la stella si accende da sola da 3,50 in su; "
    "vale anche dopo che la schedina e' entrata nel foglio Google)\n"
    "/correggi NOME 3 quota  -> accende/spegne la stella quota >= 3,50 della riga 3 (solo se la riga non ha la quota esatta)\n"
    "/correggi NOME 3 X  -> cambia il pronostico della riga 3 (1, X, 2, 1X, X2, 12, Over, Under, GG, NG, Pari, Dispari, 1+Over...)\n"
    "Vale l'ultima giornata chiusa; per un'altra aggiungi G10 dopo il nome."
)


def pronostico_da_admin(testo):
    """Pronostico scritto dall'admin -> forma normalizzata, o None se non e' valido.
    Stesse regole della scheda Gioca: la Combo e' 1X2 + Over/Under o Goal/NoGoal."""
    t = re.sub(r"\b(OVER|UNDER)\b(?!\s*[0-9])", r"\1 2.5", str(testo).upper())
    p = normalizza_pronostico(t)
    if "+" in p:
        parti = p.split("+")
        ok = len(parti) == 2 and parti[0] in _COMBO_FISSE and parti[1] in _COMBO_VARIABILI
        return p if ok else None
    return p if p in _CATEGORIA_PER_PRONOSTICO else None


SOGLIA_QUOTA_ALTA = 3.50  # regolamento: da 3,50 in su i punti raddoppiano (calcola_punteggio_partita)


def _quota_esatta(q):
    return isinstance(q, (int, float)) and not isinstance(q, bool) and q > 0


def quota_da_admin(testo):
    """Quota scritta dall'admin («1,85», «1.85», «12») -> float a 2 decimali, o None.
    Formato italiano letto con estrai_numero (mai float(x.replace(',', '.'))).
    Una quota vera sta fra 1,01 e 1000: fuori e' un errore di battitura."""
    if not re.fullmatch(r"\s*\d{1,4}(?:[.,]\d{1,2})?\s*", str(testo)):
        return None
    valore = round(estrai_numero(testo), 2)
    return valore if 1.01 <= valore <= 1000 else None


def riga_prima_stella(quota_prima, consegna, indice):
    """La riga aveva solo la stella (consegna fatta prima che il sito chiedesse la quota)?"""
    if _quota_esatta(quota_prima):
        return False
    righe = consegna.get("righe", [])
    return 1 <= indice <= len(righe) and bool(righe[indice - 1].get("quota_alta"))


def e_correzione_quota_esatta(argomenti):
    """«3 quota 1,85»: l'unica correzione ammessa anche dopo l'importazione nel foglio."""
    return len(argomenti) >= 3 and argomenti[0].isdigit() and argomenti[1].lower() == "quota"


def riga_foglio_della_partita(righe_giocate, giocatore, giornata, partita_id, partite_giornata):
    """Numero di riga del foglio (1 = intestazione) della riga di quel giocatore, in quella
    giornata, per QUELLA partita. La partita si riconosce solo con abbina_partita; se le righe
    trovate non sono esattamente una solleva ValueError: mai scrivere su una riga indovinata."""
    trovate = []
    for numero in righe_schedina_esistente(righe_giocate, giocatore, giornata):
        riga = righe_giocate[numero - 1]
        partita = abbina_partita(riga[2] if len(riga) > 2 else "", partite_giornata)
        if partita and partita.get("id") == partita_id:
            trovate.append(numero)
    if len(trovate) != 1:
        raise ValueError(f"nel foglio trovo {len(trovate)} righe di {str(giocatore).upper()} per questa partita "
                         "(ne serve esattamente una): correggi la quota direttamente nel foglio Giocate")
    return trovate[0]


def applica_correzione(consegna, argomenti):
    """Applica UNA correzione a una schedina (dict come salvato dal Worker) e
    restituisce (nuova schedina, descrizione). Solleva ValueError con un messaggio
    leggibile se la correzione non e' valida: mai indovinare."""
    nuova = json.loads(json.dumps(consegna))
    if len(argomenti) >= 2 and argomenti[0].lower() == "vincita":
        valore = estrai_numero(" ".join(argomenti[1:]))
        if not valore or valore <= 0:
            raise ValueError("Vincita non valida: scrivi per esempio /correggi NOME vincita 150,50")
        prima = nuova.get("vincita")
        nuova["vincita"] = round(valore, 2)
        return nuova, f"vincita {formatta_euro_kv(prima)} -> {formatta_euro_kv(nuova['vincita'])}"
    if len(argomenti) >= 2 and argomenti[0].isdigit():
        righe = nuova.get("righe", [])
        indice = int(argomenti[0])
        if not 1 <= indice <= len(righe):
            raise ValueError(f"Riga {indice} inesistente: le righe vanno da 1 a {len(righe)}.")
        riga = righe[indice - 1]
        if argomenti[1].lower() == "quota" and len(argomenti) >= 3:
            valore = quota_da_admin(" ".join(argomenti[2:]))
            if valore is None:
                raise ValueError("Quota non valida: scrivi per esempio /correggi NOME 3 quota 1,85 (fra 1,01 e 1000)")
            prima = riga.get("quota")
            riga["quota"] = valore
            riga["quota_alta"] = valore >= SOGLIA_QUOTA_ALTA
            testo_prima = quota_per_foglio({"quota": prima}) or ("3,50 (solo stella)" if riga_prima_stella(prima, consegna, indice) else "nessuna")
            return nuova, f"riga {indice} ({riga.get('partita', '?')}): quota {testo_prima} -> {quota_per_foglio(riga)}"
        if argomenti[1].lower() in ("quota", "stella", "3.50", "3,50"):
            if _quota_esatta(riga.get("quota")):
                raise ValueError(f"La riga {indice} ha la quota esatta {quota_per_foglio(riga)}: la stella la decide lei. "
                                 f"Per cambiarla scrivi /correggi NOME {indice} quota <nuova quota>")
            riga["quota_alta"] = not riga.get("quota_alta")
            stato = "accesa" if riga["quota_alta"] else "spenta"
            return nuova, f"riga {indice} ({riga.get('partita', '?')}): stella quota >= 3,50 {stato}"
        pronostico = pronostico_da_admin(" ".join(argomenti[1:]))
        if pronostico is None:
            raise ValueError(f"Pronostico non riconosciuto: {' '.join(argomenti[1:])}")
        prima = riga.get("pronostico")
        riga["pronostico"] = pronostico
        return nuova, f"riga {indice} ({riga.get('partita', '?')}): {prima} -> {pronostico}"
    raise ValueError(ISTRUZIONI_CORREGGI)


def formatta_euro_kv(valore):
    try:
        return f"{float(valore):,.2f} EUR".replace(",", "X").replace(".", ",").replace("X", ".")
    except (TypeError, ValueError):
        return "?"


def testo_consegna(consegna):
    """La schedina con le righe numerate, testo semplice (va inviata senza parse_mode:
    i pronostici contengono underscore)."""
    def quota(r):
        q = r.get("quota")
        testo = f" @ {formatta_euro_kv(q).replace(' EUR', '')}" if isinstance(q, (int, float)) and not isinstance(q, bool) else ""
        return testo + (" *" if r.get("quota_alta") else "")
    righe = [f"{i}. {r.get('partita', '?')}: {r.get('pronostico', '?')}{quota(r)}"
             for i, r in enumerate(consegna.get("righe", []), start=1)]
    conteggi = {c: 0 for c in LIMITI_SCHEDINA}
    for r in consegna.get("righe", []):
        categoria = categoria_da_pronostico(r.get("pronostico", ""))
        if categoria in conteggi:
            conteggi[categoria] += 1
    sbagliati = [f"{c} {conteggi[c]}/{n}" for c, n in LIMITI_SCHEDINA.items() if conteggi[c] != n]
    testo = (f"{consegna.get('giocatore', '?')} - Giornata {consegna.get('giornata', '?')}\n"
             + "\n".join(righe)
             + f"\nVincita potenziale: {formatta_euro_kv(consegna.get('vincita'))}"
             + "\n(* = quota >= 3,50)")
    if sbagliati:
        testo += "\nAttenzione, composizione diversa dal regolamento: " + ", ".join(sbagliati)
    for c in consegna.get("correzioni", [])[-3:]:
        testo += f"\nCorretta da {c.get('da', '?')}: {c.get('cosa', '?')}"
    return testo


async def correggi_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not e_admin(update.effective_user.id): return
    chi = update.effective_user.id
    await esegui_correggi(update, context, list(context.args or []),
                          lambda testo: avvisa_admin(context, testo, destinatari=chi, parse_mode=None))


async def esegui_correggi(update, context, argomenti, rispondi):
    """Il cuore di /correggi, UNICO per il comando Telegram e per la pagina admin del sito:
    stesse regole, stessa scrittura nel foglio, stesso avviso agli altri admin, stesso
    ricalcolo. `rispondi(testo)` e' una coroutine che porta il testo a chi ha chiesto.
    Restituisce la schedina corretta (dict), o None se non e' stato corretto niente."""
    argomenti = list(argomenti)
    if not argomenti or argomenti[0].lower() not in GIOCATORI:
        await rispondi(ISTRUZIONI_CORREGGI + "\n\nGiocatori: " + ", ".join(g.upper() for g in GIOCATORI))
        return
    nome = argomenti.pop(0).upper()
    giornata = None
    if argomenti and re.fullmatch(r"[Gg]\d{1,2}", argomenti[0]):
        giornata = int(argomenti.pop(0)[1:])
    if not pubblicazione_attiva():
        await rispondi("ℹ️ Il collegamento con il sito non e' attivo (mancano le variabili Cloudflare).")
        return
    try:
        scadenze = scadenze_schedine(await asyncio.to_thread(partite_football_data))
    except Exception as e:
        await rispondi(f"❌ Non riesco a leggere il calendario da Football-Data: {_errore_leggibile(e)}")
        return
    adesso = datetime.now(pytz.UTC)
    chiuse = [g for g, s in scadenze.items() if s <= adesso]
    if giornata is None:
        if not chiuse:
            await rispondi("Nessuna giornata chiusa.")
            return
        giornata = max(chiuse)
    elif giornata not in chiuse:
        await rispondi(f"🔒 La Giornata {giornata} non e' ancora chiusa: le schedine restano segrete fino alla scadenza.")
        return
    chiave = f"consegna_G{giornata}_{nome}"
    try:
        grezza = await asyncio.to_thread(leggi_kv, chiave)
    except Exception as e:
        await rispondi(f"❌ Non riesco a leggere la schedina: {_errore_leggibile(e)}")
        return
    if grezza is None:
        await rispondi(f"Nessuna schedina dal sito per {nome} in Giornata {giornata}.")
        return
    consegna = json.loads(grezza)
    if not argomenti:
        await rispondi(testo_consegna(consegna) + "\n\n" + ISTRUZIONI_CORREGGI)
        return
    # Dopo l'importazione i punti si calcolano dal foglio: correggere solo la copia
    # del sito non cambierebbe niente, e farebbe credere il contrario.
    try:
        righe_foglio = righe_schedina_esistente(await asyncio.to_thread(leggi_giocate_foglio), nome, giornata)
    except Exception as e:
        await rispondi(f"❌ Non riesco a controllare il foglio Google, riprova fra poco: {_errore_leggibile(e)}")
        return
    if righe_foglio and not e_correzione_quota_esatta(argomenti):
        await rispondi(f"ℹ️ La schedina di {nome} della Giornata {giornata} e' gia' nel foglio Google "
                       f"(Giocate, righe {righe_foglio[0]}-{righe_foglio[-1]}): i punti si calcolano da li', "
                       "quindi correggila direttamente nel foglio. Dal bot si puo' ancora cambiare la quota esatta: "
                       f"/correggi {nome} G{giornata} <riga> quota <quota>")
        return
    try:
        nuova, descrizione = applica_correzione(consegna, argomenti)
    except ValueError as e:
        await rispondi(f"⚠️ {e}")
        return
    if righe_foglio:
        # Gia' nel foglio: i punti si calcolano da li', quindi la quota va PRIMA nel foglio
        # (dentro il lock dei salvataggi, rileggendo il foglio subito prima di scrivere),
        # poi nella copia del sito, poi si ricalcola la giornata.
        riga = nuova["righe"][int(argomenti[0]) - 1]
        try:
            partite_giornata = [m for m in await asyncio.to_thread(partite_football_data)
                                if m.get("matchday") == giornata]
            async with lock_salvataggio_schedina():
                numero = riga_foglio_della_partita(await asyncio.to_thread(leggi_giocate_foglio), nome, giornata,
                                                   riga.get("partita_id"), partite_giornata)
                await asyncio.to_thread(scrivi_quota_nel_foglio, numero, quota_per_foglio(riga))
        except ValueError as e:
            await rispondi(f"⚠️ Quota NON cambiata: {e}")
            return
        except Exception as e:
            await rispondi(f"❌ Quota NON cambiata, il foglio Google non risponde: {_errore_leggibile(e)}")
            return
        descrizione += f" (foglio Giocate, riga {numero})"
    nuova.setdefault("correzioni", []).append({
        "il": adesso.strftime("%Y-%m-%dT%H:%M:%SZ"), "da": nome_attore(update), "cosa": descrizione})
    corpo = json.dumps(nuova, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    try:
        await asyncio.to_thread(scrivi_kv, chiave, corpo, DURATA_CONSEGNA_S)
    except Exception as e:
        if not righe_foglio:
            await rispondi(f"❌ Correzione non salvata, riprova fra poco: {_errore_leggibile(e)}")
            return
        # Il foglio (da cui si calcolano i punti) e' gia' corretto: lo si dice, e si ricalcola lo stesso.
        await rispondi(f"⚠️ Quota scritta nel foglio Giocate, ma la copia sul sito non si e' aggiornata "
                       f"({_errore_leggibile(e)}): i punti sono giusti, il sito mostra ancora la quota vecchia.")
    else:
        await rispondi(f"✅ Corretto: {descrizione}\n(sul sito entro qualche minuto)\n\n" + testo_consegna(nuova))
    await traccia_azione(update, context, f"ha corretto la schedina dal sito di {escape_markdown(nome)} "
                                          f"(Giornata {giornata}): {escape_markdown(descrizione)}")
    if righe_foglio:
        # La quota decide i punti doppi: si ricalcola subito, come dopo un risultato manuale.
        try:
            await asyncio.to_thread(esegui_calcolo_risultati, giornata)
            programma_pubblicazione(context)
            await rispondi(f"🔄 Punti della Giornata {giornata} ricalcolati con la nuova quota.")
        except Exception as e:
            await rispondi(f"⚠️ Quota scritta nel foglio, ma il ricalcolo non e' partito ({_errore_leggibile(e)}): "
                           "rilancialo da Aggiorna Risultati.")
    return nuova


# ------------------------------------------
# Pagina admin del sito (#admin): link personale da /admin, correzioni applicate QUI
# ------------------------------------------
# Il sito non scrive mai su Sheets (regola del progetto): la pagina manda la correzione
# al Worker, il Worker la passa a questo bot (/admin/correggi) e il bot la applica con
# esegui_correggi, cioe' con lo STESSO codice di /correggi. Nessun segreto condiviso da
# custodire: il link contiene un codice casuale (192 bit) che vale 12 ore, e in KV ne sta
# solo l'impronta SHA-256 con chi l'ha chiesto. Un admin tolto da ADMIN_IDS perde
# l'accesso subito, anche con un link ancora valido.
URL_SITO = "https://toto-amici.totoamici.workers.dev"
DURATA_SESSIONE_ADMIN_S = 12 * 3600
ATTESA_CORREZIONE_WEB_S = 120
_RE_CODICE_ADMIN = re.compile(r"[A-Za-z0-9_-]{30,64}")
_bot_attivo = {"app": None, "loop": None}   # impostati da post_init: il loop su cui gira il bot


# Freno ai codici sconosciuti: gli indirizzi /admin/* del bot sono pubblici (onrender.com)
# e ogni codice inventato costa una lettura KV. Conteggio GLOBALE e in memoria, non per IP:
# le richieste vere arrivano tutte dallo stesso Worker. Durante un flood anche gli admin
# aspettano un minuto, ed e' accettabile (verifica di conformita' del 07/11/2026, problema 25).
MAX_CODICI_SCONOSCIUTI_MINUTO = 20
_codici_sconosciuti = []   # istanti (time.monotonic) degli ultimi codici non validi
_lock_codici = threading.Lock()


def troppi_codici_sconosciuti(adesso=None):
    adesso = time.monotonic() if adesso is None else adesso
    with _lock_codici:
        _codici_sconosciuti[:] = [t for t in _codici_sconosciuti if adesso - t < 60]
        return len(_codici_sconosciuti) >= MAX_CODICI_SCONOSCIUTI_MINUTO


def segna_codice_sconosciuto(adesso=None):
    with _lock_codici:
        _codici_sconosciuti.append(time.monotonic() if adesso is None else adesso)


def chiave_sessione_admin(codice):
    return "admin_sessione_" + hashlib.sha256(str(codice).encode("utf-8")).hexdigest()


def sessione_admin(intestazione_authorization):
    """{"id", "nome"} dell'admin a cui appartiene il codice «Bearer ...», o None.
    None anche se il codice e' scaduto, malformato o se quell'admin non e' piu' admin."""
    m = re.fullmatch(r"Bearer (" + _RE_CODICE_ADMIN.pattern + r")", str(intestazione_authorization or "").strip())
    if not m:
        return None
    grezza = leggi_kv(chiave_sessione_admin(m.group(1)))
    if not grezza:
        segna_codice_sconosciuto()
        return None
    try:
        dati = json.loads(grezza)
        if not isinstance(dati, dict) or not e_admin(int(dati.get("id"))):
            return None
        return {"id": int(dati["id"]), "nome": str(dati.get("nome") or "Admin")}
    except (ValueError, TypeError):
        return None


async def admin_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not e_admin(update.effective_user.id): return
    chi = update.effective_user.id
    rispondi = lambda testo: avvisa_admin(context, testo, destinatari=chi, parse_mode=None)
    if not pubblicazione_attiva():
        await rispondi("ℹ️ Il collegamento con il sito non e' attivo (mancano le variabili Cloudflare).")
        return
    codice = secrets.token_urlsafe(24)
    dati = {"id": chi, "nome": nome_attore(update), "creata_il": datetime.now(pytz.UTC).strftime("%Y-%m-%dT%H:%M:%SZ")}
    try:
        await asyncio.to_thread(scrivi_kv, chiave_sessione_admin(codice),
                                json.dumps(dati, ensure_ascii=False).encode("utf-8"), DURATA_SESSIONE_ADMIN_S)
    except Exception as e:
        await rispondi(f"❌ Non riesco a preparare il link, riprova fra poco: {_errore_leggibile(e)}")
        return
    await rispondi("🔐 La tua pagina admin (vale 12 ore, e' solo tua: non inoltrarla):\n"
                   f"{URL_SITO}/#admin={codice}\n\n"
                   "Da li' correggi le schedine del sito (quota esatta, pronostico, vincita) con le stesse "
                   "regole di /correggi. Per un link nuovo riscrivi /admin.")


def _finto_update_web(sessione):
    """Un «update» minimo per esegui_correggi/traccia_azione: chi ha agito, dal sito."""
    utente = SimpleNamespace(id=sessione["id"], full_name=f"{sessione['nome']} (dal sito)",
                             first_name=sessione["nome"])
    return SimpleNamespace(effective_user=utente)


def correzione_dal_sito(sessione, dati):
    """Applica una correzione arrivata dalla pagina admin. Gira nel thread di Flask: il
    lavoro vero va sul loop del bot (lock dei salvataggi, invio dei messaggi), e qui si
    aspetta il risultato. Restituisce (stato_http, corpo_json)."""
    app, loop = _bot_attivo["app"], _bot_attivo["loop"]
    if app is None or loop is None:
        return 503, {"errore": "Il bot si sta avviando: riprova fra un minuto."}
    giocatore = str(dati.get("giocatore", "")).strip()
    giornata = dati.get("giornata")
    argomenti = dati.get("argomenti")
    if (giocatore.lower() not in GIOCATORI or not isinstance(giornata, int) or not 1 <= giornata <= 38
            or not isinstance(argomenti, list) or not 1 <= len(argomenti) <= 4
            or not all(isinstance(a, str) and 0 < len(a) <= 30 and not a.isspace() for a in argomenti)):
        return 400, {"errore": "Correzione non valida."}
    messaggi = []

    async def raccogli(testo):
        messaggi.append(str(testo))
    contesto = SimpleNamespace(bot=app.bot, job_queue=app.job_queue, application=app, user_data={})
    lavoro = esegui_correggi(_finto_update_web(sessione), contesto, [giocatore, f"G{giornata}"] + argomenti, raccogli)
    try:
        nuova = asyncio.run_coroutine_threadsafe(lavoro, loop).result(timeout=ATTESA_CORREZIONE_WEB_S)
    except Exception as e:
        logging.error("Correzione dal sito non riuscita: %s", e)
        return 500, {"errore": "La correzione non e' andata a buon fine: riprova, o usa /correggi dal bot.",
                     "messaggi": messaggi}
    return 200, {"corretta": nuova is not None, "messaggi": messaggi, "consegna": nuova}


@app_web.route("/admin/chi-sono", methods=["POST"])
def web_admin_chi_sono():
    if troppi_codici_sconosciuti():
        return jsonify(errore="Troppi tentativi con link non validi: riprova fra un minuto."), 429
    try:
        sessione = sessione_admin(richiesta_web.headers.get("Authorization"))
    except Exception as e:
        logging.warning("Pagina admin: sessione non verificabile (%s)", e)
        return jsonify(errore="Non riesco a verificare il link: riprova fra poco."), 503
    if sessione is None:
        return jsonify(errore="Link non valido o scaduto: scrivi /admin al bot per averne uno nuovo."), 401
    return jsonify(nome=sessione["nome"])


@app_web.route("/admin/correggi", methods=["POST"])
def web_admin_correggi():
    if troppi_codici_sconosciuti():
        return jsonify(errore="Troppi tentativi con link non validi: riprova fra un minuto."), 429
    try:
        sessione = sessione_admin(richiesta_web.headers.get("Authorization"))
    except Exception as e:
        logging.warning("Pagina admin: sessione non verificabile (%s)", e)
        return jsonify(errore="Non riesco a verificare il link: riprova fra poco."), 503
    if sessione is None:
        return jsonify(errore="Link non valido o scaduto: scrivi /admin al bot per averne uno nuovo."), 401
    dati = richiesta_web.get_json(silent=True)
    if not isinstance(dati, dict):
        return jsonify(errore="Correzione non valida."), 400
    stato, corpo = correzione_dal_sito(sessione, dati)
    return jsonify(corpo), stato


# ------------------------------------------
# /schedine: gli admin vedono TUTTE le schedine dal sito, anche a giornata aperta
# ------------------------------------------
# Richiesta dei giocatori (05/11/2026): un admin controlla che i caricamenti
# siano a posto prima della scadenza. E' il rischio gia' accettato nell'analisi
# (gli admin possono leggere il deposito): lo tiene sotto controllo l'avviso
# agli altri admin quando si guarda una giornata ancora aperta.
LIMITE_TESTO_TELEGRAM = 4000   # Telegram rifiuta oltre 4096 caratteri


def blocchi_messaggio(parti, limite=LIMITE_TESTO_TELEGRAM):
    """Unisce i pezzi in messaggi che stanno sotto il limite, senza spezzare un pezzo."""
    blocchi, corrente = [], ""
    for p in parti:
        if corrente and len(corrente) + 2 + len(p) > limite:
            blocchi.append(corrente)
            corrente = ""
        corrente = f"{corrente}\n\n{p}" if corrente else p
    return blocchi + ([corrente] if corrente else [])


def consegne_della_giornata(giornata):
    """{NOME: consegna} delle schedine del sito per quella giornata (una lettura KV per giocatore)."""
    trovate = {}
    for g in GIOCATORI:
        grezza = leggi_kv(f"consegna_G{giornata}_{g.upper()}")
        if grezza is not None:
            trovate[g.upper()] = json.loads(grezza)
    return trovate


def scrivi_quota_nel_foglio(numero_riga, quota_testo):
    """Scrive SOLO la cella Quota (colonna F) di una riga di Giocate, come la scrive
    l'importazione («1,85», USER_ENTERED). Il numero di riga va trovato subito prima,
    dentro lock_salvataggio_schedina, con riga_foglio_della_partita."""
    connetti_sheets().spreadsheets().values().update(
        spreadsheetId=SPREADSHEET_ID, range=f"Giocate!F{int(numero_riga)}",
        valueInputOption="USER_ENTERED", body={"values": [[quota_testo]]}
    ).execute(num_retries=3)


def leggi_giocate_foglio():
    """Righe di Giocate!A:H (1 = intestazione), per i controlli «e' gia' nel foglio?»."""
    return connetti_sheets().spreadsheets().values().get(
        spreadsheetId=SPREADSHEET_ID, range="Giocate!A:H"
    ).execute(num_retries=3).get("values", [])


async def schedine_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not e_admin(update.effective_user.id): return
    chi = update.effective_user.id
    rispondi = lambda testo: avvisa_admin(context, testo, destinatari=chi, parse_mode=None)
    argomenti = list(context.args or [])
    giornata = int(argomenti[0][1:]) if argomenti and re.fullmatch(r"[Gg]\d{1,2}", argomenti[0]) else None
    if not pubblicazione_attiva():
        await rispondi("ℹ️ Il collegamento con il sito non e' attivo (mancano le variabili Cloudflare).")
        return
    try:
        partite = await asyncio.to_thread(partite_football_data)
    except Exception as e:
        await rispondi(f"❌ Non riesco a leggere il calendario da Football-Data: {_errore_leggibile(e)}")
        return
    adesso = datetime.now(pytz.UTC)
    scadenze = scadenze_schedine(partite)
    if giornata is None:
        aperta = giornata_aperta(partite, adesso)
        chiuse = [g for g, s in scadenze.items() if s <= adesso]
        giornata = aperta["giornata"] if aperta else (max(chiuse) if chiuse else None)
        if giornata is None:
            await rispondi("Nessuna giornata da mostrare. Uso: /schedine oppure /schedine G10")
            return
    ancora_aperta = giornata in scadenze and scadenze[giornata] > adesso

    try:
        consegne = await asyncio.to_thread(consegne_della_giornata, giornata)
    except Exception as e:
        await rispondi(f"❌ Non riesco a leggere le schedine: {_errore_leggibile(e)}")
        return
    try:
        foglio = await asyncio.to_thread(leggi_giocate_foglio)
        nel_foglio = {g.upper() for g in GIOCATORI if righe_schedina_esistente(foglio, g, giornata)}
    except Exception as e:
        # Il controllo sul foglio e' un di piu': le schedine si mostrano lo stesso.
        logging.warning("/schedine: Giocate non leggibile: %s", e)
        nel_foglio = None

    mancano = [g.upper() for g in GIOCATORI if g.upper() not in consegne]
    stato = "APERTA: i giocatori possono ancora correggerle" if ancora_aperta else "chiusa"
    intestazione = f"📋 Schedine dal sito - Giornata {giornata} ({stato})\nConsegnate: {len(consegne)} su {len(GIOCATORI)}"
    if mancano:
        intestazione += "\nMancano sul sito: " + ", ".join(mancano)
    if nel_foglio is None:
        intestazione += "\nFoglio Google non leggibile in questo momento."
    else:
        intestazione += f"\nNel foglio Google: {len(nel_foglio)} su {len(GIOCATORI)}"
        solo_foglio = sorted(nel_foglio - set(consegne))
        if solo_foglio:
            intestazione += "\nNel foglio ma non dal sito (foto): " + ", ".join(solo_foglio)

    def blocco(nome, c):
        testo = f"{testo_consegna(c)}\nConsegnata il {c.get('consegnata_il', '?')} (UTC)"
        if nel_foglio is not None:
            testo += "\nNel foglio Google: " + ("si'" if nome in nel_foglio else "non ancora")
        return testo
    parti = [intestazione] + [blocco(n, c) for n, c in sorted(consegne.items())]
    for b in blocchi_messaggio(parti):
        await rispondi(b)
    if ancora_aperta and consegne:
        await traccia_azione(update, context, f"ha guardato le schedine dal sito della Giornata {giornata}, ancora aperta")


# ------------------------------------------
# Importazione: alla scadenza le schedine del sito vanno nel foglio Giocate
# ------------------------------------------
# Decisione dell'utente (05/11/2026): automatica, senza conferma. Il salvataggio
# e' lo stesso delle foto (scrivi_su_sheets_con_regole, dentro il lock), quindi
# una schedina gia' nel foglio non si raddoppia mai: se un admin ha gia'
# caricato la foto vale la foto (decisione del 31/10) e il bot segnala solo le
# righe diverse. Ripetere l'importazione e' innocuo: e' il motivo per cui
# basta un job ogni 10 minuti e lo stato nel foglio serve solo a non rifare
# letture e avvisi.
INTERVALLO_IMPORTAZIONE_S = 600
GIORNI_RECUPERO_IMPORTAZIONE = 4   # oltre, una giornata chiusa non si importa piu' da sola
# Fino alla Giornata 10 le schedine del sito erano una prova e i punti venivano dalle foto:
# importarle adesso cambierebbe classifiche gia' chiuse.
PRIMA_GIORNATA_DA_IMPORTARE = 11
# Freno: se il bot si spegne a meta' importazione (06/11/2026: riavvii ogni 4-5 minuti per un'ora),
# dopo 3 tentativi non finiti la giornata non si riprova da sola: si avvisano gli admin (/importa per riprovare).
MAX_TENTATIVI_IMPORTAZIONE = 3


def tentativi_importazione(valore, giornata):
    """Quanti tentativi non finiti risultano per quella giornata dal valore «G|n» del foglio Stato."""
    g, _, n = str(valore or "").partition("|")
    return int(n) if g == str(giornata) and n.isdigit() else 0
# Solo per non ripetere lo stesso avviso a ogni giro (il ricordo vero e' nel foglio Stato).
_ultima_importazione = {"giornata": None, "testo": None, "fermata": None}


def quota_per_foglio(riga):
    """Quota nel formato del foglio («3,75»). Le consegne fatte prima che il sito
    chiedesse la quota hanno solo la stella: 3,50 se accesa (i punti doppi restano
    giusti), vuota altrimenti. L'avviso agli admin le elenca."""
    q = riga.get("quota")
    if isinstance(q, (int, float)) and not isinstance(q, bool) and q > 0:
        return f"{q:.2f}".replace(".", ",")
    return "3,50" if riga.get("quota_alta") else ""


def json_da_consegna(consegna):
    """Consegna del sito -> JSON nella forma che scrivi_su_sheets_con_regole legge
    (la stessa di Gemini). Un pronostico che non ha categoria solleva ValueError:
    mai indovinare (il sito li valida, quindi non dovrebbe succedere)."""
    eventi = {c: [] for c in CATEGORIE_SCHEDINA}
    for r in consegna.get("righe", []):
        pronostico = str(r.get("pronostico", ""))
        categoria = categoria_da_pronostico(pronostico)
        if categoria is None:
            raise ValueError(f"pronostico non riconosciuto «{pronostico}» su {r.get('partita', '?')}")
        eventi[categoria].append({"partita": r.get("partita", ""), "pronostico": pronostico,
                                  "quota": quota_per_foglio(r)})
    return json.dumps({"vincita_potenziale": str(consegna.get("vincita", 0)), "eventi": eventi})


def differenze_sito_foglio(consegna, righe_foglio, giornata, partite_giornata):
    """Righe in cui la schedina del sito e quella gia' nel foglio (dalla foto)
    non coincidono: pronostico, stella quota >= 3,50, partita mancante, vincita.
    Le partite si abbinano solo con abbina_partita: una riga del foglio che non
    trova la sua partita si segnala, non si indovina."""
    nome = str(consegna.get("giocatore", "")).upper()
    mie = [r for r in righe_foglio[1:] if len(r) > 1 and riga_e_della_giornata(r[0], giornata)
           and str(r[1]).strip().upper() == nome]
    differenze, viste = [], set()
    dal_foglio = {}
    for r in mie:
        partita = abbina_partita(r[2] if len(r) > 2 else "", partite_giornata)
        if partita is None:
            differenze.append(f"{r[2] if len(r) > 2 else '?'}: nel foglio, partita non riconosciuta")
            continue
        pronostico = str(r[4]).replace("(ANNULLATA ECCESSO)", "").strip() if len(r) > 4 else ""
        quota = estrai_numero(r[5]) if len(r) > 5 and str(r[5]).strip() else 0
        dal_foglio[partita["id"]] = (normalizza_pronostico(pronostico), (quota or 0) >= 3.5)
    for riga in consegna.get("righe", []):
        pid = riga.get("partita_id")
        viste.add(pid)
        nome_partita = riga.get("partita", "?")
        sito = (riga.get("pronostico"), bool(riga.get("quota_alta")))
        if pid not in dal_foglio:
            differenze.append(f"{nome_partita}: sul sito {sito[0]}, nel foglio manca")
            continue
        foglio = dal_foglio[pid]
        if foglio[0] != sito[0]:
            differenze.append(f"{nome_partita}: sito {sito[0]}, foglio {foglio[0]}")
        elif foglio[1] != sito[1]:
            differenze.append(f"{nome_partita}: quota >= 3,50 sul sito {'si' if sito[1] else 'no'}, "
                              f"nel foglio {'si' if foglio[1] else 'no'}")
    for pid in dal_foglio.keys() - viste:
        nome_partita = next((f"{p['homeTeam'].get('shortName') or p['homeTeam'].get('name')}-"
                             f"{p['awayTeam'].get('shortName') or p['awayTeam'].get('name')}"
                             for p in partite_giornata if p.get("id") == pid), str(pid))
        differenze.append(f"{nome_partita}: nel foglio, non sul sito")
    vincita_foglio = next((estrai_numero(r[7]) for r in mie if len(r) > 7 and str(r[7]).strip()), None)
    vincita_sito = consegna.get("vincita")
    if vincita_foglio is not None and isinstance(vincita_sito, (int, float)) and abs(vincita_foglio - vincita_sito) > 0.005:
        differenze.append(f"vincita: sito {formatta_euro_kv(vincita_sito)}, foglio {formatta_euro_kv(vincita_foglio)}")
    return differenze


def _importa_schedine_sito_bloccante(giornata, partite_giornata):
    """Tutto il lavoro dell'importazione in UN solo thread, con UNA lettura del foglio.

    Perche' (06/11/2026): la prima versione faceva un asyncio.to_thread per ogni
    giocatore (KV, salvataggio, confronto): 30+ passaggi su thread diversi, e su
    Linux ogni thread si tiene la sua arena di memoria glibc (vedi
    libera_memoria_al_sistema_operativo). Alla chiusura della Giornata 11 il bot
    e' stato riavviato da Render ogni 4-5 minuti, sempre a meta' importazione,
    senza nessun errore nei log, finche' lo stato non e' stato scritto a mano."""
    # errori = guasti passeggeri (Sheets, KV): si riprova al giro dopo.
    # scartate = schedine che non si possono scrivere cosi' come sono: riprovare non serve.
    esito = {"importate": [], "uguali": [], "diverse": {}, "senza_quota": [], "scartate": [], "errori": []}
    try:
        consegne = consegne_della_giornata(giornata)
    except Exception as e:
        esito["errori"].append(f"schedine del sito non leggibili ({_errore_leggibile(e)})")
        return esito
    if not consegne:
        return esito
    try:
        foglio = leggi_giocate_foglio()
    except Exception as e:
        esito["errori"].append(f"foglio Giocate non leggibile ({_errore_leggibile(e)})")
        return esito

    def confronta(nome, consegna):
        diff = differenze_sito_foglio(consegna, foglio, giornata, partite_giornata)
        if diff:
            esito["diverse"][nome] = diff
        else:
            esito["uguali"].append(nome)

    for nome, consegna in sorted(consegne.items()):
        try:
            dati = json_da_consegna(consegna)
        except ValueError as e:
            esito["scartate"].append(f"{nome}: {e}")
            continue
        if righe_schedina_esistente(foglio, nome, giornata):
            confronta(nome, consegna)   # gia' nel foglio (foto o giro precedente): vale il foglio
            continue
        try:
            scrivi_su_sheets_con_regole(nome, giornata, dati)   # ricontrolla da sola prima di scrivere
            esito["importate"].append(nome)
            if any("quota" not in r for r in consegna.get("righe", [])):
                esito["senza_quota"].append(nome)
        except SchedinaGiaPresente:
            # un admin l'ha salvata dalla foto proprio adesso: si rilegge e si confronta
            try:
                foglio = leggi_giocate_foglio()
                confronta(nome, consegna)
            except Exception as e:
                esito["errori"].append(f"{nome}: gia' nel foglio, confronto non riuscito ({_errore_leggibile(e)})")
        except Exception as e:
            logging.error("Importazione schedina del sito di %s (G%s) fallita: %s", nome, giornata, _errore_leggibile(e))
            esito["errori"].append(f"{nome}: {_errore_leggibile(e)}")
    return esito


async def importa_schedine_sito(giornata, partite_giornata):
    """Scrive nel foglio le schedine del sito di quella giornata. Restituisce un
    dict con importate, uguali, diverse {NOME: [differenze]}, senza_quota, scartate, errori.
    Non solleva: un giocatore che fallisce non ferma gli altri. Tiene il lock dei
    salvataggi per tutta la durata (pochi secondi): un admin che salva una foto aspetta."""
    # Rilascio anche PRIMA: con /importa G11 il 06/11 il bot partiva gia' da 384 MB su 512,
    # memoria tenuta dalle arene dei thread delle chiamate precedenti.
    libera_memoria_al_sistema_operativo()
    prima = memoria_mb()
    try:
        async with lock_salvataggio_schedina():
            return await asyncio.to_thread(_importa_schedine_sito_bloccante, giornata, partite_giornata)
    finally:
        durante = memoria_mb()
        libera_memoria_al_sistema_operativo()
        logging.info("Importazione schedine G%s: memoria %.0f MB -> %.0f MB -> %.0f MB dopo il rilascio (picco del processo %.0f MB)",
                     giornata, prima, durante, memoria_mb(), memoria_picco_mb())


def testo_importazione(giornata, esito):
    righe = [f"📥 Schedine del sito - Giornata {giornata}"]
    if esito["importate"]:
        righe.append(f"Scritte nel foglio: {len(esito['importate'])} ({', '.join(esito['importate'])})")
    if esito["uguali"]:
        righe.append("Gia' nel foglio dalla foto, identiche: " + ", ".join(esito["uguali"]))
    for nome, diff in sorted(esito["diverse"].items()):
        righe.append(f"\n⚠️ {nome}: gia' nel foglio dalla foto (vale la foto), ma il sito dice altro:")
        righe += [f"- {d}" for d in diff]
    if esito["senza_quota"]:
        righe.append("\nConsegnate prima che il sito chiedesse le quote (3,50 se c'era la stella, "
                     "altrimenti vuota): scrivete nel foglio la quota vera di " + ", ".join(esito["senza_quota"]))
    if esito["scartate"]:
        righe.append("\n❌ Non importate, da inserire a mano:")
        righe += [f"- {e}" for e in esito["scartate"]]
    if esito["errori"]:
        righe.append("\n❌ Non importate per un guasto, riprovo fra 10 minuti:")
        righe += [f"- {e}" for e in esito["errori"]]
    if len(righe) == 1:
        righe.append("Nessuna schedina consegnata dal sito.")
    return "\n".join(righe)


async def esegui_importazione(context, giornata, partite, forza=False):
    """Importa una giornata: freno ai tentativi, stato PRIMA dell'avviso (se il bot si
    spegnesse mentre avvisa, al giro dopo la giornata risulta gia' fatta), avviso agli admin.
    Restituisce True se la giornata e' finita (importata, anche con scartate), False se va riprovata."""
    tentativi = tentativi_importazione(
        await asyncio.to_thread(leggi_stato, CHIAVE_TENTATIVI_IMPORTAZIONE, ""), giornata)
    if tentativi >= MAX_TENTATIVI_IMPORTAZIONE and not forza:
        if _ultima_importazione.get("fermata") != giornata:
            _ultima_importazione["fermata"] = giornata
            await avvisa_admin(context, f"⛔ Importazione delle schedine del sito della Giornata {giornata} fermata: "
                                        f"si e' interrotta {tentativi} volte. Controllate con /schedine G{giornata} chi "
                                        f"manca nel foglio; per riprovare scrivete /importa G{giornata}.", parse_mode=None)
        return False
    try:
        await asyncio.to_thread(scrivi_stato, CHIAVE_TENTATIVI_IMPORTAZIONE, f"{giornata}|{tentativi + 1}")
    except Exception as e:
        logging.warning("Contatore dei tentativi d'importazione non salvato: %s", e)

    partite_giornata = [m for m in partite if m.get("matchday") == giornata]
    esito = await importa_schedine_sito(giornata, partite_giornata)
    finita = not esito["errori"]
    if finita:
        _ultima_importazione["giornata"] = giornata
        try:
            await asyncio.to_thread(scrivi_stato, CHIAVE_SCHEDINE_SITO_IMPORTATE, giornata)
            await asyncio.to_thread(scrivi_stato, CHIAVE_TENTATIVI_IMPORTAZIONE, "")
        except Exception as e:
            # Lo stato non e' mai piu' importante del lavoro: al peggio si rifa' un giro innocuo.
            logging.warning("Stato importazione non salvato: %s", e)
    if esito["importate"]:
        await ricalcola_dopo_salvataggio(giornata)
        programma_pubblicazione(context)
    testo = testo_importazione(giornata, esito)
    if forza or testo != _ultima_importazione["testo"]:
        await avvisa_admin(context, testo, parse_mode=None)
        _ultima_importazione["testo"] = testo
    return finita


async def task_importa_schedine_sito(context: ContextTypes.DEFAULT_TYPE):
    """Ogni 10 minuti: importa, in ordine, le giornate chiuse negli ultimi giorni
    e non ancora importate (anche piu' d'una, se un guasto ne ha lasciata
    indietro una), e avvisa tutti gli admin."""
    try:
        if not pubblicazione_attiva() or in_pausa_notturna(datetime.now(TZ_ROMA)):
            return
        partite = await asyncio.to_thread(partite_football_data)
        adesso = datetime.now(pytz.UTC)
        fatta = _ultima_importazione["giornata"]
        if fatta is None:
            letta = str(await asyncio.to_thread(leggi_stato, CHIAVE_SCHEDINE_SITO_IMPORTATE, "") or "")
            fatta = int(letta) if letta.isdigit() else 0
            _ultima_importazione["giornata"] = fatta
        da_fare = sorted(g for g, sc in scadenze_schedine(partite).items()
                         if sc <= adesso and adesso - sc < timedelta(days=GIORNI_RECUPERO_IMPORTAZIONE)
                         and g > fatta and g >= PRIMA_GIORNATA_DA_IMPORTARE)
        for giornata in da_fare:
            if not await esegui_importazione(context, giornata, partite):
                break   # si riprova al giro dopo, sempre in ordine
    except Exception as e:
        logging.error("Importazione schedine del sito: errore inatteso: %s", _errore_leggibile(e))


async def importa_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """/importa G11: rifa' subito l'importazione di una giornata gia' chiusa, anche se era
    fermata dal freno o gia' fatta (e' innocuo: cio' che e' gia' nel foglio non si riscrive)."""
    if not e_admin(update.effective_user.id): return
    chi = update.effective_user.id
    rispondi = lambda testo: avvisa_admin(context, testo, destinatari=chi, parse_mode=None)
    argomenti = list(context.args or [])
    if not argomenti or not re.fullmatch(r"[Gg]\d{1,2}", argomenti[0]):
        await rispondi("Uso: /importa G11 (scrive nel foglio le schedine del sito di una giornata gia' chiusa)")
        return
    giornata = int(argomenti[0][1:])
    if not pubblicazione_attiva():
        await rispondi("ℹ️ Il collegamento con il sito non e' attivo (mancano le variabili Cloudflare).")
        return
    try:
        partite = await asyncio.to_thread(partite_football_data)
    except Exception as e:
        await rispondi(f"❌ Non riesco a leggere il calendario da Football-Data: {_errore_leggibile(e)}")
        return
    scadenza = scadenze_schedine(partite).get(giornata)
    if scadenza is None or scadenza > datetime.now(pytz.UTC):
        await rispondi(f"🔒 La Giornata {giornata} non e' ancora chiusa: le schedine si importano dopo la scadenza.")
        return
    await rispondi(f"⏳ Importo le schedine del sito della Giornata {giornata}…")
    await traccia_azione(update, context, f"ha avviato a mano l'importazione delle schedine del sito della Giornata {giornata}")
    try:
        await asyncio.to_thread(scrivi_stato, CHIAVE_TENTATIVI_IMPORTAZIONE, "")
    except Exception as e:
        logging.warning("/importa: contatore non azzerato: %s", e)
    _ultima_importazione["fermata"] = None
    await esegui_importazione(context, giornata, partite, forza=True)


COMANDI_ADMIN = [
    ("start", "Apri il menu principale"),
    ("status", "Giornata corrente e schedine mancanti"),
    ("diagnostica", "Controlla memoria, Sheets, API e modelli IA"),
    ("backup", "Esporta subito un backup dei dati"),
    ("riepilogo", "Riepilogo giornata pronto per WhatsApp"),
    ("pubblica", "Pubblica subito lo snapshot per il sito nuovo"),
    ("password", "Nuova password di un giocatore per il sito"),
    ("correggi", "Correggi una schedina del sito (dopo la scadenza)"),
    ("admin", "Link alla pagina admin del sito (correzioni comode)"),
    ("schedine", "Vedi tutte le schedine consegnate dal sito"),
    ("importa", "Rifai l'importazione delle schedine del sito (es. /importa G11)"),
]

# Riservati all'owner: toccano una credenziale e cancellano dati.
COMANDI_OWNER = COMANDI_ADMIN + [
    ("archiviastagione", "Chiudi la stagione e azzera i fogli"),
    ("setkey", "Cambia al volo la chiave API di Gemini"),
]


async def post_init(application: Application):
    """Imposta i comandi rapidi ufficiali nel menu di Telegram (il tasto '/').

    Lista diversa per owner e admin: proporre nel menu un comando che poi
    risponde «riservato» e' un invito a premerlo. Il controllo vero resta
    comunque nei singoli handler — questo e' solo cosa Telegram mostra.
    """
    # Per tutti gli altri nessun comando nel menu: chi non e' admin non deve vedere
    # nemmeno i nomi dei comandi (verifica di conformita' del 05/11/2026, punto 19).
    _bot_attivo.update(app=application, loop=asyncio.get_running_loop())
    await application.bot.delete_my_commands()
    for admin_id in ADMIN_IDS:
        comandi = COMANDI_OWNER if e_owner(admin_id) else COMANDI_ADMIN
        try:
            await application.bot.set_my_commands(comandi, scope=BotCommandScopeChat(chat_id=admin_id))
        except Exception as e:
            # Un admin che non ha mai scritto al bot non ha ancora una chat:
            # Telegram rifiuta lo scope. Non e' un motivo per non avviare il bot.
            logging.warning("Non ho potuto impostare i comandi per l'admin %s: %s", admin_id, e)

def main():
    # Se il processo muore di colpo (segfault, abort), Python scrive nel log di Render
    # dove si trovava ogni thread: il 06/11/2026 i riavvii non lasciavano nessuna traccia.
    faulthandler.enable()
    # Se le variabili d'ambiente non ci sono (es. testing locale), il bot si ferma qui per evitare errori.
    if not TOKEN:
        logging.error("ERRORE: Variabile TELEGRAM_TOKEN non trovata. Impossibile avviare il bot.")
        return

    logging.info("Admin autorizzati: %d (owner: %s)", len(ADMIN_IDS), OWNER_ID)
    if pubblicazione_attiva():
        logging.info("Pubblicazione snapshot su Cloudflare KV: attiva (controllo ogni %d min)", INTERVALLO_PUBBLICAZIONE_S // 60)
    else:
        logging.info("Pubblicazione snapshot su Cloudflare KV: spenta (variabili mancanti: %s)",
                     ", ".join(n for n in VARIABILI_CLOUDFLARE if not os.environ.get(n, "").strip()))

    residue = pulisci_foto_residue()
    if residue:
        logging.info("Pulite %d foto rimaste da un caricamento interrotto", residue)

    # AVVIO DEL FINTO SITO WEB IN BACKGROUND PER RENDER
    threading.Thread(target=run_web_server, daemon=True).start()

    # AVVIO DEL BOT TELEGRAM
    app = Application.builder().token(TOKEN).post_init(post_init).build()
    tz = TZ_ROMA
    # Orari scelti per dare più occasioni di "agganciare" un dato corretto prima che
    # Football-Data lo rielabori (visto il 30/08/2026): uno presto al mattino (prima di
    # eventuali rielaborazioni notturne), uno tardo dopo mezzanotte per le partite serali,
    # più i tre già esistenti nel corso della giornata/sera.
    for h, m in ORARI_CALCOLO_RISULTATI:
        app.job_queue.run_daily(task_aggiornamento_automatico, time=dt_time(hour=h, minute=m, tzinfo=tz))

    # Job giornaliero: alle 10:00 controlla se ci sono partite oggi e schedula promemoria 30min prima
    app.job_queue.run_daily(task_schedula_promemoria, time=dt_time(hour=10, minute=0, tzinfo=tz))

    # Controllo anomalie ogni 4 ore (era 2): e' un avviso preventivo, non serve
    # al minuto, ed era il piu' frequente dei lavori che rileggono tutto Giocate
    # — 12 volte al giorno contro le 2 del calcolo risultati (Sessione 16).
    app.job_queue.run_repeating(task_controlla_anomalie_partite, interval=14400, first=600)

    # Auto-ping ogni 5 minuti. Non e' eccesso di zelo: Render spegne dopo 15 minuti
    # senza traffico, quindi a 10 minuti di intervallo UN SOLO ping perso creerebbe
    # un buco di 20 minuti e ucciderebbe il servizio. A 5 ne sopravvive due di fila.
    app.job_queue.run_repeating(task_autoping, interval=300, first=60)

    # Snapshot per il sito nuovo: controllo ogni 15 minuti, ripubblica solo se cambiato.
    # Non gira nella pausa notturna (lo controlla il job stesso). Spento senza variabili Cloudflare.
    # first allineato ai minuti :07 :22 :37 :52, lontano dai calcoli (vedi MINUTI_PUBBLICAZIONE).
    # Schedine del sito nel foglio alla scadenza (idempotente: ripeterla non raddoppia niente).
    app.job_queue.run_repeating(task_importa_schedine_sito, interval=INTERVALLO_IMPORTAZIONE_S, first=180)
    app.job_queue.run_repeating(task_pubblica_snapshot, interval=INTERVALLO_PUBBLICAZIONE_S,
                                first=prossimo_orario_pubblicazione(datetime.now(pytz.UTC)))

    # Backup settimanale (lunedì mattina, orario tranquillo) inviato come documento all'admin
    app.job_queue.run_daily(task_backup_periodico, time=dt_time(hour=9, minute=0, tzinfo=tz), days=(0,))

    # Riepilogo di fine giornata per WhatsApp: controllato ogni mattina, si invia da
    # solo (una volta sola) appena la giornata risulta completamente conclusa
    app.job_queue.run_daily(task_riepilogo_whatsapp, time=dt_time(hour=9, minute=15, tzinfo=tz))

    conv_handler = ConversationHandler(
        entry_points=[CommandHandler("start", start)],
        states={
            MENU: [CallbackQueryHandler(gestisci_menu, pattern="^menu_")],
            ATTESA_FOTO_MULTIPLE: [
                MessageHandler(filters.PHOTO, ricevi_foto_multipla),
                CallbackQueryHandler(fine_invio_foto_callback, pattern="^fine_invio_foto$"),
                CallbackQueryHandler(annulla_azione_callback, pattern="^annulla_azione$")
            ],
            SCELTA_GIORNATA: [
                CallbackQueryHandler(annulla_azione_callback, pattern="^annulla_azione$"),
                CallbackQueryHandler(scegli_giornata, pattern="^giornata_"),
                CallbackQueryHandler(conferma_giornata_passata, pattern="^(giornataok_|cambia_giornata$)")
            ],
            SCELTA_GIOCATORE: [
                CallbackQueryHandler(annulla_azione_callback, pattern="^annulla_azione$"),
                CallbackQueryHandler(scegli_giocatore, pattern="^giocatore_")
            ],
            CONFERMA: [
                CallbackQueryHandler(esegui_conferma, pattern="^conferma_"),
                CallbackQueryHandler(annulla_azione_callback, pattern="^annulla_azione$")
            ],
            CONFERMA_LETTURA_IA: [
                CallbackQueryHandler(esegui_salvataggio_ia, pattern="^salva_ia_"),
                CallbackQueryHandler(annulla_azione_callback, pattern="^annulla_azione$")
            ],
            SCELTA_GIORNATA_UPDATE: [
                CallbackQueryHandler(annulla_azione_callback, pattern="^annulla_azione$"),
                CallbackQueryHandler(scegli_giornata_update, pattern="^update_")
            ],
            ATTESA_NUOVA_KEY: [
                MessageHandler(filters.TEXT & ~filters.COMMAND, gestisci_testo_chiave),
                CallbackQueryHandler(annulla_azione_callback, pattern="^annulla_azione$")
            ],
            SCELTA_GIORNATA_MANUALE: [
                CallbackQueryHandler(annulla_azione_callback, pattern="^annulla_azione$"),
                CallbackQueryHandler(scegli_giornata_manuale, pattern="^manualeg_")
            ],
            SCELTA_PARTITA_MANUALE: [
                CallbackQueryHandler(annulla_azione_callback, pattern="^annulla_azione$"),
                CallbackQueryHandler(scegli_partita_manuale, pattern="^manualep_")
            ],
            ATTESA_RISULTATO_MANUALE: [
                MessageHandler(filters.TEXT & ~filters.COMMAND, ricevi_risultato_manuale),
                CallbackQueryHandler(annulla_azione_callback, pattern="^annulla_azione$")
            ],
            CONFERMA_RISULTATO_MANUALE: [
                CallbackQueryHandler(esegui_conferma_risultato_manuale, pattern="^confermamanuale_")
            ]
        },
        fallbacks=[CommandHandler("cancel", annulla_tutto)],
        # /start deve funzionare SEMPRE: senza allow_reentry una lettura lasciata a
        # meta' (ne' salvata ne' annullata) teneva la conversazione ferma e /start
        # veniva ignorato in silenzio (16/10/2026, "premo /start e non ricevo nulla").
        allow_reentry=True,
    )

    app.add_handler(CommandHandler("setkey", set_api_key_command))
    app.add_handler(CommandHandler("status", status_command))
    app.add_handler(CommandHandler("diagnostica", diagnostica_command))
    app.add_handler(CommandHandler("backup", backup_command))
    app.add_handler(CommandHandler("riepilogo", riepilogo_command))
    app.add_handler(CommandHandler("pubblica", pubblica_command))
    app.add_handler(CommandHandler("password", password_command))
    app.add_handler(CommandHandler("correggi", correggi_command))
    app.add_handler(CommandHandler("admin", admin_command))
    app.add_handler(CommandHandler("schedine", schedine_command))
    app.add_handler(CommandHandler("importa", importa_command))
    app.add_handler(ConversationHandler(
        entry_points=[CommandHandler("archiviastagione", archivia_stagione_command)],
        states={CONFERMA_ARCHIVIA_STAGIONE: [
            CallbackQueryHandler(annulla_archiviazione, pattern="^archivia_no$"),
            MessageHandler(filters.TEXT & ~filters.COMMAND, verifica_codice_archiviazione),
        ]},
        fallbacks=[CommandHandler("cancel", annulla_tutto)],
    ))
    app.add_handler(conv_handler)
    logging.info("🤖 Super-Bot Telegram avviato: in ascolto su Telegram e pronto ai ping di keep-alive.")
    # timeout=30: il polling lungo tiene aperta la richiesta fino a 30s invece
    # dei 10 di default. Le risposte restano immediate (Telegram risponde appena
    # arriva un messaggio), ma le richieste passano da ~8.600 a ~2.900 al giorno.
    app.run_polling(timeout=30)

if __name__ == '__main__':
    main()