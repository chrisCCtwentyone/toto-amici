"""
Schedine del sito nel foglio Giocate alla scadenza (05/11/2026).

Proprietà bloccate:
1. Una schedina del sito, una volta nel foglio, prende gli stessi punti di una
   caricata con la foto (quota vera, punti doppi da 3,50).
2. Importare due volte non raddoppia niente: se la schedina c'e' gia' (foto o
   giro precedente) vale il foglio e si segnalano solo le differenze.
3. Un pronostico che non si capisce non si scrive (mai indovinare).
4. Un guasto passeggero fa riprovare; una giornata importata non si rifà.
"""
import asyncio
import json
from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest
import pytz

import bot_telegram as bt
from conftest import ADMIN_DI_TEST
from test_consistenza_inserimenti import INTESTAZIONE, FakeService

PARTITA_FD = {"id": 7, "matchday": 5, "utcDate": "2026-10-04T18:45:00Z",
              "homeTeam": {"name": "AC Milan", "shortName": "Milan"},
              "awayTeam": {"name": "FC Internazionale Milano", "shortName": "Inter"},
              "status": "FINISHED", "score": {"fullTime": {"home": 2, "away": 0}}}


def consegna(quote=True, giocatore="MARIO", vincita=150.5):
    pronostici = [("1+UNDER_2.5", 3.75), ("1", 1.5), ("1", 1.5), ("1", 1.5), ("1", 1.5),
                  ("1X", 1.2), ("1X", 1.2), ("UNDER_2.5", 1.8), ("GOAL", 1.9), ("PARI", 1.9)]
    righe = []
    for p, q in pronostici:
        r = {"partita_id": 7, "pronostico": p, "quota_alta": q >= 3.5, "partita": "Milan-Inter"}
        if quote:
            r["quota"] = q
        righe.append(r)
    return {"giocatore": giocatore, "giornata": 5, "vincita": vincita, "righe": righe,
            "consegnata_il": "2026-10-04T18:30:00Z"}


def importa(monkeypatch, service, consegne):
    monkeypatch.setattr(bt, "connetti_sheets", lambda: service)
    monkeypatch.setattr(bt, "leggi_kv", lambda chiave: (
        json.dumps(consegne[chiave.rsplit("_", 1)[1]]).encode() if chiave.rsplit("_", 1)[1] in consegne else None))
    monkeypatch.setattr(bt, "GIOCATORI", ["mario", "luca"])
    return asyncio.run(bt.importa_schedine_sito(5, [PARTITA_FD]))


class TestImportazione:
    def test_righe_come_quelle_della_foto(self, monkeypatch):
        service = FakeService()
        esito = importa(monkeypatch, service, {"MARIO": consegna()})
        assert esito["importate"] == ["MARIO"] and not esito["errori"]
        righe = service.values_obj.righe_aggiunte
        assert len(righe) == 10
        assert righe[0][:6] == ["Giornata 5", "MARIO", "Milan-Inter", "Combo", "1+UNDER_2.5", "3,75"]
        assert righe[0][7] == "150,50"
        assert [r[3] for r in righe].count("Fisse") == 4

    def test_i_punti_sono_quelli_del_regolamento_con_la_quota_vera(self, monkeypatch):
        service = FakeService()
        importa(monkeypatch, service, {"MARIO": consegna()})
        bt.esegui_calcolo_risultati("5", matches_api=[PARTITA_FD])
        riga = next(r for r in service.values_obj.classifica_scritta if r[0] == "MARIO")
        # Combo 6x2 (quota 3,75) + 4 fisse x4 + 2 doppie x1 + Under e Pari x2 (Goal perso)
        assert riga[1] == 12 + 16 + 2 + 4

    def test_consegna_vecchia_senza_quota_usa_3_50_solo_con_la_stella(self, monkeypatch):
        service = FakeService()
        esito = importa(monkeypatch, service, {"MARIO": consegna(quote=False)})
        righe = service.values_obj.righe_aggiunte
        assert righe[0][5] == "3,50" and righe[1][5] == ""
        assert esito["senza_quota"] == ["MARIO"]

    def test_importare_due_volte_non_raddoppia(self, monkeypatch):
        service = FakeService()
        importa(monkeypatch, service, {"MARIO": consegna()})
        esito = importa(monkeypatch, service, {"MARIO": consegna()})
        assert len(service.values_obj.righe_giocate) == 1 + 10
        # (qui tutte le righe sono sulla stessa partita, quindi il confronto per partita
        # non e' significativo: conta che non si scriva niente e che venga segnalato)
        assert not esito["importate"] and "MARIO" in esito["uguali"] + list(esito["diverse"])

    def test_foto_gia_caricata_vale_la_foto_e_si_segnalano_le_differenze(self, monkeypatch):
        foto = [["Giornata 5", "MARIO", "Milan - Inter", "Combo", "1+UNDER_2.5", "3,75", "", "150,50"]]
        foto += [["Giornata 5", "MARIO", "AC Milan - Inter", "Fisse", "X", "1,50"]]
        service = FakeService(list(INTESTAZIONE) + foto)
        esito = importa(monkeypatch, service, {"MARIO": consegna()})
        assert service.values_obj.righe_aggiunte == []
        diff = esito["diverse"]["MARIO"]
        # le righe sono tutte sulla stessa partita: il confronto per partita prende l'ultima del foglio
        assert any("sito" in d and "foglio" in d for d in diff)

    def test_pronostico_sconosciuto_non_si_scrive(self, monkeypatch):
        c = consegna()
        c["righe"][3]["pronostico"] = "BOH"
        service = FakeService()
        esito = importa(monkeypatch, service, {"MARIO": c})
        assert service.values_obj.righe_aggiunte == []
        assert esito["scartate"] and not esito["errori"]

    def test_un_giocatore_che_fallisce_non_ferma_gli_altri(self, monkeypatch):
        service = FakeService()
        vero = bt.scrivi_su_sheets_con_regole

        def scrivi(nome, giornata, dati):
            if nome == "LUCA":
                raise RuntimeError("503")
            return vero(nome, giornata, dati)
        monkeypatch.setattr(bt, "scrivi_su_sheets_con_regole", scrivi)
        esito = importa(monkeypatch, service, {"MARIO": consegna(), "LUCA": consegna(giocatore="LUCA")})
        assert esito["importate"] == ["MARIO"] and esito["errori"]


class TestDifferenze:
    def test_stessa_schedina_nessuna_differenza(self):
        foglio = list(INTESTAZIONE) + [["Giornata 5", "MARIO", "Milan-Inter", "Combo", "1+UNDER_2.5", "3,75", "", "150,50"]]
        c = consegna()
        c["righe"] = c["righe"][:1]
        assert bt.differenze_sito_foglio(c, foglio, 5, [PARTITA_FD]) == []

    def test_stella_e_vincita_diverse(self):
        foglio = list(INTESTAZIONE) + [["Giornata 5", "MARIO", "Milan-Inter", "Combo", "1+UNDER_2.5", "2,10", "", "99"]]
        c = consegna()
        c["righe"] = c["righe"][:1]
        diff = bt.differenze_sito_foglio(c, foglio, 5, [PARTITA_FD])
        assert any("3,50" in d for d in diff) and any("vincita" in d for d in diff)


class TestJob:
    def _esegui(self, monkeypatch, stato="", esito=None, giornate=(5,), prima=1, leggi=None):
        quando = (datetime.now(pytz.UTC) - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
        partite = [dict(PARTITA_FD, id=g, matchday=g, utcDate=quando) for g in giornate]
        chiamate, avvisi, scritti = [], [], {}
        monkeypatch.setattr(bt, "PRIMA_GIORNATA_DA_IMPORTARE", prima)
        monkeypatch.setattr(bt, "pubblicazione_attiva", lambda: True)
        monkeypatch.setattr(bt, "in_pausa_notturna", lambda *_: False)
        monkeypatch.setattr(bt, "partite_football_data", lambda *a, **k: partite)
        monkeypatch.setattr(bt, "leggi_stato", leggi or (lambda chiave, default=None, service=None: stato or default))
        monkeypatch.setattr(bt, "scrivi_stato", lambda chiave, valore, service=None: scritti.update({chiave: valore}))
        monkeypatch.setattr(bt, "programma_pubblicazione", lambda *_a, **_k: None)
        monkeypatch.setattr(bt, "_ultima_importazione", {"giornata": None, "testo": None})

        async def finta(giornata, partite):
            chiamate.append(giornata)
            if callable(esito):
                return esito(giornata)
            return esito or {"importate": ["MARIO"], "uguali": [], "diverse": {}, "senza_quota": [], "scartate": [], "errori": []}

        async def avvisa(context, testo, **_):
            avvisi.append(testo)
        monkeypatch.setattr(bt, "importa_schedine_sito", finta)
        monkeypatch.setattr(bt, "avvisa_admin", avvisa)
        asyncio.run(bt.task_importa_schedine_sito(SimpleNamespace()))
        return chiamate, avvisi, scritti

    def test_importa_la_giornata_chiusa_e_la_segna(self, monkeypatch):
        chiamate, avvisi, scritti = self._esegui(monkeypatch)
        assert chiamate == [5] and "MARIO" in avvisi[0]
        assert scritti[bt.CHIAVE_SCHEDINE_SITO_IMPORTATE] == 5 and scritti[bt.CHIAVE_TENTATIVI_IMPORTAZIONE] == ""

    def test_giornata_gia_importata_non_si_rifa(self, monkeypatch):
        chiamate, avvisi, _ = self._esegui(monkeypatch, stato="5")
        assert chiamate == [] and avvisi == []

    def test_guasto_passeggero_non_segna_la_giornata(self, monkeypatch):
        esito = {"importate": [], "uguali": [], "diverse": {}, "senza_quota": [], "scartate": [], "errori": ["LUCA: 503"]}
        _, _, scritti = self._esegui(monkeypatch, esito=esito)
        assert bt.CHIAVE_SCHEDINE_SITO_IMPORTATE not in scritti
        assert scritti[bt.CHIAVE_TENTATIVI_IMPORTAZIONE] == "5|1"

    def test_recupera_una_giornata_rimasta_indietro_in_ordine(self, monkeypatch):
        chiamate, _, scritti = self._esegui(monkeypatch, stato="3", giornate=(4, 5))
        assert chiamate == [4, 5] and scritti[bt.CHIAVE_SCHEDINE_SITO_IMPORTATE] == 5

    def test_dopo_un_guasto_non_salta_alla_giornata_dopo(self, monkeypatch):
        guasto = {"importate": [], "uguali": [], "diverse": {}, "senza_quota": [], "scartate": [], "errori": ["x"]}
        chiamate, _, scritti = self._esegui(monkeypatch, stato="3", giornate=(4, 5), esito=lambda g: guasto)
        assert chiamate == [4] and bt.CHIAVE_SCHEDINE_SITO_IMPORTATE not in scritti

    def test_le_giornate_della_prova_non_si_importano(self, monkeypatch):
        chiamate, _, _ = self._esegui(monkeypatch, giornate=(10,), prima=11)
        assert chiamate == []

    def test_dopo_tre_tentativi_interrotti_si_ferma_e_avvisa(self, monkeypatch):
        # il foglio dice che la G5 e' gia' stata iniziata 3 volte senza finire (bot spento a meta')
        leggi = lambda chiave, default=None, service=None: "5|3" if chiave == bt.CHIAVE_TENTATIVI_IMPORTAZIONE else (default or "")
        chiamate, avvisi, scritti = self._esegui(monkeypatch, leggi=leggi)
        assert chiamate == [] and "fermata" in avvisi[0] and "/importa G5" in avvisi[0]
        assert scritti == {}

    def test_lettura_del_contatore(self):
        assert bt.tentativi_importazione("11|2", 11) == 2
        assert bt.tentativi_importazione("10|5", 11) == 0
        assert bt.tentativi_importazione("", 11) == 0 and bt.tentativi_importazione("11|x", 11) == 0

    def test_importazione_in_un_solo_thread(self):
        """Il riavvio del 06/11/2026: un to_thread per giocatore. Il lavoro bloccante sta in una funzione sola."""
        import inspect
        assert inspect.getsource(bt.importa_schedine_sito).count("to_thread") == 1

    def test_registrato_e_azzerato_con_la_stagione(self):
        import inspect
        assert "task_importa_schedine_sito" in inspect.getsource(bt.main)
        assert "CHIAVE_SCHEDINE_SITO_IMPORTATE" in inspect.getsource(bt.archivia_stagione)
        assert "CHIAVE_TENTATIVI_IMPORTAZIONE" in inspect.getsource(bt.archivia_stagione)
        assert 'CommandHandler("importa", importa_command)' in inspect.getsource(bt.main)
        assert "faulthandler.enable()" in inspect.getsource(bt.main)


class TestCorreggiDopoImportazione:
    def test_rimanda_al_foglio(self, monkeypatch):
        partita = dict(PARTITA_FD, utcDate="2026-10-04T18:45:00Z")
        bt.ADMIN_IDS = [ADMIN_DI_TEST]
        inviati, scritte = [], {}
        monkeypatch.setattr(bt, "pubblicazione_attiva", lambda: True)
        monkeypatch.setattr(bt, "partite_football_data", lambda *a, **k: [partita])
        monkeypatch.setattr(bt, "leggi_kv", lambda chiave: json.dumps(consegna()).encode())
        monkeypatch.setattr(bt, "scrivi_kv", lambda *a, **k: scritte.update({"x": 1}))
        monkeypatch.setattr(bt, "leggi_giocate_foglio", lambda: list(INTESTAZIONE) + [["Giornata 5", "MARIO", "Milan-Inter"]])

        async def send_message(chat_id, text, **_):
            inviati.append(text)
        update = SimpleNamespace(effective_user=SimpleNamespace(id=ADMIN_DI_TEST, full_name="Silvio", first_name="Silvio"))
        asyncio.run(bt.correggi_command(update, SimpleNamespace(args=["mario", "G5", "vincita", "150"],
                                                                bot=SimpleNamespace(send_message=send_message))))
        assert scritte == {} and "foglio" in inviati[0]

    def test_foglio_illeggibile_non_corregge_di_nascosto_solo_il_sito(self, monkeypatch):
        partita = dict(PARTITA_FD, utcDate="2026-10-04T18:45:00Z")
        bt.ADMIN_IDS = [ADMIN_DI_TEST]
        inviati, scritte = [], {}
        monkeypatch.setattr(bt, "pubblicazione_attiva", lambda: True)
        monkeypatch.setattr(bt, "partite_football_data", lambda *a, **k: [partita])
        monkeypatch.setattr(bt, "leggi_kv", lambda chiave: json.dumps(consegna()).encode())
        monkeypatch.setattr(bt, "scrivi_kv", lambda *a, **k: scritte.update({"x": 1}))

        def rotto():
            raise RuntimeError("503")
        monkeypatch.setattr(bt, "leggi_giocate_foglio", rotto)

        async def send_message(chat_id, text, **_):
            inviati.append(text)
        update = SimpleNamespace(effective_user=SimpleNamespace(id=ADMIN_DI_TEST, full_name="Silvio", first_name="Silvio"))
        asyncio.run(bt.correggi_command(update, SimpleNamespace(args=["mario", "G5", "vincita", "150"],
                                                                bot=SimpleNamespace(send_message=send_message))))
        assert scritte == {} and "riprova" in inviati[0]


class TestGiornataImportataNonSiRiapre:
    def test_rinvio_della_prima_partita_dopo_l_importazione(self):
        futuro = (datetime.now(pytz.UTC) + timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
        dopo = (datetime.now(pytz.UTC) + timedelta(days=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
        partite = [dict(PARTITA_FD, id=1, matchday=11, utcDate=futuro), dict(PARTITA_FD, id=2, matchday=12, utcDate=dopo)]
        adesso = datetime.now(pytz.UTC)
        assert bt.giornata_aperta(partite, adesso)["giornata"] == 11
        assert bt.giornata_aperta(partite, adesso, gia_chiusa=11)["giornata"] == 12


class TestPromemoria:
    def test_chi_ha_consegnato_sul_sito_non_manca_e_c_e_il_testo_per_il_gruppo(self, monkeypatch):
        service = FakeService()
        monkeypatch.setattr(bt, "connetti_sheets", lambda: service)
        monkeypatch.setattr(bt, "GIOCATORI", ["mario", "luca"])
        monkeypatch.setattr(bt, "pubblicazione_attiva", lambda: True)
        monkeypatch.setattr(bt, "consegne_della_giornata", lambda g: {"MARIO": consegna()})
        avvisi = []

        async def avvisa(context, testo, **_):
            avvisi.append(testo)
        monkeypatch.setattr(bt, "avvisa_admin", avvisa)
        asyncio.run(bt.task_controlla_schedine_mancanti(SimpleNamespace(job=SimpleNamespace(data=5))))
        assert "Luca" in avvisi[0] and "Mario" not in avvisi[0]
        assert "#gioca" in avvisi[1] and "Luca" in avvisi[1] and "1+UNDER" not in avvisi[1]


def test_menu_dei_comandi_vuoto_per_chi_non_e_admin():
    import inspect
    sorgente = inspect.getsource(bt.post_init)
    assert "delete_my_commands()" in sorgente
    assert "set_my_commands(COMANDI_ADMIN)\n" not in sorgente
