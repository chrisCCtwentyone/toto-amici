"""
Test di INVARIANTE: non verificano un caso specifico, ma regole che non devono
mai rompersi, provate su tutte le combinazioni sensate.

Perché esistono (Sessione 13): il bug della giornata confrontata per sottostringa
è passato inosservato per settimane pur avendo 145 test verdi, perché tutti i test
guardavano *un* caso alla volta e nessuno chiedeva «ricalcolare la giornata N può
toccare righe di un'altra giornata?». Un test di invariante lo avrebbe fatto
fallire subito, invece di lasciarlo esplodere alla Giornata 10 sui dati veri.

Regola pratica: quando si scopre un bug, oltre al test sul caso specifico
chiedersi se esiste una *proprietà* più generale da bloccare qui.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import pytest

import bot_telegram as bt


SQUADRE = [
    ("AC Milan", "Milan"), ("FC Internazionale Milano", "Inter"),
    ("Juventus FC", "Juventus"), ("SSC Napoli", "Napoli"),
    ("AS Roma", "Roma"), ("SS Lazio", "Lazio"),
]


class _Esec:
    def execute(self, **kwargs):
        return {}


class FakeValues:
    def __init__(self, righe):
        self._righe = righe
        self.celle_scritte = []
        self.cassa_scritta = []

    def get(self, spreadsheetId, range):
        dati = self._righe if "Giocate" in range else [["Giocatore", "Punti Totali"]]

        class _R:
            def execute(self_inner, **kwargs):
                return {"values": dati}
        return _R()

    def batchUpdate(self, spreadsheetId, body):
        for d in body["data"]:
            self.celle_scritte.append(d["range"])
        return _Esec()

    def update(self, spreadsheetId, range, valueInputOption, body):
        return _Esec()

    def append(self, spreadsheetId, range, valueInputOption, body):
        self.cassa_scritta.extend(body["values"])
        return _Esec()


class FakeService:
    def __init__(self, righe):
        self.values_obj = FakeValues(righe)

    def spreadsheets(self):
        return self

    def values(self):
        return self.values_obj

    def get(self, **kw):
        class _R:
            def execute(self_inner, **kwargs):
                return {"sheets": [{"properties": {"sheetId": 0, "title": "Giocate"}}]}
        return _R()

    def batchUpdate(self, **kw):
        return _Esec()


def _match(casa, ospite, gc, go, status="FINISHED"):
    return {
        "homeTeam": {"name": casa[0], "shortName": casa[1]},
        "awayTeam": {"name": ospite[0], "shortName": ospite[1]},
        "status": status,
        "score": {"fullTime": {"home": gc, "away": go}},
    }


def _stagione_completa():
    """Righe realistiche per 38 giornate: le stesse squadre si ripetono
    all'andata e al ritorno con casa/trasferta invertiti, che è esattamente
    la condizione in cui il bug della sottostringa faceva danni."""
    righe = [["Giornata", "Giocatore", "Partita", "Tipologia", "Pronostico", "Quota", "Esito", "Vincita", "Punti"]]
    for g in range(1, 39):
        # andata nella prima metà, ritorno (invertito) nella seconda
        casa, ospite = (SQUADRE[0], SQUADRE[1]) if g <= 19 else (SQUADRE[1], SQUADRE[0])
        righe.append([f"Giornata {g}", "MARIO", f"{casa[1]} - {ospite[1]}", "Fisse", "1", "1,50", "", "", ""])
    return righe


class TestIsolamentoGiornate:
    """INVARIANTE: ricalcolare la giornata N tocca solo righe della giornata N."""

    @pytest.mark.parametrize("giornata", list(range(1, 39)))
    def test_ricalcolo_tocca_solo_la_propria_giornata(self, giornata, monkeypatch):
        righe = _stagione_completa()
        service = FakeService(righe)
        monkeypatch.setattr(bt, "connetti_sheets", lambda: service)

        casa, ospite = (SQUADRE[0], SQUADRE[1]) if giornata <= 19 else (SQUADRE[1], SQUADRE[0])
        bt.esegui_calcolo_risultati(str(giornata), matches_api=[_match(casa, ospite, 2, 0)])

        # La riga della giornata N è alla posizione N+1 del foglio (1 = intestazione)
        riga_attesa = giornata + 1
        righe_toccate = {int(r.split("!")[1][1:]) for r in service.values_obj.celle_scritte}
        assert righe_toccate <= {riga_attesa}, (
            f"Ricalcolando la Giornata {giornata} sono state toccate anche le righe "
            f"{sorted(righe_toccate - {riga_attesa})}, che appartengono ad altre giornate"
        )

    def test_nessuna_giornata_ne_seleziona_un_altra(self):
        """La stessa invariante a livello di funzione di confronto: nessun numero
        di giornata deve mai riconoscere l'etichetta di un'altra giornata."""
        for g in range(1, 39):
            for altra in range(1, 39):
                atteso = (g == altra)
                risultato = bt.riga_e_della_giornata(f"Giornata {altra}", g)
                assert risultato is atteso, (
                    f"giornata {g} vs etichetta 'Giornata {altra}': "
                    f"atteso {atteso}, ottenuto {risultato}"
                )


class TestInvariantiPunteggio:
    """INVARIANTI sul calcolo dei punti, provate su tutti i risultati plausibili."""

    PRONOSTICI_VALIDI = ["1", "X", "2", "1X", "X2", "12", "GOAL", "NOGOAL",
                         "PARI", "DISPARI", "OVER_2.5", "UNDER_2.5"]

    @pytest.mark.parametrize("gc", range(0, 5))
    @pytest.mark.parametrize("go", range(0, 5))
    def test_ogni_pronostico_valido_ha_sempre_un_esito_deciso(self, gc, go):
        """Un pronostico riconosciuto non deve MAI finire in DA VERIFICARE:
        quello stato è riservato a ciò che il sistema non sa interpretare."""
        for p in self.PRONOSTICI_VALIDI:
            esito = bt.controlla_esito(p, gc, go)
            assert esito in ("✅ VINTA", "❌ PERSA"), (
                f"{p} su {gc}-{go} ha dato {esito}"
            )

    @pytest.mark.parametrize("gc", range(0, 4))
    @pytest.mark.parametrize("go", range(0, 4))
    def test_esiti_complementari_non_possono_vincere_entrambi(self, gc, go):
        """1/X/2 sono mutuamente esclusivi, come GOAL/NOGOAL e PARI/DISPARI:
        su uno stesso risultato ne può vincere esattamente uno."""
        for coppia in (["1", "X", "2"], ["GOAL", "NOGOAL"], ["PARI", "DISPARI"],
                       ["OVER_2.5", "UNDER_2.5"]):
            vincenti = [p for p in coppia if "VINTA" in bt.controlla_esito(p, gc, go)]
            assert len(vincenti) == 1, (
                f"su {gc}-{go} il gruppo {coppia} ha {len(vincenti)} vincenti: {vincenti}"
            )

    @pytest.mark.parametrize("gc", range(0, 4))
    @pytest.mark.parametrize("go", range(0, 4))
    def test_la_doppia_chance_vince_se_vince_una_delle_due(self, gc, go):
        """1X deve vincere esattamente quando vince 1 oppure X, e così le altre."""
        for doppia, singoli in (("1X", ["1", "X"]), ("X2", ["X", "2"]), ("12", ["1", "2"])):
            doppia_vince = "VINTA" in bt.controlla_esito(doppia, gc, go)
            singolo_vince = any("VINTA" in bt.controlla_esito(s, gc, go) for s in singoli)
            assert doppia_vince == singolo_vince, (
                f"su {gc}-{go}: {doppia} vince={doppia_vince} ma {singoli} vince={singolo_vince}"
            )

    @pytest.mark.parametrize("quota", ["1,50", "3,49", "3,50", "5,00"])
    def test_i_punti_non_sono_mai_negativi_ne_assurdi(self, quota):
        for p in self.PRONOSTICI_VALIDI + ["1+GOAL", "X2+OVER_2.5"]:
            punti = bt.calcola_punteggio_partita(p, bt.estrai_numero(quota))
            assert 0 <= punti <= 12, f"{p} @{quota} -> {punti} punti"


class TestInvariantiScritture:
    """INVARIANTI su cosa il bot può scrivere su Sheets."""

    def test_una_partita_non_giocata_non_paga_mai_la_cassa(self, monkeypatch):
        """Nessuno stato diverso da FINISHED può generare un movimento di cassa."""
        for stato in ("TIMED", "SCHEDULED", "IN_PLAY", "PAUSED", "POSTPONED", "SUSPENDED", "CANCELLED"):
            righe = [
                ["Giornata", "Giocatore", "Partita", "Tipologia", "Pronostico", "Quota", "Esito", "Vincita", "Punti"],
                ["Giornata 7", "MARIO", "Milan - Inter", "Fisse", "1", "1,50", "", "1.000,00", ""],
            ]
            service = FakeService(righe)
            monkeypatch.setattr(bt, "connetti_sheets", lambda: service)
            bt.esegui_calcolo_risultati(
                "7", matches_api=[_match(SQUADRE[0], SQUADRE[1], None, None, status=stato)]
            )
            assert service.values_obj.cassa_scritta == [], (
                f"stato {stato} ha generato un pagamento in Cassa"
            )


class _ValuesCheRicordaIValori(FakeValues):
    """Come FakeValues, ma ricorda anche i valori scritti: cella -> valore."""

    def __init__(self, righe):
        super().__init__(righe)
        self.valori = {}

    def batchUpdate(self, spreadsheetId, body):
        for d in body["data"]:
            self.valori[d["range"]] = d["values"][0][0]
        return super().batchUpdate(spreadsheetId, body)


class TestInvarianteNomePartitaIllegibile:
    """INVARIANTE: una riga con un nome partita illeggibile non impedisce il
    calcolo delle altre righe della giornata e finisce DA VERIFICARE (mai vinta,
    mai persa, mai ignorata). Incidente 09/10/2026: "Atalanta Venezia" senza
    trattino faceva sollevare ValueError e saltare la giornata di TUTTI."""

    ILLEGGIBILI = ["Boh", "", "Milan - Inter - Roma", "Pippo Pluto", "-", "Milan - Torino"]

    @pytest.mark.parametrize("brutto", ILLEGGIBILI)
    def test_le_altre_righe_si_calcolano_e_quella_va_da_verificare(self, brutto, monkeypatch):
        righe = [
            ["Giornata", "Giocatore", "Partita", "Tipologia", "Pronostico", "Quota", "Esito", "Vincita", "Punti"],
            ["Giornata 7", "MARIO", "Milan - Inter", "Fisse", "1", "1,50", "", "", ""],
            ["Giornata 7", "GIOVANNI", brutto, "Fisse", "1", "1,50", "", "", ""],
            ["Giornata 7", "LUCA", "Milan Inter", "Fisse", "1", "1,50", "", "", ""],   # senza trattino ma leggibile
        ]
        service = FakeService(righe)
        service.values_obj = _ValuesCheRicordaIValori(righe)
        monkeypatch.setattr(bt, "connetti_sheets", lambda: service)

        report = bt.esegui_calcolo_risultati("7", matches_api=[_match(SQUADRE[0], SQUADRE[1], 2, 0)])

        v = service.values_obj.valori
        assert "VINTA" in v["Giocate!G2"], "la riga leggibile di MARIO non e' stata calcolata"
        assert "VINTA" in v["Giocate!G4"], "la riga senza trattino di LUCA non e' stata calcolata"
        assert v["Giocate!G3"] == bt.ESITO_DA_VERIFICARE and v["Giocate!I3"] == 0
        assert "GIOVANNI" in report and "NON INTERPRETABILI" in report
        assert "CHIUSA" not in report.split("GIOVANNI")[1].split("\n\n")[0], "schedina con riga da verificare dichiarata chiusa"
        assert all(c[0] != "Giornata 7" or "GIOVANNI" not in c[1] for c in service.values_obj.cassa_scritta)

    def test_riga_gia_chiusa_con_nome_illeggibile_resta_com_e(self, monkeypatch):
        righe = [
            ["Giornata", "Giocatore", "Partita", "Tipologia", "Pronostico", "Quota", "Esito", "Vincita", "Punti"],
            ["Giornata 7", "MARIO", "Boh", "Fisse", "1", "1,50", "✅ VINTA", "", "3"],
        ]
        service = FakeService(righe)
        service.values_obj = _ValuesCheRicordaIValori(righe)
        monkeypatch.setattr(bt, "connetti_sheets", lambda: service)
        bt.esegui_calcolo_risultati("7", matches_api=[_match(SQUADRE[0], SQUADRE[1], 0, 2)])
        assert service.values_obj.valori == {}, "una riga gia' chiusa non va riscritta"

    def test_normalizza_nomi_partite_senza_trattino(self, monkeypatch):
        class _R:
            def json(self):
                return {"matches": [{"homeTeam": {"name": "AC Milan", "shortName": "Milan"},
                                     "awayTeam": {"name": "FC Internazionale Milano", "shortName": "Inter"}}]}
        monkeypatch.setattr(bt, "richiedi_con_retry", lambda *a, **k: _R())
        evento = lambda p: {"partita": p, "pronostico": "1", "quota": 1.5}
        dati_ia = {"eventi": {"Fisse": [evento("Milan Inter"), evento("inter-milan"), evento("MILAN vs INTER"),
                                         evento("Pippo Pluto")], "Combo": [], "Doppie Chance": [], "Variabili": []}}
        fuori = json.loads(bt.normalizza_nomi_partite(json.dumps(dati_ia), 7))
        assert [e["partita"] for e in fuori["eventi"]["Fisse"]] == ["Milan - Inter"] * 3 + ["Pippo Pluto"]


class _ValuesConClassifica(FakeValues):
    """Come FakeValues, ma con una Classifica vera e la riscrittura catturata."""

    def __init__(self, righe, classifica):
        super().__init__(righe)
        self._classifica = classifica
        self.classifica_scritta = None

    def get(self, spreadsheetId, range):
        if "Classifica" not in range:
            return super().get(spreadsheetId, range)
        dati = [list(r) for r in self._classifica]

        class _R:
            def execute(self_inner, **kwargs):
                return {"values": dati}
        return _R()

    def update(self, spreadsheetId, range, valueInputOption, body):
        if range.startswith("Classifica"):
            self.classifica_scritta = body["values"]
        return _Esec()


class TestInvariantiRitirati:
    """INVARIANTE (Sessione 20): la riga di un giocatore ritirato è congelata.
    Nessun ricalcolo può cambiarne i punti, neanche se il suo nome senza
    suffisso coincide con un giocatore attivo (è il caso reale: Siracusa ha
    ereditato le schedine di Pulizzer, e un domani potrebbe tornare lo stesso nome)."""

    @pytest.mark.parametrize("giornata", [1, 2, 20])
    def test_ricalcolo_non_tocca_la_riga_del_ritirato(self, giornata, monkeypatch):
        righe = _stagione_completa()
        classifica = [
            ["Giocatore", "Punti Totali", "Giornata 1", "Giornata 2"],
            ["MARIO", "25", "15", "10"],
            ["MARIO (RITIRATO)", "90", "60", "30"],
        ]
        service = FakeService(righe)
        service.values_obj = _ValuesConClassifica(righe, classifica)
        monkeypatch.setattr(bt, "connetti_sheets", lambda: service)

        casa, ospite = (SQUADRE[0], SQUADRE[1]) if giornata <= 19 else (SQUADRE[1], SQUADRE[0])
        bt.esegui_calcolo_risultati(str(giornata), matches_api=[_match(casa, ospite, 2, 0)])

        scritta = service.values_obj.classifica_scritta
        assert scritta is not None
        ritirato = [r for r in scritta if r and r[0] == "MARIO (RITIRATO)"]
        assert len(ritirato) == 1
        assert [str(x) for x in ritirato[0] if str(x) != ""] == ["MARIO (RITIRATO)", "90", "60", "30"]
        assert len(scritta) == 3, "il ricalcolo non deve creare righe nuove per un giocatore gia' presente"


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-v"]))


# ---------------------------------------------------------------------------
# La Classifica cresce per COLONNE: Giocatore, Punti Totali, poi una colonna per
# giornata. 2 + 38 = 40 colonne, cioè fino ad AN. Un range "Classifica!A:Z"
# tiene solo le Giornate 1-24: dalla 25 il bot scrive in AA, rilegge senza AA e
# la Giornata 26 sovrascrive la 25 — perdendone i punti, senza nessun errore.
# ---------------------------------------------------------------------------
COLONNE_CLASSIFICA = 2 + 38


def _indice_colonna(lettere):
    n = 0
    for c in lettere:
        n = n * 26 + ord(c) - ord("A") + 1
    return n


@pytest.mark.parametrize("file", ["bot_telegram.py", "app.py"])
def test_ogni_lettura_della_classifica_contiene_38_giornate(file):
    import re
    percorso = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), file)
    with open(percorso, encoding="utf-8") as f:
        sorgente = f.read()
    # "Classifica!A:Z", "Classifica!A1:AN50"... "Classifica" da solo (foglio
    # intero) e "Classifica!A1" (punto di partenza di una scrittura) vanno bene.
    troppo_strette = [
        r for r in re.findall(r"Classifica![A-Z]*\d*:([A-Z]+)", sorgente)
        if _indice_colonna(r) < COLONNE_CLASSIFICA
    ]
    assert troppo_strette == [], (
        f"{file}: range della Classifica che si ferma alla colonna {troppo_strette}, "
        f"ne servono {COLONNE_CLASSIFICA}. Usa il foglio intero: range=\"Classifica\"."
    )


# ======================================================================
# SNAPSHOT del restyling (statistiche.costruisci_snapshot)
# ======================================================================
# Le stesse domande di sempre, fatte allo snapshot: ricalcolarlo puo' toccare cio' che non deve?
# L'ordine delle righe nel foglio puo' cambiare il risultato? I numeri tornano fra una sezione e l'altra?
import copy
import random

import statistiche as st
import dati_finti as dati


@pytest.fixture(scope="module")
def stagione_snapshot():
    return dati.dataset_stagione()


@pytest.fixture(scope="module")
def snapshot_intero(stagione_snapshot):
    return st.costruisci_snapshot(*stagione_snapshot)


class TestInvariantiSnapshot:
    def test_costruire_lo_snapshot_non_modifica_i_dati_in_ingresso(self, stagione_snapshot):
        """INVARIANTE: lo snapshot e' una lettura. Se modificasse le righe lette dal chiamante, il bot
        rischierebbe di riscrivere su Sheets dati alterati o di ripubblicare qualcosa di diverso al giro dopo."""
        classifica, cassa, giocate, fd, adesso = stagione_snapshot
        prima = copy.deepcopy((classifica, cassa, giocate, fd))
        st.costruisci_snapshot(classifica, cassa, giocate, fd, adesso)
        assert (classifica, cassa, giocate, fd) == prima

    def test_la_somma_dei_punti_per_giornata_e_il_totale(self, snapshot_intero):
        """INVARIANTE: per ogni giocatore, attivo o ritirato, i punti delle giornate sommano a Punti Totali."""
        for g in snapshot_intero["classifica"]["giocatori"] + snapshot_intero["classifica"]["ritirati"]:
            assert sum(p for p in g["punti_per_giornata"] if p is not None) == g["punti_totali"], g["nome"]

    def test_le_posizioni_sono_coerenti_con_i_punti(self, snapshot_intero):
        """INVARIANTE: chi ha piu' punti non sta mai sotto chi ne ha meno; la posizione non salta senza un pari merito."""
        righe = snapshot_intero["classifica"]["giocatori"]
        for sopra, sotto in zip(righe, righe[1:]):
            assert sopra["punti_totali"] >= sotto["punti_totali"]
            assert sopra["posizione"] <= sotto["posizione"]
        for r in righe:
            assert r["posizione"] == 1 + sum(1 for x in righe if x["posizione"] < r["posizione"])

    def test_l_ordine_delle_righe_nei_fogli_non_cambia_lo_snapshot(self, stagione_snapshot):
        """INVARIANTE (A7): niente nello snapshot dipende dall'ordine in cui le righe stanno nel foglio.
        Il vecchio sito risolveva i pari merito con l'ordine del foglio: una riga spostata a mano
        cambiava chi era "Il Cecchino"."""
        classifica, cassa, giocate, fd, adesso = stagione_snapshot
        atteso = st.impronta_snapshot(st.costruisci_snapshot(classifica, cassa, giocate, fd, adesso))
        for seme in (1, 2, 3):
            caso = random.Random(seme)
            c = [classifica[0]] + caso.sample(classifica[1:], len(classifica) - 1)  # intestazione sempre in testa
            g = [giocate[0]] + caso.sample(giocate[1:], len(giocate) - 1)
            f = copy.deepcopy(fd)
            caso.shuffle(f["matches"])
            assert st.impronta_snapshot(st.costruisci_snapshot(c, cassa, g, f, adesso)) == atteso, f"seme {seme}"

    @pytest.mark.parametrize("giornata", [1, 2, 10, 11, 12, 21, 38])
    def test_ricostruire_con_la_sola_giornata_n_non_cambia_la_giornata_n(self, giornata, stagione_snapshot, snapshot_intero):
        """INVARIANTE (Sessione 13, bug della sottostringa): "1" non e' contenuto in "Giornata 12". Lo snapshot
        costruito con le sole righe della giornata N contiene per quella giornata le stesse partite e le stesse
        schedine dello snapshot intero: nessuna giornata ne mescola un'altra."""
        classifica, cassa, giocate, fd, adesso = stagione_snapshot
        solo = [giocate[0]] + [r for r in giocate[1:] if r[0] == f"Giornata {giornata}"]
        parziale = st.costruisci_snapshot(classifica, cassa, solo, fd, adesso)
        assert [s for s in parziale["schedine"]] == [s for s in snapshot_intero["schedine"] if s["giornata"] == giornata]
        assert [p for p in parziale["partite"]] == [p for p in snapshot_intero["partite"] if p["giornata"] == giornata]
        assert len(parziale["schedine"]) == 16 and len(parziale["partite"]) == 10

    def test_ogni_schedina_ha_dieci_righe_e_ogni_riga_una_partita_della_sua_giornata(self, snapshot_intero):
        """INVARIANTE: una riga punta sempre a una partita della stessa giornata della schedina."""
        giornata_di = {p["id"]: p["giornata"] for p in snapshot_intero["partite"]}
        for s in snapshot_intero["schedine"]:
            assert len(s["righe"]) == 10
            assert {giornata_di[r["partita_id"]] for r in s["righe"]} == {s["giornata"]}

    def test_la_cassa_torna(self, snapshot_intero):
        """INVARIANTE: il saldo e' la somma delle entrate, i versamenti per giornata sommano al saldo
        e l'ultimo "Saldo Totale" scritto coincide (nessuna correzione a mano nei dati finti)."""
        c = snapshot_intero["cassa"]
        assert c["saldo"] == pytest.approx(sum(m["entrata"] for m in c["movimenti"]))
        assert sum(v["versato"] for v in c["versamenti_per_giornata"]) == pytest.approx(c["saldo"], abs=0.005)
        assert c["movimenti"][-1]["saldo"] == pytest.approx(c["saldo"], abs=0.005)

    def test_vinte_piu_perse_sono_le_righe_valutate_delle_statistiche(self, snapshot_intero):
        """INVARIANTE: la tabella delle statistiche e le schedine contano le stesse righe valutate."""
        per_giocatore = {}
        for s in snapshot_intero["schedine"]:
            r = per_giocatore.setdefault(s["giocatore"], [0, 0])
            r[0] += s["riepilogo"]["vinte"]
            r[1] += s["riepilogo"]["vinte"] + s["riepilogo"]["perse"]
        for stat in snapshot_intero["statistiche"]["giocatori"]:
            assert [stat["vinte"], stat["totali"]] == per_giocatore[stat["nome"]], stat["nome"]


class TestEstraiNumeroInvarianti:
    def test_importo_scritto_in_formato_italiano_si_rilegge_identico(self):
        """INVARIANTE: per ogni importo da 0 a 100000 con 2 decimali, scritto con separatori
        italiani ("1.674,56"), estrai_numero restituisce esattamente quell'importo. Blocca
        la regola del punto senza virgola: i 3 decimali o le migliaia non devono mai
        cambiare un valore scritto come lo scrive il bot."""
        import random
        rnd = random.Random(2026)
        centesimi = [0, 1, 99, 100, 99999, 100000 * 100] + [rnd.randint(0, 100000 * 100) for _ in range(4000)]
        for c in centesimi:
            x = c / 100
            testo = f"{x:,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")
            assert bt.estrai_numero(testo) == x, testo
            assert bt.estrai_numero(testo + " €") == x, testo


# ======================================================================
# Fase 1B: la pubblicazione dello snapshot e' un'aggiunta, non una modifica
# ======================================================================
class _ValuesConBatchGet(FakeValues):
    """Come FakeValues, piu' la batchGet che usa la pubblicazione (solo lettura)."""

    def batchGet(self, spreadsheetId, ranges):
        class _R:
            def execute(self_inner, **kwargs):
                return {"valueRanges": [{"values": [["Giocatore", "Punti Totali"]]},
                                        {"values": [["Giornata", "Descrizione", "Entrate", "Saldo Totale"]]},
                                        {"values": self_valori}]}
        self_valori = self._righe
        return _R()


class _ClientSoloLettura:
    """Il client privato della pubblicazione: sa solo leggere. Qualunque altra cosa fa fallire il test."""

    def __init__(self, righe): self._righe = righe
    def close(self): pass
    def spreadsheets(self): return self

    def values(self):
        return _ValuesConBatchGet(self._righe)

    def __getattr__(self, nome):
        raise AssertionError(f"la pubblicazione ha usato {nome}")


class TestInvariantePubblicazione:
    """INVARIANTE: una pubblicazione che fallisce non cambia nulla di cio' che
    esegui_calcolo_risultati scrive, e la pubblicazione stessa non scrive MAI su
    Sheets (a parte la chiave di deduplica nel foglio Stato, che qui e' intercettata).
    """

    def _calcolo(self, monkeypatch, pubblicazione_rotta):
        righe = _stagione_completa()
        service = FakeService(righe)
        service.values_obj = _ValuesConBatchGet(righe)
        monkeypatch.setattr(bt, "connetti_sheets", lambda: service)
        scritture_stato = []
        monkeypatch.setattr(bt, "scrivi_stato", lambda chiave, valore, service=None: scritture_stato.append(chiave))
        monkeypatch.setattr(bt, "leggi_stato", lambda chiave, default=None, service=None: default)

        monkeypatch.setattr(bt, "nuovo_client_sheets", lambda sola_lettura=True: _ClientSoloLettura(righe))

        def rete_rotta(*a, **k):
            raise ConnectionError("Cloudflare e Football-Data non rispondono")

        if pubblicazione_rotta:
            monkeypatch.setattr(bt, "CLOUDFLARE_API_TOKEN", "t")
            monkeypatch.setattr(bt, "CLOUDFLARE_ACCOUNT_ID", "a")
            monkeypatch.setattr(bt, "CLOUDFLARE_KV_NAMESPACE_ID", "n")
            monkeypatch.setattr(bt, "richiedi_con_retry", rete_rotta)
        contesto = type("C", (), {"job_queue": None, "bot": None})()

        import asyncio
        if pubblicazione_rotta:
            asyncio.run(bt.pubblica_snapshot(contesto, forza=True))      # prima del calcolo...
        report = bt.esegui_calcolo_risultati("7", matches_api=[_match(SQUADRE[0], SQUADRE[1], 2, 0)])
        scritto_dal_calcolo = (list(service.values_obj.celle_scritte), list(service.values_obj.cassa_scritta))
        if pubblicazione_rotta:
            bt.programma_pubblicazione(contesto)                         # ...durante...
            asyncio.run(bt.pubblica_snapshot(contesto, forza=True))      # ...e dopo.
        scritto_alla_fine = (list(service.values_obj.celle_scritte), list(service.values_obj.cassa_scritta))
        return report, scritto_dal_calcolo, scritto_alla_fine, scritture_stato

    def test_una_pubblicazione_che_fallisce_non_cambia_cio_che_il_calcolo_scrive(self, monkeypatch):
        report_a, scritto_a, fine_a, _ = self._calcolo(monkeypatch, pubblicazione_rotta=False)
        monkeypatch.undo()
        report_b, scritto_b, fine_b, _ = self._calcolo(monkeypatch, pubblicazione_rotta=True)
        assert scritto_a[0], "il calcolo di prova deve scrivere qualcosa, altrimenti il confronto non prova niente"
        assert report_b == report_a
        assert scritto_b == scritto_a
        assert fine_b == scritto_b, "la pubblicazione ha scritto su Sheets dopo il calcolo"

    def test_la_pubblicazione_non_scrive_su_sheets_nemmeno_quando_riesce_a_leggere(self, monkeypatch):
        _, _, fine, scritture_stato = self._calcolo(monkeypatch, pubblicazione_rotta=True)
        # Celle e Cassa: solo quelle del calcolo (nessun'altra scrittura). Lo Stato, se toccato, e' solo la chiave di deduplica.
        assert set(scritture_stato) <= {bt.CHIAVE_AVVISI_SNAPSHOT}


class TestCategoriaSalvataDalRegolamento:
    """Invariante: la categoria salvata (colonna Tipologia) di un pronostico
    riconosciuto e' sempre quella del regolamento, qualunque categoria dica il modello."""

    ATTESE = {"1": "Fisse", "X": "Fisse", "2": "Fisse", "1X": "Doppie Chance", "X2": "Doppie Chance",
              "12": "Doppie Chance", "OVER_2.5": "Variabili", "UNDER_2.5": "Variabili", "GOAL": "Variabili",
              "NOGOAL": "Variabili", "PARI": "Variabili", "DISPARI": "Variabili",
              "1+OVER_2.5": "Combo", "X+GOAL": "Combo", "GG": "Variabili", "2X": "Doppie Chance"}

    @pytest.mark.parametrize("categoria_modello", bt.CATEGORIE_SCHEDINA)
    def test_tipologia_scritta_indipendente_dal_modello(self, monkeypatch, categoria_modello):
        servizio = FakeService([])
        monkeypatch.setattr(bt, "connetti_sheets", lambda: servizio)
        pronostici = list(self.ATTESE)
        eventi = {c: [] for c in bt.CATEGORIE_SCHEDINA}
        eventi[categoria_modello] = [{"partita": f"P{i}-Q{i}", "pronostico": p, "quota": "1,50"}
                                     for i, p in enumerate(pronostici)]
        bt.scrivi_su_sheets_con_regole("Mario", 7, json.dumps({"vincita_potenziale": "10", "eventi": eventi}))
        scritte = servizio.values_obj.cassa_scritta
        assert len(scritte) == len(pronostici)
        for riga, p in zip(sorted(scritte, key=lambda r: int(r[2].split("-")[0][1:])), pronostici):
            assert riga[3] == self.ATTESE[p], f"{p}: scritto in {riga[3]}"


def _come_la_restituisce_sheets(riga):
    """Google Sheets (values.get) NON restituisce le celle vuote in fondo a una riga."""
    riga = list(riga)
    while riga and str(riga[-1]) == "":
        riga.pop()
    return riga


class TestInvarianteRigheTroncate:
    """INVARIANTE: il calcolo non dipende da quante celle vuote ci sono in fondo
    alla riga. I fogli finti dei test avevano sempre 9 celle, quello vero no.

    Incidente 06/11/2026 (G11): le schedine compilate sul sito non hanno la quota,
    quindi le righe senza stella e senza esito arrivavano lunghe 5; `len(riga) < 6`
    le scartava in silenzio e il risultato manuale di Venezia-Udinese ha lasciato
    vuote 60 righe di 7 giocatori, senza nessun avviso."""

    RIGHE = [
        ["Giornata", "Giocatore", "Partita", "Tipologia", "Pronostico", "Quota", "Esito", "Vincita", "Punti"],
        # schedina dal sito: vincita solo sulla prima riga, quota solo con la stella
        ["Giornata 11", "DARIO", "Milan - Inter", "Fisse", "1", "", "", "1442,78", ""],
        ["Giornata 11", "DARIO", "Juventus - Napoli", "Variabili", "UNDER_2.5", "", "", "", ""],
        ["Giornata 11", "DARIO", "Roma - Lazio", "Fisse", "X", "3,50", "", "", ""],
        # schedina da foto, con tutte le quote
        ["Giornata 11", "MARIO", "Juventus - Napoli", "Variabili", "UNDER_2.5", "1,80", "", "1200,00", ""],
    ]
    PARTITE = [
        _match(SQUADRE[0], SQUADRE[1], 2, 0),
        _match(SQUADRE[2], SQUADRE[3], 1, 0),
        _match(SQUADRE[4], SQUADRE[5], 1, 1),
    ]

    def _calcola(self, righe, monkeypatch):
        service = FakeService(righe)
        service.values_obj = _ValuesCheRicordaIValori(righe)
        monkeypatch.setattr(bt, "connetti_sheets", lambda: service)
        bt.esegui_calcolo_risultati("11", matches_api=self.PARTITE)
        return service.values_obj.valori

    def test_righe_troncate_danno_lo_stesso_calcolo_di_quelle_complete(self, monkeypatch):
        complete = self._calcola(self.RIGHE, monkeypatch)
        troncate = self._calcola([_come_la_restituisce_sheets(r) for r in self.RIGHE], monkeypatch)
        assert troncate == complete

    def test_la_riga_del_sito_senza_quota_viene_calcolata(self, monkeypatch):
        v = self._calcola([_come_la_restituisce_sheets(r) for r in self.RIGHE], monkeypatch)
        assert "VINTA" in v["Giocate!G3"] and v["Giocate!I3"] == 2, "riga senza quota non calcolata"
        assert "VINTA" in v["Giocate!G4"] and v["Giocate!I4"] == 8, "la stella (3,50) deve raddoppiare i punti"
        assert all(f"Giocate!G{i}" in v for i in range(2, 6)), "nessuna riga della giornata puo' restare senza esito"

    def test_una_riga_vuota_o_senza_giocata_non_diventa_un_esito(self, monkeypatch):
        righe = self.RIGHE + [["Giornata 11"], ["Giornata 11", "PAOLO"], ["Giornata 11", "", "Milan - Inter", "", "1"]]
        v = self._calcola([_come_la_restituisce_sheets(r) for r in righe], monkeypatch)
        assert not any(k in v for k in ("Giocate!G6", "Giocate!G7", "Giocate!G8"))


def test_il_backup_settimanale_e_registrato_di_lunedi():
    """python-telegram-bot 20: days=(0,) e' la domenica, il lunedi' e' (1,). Scelta dell'utente del 22/11/2026."""
    import inspect
    import re
    sorgente = inspect.getsource(bt.main)
    m = re.search(r"run_daily\(task_backup_periodico,[^\n]*days=\((\d),\)", sorgente)
    assert m is not None, "backup settimanale non registrato con days=(...)"
    assert m.group(1) == "1"
