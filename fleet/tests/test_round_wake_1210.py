"""A Lightning round prepare reaches an agent the loop guard had stopped (Dec 10, 2026, 3:34 PM).

PromoBot (on goldmac) held the only counted loop. Every prepare message since 10:08 AM sat unread in its
inbox: its automatic-wake chain was at 8 (the agent-to-agent loop guard), and the owner's own 10:07 AM
voice message did not reset it because a long text typed into a pane arrives as
"<pasted_content ...>", which read as the fleet. Fixed here:
- a pasted prompt is classified by its words (_prompt_origin), so his long messages reset the chain;
- the round's prepare (driven "round") is not held by the chain and adds nothing to it; the hourly
  cap still holds it; a deferral keeps the exemption (pending_round);
- _round_prepare reports the agents another Mac could not wake ("unwoken"), for the voice bridge.
Fakes only (the autowake rig of test_autowake.py): no session, pane, inbox or ssh is touched.
"""
import json
import threading
import time

import fleet
from test_autowake import inbox, rig, state  # noqa: F401  (rig is a fixture)

PASTED = ("\n\n<pasted_content id=\"f629\">\nWe don't have it booked yet. We just received tracking. "
          "If you look at my message from Hugo, you can get access to the tracking.\n</pasted_content>")


# ------------------------------------------------------------------ his long words are his

def test_a_pasted_prompt_is_read_by_its_words():
    assert fleet._prompt_origin(PASTED) == "human"
    # the hook's 80-character hint cuts the closing tag off
    assert fleet._prompt_origin(PASTED[:80]) == "human"
    assert fleet._prompt_origin('<pasted_content id="a">[fleet] You have 3 unread</pasted_content>') == "fleet"
    assert fleet._prompt_origin('<pasted_content id="b">[operator review] long relay</pasted_content>') == "fleet"
    assert fleet._prompt_origin('<pasted_content id="c">[fleet · from voice] his words</pasted_content>') == "human"
    assert fleet._prompt_origin('<pasted_content id="d"></pasted_content>') == "unknown"
    # Claude Code's own notices are still the fleet's
    assert fleet._prompt_origin("<task-notification>\n<task-id>a5</task-id>") == "fleet"


def test_his_pasted_message_resets_the_loop_guard(rig):  # noqa: F811
    (rig["d"] / "policy.json").write_text(json.dumps({"auto_wake_chain_max": 2}))
    for _ in range(2):
        inbox(rig)
        assert fleet._auto_wake("sid-v")["status"] == "woken"
        fleet._autowake_edit(lambda d: d["sid-v"].__setitem__("wakes", [time.time() - 60]))
        fleet._autowake_on_hook("UserPromptSubmit", "sid-v", "[fleet] You have 1 unread")
    inbox(rig)
    assert fleet._auto_wake("sid-v")["status"] == "queued_rate_limited"
    fleet._autowake_on_hook("UserPromptSubmit", "sid-v", PASTED)  # his long voice message
    assert state(rig)["chain"] == 0
    assert fleet._auto_wake("sid-v")["status"] == "woken"


# ------------------------------------------------------------------ the round's prepare passes the guard

def _chain_at_max(rig, n=8):
    (rig["d"] / "policy.json").write_text(json.dumps({"auto_wake_chain_max": n}))
    fleet._autowake_edit(lambda d: d.__setitem__("sid-v", {"chain": n, "wakes": []}))


def test_round_prepare_is_not_held_by_the_chain_and_does_not_grow_it(rig):  # noqa: F811
    _chain_at_max(rig)
    inbox(rig)
    assert fleet._auto_wake("sid-v")["status"] == "queued_rate_limited"  # an agent's send: still held
    r = fleet._auto_wake("sid-v", driven=fleet.ROUND_DRIVEN)
    assert r == {"status": "woken"}
    s = state(rig)
    assert s["chain"] == 8 and len(s["wakes"]) == 1 and s["last"].get("round") is True


def test_round_prepare_still_counts_against_the_hourly_cap(rig):  # noqa: F811
    (rig["d"] / "policy.json").write_text(json.dumps({"auto_wake_per_hour": 2}))
    now = time.time()
    fleet._autowake_edit(lambda d: d.__setitem__("sid-v", {"wakes": [now - 900, now - 600]}))
    inbox(rig)
    r = fleet._auto_wake("sid-v", driven=fleet.ROUND_DRIVEN)
    assert r["status"] == "queued_rate_limited" and "limit 2" in r["why"] and rig["typed"] == []


def test_a_deferred_round_wake_keeps_its_exemption(rig):  # noqa: F811
    _chain_at_max(rig)
    rig["screen"] = "busy"
    inbox(rig)
    r = fleet._auto_wake("sid-v", driven=fleet.ROUND_DRIVEN)
    assert r["status"] == "queued_busy" and state(rig)["pending_round"] is True
    rig["screen"] = "ready"
    assert fleet._auto_wake("sid-v", reason="turn ended")["status"] == "woken"
    assert "pending_round" not in state(rig) and state(rig)["chain"] == 8


def test_autowake_cli_passes_only_the_round(rig, monkeypatch):  # noqa: F811
    calls = []
    monkeypatch.setattr(fleet, "_auto_wake", lambda sid, reason="message", driven="": calls.append((sid, reason, driven)) or {"status": "woken"})
    monkeypatch.setattr(fleet.time, "sleep", lambda s: None)
    fleet.cmd_autowake(["sketch2cnc", "--after", "2", "--driven", "round"])
    fleet.cmd_autowake(["sketch2cnc", "--after", "2", "--driven", "human"])  # never taken from the CLI
    assert calls == [("sid-v", "turn ended", "round"), ("sid-v", "turn ended", "")]


# ------------------------------------------------------------------ the send says it is the round's

def test_loops_tell_marks_a_round_prepare_on_another_mac(monkeypatch):
    sent = []
    monkeypatch.setattr(fleet, "_this_machine", lambda: "redmac")
    monkeypatch.setattr(fleet, "_where", lambda agent: ("goldmac", ""))
    monkeypatch.setattr(fleet, "_hosts", lambda: {"goldmac": {"ssh": "lee@goldmac"}})
    answer = {"delivered": "on next turn", "wake": {"status": "queued_rate_limited", "why": "8 automatic wakes"}}
    monkeypatch.setattr(fleet, "_remote", lambda entry, args, t: sent.append(args) or answer)
    t = fleet._loops_tell("PromoBot", "goldmac", "prepare", True, "round-prepare")
    t.join(5)
    assert sent[0][-2:] == ["--driven", "round"] and t.result == answer
    t2 = fleet._loops_tell("PromoBot", "goldmac", "nudge", True, "loop-gate")
    t2.join(5)
    assert "--driven" not in sent[1]


def test_round_prepare_reports_the_agents_another_mac_could_not_wake(monkeypatch):
    logged = []
    monkeypatch.setattr(fleet, "_loop_gate_log", logged.append)
    monkeypatch.setattr(fleet, "_loops_cfg", lambda: {"refresh_wake": True})
    answers = {"PromoBot": {"wake": {"status": "queued_rate_limited", "why": "8 automatic wakes in a row"}},
               "CoinBot": {"wake": {"status": "queued_busy", "why": "mid-turn"}},
               "DeskBot": {"wake": {"status": "woken"}}}

    def tell(agent, machine, text, wake, kind):
        t = threading.Thread(target=lambda: None)
        t.result = answers[agent]
        t.start()
        return t
    targets = [{"agent": a, "machine": "goldmac", "loops": [{"id": "L-1"}]} for a in answers]
    res = fleet._round_prepare(targets, "r7", tell=tell, owner="Casey")
    assert res["asked"] == ["PromoBot", "CoinBot", "DeskBot"]
    assert res["unwoken"] == {"PromoBot": {"status": "queued_rate_limited", "why": "8 automatic wakes in a row"}}
    assert [r["event"] for r in logged].count("round-prepare-unwoken") == 1
    assert fleet.round_wake_refused(None) == {} and fleet.round_wake_refused({"error": "ssh"}) == {}
