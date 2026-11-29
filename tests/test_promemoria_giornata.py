"""Il promemoria schedine parte 30 minuti prima della prima partita di TUTTA la giornata,
non della prima partita di oggi (altrimenti a giornata iniziata scrive "si chiudono le schedine")."""
from datetime import datetime

import pytz

import bot_telegram as bt


def _partita(giornata, utc):
    return {"matchday": giornata, "utcDate": utc}


def test_il_promemoria_e_30_minuti_prima_della_prima_partita_della_giornata():
    partite = [_partita(13, "2026-11-28T14:00:00Z"), _partita(13, "2026-11-29T11:00:00Z")]
    quando = bt.orario_promemoria_giornata(partite, 13)
    assert quando == datetime(2026, 11, 28, 13, 30, tzinfo=pytz.UTC)


def test_a_giornata_iniziata_il_promemoria_e_nel_passato():
    # 29/11 ore 12:00 italiane: la prima partita della G13 e' del 28/11, quindi non si schedula
    partite = [_partita(13, "2026-11-28T14:00:00Z"), _partita(13, "2026-11-29T11:30:00Z")]
    adesso = datetime(2026, 11, 29, 11, 0, tzinfo=pytz.UTC)
    assert bt.orario_promemoria_giornata(partite, 13) < adesso


def test_giornata_senza_orari():
    assert bt.orario_promemoria_giornata([_partita(13, None)], 13) is None
    assert bt.orario_promemoria_giornata([], 13) is None
