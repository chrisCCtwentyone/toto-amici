"""
Pagina admin del sito (#admin): il link viene da /admin, la correzione la applica il bot.

Proprieta' bloccate:
1. in KV non finisce mai il codice del link, solo la sua impronta, e scade da sola (12 ore);
2. senza un codice valido, di un admin ANCORA admin, non passa niente;
3. la correzione dal sito passa da esegui_correggi, cioe' dallo stesso codice di /correggi,
   e chi l'ha fatta risulta «dal sito» negli avvisi agli altri admin;
4. un corpo storto non arriva mai a esegui_correggi.
"""
import asyncio
import hashlib
import json
import os
import sys
import threading
from types import SimpleNamespace

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import pytest

import bot_telegram as bt
from conftest import ADMIN_DI_TEST

CODICE = "a" * 32


@pytest.fixture
def kv(monkeypatch):
    archivio = {}
    monkeypatch.setattr(bt, "leggi_kv", lambda chiave: archivio.get(chiave))
    monkeypatch.setattr(bt, "scrivi_kv", lambda chiave, corpo, scadenza_s=None: archivio.update({chiave: corpo, f"ttl:{chiave}": scadenza_s}))
    monkeypatch.setattr(bt, "ADMIN_IDS", [ADMIN_DI_TEST, 777])
    return archivio


def con_sessione(kv, id_=ADMIN_DI_TEST, nome="Silvio"):
    kv[bt.chiave_sessione_admin(CODICE)] = json.dumps({"id": id_, "nome": nome}).encode()


class TestSessione:
    def test_codice_valido(self, kv):
        con_sessione(kv)
        assert bt.sessione_admin(f"Bearer {CODICE}") == {"id": ADMIN_DI_TEST, "nome": "Silvio"}

    @pytest.mark.parametrize("intestazione", [None, "", CODICE, f"Basic {CODICE}", "Bearer corto", f"Bearer {CODICE}!", f"Bearer {'b' * 32}"])
    def test_codici_non_validi(self, kv, intestazione):
        con_sessione(kv)
        assert bt.sessione_admin(intestazione) is None

    def test_admin_tolto_perde_l_accesso_anche_col_link_valido(self, kv):
        con_sessione(kv, id_=555)
        assert bt.sessione_admin(f"Bearer {CODICE}") is None

    def test_valore_rovinato(self, kv):
        kv[bt.chiave_sessione_admin(CODICE)] = b"non json"
        assert bt.sessione_admin(f"Bearer {CODICE}") is None


class TestComandoAdmin:
    def test_in_kv_solo_l_impronta_e_scade(self, kv, monkeypatch):
        monkeypatch.setattr(bt, "pubblicazione_attiva", lambda: True)
        inviati = []

        async def send_message(chat_id, text, **_):
            inviati.append((chat_id, text))
        update = SimpleNamespace(effective_user=SimpleNamespace(id=ADMIN_DI_TEST, full_name="Silvio", first_name="Silvio"))
        asyncio.run(bt.admin_command(update, SimpleNamespace(bot=SimpleNamespace(send_message=send_message))))
        [(chat, testo)] = inviati
        assert chat == ADMIN_DI_TEST, "il link va solo a chi l'ha chiesto"
        codice = testo.split("#admin=")[1].split()[0]
        chiave = "admin_sessione_" + hashlib.sha256(codice.encode()).hexdigest()
        assert chiave in kv and kv[f"ttl:{chiave}"] == 12 * 3600
        assert not any(codice in str(v) for v in kv.values()) and not any(codice in k for k in kv)
        assert bt.sessione_admin(f"Bearer {codice}")["nome"] == "Silvio"

    def test_chi_non_e_admin_non_riceve_niente(self, kv):
        inviati = []

        async def send_message(chat_id, text, **_):
            inviati.append(text)
        update = SimpleNamespace(effective_user=SimpleNamespace(id=555, full_name="X", first_name="X"))
        asyncio.run(bt.admin_command(update, SimpleNamespace(bot=SimpleNamespace(send_message=send_message))))
        assert inviati == [] and kv == {}


@pytest.fixture
def loop_del_bot(monkeypatch):
    """Un loop vero in un thread, come quello di python-telegram-bot in produzione."""
    loop = asyncio.new_event_loop()
    t = threading.Thread(target=loop.run_forever, daemon=True)
    t.start()
    app = SimpleNamespace(bot=SimpleNamespace(), job_queue=None)
    monkeypatch.setitem(bt._bot_attivo, "app", app)
    monkeypatch.setitem(bt._bot_attivo, "loop", loop)
    yield loop
    loop.call_soon_threadsafe(loop.stop)


class TestCorrezioneDalSito:
    def test_passa_da_esegui_correggi_con_gli_stessi_argomenti(self, loop_del_bot, monkeypatch):
        chiamate = []

        async def finto(update, context, argomenti, rispondi):
            chiamate.append((update.effective_user.full_name, argomenti))
            await rispondi("✅ Corretto")
            return {"giocatore": "DARIO"}
        monkeypatch.setattr(bt, "esegui_correggi", finto)
        stato, corpo = bt.correzione_dal_sito({"id": ADMIN_DI_TEST, "nome": "Silvio"},
                                              {"giocatore": "dario", "giornata": 11, "argomenti": ["3", "quota", "1,85"]})
        assert stato == 200 and corpo["corretta"] and corpo["messaggi"] == ["✅ Corretto"]
        assert chiamate == [("Silvio (dal sito)", ["dario", "G11", "3", "quota", "1,85"])]

    @pytest.mark.parametrize("dati", [
        {"giocatore": "nessuno", "giornata": 11, "argomenti": ["vincita", "10"]},
        {"giocatore": "dario", "giornata": "11", "argomenti": ["vincita", "10"]},
        {"giocatore": "dario", "giornata": 0, "argomenti": ["vincita", "10"]},
        {"giocatore": "dario", "giornata": 11, "argomenti": []},
        {"giocatore": "dario", "giornata": 11, "argomenti": ["1", "2", "3", "4", "5"]},
        {"giocatore": "dario", "giornata": 11, "argomenti": ["x" * 31]},
        {"giocatore": "dario", "giornata": 11, "argomenti": [3, "quota"]},
        {"giocatore": "dario", "giornata": 11, "argomenti": "3 quota 1,85"},
    ])
    def test_corpo_storto_non_arriva_al_bot(self, loop_del_bot, monkeypatch, dati):
        monkeypatch.setattr(bt, "esegui_correggi", lambda *a: pytest.fail("non doveva arrivare qui"))
        stato, _ = bt.correzione_dal_sito({"id": ADMIN_DI_TEST, "nome": "Silvio"}, dati)
        assert stato == 400

    def test_bot_non_ancora_avviato(self, monkeypatch):
        monkeypatch.setitem(bt._bot_attivo, "app", None)
        stato, corpo = bt.correzione_dal_sito({"id": 1, "nome": "x"}, {})
        assert stato == 503


class TestEndpoint:
    def test_senza_link_valido_niente(self, kv):
        client = bt.app_web.test_client()
        assert client.post("/admin/correggi", json={}).status_code == 401
        assert client.post("/admin/chi-sono", headers={"Authorization": f"Bearer {CODICE}"}).status_code == 401
        assert client.get("/admin/correggi").status_code == 405

    def test_chi_sono_e_correzione(self, kv, monkeypatch):
        con_sessione(kv)
        client = bt.app_web.test_client()
        r = client.post("/admin/chi-sono", headers={"Authorization": f"Bearer {CODICE}"})
        assert r.status_code == 200 and r.get_json() == {"nome": "Silvio"}
        monkeypatch.setattr(bt, "correzione_dal_sito", lambda s, d: (200, {"corretta": True, "admin": s["nome"], "dati": d}))
        r = client.post("/admin/correggi", headers={"Authorization": f"Bearer {CODICE}"}, json={"giocatore": "dario"})
        assert r.get_json() == {"corretta": True, "admin": "Silvio", "dati": {"giocatore": "dario"}}

    def test_kv_giu_non_e_un_link_scaduto(self, monkeypatch):
        def rotto(_):
            raise RuntimeError("cloudflare giu'")
        monkeypatch.setattr(bt, "leggi_kv", rotto)
        r = bt.app_web.test_client().post("/admin/chi-sono", headers={"Authorization": f"Bearer {CODICE}"})
        assert r.status_code == 503


def test_comando_registrato():
    import inspect
    assert "admin" in [c for c, _ in bt.COMANDI_ADMIN]
    assert 'CommandHandler("admin", admin_command)' in inspect.getsource(bt.main)


def test_dal_sito_fino_al_foglio_con_il_codice_vero(loop_del_bot, monkeypatch):
    """Integrazione: niente finto esegui_correggi. La quota arriva nel foglio e nella
    copia del sito, si ricalcola, e l'ALTRO admin viene avvisato che e' stata fatta dal sito."""
    from test_quota_esatta import PARTITE, foglio_con_davide
    from test_schedine_sito import consegna_finta, partita
    monkeypatch.setattr(bt, "ADMIN_IDS", [ADMIN_DI_TEST, 777])
    eventi, avvisi = [], []

    async def send_message(chat_id, text, **_):
        avvisi.append((chat_id, text))
    bt._bot_attivo["app"].bot = SimpleNamespace(send_message=send_message)
    monkeypatch.setattr(bt, "pubblicazione_attiva", lambda: True)
    monkeypatch.setattr(bt, "partite_football_data", lambda *a, **k: PARTITE + [partita(2, 11, "2099-11-06T19:45:00Z")])
    monkeypatch.setattr(bt, "leggi_kv", lambda chiave: json.dumps(consegna_finta()).encode() if chiave == "consegna_G10_DAVIDE" else None)
    monkeypatch.setattr(bt, "scrivi_kv", lambda chiave, corpo, scadenza_s=None: eventi.append("kv"))
    monkeypatch.setattr(bt, "leggi_giocate_foglio", foglio_con_davide)
    monkeypatch.setattr(bt, "scrivi_quota_nel_foglio", lambda n, q: eventi.append(("foglio", n, q)))
    monkeypatch.setattr(bt, "esegui_calcolo_risultati", lambda g, **k: eventi.append(("calcolo", g)) or "ok")
    monkeypatch.setattr(bt, "programma_pubblicazione", lambda context: eventi.append("pubblica"))

    stato, corpo = bt.correzione_dal_sito({"id": ADMIN_DI_TEST, "nome": "Silvio"},
                                          {"giocatore": "davide", "giornata": 10, "argomenti": ["3", "quota", "1,85"]})
    assert stato == 200 and corpo["corretta"] is True
    assert eventi == [("foglio", 5, "1,85"), "kv", ("calcolo", 10), "pubblica"]
    assert corpo["consegna"]["righe"][2]["quota"] == 1.85
    assert any("ricalcolati" in m for m in corpo["messaggi"])
    assert [c for c, _ in avvisi] == [777], "solo l'ALTRO admin riceve l'avviso su Telegram"
    assert "dal sito" in avvisi[0][1]


class TestFrenoCodiciSconosciuti:
    """Verifica di conformita' del 07/11/2026, problema 25: codici inventati a raffica."""

    def test_oltre_il_tetto_al_minuto_si_risponde_429_senza_leggere_kv(self, monkeypatch):
        import bot_telegram as bt
        monkeypatch.setattr(bt, "_codici_sconosciuti", [])
        letture = []
        monkeypatch.setattr(bt, "leggi_kv", lambda chiave: letture.append(chiave))
        for _ in range(bt.MAX_CODICI_SCONOSCIUTI_MINUTO):
            assert bt.sessione_admin("Bearer " + "a" * 32) is None
        assert bt.troppi_codici_sconosciuti()
        cliente = bt.app_web.test_client()
        r = cliente.post("/admin/chi-sono", headers={"Authorization": "Bearer " + "b" * 32})
        assert r.status_code == 429 and len(letture) == bt.MAX_CODICI_SCONOSCIUTI_MINUTO

    def test_dopo_un_minuto_si_riparte(self, monkeypatch):
        import bot_telegram as bt
        monkeypatch.setattr(bt, "_codici_sconosciuti", [])
        for _ in range(bt.MAX_CODICI_SCONOSCIUTI_MINUTO):
            bt.segna_codice_sconosciuto(adesso=100.0)
        assert bt.troppi_codici_sconosciuti(adesso=130.0)
        assert not bt.troppi_codici_sconosciuti(adesso=161.0)
