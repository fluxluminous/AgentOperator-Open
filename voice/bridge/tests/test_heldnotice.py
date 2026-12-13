"""A message held by a question on an agent's screen raises one notice after 10 minutes
(app/heldnotice.py). Dec 12, 2026: three sends waited a day behind a menu with the phone in the
background and he learned of it only when the 24-hour cap failed them."""

import asyncio
import types

from app import heldnotice
from app.delivery import TYPING, DeliveryLedger


def _mgr(tmp_path, now):
    led = DeliveryLedger(tmp_path / "d.json")
    led.now = lambda: now[0]
    m = types.SimpleNamespace(delivery=led, machine="redmac",
                              _last_rows=[{"session_id": "s-health", "name": "FitBot", "machine": "goldmac"},
                                          {"session_id": "s-home", "name": "HouseKit", "machine": "redmac"}])
    return m, led


def test_one_notice_per_held_send_after_ten_minutes_never_repeated(tmp_path):
    now = [1000.0]
    m, led = _mgr(tmp_path, now)
    led.add("s-health", "t1", "one", mid="a")
    led.add("s-health", "t2", "two", mid="b")  # queued behind it: no second notice
    led.update("t1", state=TYPING, code="menu")
    told = []

    async def alert(text, sid):
        told.append((text, sid))
    assert asyncio.run(heldnotice.check(m, alert, now=now[0] + 9 * 60)) == []  # 9 minutes: not yet
    assert asyncio.run(heldnotice.check(m, alert, now=now[0] + 10 * 60)) == ["s-health"]
    assert told == [("FitBot on goldmac is stopped at a prompt (your message waits behind it). Tap to answer.",
                     "s-health")]
    for k in (11, 60, 600):  # every later pass, and after a restart (the mark is persisted)
        assert asyncio.run(heldnotice.check(m, alert, now=now[0] + k * 60)) == []
    again = DeliveryLedger(tmp_path / "d.json")
    assert again.by_turn("t1")["held_noticed"] and heldnotice.due(again.pending(), now[0] + 10**5) == []
    assert len(told) == 1


def test_only_a_question_counts_and_the_clock_starts_when_it_was_held(tmp_path):
    now = [1000.0]
    m, led = _mgr(tmp_path, now)
    led.add("s-home", "t1", "one", mid="a")
    led.update("t1", state=TYPING, code="unsent_text")  # text in the box is not a question
    assert heldnotice.due(led.pending(), now[0] + 3600) == []
    now[0] = 2000.0
    led.update("t1", state=TYPING, code="menu")  # held by a question from here
    assert heldnotice.due(led.pending(), 2000.0 + 9 * 60) == []
    (e,) = heldnotice.due(led.pending(), 2000.0 + 10 * 60)
    assert e["turn_id"] == "t1"
    assert heldnotice.words("HouseKit", "redmac", "redmac") == \
        "HouseKit is stopped at a prompt (your message waits behind it). Tap to answer."
    # Dec 12: never "bluemac on bluemac"
    assert heldnotice.words("bluemac", "bluemac", "redmac").startswith("bluemac is stopped at a prompt")
    assert heldnotice.words("ZestFX", "bluemac", "redmac").startswith("ZestFX on bluemac is stopped")
    led.update("t1", state="delivered")
    assert heldnotice.due(led.pending(), now[0] + 10**5) == []
