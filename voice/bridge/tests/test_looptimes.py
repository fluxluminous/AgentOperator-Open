"""Loop timers (looptimes.py): the page's visit becomes one ledger line (no message text, mode 600),
title, kind and estimate from the cached loop feed when it knows the loop, and glances skipped."""
import json
import os
import stat
import time

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import looptimes as LT


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_FLEET_DIR", str(tmp_path))
    app = FastAPI()
    app.include_router(LT.router)

    class Feed:
        res = {"all": [{"ref": "DeskBot@redmac/L-3", "agent": "DeskBot", "machine": "redmac",
                        "title": "Pick the board finish", "loop_kind": "conversation",
                        "estimate_min": 20}]}
    app.state.loopfeed = Feed()
    return TestClient(app), tmp_path / "loop-times.jsonl"


def body(**kw):
    t0 = time.time() * 1000
    b = {"agent": "DeskBot", "machine": "redmac", "loop_id": "L-3", "ref": "DeskBot@redmac/L-3",
         "kind": "", "estimate_min": None, "title": "Which finish?", "start": t0,
         "end": t0 + 600_000, "active_s": 420, "reason": "closed", "source": "list"}
    b.update(kw)
    return b


def test_visit_is_one_line_with_the_feeds_title_kind_and_estimate(client):
    c, path = client
    r = c.post("/api/loops/time", json=body()).json()
    assert r == {"ok": True, "kept": True, "actual_min": 7.0}
    line = json.loads(path.read_text().strip())
    assert line["title"] == "Pick the board finish" and line["kind"] == "conversation"
    assert line["estimate_min"] == 20 and line["active_s"] == 420 and line["reason"] == "closed"
    assert line["day"] == line["start"][:10] and line["source"] == "list"
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o600


def test_unknown_loop_keeps_the_pages_fields_and_appends(client):
    c, path = client
    c.post("/api/loops/time", json=body(ref="ZestFX@bluemac/L-9", agent="ZestFX", loop_id="L-9",
                                         kind="answer", estimate_min=5, reason="answered",
                                         source="round"))
    c.post("/api/loops/time", json=body(ref="X@m/L-1", agent="X", loop_id="L-1", kind="weird",
                                         reason="nonsense"))
    a, b = [json.loads(x) for x in path.read_text().splitlines()]
    assert (a["agent"], a["kind"], a["estimate_min"], a["source"]) == ("ZestFX", "answer", 5, "round")
    assert a["title"] == "Which finish?"
    assert (b["kind"], b["reason"]) == ("", "stopped")


def test_glances_and_bad_ids_are_not_kept(client):
    c, path = client
    assert c.post("/api/loops/time", json=body(active_s=2)).json()["kept"] is False
    assert c.post("/api/loops/time", json=body(loop_id="../x")).json()["ok"] is False
    assert not path.exists()


def test_active_time_never_exceeds_the_visit():
    t0 = 1_765_000_000_000
    e = LT.entry({"agent": "A", "loop_id": "L-1", "start": t0, "end": t0 + 60_000, "active_s": 9999})
    assert e["active_s"] == 61 and e["actual_min"] == 1.0
    assert LT.entry({"agent": "A", "loop_id": "L-1", "start": t0, "end": t0 - 1, "active_s": 9}) is None
