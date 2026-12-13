"""Request or note (the owner, Dec 12, 2026: [the owner's words, omitted],
"when in doubt, wake"). A request (the default) wakes as before; a note goes in the inbox, is
never woken for, and arrives with the recipient's next real turn, batched with other notes; a
note held over 12 hours is woken for; priority 3 always wakes. Fake panes and temp folders."""
import io
import json
import time
from contextlib import redirect_stdout

import pytest

import fleet
from test_autowake import inbox, rig  # noqa: F401  (rig is a fixture)
from test_autowake import mcp  # noqa: F401  (a fixture)

SID = "0f1e2d3c-0000-e91b-b19e-f52cd34a8760"


@pytest.fixture(autouse=True)
def _notes_log(rig, monkeypatch):  # noqa: F811
    monkeypatch.setattr(fleet, "NOTES_LOG", rig["d"] / "notes.jsonl")
    monkeypatch.setattr(fleet, "NOTES_OVERDUE_STATE", rig["d"] / "notes-overdue.json")


def notes_log(rig):  # noqa: F811
    p = rig["d"] / "notes.jsonl"
    return [json.loads(ln) for ln in p.read_text().splitlines()] if p.exists() else []


def rows(rig, sid="sid-v"):  # noqa: F811
    p = rig["d"] / "inbox" / f"{sid}.jsonl"
    return [json.loads(ln) for ln in p.read_text().splitlines()]


def test_a_note_is_held_not_woken_and_says_so(rig, mcp):  # noqa: F811
    out = json.loads(mcp["message_session"](session_id="sketch2cnc", message="fyi: built", kind="note"))
    assert rig["typed"] == [] and rig["popen"] == []
    assert out["kind"] == "note" and out["delivered"] == "held as a note until its next real turn"
    assert out["wake"]["status"] == "not_requested"
    (row,) = rows(rig)
    assert row["msg_kind"] == "note" and row[fleet.QUIET_KEY] is True
    assert [r["event"] for r in notes_log(rig)] == ["held"]


@pytest.mark.parametrize("kind", ["request", "", "anything else"])
def test_a_request_or_an_unclear_kind_wakes_as_before(rig, mcp, kind):  # noqa: F811
    out = json.loads(mcp["message_session"](session_id="sketch2cnc", message="data please", kind=kind))
    assert out["wake"] == {"status": "woken"} and rig["typed"][0][0] == "%8"
    assert "msg_kind" not in rows(rig)[0] and "kind" not in out


def test_priority_3_always_wakes_even_as_a_note(rig, mcp):  # noqa: F811
    out = json.loads(mcp["message_session"](session_id="sketch2cnc", message="prod down",
                                             kind="note", urgent=True))
    assert out["wake"] == {"status": "woken"} and "msg_kind" not in rows(rig)[0]


def test_a_note_to_another_mac_carries_the_kind_and_no_wake(rig, mcp):  # noqa: F811
    out = json.loads(mcp["message_session"](session_id="sid-x", message="fyi", machine="bluemac",
                                             kind="note"))
    args = rig["remote"][-1]
    assert "--kind" in args and args[args.index("--kind") + 1] == "note"
    assert "--no-wake" in args and "--wake" not in args
    assert out["delivered"] == "held as a note until its next real turn"


def test_cli_msg_kind_note_is_held(rig, monkeypatch, capsys):  # noqa: F811
    monkeypatch.setattr(fleet, "_msg_target_known", lambda sid: True)
    monkeypatch.setattr(fleet, "_arriving_sender", lambda label, carried: {
        "trust": "verified", "session_id": "sid-me", "name": "ZestFX", "machine": "redmac"})
    monkeypatch.setattr(fleet, "_turn_origin", lambda sid: "fleet")
    fleet.cmd_msg(["sketch2cnc", "fyi", "ZestFX", "--kind", "note"])
    out = json.loads(capsys.readouterr().out)
    assert out["delivered"] == "held as a note until its next real turn" and rig["typed"] == []
    assert rows(rig)[0]["msg_kind"] == "note"
    fleet.cmd_msg(["sketch2cnc", "need it", "ZestFX"])  # no kind: a request, woken
    assert json.loads(capsys.readouterr().out)["wake"]["status"] == "woken"


def test_a_held_note_never_counts_for_a_wake_until_overdue(rig):  # noqa: F811
    d = rig["d"] / "inbox"
    d.mkdir()
    row = fleet._inbox_row("fleet-loops", "recheck", 1)
    assert fleet._as_note(row, "note", 1)
    (d / "sid-v.jsonl").write_text(json.dumps(row) + "\n")
    assert fleet._inbox_stats("sid-v") == {}
    assert fleet._auto_wake("sid-v")["status"] == "not_requested" and rig["typed"] == []
    row["ts"] = time.time() - fleet.NOTE_HOLD_MAX_S - 60
    (d / "sid-v.jsonl").write_text(json.dumps(row) + "\n")
    assert fleet._inbox_stats("sid-v")["n"] == 1


def test_overdue_notes_are_woken_for_once_per_retry(rig):  # noqa: F811
    d = rig["d"] / "inbox"
    d.mkdir()
    old = fleet._inbox_row("asks", "put off", 1)
    fleet._as_note(old, "note")
    old["ts"] = time.time() - fleet.NOTE_HOLD_MAX_S - 1
    fresh = fleet._inbox_row("asks", "fyi", 1)
    fleet._as_note(fresh, "note")
    (d / f"{SID}.jsonl").write_text(json.dumps(old) + "\n")
    other = SID.replace("0f", "1f", 1)
    (d / f"{other}.jsonl").write_text(json.dumps(fresh) + "\n")
    woke = []
    wake = lambda sid, reason="": woke.append((sid, reason)) or {"status": "woken"}  # noqa: E731
    out = fleet._notes_overdue_pass(wake=wake)
    assert woke == [(SID, "note overdue")] and out[0]["n"] == 1
    assert fleet._notes_overdue_pass(wake=wake) == [] and len(woke) == 1  # not again so soon
    assert notes_log(rig)[-1]["event"] == "overdue-wake"


def test_notes_arrive_batched_with_the_next_real_turn(rig, monkeypatch):  # noqa: F811
    monkeypatch.setattr(fleet, "_operator_relay", lambda: "off")
    monkeypatch.setattr(fleet, "_asks_recheck", lambda m: m)
    d = rig["d"] / "inbox"
    d.mkdir()
    out = []
    for text, kind in (("first fyi", "note"), ("please act", "request"), ("second fyi", "note")):
        r = fleet._inbox_row("ZestFX", text, 1)
        fleet._as_note(r, kind)
        out.append(json.dumps(r))
    (d / "sid-v.jsonl").write_text("\n".join(out) + "\n")
    buf = io.StringIO()
    with redirect_stdout(buf):
        assert fleet._deliver_inbox("sid-v") == 3
    ctx = json.loads(buf.getvalue())["hookSpecificOutput"]["additionalContext"]
    assert ctx.count("note (for your information, no reply needed)") == 2 and "please act" in ctx
    (row,) = [r for r in notes_log(rig) if r["event"] == "delivered"]
    assert row["n"] == 2 and row["batched"] is True and row["with_requests"] == 1


def test_loop_recheck_is_a_note_and_round_prepare_still_wakes(rig, monkeypatch):  # noqa: F811
    monkeypatch.setattr(fleet, "_persona_for", lambda sid: {"name": "sketch2cnc"})
    monkeypatch.setattr(fleet, "_log_message", lambda row: None)
    monkeypatch.setattr(fleet, "_spawn_autowake", lambda sid, **k: rig["popen"].append((sid, k)))
    assert fleet._loops_tell("sketch2cnc", "redmac", "recheck your loops", True, "loop-nudge")["ok"]
    assert rig["popen"] == [] and rows(rig)[-1]["msg_kind"] == "note"
    fleet._loops_tell("sketch2cnc", "redmac", "[loop links] bad link", False, "loop-deps")
    assert rows(rig)[-1]["msg_kind"] == "note"
    fleet._loops_tell("sketch2cnc", "redmac", "step released", True, "loop-deps")
    fleet._loops_tell("sketch2cnc", "redmac", "prepare", True, "round-prepare")
    assert "msg_kind" not in rows(rig)[-1] and "msg_kind" not in rows(rig)[-2]
    assert len(rig["popen"]) == 2
