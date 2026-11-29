"""Dopo il salvataggio di una schedina la giornata si ricalcola subito (29/11/2026)."""
import asyncio

import bot_telegram as bt


def test_ricalcola_la_giornata_giusta(monkeypatch):
    chiamate = []
    monkeypatch.setattr(bt, "esegui_calcolo_risultati", lambda g, *a, **k: chiamate.append(g))
    asyncio.run(bt.ricalcola_dopo_salvataggio(12))
    assert chiamate == [12]


def test_un_errore_nel_ricalcolo_non_rompe_il_salvataggio(monkeypatch):
    def boom(*_a, **_k):
        raise RuntimeError("Football-Data giu'")
    monkeypatch.setattr(bt, "esegui_calcolo_risultati", boom)
    asyncio.run(bt.ricalcola_dopo_salvataggio(12))  # non deve sollevare
