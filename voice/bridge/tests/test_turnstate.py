"""Is a turn running (app/turnstate.py): the newest turn signal wins, so a "working" row that
outlived its turn (an interrupt fires no Stop hook; the CLI says busy for background work)
reads idle. Times are epoch seconds of one recorded Stop sequence."""

import json
from datetime import datetime, timezone

from app import turnstate as ts

BUSY_SINCE = 1794508621.644   # the CLI's busy flag, set hours earlier (background work)
STOP_HOOK = 1794520422.0      # the last Stop hook
PROMPT = 1794520535.0         # UserPromptSubmit (a new message), about 2 minutes later
ESCAPE = 1794520540.5         # Stop in the app, its Escape, 5.5 s after that
NOW = 1794520600.0            # a minute after the Escape


def hook(event, t, path=None):
    return {"event": event, "ts": t, "transcript_path": path}


def test_the_stop_he_tried_reads_idle():
    # Before the fix: UserPromptSubmit and a busy CLI said "working" until the next turn.
    assert ts.turn_running(hook("UserPromptSubmit", PROMPT), "busy", BUSY_SINCE, now=NOW) is True
    assert ts.turn_running(hook("UserPromptSubmit", PROMPT), "busy", BUSY_SINCE, stopped_at=ESCAPE, now=NOW) is False


def test_his_next_message_is_a_new_turn():
    assert ts.turn_running(hook("UserPromptSubmit", ESCAPE + 5), "busy", BUSY_SINCE, stopped_at=ESCAPE, now=NOW) is True


def test_a_busy_cli_after_the_stop_hook_is_background_work():
    assert ts.turn_running(hook("Stop", STOP_HOOK), "busy", BUSY_SINCE, now=NOW) is False


def test_a_turn_without_a_prompt_hook_shows_in_the_transcript():
    # A background task's report starts a turn: no UserPromptSubmit, but a request goes out.
    assert ts.turn_running(hook("Stop", STOP_HOOK), "busy", BUSY_SINCE, tail=(STOP_HOOK + 30, STOP_HOOK), now=NOW) is True


def test_escape_at_the_mac_mid_tool():
    # Tried live (2.1.323): the CLI turned idle 1.1 s after the Escape, the marker 1.5 s later.
    assert ts.turn_running(hook("UserPromptSubmit", PROMPT), "busy", PROMPT - 1, tail=(PROMPT + 5, PROMPT + 9), now=NOW) is False
    assert ts.turn_running(hook("UserPromptSubmit", PROMPT), "idle", PROMPT + 8, now=NOW) is False


def test_the_cli_lagging_a_new_turn_does_not_end_it():
    assert ts.turn_running(hook("UserPromptSubmit", PROMPT), "idle", PROMPT - 60, now=NOW) is True


def test_an_api_error_or_stop_failure_ends_it():
    assert ts.turn_running(hook("UserPromptSubmit", PROMPT), None, None, tail=(PROMPT + 2, PROMPT + 20), now=NOW) is False
    assert ts.turn_running(hook("StopFailure", PROMPT + 20), "busy", None, now=NOW) is True  # untimed busy still counts
    assert ts.turn_running(hook("StopFailure", PROMPT + 20), None, None, now=NOW) is False


def test_another_macs_untimed_busy_waits_out_a_stop():
    assert ts.turn_running(None, "busy", None, stopped_at=NOW - 5, now=NOW) is False
    assert ts.turn_running(None, "busy", None, stopped_at=NOW - ts.STOP_HOLD_S - 1, now=NOW) is True


def test_nothing_to_go_by():
    assert ts.turn_running(hook("SessionStart", PROMPT), None, None, now=NOW) is None


def _iso(t):
    return datetime.fromtimestamp(t, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def test_transcript_tail_signals(tmp_path):
    p = tmp_path / "t.jsonl"
    recs = [
        {"type": "user", "timestamp": _iso(PROMPT), "message": {"content": "do it"}},
        {"type": "api-request", "timestamp": _iso(PROMPT + 1)},
        {"type": "assistant", "timestamp": _iso(PROMPT + 3), "message": {"content": [{"type": "tool_use"}]}},
        {"type": "user", "timestamp": _iso(PROMPT + 9), "message": {"content": [{"type": "tool_result", "content": "rejected"}]}},
        {"type": "user", "timestamp": _iso(PROMPT + 9.1), "message": {"content": [
            {"type": "text", "text": "[Request interrupted by user for tool use]"}]}},
        {"type": "queue-operation", "timestamp": _iso(PROMPT + 20)},
        {"type": "assistant", "isSidechain": True, "timestamp": _iso(PROMPT + 30), "message": {"content": []}},
    ]
    p.write_text("cut off line\n" + "\n".join(json.dumps(r) for r in recs) + "\n")
    start, end = ts.tail_signals(p)
    assert round(start, 1) == round(PROMPT + 3, 1) and round(end, 1) == round(PROMPT + 9.1, 1)
    with p.open("a") as f:  # a normal end later: turn_duration
        f.write(json.dumps({"type": "system", "subtype": "turn_duration", "timestamp": _iso(PROMPT + 40)}) + "\n")
    assert round(ts.tail_signals(p)[1]) == round(PROMPT + 40)
    assert ts.tail_signals(tmp_path / "missing.jsonl") == (0.0, 0.0)


def test_settle_only_turns_working_into_idle(tmp_path):
    r = {"state": "working", "owner": "terminal", "status": "busy", "status_at": BUSY_SINCE * 1000}
    ts.settle(r, hook("UserPromptSubmit", PROMPT), ESCAPE, now=NOW)
    assert r["state"] == "idle" and r["turn_ended"] is True
    r = {"state": "working", "owner": "terminal", "status": "busy", "status_at": BUSY_SINCE * 1000}
    ts.settle(r, hook("UserPromptSubmit", PROMPT), None, now=NOW)
    assert r["state"] == "working"
    r = {"state": "working", "owner": "bridge", "status": "idle"}  # the bridge knows its own turns
    ts.settle(r, hook("Stop", NOW), None, now=NOW)
    assert r["state"] == "working"
    r = {"state": "needs_attention", "owner": "terminal", "status": "idle", "status_at": NOW * 1000}
    ts.settle(r, hook("UserPromptSubmit", PROMPT), ESCAPE, now=NOW)
    assert r["state"] == "needs_attention"


def test_the_cli_flag_time_and_the_hook_details_reach_the_roster(tmp_path):
    from app.sessions import add_name_sources, fleet_states
    (tmp_path / "11.json").write_text(json.dumps({"pid": 11, "sessionId": "a", "status": "busy",
                                                  "statusUpdatedAt": 1794508621644, "nameSource": "derived"}))
    (tmp_path / "12.json").write_text(json.dumps({"pid": 12, "sessionId": "b", "status": "busy", "statusUpdatedAt": 5}))
    agents = [{"sessionId": "a", "pid": 11, "status": "busy"}, {"sessionId": "b", "pid": 12, "status": "idle"}]
    got = {a["sessionId"]: a.get("statusUpdatedAt") for a in add_name_sources(agents, tmp_path)}
    assert got == {"a": 1794508621644, "b": None}  # b: the file is behind the list; no time
    log = tmp_path / "status.jsonl"
    log.write_text(json.dumps({"ts": PROMPT, "event": "UserPromptSubmit", "session_id": "a",
                               "transcript_path": "/x/a.jsonl"}) + "\n"
                   + json.dumps({"ts": PROMPT + 9, "event": "StopFailure", "session_id": "b"}) + "\n")
    hooks = fleet_states(log, tmp_path / "attn.json")
    assert hooks["a"]["event"] == "UserPromptSubmit" and hooks["a"]["transcript_path"] == "/x/a.jsonl"
    assert hooks["b"]["state"] == "idle"
