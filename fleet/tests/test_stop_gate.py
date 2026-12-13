"""Loops enforced in code, first slice (A22, 2026-12-06). Casey, Dec 5, 5:35 PM: [the owner's words, omitted]
; 5:38 PM to the design: [the owner's words, omitted]

1. The turn-end gate: a reply that asks the owner, in a turn he did not start, is refused its end
   once unless the turn registered it (ask_owner, blocked_on_owner, request_clear, or a write to
   OPEN_LOOPS.md). Never in his own turns, never for the operator, never twice in a row.
2. Settled asks leave waiting_on_owner: one the ledger answered, put off, withdrew or moved to a
   loop is listed under left_out instead.

Everything runs on temp files; no session is touched."""
import io
import json

import pytest

import fleet

ASKQ = "Built it. Should I order the 40 boards from FABCO tonight?"


def _transcript(tmp_path, recs):
    p = tmp_path / "t.jsonl"
    p.write_text("".join(json.dumps(r) + "\n" for r in recs))
    return str(p)


def _prompt(text):
    return {"type": "user", "message": {"role": "user", "content": text}}


def _asst(text="", tools=()):
    content = [{"type": "tool_use", "name": n, "input": i} for n, i in tools]
    if text:
        content.append({"type": "text", "text": text})
    return {"type": "assistant", "message": {"role": "assistant", "content": content}}


@pytest.fixture
def hook(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "STATUS_LOG", tmp_path / "status.jsonl")
    monkeypatch.setattr(fleet, "INBOX_DIR", tmp_path / "inbox")
    monkeypatch.setattr(fleet, "_autowake_on_hook", lambda *a, **k: None)
    monkeypatch.setattr(fleet, "_lineage_record", lambda *a, **k: None)
    monkeypatch.setattr(fleet, "_context_check", lambda *a, **k: {})
    monkeypatch.setattr(fleet, "_self_clear_on_stop", lambda *a, **k: None)
    monkeypatch.setattr(fleet, "_inbox_has_human", lambda sid: False)
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "OP")
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"asks": {"stop_gate": "on", "marker_gate": "on"}})
    monkeypatch.setattr(fleet, "_persona_for", lambda sid, reg=None: (
        {"name": "sketch2cnc"} if sid in ("s1", "OP") else None))
    monkeypatch.delenv("FLEET_NO_LOG", raising=False)

    def run(event):
        capsys.readouterr()
        monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps(event)))
        fleet.cmd_log()
        out = capsys.readouterr().out.strip()
        return json.loads(out) if out else {}
    run.log = lambda: [json.loads(x) for x in (tmp_path / "asks.jsonl").read_text().splitlines()] \
        if (tmp_path / "asks.jsonl").exists() else []
    return run


def _turn(hook, tmp_path, prompt, recs, sid="s1", **stop):
    hook({"hook_event_name": "UserPromptSubmit", "session_id": sid, "prompt": prompt})
    tp = _transcript(tmp_path, [_prompt(prompt)] + recs)
    return hook(dict({"hook_event_name": "Stop", "session_id": sid, "transcript_path": tp}, **stop))


def test_an_unregistered_ask_in_a_fleet_turn_is_refused_its_end_once(hook, tmp_path):
    out = _turn(hook, tmp_path, "[fleet] You have 1 unread fleet inbox message", [_asst(ASKQ)])
    assert out["decision"] == "block"
    assert "ask_owner(ask, checked=" in out["reason"] and "Should I order the 40 boards" in out["reason"]
    assert hook.log()[-1]["event"] == "stop_gate"
    rec = json.loads((tmp_path / "status.jsonl").read_text().splitlines()[-1])
    assert rec["event"] == "Stop" and rec["gate"] == "block" and rec["wait"] == "yes"
    # the continuation's own end (stop_hook_active) is never refused again
    again = hook({"hook_event_name": "Stop", "session_id": "s1", "stop_hook_active": True,
                  "transcript_path": str(tmp_path / "t.jsonl")})
    assert again == {}


@pytest.mark.parametrize("tools", [
    [("mcp__fleet__ask_owner", {"ask": "order?", "checked": ["L-7"]})],
    [("mcp__fleet__blocked_on_owner", {"ask": "join the Wi-Fi"})],
    [("Edit", {"file_path": "/x/agent/OPEN_LOOPS.md", "old_string": "a", "new_string": "b"})],
    [("Bash", {"command": "printf '...' >> OPEN_LOOPS.md"})],
])
def test_a_registered_ask_ends_normally(hook, tmp_path, tools):
    out = _turn(hook, tmp_path, "[fleet] You have 1 unread fleet inbox message",
                [_asst(tools=tools), _asst(ASKQ)])
    assert out == {} and hook.log() == []


def test_a_registration_in_an_earlier_turn_does_not_count(hook, tmp_path):
    recs = [_asst(tools=[("mcp__fleet__ask_owner", {"ask": "x"})]), _prompt("[fleet] next message"),
            _asst(ASKQ)]
    out = _turn(hook, tmp_path, "[fleet] You have 1 unread fleet inbox message", recs)
    assert out["decision"] == "block"


def test_never_in_his_own_turn_never_for_the_operator_never_without_an_ask(hook, tmp_path):
    assert _turn(hook, tmp_path, "order the boards?", [_asst("[needs you]\n" + ASKQ)]) == {}  # he is there
    assert _turn(hook, tmp_path, "[fleet] msg", [_asst(ASKQ)], sid="OP") == {}  # the operator
    assert _turn(hook, tmp_path, "[fleet] msg", [_asst("Ordered. Done.")]) == {}  # no ask
    assert hook.log() == []


def test_the_default_is_log_only_for_the_first_48_hours(hook, tmp_path, monkeypatch):
    """The approved plan (loops-enforcement-plan-2026-12-04.md, G3): log-only first."""
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    assert _turn(hook, tmp_path, "[fleet] msg", [_asst(ASKQ)]) == {}
    assert hook.log()[-1]["event"] == "would_stop_gate"


def test_not_a_fleet_persona_is_never_refused(hook, tmp_path):
    assert _turn(hook, tmp_path, "[fleet] msg", [_asst(ASKQ)], sid="scratch") == {}
    assert hook.log() == []


def test_at_most_three_refusals_a_day_per_session(hook, tmp_path):
    outs = [_turn(hook, tmp_path, "[fleet] msg", [_asst(ASKQ)]) for _ in range(4)]
    assert [bool(o) for o in outs] == [True, True, True, False]
    assert hook.log()[-1]["event"] == "stop_gate_capped"


def test_log_mode_only_logs(hook, tmp_path, monkeypatch):
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"asks": {"stop_gate": "log"}})
    assert _turn(hook, tmp_path, "[fleet] msg", [_asst(ASKQ)]) == {}
    assert hook.log()[-1]["event"] == "would_stop_gate"
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"asks": {"stop_gate": "off"}})
    assert _turn(hook, tmp_path, "[fleet] msg", [_asst(ASKQ)]) == {}
    assert len(hook.log()) == 1


# ------------------------------------------------- a reply to his message carries a marker (Dec 7)
# DeskBot, TeamClip and ProChat sent unmarked replies all night (Dec 6 to 7); the app guessed and
# 5 plain confirmations became Lightning round stops. His turn's final reply with no first-line
# kind marker is refused once; the second time it goes through (stop_hook_active).

DONE = "The whole Isaac file is saved and pushed, and that loop is closed; nothing else waits on you."


def test_an_unmarked_reply_in_his_turn_is_refused_once_then_goes_through(hook, tmp_path):
    out = _turn(hook, tmp_path, "save the Isaac file", [_asst(DONE)],
                last_assistant_message=DONE)
    assert out["decision"] == "block" and "[ack]" in out["reason"]
    assert "do not repeat the reply" in out["reason"]  # long: already shown and spoken
    assert hook.log()[-1]["event"] == "marker_gate"
    rec = json.loads((tmp_path / "status.jsonl").read_text().splitlines()[-1])
    assert rec["event"] == "Stop" and rec["gate"] == "block"
    again = hook({"hook_event_name": "Stop", "session_id": "s1", "stop_hook_active": True,
                  "last_assistant_message": DONE, "transcript_path": str(tmp_path / "t.jsonl")})
    assert again == {} and len(hook.log()) == 1  # never twice: the guess decides, as before


def test_a_short_unmarked_reply_is_asked_to_come_again_whole(hook, tmp_path):
    out = _turn(hook, tmp_path, "is it pushed", [_asst("Yes, pushed at 3 PM.")])
    assert out["decision"] == "block" and "same reply again, unchanged" in out["reason"]


@pytest.mark.parametrize("reply", [
    "[ack]\n" + DONE, "[news]\nIt shipped.", "\n[needs you]\nShall I order them?", "[quiet]\nx",
    "[NEEDS YOU]\nOrder?", "[for Casey]\nLook at this.", "Handed over.", "", "   "])
def test_a_marked_reply_or_nothing_to_mark_ends_normally(hook, tmp_path, reply):
    assert _turn(hook, tmp_path, "save the file", [_asst(reply)],
                 last_assistant_message=reply) == {}
    assert hook.log() == []


def test_only_the_final_reply_is_checked_not_the_headline(hook, tmp_path):
    """Speak first: an unmarked headline, the work, then the marked final reply."""
    recs = [_asst("Checking the deploy log."), _asst(tools=[("Bash", {"command": "ls"})]),
            _asst("[news]\nThe deploy went live at 3 PM.")]
    assert _turn(hook, tmp_path, "did it deploy", recs,
                 last_assistant_message="[news]\nThe deploy went live at 3 PM.") == {}
    # without last_assistant_message the newest reply in the transcript is read
    assert _turn(hook, tmp_path, "did it deploy", recs) == {}
    assert hook.log() == []


def test_never_in_a_turn_he_did_not_start_or_outside_a_persona(hook, tmp_path):
    assert _turn(hook, tmp_path, "[fleet] You have 1 unread fleet inbox message",
                 [_asst("Noted, done.")]) == {}
    assert _turn(hook, tmp_path, "save the file", [_asst(DONE)], sid="scratch") == {}
    assert hook.log() == []


def test_marker_gate_modes_and_fail_open(hook, tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"asks": {"marker_gate": "log"}})
    assert _turn(hook, tmp_path, "save the file", [_asst(DONE)]) == {}
    assert hook.log()[-1]["event"] == "would_marker_gate"
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"asks": {"marker_gate": "off"}})
    assert _turn(hook, tmp_path, "save the file", [_asst(DONE)]) == {}
    assert len(hook.log()) == 1
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"asks": {"marker_gate": "on"}})  # on (the default is log until a live phone check)
    assert _turn(hook, tmp_path, "save the file", [_asst(DONE)])["decision"] == "block"

    def boom(*a, **k):
        raise RuntimeError("broken")
    monkeypatch.setattr(fleet, "_turn_origin", boom)
    assert _turn(hook, tmp_path, "save the file", [_asst(DONE)]) == {}  # any error: the turn ends


# ------------------------------------------------------------ settled asks leave waiting_on_owner

def test_settled_asks_leave_waiting_on_owner(tmp_path, monkeypatch):
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    am = fleet._asks_mod()

    def put(d):
        d["asks"]["A-1"] = am.new_record("A-1", "s1", "Ship the 40 boards now or wait for the stencil?",
                                         1.0, state="withdrawn", wait_ended=2.0,
                                         why="sketch2cnc stopped waiting on the owner at 3:00 PM")
        d["asks"]["A-2"] = am.new_record("A-2", "s2", "Which vendor for the new LED strip run?", 1.0,
                                         auto_loop={"loop": "L-12"}, loop_id="L-12")
        d["asks"]["A-3"] = am.new_record("A-3", "s3", "Can I restart the bridge tonight please?", 1.0)
    fleet._asks_edit(put)
    rows = [{"session": "sketch2cnc", "machine": "redmac", "session_id": "s1", "hard_block": False,
             "ask": "Ship the 40 boards now or wait for the stencil?"},
            {"session": "2DBot", "machine": "redmac", "session_id": "s2", "hard_block": False,
             "ask": "Which vendor for the new LED strip run?"},
            {"session": "OperatorLab", "machine": "redmac", "session_id": "s3", "hard_block": False,
             "ask": "Can I restart the bridge tonight please?"},
            {"session": "TideOS", "machine": "bluemac", "session_id": "s4", "hard_block": True,
             "ask": "Join the board to the Wi-Fi"}]
    left = fleet._asks_leave_waiting(rows)
    assert [w["session_id"] for w in rows] == ["s3", "s4"]  # open ask and hard block stay
    assert [w["session"] for w in left] == ["sketch2cnc", "2DBot"]
    assert left[0]["why"].startswith("withdrawn: sketch2cnc stopped waiting") and "(A-1)" in left[0]["why"]
    assert left[1]["why"] == "now loop L-12 in its OPEN_LOOPS.md (A-2)"
    text = fleet._waiting_text({"waiting": [], "waiting_on_agent": [], "unanswered_inbox": [],
                                "left_out": left})
    assert "Left out, settled in the ask ledger:" in text and "now loop L-12" in text


def test_no_ledger_here_leaves_the_list_alone(tmp_path, monkeypatch):
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    rows = [{"session_id": "s1", "ask": "x?", "hard_block": False}]
    assert fleet._asks_leave_waiting(rows) == [] and len(rows) == 1
