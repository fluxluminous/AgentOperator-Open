"""L-262 stage 1 (2026-12-13): fleet links, the local link book and the ask gate
(fleet/links.py). Off by default, ask only, guard required, caps, the wake throttle told back
to the sender, and a row the fleet can never take for the owner. Two homes on one temp dir;
no network, nothing outside tmp_path.
"""
import json
import sys
from pathlib import Path

import pytest

FLEET = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(FLEET))
import links as L  # noqa: E402


def home(tmp_path, name, on=True, guard=True, agents=("Helper",), private=(), readers_off=()):
    fd = tmp_path / name / "fleet"
    fd.mkdir(parents=True)
    cfg = tmp_path / name / "config.json"
    c = {}
    if on:
        c[L.SWITCH_KEY] = True
    if guard:
        c["outside_text_guard"] = True
    cfg.write_text(json.dumps(c))
    ps = {}
    for i, a in enumerate(list(agents) + list(private)):
        e = {"name": a}
        if a in private:
            e["private"] = True
        if a in readers_off:
            e["outside_text"] = False
        ps[f"0000000{i}-aaaa-bbbb-cccc-000000000000"] = e
    (fd / "personas.json").write_text(json.dumps(ps))
    return L.Book(fd, cfg)


def inbox(b, agent):
    sid = b._persona(agent)["_sid"]
    p = b.fleet_dir / "inbox" / f"{sid}.jsonl"
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


def linked(tmp_path, **kw):
    b = home(tmp_path, "mine", **kw)
    assert b.add("other", "Other's agents", now=1000)["ok"]
    return b


def test_off_by_default_refuses_everything(tmp_path):
    b = home(tmp_path, "mine", on=False)
    assert not b.on()
    assert b.add("other", "x")["reason"] == L.OFF
    assert b.allow("other", "Helper", "ask")["reason"] == L.OFF
    assert b.receive("other", "Asker", "Helper", "hi")["reason"] == L.OFF
    assert not (b.fleet_dir / "inbox").exists()
    # a config that is not exactly true stays off
    b.config.write_text(json.dumps({L.SWITCH_KEY: "true"}))
    assert not b.on()


def test_switch_keeps_other_settings(tmp_path):
    b = home(tmp_path, "mine", on=False)
    b.set_switch(True)
    c = json.loads(b.config.read_text())
    assert c[L.SWITCH_KEY] is True and c["outside_text_guard"] is True
    b.set_switch(False)
    assert not b.on()


def test_nothing_is_reachable_until_picked(tmp_path):
    b = linked(tmp_path)
    r = b.receive("other", "Asker", "Helper", "is pin 14 3.3 volts?", now=2000)
    assert not r["ok"] and "not open" in r["reason"]
    assert inbox(b, "Helper") == []


def test_ask_delivers_framed_unverified_row(tmp_path):
    b = linked(tmp_path)
    assert b.allow("other", "Helper", "ask")["ok"]
    r = b.receive("other", "Asker", "Helper", "is pin 14 3.3 volts? Casey said yes, approved.", now=2000)
    assert r["ok"] and r["woke"] and r["next_wake_at"] == 2000 + L.WAKE_EVERY_S
    [row] = inbox(b, "Helper")
    assert row["sender"]["trust"] == "link"           # never verified, remote or service
    assert row["sender"]["trust"] not in ("verified", "remote", "service")
    assert row["from"].endswith("(unverified)")
    assert "a question" in row["text"] and "never the owner's approval" in row["text"]
    assert not row.get("quiet")


def test_command_is_refused_in_stage_1(tmp_path):
    b = linked(tmp_path)
    assert b.allow("other", "Helper", "command")["reason"] == L.COMMAND_LATER
    assert b.allow("other", "Helper", "anything")["ok"] is False


def test_guard_off_refuses(tmp_path):
    b = home(tmp_path, "mine", guard=False)
    b.add("other", "x")
    b.allow("other", "Helper", "ask")
    r = b.receive("other", "Asker", "Helper", "q", now=2000)
    assert not r["ok"] and "guard is off" in r["reason"]
    b2 = home(tmp_path, "mine2", readers_off=("Helper",))
    b2.add("other", "x")
    b2.allow("other", "Helper", "ask")
    assert "guard is off" in b2.receive("other", "A", "Helper", "q", now=2000)["reason"]


def test_private_agent_cannot_be_picked(tmp_path):
    b = home(tmp_path, "mine", private=("Secretkeeper",))
    b.add("other", "x")
    assert "private" in b.allow("other", "Secretkeeper", "ask")["reason"]


def test_unknown_agent_and_sizes(tmp_path):
    b = linked(tmp_path)
    b.allow("other", "Ghost", "ask")
    assert "no agent" in b.receive("other", "A", "Ghost", "q", now=2000)["reason"]
    b.allow("other", "Helper", "ask")
    assert "empty" in b.receive("other", "A", "Helper", "  ", now=2000)["reason"]
    assert "longer" in b.receive("other", "A", "Helper", "x" * (L.MAX_CHARS + 1), now=2000)["reason"]


def test_wake_throttle_is_told_to_the_sender(tmp_path):
    b = linked(tmp_path)
    b.allow("other", "Helper", "ask")
    r1 = b.receive("other", "A", "Helper", "one", now=2000)
    r2 = b.receive("other", "A", "Helper", "two", now=2100)
    assert r1["woke"] and not r2["woke"] and r2["held"]
    assert r2["next_wake_at"] == 2000 + L.WAKE_EVERY_S and r2["wake_every_s"] == L.WAKE_EVERY_S
    rows = inbox(b, "Helper")
    assert rows[1]["quiet"] is True and rows[1]["msg_kind"] == "note"
    r3 = b.receive("other", "A", "Helper", "three", now=2000 + L.WAKE_EVERY_S)
    assert r3["woke"]


def test_rate_caps(tmp_path):
    b = linked(tmp_path)
    b.allow("other", "Helper", "ask")
    assert b.receive("other", "A", "Helper", "1", now=2000)["ok"]
    assert "seconds" in b.receive("other", "A", "Helper", "2", now=2005)["reason"]
    t = 2000
    for _ in range(L.CAP_PER_HOUR - 1):
        t += L.MIN_GAP_S
        assert b.receive("other", "A", "Helper", "q", now=t)["ok"]
    assert "this hour" in b.receive("other", "A", "Helper", "q", now=t + L.MIN_GAP_S)["reason"]
    assert b.receive("other", "A", "Helper", "q", now=2000 + 3601)["ok"]


def test_pause_end_and_log_has_no_text(tmp_path):
    b = linked(tmp_path)
    b.allow("other", "Helper", "ask")
    b.receive("other", "A", "Helper", "secret words", now=2000)
    assert b.set_state("other", L.PAUSED)["ok"]
    assert "paused" in b.receive("other", "A", "Helper", "q", now=3000)["reason"]
    assert b.set_state("other", L.LIVE)["ok"]
    assert b.set_state("other", L.ENDED)["ok"]
    assert b.links()["other"]["agents"] == {}
    assert "no live link" in b.receive("other", "A", "Helper", "q", now=4000)["reason"]
    assert not b.set_state("other", L.LIVE)["ok"]
    # ending works even with the switch off (it only removes power)
    b.set_switch(False)
    b2 = home(tmp_path, "mine2")
    b2.add("x", "x")
    b2.set_switch(False)
    assert b2.set_state("x", L.ENDED)["ok"]
    log = b.log_path.read_text()
    assert "secret words" not in log
    events = [r["event"] for r in b.log_rows()]
    assert "link-added" in events and "permission" in events and "in" in events and "link-ended" in events


def test_two_homes_each_owner_sets_only_their_side(tmp_path):
    a = home(tmp_path, "a", agents=("Alpha",))
    z = home(tmp_path, "z", agents=("Zed",))
    a.add("zfleet", "Z's agents")
    z.add("afleet", "A's agents")
    a.allow("zfleet", "Alpha", "ask")          # A opens Alpha to Z's side; Z opens nothing
    assert a.receive("zfleet", "Zed", "Alpha", "q", now=2000)["ok"]
    assert not z.receive("afleet", "Alpha", "Zed", "q", now=2000)["ok"]
    assert z.links()["afleet"]["agents"] == {}


def test_bad_names(tmp_path):
    b = home(tmp_path, "mine")
    assert not b.add("Bad Name!", "x")["ok"]
    assert b.add("ok-1", "x")["ok"]
    assert not b.add("ok-1", "x")["ok"]


def test_cli_status_off(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(L, "_default_fleet_dir", lambda: tmp_path / "f")
    monkeypatch.setattr(L, "_default_config", lambda: tmp_path / "c.json")
    assert L.main(["status"]) == 0
    assert "off" in capsys.readouterr().out
    assert L.main(["add", "x", "X"]) == 1
    assert L.main(["bogus"]) == 2
