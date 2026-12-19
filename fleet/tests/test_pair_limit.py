"""The per-pair loop guard never blocks a conversation a person drives (2026-11-24).

The operator relayed Casey's spoken words to ZestFX on bluemac and hit "pair limit: ... 20
messages" for 19 minutes mid hardware test. Now only sends from turns the fleet started (or
whose start is unknown) count; Casey can lift a pair through the operator (pair_allow); a
refusal says what to do. Everything is fake: temp folders, no real session or Mac."""
import io
import json
import time

import pytest

import fleet
from test_autowake import rig, inbox, state  # noqa: F401  (the auto-wake rig, reused)


@pytest.fixture()
def px(tmp_path, monkeypatch):
    fastmcp = pytest.importorskip("mcp.server.fastmcp")
    d = tmp_path / "fleet"
    d.mkdir()
    for name, path in {"FLEET_DIR": d, "POLICY": d / "policy.json",
                       "MESSAGES_LOG": d / "messages.jsonl", "INBOX_DIR": d / "inbox",
                       "OPERATOR": d / "operator.json", "STATUS_LOG": d / "status.jsonl",
                       "PAIR_LIFTS": d / "pair-allow.json",
                       "AUTOWAKE_STATE": d / "autowake.json"}.items():
        monkeypatch.setattr(fleet, name, path)
    (d / "operator.json").write_text(json.dumps({"machine": "redmac", "persona": "operator"}))
    monkeypatch.setattr(fleet, "_this_machine", lambda: "redmac")
    monkeypatch.setattr(fleet, "_hosts", lambda: {"bluemac": {"ssh": "bluemac@bluemac"}})
    personas = {"sid-op": {"name": "operator"}, "sid-zest": {"name": "ZestFX"},
                "sid-v": {"name": "sketch2cnc"}}
    sids = {e["name"]: s for s, e in personas.items()}
    monkeypatch.setattr(fleet, "_personas", lambda: personas)
    monkeypatch.setattr(fleet, "_load_sessions", lambda: {s: {"state": "idle"} for s in personas})
    monkeypatch.setattr(fleet, "_resolve", lambda ref: sids.get(ref, ref))
    monkeypatch.setattr(fleet, "_route", lambda ref: (sids.get(ref, ref), None))
    monkeypatch.setattr(fleet, "_follow", lambda sid, *a, **k: [sid])
    monkeypatch.setattr(fleet, "_predecessors", lambda sid, succ=None: [])
    st = {"remote": [], "alerts": [], "wakes": [], "me": "sid-op"}
    monkeypatch.setattr(fleet, "_session_of_process", lambda *a, **k: (
        {"session_id": st["me"], "pid": 1, "via": "claude", "title": ""} if st["me"] else {}))

    def fake_remote(entry, args, timeout=30):
        st["remote"].append((entry["ssh"], list(args)))
        if args[0] == "pair-allow":
            return {"allowed": True}
        return {"delivered": "on next turn", "to": args[1], "wake": {"status": "woken"}}
    monkeypatch.setattr(fleet, "_remote", fake_remote)
    monkeypatch.setattr(fleet, "_alert_owner", lambda m, *a, **k: st["alerts"].append(m) or {})
    monkeypatch.setattr(fleet, "_auto_wake", lambda sid, reason="message", driven="":
                        st["wakes"].append((sid, driven)) or {"status": "woken"})
    monkeypatch.setattr(fastmcp.FastMCP, "run", lambda self, *a, **k: None)
    monkeypatch.delenv("FLEET_MCP_ONLY", raising=False)
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")  # the owner's name comes from settings
    monkeypatch.delenv("SSH_CONNECTION", raising=False)
    st["t"] = {t.name: t.fn for t in fleet.build_mcp()._tool_manager.list_tools()}
    st["d"] = d
    return st


def prompt(px, sid, text, monkeypatch):
    """The UserPromptSubmit hook, as Claude Code runs it (cmd_log reads the event on stdin)."""
    ev = {"hook_event_name": "UserPromptSubmit", "session_id": sid, "prompt": text,
          "cwd": "/x", "transcript_path": ""}
    monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps(ev)))
    monkeypatch.setattr(fleet, "_autowake_on_hook", lambda *a: None)
    monkeypatch.setattr(fleet, "_deliver_inbox", lambda sid, answer=False: None)
    fleet.cmd_log()


def send(px, n, target="ZestFX", machine=""):
    return [json.loads(px["t"]["message_session"](session_id=target, message=f"m{i}",
                                                  machine=machine)) for i in range(n)]


def sent_rows(px):
    p = px["d"] / "messages.jsonl"
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


# -- turn origin ---------------------------------------------------------------------------

def test_prompt_origin_tells_people_from_the_fleet():
    assert fleet._prompt_origin("tell ZestFX the board is on") == "human"
    assert fleet._prompt_origin("[fleet] You have 2 unread fleet inbox messages") == "fleet"
    assert fleet._prompt_origin("[fleet · from ZestFX (session ...)] go") == "fleet"
    assert fleet._prompt_origin("[operator review]\n...") == "fleet"
    assert fleet._prompt_origin("<task-notification>done</task-notification>") == "fleet"
    assert fleet._prompt_origin("[fleet · from voice] turn it on (voice mode: ...)") == "human"
    assert fleet._prompt_origin("[fleet · from dashboard] status?") == "human"
    assert fleet._prompt_origin("") == "unknown"


def test_hook_records_turn_origin_and_reply_hop(px, monkeypatch):
    prompt(px, "sid-op", "ask ZestFX to power the board", monkeypatch)
    assert fleet._turn_origin("sid-op") == "human"
    prompt(px, "sid-op", "[fleet] You have 1 unread fleet inbox message", monkeypatch)
    assert fleet._turn_origin("sid-op") == "fleet"
    # a fleet nudge delivering a message a person's turn sent: the one free "reply" turn
    (px["d"] / "inbox").mkdir()
    (px["d"] / "inbox" / "sid-zest.jsonl").write_text(json.dumps({"text": "x", "driven": "human",
                                                                   "ts": time.time()}) + "\n")
    prompt(px, "sid-zest", "[fleet] You have 1 unread fleet inbox message", monkeypatch)
    assert fleet._turn_origin("sid-zest") == "reply"
    # ... but not when that message is old (held or queued past the hop window, 2026-11-26)
    (px["d"] / "inbox" / "sid-zest.jsonl").write_text(json.dumps({"text": "x", "driven": "human",
                                                                   "ts": time.time() - 3600}) + "\n")
    prompt(px, "sid-zest", "[fleet] You have 1 unread fleet inbox message", monkeypatch)
    assert fleet._turn_origin("sid-zest") == "fleet"
    # between turns (Stop), or never seen: unknown
    with fleet.STATUS_LOG.open("a") as f:
        f.write(json.dumps({"event": "Stop", "session_id": "sid-op"}) + "\n")
    assert fleet._turn_origin("sid-op") == "unknown"
    assert fleet._turn_origin("sid-nobody") == "unknown"


def test_old_status_records_fall_back_to_the_hint(px):
    fleet.STATUS_LOG.write_text(json.dumps({"event": "UserPromptSubmit", "session_id": "sid-op",
                                            "hint": "hello ZestFX"}) + "\n")
    assert fleet._turn_origin("sid-op") == "human"


# -- what counts ---------------------------------------------------------------------------

def test_human_driven_sends_are_not_counted(px, monkeypatch):
    prompt(px, "sid-op", "keep relaying to ZestFX", monkeypatch)
    outs = send(px, 30)
    assert all("error" not in o for o in outs)
    rows = sent_rows(px)
    assert len(rows) == 30 and {r["driven"] for r in rows} == {"human"}
    assert fleet._pair_count("sid-op", "sid-zest", "")[0] == 0
    assert px["alerts"] == []


def test_fleet_driven_sends_count_and_stop_at_the_cap(px, monkeypatch):
    prompt(px, "sid-op", "[fleet] You have 1 unread fleet inbox message", monkeypatch)
    outs = send(px, 23)
    assert all("error" not in o for o in outs[:20])
    err = outs[20]["error"]
    assert err.startswith("pair limit: ") and "20 agent-driven messages" in err
    assert "Ask Casey; if he says they may keep talking, the operator can lift it " \
           "(pair_allow) for 2 hours (up to 12)" in err
    assert "a person started do not count" in err and outs[20]["limit_per_hour"] == 20
    assert len(px["alerts"]) == 1 and "pair limit" in px["alerts"][0]  # once per block
    assert "tell the operator to lift it" in px["alerts"][0]


def test_unknown_origin_counts(px):
    outs = send(px, 21)  # no hook record for the operator: fail safe
    assert "error" not in outs[19] and outs[20]["error"].startswith("pair limit")
    assert sent_rows(px)[0]["driven"] == "unknown"


def test_human_send_goes_through_when_fleet_sends_already_hit_the_cap(px, monkeypatch):
    prompt(px, "sid-op", "[fleet] nudge", monkeypatch)
    assert send(px, 21)[-1].get("error")
    prompt(px, "sid-op", "Casey: tell ZestFX to stop", monkeypatch)
    assert "error" not in send(px, 1)[0]


def test_every_send_stays_under_the_safety_ceiling(px, monkeypatch):
    (px["d"] / "policy.json").write_text(json.dumps({"pair_ceiling_per_hour": 25}))
    prompt(px, "sid-op", "relay this", monkeypatch)
    outs = send(px, 26)
    assert "error" not in outs[24] and outs[25]["error"].startswith("pair ceiling")


# -- the lift ------------------------------------------------------------------------------

def test_operator_lift_lets_a_fleet_driven_pair_keep_talking(px, monkeypatch):
    out = json.loads(px["t"]["pair_allow"](sender="operator", target="ZestFX"))
    assert out["allowed"] and out["hours"] == 2 and out["until_text"].endswith(("AM", "PM"))
    lifts = json.loads(px["t"]["pair_allow"]())["lifts"]
    assert {(r["from"], r["to"], r["machine"]) for r in lifts} == {
        ("operator", "ZestFX", "redmac"), ("ZestFX", "operator", "redmac")}
    prompt(px, "sid-op", "[fleet] nudge", monkeypatch)
    assert all("error" not in o for o in send(px, 25))
    px["me"] = "sid-zest"  # the reverse direction too
    prompt(px, "sid-zest", "[fleet] nudge", monkeypatch)
    assert all("error" not in o for o in send(px, 25, target="operator"))


def test_lift_to_another_mac_sets_the_reverse_there(px):
    out = json.loads(px["t"]["pair_allow"](sender="operator", target="ZestFX", machine="bluemac",
                                           hours=99))
    assert out["hours"] == 12 and out["reverse"] == {"set": True, "on": "bluemac"}
    ssh, args = px["remote"][-1]
    assert ssh == "bluemac@bluemac" and args[:8] == ["pair-allow", "ZestFX", "operator", "--machine",
                                                    "redmac", "--for", "12.0h", "--one-way"]
    assert json.loads(args[9])["operator"] is True  # carried: the operator, as established here
    assert [(r["from"], r["machine"]) for r in fleet._pair_lifts()] == [("operator", "bluemac")]


def test_lift_expires_and_clears(px, monkeypatch):
    json.loads(px["t"]["pair_allow"](sender="operator", target="*"))
    assert fleet._lift_for("sid-op", ("operator",), "sketch2cnc", "sid-v", "")
    real = time.time
    monkeypatch.setattr(fleet.time, "time", lambda: real() + 2 * 3600 + 5)
    assert fleet._pair_lifts() == [] and not fleet._lift_for("sid-op", ("operator",), "x", "x", "")
    monkeypatch.setattr(fleet.time, "time", real)
    px["t"]["pair_allow"](sender="operator", target="ZestFX")
    out = json.loads(px["t"]["pair_allow"](clear=True))
    assert out["cleared"] == 3 and fleet._pair_lifts() == []  # the "*" one, and both ways


def test_non_operator_is_refused_on_the_tool(px):
    px["me"] = "sid-zest"
    out = json.loads(px["t"]["pair_allow"](sender="ZestFX", target="operator"))
    assert out == {"error": fleet._pair_allow_refused()}
    assert "Ask Casey through the operator" in out["error"] and fleet._pair_lifts() == []
    px["me"] = ""  # no session established at all
    assert "error" in json.loads(px["t"]["pair_allow"](sender="x", target="y"))


def test_cli_terminal_may_lift_an_agent_shell_may_not(px, capsys):
    px["me"] = ""  # Casey at this Mac's terminal
    fleet.cmd_pair_allow(["ZestFX", "sketch2cnc", "--for", "90m"])
    out = json.loads(capsys.readouterr().out)
    assert out["allowed"] and out["hours"] == 1.5 and out["lifts"][0]["by"] == "Casey (terminal)"
    px["me"] = "sid-zest"  # an agent running it from its own shell
    with pytest.raises(SystemExit):
        fleet.cmd_pair_allow(["ZestFX", "operator"])
    assert json.loads(capsys.readouterr().out)["error"] == fleet._pair_allow_refused()
    fleet.cmd_pair_allow(["--list"])  # anyone may look
    assert len(json.loads(capsys.readouterr().out)["lifts"]) == 2


def test_lift_hours_parse_and_clamp():
    assert fleet._lift_hours("2h") == 2 and fleet._lift_hours("30m") == 0.5
    assert fleet._lift_hours(40) == 12 and fleet._lift_hours("") == 2
    assert fleet._lift_hours("soon") == 2 and fleet._lift_hours(0) == 2


# -- recipient side: the automatic wake ----------------------------------------------------

def test_human_driven_send_carries_its_flag_over_ssh(px, monkeypatch):
    prompt(px, "sid-op", "tell ZestFX the scope is on", monkeypatch)
    send(px, 1, machine="bluemac")
    args = px["remote"][-1][1]
    assert args[0] == "msg" and args[3] == "operator" and args[-2:] == ["--driven", "human"]
    prompt(px, "sid-op", "[fleet] nudge", monkeypatch)
    send(px, 1, machine="bluemac")
    assert "--driven" not in px["remote"][-1][1]  # what an older fleet always got


def test_local_human_send_is_marked_in_the_inbox_and_the_wake(px, monkeypatch):
    prompt(px, "sid-op", "tell ZestFX hi", monkeypatch)
    send(px, 1)
    row = json.loads((px["d"] / "inbox" / "sid-zest.jsonl").read_text())
    assert row["driven"] == "human" and px["wakes"][-1] == ("sid-zest", "human")


def test_msg_over_ssh_honors_driven_only_from_another_mac_s_fleet(px, monkeypatch, capsys):
    px["me"] = ""
    remote = {"trust": "remote", "session_id": "sid-op", "name": "operator", "machine": "redmac",
              "from_host": "redmac"}
    monkeypatch.setattr(fleet, "_arriving_sender", lambda label, carried="": dict(remote))
    fleet.cmd_msg(["ZestFX", "hi", "operator", "--wake", "--driven", "human"])
    assert px["wakes"][-1] == ("sid-zest", "human")
    monkeypatch.setattr(fleet, "_arriving_sender", lambda label, carried="": {
        "trust": "unverified", "claimed": "x", "machine": "redmac"})
    fleet.cmd_msg(["ZestFX", "hi", "x", "--wake", "--driven", "human"])
    rows = [json.loads(x) for x in (px["d"] / "inbox" / "sid-zest.jsonl").read_text().splitlines()]
    assert [r["driven"] for r in rows] == ["human", "unknown"]


def _cap_reached(rig, chain=0):
    now = time.time()
    (rig["d"] / "autowake.json").write_text(json.dumps(
        {"sid-v": {"wakes": [now - 600 - i for i in range(10)], "chain": chain}}))


def test_wake_limits_do_not_throttle_a_person_s_relay(rig):
    inbox(rig)
    _cap_reached(rig)
    assert fleet._auto_wake("sid-v")["status"] == "queued_rate_limited"
    r = fleet._auto_wake("sid-v", driven="human")
    assert r["status"] == "woken" and len(state(rig)["wakes"]) == 10  # not counted
    _cap_reached(rig, chain=8)
    (rig["d"] / "autowake.json").write_text(json.dumps({"sid-v": {"chain": 8}}))
    assert fleet._auto_wake("sid-v", driven="reply")["status"] == "woken"
    assert state(rig)["chain"] == 8


def test_a_free_wake_that_waits_for_the_turn_end_stays_free(rig):
    inbox(rig)
    _cap_reached(rig)
    rig["screen"] = "busy"
    assert fleet._auto_wake("sid-v", driven="human")["status"] == "queued_busy"
    assert state(rig)["pending_free"] is True
    rig["screen"] = "ready"
    assert fleet._auto_wake("sid-v", reason="turn ended")["status"] == "woken"
    assert "pending_free" not in state(rig)


def test_the_watcher_s_retry_of_a_free_wake_stays_free_and_safe(rig):
    inbox(rig)
    _cap_reached(rig)
    rig["screen"] = "busy"
    assert fleet._auto_wake("sid-v", driven="human")["status"] == "queued_busy"
    rig["screen"] = "typed"  # leftover text no longer holds it (F-021); the free wake stays free
    assert fleet._auto_wake("sid-v", reason="watch")["status"] == "woken"
    _cap_reached(rig)
    rig["screen"] = "busy"
    fleet._auto_wake("sid-v", driven="human")
    rig["screen"] = "ready"
    r = fleet._auto_wake("sid-v", reason="watch")
    assert r["status"] == "woken" and len(state(rig)["wakes"]) == 10  # not counted
    assert "pending_free" not in state(rig)
    _cap_reached(rig)  # a fleet-driven message the watcher retries stays rate limited
    assert fleet._auto_wake("sid-v", reason="watch")["status"] == "queued_rate_limited"


def test_a_lift_raises_the_recipient_s_wake_limits(rig, monkeypatch, tmp_path):
    monkeypatch.setattr(fleet, "PAIR_LIFTS", rig["d"] / "pair-allow.json")
    inbox(rig)
    _cap_reached(rig)
    fleet._save_pair_lifts([{"from": "ZestFX", "to": "sketch2cnc", "machine": "redmac",
                             "until": time.time() + 3600}])
    assert fleet._auto_wake("sid-v")["status"] == "woken"


# -- the answer hop (2026-11-26) -------------------------------------------------------------

def _answer(px, frm, ts, trust="verified"):
    (px["d"] / "inbox").mkdir(exist_ok=True)
    with (px["d"] / "inbox" / "sid-op.jsonl").open("a") as f:
        f.write(json.dumps({"ts": ts, "text": "answer", "driven": "reply",
                            "sender": {"trust": trust, "session_id": frm, "name": "x"}}) + "\n")


def _sent(px, frm, to, ts, driven="human"):
    with (px["d"] / "messages.jsonl").open("a") as f:
        f.write(json.dumps({"ts": ts, "sender_sid": frm, "target_sid": to, "kind": "message",
                            "driven": driven}) + "\n")


def _status(px):
    return [json.loads(x) for x in (px["d"] / "status.jsonl").read_text().splitlines()]


def test_answer_hop_first_fresh_answer_to_his_exchange(px, monkeypatch):
    now = time.time()
    # he asked the operator; it messaged ZestFX in his turn; ZestFX answers a minute later
    _sent(px, "sid-op", "sid-zest", now - 60)
    _answer(px, "sid-zest", now - 5)
    assert fleet._answer_hop("sid-op", now) is True
    prompt(px, "sid-op", "[fleet] You have 1 unread fleet inbox message", monkeypatch)
    assert _status(px)[-1].get("answers") is True
    # once per message he sent: a second answer (a broadcast's next reply) is not a hop
    _sent(px, "sid-op", "sid-v", now - 59)
    _answer(px, "sid-v", now - 1)
    assert fleet._answer_hop("sid-op", now) is False
    prompt(px, "sid-op", "[fleet] You have 1 unread fleet inbox message", monkeypatch)
    assert "answers" not in _status(px)[-1]


def test_answer_hop_refuses_late_driven_and_unverified(px):
    now = time.time()
    _sent(px, "sid-op", "sid-zest", now - 4 * 3600)  # his broadcast, hours ago
    _answer(px, "sid-zest", now - 2)                   # a late answer: not his exchange any more
    assert fleet._answer_hop("sid-op", now) is False
    (px["d"] / "inbox" / "sid-op.jsonl").unlink()
    _sent(px, "sid-op", "sid-v", now - 60, driven="fleet")  # sent in a fleet turn: not his
    _answer(px, "sid-v", now - 2)
    assert fleet._answer_hop("sid-op", now) is False
    (px["d"] / "inbox" / "sid-op.jsonl").unlink()
    _sent(px, "sid-op", "sid-x", now - 60)
    _answer(px, "sid-x", now - 2, trust="claimed")      # an unverified sender cannot take it
    assert fleet._answer_hop("sid-op", now) is False
    _answer(px, "sid-x", now - 3600)                    # an answer itself an hour old: no
    assert fleet._answer_hop("sid-op", now) is False
    assert fleet._answer_hop("", now) is False


def test_answer_hop_tags_the_delivered_context(px, monkeypatch, capsys):
    now = time.time()
    _answer(px, "sid-zest", now)
    monkeypatch.setattr(fleet, "_operator_relay", lambda: "off")
    fleet._deliver_inbox("sid-op", answer=True)
    out = json.loads(capsys.readouterr().out)["hookSpecificOutput"]["additionalContext"]
    assert out.startswith(fleet.ANSWER_TAG + " ") and "[fleet inbox]" in out
    _answer(px, "sid-zest", now)
    fleet._deliver_inbox("sid-op")
    out = json.loads(capsys.readouterr().out)["hookSpecificOutput"]["additionalContext"]
    assert fleet.ANSWER_TAG not in out
