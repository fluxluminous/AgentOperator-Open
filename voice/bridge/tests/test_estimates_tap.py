"""Time estimates at the bridge (estimates.py, Dec 10, 2026): every finished reply is read for time
estimates and finishes, written to estimates.jsonl in the fleet folder (mode 600), the reply itself
untouched; a twice-ended reply counts once; no agent name or the switch off writes nothing; the
summary route reads the ledger."""
import json
import os
import stat
import time

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import estimates as ES


@pytest.fixture
def ledger(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_FLEET_DIR", str(tmp_path))
    monkeypatch.delenv("FLEETVOICE_ESTIMATES", raising=False)
    return tmp_path / "estimates.jsonl"


def tracker(names=None, clock=None):
    names = names if names is not None else {"s1": ("builder", "m1"), "s2": ("planner", "m2")}
    t = ES.Tracker(lambda sid: names.get(sid, ("", "")), lambda: "Sam",
                   clock or time.time, sync=True)
    return t


def end(t, sid, text, turn="t1", **kw):
    ev = {"type": "turn_end", "turn_id": turn, "text": text, "session_id": sid, **kw}
    t(sid, ev)
    return ev


def rows(p):
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


def test_a_reply_with_an_estimate_is_one_ledger_row_and_the_reply_is_untouched(ledger):
    t = tracker()
    text = "[news]\nThe fix is merged. The update should reach your phone in about fifteen minutes."
    ev = end(t, "s1", text, quiet=True)
    assert ev["text"] == text  # never changed
    got = rows(ledger)
    assert len(got) == 1 and got[0]["type"] == "estimate" and got[0]["id"] == "E-1"
    assert got[0]["agent"] == "builder" and got[0]["machine"] == "m1" and got[0]["session"] == "s1"
    assert got[0]["high_min"] == 15 and got[0]["kind"] == "deploy" and got[0]["quiet"] is True
    assert stat.S_IMODE(os.stat(ledger).st_mode) == 0o600


def test_the_same_reply_ended_twice_counts_once_and_other_events_are_ignored(ledger):
    t = tracker()
    end(t, "s1", "The parser rebuild should take about twenty minutes.")
    end(t, "s1", "The parser rebuild should take about twenty minutes.")
    t("s1", {"type": "sentence", "turn_id": "t1", "text": "It should take ten minutes."})
    assert len(rows(ledger)) == 1


def test_a_later_reply_reporting_it_done_closes_it(ledger):
    clock = [time.time() - 3600]
    t = tracker(clock=lambda: clock[0])
    end(t, "s1", "The parser rebuild should take about twenty minutes.", turn="t1")
    clock[0] += 1500
    end(t, "s1", "The parser rebuild is merged and live.", turn="t2")
    got = rows(ledger)
    assert [r["type"] for r in got] == ["estimate", "done"]
    assert got[1]["id"] == "E-1" and got[1]["how"] == "reply"


def test_no_agent_name_or_switched_off_writes_nothing(ledger, monkeypatch):
    t = tracker(names={})
    end(t, "s9", "The fix should take about ten minutes.")
    assert rows(ledger) == []
    monkeypatch.setenv("FLEETVOICE_ESTIMATES", "off")
    end(tracker(), "s1", "The fix should take about ten minutes.", turn="t5")
    assert rows(ledger) == []


def test_the_worker_thread_handles_replies_off_the_caller(ledger):
    t = ES.Tracker(lambda sid: ("builder", "m1"), lambda: "Sam")
    t("s1", {"type": "turn_end", "turn_id": "x", "text": "The export should take about an hour."})
    for _ in range(100):
        if rows(ledger):
            break
        time.sleep(0.02)
    assert rows(ledger)[0]["high_min"] == 60


def test_summary_route(ledger):
    app = FastAPI()
    app.include_router(ES.router)
    end(tracker(), "s1", "The parser rebuild should take about twenty minutes.")
    r = TestClient(app).get("/api/estimates/summary").json()
    assert r["open"] == 1 and r["overdue"] == 0
    assert r["line"].startswith("Estimates: 1 open, 0 overdue")
    assert r["spoken"].startswith("This week agents gave 1 time estimate")
