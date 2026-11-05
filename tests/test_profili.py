"""
Test della sezione `profili` dello snapshot (scheda «Il mio andamento»).

La regola: i numeri dei profili devono COINCIDERE con quelli che il sito mostra
in Classifica e Statistiche (stesso ranking, stessi vinte/totali, stessa
percentuale), e gli esiti non decisi non contano ne' come vinti ne' come persi.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import pytest

import dati_finti as dati
import statistiche as st
from dati_finti import PERSA, VINTA, IN_CORSO, DA_VERIFICARE, ANNULLATA


def snap(classifica, cassa, giocate, giornate=range(1, 4)):
    return st.costruisci_snapshot(classifica, cassa, giocate, dati.partite_fd(giornate), dati.ADESSO)


def profilo(s, nome):
    return next(p for p in s["profili"] if p["nome"] == nome)


@pytest.fixture(scope="module")
def stagione():
    return st.costruisci_snapshot(*dati.dataset_stagione())


@pytest.fixture(scope="module")
def base():
    return st.costruisci_snapshot(*dati.dataset_base())


def test_gruppo_pronostico():
    atteso = {"1": "1", "x": "X", "2": "2", "1X": "1X", "X2": "X2", "12": "12", "OVER_2.5": "over",
              "UNDER_1.5": "under", "GOAL": "goal", "NOGOAL": "nogoal", "PARI": "pari_dispari",
              "DISPARI": "pari_dispari", "1+OVER_2.5": "combinato", "MULTIGOL_1": "altro",
              "1 (ANNULLATA ECCESSO)": None, "OVER_2.5 (ANNULLATA ECCESSO)": None}
    for pron, gruppo in atteso.items():
        assert st.gruppo_pronostico(pron) == gruppo, pron


def test_un_profilo_per_attivo_nello_stesso_ordine_della_classifica(stagione):
    assert [p["nome"] for p in stagione["profili"]] == [g["nome"] for g in stagione["classifica"]["giocatori"]]


def test_posizione_finale_uguale_alla_classifica(stagione):
    # L'ultima posizione dell'andamento e' la posizione che la Classifica mostra: stesso ranking.
    for g in stagione["classifica"]["giocatori"]:
        p = profilo(stagione, g["nome"])
        assert len(p["posizioni"]) == len(g["punti_per_giornata"]) == 38
        assert p["posizioni"][-1] == g["posizione"], g["nome"]


def test_posizione_prima_dell_ultima_giornata_coerente_con_la_variazione(stagione):
    # variazione_posizione = posizione prima - posizione ora (stesso spareggio).
    for g in stagione["classifica"]["giocatori"]:
        p = profilo(stagione, g["nome"])
        assert p["posizioni"][-2] - p["posizioni"][-1] == g["variazione_posizione"], g["nome"]


def test_pronostici_uguali_alla_tabella_statistiche(stagione):
    stat = {s["nome"]: s for s in stagione["statistiche"]["giocatori"]}
    for p in stagione["profili"]:
        s = stat[p["nome"]]
        assert p["pronostici"] == {"vinte": s["vinte"], "totali": s["totali"], "win_rate": s["win_rate"]}


def test_le_ripartizioni_sommano_ai_totali(stagione):
    for p in stagione["profili"]:
        assert sum(t["totali"] for t in p["per_tipologia"]) == p["pronostici"]["totali"]
        assert sum(t["vinte"] for t in p["per_tipologia"]) == p["pronostici"]["vinte"]
        assert sum(t["totali"] for t in p["per_pronostico"]) == p["pronostici"]["totali"]
        assert [t["tipologia"] for t in p["per_tipologia"]] == ["combo", "fisse", "doppie_chance", "variabili"]


def test_esiti_non_decisi_non_contano():
    giocate = [dati.INTESTAZIONE_GIOCATE] + dati.schedina(
        1, "PAOLO", esiti=[VINTA, PERSA, IN_CORSO, DA_VERIFICARE, ANNULLATA] + [VINTA] * 5)
    classifica = dati.classifica_valori([("PAOLO", [20])])
    s = snap(classifica, dati.cassa_valori(), giocate, [1])
    p = profilo(s, "PAOLO")
    assert p["pronostici"]["totali"] == 7 and p["pronostici"]["vinte"] == 6
    assert sum(t["totali"] for t in p["per_pronostico"]) == 7


def test_giornata_migliore_e_peggiore_e_pareggi():
    giocate = [dati.INTESTAZIONE_GIOCATE] + dati.schedina(1, "PAOLO") + dati.schedina(1, "DARIO")
    classifica = dati.classifica_valori([("PAOLO", [10, 30, None, 30, 5, 5]), ("DARIO", [7, 7, 7])])
    s = snap(classifica, dati.cassa_valori(), giocate, [1])
    p = profilo(s, "PAOLO")
    assert p["giornata_migliore"] == {"giornata": 2, "punti": 30}      # pareggio: la prima
    assert p["giornata_peggiore"] == {"giornata": 5, "punti": 5}       # il null non e' uno 0
    d = profilo(s, "DARIO")
    assert d["giornata_migliore"] == {"giornata": 1, "punti": 7} and d["giornata_peggiore"] is None


def test_schedine_vinte_e_versamenti_da_cassa(base):
    p = profilo(base, "PAOLO")
    assert p["schedine"] == {"giocate": 3, "vinte": 2, "vincite": 1600.0, "versato_cassa": 800.0}
    assert profilo(base, "DARIO")["schedine"] == {"giocate": 3, "vinte": 0, "vincite": 0.0, "versato_cassa": 0.0}


def test_squadre_solo_con_campione_solido():
    # 2 pronostici non bastano (mai una percentuale su due partite); chi ha vinto sempre non e' fra le peggiori.
    migliori, peggiori = st._squadre_profilo({"A": (2, 2), "B": (3, 3), "C": (1, 4), "D": (0, 3), "E": (2, 3)})
    assert [x["squadra"] for x in migliori] == ["B", "E", "C"]
    assert [x["squadra"] for x in peggiori] == ["D"]
    assert st._squadre_profilo({"A": (2, 2)}) == ([], [])


def test_squadre_stagione_soglia_e_niente_doppioni(stagione):
    for p in stagione["profili"]:
        voci = p["squadre_migliori"] + p["squadre_peggiori"]
        assert len({v["squadra"] for v in voci}) == len(voci)
        assert len(p["squadre_migliori"]) <= 3 and len(p["squadre_peggiori"]) <= 3
        for v in voci:
            assert v["totali"] >= st.MIN_PRONOSTICI_SQUADRA
        assert all(v["vinte"] > 0 for v in p["squadre_migliori"])
        assert all(v["vinte"] < v["totali"] for v in p["squadre_peggiori"])
        tassi = [v["vinte"] / v["totali"] for v in p["squadre_migliori"]]
        assert tassi == sorted(tassi, reverse=True)


def test_peso_a_fine_stagione_resta_piccolo(stagione):
    peso = len(json.dumps(stagione["profili"], separators=(",", ":"), ensure_ascii=False).encode())
    assert peso < 40_000, peso


def test_senza_giocate_non_si_rompe():
    classifica = dati.classifica_valori([("PAOLO", []), ("DARIO", [])])
    s = snap(classifica, dati.cassa_valori(), [dati.INTESTAZIONE_GIOCATE, dati.riga_giocata(1, "PAOLO", dati.nome_foglio(1, 0))], [1])
    for p in s["profili"]:
        assert p["posizioni"] == []
