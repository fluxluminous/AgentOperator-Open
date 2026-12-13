import json
import sys
from pathlib import Path

import pytest

from app.priority import norm_priority
from app.sessions import attention_state

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "fleet"))
import fleet  # noqa: E402


@pytest.mark.parametrize("v,exp", [(None, 1), ("", 1), ("x", 1), (True, 1), (0, 0), ("2", 2),
                                   (3, 3), (9, 3), (-4, 0), (2.7, 2)])
def test_norm_priority(v, exp):
    assert norm_priority(v) == exp


def test_fleet_priority_parsing():
    assert fleet._priority() == 1
    assert fleet._priority(None, urgent=True) == 3
    assert fleet._priority(0, urgent=True) == 3
    assert fleet._priority("2") == 2
    assert fleet._priority(7) == 3
    assert fleet._priority("junk") == 1


def test_pop_priority_flags():
    assert fleet._pop_priority(["a", "b"]) == (1, ["a", "b"])
    assert fleet._pop_priority(["a", "--priority", "2", "b"]) == (2, ["a", "b"])
    assert fleet._pop_priority(["a", "--priority=0"]) == (0, ["a"])
    assert fleet._pop_priority(["a", "--urgent"]) == (3, ["a"])


def test_roster_row_defaults_priority():
    r = {"live": True, "status": "idle"}
    attention_state(r, None)
    assert r["priority"] == 1
    attention_state(r, {"state": "idle", "priority": 3})
    assert r["priority"] == 3


def test_cmd_msg_stores_priority(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(fleet, "INBOX_DIR", tmp_path)
    monkeypatch.setattr(fleet, "MESSAGES_LOG", tmp_path / "messages.jsonl")  # once the live log
    # Run from a session, the send would try to wake "sid1" for real (and write autowake.json).
    monkeypatch.setattr(fleet, "_message_wake", lambda *a, **k: {"status": "not_requested"})
    monkeypatch.setattr(fleet, "_resolve", lambda x: "sid1")
    # Since Dec 7 a send to a name that is no session here is refused; "sid1" is one in this test.
    monkeypatch.setattr(fleet, "_msg_target_known", lambda sid: True)
    fleet.cmd_msg(["bot", "hi", "me", "--priority", "2"])
    fleet.cmd_msg(["bot", "yo"])
    rows = [json.loads(l) for l in (tmp_path / "sid1.jsonl").read_text().splitlines()]
    assert [r["priority"] for r in rows] == [2, 1]
    assert fleet._inbox_stats.__name__  # stats take the max, below
    monkeypatch.setattr(fleet, "INBOX_DIR", tmp_path)
    assert fleet._inbox_stats("sid1")["priority"] == 2


def test_alert_level_zero_pushes_nothing(tmp_path, monkeypatch):
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "ALERTS_LOG", tmp_path / "alerts.jsonl")
    monkeypatch.setattr("subprocess.run", lambda *a, **k: pytest.fail("pushed"))
    monkeypatch.setattr("subprocess.Popen", lambda *a, **k: pytest.fail("pushed"))
    res = fleet._alert_owner("routine", priority=0)
    assert res["alerted"] is False
    assert json.loads((tmp_path / "alerts.jsonl").read_text())["priority"] == 0


def _apply(monkeypatch, tmp_path, dec, alive=True):
    calls = {"wake": [], "alert": []}
    monkeypatch.setattr(fleet, "TRIAGE_STATE", tmp_path / "ts.json")
    monkeypatch.setattr(fleet, "_operator_alive", lambda sid: alive)
    monkeypatch.setattr(fleet, "_wake", lambda sid, m, s: calls["wake"].append(m))
    monkeypatch.setattr(fleet, "_alert_owner",
                        lambda msg, urgent=False, sid="", priority=None: calls["alert"].append(priority))
    out = fleet._triage_apply(dec, "x blocked", {}, [], "op")
    return out, calls


def test_triage_levels(tmp_path, monkeypatch):
    base = {"decision": "escalate", "reason": "r", "message": "m"}
    out, c = _apply(monkeypatch, tmp_path, dict(base, priority=0))
    assert out == "quiet" and not c["wake"] and not c["alert"]
    out, c = _apply(monkeypatch, tmp_path, dict(base, priority=1))
    assert out == "quiet" and not c["wake"]
    out, c = _apply(monkeypatch, tmp_path, dict(base, priority=2))
    assert out == "escalate" and len(c["wake"]) == 1 and not c["alert"]
    assert "[batched, level 1]" in c["wake"][0]
    out, c = _apply(monkeypatch, tmp_path, dict(base, priority=3))
    assert c["wake"] and c["alert"] == [3]
    out, c = _apply(monkeypatch, tmp_path, {"decision": "alert", "reason": "r", "urgent": True})
    assert c["alert"] == [3]
    out, c = _apply(monkeypatch, tmp_path, {"decision": "alert", "reason": "r"})
    assert c["alert"] == [1]
