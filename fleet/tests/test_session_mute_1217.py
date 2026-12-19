"""Muted sessions (F-178, Dec 17, 2026): any session can be muted. A muted one never reaches out to
the owner; a member of a project talks to him through its project leader. Its asks stay on its
ledger (marked muted, out of the operator's queue and the announcements), go to the leader in a
fixed frame, and a hard block still reaches him: at once with no leader, or when the leader has not
picked it up within mute.leader_pickup_min. Unmuting restores everything. Fixtures only: temp files,
fake alerts and wakes; nothing real is sent.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_session_mute_1217.py -q
"""
import json

import pytest

import asks
import fleet
import mute

T0 = 1_800_000_000.0


@pytest.fixture()
def fx(monkeypatch, tmp_path):
    reg = {"sid-lead": {"name": "Thistle", "kind": "project"},
           "sid-code": {"name": "ThistleCode", "kind": "codebase", "project": "Thistle"},
           "sid-solo": {"name": "Loner"}}
    monkeypatch.setattr(fleet, "_personas", lambda: reg)
    monkeypatch.setattr(fleet, "_edit_personas", lambda mutate: mutate(reg))
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "INBOX_DIR", tmp_path / "inbox")
    monkeypatch.setattr(fleet, "MESSAGES_LOG", tmp_path / "messages.jsonl")
    monkeypatch.setattr(fleet, "SESSION_MUTE_LOG", tmp_path / "mute.jsonl")
    monkeypatch.setattr(fleet, "FLEET_CONFIG", tmp_path / "config.json")
    monkeypatch.setattr(fleet, "_this_machine", lambda: "redmac")
    monkeypatch.setattr(fleet, "_hosts", lambda: {})
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "op-sid")
    monkeypatch.setattr(fleet, "_safe_owner_name", lambda: "Casey")
    monkeypatch.setattr(fleet, "_quiet_now", lambda cfg: False)
    monkeypatch.setattr(fleet, "_load_sessions", lambda: {
        s: {"session_id": s, "cwd": "/x", "last_event_ts": T0 - 60, "last_human_ts": T0 - 600}
        for s in reg})
    alerts, wakes = [], []
    monkeypatch.setattr(fleet, "_alert_owner", lambda message, urgent=False, sid="", priority=None,
                        forward=True, source="", kind="", **k:
                        alerts.append({"message": message, "priority": priority, "source": source})
                        or {"alerted": True})
    monkeypatch.setattr(fleet, "_message_wake", lambda sid, sender, wake=None, driven="":
                        wakes.append(sid) or {"status": "woken"})
    return {"reg": reg, "alerts": alerts, "wakes": wakes, "tmp": tmp_path}


WHO = {"name": "OperatorLab", "trust": "verified"}


def inbox(sid):
    p = fleet.INBOX_DIR / f"{sid}.jsonl"
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


def who(sid):
    return {"session_id": sid, "trust": "verified", "name": fleet._personas()[sid]["name"],
            "machine": "redmac"}


# ------------------------------------------------------------------ the switch

def test_nothing_is_muted_by_default(fx):
    assert not any(e.get("muted") for e in fx["reg"].values())
    assert fleet._mute_of("sid-code") == {"muted": False}


def test_mute_and_unmute_by_spoken_name(fx):
    r = fleet._session_mute_set("thistle code", "mute", WHO)
    assert r["ok"] and r["muted"] is True and r["leader"] == "Thistle"
    assert fx["reg"]["sid-code"]["muted"] is True and "Thistle" in r["note"]
    assert fleet._mute_of("sid-code") == {"muted": True, "leader": "Thistle", "name": "ThistleCode"}
    r = fleet._session_mute_set("ThistleCode", False, WHO)
    assert r["ok"] and r["muted"] is False and "muted" not in fx["reg"]["sid-code"]
    assert fleet._session_mute_set("nobody", True, WHO)["ok"] is False
    assert fleet._session_mute_set("Loner", "maybe", WHO)["ok"] is False
    rows = [json.loads(x) for x in (fx["tmp"] / "mute.jsonl").read_text().splitlines()]
    assert [r["to"] for r in rows] == [True, False]


def test_a_project_agent_and_a_loner_have_no_leader():
    assert mute.leader_of({"name": "Thistle", "kind": "project", "project": "x"}) == ""
    assert mute.leader_of({"name": "Loner"}) == ""
    assert mute.leader_of({"kind": "codebase", "project": " Thistle "}) == "Thistle"


# ------------------------------------------------------------------ routed to the leader

def test_ask_routes_to_leader_in_the_fixed_frame(fx):
    fx["reg"]["sid-code"]["muted"] = True
    out = fleet._mute_route_ask(who("sid-code"), fleet._mute_of("sid-code"),
                                "Which board revision ships?", ["HANDOFF.md", "the BOM"])
    assert out["routed_to"] == "Thistle" and out["route"] == "delivered"
    assert "project leader Thistle" in out["note"] and "Casey" in out["note"]
    msg = inbox("sid-lead")[-1]["text"]
    assert msg.startswith("ThistleCode is muted and needs Casey: Which board revision ships?")
    assert "(checked: HANDOFF.md; the BOM)" in msg
    assert msg.endswith("Bring it to him yourself in your own words when it matters, or answer it if you can.")
    assert "sid-lead" in fx["wakes"]


def test_no_project_keeps_it_quietly(fx):
    fx["reg"]["sid-solo"]["muted"] = True
    out = fleet._mute_route_ask(who("sid-solo"), fleet._mute_of("sid-solo"), "Anything?")
    assert out["kept_quietly"] and not inbox("sid-lead") and "quietly" in out["note"]


def test_muted_asks_never_in_the_operator_queue_and_unmute_restores():
    c = asks.cfg({})
    rec = {"id": "A-1", "sid": "s", "text": "Which board?", "state": "open", "verified_at": T0,
           "checked": ["notes"], "created": T0, "muted": True}
    led = {"asks": {"A-1": rec}}
    assert asks.queue(led, T0 + 5, c) == []
    rec.pop("muted")
    assert [r["id"] for r in asks.queue(led, T0 + 5, c)] == ["A-1"]


# ------------------------------------------------------------------ hard block escape

def test_hard_block_with_no_leader_reaches_him_at_once(fx):
    fx["reg"]["sid-solo"]["muted"] = True
    out = fleet._hard_block_set("Plug the board in.", "", who("sid-solo"), now=T0)
    assert out["alerted"] and "held_for" not in out
    assert fx["alerts"] and fx["alerts"][0]["priority"] == 3


def test_hard_block_held_for_leader_then_escalates(fx):
    fx["reg"]["sid-code"]["muted"] = True
    out = fleet._hard_block_set("Sign in to the supplier site.", "", who("sid-code"), now=T0)
    assert out["held_for"] == "Thistle" and not out["alerted"] and not fx["alerts"]
    assert "(a hard block: its work is stopped)" in inbox("sid-lead")[-1]["text"]
    pub = fleet._hard_block_public(fleet._json_file(fleet._hard_blocks_path())["sid-code"])
    assert pub["held_for"] == "Thistle"
    assert fleet._hard_block_tick(now=T0 + 29 * 60).get("escalated") == []
    assert not fx["alerts"]
    r = fleet._hard_block_tick(now=T0 + 31 * 60)
    assert r["escalated"] == ["sid-code"]
    assert fx["alerts"][-1]["priority"] == 3 and fx["alerts"][-1]["source"] == "sid-code"
    rec = fleet._json_file(fleet._hard_blocks_path())["sid-code"]
    assert rec["escalated"] and "escalated" in fleet._hard_block_public(rec)


def test_hard_block_picked_up_by_leader_stays_with_it(fx):
    fx["reg"]["sid-code"]["muted"] = True
    fleet._hard_block_set("Sign in to the supplier site.", "", who("sid-code"), now=T0)
    fleet.MESSAGES_LOG.write_text(json.dumps({"ts": T0 + 60, "sender": "Thistle", "kind": "message-in",
                                              "target_sid": "sid-code"}) + "\n")
    fleet._hard_block_tick(now=T0 + 120)
    assert fleet._hard_block_tick(now=T0 + 40 * 60)["escalated"] == []
    assert not fx["alerts"]


def test_pickup_minutes_is_a_setting(fx):
    (fx["tmp"] / "config.json").write_text(json.dumps({"mute": {"leader_pickup_min": 5}}))
    assert fleet._mute_cfg()["leader_pickup_min"] == 5
    assert mute.cfg({"leader_pickup_min": "nonsense"})["leader_pickup_min"] == 30
    fx["reg"]["sid-code"]["muted"] = True
    fleet._hard_block_set("Sign in.", "", who("sid-code"), now=T0)
    assert fleet._hard_block_tick(now=T0 + 6 * 60)["escalated"] == ["sid-code"]


def test_unmuted_hard_block_alerts_as_before(fx):
    out = fleet._hard_block_set("Sign in.", "", who("sid-code"), now=T0)
    assert out["alerted"] and "held_for" not in out


# ------------------------------------------------------------------ the rule text

def test_standard_block_names_the_owner_and_never_relays_verbatim():
    b = mute.block("Casey")
    assert b.startswith("## Muted sessions and project leaders (fleet standard)")
    assert "in your own voice" in b and "word for word" in b and "Casey" in b
    assert "the owner" in mute.block("")
