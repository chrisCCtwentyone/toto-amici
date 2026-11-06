"""
Risultati inseriti a mano: devono valere a OGNI calcolo, non solo in quello
lanciato dall'admin.

Incidente 06/11/2026 (G11): Salvatore inserisce Venezia 2-1 Udinese alle 22:39;
6 schedine del sito entrano nel calcolo solo dopo (correzione delle righe senza
quota) e il «Ricalcola» successivo, con Football-Data ancora senza il risultato,
le lascia IN CORSO. Il 2-1 viveva solo dentro quella singola chiamata.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import pytest

import bot_telegram as bt
from tests.test_invarianti import FakeService, _ValuesCheRicordaIValori, _come_la_restituisce_sheets

VENEZIA, UDINESE = "Venezia FC", "Udinese Calcio"
INTESTAZIONE = ["Giornata", "Giocatore", "Partita", "Tipologia", "Pronostico", "Quota", "Esito", "Vincita", "Punti"]


def _fd(status="TIMED", casa=0, ospite=0):
    """La partita come la restituisce Football-Data, con tutti i campi."""
    return {
        "id": 558537, "utcDate": "2026-11-06T19:45:00Z", "status": status,
        "homeTeam": {"id": 454, "name": VENEZIA, "shortName": "Venezia", "tla": "VEN"},
        "awayTeam": {"id": 115, "name": UDINESE, "shortName": "Udinese", "tla": "UDI"},
        "score": {"winner": None, "fullTime": {"home": casa, "away": ospite}},
    }


MANUALE = {"casa": VENEZIA, "ospite": UDINESE, "gol_casa": 2, "gol_ospite": 1}


class TestApplicaRisultatiManuali:
    def test_sostituisce_stato_e_punteggio_e_tiene_gli_altri_campi(self):
        [m] = bt.applica_risultati_manuali([_fd()], [MANUALE])
        assert m["status"] == "FINISHED" and m["score"]["fullTime"] == {"home": 2, "away": 1}
        assert m["homeTeam"]["shortName"] == "Venezia" and m["id"] == 558537, "l'abbinamento dei nomi ha bisogno di shortName"

    def test_vince_anche_su_un_finished_di_football_data(self):
        [m] = bt.applica_risultati_manuali([_fd("FINISHED", 1, 1)], [MANUALE])
        assert m["score"]["fullTime"] == {"home": 2, "away": 1}

    def test_senza_football_data_aggiunge_la_partita(self):
        [m] = bt.applica_risultati_manuali([], [MANUALE])
        assert m["homeTeam"]["name"] == VENEZIA and m["status"] == "FINISHED"

    def test_non_tocca_l_elenco_originale_ne_le_altre_partite(self):
        altra = {**_fd(), "id": 1, "homeTeam": {"name": "AS Roma"}, "awayTeam": {"name": "SS Lazio"}}
        originali = [_fd(), altra]
        nuovi = bt.applica_risultati_manuali(originali, [MANUALE])
        assert originali[0]["status"] == "TIMED"
        assert nuovi[1] is altra

    def test_a_parita_di_partita_vince_l_ultimo(self):
        [m] = bt.applica_risultati_manuali([_fd()], [MANUALE, {**MANUALE, "gol_casa": 3}])
        assert m["score"]["fullTime"] == {"home": 3, "away": 1}


class _ServiceConStato(FakeService):
    """FakeService con un foglio Stato vero (in memoria) e un foglio Giocate."""

    def __init__(self, giocate, stato=None):
        super().__init__(giocate)
        self.values_obj = _ValuesConStato(giocate, stato or {})

    def get(self, **kw):
        class _R:
            def execute(self_inner, **kwargs):
                return {"sheets": [{"properties": {"sheetId": 0, "title": "Giocate"}},
                                   {"properties": {"sheetId": 1, "title": "Stato"}}]}
        return _R()


class _ValuesConStato(_ValuesCheRicordaIValori):
    def __init__(self, righe, stato):
        super().__init__(righe)
        self.stato = dict(stato)

    def get(self, spreadsheetId, range):
        if range.startswith("Stato"):
            dati = [["Chiave", "Valore"]] + [[k, v] for k, v in self.stato.items()]

            class _R:
                def execute(self_inner, **kwargs):
                    return {"values": dati}
            return _R()
        return super().get(spreadsheetId, range)

    def update(self, spreadsheetId, range, valueInputOption, body):
        if range.startswith("Stato"):
            self.stato = {r[0]: r[1] for r in body["values"][1:]}
        return super().update(spreadsheetId, range, valueInputOption, body)


def _giocate():
    righe = [INTESTAZIONE,
             ["Giornata 11", "CECILIA", "Venezia - Udinese", "Variabili", "GOAL", "1,87", "", "1613,62", ""],
             # schedina del sito importata dopo: senza quota
             ["Giornata 11", "DARIO", "Venezia-Udinese", "Variabili", "UNDER_2.5", "", "", "1442,78", ""],
             ["Giornata 11", "MIRKO", "Venezia-Udinese", "Variabili", "GOAL", "", "", "", ""]]
    return [_come_la_restituisce_sheets(r) for r in righe]


class TestRisultatoManualeMemorizzato:
    def test_il_ricalcolo_successivo_usa_il_risultato_manuale(self, monkeypatch):
        """Il caso del 06/11: Football-Data ancora TIMED, il manuale salvato decide."""
        stato = {bt.CHIAVE_RISULTATI_MANUALI: json.dumps({"11": [MANUALE]})}
        service = _ServiceConStato(_giocate(), stato)
        monkeypatch.setattr(bt, "connetti_sheets", lambda: service)
        bt.esegui_calcolo_risultati("11", matches_api=[_fd("TIMED")])
        v = service.values_obj.valori
        assert "VINTA" in v["Giocate!G2"]
        assert "PERSA" in v["Giocate!G3"], "2-1 sono tre gol: UNDER 2.5 perde"
        assert "VINTA" in v["Giocate!G4"] and v["Giocate!I4"] == 2

    def test_il_manuale_di_un_altra_giornata_non_conta(self, monkeypatch):
        stato = {bt.CHIAVE_RISULTATI_MANUALI: json.dumps({"10": [MANUALE]})}
        service = _ServiceConStato(_giocate(), stato)
        monkeypatch.setattr(bt, "connetti_sheets", lambda: service)
        bt.esegui_calcolo_risultati("11", matches_api=[_fd("TIMED")])
        assert all("CORSO" in service.values_obj.valori[f"Giocate!G{i}"] for i in (2, 3, 4))

    def test_applica_risultato_manuale_lo_salva_e_lo_applica(self, monkeypatch):
        service = _ServiceConStato(_giocate())
        monkeypatch.setattr(bt, "connetti_sheets", lambda: service)

        class _Risposta:
            def json(self):
                return {"matches": [_fd("TIMED")]}
        monkeypatch.setattr(bt, "richiedi_con_retry", lambda *a, **k: _Risposta())

        bt.applica_risultato_manuale("11", VENEZIA, UDINESE, 2, 1)
        assert json.loads(service.values_obj.stato[bt.CHIAVE_RISULTATI_MANUALI]) == {"11": [MANUALE]}
        assert "VINTA" in service.values_obj.valori["Giocate!G2"]

        # reinserito giusto dopo un errore di battitura: sostituisce, non aggiunge
        bt.applica_risultato_manuale("11", VENEZIA, UDINESE, 1, 1)
        assert json.loads(service.values_obj.stato[bt.CHIAVE_RISULTATI_MANUALI]) == {"11": [{**MANUALE, "gol_casa": 1}]}

    def test_se_lo_stato_non_si_scrive_il_risultato_vale_lo_stesso(self, monkeypatch):
        service = _ServiceConStato(_giocate())
        monkeypatch.setattr(bt, "connetti_sheets", lambda: service)
        monkeypatch.setattr(bt, "salva_risultato_manuale", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("503")))

        class _Risposta:
            def json(self):
                return {"matches": [_fd("TIMED")]}
        monkeypatch.setattr(bt, "richiedi_con_retry", lambda *a, **k: _Risposta())
        bt.applica_risultato_manuale("11", VENEZIA, UDINESE, 2, 1)
        assert "VINTA" in service.values_obj.valori["Giocate!G2"]

    def test_il_risultato_appena_inserito_vince_su_uno_vecchio_salvato(self, monkeypatch):
        stato = {bt.CHIAVE_RISULTATI_MANUALI: json.dumps({"11": [{**MANUALE, "gol_casa": 0, "gol_ospite": 0}]})}
        service = _ServiceConStato(_giocate(), stato)
        monkeypatch.setattr(bt, "connetti_sheets", lambda: service)
        monkeypatch.setattr(bt, "salva_risultato_manuale", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("503")))

        class _Risposta:
            def json(self):
                return {"matches": [_fd("TIMED")]}
        monkeypatch.setattr(bt, "richiedi_con_retry", lambda *a, **k: _Risposta())
        bt.applica_risultato_manuale("11", VENEZIA, UDINESE, 2, 1)
        assert "PERSA" in service.values_obj.valori["Giocate!G3"], "ha vinto il vecchio 0-0 salvato"

    @pytest.mark.parametrize("rovinato", ["non json", "[1,2]", '{"11": "x"}', '{"11": [{"casa": "A"}]}'])
    def test_un_valore_rovinato_non_ferma_il_calcolo(self, rovinato, monkeypatch):
        service = _ServiceConStato(_giocate(), {bt.CHIAVE_RISULTATI_MANUALI: rovinato})
        monkeypatch.setattr(bt, "connetti_sheets", lambda: service)
        bt.esegui_calcolo_risultati("11", matches_api=[_fd("TIMED")])
        assert all("CORSO" in service.values_obj.valori[f"Giocate!G{i}"] for i in (2, 3, 4))


def test_azzerati_a_fine_stagione():
    """Regola dello stato persistente: la Giornata 11 dell'anno dopo e' un'altra partita."""
    sorgente = open(bt.__file__, encoding="utf-8").read()
    blocco = sorgente[sorgente.index("def archivia_stagione("):sorgente.index("def saldo_cassa(")]
    assert "CHIAVE_RISULTATI_MANUALI" in blocco
