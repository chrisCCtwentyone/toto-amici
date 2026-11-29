#!/usr/bin/env python3
"""Genera i file di riferimento ("golden") per il costruttore di snapshot in TypeScript.
Dati FINTI (tests/dati_finti.py), nessuna rete, nessun segreto. Ogni file contiene input, snapshot,
avvisi, impronta e segnale prodotti da statistiche.py: il TS deve dare lo stesso risultato.
Uso: python3 scripts/genera_golden_snapshot.py"""
import json
import os
import sys
from datetime import timedelta

RADICE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, RADICE)
sys.path.insert(0, os.path.join(RADICE, "tests"))

import dati_finti as dati  # noqa: E402
import statistiche as st  # noqa: E402

DESTINAZIONE = os.path.join(RADICE, "frontend", "worker", "bot", "snapshot", "golden")

CASI = {
    "base": lambda: dati.dataset_base(),
    "stagione-38": lambda: dati.dataset_stagione(),
    "stagione-12": lambda: dati.dataset_stagione(giornate=12, seed=3),
    "stagione-20-senza-ritirato": lambda: dati.dataset_stagione(giornate=20, ritirato=False, seed=11),
    "stagione-5": lambda: dati.dataset_stagione(giornate=5, seed=99),
}


def main():
    os.makedirs(DESTINAZIONE, exist_ok=True)
    for nome, crea in CASI.items():
        classifica, cassa, giocate, fd, adesso = crea()
        snapshot, avvisi = st.costruisci_snapshot_con_avvisi(classifica, cassa, giocate, fd, adesso)
        adesso_dopo = adesso + timedelta(minutes=15)
        corpo = {
            "input": {"classifica": classifica, "cassa": cassa, "giocate": giocate, "partiteFd": fd,
                      "adesso": adesso.strftime("%Y-%m-%dT%H:%M:%SZ")},
            "snapshot": snapshot,
            "avvisi": avvisi,
            "impronta": st.impronta_snapshot(snapshot),
            "segnale": st.costruisci_segnale(snapshot, adesso_dopo),
            "adessoSegnale": adesso_dopo.strftime("%Y-%m-%dT%H:%M:%SZ"),
        }
        percorso = os.path.join(DESTINAZIONE, f"{nome}.json")
        with open(percorso, "w") as f:
            json.dump(corpo, f, ensure_ascii=False, sort_keys=True)
        print(f"{nome}: {os.path.getsize(percorso) // 1024} KB, {len(avvisi)} avvisi")


if __name__ == "__main__":
    main()
