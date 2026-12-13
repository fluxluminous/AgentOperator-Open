"""Spoken attention requests (L-125): the pure rules in attention.py and the fleet glue in
ask_owner (headline, urgent and its guard), the operator's hook note and `fleet.py attention`.

Why (the owner, 2026-12-03): [the owner's words, omitted]

Every test runs on temp files with fake wakes and a fake alert."""
import io
import json
import sys

import pytest

import attention as at
import fleet

T0 = 1_800_000_000.0
ME = {"trust": "verified", "session_id": "s1", "name": "CoinBot", "machine": "redmac"}
HB = {"trust": "verified", "session_id": "s2", "name": "FitBot", "machine": "redmac"}


# ---------------------------------------------------------------- the pure rules

def rec(rid, agent="FitBot", sid="s2", **kw):
    r = {"id": rid, "sid": sid, "agent": agent, "source": "ask_owner", "kind": "question",
         "created": T0, "verified_at": T0, "state": "open", "checked": ["memory"],
         "attention": "routine", "headline": "", "priority": 1}
    r.update(kw)
    return r


def test_headline_is_cleaned_and_cut():
    assert at.clean_headline("About the photo notes auto-send.") == ("the photo notes auto-send", "")
    h, note = at.clean_headline("one two three four five six seven eight nine ten")
    assert h == "one two three four five six seven eight" and "8 words" in note
    assert at.clean_headline("  ") == ("", "")


def test_untrusted_words_are_plain_and_capped():
    # an agent's headline and reason are spoken and shown: no markup, links or tags, and one
    # long "word" cannot get past the word cap
    h, _ = at.clean_headline("**the** [order](https://x.example) `qty` <b>now</b>")
    assert h == "the order qty now"
    assert len(at.clean_headline("x" * 5000)[0]) <= at.HEADLINE_MAX
    assert at.check_urgent("the *order* closes at 5 PM https://x.example")[0] == "the order closes at 5 PM"
    it = at.item(rec("A-9", headline="# big " + "y" * 500, urgent_why="_soon_ " + "z" * 500))
    assert "#" not in it["headline"] and len(it["headline"]) <= at.HEADLINE_MAX
    assert "_" not in it["why"] and len(it["why"]) <= at.URGENT_MAX


@pytest.mark.parametrize("text,ok", [
    ("the supplier order closes at 5 PM", True),
    ("the courier comes before noon", True),
    ("the quote expires tomorrow", True),
    ("this is really very important", False),   # no time: not urgent
    ("asap", False),                            # too short, and no time
    ("x " * 80 + "5 PM", False),                # too long
])
def test_urgent_needs_a_time(text, ok):
    why, err = at.check_urgent(text)
    assert bool(why) is ok and bool(err) is (not ok)


def test_decide_budget_per_agent_per_day():
    ledger = {"asks": {"A-1": rec("A-1", agent="CoinBot", attention="urgent"),
                       "A-2": rec("A-2", agent="coinbot", attention="urgent", created=T0 - 3600),
                       "A-3": rec("A-3", agent="CoinBot", attention="urgent", created=T0 - 90000)}}
    a = at.decide("the order closes at 5 PM", "the order", ledger, "coinbot", T0)
    assert a["attention"] == "routine" and "limit is 2" in a["note"]
    b = at.decide("the order closes at 5 PM", "the order", ledger, "fitbot", T0)
    assert b["attention"] == "urgent" and b["urgent_why"] == "the order closes at 5 PM" and not b["note"]
    c = at.decide("this is very important", "", {}, "x", T0)
    assert c["attention"] == "routine" and "no time" in c["note"]
    assert at.decide("", "", {}, "x", T0) == {"attention": "routine", "headline": "", "urgent_why": "",
                                               "note": ""}


def test_lines():
    u = at.item(rec("A-1", agent="CoinBot", attention="urgent", headline="the order quantity",
                    urgent_why="the order closes at 5 PM"))
    assert at.urgent_line(u) == ("Urgent: CoinBot would like to talk about the order quantity. "
                                 "The order closes at 5 PM.")
    assert at.urgent_line(u, repeat=True).startswith("Still urgent: CoinBot")
    hb = at.item(rec("A-2", agent="Sketch2CNC", kind="hard_block", source="hard_block"))
    assert at.urgent_line(hb) == "Urgent: Sketch2CNC is blocked and needs you."
    one = at.item(rec("A-3", headline="the daily check-in"))
    assert at.routine_line([one]) == "FitBot would like to talk about the daily check-in."
    assert at.routine_line([at.item(rec("A-4"))]) == "FitBot would like to talk."
    two = at.item(rec("A-5", headline="sleep"))
    assert at.routine_line([one, two]) == "FitBot would like to talk about two things."
    biz = at.item(rec("A-6", agent="DeskBot", sid="s3"))
    assert at.routine_line([one, biz]) == "FitBot and DeskBot would like to talk."
    many = [at.item(rec(f"B-{i}", agent=n, sid=n)) for i, n in enumerate(["A", "B", "C", "D"])]
    assert at.routine_line(many[:3]) == "A, B and C would like to talk."
    assert at.routine_line(many) == "A, B and two others would like to talk."
    assert at.line([u], [one]).startswith("Urgent: CoinBot") and at.line([u], [one]).endswith(
        "FitBot would like to talk about the daily check-in.")


def test_routine_once_never_repeated_and_folded_per_agent():
    rows = [rec("A-1", headline="the daily check-in")]
    st = {}
    out = at.take(rows, st, T0, routine_ok=True)
    assert out["line"] == "FitBot would like to talk about the daily check-in."
    assert at.take(rows, st, T0 + 7200, routine_ok=True)["line"] == ""  # never again
    # a new check-in from the same agent within 3 hours: folded away for good, never said
    rows2 = rows + [rec("A-2", headline="the evening check-in", created=T0 + 3600)]
    out = at.take(rows2, st, T0 + 3600, routine_ok=True)
    assert out["line"] == "" and [i["id"] for i in out["folded"]] == ["A-2"]
    assert at.take(rows2, st, T0 + 5 * 3600, routine_ok=True)["line"] == ""
    # after the gap, a new one is said once
    rows3 = rows2 + [rec("A-3", headline="tomorrow's plan", created=T0 + 4 * 3600)]
    assert at.take(rows3, st, T0 + 4 * 3600, routine_ok=True)["line"] == \
        "FitBot would like to talk about tomorrow's plan."


def test_routine_waits_for_a_pause_and_quiet_hours():
    rows = [rec("A-1")]
    st = {}
    assert at.take(rows, st, T0, routine_ok=False)["line"] == ""
    assert at.take(rows, st, T0, quiet=True, routine_ok=True)["line"] == ""
    assert at.take(rows, st, T0, routine_ok=True)["line"] == "FitBot would like to talk."


def test_urgent_repeats_at_a_capped_rhythm():
    rows = [rec("A-1", agent="CoinBot", sid="s1", attention="urgent", headline="the order",
                urgent_why="it closes at 5 PM")]
    st = {}
    said = []
    for m in range(0, 120):
        out = at.take(rows, st, T0 + m * 60, routine_ok=False)
        if out["line"]:
            said.append((m, out["line"].split(":")[0]))
    assert said == [(0, "Urgent"), (10, "Still urgent"), (20, "Still urgent")]
    # first saying at any hour; repeats never in quiet hours
    st2 = {}
    assert at.take(rows, st2, T0, quiet=True)["line"]
    assert at.take(rows, st2, T0 + 900, quiet=True)["line"] == ""
    assert at.take(rows, st2, T0 + 900)["line"].startswith("Still urgent")


def test_dismissed_or_opened_stops_it():
    rows = [rec("A-1", attention="urgent", urgent_why="it closes at 5 PM")]
    st = {}
    assert at.take(rows, st, T0)["line"]
    assert at.close(st, "A-1", "dismissed", T0 + 60)
    assert at.take(rows, st, T0 + 3600)["line"] == ""
    assert not at.close(st, "A-1", "bogus", T0)
    # the session on screen: not said, and counts as opened
    st2 = {}
    out = at.take(rows, st2, T0, here="s2")
    assert out["line"] == "" and st2["items"]["A-1"]["done"] == "opened"


def test_only_ledger_asks_from_ask_owner_and_hard_blocks_are_announced():
    detected = rec("A-1", source="detected")
    selfclear = rec("A-2", source="self_clear", kind="approval")
    verified = rec("A-3", source="detected", registered="ask_owner")
    hard = rec("A-4", source="hard_block", kind="hard_block")
    ids = [i["id"] for i in at.pending([detected, selfclear, verified, hard], {}, T0)]
    assert ids == ["A-3", "A-4"]


def test_prune_forgets_old_state_only():
    st = {"items": {"A-1": {"said": [T0]}, "A-2": {"said": [T0 - 3 * 86400]}},
          "agents": {"x": T0 - 3 * 86400, "y": T0}}
    assert at.prune(st, ["A-9"], T0) == ["A-2"]
    assert set(st["items"]) == {"A-1"} and set(st["agents"]) == {"y"}
    at.prune(st, ["A-1"], T0 + 10 * 86400)
    assert "A-1" in st["items"]


def test_cfg_tolerates_garbage():
    c = at.cfg({"urgent_per_day": "x", "urgent_repeat_min": ["a"], "routine_agent_gap_h": 1})
    assert c["urgent_per_day"] == 2 and c["urgent_repeat_min"] == [10.0, 10.0]
    assert c["routine_agent_gap_h"] == 1.0


# ---------------------------------------------------------------- the fleet glue

@pytest.fixture
def L(tmp_path, monkeypatch):
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "INBOX_DIR", tmp_path / "inbox")
    monkeypatch.setattr(fleet, "MESSAGES_LOG", tmp_path / "messages.jsonl")
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {"machine": "redmac", "persona": "operator"})
    monkeypatch.setattr(fleet, "_this_machine", lambda: "redmac")
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "OP")
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: True)
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    monkeypatch.setenv("FLEET_CLARIFY_FILTER", "off")  # pass-1 behaviour; the filter: test_clarify_filter.py
    monkeypatch.setattr(fleet, "_auto_wake", lambda sid, reason="", driven="": {"status": "woken"})

    class O:
        pass
    o = O()
    o.alerts = []
    monkeypatch.setattr(fleet, "_alert_owner", lambda msg, urgent=False, sid="", priority=None, **kw: (
        o.alerts.append((msg, priority, kw.get("source"))) or {"alerted": True}))
    o.ledger = lambda: json.loads((tmp_path / "asks.json").read_text())["asks"]
    o.tmp = tmp_path

    def ask(text, who=ME, now=T0, **kw):
        return fleet._ask_owner_local(dict(who), text, ["memory"], now=now, **kw)
    o.ask = ask
    return o


def test_ask_owner_takes_a_headline_and_an_urgent_reason(L):
    out = L.ask("How many boards should the supplier order be?", headline="the order quantity",
                urgent="the supplier order closes at 5 PM")
    assert out["ok"] and out["announced_as"] == "urgent" and "announcement_note" not in out
    r = L.ledger()[out["id"]]
    assert r["attention"] == "urgent" and r["priority"] == 3 and r["headline"] == "the order quantity"
    assert r["urgent_why"] == "the supplier order closes at 5 PM"
    assert L.alerts == [("Urgent: CoinBot would like to talk about the order quantity. The "
                         "supplier order closes at 5 PM.", 2, "s1")]


def test_ask_owner_without_urgent_is_routine_and_never_alerts(L):
    out = L.ask("Shall we do the daily check-in now?", who=HB, headline="the daily check-in")
    assert out["announced_as"] == "routine" and L.alerts == []
    r = L.ledger()[out["id"]]
    assert r["attention"] == "routine" and r["priority"] == 1
    # priority 3 alone is not urgent for the voice
    out = L.ask("Should I also log the walk from this morning?", who=HB, priority=3)
    assert out["announced_as"] == "routine"


def test_the_guard_downgrades_and_says_why(L):
    out = L.ask("Should I order the red ones or the blue ones today?", urgent="this is very important")
    assert out["announced_as"] == "routine" and "no time" in out["announcement_note"]
    assert L.ledger()[out["id"]]["priority"] == 1 and L.alerts == []
    for i, q in enumerate(["Should I order the 2 mm acrylic for the lamp bases?",
                           "Should the courier take the 4 crates or wait for the fifth one?"]):
        assert L.ask(q, urgent=f"the order closes at {5 + i} PM", now=T0 + i)["announced_as"] == "urgent"
    third = L.ask("Should the invoice for the lamp bases go out under the new rate?",
                  urgent="the invoice run closes at 6 PM", now=T0 + 10)
    assert third["announced_as"] == "routine" and "limit is 2" in third["announcement_note"]
    assert len(L.alerts) == 2


def test_operator_hook_names_a_recent_announcement(L, capsys, monkeypatch):
    out = L.ask("Shall we do the daily check-in now?", who=HB, headline="the daily check-in")
    (L.tmp / "attention.json").write_text(json.dumps({"items": {out["id"]: {
        "said": [T0 + 60], "line": "FitBot would like to talk about the daily check-in."}}}))
    monkeypatch.setattr(fleet.time, "time", lambda: T0 + 120)
    old = sys.stdin
    sys.stdin = io.StringIO(json.dumps({"hook_event_name": "UserPromptSubmit", "prompt": "yes"}))
    try:
        fleet.cmd_operator_next([])
    finally:
        sys.stdin = old
    ctx = json.loads(capsys.readouterr().out)["hookSpecificOutput"]["additionalContext"]
    assert 'The voice app told him at' in ctx and "FitBot would like to talk" in ctx
    assert "hand_to that agent" in ctx


def test_cli_fake_is_refused_without_the_switch(L, monkeypatch):
    monkeypatch.delenv(fleet.ATTENTION_FAKE_ENV, raising=False)
    with pytest.raises(SystemExit) as e:
        fleet.cmd_attention(["fake", "urgent"])
    assert "refused" in str(e.value)


def test_cli_fake_is_refused_on_the_live_fleet_folder(L, monkeypatch):
    # the switch alone is not enough: an agent could set it itself and get an urgent line
    # spoken past the guard, so the live folder is always refused
    import pwd
    import os
    monkeypatch.setenv(fleet.ATTENTION_FAKE_ENV, "1")
    live = fleet.Path(pwd.getpwuid(os.getuid()).pw_dir) / ".agentoperator" / "fleet"
    monkeypatch.setattr(fleet, "FLEET_DIR", live)
    monkeypatch.setattr(fleet, "_asks_edit", lambda m: pytest.fail("wrote the live ledger"))
    with pytest.raises(SystemExit) as e:
        fleet.cmd_attention(["fake", "urgent"])
    assert "live fleet folder" in str(e.value)


def test_cli_fake_then_preview(L, monkeypatch, capsys):
    monkeypatch.setenv(fleet.ATTENTION_FAKE_ENV, "1")
    fleet.cmd_attention(["fake", "routine", "FitBot", "the daily check-in"])
    fleet.cmd_attention(["fake", "urgent", "CoinBot", "the order"])
    capsys.readouterr()
    fleet.cmd_attention(["--json"])
    out = json.loads(capsys.readouterr().out)
    assert [i["tier"] for i in out["items"]] == ["urgent", "routine"]
    assert out["would_say_in_a_pause"] == ("Urgent: CoinBot would like to talk about the order. "
                                           "The test ends in 5 minutes. FitBot would like to "
                                           "talk about the daily check-in.")
    assert not (L.tmp / "attention.json").exists()  # the preview never writes
