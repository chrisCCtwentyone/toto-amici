#!/usr/bin/env python3
"""
Confronto DIFFERENZIALE fra il calcolo Python del bot e il suo porting in
TypeScript (frontend/worker/calcolo.ts), tappa 1 del bot su Cloudflare.

Fa girare le due versioni sugli stessi input e si ferma alla PRIMA differenza
(codice di uscita 1). Il Python e' la verita': una differenza e' un errore del
TypeScript, finche' il bot su Render resta quello vero.

    python3 scripts/differenziale_calcolo.py           # solo casi sintetici
    python3 scripts/differenziale_calcolo.py --veri    # + tutte le giornate vere
    python3 scripts/differenziale_calcolo.py --solo-veri

Casi sintetici: ogni pronostico x ogni risultato da 0-0 a 6-6, quote ai bordi
(3,49 / 3,50 / "1.674,56"), nomi partita storti (senza trattino, invertiti,
suffissi, prefissi, ambigui), risultati manuali nel foglio Stato e qualche
migliaio di giornate casuali complete (righe corte, esiti gia' scritti,
partite rinviate, Classifica e Cassa).

--veri legge in SOLA LETTURA Giocate, Classifica, Cassa e Stato (credenziali
locali, come scripts/dry_run_non_regressione.py; da un worktree la cartella
con i segreti si indica in CARTELLA_SEGRETI) e le partite della stagione
da Football-Data (UNA chiamata), e confronta ogni giornata. Il bot Python gira
con un servizio Sheets finto che registra le scritture invece di farle: non
puo' scrivere niente. Alla fine misura il CPU del TypeScript sulla giornata
piu' pesante (il piano gratuito dei Worker concede 10 ms per richiesta).

Serve Node >= 23 (esegue il .ts senza build).
"""
import copy
import json
import logging
import os
import random
import subprocess
import sys
import tempfile

RADICE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, RADICE)
sys.path.insert(0, os.path.join(RADICE, "tests"))
SOLO_VERI = "--solo-veri" in sys.argv
VERI = "--veri" in sys.argv or SOLO_VERI
if VERI:
    # Come dry_run_non_regressione: .env e credenziali.json della cartella del progetto
    # (o di CARTELLA_SEGRETI, se si lavora da un'altra copia del repo), letti PRIMA del bot.
    SEGRETI = os.environ.get("CARTELLA_SEGRETI", RADICE)
    with open(os.path.join(SEGRETI, ".env")) as f:
        for riga in f:
            riga = riga.strip()
            if riga and "=" in riga and not riga.startswith("#"):
                chiave, valore = riga.split("=", 1)
                os.environ.setdefault(chiave, valore.strip().strip('"').strip("'"))
    os.chdir(SEGRETI)  # SERVICE_ACCOUNT_FILE e' un percorso relativo

import bot_telegram as bt  # noqa: E402
import statistiche as st  # noqa: E402
from dati_finti import (ANNULLATA, DA_VERIFICARE, IN_CORSO, PERSA, RINVIATA, SQUADRE, VINTA,  # noqa: E402
                        G1_SCRITTURE, partite_fd, partite_fd_g1)

logging.disable(logging.CRITICAL)
CONNETTI_VERO = bt.connetti_sheets  # calcolo_py lo sostituisce col finto
RUNNER = os.path.join(RADICE, "scripts", "differenziale_calcolo.mjs")
SHEET_ID = 777


# --- Il bot Python con un Sheets finto: legge dai dati dati, registra le scritture ---

class _Risposta:
    def __init__(self, valore):
        self.valore = valore

    def execute(self, **kwargs):
        return self.valore


class SheetsFinto:
    """spreadsheets() e values() restituiscono se stesso: get con range = values.get,
    senza = metadati; batchUpdate con "data" = celle, con "requests" = colori."""

    def __init__(self, fogli, scritture):
        self.fogli, self.scritture = fogli, scritture

    def spreadsheets(self):
        return self

    def values(self):
        return self

    def get(self, spreadsheetId=None, range=None, **kwargs):
        if range is None:
            return _Risposta({"sheets": [{"properties": {"title": "Giocate", "sheetId": SHEET_ID}}]})
        valori = self.fogli.get(range.split("!")[0])
        return _Risposta({} if valori is None else {"values": copy.deepcopy(valori)})

    def batchUpdate(self, spreadsheetId=None, body=None):
        if "data" in body:
            self.scritture["celle"] = body["data"]
        else:
            self.scritture["stili"] = body["requests"]
        return _Risposta({})

    def update(self, spreadsheetId=None, range=None, body=None, **kwargs):
        assert range == "Classifica!A1", range
        self.scritture["classifica"] = body["values"]
        return _Risposta({})

    def append(self, spreadsheetId=None, range=None, body=None, **kwargs):
        assert range == "Cassa!A:D", range
        self.scritture["cassa"] = body["values"]
        return _Risposta({})


def calcolo_py(d):
    fogli = {"Giocate": d.get("righeGiocate"), "Classifica": d.get("righeClassifica"),
             "Cassa": d.get("righeCassa"), "Stato": d.get("righeStato")}
    scritture = {}
    bt.connetti_sheets = lambda: SheetsFinto(fogli, scritture)
    bt._id_foglio_giocate_cache = None
    report = bt.esegui_calcolo_risultati(d["giornata"], matches_api=copy.deepcopy(d["partite"]),
                                         manuali_extra=copy.deepcopy(d.get("manualiExtra")))
    return {"report": report, "celle": scritture.get("celle", []), "stili": scritture.get("stili", []),
            "classifica": scritture.get("classifica"), "cassaNuove": scritture.get("cassa", [])}


def abbina_py(nome, partite):
    m, invertito = st.abbina_partita_con_ordine(nome, partite)
    return [None if m is None else next(i for i, p in enumerate(partite) if p is m), invertito]


PYTHON = {
    "normalizza": bt.normalizza_pronostico,
    "categoria": bt.categoria_da_pronostico,
    "esito": bt.controlla_esito,
    "punteggio": bt.calcola_punteggio_partita,
    "numero": st.estrai_numero,
    "giornata": bt.riga_e_della_giornata,
    "abbina": abbina_py,
    "esito_testo": st.esito_da_testo,
    "escape": bt.escape_markdown,
    "manuali": lambda righe, g: bt.leggi_risultati_manuali(g, service=SheetsFinto({"Stato": righe}, {})),
    "calcolo": calcolo_py,
}


def esegui_python(caso):
    try:
        return PYTHON[caso["f"]](*copy.deepcopy(caso["a"]))
    except Exception:
        return {"errore": True}


def confronta(casi, etichetta):
    """Python e TypeScript sugli stessi casi; esce alla prima differenza."""
    with tempfile.TemporaryDirectory() as cartella:
        ingresso, uscita = os.path.join(cartella, "casi.json"), os.path.join(cartella, "ts.json")
        with open(ingresso, "w") as f:
            json.dump(casi, f, ensure_ascii=False)
        subprocess.run(["node", RUNNER, ingresso, uscita], check=True)
        with open(uscita) as f:
            ts = json.load(f)
    for caso, risultato_ts in zip(casi, ts):
        risultato_py = json.loads(json.dumps(esegui_python(caso), ensure_ascii=False))
        if risultato_py != risultato_ts:
            print(f"\nDIFFERENZA ({etichetta}) in {caso['f']}:")
            print("  input :", json.dumps(caso["a"], ensure_ascii=False)[:3000])
            print("  python:", json.dumps(risultato_py, ensure_ascii=False)[:3000])
            print("  ts    :", json.dumps(risultato_ts, ensure_ascii=False)[:3000])
            sys.exit(1)
    print(f"{etichetta}: {len(casi)} casi, zero differenze")


# --- Casi sintetici ---

PRONOSTICI = [
    "1", "X", "2", "x", "1X", "X2", "12", "2X", "X1", "21", "1x", "x2",
    "GOAL", "NOGOAL", "GG", "NG", "G", "GOL", "SI", "SÌ", "sì", "si", "NO", "NO GOAL", "NO/GOAL", "N/G", "G/G",
    "GOAL/GOAL", "Entrambe segnano: Sì", "OVER_2.5", "UNDER_2.5", "O2.5", "U2.5", "O 2.5", "U 2,5", "OVER 2,5",
    "UNDER 2.5", "+2.5", "-2.5", "PIU DI 2.5", "PIÙ DI 2,5", "più di 2.5", "MENO DI 2.5", "meno di 2,5", "O1.5",
    "OVER 1.5", "U3.5", "UNDER 3,5", "OVER_1.5", "OVER_3.5", "UNDER_1.5", "OVER_0.5", "OVER_4", "UNDER_10",
    "OVER_2.50", "OVER_2.5\n", "PARI", "DISPARI", "pari", "1+OVER_2.5", "1+O2.5", "1 + GG", "X2+UNDER_2.5",
    "2X+NG", "1&GG", "1 E GG", "GG E O2.5", "X1+U2.5", "21+OVER", "1+", "+", "", "   ", "ANNULLATA",
    "1 ANNULLATA", "boh", "1X2", "OVER", "1+2", "GOAL+NOGOAL", "1+X", "U 2.5+1", "O2.5 + GG", " 1 ",
    "﻿1", "1\t+\tX", " x2 ", "Over 2.5", "under2.5", "1+1X+GG+OVER_2.5+PARI", "1 2", "o  2.5",
    "PIU' DI 2.5", "1 e x", "1 E X E 2", "&", "NO GOAL+1", "12+GG", "1X+DISPARI", None, 1, 2.5,
]

QUOTE = ["1,50", "3,49", "3,50", "3,51", "3.49", "3.5", "3.50", "3,4999", "1.674,56", "1.200", "1.85", "1.850",
         "12.345.678", "€ 1.674,56", "1674.56", "", None, "abc", "0,00", "-3,5", "2,25 €", "1.2.3", "1,2,3", ".5",
         ",5", "5.", "5,", "1 000,50", "855,70", "100,25", 3.5, 4, "4,00", "★", "3,50★", "10", "007"]


def casi_funzioni():
    casi = []
    for p in PRONOSTICI:
        casi.append({"f": "normalizza", "a": [p]})
        casi.append({"f": "categoria", "a": [p]})
        if p is None or isinstance(p, (int, float)):
            continue
        norm, grezzo = bt.normalizza_pronostico(p), str(p).strip().upper()
        casi.append({"f": "categoria", "a": [norm]})
        for gc in range(7):
            for go in range(7):
                casi.append({"f": "esito", "a": [grezzo, gc, go]})
                casi.append({"f": "esito", "a": [norm, gc, go]})
        for q in QUOTE:
            casi.append({"f": "punteggio", "a": [grezzo, st.estrai_numero(q)]})
            casi.append({"f": "punteggio", "a": [norm, st.estrai_numero(q)]})
    for q in QUOTE:
        casi.append({"f": "numero", "a": [q]})
    celle = ["Giornata 1", "Giornata 12", "giornata 1", " Giornata 1 ", "Giornata  1", "Giornata1", "GIORNATA 01",
             "Giornata 1.0", "1", "", None, "Giornata", "Giornata 21", "Giornata 1 bis", "Giornatagiornata 1",
             " Giornata 1", "Giornata 2", "Giornata 10", "Giornata 11"]
    for cella in celle:
        for g in (1, "1", 12, " 1", "01", 2, 11, "11"):
            casi.append({"f": "giornata", "a": [cella, g]})
    for testo in [VINTA, PERSA, IN_CORSO, DA_VERIFICARE, RINVIATA, ANNULLATA, "vinta", "VINTA", "", None, "boh",
                  "in_corso", "IN CORSO", "persa vinta", "annullata", " ", "da_giocare", "Da Verificare", "rinviata!"]:
        casi.append({"f": "esito_testo", "a": [testo]})
    for testo in ["OVER_2.5", "1+OVER_2.5", "*a*", "[x]", "`c`", None, "", 5, "a_b_c"]:
        casi.append({"f": "escape", "a": [testo]})
    return casi


def varianti_nome(casa, ospite, caso):
    """Come un foglio (o Gemini) potrebbe scrivere una partita."""
    (c, sc), (o, so) = casa, ospite
    return [f"{sc} - {so}", f"{so} - {sc}", f"{sc} {so}", f"{sc}-{so}", f"{c} vs {o}", f"{sc} v {so}",
            f"{sc.upper()} - {so.lower()}", f"{c} - {o}", f"{sc} Calcio - {so} FC", f"{sc[:4]} - {so[:5]}",
            f"{sc[:3]} - {so[:3]}", f"{so} {sc}", f"{sc} – {so}", f"{sc}", "", f"{sc} - {sc}",
            f"{sc} - {caso.choice(SQUADRE)[1]}", f"Città di {sc} - {so}"]


def casi_abbina(caso):
    casi = []
    for g in (1, 2, 7, 20):
        partite = partite_fd([g])["matches"]
        for m in partite:
            casa = (m["homeTeam"]["name"], m["homeTeam"]["shortName"])
            ospite = (m["awayTeam"]["name"], m["awayTeam"]["shortName"])
            for nome in varianti_nome(casa, ospite, caso):
                casi.append({"f": "abbina", "a": [nome, partite]})
    g1 = partite_fd_g1()["matches"]
    for nomi in G1_SCRITTURE.values():
        for nome in nomi:
            casi.append({"f": "abbina", "a": [nome, g1]})
    for nome in ["Milan - Inter", "Inter - Milan", "Juve - Napoli", "Hellas - Roma", "Atalanta Venezia",
                 "Milano - Roma", "Inte - Mila", "Internazionale - Monza", "AC - FC", "vs", "Roma vs Lazio"]:
        casi.append({"f": "abbina", "a": [nome, g1]})
        casi.append({"f": "abbina", "a": [nome, partite_fd([1, 2])["matches"]]})
    return casi


def casi_manuali():
    ok = {"casa": "AC Milan", "ospite": "FC Internazionale Milano", "gol_casa": 2, "gol_ospite": 1}
    valori = [
        json.dumps({"3": [ok]}), json.dumps({"3": [ok, ok], "4": [ok]}), "{non json", "[]", "5", '"testo"',
        json.dumps({"3": "ciao"}), json.dumps({"3": {"casa": "x"}}), json.dumps({"3": None}),
        json.dumps({"3": [ok, {"casa": "", "ospite": "B", "gol_casa": 1, "gol_ospite": 0},
                          {"casa": "A", "ospite": "B", "gol_casa": "1", "gol_ospite": 0},
                          {"casa": "A", "ospite": "B", "gol_casa": True, "gol_ospite": 0},
                          {"casa": "A", "ospite": "B", "gol_ospite": 0}, 7, None, [ok]]}),
        "", "  ",
    ]
    casi = []
    for v in valori:
        for g in (3, "3", " 3", "03", "x", 4):
            casi.append({"f": "manuali", "a": [[["chiave", "valore"], ["risultati_manuali", v]], g]})
    casi.append({"f": "manuali", "a": [[[], ["risultati_manuali"], ["risultati_manuali", json.dumps({"3": [ok]})]], 3]})
    casi.append({"f": "manuali", "a": [[["risultati_manuali", "{}"], ["risultati_manuali", json.dumps({"3": [ok]})]], 3]})
    casi.append({"f": "manuali", "a": [[[" risultati_manuali ", json.dumps({"3": [ok]})]], 3]})
    casi.append({"f": "manuali", "a": [None, 3]})
    return casi


NOMI = ["PAOLO", "Paolo", "DARIO", "MARIO", "SIRACUSA", "LUCA", " ENZO ", "PULIZZER (RITIRATO)", "VINCENZO", "davide"]
STATI = ["FINISHED"] * 6 + ["IN_PLAY", "TIMED", "PAUSED", "POSTPONED", "SUSPENDED", "CANCELLED"]
ESITI_SALVATI = ["", "", "", VINTA, PERSA, IN_CORSO, DA_VERIFICARE, ANNULLATA, RINVIATA, "VINTA", "boh"]
VINCITE = ["100,25", "1.674,56", "", "0", "855,70", "300,00", "1.200", "50,10", "12,5", "abc", "75,375"]


def taglia(riga):
    """Come values.get: le celle vuote in fondo non arrivano."""
    while riga and riga[-1] == "":
        riga = riga[:-1]
    return riga


def pronostico_vincente(gc, go, caso):
    segno = "1" if gc > go else ("2" if go > gc else "X")
    scelte = [segno, {"1": "1X", "X": "X2", "2": "X2"}[segno], "OVER_2.5" if gc + go > 2 else "UNDER_2.5",
              "GOAL" if gc and go else "NOGOAL", "PARI" if (gc + go) % 2 == 0 else "DISPARI"]
    p = caso.choice(scelte)
    return f"{segno}+{p}" if caso.random() < 0.15 and p != segno else p


def giornata_casuale(caso):
    g = caso.randint(1, 4)
    tutte_finite = caso.random() < 0.35
    partite = partite_fd([g])["matches"]
    for m in partite:
        m["status"] = "FINISHED" if tutte_finite else caso.choice(STATI)
        m["score"]["fullTime"] = {"home": caso.randint(0, 5), "away": caso.randint(0, 5)}
        if caso.random() < 0.01:
            m["score"]["fullTime"] = {"home": None, "away": None}
    if caso.random() < 0.05:
        partite = []
    giocate = [["Giornata", "Giocatore", "Partita", "Tipologia Giocata", "Pronostico", "Quota", "Esito",
                "Vincita Potenziale", "Punti Partita"]]
    giocatori = caso.sample(NOMI, caso.randint(1, 7))
    for gio in giocatori:
        vincente = caso.random() < 0.5
        for i in range(10):
            g_riga = g if caso.random() < 0.85 else caso.choice([g + 1, g + 10, f"{g}x"])
            m = partite_fd([g])["matches"][i]
            casa = (m["homeTeam"]["name"], m["homeTeam"]["shortName"])
            ospite = (m["awayTeam"]["name"], m["awayTeam"]["shortName"])
            nome = caso.choice(varianti_nome(casa, ospite, caso)[:4]) if caso.random() < 0.9 \
                else caso.choice(varianti_nome(casa, ospite, caso))
            if vincente and partite and i < len(partite):
                ft = partite[i]["score"]["fullTime"]
                pron = pronostico_vincente(ft["home"] or 0, ft["away"] or 0, caso)
            else:
                pron = caso.choice([p for p in PRONOSTICI if isinstance(p, str)])
            esito = caso.choice(ESITI_SALVATI)
            punti = caso.choice(["", "0", "4", "8", "12", "2,0", "x"]) if esito else ""
            riga = [f"Giornata {g_riga}", gio, nome, "Fisse", pron, caso.choice(QUOTE[:20]) or "", esito,
                    caso.choice(VINCITE) if i == 0 else "", punti]
            riga = [("" if c is None else c) for c in riga]
            if caso.random() < 0.03:
                riga[1] = ""
            if caso.random() < 0.03:
                riga[2] = riga[4] = ""
            giocate.append(taglia(riga) if caso.random() < 0.9 else riga[:caso.randint(0, 9)])
        if caso.random() < 0.05:
            giocate.append([])

    intestazione = ["Giocatore", "Punti Totali"] + [f"Giornata {n}" for n in range(1, caso.randint(1, 6))]
    classifica = [intestazione]
    for gio in caso.sample(NOMI, caso.randint(0, 6)):
        classifica.append(taglia([gio.lower() if caso.random() < 0.3 else gio, "0"] +
                                 [caso.choice(["", "12", "0", "-", "7", "12,5"]) for _ in intestazione[2:]]))
    if caso.random() < 0.03:
        classifica.insert(1, [])
    if caso.random() < 0.05:
        classifica = None

    cassa = None if caso.random() < 0.2 else [["Giornata", "Descrizione", "Entrate", "Saldo Totale"]]
    if cassa is not None:
        for gio in caso.sample(NOMI, caso.randint(0, 3)):
            cassa.append([f"Giornata {caso.choice([g, g + 1])}", f"{gio.strip().upper()} chiude la schedina!",
                          caso.choice(["400,00 €", "1.674,56 €", "50,125 €", ""]), "999,00 €"])

    manuali = []
    for m in caso.sample(partite, min(len(partite), caso.randint(0, 2))):
        manuali.append({"casa": m["homeTeam"]["name"], "ospite": m["awayTeam"]["name"],
                        "gol_casa": caso.randint(0, 4), "gol_ospite": caso.randint(0, 4)})
    if caso.random() < 0.1:
        manuali.append({"casa": "Squadra Inventata", "ospite": "Altra FC", "gol_casa": 1, "gol_ospite": 1})
    stato = [["Chiave", "Valore"], ["altro", "x"], ["risultati_manuali", json.dumps({str(g): manuali, "99": manuali})]]
    if caso.random() < 0.2:
        stato = None

    extra = None
    if partite and caso.random() < 0.15:
        m = caso.choice(partite)
        extra = [{"casa": m["homeTeam"]["name"], "ospite": m["awayTeam"]["name"], "gol_casa": 3, "gol_ospite": 3}]
    return {"giornata": caso.choice([g, str(g)]), "partite": partite, "righeStato": stato, "righeGiocate": giocate,
            "righeClassifica": classifica, "righeCassa": cassa, "manualiExtra": extra, "sheetIdGiocate": SHEET_ID}


def casi_calcolo(caso, n):
    return [{"f": "calcolo", "a": [giornata_casuale(caso)]} for _ in range(n)]


# --- Dati veri (sola lettura) ---

def dati_veri():
    servizio = CONNETTI_VERO()

    def leggi(intervallo):
        return servizio.spreadsheets().values().get(spreadsheetId=bt.SPREADSHEET_ID, range=intervallo) \
            .execute(num_retries=3).get("values")

    fogli = {"Giocate": leggi("Giocate!A:I"), "Classifica": leggi("Classifica"), "Cassa": leggi("Cassa!A:D")}
    try:
        fogli["Stato"] = leggi("Stato!A:B")
    except Exception:
        fogli["Stato"] = None
    risposta = bt.richiedi_con_retry("https://api.football-data.org/v4/competitions/SA/matches",
                                     headers={"X-Auth-Token": bt.FOOTBALL_DATA_KEY})
    per_giornata = {}
    for m in risposta.json().get("matches", []):
        per_giornata.setdefault(m["matchday"], []).append(m)
    return fogli, per_giornata


def main():
    caso = random.Random(20261107)
    if not SOLO_VERI:
        confronta(casi_funzioni(), "pronostici x risultati 0-0..6-6, quote, numeri, giornate, esiti")
        confronta(casi_abbina(caso) + casi_manuali(), "nomi partita storti e risultati manuali")
        confronta(casi_calcolo(caso, 3000), "giornate casuali complete")
    if not VERI:
        return

    fogli, per_giornata = dati_veri()
    giocate = fogli["Giocate"] or []
    giornate = sorted({int(st.numero_giornata(r[0])) for r in giocate[1:]
                       if r and st.numero_giornata(r[0]) is not None})
    casi, abbinamenti, righe_per_g = [], [], {}
    for g in giornate:
        righe_per_g[g] = sum(1 for r in giocate if r and bt.riga_e_della_giornata(r[0], g))
        casi.append({"f": "calcolo", "a": [{
            "giornata": str(g), "partite": per_giornata.get(g, []), "righeStato": fogli["Stato"],
            "righeGiocate": giocate, "righeClassifica": fogli["Classifica"], "righeCassa": fogli["Cassa"],
            "manualiExtra": None, "sheetIdGiocate": SHEET_ID}]})
        nomi = {r[2] for r in giocate if len(r) > 2 and bt.riga_e_della_giornata(r[0], g)}
        for nome in nomi:  # ogni nome vero, anche scritto storto apposta
            for variante in (nome, nome.replace("-", " "), " - ".join(reversed(nome.split("-"))), nome.upper()):
                abbinamenti.append({"f": "abbina", "a": [variante, per_giornata.get(g, [])]})
    print(f"Dati veri: {len(giocate)} righe in Giocate, giornate {giornate[0]}-{giornate[-1]}, "
          f"{sum(len(v) for v in per_giornata.values())} partite Football-Data")
    confronta(abbinamenti, "nomi partita veri (e storpiati)")
    confronta(casi, f"giornate vere ({len(casi)}, foglio intero a ogni calcolo)")

    piu_pesante = max(giornate, key=lambda g: (righe_per_g[g], g))
    with tempfile.TemporaryDirectory() as cartella:
        percorso = os.path.join(cartella, "giornata.json")
        with open(percorso, "w") as f:
            json.dump(next(c["a"][0] for c in casi if c["a"][0]["giornata"] == str(piu_pesante)), f, ensure_ascii=False)
        misura = subprocess.run(["node", RUNNER, "--misura", percorso], check=True, capture_output=True, text=True)
    print(f"CPU TypeScript, Giornata {piu_pesante} ({righe_per_g[piu_pesante]} righe sue, "
          f"{len(giocate)} lette): {misura.stdout.strip()}")


if __name__ == "__main__":
    main()
