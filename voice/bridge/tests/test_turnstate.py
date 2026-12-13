"""Is a turn running (app/turnstate.py): the newest turn signal wins, so a "working" row that
outlived its turn (an interrupt fires no Stop hook; the CLI says busy for background work)
reads idle. Times are those of the first real Stop, OperatorLab, 2026-11-12 (MST, epoch s)."""

import json
from datetime import datetime, timezone

from app import turnstate as ts

BUSY_SINCE = 1794508621.644   # 11:37:01 AM: the CLI's busy flag, all afternoon (background work)
STOP_HOOK = 1794520422.0      # 2:53:42 PM: the last Stop hook
PROMPT = 1794520535.0         # 2:55:35 PM: UserPromptSubmit (his message)
ESCAPE = 1794520540.5         # 2:55:40 PM: Stop in the app, its Escape
NOW = 1794520600.0            # 2:56:40 PM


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


# --- the turn clock (A17): a running timer and a stalled / Anthropic trouble sign -------------

def _transcript(tmp_path, recs, mtime):
    import os
    p = tmp_path / "t.jsonl"
    p.write_text("\n".join(json.dumps(r) for r in recs) + "\n")
    os.utime(p, (mtime, mtime))
    return p


def test_the_clock_runs_from_the_turns_first_prompt(tmp_path):
    p = _transcript(tmp_path, [
        {"type": "system", "subtype": "turn_duration", "timestamp": _iso(PROMPT - 100)},
        {"type": "user", "timestamp": _iso(PROMPT), "message": {"content": "do it"}},
        {"type": "assistant", "timestamp": _iso(PROMPT + 3), "message": {"content": [{"type": "tool_use"}]}},
        {"type": "user", "timestamp": _iso(PROMPT + 9), "message": {"content": [{"type": "tool_result"}]}},
        {"type": "user", "timestamp": _iso(PROMPT + 20), "message": {"content": "and this too"}},
    ], PROMPT + 20)
    ck = ts.clock({"state": "working"}, hook("UserPromptSubmit", PROMPT + 20, str(p)), now=PROMPT + 50)
    assert round(ck["since"]) == round(PROMPT)  # a message typed mid-turn does not restart it
    assert ck["quiet_s"] == 30 and "trouble" not in ck


def test_two_minutes_with_no_transcript_write_is_stalled(tmp_path):
    p = _transcript(tmp_path, [{"type": "user", "timestamp": _iso(PROMPT), "message": {"content": "go"}}],
                    PROMPT + 1)
    ck = ts.clock({"state": "working"}, hook("UserPromptSubmit", PROMPT, str(p)), now=PROMPT + 1 + ts.STALL_S)
    assert ck["trouble"] == "stalled"


def test_two_sessions_stalled_at_once_reads_as_anthropic_trouble():
    rows = [{"state": "working", "clock": {"since": 1, "quiet_s": 200, "trouble": "stalled"}},
            {"state": "working", "clock": {"since": 1, "quiet_s": 130, "trouble": "stalled"}},
            {"state": "idle"}]
    assert ts.mark_shared_stalls(rows) == 2
    assert [r.get("clock", {}).get("trouble") for r in rows] == ["anthropic", "anthropic", None]
    one = [{"state": "working", "clock": {"trouble": "stalled"}}]
    assert ts.mark_shared_stalls(one) == 0 and one[0]["clock"]["trouble"] == "stalled"


def test_a_turn_that_ended_on_an_overloaded_error_shows_anthropic_trouble(tmp_path):
    p = _transcript(tmp_path, [
        {"type": "user", "timestamp": _iso(PROMPT), "message": {"content": "go"}},
        {"type": "assistant", "timestamp": _iso(PROMPT + 5), "isApiErrorMessage": True,
         "error": "overloaded_error", "message": {"content": [{"type": "text", "text": "API Error: Overloaded"}]}},
    ], PROMPT + 5)
    ck = ts.clock({"state": "idle"}, hook("Stop", PROMPT + 5, str(p)), now=PROMPT + 60)
    assert ck == {"trouble": "anthropic", "error": "overloaded_error", "at": ts._ts({"timestamp": _iso(PROMPT + 5)})}
    assert ts.clock({"state": "idle"}, hook("Stop", PROMPT + 5, str(p)), now=PROMPT + 5 + ts.ERROR_SHOW_S + 1) is None


def test_his_own_limit_or_login_is_not_anthropic_trouble(tmp_path):
    p = _transcript(tmp_path, [
        {"type": "assistant", "timestamp": _iso(PROMPT + 5), "isApiErrorMessage": True,
         "error": "rate_limit", "message": {"content": [{"type": "text", "text": "You've hit your weekly limit"}]}},
    ], PROMPT + 5)
    assert ts.clock({"state": "idle"}, hook("Stop", PROMPT + 5, str(p)), now=PROMPT + 60) is None
