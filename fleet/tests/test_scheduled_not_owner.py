"""A prompt the session's own scheduler fired (CronCreate, /loop) is never the owner's turn
(2026-12-07, ZestFX on bluemac: a self-set reminder whose text began "Self-scheduled reminder
(seeded from Casey's words ...)" was recorded as the owner putting off ask A-96 until
11:00 AM). The hook input carries no origin; the transcript does: Claude Code writes a
system "scheduled_task_fire" entry before the turn, and the turn's user entry is marked
isMeta / promptSource "system" / turnOrigin "scheduled". Shapes below are copied from real
transcripts (Claude Code 2.1.337)."""
import io
import json
import time

import pytest

import asks
import fleet

REMINDER = ("Self-scheduled reminder (seeded from Casey's words \"put it off until 11:00 AM\"): "
            "check whether the owner answered A-96 about the LED vendor and bring it back to "
            "him then. Casey said: \"later, after the 11:00 AM call\".")
ASK = "Which LED vendor should I order the panel strips from, FABCO or CUTWay?"


def _iso(ts):
    import datetime
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def _fire(prompt, ts):
    """The entries Claude Code writes when a scheduled task fires, before the hook runs."""
    return [
        {"parentUuid": "p0", "isSidechain": False, "type": "system", "subtype": "scheduled_task_fire",
         "content": "Running scheduled task (Dec 7 10:58am)", "isMeta": False, "timestamp": _iso(ts),
         "uuid": "f1", "taskId": "5efa2555", "cron": "58 10 7 12 *", "prompt": prompt[:200],
         "userType": "external", "entrypoint": "cli", "sessionId": "s1"},
        {"type": "queue-operation", "operation": "enqueue", "timestamp": _iso(ts), "sessionId": "s1",
         "content": prompt},
        {"type": "queue-operation", "operation": "dequeue", "timestamp": _iso(ts), "sessionId": "s1"},
    ]


def _scheduled_user(prompt, ts):
    """The turn's own user entry, written after the hook."""
    return {"parentUuid": "f1", "isSidechain": False, "promptId": "pid", "type": "user",
            "message": {"role": "user", "content": prompt}, "isMeta": True, "timestamp": _iso(ts),
            "promptSource": "system", "turnOrigin": "scheduled", "uuid": "u1"}


def _owner_user(prompt, ts):
    return {"parentUuid": "a0", "isSidechain": False, "promptId": "pid2", "type": "user",
            "message": {"role": "user", "content": prompt}, "timestamp": _iso(ts),
            "origin": {"kind": "human"}, "promptSource": "typed", "turnOrigin": "human", "uuid": "u2"}


def _asst(text, ts):
    return {"type": "assistant", "isSidechain": False, "timestamp": _iso(ts),
            "message": {"role": "assistant", "content": [{"type": "text", "text": text}]}}


def _write(tp, entries):
    with open(tp, "a") as f:
        for e in entries:
            f.write(json.dumps(e) + "\n")


@pytest.fixture
def hook(tmp_path, monkeypatch):
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "STATUS_LOG", tmp_path / "status.jsonl")
    monkeypatch.setattr(fleet, "INBOX_DIR", tmp_path / "inbox")
    monkeypatch.setattr(fleet, "_autowake_on_hook", lambda *a, **k: None)
    monkeypatch.setattr(fleet, "_lineage_record", lambda *a, **k: None)
    monkeypatch.setattr(fleet, "_inbox_has_human", lambda sid: False)
    monkeypatch.delenv("FLEET_NO_LOG", raising=False)
    tp = tmp_path / "s1.jsonl"
    now = time.time()
    _write(tp, [_asst(ASK, now - 600)])

    def run(event):
        monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps(event)))
        fleet.cmd_log()
        return json.loads(fleet.STATUS_LOG.read_text().splitlines()[-1])
    run.tp, run.now = tp, now
    return run


def _prompt(hook, text):
    return hook({"hook_event_name": "UserPromptSubmit", "session_id": "s1", "prompt": text,
                 "transcript_path": str(hook.tp)})


def _open_ask(hook, created):
    rec = asks.new_record("A-96", "s1", ASK, created, machine=fleet._this_machine(),
                          agent="ZestFX")
    fleet._asks_path().write_text(json.dumps({"asks": {"A-96": rec}, "next": 97}))


# ------------------------------------------------------------------ detection

def test_a_fired_reminder_is_scheduled_and_a_typed_prompt_is_not(tmp_path):
    tp = tmp_path / "t.jsonl"
    now = time.time()
    _write(tp, [_owner_user("build it", now - 100), _asst("Done.", now - 90)] + _fire(REMINDER, now))
    assert fleet._scheduled_fire(str(tp), REMINDER) is True  # the 200-char cut is a prefix
    assert fleet._scheduled_fire(str(tp), "put it off until 11:00 AM") is False
    assert fleet._scheduled_fire(str(tmp_path / "missing.jsonl"), REMINDER) is False
    assert fleet._scheduled_fire("", REMINDER) is False


def test_short_cron_prompt_is_not_a_prefix_of_his_words(tmp_path):
    tp = tmp_path / "t.jsonl"
    now = time.time()
    _write(tp, _fire("ping", now))
    assert fleet._scheduled_fire(str(tp), "ping") is True
    assert fleet._scheduled_fire(str(tp), "ping me at 3 about the vendor") is False


def test_the_marked_user_entry_alone_is_enough_and_his_own_same_words_are_his(tmp_path):
    tp = tmp_path / "t.jsonl"
    now = time.time()
    _write(tp, [_scheduled_user("check the quota", now)])
    assert fleet._scheduled_fire(str(tp), "check the quota") is True
    _write(tp, [_owner_user("check the quota", now + 5)])
    assert fleet._scheduled_fire(str(tp), "check the quota") is False


def test_hook_origin_is_scheduled_and_tags_and_fleet_text_keep_theirs(tmp_path):
    tp = tmp_path / "t.jsonl"
    now = time.time()
    _write(tp, _fire(REMINDER, now))
    ev = {"prompt": REMINDER, "transcript_path": str(tp)}
    assert fleet._hook_prompt_origin(ev) == "scheduled"
    assert fleet._hook_prompt_origin({"prompt": "put it off until 11", "transcript_path": str(tp)}) == "human"
    assert fleet._hook_prompt_origin({"prompt": "[fleet] You have 1 unread", "transcript_path": str(tp)}) == "fleet"
    assert fleet._hook_prompt_origin({"prompt": "[fleet · from voice] later",
                                      "transcript_path": str(tp)}) == "human"


# --------------------------------------------------------- the hook and the ledger

def test_scheduled_prompt_records_no_owner_words_and_clears_no_wait(hook):
    hook({"hook_event_name": "Stop", "session_id": "s1", "transcript_path": str(hook.tp)})
    assert fleet._load_sessions()["s1"]["waiting_on_owner"] is True
    _write(hook.tp, _fire(REMINDER, time.time()))
    rec = _prompt(hook, REMINDER)
    assert rec["origin"] == "scheduled"
    assert fleet._owner_said_rows("s1") == []
    s = fleet._load_sessions()["s1"]
    assert s["waiting_on_owner"] is True and not s.get("last_human_ts")
    assert fleet._turn_origin("s1") == "unknown"  # counts toward the pair cap


def test_scheduled_prompt_never_defers_or_answers_an_open_ask(hook):
    _open_ask(hook, hook.now - 300)
    _write(hook.tp, _fire(REMINDER, time.time()))
    _prompt(hook, REMINDER)
    out = fleet._asks_live(["A-96"])
    assert out["A-96"]["state"] == "open" and not out["A-96"].get("answer")
    # nor through the heartbeat, with the view the dump would build
    s = fleet._load_sessions()["s1"]
    view = {"s1": {"name": "ZestFX", "last_human_ts": s.get("last_human_ts"),
                   "owner_said": fleet._owner_said_last("s1")}}
    fleet._asks_pass(view, set(), now=time.time())
    assert json.loads(fleet._asks_path().read_text())["asks"]["A-96"]["state"] == "open"


def test_his_own_turn_still_defers_the_ask(hook):
    _open_ask(hook, hook.now - 300)
    _write(hook.tp, _fire(REMINDER, time.time() - 30) + [_scheduled_user(REMINDER, time.time() - 29)])
    rec = _prompt(hook, "Later, after the 11:00 AM call.")
    assert rec["origin"] == "human"
    assert fleet._owner_said_rows("s1")[-1]["text"] == "Later, after the 11:00 AM call."
    assert fleet._load_sessions()["s1"].get("last_human_ts")
    out = fleet._asks_live(["A-96"])
    assert out["A-96"]["state"] == "deferred" and out["A-96"]["answer"]["by"] == "prompt"


def test_his_plain_answer_still_answers_the_ask(hook):
    _open_ask(hook, hook.now - 300)
    _prompt(hook, "FABCO, go ahead and order them")
    out = fleet._asks_live(["A-96"])
    assert out["A-96"]["state"] == "answered"
    assert out["A-96"]["answer"]["words"] == "FABCO, go ahead and order them"


def test_operator_next_prints_nothing_in_a_scheduled_turn(hook, monkeypatch, capsys):
    rec = asks.new_record("A-96", "s9", ASK, hook.now - 300, verified_at=time.time(),
                          source="registered", registered=True, agent="ZestFX",
                          checked=["its own notes"])
    fleet._asks_path().write_text(json.dumps({"asks": {"A-96": rec}, "next": 97}))
    _write(hook.tp, _fire(REMINDER, time.time()))

    def run(prompt):
        monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps(
            {"prompt": prompt, "transcript_path": str(hook.tp)})))
        fleet.cmd_operator_next([])
        return capsys.readouterr().out
    assert run(REMINDER) == ""
    assert "ZestFX" in run("anything waiting on me?")  # his own turn still gets it (who waits, Dec 17)


def test_owner_quote_check_never_takes_a_scheduled_entry_for_his():
    now = time.time()
    assert fleet._owner_turn_text(_scheduled_user(REMINDER, now)) is None
    assert fleet._owner_turn_text(_owner_user("FABCO, go ahead", now)) == "FABCO, go ahead"
