"""Sessions waiting on the owner reach the operator.

A session can wait on the owner for an hour unnoticed: triage stays quiet on most fresh blocks
(a block that just started always looks fresh, so "The owner is present") and never wakes the
operator. So a turn-end reply that asks the owner something is recorded (waiting_on_owner), every waiting
session is told to the operator as plain facts whatever triage does, and an ask left
unanswered past alert_min alerts the owner once. Everything here is fake: temp files, a fake
fleet, a fake wake. No real session or phone is touched."""
import io
import json
import time

import pytest

import fleet


# ------------------------------------------------------------------ heuristic

@pytest.mark.parametrize("text,verdict", [
    ("Done. Should I push it to main?", "yes"),
    ("Pushed. Waiting on you to approve the spring issue layout.", "yes"),
    ("I can deploy now or hold. Let me know which you prefer.", "yes"),
    ("Options:\n1. JWT\n2. Cookies\n\nWhich one should I use?", "yes"),
    ("Tests pass.\n\nWant me to open the PR?", "yes"),
    ("Ready. Need your OK to send the trail report to the club.", "yes"),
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
    tp = _transcript(tmp_path, [_asst("Built it. Which cover, the river loop or the north trail?")])
    status({"hook_event_name": "UserPromptSubmit", "session_id": "s1", "prompt": "build it"})
    status({"hook_event_name": "Stop", "session_id": "s1", "transcript_path": tp})
    s = fleet._load_sessions()["s1"]
    assert s["state"] == "idle"  # the existing state meaning is unchanged
    assert s["waiting_on_owner"] is True and s["ask"] == "Which cover, the river loop or the north trail?"
    since = s["waiting_since"]
    # a fleet message's turn does not clear it, and its own plain Stop keeps the first ask
    status({"hook_event_name": "UserPromptSubmit", "session_id": "s1",
            "prompt": "[fleet] You have 1 unread fleet inbox message"})
    status({"hook_event_name": "Stop", "session_id": "s1", "last_assistant_message": "Noted."})
    s = fleet._load_sessions()["s1"]
    assert s["waiting_on_owner"] and s["waiting_since"] == since and "river loop" in s["ask"]
    # The owner's own prompt clears it (voice counts as the owner's)
    status({"hook_event_name": "UserPromptSubmit", "session_id": "s1",
            "prompt": "[fleet · from voice] the river loop"})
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
    """The waiting-on-owner pass with fake wake, fake alerts, temp state."""
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "OWNER_WAITS", tmp_path / "owner-waits.json")
    monkeypatch.setattr(fleet, "INBOX_DIR", tmp_path / "inbox")
    monkeypatch.setattr(fleet, "ALERTS_LOG", tmp_path / "alerts.jsonl")
    monkeypatch.setattr(fleet, "MESSAGES_LOG", tmp_path / "messages.jsonl")
    monkeypatch.setattr(fleet, "TRIAGE_STATE", tmp_path / "triage-state.json")
    cfg = {"machine": "studiomac", "persona": "operator",
           "owner_wait": {"quiet": [0, 0]}}  # no quiet hours unless a test sets them
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: cfg)
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "OP")
    wakes, alerts = [], []
    monkeypatch.setattr(fleet, "_auto_wake", lambda sid, reason="", driven="": (
        wakes.append((sid, reason, driven)) or {"status": "woken"}))

    def fake_alert(msg, urgent=False, sid="", priority=None, forward=True):
        alerts.append((msg, priority))
        return {"alerted": True}
    monkeypatch.setattr(fleet, "_alert_owner", fake_alert)

    class OW:
        pass
    o = OW()
    o.cfg, o.wakes, o.alerts, o.tmp = cfg, wakes, alerts, tmp_path

    def inbox():
        p = tmp_path / "inbox" / "OP.jsonl"
        return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []
    o.inbox = inbox
    return o


T0 = 1_800_000_000.0


def _v(name, state="blocked", machine="studiomac", ask="", age_s=600, now=T0, **kw):
    return dict({"name": name, "machine": machine, "state": state, "summary": ask, "hint": "",
                 "age_m": round(age_s / 60), "inbox": {}, "since": now - age_s,
                 "waiting_on_owner": False, "ask": "", "waiting_since": None,
                 "last_human_ts": None}, **kw)


def test_two_sessions_batched_into_one_message_oldest_first(ow):
    view = {"a": _v("BakeHQ", machine="workmac", ask="pick rye or spelt?", age_s=300),
            "b": _v("designbot", state="idle", waiting_on_owner=True,
                    ask="ok to print the shelf labels?", waiting_since=T0 - 900, age_s=900),
            "c": _v("atlasbot", state="done", ask="updated the overdue list")}
    out = fleet._owner_wait_pass(view, set(), "OP", now=T0)
    msgs = ow.inbox()
    assert len(msgs) == 1 and len(ow.wakes) == 1
    assert ow.wakes[0] == ("OP", "owner-wait", fleet.OWNER_WAIT_DRIVEN)
    text = msgs[0]["text"]
    assert text.startswith("[waiting on the owner] 2 sessions")
    assert text.index("designbot on studiomac") < text.index("BakeHQ on workmac")  # oldest first
    assert "ok to print the shelf labels?" in text and "atlasbot" not in text
    assert sorted(out["told"]) == ["BakeHQ", "designbot"]


def test_notice_is_priority_1_until_an_ask_is_30_minutes_old(ow):
    """Priority 1 is held while the owner is mid-conversation with the operator; an ask
    waiting 30+ minutes makes the notice priority 2 (shorter hold, 2 minutes at most)."""
    out = fleet._owner_wait_pass({"a": _v("BakeHQ", ask="pick rye?", age_s=600)}, set(), "OP",
                                 now=T0)
    assert out["priority"] == 1 and ow.inbox()[-1]["priority"] == 1
    out = fleet._owner_wait_pass({"b": _v("atlasbot", ask="reshelve the returns?", age_s=1900)}, set(),
                                 "OP", now=T0 + 10)
    assert out["priority"] == 2 and ow.inbox()[-1]["priority"] == 2
    ow.cfg["wake_hold"] = {"owner_wait_p2_after_min": 5}
    out = fleet._owner_wait_pass({"c": _v("designbot", ask="print labels?", age_s=400)}, set(),
                                 "OP", now=T0 + 20)
    assert out["priority"] == 2


def test_dedupe_same_ask_and_reworded_ask_send_nothing(ow):
    view = {"a": _v("BakeHQ", ask="pick rye or spelt for the morning bake?")}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 60)
    view["a"]["summary"] = "pick rye or spelt for the morning bake"   # reworded by the classifier
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 120)
    assert len(ow.inbox()) == 1


def test_new_ask_is_sent_again(ow):
    view = {"a": _v("BakeHQ", ask="pick rye or spelt?")}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    view["a"]["summary"] = "the push to main needs a permission grant"
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 60)
    msgs = ow.inbox()
    assert len(msgs) == 2 and "new ask" in msgs[1]["text"]


def test_reraise_after_interval_and_capped(ow):
    view = {"a": _v("BakeHQ", ask="pick rye or spelt?")}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 29 * 60)
    assert len(ow.inbox()) == 1
    for k in (1, 2, 3, 4):
        fleet._owner_wait_pass(view, set(), "OP", now=T0 + k * 31 * 60)
    msgs = ow.inbox()
    assert len(msgs) == 2 and "still waiting" in msgs[1]["text"]  # one re-raise only


def test_grace_holds_a_fresh_wait_and_owner_answering_ends_it(ow):
    view = {"a": _v("BakeHQ", ask="pick?", age_s=20)}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    assert ow.inbox() == []
    fleet._owner_wait_pass({"a": _v("BakeHQ", state="working")}, set(), "OP", now=T0 + 40)
    fleet._owner_wait_pass({}, set(), "OP", now=T0 + 100)
    assert ow.inbox() == [] and ow.wakes == []


def test_answer_by_owner_resets_dedupe_for_the_same_question(ow):
    view = {"a": _v("BakeHQ", ask="pick rye or spelt?")}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    view = {"a": _v("BakeHQ", ask="pick rye or spelt?", now=T0 + 600, last_human_ts=T0 + 100)}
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
    fleet._owner_wait_pass({"a": _v("BakeHQ", machine="workmac", ask="pick?")}, set(), "OP", now=T0)
    fleet._owner_wait_pass({}, {"workmac"}, "OP", now=T0 + 60)
    items = json.loads(ow.tmp.joinpath("owner-waits.json").read_text())["items"]
    assert items["a"]["waiting"] is True
    fleet._owner_wait_pass({"a": _v("BakeHQ", machine="workmac", ask="pick?")}, set(), "OP",
                           now=T0 + 120)
    assert len(ow.inbox()) == 1  # its return is not a new ask


# ------------------------------------------------------------------- escalation

def test_escalates_once_at_priority_2_after_alert_min(ow):
    view = {"a": _v("BakeHQ", ask="pick rye or spelt?")}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 9 * 60)
    assert ow.alerts == []
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 10 * 60)
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 20 * 60)
    assert len(ow.alerts) == 1
    msg, pri = ow.alerts[0]
    assert pri == 2 and "BakeHQ" in msg and "pick rye or spelt?" in msg and "\u2014" not in msg


def test_no_escalation_when_already_alerted_by_triage_or_operator(ow):
    view = {"a": _v("BakeHQ", ask="pick?"), "b": _v("designbot", ask="print?")}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    fleet.TRIAGE_STATE.write_text(json.dumps({"alerted": {"a": {"ts": T0 + 60}}}))
    fleet.ALERTS_LOG.write_text(json.dumps({"ts": T0 + 60, "priority": 2,
                                            "message": "designbot wants to print"}) + "\n")
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 11 * 60)
    assert ow.alerts == []


def test_quiet_hours_hold_the_alert_but_not_the_operator_notice(ow, monkeypatch):
    ow.cfg["owner_wait"]["quiet"] = [23, 8]
    monkeypatch.setattr(fleet, "_quiet_now", lambda cfg: True)
    view = {"a": _v("BakeHQ", ask="pick?")}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 20 * 60)
    assert ow.alerts == [] and len(ow.inbox()) == 1
    monkeypatch.setattr(fleet, "_quiet_now", lambda cfg: False)
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 21 * 60)
    assert len(ow.alerts) == 1


def test_alert_can_be_switched_off(ow):
    ow.cfg["owner_wait"]["alert"] = False
    view = {"a": _v("BakeHQ", ask="pick?")}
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
    return [{"machine": "studiomac", "sessions": [
                {"session_id": "L1", "cwd": "/x/designbot", "state": "idle",
                 "last_event_ts": now - 600, "waiting_on_owner": True,
                 "ask": "ok to print the shelf labels?", "waiting_since": now - 600}], "personas": []},
            {"machine": "workmac", "sessions": [
                {"session_id": "B1", "cwd": "/x/BakeHQ", "state": "blocked",
                 "summary": "pick rye or spelt?", "last_event_ts": now - 300}],
             "personas": [{"session_id": "B1", "name": "BakeHQ"}]},
            {"machine": "kitchenmac", "error": "ssh timeout"}]


def test_fleet_view_carries_remote_waits():
    view, down = fleet._fleet_view(_machines(), "OP", {})
    assert view["L1"]["waiting_on_owner"] and view["L1"]["ask"] == "ok to print the shelf labels?"
    assert view["B1"]["machine"] == "workmac" and fleet._is_waiting(view["B1"])
    assert down == {"kitchenmac"}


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
    assert "designbot on studiomac" in text and "BakeHQ on workmac" in text


def test_waiting_view_lists_everyone_oldest_first(ow, monkeypatch):
    m = _machines()
    m[0]["sessions"].append({"session_id": "L2", "cwd": "/x/mabelbot", "state": "idle",
                             "last_event_ts": time.time() - 60,
                             "inbox": {"n": 2, "age_m": 45, "from": ["operator"],
                                       "oldest_ts": time.time() - 2700}})
    monkeypatch.setattr(fleet, "_all_machines", lambda hours=24, owned_only=False: m)
    monkeypatch.setattr(fleet, "NAG_MUTES", ow.tmp / "nag-mutes.json")
    fleet._owner_wait_pass(fleet._fleet_view(m, "OP", {})[0], set(), "OP")
    d = fleet._waiting_on_owner()
    assert [w["session"] for w in d["waiting"]] == ["designbot", "BakeHQ"]
    assert d["waiting"][0]["operator_told"] and d["waiting"][0]["owner_alerted"] is None
    assert d["unanswered_inbox"][0]["session"] == "mabelbot"
    assert d["unreachable"] == ["kitchenmac"]
    text = fleet._waiting_text(d)
    assert "designbot (studiomac)" in text and "Unread fleet messages" in text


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
    """The idle classifier's `claude -p` loads no MCP servers: loading the user's servers
    could run an MCP server's headersHelper, which reads the Keychain, once per turn end.
    The prompt, model and verdict parsing are unchanged."""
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
