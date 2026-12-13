"""Hard blocks (2026-12-02): an agent whose work is stopped until the owner acts calls
blocked_on_owner. The owner gets one priority-3 alert at once, the operator is told, the
alert repeats while the block stays open, and the owner's next prompt (or unblocked())
clears it. Everything here is fake: temp files, a fake alert sender, a fake wake. No real
notification, push or message is sent."""
import io
import json
import time

import pytest

import fleet
import hardblock

T0 = 1_800_000_000.0
WHO = {"session_id": "s1", "title": "Rigbot"}


@pytest.fixture
def hb(tmp_path, monkeypatch):
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "INBOX_DIR", tmp_path / "inbox")
    monkeypatch.setattr(fleet, "FLEET_CONFIG", tmp_path / "config.json")
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "op-sid")
    monkeypatch.setattr(fleet, "_personas", lambda: {})
    monkeypatch.setattr(fleet, "_hosted_sessions", lambda: {})
    monkeypatch.setattr(fleet, "_quiet_now", lambda cfg: False)
    monkeypatch.setattr(fleet, "_local_sender", lambda who, claimed="": {
        "trust": "verified", "session_id": who["session_id"], "name": "", "machine": "testmac"})
    monkeypatch.setattr(fleet, "_log_message", lambda row: None)
    sessions = {"s1": {"session_id": "s1", "cwd": "/x/rigbot", "last_event_ts": T0 - 60,
                       "last_human_ts": T0 - 600}}
    monkeypatch.setattr(fleet, "_load_sessions", lambda: sessions)
    alerts, wakes = [], []

    def fake_alert(message, urgent=False, sid="", priority=None, forward=True, source="", kind=""):
        alerts.append({"message": message, "priority": priority, "source": source})
        return {"alerted": True, "priority": priority}
    monkeypatch.setattr(fleet, "_alert_owner", fake_alert)
    monkeypatch.setattr(fleet, "_message_wake", lambda sid, sender, wake=None, driven="":
                        wakes.append((sid, wake)) or {"status": "woken"})
    fleet._t = {"alerts": alerts, "wakes": wakes, "sessions": sessions, "tmp": tmp_path}
    return fleet


def inbox(f, sid="op-sid"):
    p = f.INBOX_DIR / f"{sid}.jsonl"
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


def blocks(f):
    return f._json_file(f._hard_blocks_path())


ASK = "Join the test board to the shop Wi-Fi so I can flash it."


# ------------------------------------------------------------------ record + alert

def test_block_records_and_alerts_once_at_priority_3(hb):
    out = hb._hard_block_set(ASK, "the board shows up on the network", who=WHO, now=T0)
    assert out["blocked"] and out["new"] and out["alerted"] and out["alerts_sent"] == 1
    alerts = hb._t["alerts"]
    assert len(alerts) == 1 and alerts[0]["priority"] == 3 and alerts[0]["source"] == "s1"
    assert alerts[0]["message"].startswith("Rigbot is blocked: Join the test board")
    rows = inbox(hb)
    assert len(rows) == 1 and rows[0]["priority"] == 3 and "[hard block] Rigbot" in rows[0]["text"]
    assert hb._t["wakes"] == [("op-sid", True)]
    rec = blocks(hb)["s1"]
    assert rec["ask"] == ASK and rec["since"] == T0 and rec["alerts"] == 1


@pytest.mark.parametrize("ask", ["", "   ", "x" * 301])
def test_empty_or_long_ask_is_refused(hb, ask):
    out = hb._hard_block_set(ask, who=WHO, now=T0)
    assert "error" in out and not hb._t["alerts"] and not blocks(hb)


def test_no_established_session_is_refused(hb):
    out = hb._hard_block_set(ASK, who={}, now=T0)
    assert "error" in out and not hb._t["alerts"]


def test_second_call_replaces_without_realert_inside_5_minutes(hb):
    hb._hard_block_set(ASK, who=WHO, now=T0)
    out = hb._hard_block_set("Plug the board into the hub, please.", who=WHO, now=T0 + 120)
    assert out["blocked"] and not out["alerted"] and not out["new"]
    assert len(hb._t["alerts"]) == 1 and len(inbox(hb)) == 1
    rec = blocks(hb)["s1"]
    assert rec["ask"].startswith("Plug the board") and rec["since"] == T0  # one block
    out = hb._hard_block_set("Plug the board into the hub, please.", who=WHO, now=T0 + 301)
    assert out["alerted"] and len(hb._t["alerts"]) == 2
    assert hb._t["alerts"][1]["message"].startswith("Rigbot is blocked: Plug the board")


# ------------------------------------------------------------------ repeats

def test_repeat_cadence_20_then_every_60(hb):
    hb._hard_block_set(ASK, who=WHO, now=T0)
    for t, n in [(T0 + 60, 1), (T0 + 19 * 60, 1), (T0 + 20 * 60, 2), (T0 + 21 * 60, 2),
                 (T0 + 79 * 60, 2), (T0 + 80 * 60, 3), (T0 + 139 * 60, 3), (T0 + 140 * 60, 4)]:
        hb._hard_block_tick(now=t)
        assert len(hb._t["alerts"]) == n, (t - T0) / 60
    assert all(a["priority"] == 3 for a in hb._t["alerts"])
    assert "Blocked since" in hb._t["alerts"][1]["message"]
    assert len(inbox(hb)) == 1  # repeats go to the owner, not the operator's inbox again


def test_cadence_comes_from_config(hb):
    (hb._t["tmp"] / "config.json").write_text(json.dumps(
        {"hard_block": {"first_repeat_min": 5, "repeat_min": 10}}))
    hb._hard_block_set(ASK, who=WHO, now=T0)
    hb._hard_block_tick(now=T0 + 5 * 60)
    hb._hard_block_tick(now=T0 + 14 * 60)
    assert len(hb._t["alerts"]) == 2
    hb._hard_block_tick(now=T0 + 15 * 60)
    assert len(hb._t["alerts"]) == 3


def test_repeats_held_in_quiet_hours(hb, monkeypatch):
    hb._hard_block_set(ASK, who=WHO, now=T0)
    monkeypatch.setattr(fleet, "_quiet_now", lambda cfg: True)
    hb._hard_block_tick(now=T0 + 30 * 60)
    assert len(hb._t["alerts"]) == 1 and "s1" in blocks(hb)


def test_tick_with_no_blocks_does_nothing(hb):
    assert hb._hard_block_tick(now=T0) == {}
    assert not hb._t["alerts"]


# ------------------------------------------------------------------ clearing

def test_owner_prompt_clears_and_stops_repeats(hb):
    hb._hard_block_set(ASK, who=WHO, now=T0)
    hb._t["sessions"]["s1"]["last_human_ts"] = T0 + 300  # he answered the session
    assert hb._hard_block_open("s1", hb._t["sessions"]["s1"]) == {}
    out = hb._hard_block_tick(now=T0 + 30 * 60)
    assert out["cleared"] == {"s1": "owner"} and "s1" not in blocks(hb)
    assert len(hb._t["alerts"]) == 1


def test_owner_prompt_before_the_block_does_not_clear_it(hb):
    hb._hard_block_set(ASK, who=WHO, now=T0)  # last_human_ts is T0 - 600
    assert hb._hard_block_open("s1", hb._t["sessions"]["s1"])["ask"] == ASK
    hb._hard_block_tick(now=T0 + 60)
    assert "s1" in blocks(hb)


def test_session_end_clears(hb):
    hb._hard_block_set(ASK, who=WHO, now=T0)
    hb._t["sessions"]["s1"].update(last_event="SessionEnd", last_event_ts=T0 + 60)
    assert hb._hard_block_tick(now=T0 + 30 * 60)["cleared"] == {"s1": "ended"}


def test_unblocked_clears_and_stops_repeats(hb):
    hb._hard_block_set(ASK, who=WHO, now=T0)
    out = hb._hard_block_clear(who=WHO)
    assert out["cleared"] and out["ask"] == ASK
    hb._hard_block_tick(now=T0 + 30 * 60)
    assert len(hb._t["alerts"]) == 1 and not blocks(hb)
    assert hb._hard_block_clear(who=WHO)["cleared"] is False


def test_a_block_after_an_answered_one_is_new(hb):
    hb._hard_block_set(ASK, who=WHO, now=T0)
    hb._t["sessions"]["s1"]["last_human_ts"] = T0 + 60
    out = hb._hard_block_set("Approve the $11 board order.", who=WHO, now=T0 + 120)
    assert out["new"] and out["alerted"] and blocks(hb)["s1"]["since"] == T0 + 120


# ------------------------------------------------------------------ listing

def _machines(now):
    return [{"machine": "redmac", "sessions": [
        {"session_id": "OLD", "cwd": "/x/sketch2cnc", "state": "idle",
         "last_event_ts": now - 3600, "waiting_on_owner": True,
         "ask": "ok to pay $11?", "waiting_since": now - 3600},
        {"session_id": "s1", "cwd": "/x/rigbot", "state": "working",
         "last_event_ts": now - 60,
         "hard_block": {"ask": ASK, "since": "x", "since_ts": now - 120, "alerts_sent": 2,
                        "what_unblocks": "board online"}}], "personas": []}]


def test_waiting_on_owner_lists_hard_blocks_first(hb, monkeypatch):
    now = time.time()
    m = _machines(now)
    monkeypatch.setattr(fleet, "_all_machines", lambda hours=24, owned_only=False: m)
    monkeypatch.setattr(fleet, "NAG_MUTES", hb._t["tmp"] / "nag-mutes.json")
    monkeypatch.setattr(fleet, "OWNER_WAITS", hb._t["tmp"] / "owner-waits.json")
    monkeypatch.setattr(fleet, "_operator_held", lambda op_sid, now=None: {})
    d = fleet._waiting_on_owner()
    assert [w["session"] for w in d["waiting"]] == ["rigbot", "sketch2cnc"]
    first, second = d["waiting"]
    assert first["hard_block"] is True and first["ask"] == ASK and first["alerts_sent"] == 2
    assert first["what_unblocks"] == "board online" and first["since"]
    assert second["hard_block"] is False
    text = fleet._waiting_text(d)
    assert text.splitlines()[0].startswith("BLOCKED rigbot") and "alerts sent: 2" in text


def test_local_dump_carries_an_open_block(tmp_path, monkeypatch):
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "STATUS_LOG", tmp_path / "status.jsonl")
    monkeypatch.setattr(fleet, "INBOX_DIR", tmp_path / "inbox")
    for name in ("_autowake_on_hook", "_lineage_record"):
        monkeypatch.setattr(fleet, name, lambda *a, **k: None)
    monkeypatch.setattr(fleet, "_inbox_has_human", lambda sid: False)
    monkeypatch.setattr(fleet, "_personas", lambda: {})
    monkeypatch.setattr(fleet, "_live_claude_sessions", lambda: {})
    monkeypatch.setattr(fleet, "_classify_idle", lambda sid, info, b: ("blocked", "needs wifi"))
    monkeypatch.delenv("FLEET_NO_LOG", raising=False)

    def hook(event):
        monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps(event)))
        fleet.cmd_log()
    hook({"hook_event_name": "UserPromptSubmit", "session_id": "s1", "prompt": "flash it",
          "cwd": "/x/rigbot"})
    time.sleep(0.01)
    now = time.time()  # the block begins after his first prompt
    fleet._save_json(fleet._hard_blocks_path(), {"s1": {
        "ask": ASK, "since": now, "alerts": 1, "last_alert": now, "name": "rigbot"}})
    row = next(r for r in fleet._local_dump(24)["sessions"] if r["session_id"] == "s1")
    assert row["hard_block"]["ask"] == ASK and row["hard_block"]["alerts_sent"] == 1
    time.sleep(0.01)
    hook({"hook_event_name": "UserPromptSubmit", "session_id": "s1", "prompt": "done, try now",
          "cwd": "/x/rigbot"})
    row = next(r for r in fleet._local_dump(24)["sessions"] if r["session_id"] == "s1")
    assert float(row["last_human_ts"]) > now and "hard_block" not in row


# ------------------------------------------------------------------ pure decisions

def test_next_due_and_text():
    c = hardblock.cfg({})
    assert c["first_repeat_min"] == 20 and c["repeat_min"] == 60 and c["min_gap_min"] == 5
    assert hardblock.next_due({"alerts": 1, "last_alert": T0}, c) == T0 + 1200
    assert hardblock.next_due({"alerts": 3, "last_alert": T0}, c) == T0 + 3600
    assert hardblock.cfg({"repeat_min": "junk", "first_repeat_min": -1})["repeat_min"] == 60
    t = hardblock.alert_text("Rigbot", "Plug it in.", "it shows up", "9:40 PM", repeat=True)
    assert t.startswith("Rigbot is blocked: Plug it in") and "9:40 PM" in t
    assert chr(0x2014) not in t
    assert hardblock.cfg({"repeat": False})["repeat"] is False


def test_repeat_off_keeps_only_the_first_alert(hb):
    (hb._t["tmp"] / "config.json").write_text(json.dumps({"hard_block": {"repeat": False}}))
    hb._hard_block_set(ASK, who=WHO, now=T0)
    hb._hard_block_tick(now=T0 + 90 * 60)
    assert len(hb._t["alerts"]) == 1 and "s1" in blocks(hb)
