"""An alert another Mac could not hand to the operator's Mac is forwarded again until taken.

Dec 12, 2026: bluemac rebooted at 9:37 AM; 57 s later its alert that TideOS waited at the
development channels warning could not reach redmac (ssh not up yet), fell back to bluemac's own
alerts.jsonl (no phone reads it) and was never tried again. TideOS waited about 22 hours.
"""
import json
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402


@pytest.fixture
def mac(monkeypatch, tmp_path):
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "ALERTS_LOG", tmp_path / "alerts.jsonl")
    monkeypatch.setattr(fleet, "ALERTS_UNFORWARDED", tmp_path / "alerts-unforwarded.jsonl")
    monkeypatch.setattr(fleet, "_this_machine", lambda: "bluemac")
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: False)
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {"machine": "redmac"})
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "")
    monkeypatch.setattr(fleet, "_hosts", lambda: {"redmac": {"ssh": "redmac"}})
    monkeypatch.setattr(fleet, "_personas", lambda: {})
    monkeypatch.setattr("subprocess.run", lambda *a, **k: None)  # no Mac notification in tests
    st = {"up": False, "dialed": []}

    def remote(entry, args, timeout=30, cached=True):
        st["dialed"].append(args)
        return {"alerted": True} if st["up"] else {"error": "ssh: connect timed out", "offline": True}
    monkeypatch.setattr(fleet, "_remote", remote)
    return st


def queued():
    try:
        return [json.loads(x) for x in fleet.ALERTS_UNFORWARDED.read_text().splitlines() if x.strip()]
    except OSError:
        return []


def test_a_forward_that_fails_is_kept_and_sent_once_the_operator_mac_answers(mac):
    fleet._alert_owner("CoinBot needs you", priority=2, source="s-profit")
    assert [r["message"] for r in queued()] == ["CoinBot needs you"]
    assert "CoinBot needs you" in fleet.ALERTS_LOG.read_text()  # the local trace stays as before
    assert fleet._alert_forward_retry() == {"forwarded": 0, "kept": 1, "dropped": 0}  # still down
    mac["up"] = True
    assert fleet._alert_forward_retry() == {"forwarded": 1, "kept": 0, "dropped": 0}
    last = mac["dialed"][-1]
    assert last[:2] == ["alert", "CoinBot needs you"] and "--no-forward" in last and "s-profit" in last
    assert queued() == [] and fleet._alert_forward_retry() == {}  # taken: never again


def test_a_prompt_alert_is_dropped_once_its_session_no_longer_waits(mac, monkeypatch):
    fleet._owner_prompt_alert("s-flow", "TideOS on bluemac is stopped at a prompt. Tap to answer.")
    (row,) = queued()
    assert row["kind"] == "prompt" and row["source"] == "s-flow"
    monkeypatch.setattr(fleet, "_personas", lambda: {"s-flow": {"name": "TideOS", "start_wait": {"pane": "%0"}}})
    assert fleet._alert_forward_retry()["kept"] == 1  # still waiting there: kept
    monkeypatch.setattr(fleet, "_personas", lambda: {"s-flow": {"name": "TideOS"}})
    mac["up"] = True
    n = len(mac["dialed"])
    assert fleet._alert_forward_retry() == {"forwarded": 0, "kept": 0, "dropped": 1}
    assert len(mac["dialed"]) == n  # answered meanwhile: not sent late


def test_order_is_kept_and_a_day_old_alert_is_dropped(mac):
    fleet._alert_forward_later("old", 2)
    rows = queued()
    rows[0]["ts"] = time.time() - fleet.FORWARD_LATER_MAX_S - 10
    fleet.ALERTS_UNFORWARDED.write_text(json.dumps(rows[0]) + "\n")
    fleet._alert_forward_later("first", 2)
    fleet._alert_forward_later("second", 3)
    mac["up"] = True
    assert fleet._alert_forward_retry() == {"forwarded": 2, "kept": 0, "dropped": 1}
    assert [a[1] for a in mac["dialed"]] == ["first", "second"]


def test_the_operator_mac_itself_never_forwards(mac, monkeypatch):
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: True)
    fleet._alert_forward_later("x", 2)
    assert fleet._alert_forward_retry() == {} and mac["dialed"] == []
