"""
Quota esatta dal bot: /correggi NOME <riga> quota 1,85.

Perche' (06/11/2026): le schedine del sito della Giornata 11 avevano solo la stella
(«quota >= 3,50»), quindi nel foglio la quota era 3,50 o vuota. Gli admin devono poter
scrivere la quota vera di ogni evento di ogni giocatore anche DOPO che la schedina e'
entrata nel foglio, perche' e' da li' che si calcolano i punti (stella = punti doppi).

Proprieta' bloccate:
1. la quota si legge in formato italiano e un valore assurdo non passa mai;
2. la stella segue la quota (da 3,50 in su), non il contrario;
3. dopo l'importazione si scrive SOLO la cella Quota della riga giusta, trovata con
   abbina_partita; se le righe candidate non sono esattamente una non si scrive niente;
4. il foglio viene prima della copia del sito, e poi si ricalcola la giornata.
"""
import asyncio
import json
import os
import sys
from types import SimpleNamespace

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import pytest

import bot_telegram as bt
from conftest import ADMIN_DI_TEST
from test_schedine_sito import consegna_finta, partita


class TestQuotaDaAdmin:
    @pytest.mark.parametrize("testo,atteso", [("1,85", 1.85), ("1.85", 1.85), ("12", 12.0), (" 3,5 ", 3.5),
                                              ("1000", 1000.0), ("1,01", 1.01)])
    def test_quote_valide(self, testo, atteso):
        assert bt.quota_da_admin(testo) == atteso

    @pytest.mark.parametrize("testo", ["1", "0,5", "1001", "abc", "1,855", "1.674,56", "-2", "", "1,8x"])
    def test_quote_non_valide_non_passano(self, testo):
        assert bt.quota_da_admin(testo) is None


class TestCorrezioneQuota:
    def test_scrive_la_quota_e_la_stella_la_segue(self):
        c = consegna_finta()
        nuova, cosa = bt.applica_correzione(c, ["3", "quota", "1,85"])
        assert nuova["righe"][2]["quota"] == 1.85 and nuova["righe"][2]["quota_alta"] is False
        assert "nessuna -> 1,85" in cosa
        nuova, cosa = bt.applica_correzione(nuova, ["3", "quota", "3,50"])
        assert nuova["righe"][2]["quota_alta"] is True and "1,85 -> 3,50" in cosa
        assert c["righe"][2].get("quota") is None, "l'originale non va toccato"

    def test_riga_che_aveva_solo_la_stella(self):
        c = consegna_finta()
        c["righe"][0]["quota_alta"] = True
        nuova, cosa = bt.applica_correzione(c, ["1", "quota", "4,20"])
        assert "3,50 (solo stella) -> 4,20" in cosa and nuova["righe"][0]["quota_alta"] is True

    def test_la_stella_non_si_spegne_a_mano_se_c_e_la_quota_esatta(self):
        c = consegna_finta()
        c["righe"][1].update(quota=4.0, quota_alta=True)
        with pytest.raises(ValueError, match="quota esatta"):
            bt.applica_correzione(c, ["2", "quota"])

    def test_il_toggle_della_stella_resta_per_le_righe_senza_quota(self):
        nuova, _ = bt.applica_correzione(consegna_finta(), ["2", "quota"])
        assert nuova["righe"][1]["quota_alta"] is True

    def test_quota_non_valida(self):
        with pytest.raises(ValueError, match="Quota non valida"):
            bt.applica_correzione(consegna_finta(), ["3", "quota", "0,9"])

    def test_all_importazione_va_nel_foglio(self):
        nuova, _ = bt.applica_correzione(consegna_finta(), ["3", "quota", "1,85"])
        assert bt.quota_per_foglio(nuova["righe"][2]) == "1,85"


PARTITE = [partita(900 + i, 10, "2026-10-30T19:45:00Z", casa=f"Casa{i}", ospite=f"Ospite{i}") for i in range(10)]


def foglio_con_davide(doppia=False):
    righe = [["Giornata", "Giocatore", "Partita", "Tipologia", "Pronostico", "Quota", "Esito", "Vincita"],
             ["Giornata 10", "MARIO", "Casa2 - Ospite2", "Fisse", "X", "3,10"]]
    for i, r in enumerate(consegna_finta()["righe"]):
        righe.append(["Giornata 10", "DAVIDE", r["partita"], "Fisse", r["pronostico"], "", "", "150,5" if i == 0 else ""])
    if doppia:
        righe.append(["Giornata 10", "DAVIDE", "Casa2-Ospite2", "Fisse", "X"])
    return righe


class TestRigaFoglioDellaPartita:
    def test_trova_la_riga_del_giocatore_e_della_partita(self):
        # intestazione = 1, MARIO = 2, DAVIDE riga 1 = 3, ... DAVIDE riga 3 (Casa2) = 5
        assert bt.riga_foglio_della_partita(foglio_con_davide(), "davide", 10, 902, PARTITE) == 5

    def test_due_righe_candidate_non_si_indovina(self):
        with pytest.raises(ValueError, match="2 righe"):
            bt.riga_foglio_della_partita(foglio_con_davide(doppia=True), "DAVIDE", 10, 902, PARTITE)

    def test_altra_giornata_o_altro_giocatore_non_conta(self):
        with pytest.raises(ValueError, match="0 righe"):
            bt.riga_foglio_della_partita(foglio_con_davide(), "DAVIDE", 1, 902, PARTITE)
        with pytest.raises(ValueError, match="0 righe"):
            bt.riga_foglio_della_partita(foglio_con_davide(), "PAOLO", 10, 902, PARTITE)


class TestCorreggiDopoImportazione:
    def _esegui(self, monkeypatch, argomenti, foglio, fallisce_kv=False):
        bt.ADMIN_IDS = [ADMIN_DI_TEST, 777]
        eventi, inviati, scritte_kv = [], [], {}
        partite = PARTITE + [partita(2, 11, "2099-11-06T19:45:00Z")]
        monkeypatch.setattr(bt, "pubblicazione_attiva", lambda: True)
        monkeypatch.setattr(bt, "partite_football_data", lambda *a, **k: partite)
        monkeypatch.setattr(bt, "leggi_kv", lambda chiave: json.dumps(consegna_finta()).encode() if chiave == "consegna_G10_DAVIDE" else None)

        def scrivi_kv(chiave, corpo, scadenza_s=None):
            if fallisce_kv:
                raise RuntimeError("KV giu'")
            eventi.append("kv"); scritte_kv[chiave] = json.loads(corpo)
        monkeypatch.setattr(bt, "scrivi_kv", scrivi_kv)
        monkeypatch.setattr(bt, "leggi_giocate_foglio", lambda: foglio)
        monkeypatch.setattr(bt, "scrivi_quota_nel_foglio", lambda n, q: eventi.append(("foglio", n, q)))
        monkeypatch.setattr(bt, "esegui_calcolo_risultati", lambda g, **k: eventi.append(("calcolo", g)) or "ok")
        monkeypatch.setattr(bt, "programma_pubblicazione", lambda context: eventi.append("pubblica"))

        async def send_message(chat_id, text, **_):
            inviati.append((chat_id, text))
        update = SimpleNamespace(effective_user=SimpleNamespace(id=ADMIN_DI_TEST, full_name="Silvio", first_name="Silvio"))
        asyncio.run(bt.correggi_command(update, SimpleNamespace(args=argomenti, bot=SimpleNamespace(send_message=send_message))))
        return eventi, inviati, scritte_kv

    def test_quota_esatta_scritta_nel_foglio_poi_sito_poi_ricalcolo(self, monkeypatch):
        eventi, inviati, kv = self._esegui(monkeypatch, ["davide", "3", "quota", "1,85"], foglio_con_davide())
        assert eventi == [("foglio", 5, "1,85"), "kv", ("calcolo", 10), "pubblica"]
        assert kv["consegna_G10_DAVIDE"]["righe"][2]["quota"] == 1.85
        assert any("riga 5" in t for _, t in inviati)
        assert any(c == 777 and "DAVIDE" in t for c, t in inviati), "l'altro admin deve saperlo: tocca i punti"

    def test_le_altre_correzioni_dopo_l_importazione_restano_rifiutate(self, monkeypatch):
        eventi, inviati, kv = self._esegui(monkeypatch, ["davide", "3", "GG"], foglio_con_davide())
        assert eventi == [] and kv == {}
        assert "gia' nel foglio" in inviati[0][1] and "quota" in inviati[0][1]

    def test_riga_ambigua_nel_foglio_non_scrive_niente(self, monkeypatch):
        eventi, inviati, kv = self._esegui(monkeypatch, ["davide", "3", "quota", "1,85"], foglio_con_davide(doppia=True))
        assert eventi == [] and kv == {}
        assert "NON cambiata" in inviati[0][1]

    def test_quota_non_valida_non_tocca_il_foglio(self, monkeypatch):
        eventi, inviati, kv = self._esegui(monkeypatch, ["davide", "3", "quota", "0"], foglio_con_davide())
        assert eventi == [] and kv == {}

    def test_prima_dell_importazione_cambia_solo_il_sito(self, monkeypatch):
        eventi, inviati, kv = self._esegui(monkeypatch, ["davide", "3", "quota", "1,85"], [["Giornata", "Giocatore"]])
        assert eventi == ["kv"]
        assert kv["consegna_G10_DAVIDE"]["righe"][2]["quota"] == 1.85

    def test_se_il_sito_non_si_aggiorna_il_foglio_resta_e_si_ricalcola(self, monkeypatch):
        eventi, inviati, kv = self._esegui(monkeypatch, ["davide", "3", "quota", "1,85"], foglio_con_davide(), fallisce_kv=True)
        assert eventi == [("foglio", 5, "1,85"), ("calcolo", 10), "pubblica"]
        assert any("scritta nel foglio" in t and "punti sono giusti" in t for _, t in inviati)
        assert not any("non salvata" in t for _, t in inviati), "non dire 'non salvata' quando il foglio e' gia' cambiato"
