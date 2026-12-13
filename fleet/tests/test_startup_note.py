"""Revive logs each start it made (startups.jsonl) for the daily report's startup times."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402


def test_a_revive_start_is_logged_with_its_time_and_cause(tmp_path, monkeypatch):
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "_mac_uptime_s", lambda: 600.0)  # booted 10 min ago
    fleet._startup_note({"persona": "Bot", "status": "revived", "started_by": "fleet launch"}, 1000.0, now=1012.5)
    fleet._startup_note({"persona": "Old", "status": "alive"}, 1000.0, now=1013.0)  # nothing started: no row
    fleet._startup_note({"persona": "X", "status": "revived"}, 0.0, now=1013.0)  # no start time: no row
    rows = [json.loads(x) for x in (tmp_path / "startups.jsonl").read_text().splitlines()]
    assert len(rows) == 1
    r = rows[0]
    assert r["persona"] == "Bot" and r["ms"] == 12500 and r["ok"] and r["cause"] == "mac-restart" and r["kind"] == "agent-revive"


def test_a_late_revive_is_not_called_a_restart(tmp_path, monkeypatch):
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "_mac_uptime_s", lambda: 86400.0)
    fleet._startup_note({"persona": "Bot", "status": "failed to revive (it did not report in)"}, 1000.0, now=1025.0)
    r = json.loads((tmp_path / "startups.jsonl").read_text())
    assert r["cause"] == "revive" and not r["ok"] and r["ms"] == 25000
