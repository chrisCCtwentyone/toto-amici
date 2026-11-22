#!/usr/bin/env python3
"""
Tappa 2 del bot su Cloudflare: prova SULLA LETTURA di Google Sheets dal Worker.

1. Legge Giocate!A:I, Classifica, Cassa!A:D, Stato!A:B con googleapiclient, come il
   bot (solo chiamate get), e gli stessi fogli con frontend/worker/sheets.ts (scope
   readonly, una batchGet), e li confronta CELLA PER CELLA (valore e tipo). Si ferma
   alla prima differenza (uscita 1).
2. Fa girare il calcolo: Python (esegui_calcolo_risultati, con un Sheets finto che
   non scrive) sui dati letti da Python, TypeScript (calcolaGiornata) sui dati letti
   da TypeScript, per ogni giornata vera, e confronta le scritture. Le partite
   vengono da Football-Data con UNA sola chiamata (per la stagione).

NON SCRIVE NIENTE su Sheets. Segreti: cartella CARTELLA_SEGRETI (configurazione locale
e credenziali), come per scripts/differenziale_calcolo.py. Serve Node >= 23.

    CARTELLA_SEGRETI=/percorso/Toto_Amici_Progetto python3 scripts/differenziale_lettura.py
"""
import json
import os
import subprocess
import sys
import tempfile

RADICE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SEGRETI = os.environ.get("CARTELLA_SEGRETI", RADICE)
with open(os.path.join(SEGRETI, ".env")) as f:
    for riga in f:
        riga = riga.strip()
        if riga and "=" in riga and not riga.startswith("#"):
            chiave, valore = riga.split("=", 1)
            os.environ.setdefault(chiave, valore.strip().strip('"').strip("'"))
sys.path.insert(0, RADICE)
sys.path.insert(0, os.path.join(RADICE, "scripts"))
sys.path.insert(0, os.path.join(RADICE, "tests"))
os.chdir(SEGRETI)  # SERVICE_ACCOUNT_FILE e' un percorso relativo

import differenziale_calcolo as dc  # noqa: E402  (importa anche bot_telegram)
import bot_telegram as bt  # noqa: E402
import statistiche as st  # noqa: E402

# Ai sottoprocessi node non va l'ambiente intero (contiene i segreti caricati dalla configurazione locale).
AMBIENTE_NODE = {k: os.environ[k] for k in ("PATH", "HOME") if k in os.environ}

LETTURA_TS = os.path.join(RADICE, "scripts", "differenziale_lettura.mjs")
RANGE = {"Giocate": "Giocate!A:I", "Classifica": "Classifica", "Cassa": "Cassa!A:D", "Stato": "Stato!A:B"}


def leggi_python():
    """Come il bot: values().get per ogni foglio, senza valueRenderOption."""
    servizio = bt.connetti_sheets()
    fogli = {nome: servizio.spreadsheets().values().get(spreadsheetId=bt.SPREADSHEET_ID, range=r)
             .execute(num_retries=3).get("values") for nome, r in RANGE.items()}
    return fogli, bt.id_foglio_giocate(servizio)


def leggi_typescript():
    with tempfile.TemporaryDirectory() as cartella:
        uscita = os.path.join(cartella, "ts.json")
        subprocess.run(["node", LETTURA_TS, uscita], check=True, env={**AMBIENTE_NODE, "CARTELLA_SEGRETI": SEGRETI})
        with open(uscita) as f:
            d = json.load(f)
    return d["fogli"], d["sheetIdGiocate"], d["cpu"]


def confronta_celle(py, ts):
    """Cella per cella, tipo compreso; esce alla prima differenza. Restituisce (righe, celle) confrontate."""
    righe = celle = 0
    for nome in RANGE:
        a, b = py[nome], ts[nome]
        if (a is None) != (b is None):
            sys.exit(f"DIFFERENZA: foglio {nome} vuoto in uno solo (python {a is None}, ts {b is None})")
        if a is None:
            continue
        if len(a) != len(b):
            sys.exit(f"DIFFERENZA: {nome} ha {len(a)} righe in Python, {len(b)} in TypeScript")
        for i, (ra, rb) in enumerate(zip(a, b)):
            if len(ra) != len(rb):
                sys.exit(f"DIFFERENZA: {nome} riga {i + 1}: {len(ra)} celle in Python, {len(rb)} in TypeScript")
            for j, (ca, cb) in enumerate(zip(ra, rb)):
                if ca != cb or type(ca) is not type(cb):
                    sys.exit(f"DIFFERENZA: {nome} riga {i + 1} colonna {j + 1}: python {ca!r} ({type(ca).__name__}), ts {cb!r} ({type(cb).__name__})")
                celle += 1
            righe += 1
    return righe, celle


def partite_per_giornata():
    risposta = bt.richiedi_con_retry("https://api.football-data.org/v4/competitions/SA/matches",
                                     headers={"X-Auth-Token": bt.FOOTBALL_DATA_KEY})
    per_giornata = {}
    for m in risposta.json().get("matches", []):
        per_giornata.setdefault(m["matchday"], []).append(m)
    return per_giornata


def caso(fogli, partite, g, sheet_id):
    return {"f": "calcolo", "a": [{"giornata": str(g), "partite": partite.get(g, []), "righeStato": fogli["Stato"],
            "righeGiocate": fogli["Giocate"], "righeClassifica": fogli["Classifica"], "righeCassa": fogli["Cassa"],
            "manualiExtra": None, "sheetIdGiocate": sheet_id}]}


def main():
    fogli_py, id_py = leggi_python()
    fogli_ts, id_ts, cpu = leggi_typescript()
    if id_py != id_ts:
        sys.exit(f"DIFFERENZA: sheetId di Giocate, python {id_py}, ts {id_ts}")
    righe, celle = confronta_celle(fogli_py, fogli_ts)
    print(f"Lettura: {righe} righe e {celle} celle confrontate fra Python e TypeScript "
          f"({', '.join(f'{n}: {len(v or [])} righe' for n, v in fogli_py.items())}), zero differenze; sheetId Giocate uguale")

    # Calcolo: Python sui dati di Python, TypeScript sui dati di TypeScript.
    dc.SHEET_ID = id_py
    partite = partite_per_giornata()
    giocate = fogli_py["Giocate"] or []
    giornate = sorted({int(st.numero_giornata(r[0])) for r in giocate[1:] if r and st.numero_giornata(r[0]) is not None})
    casi_py = [caso(fogli_py, partite, g, id_py) for g in giornate]
    casi_ts = [caso(fogli_ts, partite, g, id_ts) for g in giornate]
    with tempfile.TemporaryDirectory() as cartella:
        ingresso, uscita = os.path.join(cartella, "casi.json"), os.path.join(cartella, "ts.json")
        with open(ingresso, "w") as f:
            json.dump(casi_ts, f, ensure_ascii=False)
        subprocess.run(["node", dc.RUNNER, ingresso, uscita], check=True, env=AMBIENTE_NODE)
        with open(uscita) as f:
            risultati_ts = json.load(f)
    scritture = 0
    for g, c_py, r_ts in zip(giornate, casi_py, risultati_ts):
        r_py = json.loads(json.dumps(dc.esegui_python(c_py), ensure_ascii=False))
        if r_py != r_ts:
            print(f"DIFFERENZA nel calcolo della giornata {g}:")
            print("  python:", json.dumps(r_py, ensure_ascii=False)[:3000])
            print("  ts    :", json.dumps(r_ts, ensure_ascii=False)[:3000])
            sys.exit(1)
        scritture += len(r_py["celle"]) + len(r_py["stili"]) + len(r_py["cassaNuove"]) + (1 if r_py["classifica"] else 0)
    print(f"Calcolo: {len(giornate)} giornate ({giornate[0]}-{giornate[-1]}), {scritture} scritture confrontate "
          f"(celle, colori, Classifica, Cassa), zero differenze")
    print("CPU TypeScript:", json.dumps({k: round(v, 3) if isinstance(v, float) else v for k, v in cpu.items()}))


if __name__ == "__main__":
    main()
