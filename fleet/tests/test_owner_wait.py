"""Sessions waiting on Casey reach the operator (2026-11-25).

Casey kept finding sessions that had been waiting on him for an hour. In 48 hours the
heartbeat saw 217 sessions go blocked; triage stayed quiet on 94% of them (mostly "Casey is
present", because a block that just started always looks fresh) and never woke the operator.
Now a turn-end reply that asks him something is recorded (waiting_on_owner), every waiting
session is told to the operator as plain facts whatever triage does, and an ask left
unanswered past alert_min alerts Casey once. Everything here is fake: temp files, a fake
fleet, a fake wake. No real session or phone is touched."""
import io
import json
import time

import pytest

import fleet


# ------------------------------------------------------------------ heuristic

@pytest.mark.parametrize("text,verdict", [
    ("Done. Should I push it to main?", "yes"),
    ("Pushed. Waiting on you to approve the FABCO payment.", "yes"),
    ("I can deploy now or hold. Let me know which you prefer.", "yes"),
    ("Options:\n1. JWT\n2. Cookies\n\nWhich one should I use?", "yes"),
    ("Tests pass.\n\nWant me to open the PR?", "yes"),
    ("Ready. Need your OK to spend $11 on the board order.", "yes"),
    ("Merged and deployed. Nothing else needed.", "no"),
    ("All tests pass.\n\n```py\nx = a if b else c?\n```", "no"),            # ? inside code
    ("Fixed it; the check is `if ready?` in the shell.", "no"),              # ? in inline code
    ("Fixed the bug. Why? Because the cache was stale.", "no"),              # rhetorical
    ("The result? A 3x speedup, now merged.", "no"),
    ("If you want, I can also add tests.", "unsure"),                        # an offer
    ("Should I keep going? I checked, and it is fine. All done.", "unsure"),  # self-answered
    ("", "no"),
])
def test_owner_ask_verdicts(text, verdict):
    assert fleet._owner_ask(text)[0] == verdict


def test_owner_ask_extracts_one_short_line():
    v, ask = fleet._owner_ask("Long report.\n\n" + "word " * 80 + "ok?")
    assert v == "yes" and len(ask) <= fleet.OWNER_ASK_MAX and "\n" not in ask
    assert fleet._owner_ask("**Done.** Should I **merge** it?")[1] == "Should I merge it?"


def _transcript(tmp_path, entries):
    p = tmp_path / "t.jsonl"
    p.write_text("\n".join(json.dumps(e) for e in entries) + "\n")
    return str(p)


def _asst(text, **kw):
    return dict({"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}}, **kw)


def test_last_reply_text_reads_newest_main_thread_reply(tmp_path):
    tp = _transcript(tmp_path, [
        {"type": "user", "message": {"content": "do it"}},
        _asst("Done. Ship it?"),
        _asst("subagent chatter?", isSidechain=True),
        {"type": "user", "message": {"content": [{"type": "tool_result", "content": "x"}]}},
    ])
    assert fleet._last_reply_text(tp) == "Done. Ship it?"


def test_last_reply_text_empty_when_a_newer_prompt_exists(tmp_path):
    tp = _transcript(tmp_path, [_asst("Ship it?"), {"type": "user", "message": {"content": "yes"}}])
    assert fleet._last_reply_text(tp) == ""


# ------------------------------------------------------ status field set / cleared

@pytest.fixture
def status(tmp_path, monkeypatch):
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "STATUS_LOG", tmp_path / "status.jsonl")
    monkeypatch.setattr(fleet, "INBOX_DIR", tmp_path / "inbox")
    monkeypatch.setattr(fleet, "_autowake_on_hook", lambda *a, **k: None)
    monkeypatch.setattr(fleet, "_lineage_record", lambda *a, **k: None)
    monkeypatch.setattr(fleet, "_inbox_has_human", lambda sid: False)
    monkeypatch.delenv("FLEET_NO_LOG", raising=False)

    def hook(event):
        monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps(event)))
        fleet.cmd_log()
    return hook


def test_stop_with_a_question_sets_waiting_and_human_prompt_clears(status, tmp_path):
    tp = _transcript(tmp_path, [_asst("Built it. Which vendor, FABCO or CUTWay?")])
    status({"hook_event_name": "UserPromptSubmit", "session_id": "s1", "prompt": "build it"})
    status({"hook_event_name": "Stop", "session_id": "s1", "transcript_path": tp})
    s = fleet._load_sessions()["s1"]
    assert s["state"] == "idle"  # the existing state meaning is unchanged
    assert s["waiting_on_owner"] is True and s["ask"] == "Which vendor, FABCO or CUTWay?"
    since = s["waiting_since"]
    # a fleet message's turn does not clear it, and its own plain Stop keeps the first ask
    status({"hook_event_name": "UserPromptSubmit", "session_id": "s1",
            "prompt": "[fleet] You have 1 unread fleet inbox message"})
    status({"hook_event_name": "Stop", "session_id": "s1", "last_assistant_message": "Noted."})
    s = fleet._load_sessions()["s1"]
    assert s["waiting_on_owner"] and s["waiting_since"] == since and "FABCO" in s["ask"]
    # Casey's own prompt clears it (voice counts as his)
    status({"hook_event_name": "UserPromptSubmit", "session_id": "s1",
            "prompt": "[fleet · from voice] FABCO"})
    s = fleet._load_sessions()["s1"]
    assert "waiting_on_owner" not in s and "ask" not in s and s.get("last_human_ts")


def test_stop_without_a_question_records_no_wait(status):
    status({"hook_event_name": "Stop", "session_id": "s2", "last_assistant_message": "All done."})
    rec = json.loads((fleet.STATUS_LOG).read_text().splitlines()[-1])
    assert rec["wait"] == "no" and "waiting_on_owner" not in fleet._load_sessions()["s2"]


def test_unsure_is_settled_by_the_classifier(status, monkeypatch, tmp_path):
    monkeypatch.setattr(fleet, "_personas", lambda: {})
    monkeypatch.setattr(fleet, "_live_claude_sessions", lambda: {})
    monkeypatch.setattr(fleet, "_classify_idle", lambda sid, info, b: ("blocked", "pick a color"))
    tp = _transcript(tmp_path, [_asst("If you want, I can also theme it.")])
    status({"hook_event_name": "Stop", "session_id": "s3", "transcript_path": tp, "cwd": "/x/app"})
    row = next(r for r in fleet._local_dump(24)["sessions"] if r["session_id"] == "s3")
    assert row["waiting_on_owner"] and row["ask"] == "pick a color" and "wait_check" not in row


# ---------------------------------------------------------- operator notices

@pytest.fixture
def ow(tmp_path, monkeypatch):
    """The waiting-on-the-owner pass with fake wake, fake alerts, temp state."""
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")  # the owner's name comes from settings
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "OWNER_WAITS", tmp_path / "owner-waits.json")
    monkeypatch.setattr(fleet, "INBOX_DIR", tmp_path / "inbox")
    monkeypatch.setattr(fleet, "ALERTS_LOG", tmp_path / "alerts.jsonl")
    monkeypatch.setattr(fleet, "MESSAGES_LOG", tmp_path / "messages.jsonl")
    monkeypatch.setattr(fleet, "TRIAGE_STATE", tmp_path / "triage-state.json")
    cfg = {"machine": "redmac", "persona": "operator",
           "owner_wait": {"quiet": [0, 0]}}  # no quiet hours unless a test sets them
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: cfg)
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "OP")
    monkeypatch.setattr(fleet, "_this_machine", lambda: "redmac")  # the operator's Mac, whatever runs the test
    wakes, alerts = [], []

    class OW:
        pass
    o = OW()
    o.sources = []
    monkeypatch.setattr(fleet, "_auto_wake", lambda sid, reason="", driven="": (
        wakes.append((sid, reason, driven)) or {"status": "woken"}))

    o.kinds = []
    o.asks = []

    def fake_alert(msg, urgent=False, sid="", priority=None, forward=True, source="", kind="",
                   ask=None):
        alerts.append((msg, priority))
        o.sources.append(source)
        o.kinds.append(kind)
        o.asks.append(ask)
        return {"alerted": True}
    monkeypatch.setattr(fleet, "_alert_owner", fake_alert)

    monkeypatch.setattr(fleet, "APPROVALS_LOG", tmp_path / "approvals.jsonl")
    o.told_agents = []  # the ask ledger's messages to agents, never really sent
    monkeypatch.setattr(fleet, "_asks_tell_agent", lambda sid, machine, text, wake: (
        o.told_agents.append((sid, machine, text, wake))))
    o.cfg, o.wakes, o.alerts, o.tmp = cfg, wakes, alerts, tmp_path

    def inbox():
        p = tmp_path / "inbox" / "OP.jsonl"
        return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []
    o.inbox = inbox
    return o


T0 = 1_800_000_000.0


def _v(name, state="blocked", machine="redmac", ask="", age_s=600, now=T0, **kw):
    return dict({"name": name, "machine": machine, "state": state, "summary": ask, "hint": "",
                 "age_m": round(age_s / 60), "inbox": {}, "since": now - age_s,
                 "waiting_on_owner": False, "ask": "", "waiting_since": None,
                 "last_human_ts": None}, **kw)


def test_two_sessions_batched_into_one_message_oldest_first(ow):
    view = {"a": _v("ZestFX", machine="bluemac", ask="pick FABCO or CUTWay?", age_s=300),
            "b": _v("sketch2cnc", state="idle", waiting_on_owner=True,
                    ask="ok to pay $11?", waiting_since=T0 - 900, age_s=900),
            "c": _v("fitbot", state="done", ask="logged lunch")}
    out = fleet._owner_wait_pass(view, set(), "OP", now=T0)
    msgs = ow.inbox()
    assert len(msgs) == 1 and len(ow.wakes) == 1
    assert ow.wakes[0] == ("OP", "owner-wait", fleet.OWNER_WAIT_DRIVEN)
    text = msgs[0]["text"]
    assert text.startswith("[waiting on Casey] 2 sessions waiting on Casey:\n")
    assert text.index("sketch2cnc on redmac") < text.index("ZestFX on bluemac")  # oldest first
    assert "ok to pay $11?" in text and "fitbot" not in text
    assert sorted(out["told"]) == ["ZestFX", "sketch2cnc"]


def test_notice_is_priority_1_until_an_ask_is_30_minutes_old(ow):
    """Priority 1 is held while Casey is mid-conversation with the operator; an ask
    waiting 30+ minutes makes the notice priority 2 (shorter hold, 2 minutes at most)."""
    out = fleet._owner_wait_pass({"a": _v("ZestFX", ask="pick FABCO?", age_s=600)}, set(), "OP",
                                 now=T0)
    assert out["priority"] == 1 and ow.inbox()[-1]["priority"] == 1
    out = fleet._owner_wait_pass({"b": _v("fitbot", ask="log lunch?", age_s=1900)}, set(),
                                 "OP", now=T0 + 10)
    assert out["priority"] == 2 and ow.inbox()[-1]["priority"] == 2
    ow.cfg["wake_hold"] = {"owner_wait_p2_after_min": 5}
    out = fleet._owner_wait_pass({"c": _v("sketch2cnc", ask="pay $11?", age_s=400)}, set(),
                                 "OP", now=T0 + 20)
    assert out["priority"] == 2


def test_dedupe_same_ask_and_reworded_ask_send_nothing(ow):
    view = {"a": _v("ZestFX", ask="pick FABCO or CUTWay for the board?")}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 60)
    view["a"]["summary"] = "pick FABCO or CUTWay for the board"   # reworded by the classifier
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 120)
    assert len(ow.inbox()) == 1


def test_new_ask_is_sent_again(ow):
    view = {"a": _v("ZestFX", ask="pick FABCO or CUTWay?")}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    view["a"]["summary"] = "the push to main needs a permission grant"
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 60)
    msgs = ow.inbox()
    assert len(msgs) == 2 and "new ask" in msgs[1]["text"]


def test_reraise_after_interval_and_capped(ow):
    view = {"a": _v("ZestFX", ask="pick FABCO or CUTWay?")}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 29 * 60)
    assert len(ow.inbox()) == 1
    for k in (1, 2, 3, 4):
        fleet._owner_wait_pass(view, set(), "OP", now=T0 + k * 31 * 60)
    msgs = ow.inbox()
    assert len(msgs) == 2 and "still waiting" in msgs[1]["text"]  # one re-raise only


def test_grace_holds_a_fresh_wait_and_owner_answering_ends_it(ow):
    view = {"a": _v("ZestFX", ask="pick?", age_s=20)}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    assert ow.inbox() == []
    fleet._owner_wait_pass({"a": _v("ZestFX", state="working")}, set(), "OP", now=T0 + 40)
    fleet._owner_wait_pass({}, set(), "OP", now=T0 + 100)
    assert ow.inbox() == [] and ow.wakes == []


def test_answer_by_owner_resets_dedupe_for_the_same_question(ow):
    view = {"a": _v("ZestFX", ask="pick FABCO or CUTWay?")}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    view = {"a": _v("ZestFX", ask="pick FABCO or CUTWay?", now=T0 + 600, last_human_ts=T0 + 100)}
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 600)
    assert len(ow.inbox()) == 2


def test_hourly_cap_defers_instead_of_dropping(ow):
    ow.cfg["owner_wait"]["max_per_hour"] = 1
    fleet._owner_wait_pass({"a": _v("A", ask="one?")}, set(), "OP", now=T0)
    out = fleet._owner_wait_pass({"a": _v("A", ask="one?"), "b": _v("B", ask="two?")},
                                 set(), "OP", now=T0 + 60)
    assert "deferred" in out and len(ow.inbox()) == 1
    fleet._owner_wait_pass({"b": _v("B", ask="two?")}, set(), "OP", now=T0 + 3700)
    assert len(ow.inbox()) == 2 and "B on" in ow.inbox()[1]["text"]


def test_no_operator_persona_defers(ow):
    out = fleet._owner_wait_pass({"a": _v("A", ask="one?")}, set(), "", now=T0)
    assert out["deferred"] and ow.inbox() == []


def test_down_mac_keeps_its_items(ow):
    fleet._owner_wait_pass({"a": _v("ZestFX", machine="bluemac", ask="pick?")}, set(), "OP", now=T0)
    fleet._owner_wait_pass({}, {"bluemac"}, "OP", now=T0 + 60)
    items = json.loads(ow.tmp.joinpath("owner-waits.json").read_text())["items"]
    assert items["a"]["waiting"] is True
    fleet._owner_wait_pass({"a": _v("ZestFX", machine="bluemac", ask="pick?")}, set(), "OP",
                           now=T0 + 120)
    assert len(ow.inbox()) == 1  # its return is not a new ask


# ------------------------------------------------------------------- escalation

def test_escalates_once_at_priority_2_after_alert_min(ow):
    view = {"a": _v("ZestFX", ask="pick FABCO or CUTWay?")}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 9 * 60)
    assert ow.alerts == []
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 10 * 60)
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 20 * 60)
    assert len(ow.alerts) == 1
    msg, pri = ow.alerts[0]
    assert pri == 2 and "ZestFX" in msg and "pick FABCO or CUTWay?" in msg and "—" not in msg


def test_one_agent_escalation_names_that_agent_so_a_tap_opens_it(ow):
    """Dec 7, 9:34 PM: "Waiting on you: TempBot (37m): ..." named the operator, so the
    phone's pop-up opened the operator. One agent: the alert's source is that agent."""
    view = {"scratch": _v("TempBot", ask="Does Friday afternoon work for you?")}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 11 * 60)
    assert len(ow.alerts) == 1 and ow.sources == ["scratch"]
    assert ow.alerts[0][0].startswith("Waiting on you: TempBot")


def test_several_agents_escalation_stays_with_the_operator(ow):
    view = {"a": _v("ZestFX", ask="pick?"), "b": _v("sketch2cnc", ask="pay?")}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 11 * 60)
    assert len(ow.alerts) == 1 and ow.sources == [""]
    assert ow.alerts[0][0].startswith("2 waiting on you: ")


def test_no_escalation_when_already_alerted_by_triage_or_operator(ow):
    view = {"a": _v("ZestFX", ask="pick?"), "b": _v("sketch2cnc", ask="pay?")}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    fleet.TRIAGE_STATE.write_text(json.dumps({"alerted": {"a": {"ts": T0 + 60}}}))
    fleet.ALERTS_LOG.write_text(json.dumps({"ts": T0 + 60, "priority": 2,
                                            "message": "sketch2cnc wants to pay"}) + "\n")
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 11 * 60)
    assert ow.alerts == []


def test_quiet_hours_hold_the_alert_but_not_the_operator_notice(ow, monkeypatch):
    ow.cfg["owner_wait"]["quiet"] = [23, 8]
    monkeypatch.setattr(fleet, "_quiet_now", lambda cfg: True)
    view = {"a": _v("ZestFX", ask="pick?")}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 20 * 60)
    assert ow.alerts == [] and len(ow.inbox()) == 1
    monkeypatch.setattr(fleet, "_quiet_now", lambda cfg: False)
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 21 * 60)
    assert len(ow.alerts) == 1


# ------------------------------------------------- permission prompts (2026-12-01)
# 2DBot sat 13 minutes on a permission prompt: the operator was told, the phone only got
# the 10-minute escalation. Now the prompt itself goes to the phone once, naming the
# blocked session so a tap opens its answer card. Nothing is ever answered here.

def _perm(name="2DBot", age_s=90, now=T0, **kw):
    return _v(name, state="needs_attention", ask="Claude needs your permission",
              age_s=age_s, now=now, **dict({"persona": True}, **kw))


def test_permission_prompt_alerts_owner_at_once_naming_the_session(ow):
    fleet._owner_wait_pass({"s3d": _perm()}, set(), "OP", now=T0)
    assert len(ow.alerts) == 1 and ow.sources == ["s3d"]
    msg, pri = ow.alerts[0]
    assert msg == "2DBot needs your permission. Tap to answer." and pri == 2
    assert len(ow.inbox()) == 1  # the operator is still told


def test_permission_prompt_alert_is_marked_a_prompt_and_carries_no_command(ow, monkeypatch):
    # The phone app reads the prompt itself (Allow / Deny on its notification); the row
    # stays the plain sentence, marked kind "prompt".
    fleet._owner_wait_pass({"s3d": _perm()}, set(), "OP", now=T0)
    assert ow.kinds == ["prompt"]
    monkeypatch.setattr(fleet, "_session_name", lambda sid: "2DBot")
    row = fleet._alert_row("2DBot needs your permission. Tap to answer.", 2, "s3d", "prompt")
    assert row["kind"] == "prompt" and row["sid"] == "s3d" and row["from"] == "2DBot"
    assert "kind" not in fleet._alert_row("Build failed.", 2, "s3d")


def test_permission_prompt_waits_the_grace_then_alerts_once(ow):
    fleet._owner_wait_pass({"s3d": _perm(age_s=20)}, set(), "OP", now=T0)
    assert ow.alerts == []
    for k in (1, 2, 11, 30):  # same prompt on later passes; no 10-minute repeat either
        fleet._owner_wait_pass({"s3d": _perm(age_s=20 + k * 60, now=T0 + k * 60)}, set(),
                               "OP", now=T0 + k * 60)
    assert len(ow.alerts) == 1


def test_a_second_prompt_in_the_same_turn_alerts_again(ow):
    fleet._owner_wait_pass({"s3d": _perm()}, set(), "OP", now=T0)
    fleet._owner_wait_pass({"s3d": _perm(age_s=90, now=T0 + 300)}, set(), "OP", now=T0 + 300)
    assert len(ow.alerts) == 2


def test_prompt_answered_in_the_app_is_not_alerted(ow):
    fleet.APPROVALS_LOG.write_text(json.dumps(
        {"ts": T0 - 30, "kind": "pane_answer", "session": "s3d", "outcome": "taken"}) + "\n")
    fleet._owner_wait_pass({"s3d": _perm()}, set(), "OP", now=T0)
    assert ow.alerts == []
    fleet._owner_wait_pass({"s3d": _perm(age_s=150, now=T0 + 60)}, set(), "OP", now=T0 + 60)
    assert not any("Tap to answer" in m for m, _ in ow.alerts)


def test_a_session_outside_agent_operator_never_alerts_or_tells(ow):
    # Dec 12, 9:28 AM: "bluemac" (his own Terminal session on bluemac, no persona) sat at "Login
    # successful" and his phone said "bluemac on bluemac is stopped at a prompt. Tap to answer."
    out = {"bm": _perm("bluemac", machine="bluemac", persona=False)}
    for k in range(3):
        fleet._owner_wait_pass(out, set(), "OP", now=T0 + k * 600)
    assert ow.alerts == [] and ow.inbox() == []
    fleet._owner_wait_pass({"s3d": _perm()}, set(), "OP", now=T0 + 3000)
    assert len(ow.alerts) == 1  # a fleet agent's prompt still alerts


def test_prompt_alert_text_never_repeats_a_name():
    assert fleet._prompt_alert_text("bluemac", "bluemac", "Pick a plan") \
        == "bluemac is stopped at a prompt (Pick a plan). Tap to answer."
    assert fleet._prompt_alert_text("ZestFX", "bluemac", "Pick a plan") \
        == "ZestFX on bluemac is stopped at a prompt (Pick a plan). Tap to answer."


def test_queued_prompt_alerts_for_non_personas_are_dropped(monkeypatch):
    now = 1_000_000.0
    monkeypatch.setattr(fleet, "_personas", lambda: {"P": {"name": "TideOS", fleet.START_WAIT_KEY: {"since": 1}}})
    row = lambda src: {"ts": now - 60, "message": "x", "kind": "prompt", "source": src}
    assert fleet._alert_still_due(row("P"), now)
    assert not fleet._alert_still_due(row("outside"), now)  # not a persona here: dropped
    assert not fleet._alert_still_due(row(""), now)
    assert fleet._alert_still_due({"ts": now - 60, "message": "Build failed."}, now)


def test_prompt_alert_text_names_another_mac_and_other_notices():
    assert fleet._prompt_alert_text("ZestFX", "bluemac", "Claude needs your permission to use Bash") \
        == "ZestFX on bluemac needs your permission to use Bash. Tap to answer."
    me = fleet._this_machine()
    assert fleet._prompt_alert_text("A", me, "Pick a plan") \
        == "A is stopped at a prompt (Pick a plan). Tap to answer."


def test_prompt_alert_off_quiet_hours_and_helpers(ow, monkeypatch):
    ow.cfg["owner_wait"]["prompt_alert"] = False
    fleet._owner_wait_pass({"s3d": _perm()}, set(), "OP", now=T0)
    assert not any("Tap to answer" in m for m, _ in ow.alerts)
    ow.cfg["owner_wait"]["prompt_alert"] = True
    monkeypatch.setattr(fleet, "_quiet_now", lambda cfg: True)
    fleet._owner_wait_pass({"s2": _perm("B")}, set(), "OP", now=T0)
    assert ow.alerts == []
    monkeypatch.setattr(fleet, "_quiet_now", lambda cfg: False)
    fleet._owner_wait_pass({"s2": _perm("B")}, set(), "OP", now=T0 + 60)
    assert len(ow.alerts) == 1  # held through quiet hours, sent after
    view = {"lead": _v("Lead", state="working", cwd="/w", persona=True, human_known=True),
            "h": _perm("Helper", cwd="/w/sub", human_known=True, persona=False)}
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 120)
    assert len(ow.alerts) == 1  # a helper's prompt waits on its lead, not Casey


def test_alert_can_be_switched_off(ow):
    ow.cfg["owner_wait"]["alert"] = False
    view = {"a": _v("ZestFX", ask="pick?")}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 3600)
    assert ow.alerts == []


def test_cfg_defaults_and_garbage():
    import types
    c = fleet.OWNER_WAIT_DEFAULTS
    assert c["alert_min"] == 10 and c["alert_priority"] == 2 and c["quiet"] == [23, 8]
    old = fleet._operator_cfg
    try:
        fleet._operator_cfg = lambda: {"owner_wait": {"alert_min": "x", "quiet": "night",
                                                      "alert_priority": 9}}
        got = fleet._owner_wait_cfg()
        assert got["alert_min"] == 10 and got["quiet"] == [23, 8] and got["alert_priority"] == 3
    finally:
        fleet._operator_cfg = old


# -------------------------------------------------- heartbeat, triage, cross-Mac

def _machines():
    now = time.time()
    return [{"machine": "redmac", "sessions": [
                {"session_id": "L1", "cwd": "/x/sketch2cnc", "state": "idle",
                 "last_event_ts": now - 600, "waiting_on_owner": True,
                 "ask": "ok to pay $11?", "waiting_since": now - 600}], "personas": []},
            {"machine": "bluemac", "sessions": [
                {"session_id": "B1", "cwd": "/x/ZestFX", "state": "blocked",
                 "summary": "pick FABCO or CUTWay?", "last_event_ts": now - 300}],
             "personas": [{"session_id": "B1", "name": "ZestFX"}]},
            {"machine": "graymac", "error": "ssh timeout"}]


def test_fleet_view_carries_remote_waits():
    view, down = fleet._fleet_view(_machines(), "OP", {})
    assert view["L1"]["waiting_on_owner"] and view["L1"]["ask"] == "ok to pay $11?"
    assert view["B1"]["machine"] == "bluemac" and fleet._is_waiting(view["B1"])
    assert down == {"graymac"}


def test_heartbeat_tells_operator_even_when_triage_fails(ow, monkeypatch):
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: True)
    monkeypatch.setattr(fleet, "_triage_cfg", lambda: {"mode": "triage", "model": "sonnet",
                                                       "reraise_min": 30, "timeout_s": 1})
    monkeypatch.setattr(fleet, "OPERATOR_REVIEW_STATE", ow.tmp / "operator-review.json")
    monkeypatch.setattr(fleet, "NAG_MUTES", ow.tmp / "nag-mutes.json")
    monkeypatch.setattr(fleet, "_all_machines", lambda hours=24, owned_only=False: _machines())
    monkeypatch.setattr(fleet, "_nudge_retry", lambda view: None)
    monkeypatch.setattr(fleet, "_quota_warning", lambda: "")

    def boom(*a, **k):
        raise RuntimeError("triage model timed out")
    monkeypatch.setattr(fleet, "_triage_start", boom)
    with pytest.raises(RuntimeError):
        fleet._fleet_attention_pass()
    text = ow.inbox()[0]["text"]
    assert "sketch2cnc on redmac" in text and "ZestFX on bluemac" in text


def test_waiting_view_lists_everyone_oldest_first(ow, monkeypatch):
    m = _machines()
    m[0]["sessions"].append({"session_id": "L2", "cwd": "/x/coinbot", "state": "idle",
                             "last_event_ts": time.time() - 60,
                             "inbox": {"n": 2, "age_m": 45, "from": ["operator"],
                                       "oldest_ts": time.time() - 2700}})
    monkeypatch.setattr(fleet, "_all_machines", lambda hours=24, owned_only=False: m)
    monkeypatch.setattr(fleet, "NAG_MUTES", ow.tmp / "nag-mutes.json")
    fleet._owner_wait_pass(fleet._fleet_view(m, "OP", {})[0], set(), "OP")
    d = fleet._waiting_on_owner()
    assert [w["session"] for w in d["waiting"]] == ["sketch2cnc", "ZestFX"]
    assert d["waiting"][0]["operator_told"] and d["waiting"][0]["owner_alerted"] is None
    assert d["unanswered_inbox"][0]["session"] == "coinbot"
    assert d["unreachable"] == ["graymac"]
    text = fleet._waiting_text(d)
    assert "sketch2cnc (redmac)" in text and "Unread fleet messages" in text


def test_owner_wait_wake_skips_agent_loop_limits(monkeypatch, tmp_path):
    """The notice rides the normal wake (never over text, never mid-turn) but is not
    counted against the per-hour or loop-guard limits meant for agent chatter."""
    monkeypatch.setattr(fleet, "INBOX_DIR", tmp_path / "inbox")
    (tmp_path / "inbox").mkdir()
    (tmp_path / "inbox" / "OP.jsonl").write_text(json.dumps({"ts": time.time(), "text": "x"}) + "\n")
    monkeypatch.setattr(fleet, "_policy_doc", lambda: {"auto_wake_per_hour": 1, "auto_wake_chain_max": 1})
    monkeypatch.setattr(fleet, "_names_for", lambda sid: ["operator"])
    monkeypatch.setattr(fleet, "_lifted_session", lambda sid: False)
    monkeypatch.setattr(fleet, "_wake_target", lambda sid: {"pane": "%1", "status": "idle"})
    monkeypatch.setattr(fleet, "_pane_wake_state", lambda pane, confirm_idle=False: ("ready", ""))
    monkeypatch.setattr(fleet, "_type_into_pane", lambda *a, **k: {"state": "delivered"})
    fleet.AUTOWAKE_STATE.write_text(json.dumps({"OP": {"wakes": [time.time() - 60], "chain": 5}}))
    assert fleet._auto_wake("OP")["status"] == "queued_rate_limited"
    assert fleet._auto_wake("OP", reason="owner-wait", driven=fleet.OWNER_WAIT_DRIVEN)["status"] == "woken"
    monkeypatch.setattr(fleet, "_pane_wake_state", lambda pane, confirm_idle=False: ("typed", "x"))
    r = fleet._auto_wake("OP", reason="owner-wait", driven=fleet.OWNER_WAIT_DRIVEN)
    assert r["status"] == "queued_unsent_text"


# ------------------------------------------------------------------ classifier, no MCP

def test_classifier_runs_claude_with_no_mcp_servers(monkeypatch, tmp_path):
    """The idle classifier's `claude -p` loads no MCP servers (2026-11-28): loading the user's
    servers ran the Notetaker headersHelper, which reads the Keychain, once per turn end.
    Same flags as the router; the prompt, model and verdict parsing are unchanged."""
    import subprocess
    tp = tmp_path / "t.jsonl"
    tp.write_text("")
    monkeypatch.setattr(fleet, "ATTN_CACHE", tmp_path / "attn-cache.json")
    monkeypatch.setattr(fleet, "_transcript_tail", lambda p, n: [
        {"role": "user", "text": "fix it"}, {"role": "assistant", "text": "Fixed. Push to main?"}])
    monkeypatch.setattr(fleet, "_find_bin", lambda name: "/fake/claude")
    monkeypatch.setattr(fleet, "_headless_env", lambda silent=False: {})
    seen = {}

    def fake_run(argv, **kw):
        seen["argv"] = argv
        return subprocess.CompletedProcess(argv, 0, stdout="BLOCKED: approve the push to main\n", stderr="")
    monkeypatch.setattr(subprocess, "run", fake_run)
    out = fleet._classify_idle("s1", {"last_event_ts": 5, "transcript_path": str(tp)}, [1])
    assert out == ("blocked", "approve the push to main")
    argv = seen["argv"]
    assert argv[:3] == ["/fake/claude", "--model", fleet.TRIAGE_MODEL]
    i = argv.index("--mcp-config")
    assert "--strict-mcp-config" in argv and json.loads(argv[i + 1]) == {"mcpServers": {}}
    assert argv[-2] == "-p" and argv[-1].startswith("You judge whether")


# ------------------------------------------------- the ask ledger (2026-12-02)
# The owner: [the owner's words, omitted]
# An ask he answers in the agent's own session is closed with his words, a
# notice about it still held for the operator becomes one dropped line, and a repeat of an
# answered ask goes back to the agent with his words instead of to the operator. Priority 3
# and hard blocks always pass; any ledger error delivers as before.

ASK = "Should I push the LED fix to main and deploy it?"


def _wv(name, ask, now=T0, age_s=600, **kw):
    """A session whose last reply asks the owner something (waiting_on_owner)."""
    return _v(name, state="idle", waiting_on_owner=True, ask=ask, waiting_since=now - age_s,
              age_s=age_s, now=now, **kw)


@pytest.fixture
def held(ow, monkeypatch):
    """The ow fixture plus delivery of the operator's inbox, read back as its context."""
    monkeypatch.setattr(fleet, "_predecessors", lambda sid, succ=None: [])
    monkeypatch.setattr(fleet, "_operator_relay", lambda: "off")

    def deliver(capsys):
        fleet._deliver_inbox("OP")
        out = capsys.readouterr().out.strip()
        return json.loads(out)["hookSpecificOutput"]["additionalContext"] if out else ""
    ow.deliver = deliver
    ow.ledger = lambda: json.loads((ow.tmp / "asks.json").read_text())["asks"]
    ow.log = lambda: [json.loads(x) for x in (ow.tmp / "asks.jsonl").read_text().splitlines()]
    return ow


def _ask_and_notice(o, view, now=T0):
    led = fleet._asks_pass(view, set(), now=now)
    fleet._owner_wait_pass(view, set(), "OP", now=now, asks=led)
    return led


def _answered(name="sketch2cnc", now=T0 + 120, said="yes push it", **kw):
    return {"s1": _v(name, state="working", now=now, last_human_ts=now - 20,
                     owner_said={"ts": now - 20, "text": said} if said else None, **kw)}


def test_ask_answered_in_its_session_is_dropped_from_the_held_notice(held, capsys):
    led = _ask_and_notice(held, {"s1": _wv("sketch2cnc", ASK)})
    rid = led["s1"]["id"]
    row = held.inbox()[0]
    assert row["ask_ids"] == [rid] and f"({rid})" in row["text"]
    # the owner answers in the session itself while the notice is still held
    fleet._asks_pass(_answered(said="yes push it and deploy"), set(), now=T0 + 120)
    ctx = held.deliver(capsys)
    assert ASK not in ctx
    assert f"(fleet: dropped {rid}, already answered by the owner at" in ctx
    assert "in sketch2cnc: 'yes push it and deploy'" in ctx
    rec = held.ledger()[rid]  # the record stays: visible and reversible
    assert rec["state"] == "answered" and rec["answer"]["words"] == "yes push it and deploy"
    assert rec["answer"]["by"] == "prompt" and rec["sid"] == "s1" and rec["text"] == ASK
    events = [r["event"] for r in held.log()]
    assert "auto_close" in events and "dropped_held" in events


def test_a_question_back_does_not_answer_the_ask_and_his_next_answer_does(held):
    """Dec 10, 2:45 PM: A-387 was closed by "... What was that about?", a question back about a
    banner, and the agent's repeat was refused as already answered. Only an answer closes it."""
    led = _ask_and_notice(held, {"s1": _wv("sketch2cnc", ASK)})
    rid = led["s1"]["id"]
    back = "I just got a red banner at the top and the tap showed me nothing new. What was that about?"
    fleet._asks_pass(_answered(said=back), set(), now=T0 + 120)
    assert held.ledger()[rid]["state"] == "open"
    rows = [r for r in held.log() if r["event"] == "not_an_answer"]
    assert len(rows) == 1 and rows[0]["id"] == rid and rows[0]["why"] == "question back"
    fleet._asks_pass(_answered(said=back), set(), now=T0 + 130)  # logged once per message
    assert len([r for r in held.log() if r["event"] == "not_an_answer"]) == 1
    # A repeat of the question while it is open is the same open ask, never "already answered".
    again = {"s1": _wv("sketch2cnc", "Push the LED fix to main and deploy it now?",
                       now=T0 + 300, age_s=200, last_human_ts=T0 + 100,
                       owner_said={"ts": T0 + 100, "text": back})}
    led = _ask_and_notice(held, again, now=T0 + 300)
    assert led["s1"] == {"id": rid, "skip": False} and not held.told_agents
    # His answer, a later message: closes it with his words.
    fleet._asks_pass(_answered(said="yes, push it", now=T0 + 400), set(), now=T0 + 400)
    rec = held.ledger()[rid]
    assert rec["state"] == "answered" and rec["answer"]["words"] == "yes, push it"


def test_answer_at_the_sessions_own_mac_is_seen_at_delivery_without_a_heartbeat(held, capsys):
    me = fleet._this_machine()
    led = _ask_and_notice(held, {"s1": _wv("sketch2cnc", ASK, machine=me)})
    fleet._owner_said_record("s1", "[fleet · from voice] yes, go ahead", T0 + 30)
    ctx = held.deliver(capsys)
    assert ASK not in ctx and "'yes, go ahead'" in ctx and led["s1"]["id"] in ctx


def test_one_answered_line_of_a_batch_is_dropped_the_rest_stays(held, capsys):
    other = "Which walnut frame should I order for the gallery piece?"
    _ask_and_notice(held, {"s1": _wv("sketch2cnc", ASK), "s2": _wv("ArtBot", other)})
    assert held.inbox()[0]["text"].startswith("[waiting on Casey] 2 sessions")
    view = dict(_answered(said="yes"), s2=_wv("ArtBot", other, now=T0 + 120, age_s=720))
    fleet._asks_pass(view, set(), now=T0 + 120)
    ctx = held.deliver(capsys)
    assert "[waiting on Casey] 1 session waiting" in ctx and other in ctx
    assert ASK not in ctx and "dropped" in ctx


def test_repeat_of_an_answered_ask_goes_to_the_agent_not_the_operator(held):
    _ask_and_notice(held, {"s1": _wv("sketch2cnc", ASK)})
    fleet._asks_pass(_answered(), set(), now=T0 + 120)
    n = len(held.inbox())
    again = {"s1": _wv("sketch2cnc", "Push the LED fix to main and deploy it now?",
                       now=T0 + 1000, age_s=300, last_human_ts=T0 + 100)}
    led = _ask_and_notice(held, again, now=T0 + 1000)
    assert led["s1"]["skip"] is True and len(held.inbox()) == n  # the operator is not told
    sid, _, text, wake = held.told_agents[-1]
    assert sid == "s1" and wake and "'yes push it'" in text and "Re-asking because" in text
    _ask_and_notice(held, again, now=T0 + 1060)  # the next heartbeat tells nobody again
    assert len(held.told_agents) == 1 and len(held.inbox()) == n
    # asking again with a reason goes through to the operator
    reask = {"s1": _wv("sketch2cnc", "Re-asking because the fix changed: push the LED fix "
                       "to main and deploy it?", now=T0 + 2000, age_s=300, last_human_ts=T0 + 100)}
    led = _ask_and_notice(held, reask, now=T0 + 2000)
    assert led["s1"]["skip"] is False and len(held.inbox()) == n + 1
    assert "Re-asking because" in held.inbox()[-1]["text"]
    assert any(r["event"] == "reasked" for r in held.log())


def test_log_mode_records_but_holds_nothing_back(held, monkeypatch):
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"asks": {"mode": "log"}})
    _ask_and_notice(held, {"s1": _wv("sketch2cnc", ASK)})
    fleet._asks_pass(_answered(), set(), now=T0 + 120)
    led = _ask_and_notice(held, {"s1": _wv("sketch2cnc", ASK, now=T0 + 1000, age_s=300,
                                          last_human_ts=T0 + 100)}, now=T0 + 1000)
    assert led["s1"]["skip"] is False and held.told_agents == []
    assert any(r["event"] == "would_hold_back" for r in held.log())


def test_a_hard_block_is_never_held_back(held):
    _ask_and_notice(held, {"s1": _wv("sketch2cnc", ASK)})
    fleet._asks_pass(_answered(), set(), now=T0 + 120)
    n = len(held.inbox())
    blocked = {"s1": _wv("sketch2cnc", ASK, now=T0 + 1000, age_s=300, last_human_ts=T0 + 100,
                         hard_block={"ask": ASK})}
    led = _ask_and_notice(held, blocked, now=T0 + 1000)
    assert led["s1"]["skip"] is False and len(held.inbox()) == n + 1 and held.told_agents == []


def test_priority_3_and_hard_block_rows_always_pass(held, capsys):
    led = _ask_and_notice(held, {"s1": _wv("sketch2cnc", ASK)})
    rid = led["s1"]["id"]
    fleet._asks_pass(_answered(), set(), now=T0 + 120)
    assert held.ledger()[rid]["state"] == "answered"
    p = held.tmp / "inbox" / "OP.jsonl"
    p.write_text("")
    with p.open("a") as f:
        f.write(json.dumps(dict(fleet._inbox_row("x", "urgent: " + ASK, 3), ask_ids=[rid])) + "\n")
        f.write(json.dumps(dict(fleet._inbox_row("hard-block", "[hard block] sketch2cnc is "
                                                 "blocked: " + ASK, 1), ask_ids=[rid])) + "\n")
    ctx = held.deliver(capsys)
    assert ctx.count(ASK) == 2 and "dropped" not in ctx


def test_ledger_errors_fail_open(held, capsys):
    led = _ask_and_notice(held, {"s1": _wv("sketch2cnc", ASK)})
    (held.tmp / "asks.json").write_text("{not json")
    ctx = held.deliver(capsys)
    assert ASK in ctx and "dropped" not in ctx  # delivered as it would have been
    assert (held.tmp / "asks.json").read_text() == "{not json"  # never overwritten
    with pytest.raises(ValueError):
        fleet._asks_pass({"s1": _wv("sketch2cnc", ASK)}, set(), now=T0 + 60)
    assert led["s1"]["id"]


def test_heartbeat_still_tells_the_operator_when_the_ledger_breaks(held, monkeypatch):
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: True)
    monkeypatch.setattr(fleet, "_triage_cfg", lambda: {"mode": "persona", "model": "sonnet",
                                                       "reraise_min": 30, "timeout_s": 1})
    monkeypatch.setattr(fleet, "_operator_alive", lambda sid: True)
    monkeypatch.setattr(fleet, "_operator_review", lambda diff: None)
    monkeypatch.setattr(fleet, "OPERATOR_REVIEW_STATE", held.tmp / "operator-review.json")
    monkeypatch.setattr(fleet, "NAG_MUTES", held.tmp / "nag-mutes.json")
    monkeypatch.setattr(fleet, "_all_machines", lambda hours=24, owned_only=False: _machines())
    monkeypatch.setattr(fleet, "_nudge_retry", lambda view: None)
    monkeypatch.setattr(fleet, "_quota_warning", lambda: "")

    def boom(*a, **k):
        raise RuntimeError("ledger broke")
    monkeypatch.setattr(fleet, "_asks_pass", boom)
    fleet._fleet_attention_pass()
    row = held.inbox()[0]
    assert "sketch2cnc on redmac" in row["text"] and "ask_ids" not in row


def test_a_deferral_in_his_words_is_held_then_handed_back(held, capsys):
    led = _ask_and_notice(held, {"s1": _wv("sketch2cnc", ASK)})
    rid = led["s1"]["id"]
    fleet._asks_pass(_answered(said="not now, tomorrow"), set(), now=T0 + 120)
    rec = held.ledger()[rid]
    assert rec["state"] == "deferred" and rec["deferred_until"] > T0
    assert held.told_agents[-1][3] is False and "'not now, tomorrow'" in held.told_agents[-1][2]
    assert "put off by the owner until" in held.deliver(capsys)
    fleet._asks_pass({}, set(), now=rec["deferred_until"] + 1)
    assert held.ledger()[rid]["state"] == "open" and held.ledger()[rid]["verified_at"] is None
    assert held.told_agents[-1][3] is True and "That time has come" in held.told_agents[-1][2]


def test_an_ask_no_longer_waited_on_is_withdrawn_after_a_pause_and_resumes(held):
    led = _ask_and_notice(held, {"s1": _wv("sketch2cnc", ASK)})
    rid = led["s1"]["id"]
    quiet = {"s1": _v("sketch2cnc", state="done", now=T0 + 60)}
    fleet._asks_pass(quiet, set(), now=T0 + 60)
    assert held.ledger()[rid]["state"] == "open"  # a flap is not a withdrawal
    fleet._asks_pass(quiet, set(), now=T0 + 200)
    assert held.ledger()[rid]["state"] == "withdrawn"
    led = fleet._asks_pass({"s1": _wv("sketch2cnc", ASK, now=T0 + 300, age_s=900)}, set(),
                           now=T0 + 300)
    assert led["s1"]["id"] == rid and held.ledger()[rid]["state"] == "open"


def test_down_mac_keeps_its_asks_open(held):
    led = _ask_and_notice(held, {"s1": _wv("sketch2cnc", ASK, machine="bluemac")})
    fleet._asks_pass({}, {"bluemac"}, now=T0 + 600)
    assert held.ledger()[led["s1"]["id"]]["state"] == "open"


def test_owner_said_keeps_only_his_own_words(status, monkeypatch):
    monkeypatch.setattr(fleet, "_deliver_inbox", lambda sid, answer=False: None)
    for prompt in ("yes, use FABCO", "[fleet · from voice] park it until Friday",
                   "[fleet] You have 1 unread fleet inbox message",
                   "Operator: Casey says go", "<task-notification>done</task-notification>"):
        status({"hook_event_name": "UserPromptSubmit", "session_id": "s9", "prompt": prompt})
    assert [r["text"] for r in fleet._owner_said_rows("s9")] == ["yes, use FABCO",
                                                                 "park it until Friday"]
    assert fleet._owner_said_last("s9")["text"] == "park it until Friday"


def test_fleet_view_carries_owner_said():
    m = _machines()
    m[0]["sessions"][0]["owner_said"] = {"ts": 1, "text": "yes"}
    view, _ = fleet._fleet_view(m, "OP", {})
    assert view["L1"]["owner_said"] == {"ts": 1, "text": "yes"} and view["B1"]["owner_said"] is None


# ------------------------------------------------- stale verdicts (2026-12-06, A8)
# Casey, Dec 6, 1:12 AM: [the owner's words, omitted].
# OPERATOR's BLOCKED verdict ("press Enter in TideOS's terminal on bluemac") stood for over an
# hour: judged once at the turn end, never again while the session sat idle, and about another
# session's terminal.

@pytest.fixture()
def verdicts(monkeypatch, tmp_path):
    import subprocess
    tp = tmp_path / "t.jsonl"
    tp.write_text("")
    monkeypatch.setattr(fleet, "ATTN_CACHE", tmp_path / "attn-cache.json")
    monkeypatch.setattr(fleet, "VERDICT_LOG", tmp_path / "verdict.log")
    monkeypatch.setattr(fleet, "_transcript_tail", lambda p, n: [
        {"role": "user", "text": "where is it"}, {"role": "assistant", "text": "Over to you."}])
    monkeypatch.setattr(fleet, "_find_bin", lambda name: "/fake/claude")
    monkeypatch.setattr(fleet, "_headless_env", lambda silent=False: {})
    said = {"line": "BLOCKED: approve the push to main\n", "calls": 0}

    def fake_run(argv, **kw):
        said["calls"] += 1
        return subprocess.CompletedProcess(argv, 0, stdout=said["line"], stderr="")
    monkeypatch.setattr(subprocess, "run", fake_run)
    said["info"] = {"last_event_ts": 1000.0, "transcript_path": str(tp), "name": "OPERATOR"}
    log = tmp_path / "verdict.log"
    said["log"] = lambda: ([json.loads(x) for x in log.read_text().splitlines()]
                           if log.exists() else [])
    return said


def test_blocked_verdict_on_an_idle_session_expires_and_is_logged(verdicts, monkeypatch):
    now = [5000.0]
    monkeypatch.setattr(fleet.time, "time", lambda: now[0])
    info = verdicts["info"]
    assert fleet._classify_idle("s1", info, [1]) == ("blocked", "approve the push to main")
    now[0] += fleet.VERDICT_MAX_AGE_S - 1
    assert fleet._classify_idle("s1", info, [])[0] == "blocked"  # still fresh, cached
    now[0] += 2
    assert fleet._classify_idle("s1", info, [1]) == ("idle", "")
    assert fleet._classify_idle("s1", info, [1]) == ("idle", "")  # stays expired, not re-judged
    assert verdicts["calls"] == 1
    rec = json.loads(fleet.ATTN_CACHE.read_text())["s1"]
    assert rec["verdict"] == "expired" and rec["was"] == "blocked"
    log = verdicts["log"]()
    assert [r["event"] for r in log] == ["expired"] and log[0]["session_id"] == "s1"
    assert log[0]["age_s"] > fleet.VERDICT_MAX_AGE_S
    assert log[0]["summary"] == "approve the push to main"
    info2 = dict(info, last_event_ts=9999.0)  # a new turn end is judged afresh
    assert fleet._classify_idle("s1", info2, [1])[0] == "blocked" and verdicts["calls"] == 2


def test_old_cache_record_without_at_expires_by_its_turn_end(verdicts, monkeypatch):
    fleet.ATTN_CACHE.write_text(json.dumps({"s1": {"since": 1000.0, "verdict": "blocked",
                                                   "summary": "press Enter"}}))
    monkeypatch.setattr(fleet.time, "time", lambda: 1000.0 + 3758)
    assert fleet._classify_idle("s1", verdicts["info"], [1]) == ("idle", "")
    assert verdicts["calls"] == 0


def test_done_verdict_never_expires(verdicts, monkeypatch):
    verdicts["line"] = "DONE: pushed the fix\n"
    now = [5000.0]
    monkeypatch.setattr(fleet.time, "time", lambda: now[0])
    assert fleet._classify_idle("s1", verdicts["info"], [1])[0] == "done"
    now[0] += 10 * fleet.VERDICT_MAX_AGE_S
    assert fleet._classify_idle("s1", verdicts["info"], [1]) == ("done", "pushed the fix")
    assert verdicts["log"]() == []


def test_need_in_another_sessions_terminal_does_not_stick_here(verdicts):
    verdicts["line"] = "BLOCKED: press Enter in TideOS's terminal on bluemac\n"
    assert fleet._classify_idle("s1", verdicts["info"], [1]) == ("done", "")
    rec = json.loads(fleet.ATTN_CACHE.read_text())["s1"]
    assert rec["elsewhere"] == "press Enter in TideOS's terminal on bluemac"
    assert [r["event"] for r in verdicts["log"]()] == ["elsewhere"]


def test_elsewhere_tag_and_own_terminal(verdicts):
    verdicts["line"] = "BLOCKED: elsewhere: approve the dialog for PromoBot\n"
    assert fleet._classify_idle("s1", verdicts["info"], [1]) == ("done", "")
    assert fleet._need_elsewhere("press Enter in OPERATOR's terminal", "OPERATOR") == ""
    assert fleet._need_elsewhere("press Enter in its own terminal", "x") == ""
    assert fleet._need_elsewhere("choose JWT or cookies", "x") == ""
