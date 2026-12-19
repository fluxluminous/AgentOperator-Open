"""Automatic wakes of the operator are held while Casey is mid-conversation (2026-11-25).

Each fleet message or waiting-on-Casey notice woke the operator as a new turn while
he was still answering its last question. Now those wakes are held (the messages stay in the
inbox) while he talks to the voice app, just after his own turn with it, or while its last
question is unanswered, and one wake delivers them all when he pauses. Priority 3 is never
held. Everything here is fake: a fake pane, fake hook log, fake bridge, temp folders."""
import json
import time

import pytest

import fleet
from test_autowake import REAL_WAKE_TARGET, _release, inbox, rig, state  # noqa: F401

REAL_OWNER_RECORDING = fleet._owner_recording


@pytest.fixture()
def op(rig, monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")  # the owner's name comes from settings
    fleet._personas()["sid-op"] = {"name": "operator", "pane": "%2", "external": True,
                                   "cwd": "/w/biz"}  # the rig's %2 folder (pane guard)
    hold_cfg = {}
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {"machine": "redmac",
                                                         "persona": "operator",
                                                         "wake_hold": hold_cfg})
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "sid-op")
    monkeypatch.setattr(fleet, "STATUS_LOG", rig["d"] / "status.jsonl")
    rec = {"on": False}
    monkeypatch.setattr(fleet, "_owner_recording", lambda: rec["on"])
    rig.update(cfg=hold_cfg, rec=rec)
    yield rig
    _release(rig)


def msg(r, age=60.0, pri=1, n=1, sid="sid-op"):
    p = r["d"] / "inbox"
    p.mkdir(exist_ok=True)
    with (p / f"{sid}.jsonl").open("a") as f:
        for i in range(n):
            f.write(json.dumps({"ts": time.time() - age, "from": "ZestFX", "text": f"m{i}",
                                "priority": pri}) + "\n")


def hook(r, event, ago, sid="sid-op", **kw):
    with (r["d"] / "status.jsonl").open("a") as f:
        f.write(json.dumps(dict({"ts": time.time() - ago, "event": event,
                                 "session_id": sid}, **kw)) + "\n")


def owner_turn(r, ended_ago, question=False, sid="sid-op"):
    hook(r, "UserPromptSubmit", ended_ago + 20, sid=sid, origin="human", hint="what next")
    hook(r, "Stop", ended_ago, sid=sid, **({"wait": "yes", "ask": "Ship it?"} if question else {}))


def holds(r):
    return [json.loads(x) for x in (r["d"] / "messages.jsonl").read_text().splitlines()
            if json.loads(x).get("kind") == "operator-hold"]


# ------------------------------------------------------------------ the holds

def test_operator_with_nothing_holding_is_woken_at_once(op):
    msg(op)
    assert fleet._auto_wake("sid-op") == {"status": "woken"}
    assert op["typed"] == [("%2", fleet._nudge_text(1))]


def test_dictating_holds_and_one_wake_delivers_everything_when_he_stops(op):
    op["rec"]["on"] = True
    msg(op, n=2)
    r = fleet._auto_wake("sid-op")
    assert r["status"] == "queued_held" and op["typed"] == []
    assert r["why"].startswith("Casey is mid-conversation with the operator (he is talking")
    assert "at most 9 minutes" in r["why"] or "at most 10 minutes" in r["why"]
    assert state(op, "sid-op")["hold"]["kind"] == "recording"
    assert state(op, "sid-op")["pending_stop"] is True
    assert any("--watch" in p for p in op["popen"])  # the watcher re-checks
    msg(op, n=1)  # more arrive while held
    assert fleet._auto_wake("sid-op", reason="watch")["status"] == "queued_held"
    assert (op["d"] / "inbox" / "sid-op.jsonl").read_text().count("\n") == 3  # nothing lost
    op["rec"]["on"] = False
    assert fleet._auto_wake("sid-op", reason="watch") == {"status": "woken"}
    assert op["typed"] == [("%2", fleet._nudge_text(3))]  # one wake, all three
    assert "hold" not in state(op, "sid-op")
    # a further try right after rides on that wake: no second nudge
    assert fleet._auto_wake("sid-op")["status"] == "queued_busy" and len(op["typed"]) == 1
    log = holds(op)
    assert [(h["event"], h["n"]) for h in log] == [("start", 2), ("release", 3)]
    assert log[1]["outcome"] == "woken"


def test_just_after_his_own_turn_holds_for_after_reply_s(op):
    owner_turn(op, ended_ago=30)
    msg(op)
    r = fleet._auto_wake("sid-op")
    assert r["status"] == "queued_held" and "may be answering" in r["why"]
    assert state(op, "sid-op")["hold"]["kind"] == "after_reply"


def test_after_reply_hold_expires(op):
    owner_turn(op, ended_ago=95)
    msg(op)
    assert fleet._auto_wake("sid-op")["status"] == "woken"


def test_a_turn_the_fleet_started_is_not_his(op):
    hook(op, "UserPromptSubmit", 40, origin="fleet", hint="[fleet] You have 1 unread")
    hook(op, "Stop", 20)
    msg(op)
    assert fleet._auto_wake("sid-op")["status"] == "woken"


def test_unanswered_question_holds_until_its_cap(op):
    owner_turn(op, ended_ago=120, question=True)  # past after_reply, inside question_max
    msg(op)
    r = fleet._auto_wake("sid-op")
    assert r["status"] == "queued_held" and "asked him something" in r["why"]
    _release(op)
    (op["d"] / "status.jsonl").unlink()
    owner_turn(op, ended_ago=301, question=True)
    assert fleet._auto_wake("sid-op")["status"] == "woken"


def test_question_cap_is_configurable(op):
    op["cfg"]["question_max_s"] = 100
    owner_turn(op, ended_ago=120, question=True)
    msg(op)
    assert fleet._auto_wake("sid-op")["status"] == "woken"


def test_question_answered_by_owner_no_longer_holds(op):
    owner_turn(op, ended_ago=200, question=True)
    hook(op, "UserPromptSubmit", 150, origin="human", hint="yes ship it")
    hook(op, "Stop", 100)
    msg(op)
    assert fleet._auto_wake("sid-op")["status"] == "woken"


def test_question_still_holds_after_a_fleet_turn(op):
    owner_turn(op, ended_ago=200, question=True)
    hook(op, "UserPromptSubmit", 150, origin="fleet", hint="[fleet] You have 1 unread")
    hook(op, "Stop", 140)
    msg(op)
    assert fleet._auto_wake("sid-op")["status"] == "queued_held"


def test_leftover_text_no_longer_stops_the_hold_check(op):
    # Dec 15 reversal (F-021): leftover text is handled when typing, so the hold still decides.
    op["rec"]["on"] = True
    op["screen"] = "typed"
    msg(op)
    assert fleet._auto_wake("sid-op")["status"] == "queued_held" and op["typed"] == []


# ------------------------------------------------------------------ priority

def test_priority_3_and_urgent_break_through_every_hold(op):
    op["rec"]["on"] = True
    owner_turn(op, ended_ago=10, question=True)
    msg(op, age=1, pri=fleet._priority(None, urgent=True))
    assert fleet._auto_wake("sid-op") == {"status": "woken"}


def test_priority_2_skips_the_after_reply_courtesy(op):
    owner_turn(op, ended_ago=30)
    msg(op, pri=2)
    assert fleet._auto_wake("sid-op")["status"] == "woken"


def test_priority_2_respects_dictating_and_questions_up_to_its_cap(op):
    op["rec"]["on"] = True
    msg(op, age=60, pri=2)
    r = fleet._auto_wake("sid-op")
    assert r["status"] == "queued_held" and "at most 1 minute" in r["why"]
    _release(op)
    (op["d"] / "inbox" / "sid-op.jsonl").unlink()
    msg(op, age=125, pri=2)  # past p2_max_s (120 s)
    assert fleet._auto_wake("sid-op")["status"] == "woken"


def test_priority_2_cap_counts_from_the_priority_2_message(op):
    op["rec"]["on"] = True
    msg(op, age=500, pri=1)  # an old quiet message already held
    msg(op, age=30, pri=2)
    r = fleet._auto_wake("sid-op")
    assert r["status"] == "queued_held" and "at most 2 minutes" in r["why"]


def test_priority_0_and_1_respect_every_hold(op):
    for pri in (0, 1):
        owner_turn(op, ended_ago=30)
        msg(op, pri=pri)
        assert fleet._auto_wake("sid-op")["status"] == "queued_held"
        _release(op)


# ------------------------------------------------------------------ coalescing

def test_a_fresh_burst_settles_into_one_wake(op):
    msg(op, age=3)
    r = fleet._auto_wake("sid-op")
    assert r["status"] == "queued_held" and r["why"].startswith("batching it")
    assert "within 17 seconds" in r["why"] or "within 18 seconds" in r["why"]
    assert state(op, "sid-op")["hold"]["kind"] == "settle"
    msg(op, age=0, n=2)
    assert fleet._auto_wake("sid-op", reason="watch")["status"] == "queued_held"
    (op["d"] / "inbox" / "sid-op.jsonl").write_text("\n".join(
        json.dumps({"ts": time.time() - 21, "from": "x", "text": "m", "priority": 1})
        for _ in range(3)) + "\n")  # the window has passed
    assert fleet._auto_wake("sid-op", reason="watch")["status"] == "woken"
    assert op["typed"] == [("%2", fleet._nudge_text(3))]


def test_urgent_skips_the_settle_window(op):
    msg(op, age=0, pri=3)
    assert fleet._auto_wake("sid-op")["status"] == "woken"


def test_settle_window_is_configurable(op):
    op["cfg"]["settle_s"] = 0
    msg(op, age=0)
    assert fleet._auto_wake("sid-op")["status"] == "woken"


# ------------------------------------------------------------------ release paths

def test_his_prompt_releases_the_hold_and_the_watcher_stops(op, monkeypatch):
    op["rec"]["on"] = True
    msg(op, n=2)
    assert fleet._auto_wake("sid-op")["status"] == "queued_held"
    fleet._autowake_on_hook("UserPromptSubmit", "sid-op", "actually, one more thing")
    s = state(op, "sid-op")
    assert "hold" not in s and s["pending_stop"] is False
    rel = holds(op)[-1]
    assert rel["event"] == "release" and rel["n"] == 2 and rel["outcome"] == "delivered with a prompt"
    (op["d"] / "inbox" / "sid-op.jsonl").unlink()  # the hook delivered them with his prompt
    _release(op)
    sleeps = []
    monkeypatch.setattr(fleet.time, "sleep", lambda x: sleeps.append(x))
    assert fleet._autowake_watch("sid-op")["status"] == "not_requested"
    assert op["typed"] == []


def test_watcher_rechecks_a_hold_quickly_and_wakes_once_it_clears(op, monkeypatch):
    op["rec"]["on"] = True
    msg(op)
    assert fleet._auto_wake("sid-op")["status"] == "queued_held"
    _release(op)
    sleeps = []

    def fake_sleep(x):
        sleeps.append(x)
        if len(sleeps) == 2:
            op["rec"]["on"] = False
    monkeypatch.setattr(fleet.time, "sleep", fake_sleep)
    assert fleet._autowake_watch("sid-op") == {"status": "woken"}
    assert len(op["typed"]) == 1 and all(x <= fleet.WAKE_HOLD_RECHECK_S for x in sleeps)
    assert len(sleeps) == 2


# ------------------------------------------------------------------ safety

def test_bridge_unreachable_means_not_recording(monkeypatch):
    monkeypatch.setenv("FLEET_BRIDGE_ACTIVITY_URL", "http://127.0.0.1:9/api/admin/activity")
    assert REAL_OWNER_RECORDING() is False


def test_bridge_saying_recording_is_read(monkeypatch):
    import io
    import urllib.request

    class Resp(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False
    monkeypatch.setattr(urllib.request, "urlopen",
                        lambda url, timeout=0: Resp(b'{"recording": true, "clients": ["phone"]}'))
    assert REAL_OWNER_RECORDING() is True
    monkeypatch.setattr(urllib.request, "urlopen", lambda url, timeout=0: Resp(b"not json"))
    assert REAL_OWNER_RECORDING() is False


def test_an_error_in_the_hold_check_fails_open(op, monkeypatch):
    op["rec"]["on"] = True
    msg(op)

    def boom(sid):
        raise RuntimeError("bad log")
    monkeypatch.setattr(fleet, "_turn_facts", boom)
    assert fleet._wake_hold("sid-op") == {}
    assert fleet._auto_wake("sid-op")["status"] == "woken"


def test_absolute_ceiling(op):
    op["rec"]["on"] = True
    owner_turn(op, ended_ago=10, question=True)
    msg(op, age=601)
    assert fleet._auto_wake("sid-op")["status"] == "woken"


def test_absolute_ceiling_is_configurable(op):
    op["cfg"]["max_total_s"] = 120
    op["rec"]["on"] = True
    msg(op, age=130)
    assert fleet._auto_wake("sid-op")["status"] == "woken"


def test_hold_can_be_turned_off(op):
    op["cfg"]["on"] = False
    op["rec"]["on"] = True
    msg(op, age=0)
    assert fleet._auto_wake("sid-op")["status"] == "woken"


def test_bad_config_values_keep_the_defaults(op):
    op["cfg"].update(after_reply_s="soon", settle_s=-5, on="yes")
    c = fleet._wake_hold_cfg()
    assert c["after_reply_s"] == 90 and c["settle_s"] == 20 and c["on"] is True


def test_other_sessions_are_never_held(op):
    op["rec"]["on"] = True
    owner_turn(op, ended_ago=10, question=True, sid="sid-v")
    inbox(op)  # sketch2cnc, a fresh message
    assert fleet._auto_wake("sid-v") == {"status": "woken"}
    assert fleet._wake_hold("sid-v") == {}


def test_operator_found_by_its_workspace_cwd(op):
    fleet._personas()["sid-op2"] = {"name": "op2", "pane": "%2",
                                    "cwd": "/Users/x/.agentoperator/operator"}
    assert fleet._is_operator_sid("sid-op2") and not fleet._is_operator_sid("sid-v")


# ------------------------------------------------------------------ what people see

def test_status_value_and_sender_text(op):
    assert "queued_held" in fleet.AUTOWAKE_STATUSES
    op["rec"]["on"] = True
    msg(op)
    w = fleet._auto_wake("sid-op")
    text = fleet._wake_status_text(w)
    assert text.startswith("delivered to inbox, queued (held): Casey is mid-conversation "
                           "with the operator")
    assert "delivered when he pauses, at most" in text


def test_held_messages_are_visible(op):
    op["rec"]["on"] = True
    msg(op, age=180, n=2)
    fleet._auto_wake("sid-op")
    h = fleet._operator_held("sid-op")
    assert h["n"] == 2 and h["oldest_min"] == 3 and h["kind"] == "recording"
    line = fleet._held_text(h)
    assert line.startswith("2 messages held for the operator, oldest 3 minutes")
    rows = fleet._waiting_text({"waiting": [], "unanswered_inbox": [], "operator_held": h})
    assert "2 messages held for the operator" in rows
    assert (fleet._inbox_stats("sid-op")["wake"]["status"]) == "queued_held"


def test_nothing_held_shows_nothing(op):
    assert fleet._operator_held("sid-op") == {}
    msg(op)
    assert fleet._operator_held("sid-op") == {}
