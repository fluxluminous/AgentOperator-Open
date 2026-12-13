"""The load alarm: when this Mac's 1-minute load per core stays above the limit for 2
minutes, the operator here gets ONE message (fleet.py _load_alarm_tick). Fakes only."""

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402

T0 = 1_800_000_000.0
CORES = 8          # limit = 2.5 * 8 = 20
HIGH, LOW = 30.0, 5.0


@pytest.fixture()
def fl(tmp_path, monkeypatch):
    d = tmp_path / "fleet"
    d.mkdir()
    for name, path in {"FLEET_DIR": d, "INBOX_DIR": d / "inbox", "PERSONAS": d / "personas.json",
                       "OPERATOR": d / "operator.json", "LINEAGE": d / "lineage.json",
                       "MSG_LOG": d / "messages.jsonl",
                       "FLEET_CONFIG": tmp_path / "config.json"}.items():
        if hasattr(fleet, name):
            monkeypatch.setattr(fleet, name, path)
    monkeypatch.delenv("FLEET_LOAD_ALARM", raising=False)
    monkeypatch.setattr(fleet, "_top_cpu", lambda n=3: [
        {"name": "rustc", "cpu": 640.0, "project": "Sketch-to-CNC"},
        {"name": "Google Chrome Helper", "cpu": 120.0, "project": ""},
        {"name": "camcad", "cpu": 90.0, "project": ""}])
    wakes = []
    monkeypatch.setattr(fleet, "_message_wake", lambda sid, sender, wake=None, driven="":
                        wakes.append((sid, sender, wake)) or {"status": "woken"})
    monkeypatch.setattr(fleet, "_log_message", lambda row: None)
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "op-sid")
    fleet._wakes = wakes
    return fleet


def inbox(f, sid="op-sid"):
    p = f.INBOX_DIR / f"{sid}.jsonl"
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


def tick(f, t, load):
    return f._load_alarm_tick(now=t, load1=load, cores=CORES)


def test_limit_is_per_core_times_cores(fl):
    st = tick(fl, T0, LOW)
    assert st["limit"] == 20.0 and not inbox(fl)


def test_one_high_minute_is_not_enough_two_are(fl):
    tick(fl, T0, HIGH)
    assert not inbox(fl)
    st = tick(fl, T0 + 60, HIGH)
    rows = inbox(fl)
    assert len(rows) == 1 and st["sent"] == {"status": "woken"}
    m = rows[0]
    assert m["priority"] == 2 and m["sender"]["name"] == "load"
    assert "load 30.0 on 8 cores" in m["text"]
    assert "rustc 640% (Sketch-to-CNC)" in m["text"] and "camcad 90%" in m["text"]
    assert fl._wakes == [("op-sid", m["sender"], True)]


def test_at_the_limit_or_a_dip_restarts_the_streak(fl):
    tick(fl, T0, HIGH)
    tick(fl, T0 + 60, 20.0)          # equal is not above
    tick(fl, T0 + 120, HIGH)
    assert not inbox(fl)
    tick(fl, T0 + 180, HIGH)
    assert len(inbox(fl)) == 1


def test_a_stalled_loop_restarts_the_streak(fl):
    tick(fl, T0, HIGH)
    tick(fl, T0 + 600, HIGH)         # ten minutes unseen: not proof it stayed high
    assert not inbox(fl)


def test_at_most_one_alarm_per_30_minutes(fl):
    for i in range(30):              # high for half an hour
        tick(fl, T0 + 60 * i, HIGH)
    assert len(inbox(fl)) == 1
    tick(fl, T0 + 60 + 30 * 60, HIGH)
    assert len(inbox(fl)) == 2


def test_off_switch_config_and_env(fl, monkeypatch):
    fl.FLEET_CONFIG.write_text(json.dumps({"load_alarm": {"enabled": False}}))
    for i in range(5):
        assert tick(fl, T0 + 60 * i, HIGH) == {}
    fl.FLEET_CONFIG.write_text("{}")
    monkeypatch.setenv("FLEET_LOAD_ALARM", "off")
    for i in range(5, 10):
        assert tick(fl, T0 + 60 * i, HIGH) == {}
    assert not inbox(fl)


def test_config_thresholds(fl):
    fl.FLEET_CONFIG.write_text(json.dumps({"load_alarm": {"per_core": 4, "sustain_min": 3}}))
    tick(fl, T0, HIGH)               # 30 is below 4 * 8 = 32
    tick(fl, T0 + 60, HIGH)
    assert not inbox(fl)
    tick(fl, T0 + 120, 40.0)
    tick(fl, T0 + 180, 40.0)
    assert not inbox(fl)             # 2 minutes of a 3 minute rule
    tick(fl, T0 + 240, 40.0)
    assert len(inbox(fl)) == 1


def test_no_operator_sends_nothing(fl, monkeypatch):
    monkeypatch.setattr(fl, "_operator_sid", lambda: "")
    for i in range(5):
        st = tick(fl, T0 + 60 * i, HIGH)
    assert "sent" not in st and "last_alarm" not in st
    assert not list(fl.INBOX_DIR.glob("*.jsonl")) if fl.INBOX_DIR.exists() else True
    assert fl._wakes == []


def test_never_raises(fl, monkeypatch):
    def boom():
        raise RuntimeError("no operator file")
    monkeypatch.setattr(fl, "_operator_sid", boom)
    tick(fl, T0, HIGH)
    assert tick(fl, T0 + 60, HIGH) == {}


def test_top_cpu_reads_ps(monkeypatch):
    import subprocess

    class R:
        def __init__(self, out):
            self.stdout = out
    outs = {"pid=,pcpu=,comm=": " 11 640.0 /Users/x/.rustup/toolchains/bin/rustc\n"
                                " 12  5.0 /bin/zsh\n"
                                " 13 120.0 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n",
            "pid=,args=": " 11 rustc --crate-name a /Users/x/code/Sketch-to-CNC/src/main.rs\n"
                          " 12 -zsh\n 13 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n"}
    monkeypatch.setattr(subprocess, "run", lambda cmd, **k: R(outs[cmd[2]]))
    rows = fleet._top_cpu(2)
    assert rows == [{"name": "rustc", "cpu": 640.0, "project": "Sketch-to-CNC"},
                    {"name": "Google Chrome", "cpu": 120.0, "project": ""}]
