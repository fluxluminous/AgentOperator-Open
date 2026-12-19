"""GTD pass 2 (Dec 8, 2026): the clarify filter, the three-line quick ask, ask_bounce, the quick
answer's closing line, follow-up logging, and the someday link between the ask ledger and loops.

Spec items 3, 7 and 9 (~/code/TempBot/.agent/handoff/gtd-spec-for-operatorlab.md, every
decision Casey's).
Every test runs on temp files with fake wakes and a recorder for agent messages; nothing reaches
a session, a phone or another Mac."""
import json

import pytest

import asks
import closedby
import fleet
import loopfeed

T0 = 1_800_000_000.0
ASK = "Should I send both unpaid clients a payment reminder today?"
ME = {"trust": "verified", "session_id": "s1", "name": "CoinBot", "machine": "redmac"}
OPERATOR = {"trust": "verified", "session_id": "OP", "name": "operator", "machine": "redmac"}
QUICK = dict(context="voice", shape="quick", did="Checked the December invoices; two are unpaid",
             proposes="Send both a reminder today")


@pytest.fixture
def L(tmp_path, monkeypatch):
    monkeypatch.delenv("FLEET_CLARIFY_FILTER", raising=False)
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "INBOX_DIR", tmp_path / "inbox")
    monkeypatch.setattr(fleet, "MESSAGES_LOG", tmp_path / "messages.jsonl")
    monkeypatch.setattr(fleet, "LOOP_NOTE_LOCKS", tmp_path / "locks")
    monkeypatch.setattr(fleet, "CLOSED_BY_AGENTS", tmp_path / closedby.FILE)
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {"machine": "redmac", "persona": "operator"})
    monkeypatch.setattr(fleet, "_this_machine", lambda: "redmac")
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "OP")
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: True)
    monkeypatch.setattr(fleet, "_ble_hub", lambda: (None, None))

    class O:
        pass
    o = O()
    o.cfg = {}
    monkeypatch.setattr(fleet, "_fleet_config", lambda: o.cfg)
    o.tmp, o.told = tmp_path, []
    monkeypatch.setattr(fleet, "_auto_wake", lambda sid, reason="", driven="": {"status": "woken"})
    monkeypatch.setattr(fleet, "_asks_tell_agent", lambda sid, machine, text, wake: (
        o.told.append((sid, machine, text, wake))))
    monkeypatch.setattr(fleet, "_sender_is_operator",
                        lambda s, mode="local": (s or {}).get("session_id") == "OP")

    def inbox():
        p = tmp_path / "inbox" / "OP.jsonl"
        return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []
    o.inbox = inbox
    o.ledger = lambda: json.loads((tmp_path / "asks.json").read_text())["asks"]
    o.listed = lambda: closedby.read(tmp_path / closedby.FILE)
    o.log = lambda: [json.loads(x) for x in (tmp_path / "asks.jsonl").read_text().splitlines()]

    def ask(text=ASK, who=ME, now=T0, checked=("memory", "OPEN_LOOPS.md"), **kw):
        return fleet._ask_owner_local(dict(who), text, list(checked), now=now, **kw)
    o.ask = ask

    def answer(rid, words, state="answered", now=T0 + 300, grade="confirmed"):
        return fleet._owner_answered_local(dict(OPERATOR), rid, words, state, "", now=now,
                                           check={"status": grade})
    o.answer = answer
    return o


def _no_dash(t):
    assert "—" not in t and "–" not in t


# ---------------------------------------------------------------- A: the mechanical checks

def test_a_complete_quick_ask_goes_through_with_its_three_lines(L):
    out = L.ask(**QUICK, loop_id="L-3")
    assert out["ok"] and out["recorded"] and out["delivered"] and out["id"] == "A-1"
    rec = L.ledger()["A-1"]
    assert rec["state"] == "open" and rec["did"] == QUICK["did"] and rec["proposes"] == QUICK["proposes"]
    text = L.inbox()[0]["text"]
    assert f"Did: {QUICK['did']}." in text and f"Proposes: {QUICK['proposes']}." in text
    assert "ask_bounce" in text
    assert L.listed() == [] and "unclarified" not in out and "would_bounce" not in out
    assert [r["id"] for r in fleet._owner_asks_local(now=T0 + 60)["asks"]] == ["A-1"]


def test_complete_asks_behave_exactly_as_with_the_filter_off(L, monkeypatch):
    def run(mode):
        for p in L.tmp.glob("asks*"):
            p.unlink()
        (L.tmp / "inbox").mkdir(exist_ok=True)
        (L.tmp / "inbox" / "OP.jsonl").write_text("")
        monkeypatch.setenv("FLEET_CLARIFY_FILTER", mode)
        outs = [L.ask(**QUICK, loop_id="L-3"),
                L.ask("Which supplier should we use for the walnut frames this month?",
                      context="desk", shape="conversation", did="Three quotes, each with trade-offs",
                      now=T0 + 10),
                L.ask(ASK, now=T0 + 20, **QUICK)]  # a fresh repeat: refused as open either way
        return outs, L.ledger(), [r["text"] for r in L.inbox()]
    on, off = run("on"), run("off")
    assert on == off
    assert on[0][2]["refused"] == "open" and L.listed() == []


def test_no_context_is_sent_back_with_a_teaching_refusal_and_kept(L):
    out = L.ask(shape="quick", did="Checked invoices", proposes="Send reminders", loop_id="L-3")
    assert out["ok"] is False and out["refused"] == "not_ready" and out["bounced"]
    assert out["missing"] == ["context"] and out["ask"] == ASK and out["id"] == "A-1"
    why = out["why"]
    assert "context is missing" in why and 'context="voice"' in why
    assert "not shown to him" in why and "call ask_owner again" in why.lower()
    _no_dash(why)
    assert L.inbox() == []  # never reached the operator
    rec = L.ledger()["A-1"]
    assert rec["state"] == "bounced" and rec["bounced"]["missing"] == ["context"]
    assert rec["text"] == ASK and rec["loop_id"] == "L-3"  # the question is kept
    assert fleet._owner_asks_local(now=T0 + 1)["asks"] == []
    row = L.listed()[0]
    assert (row["kind"], row["bounce"], row["ask_id"], row["loop_id"], row["by"]) == \
        ("bounce", "incomplete", "A-1", "L-3", "fleet")
    assert row["missing"] == ["context"] and row["agent"] == "CoinBot"
    assert any(e["event"] == "bounced" for e in L.log())


def test_no_shape_and_an_unknown_context_are_named_with_examples(L):
    out = L.ask(context="garage")
    assert out["missing"] == ["context", "shape"]
    assert "context 'garage' is not one the fleet knows" in out["why"]
    assert "shape is missing" in out["why"] and 'shape="quick"' in out["why"]
    out = L.ask(context="voice", shape="maybe", now=T0 + 5)
    assert out["missing"] == ["shape"] and "shape 'maybe' is not one" in out["why"]
    _no_dash(out["why"])


def test_a_quick_ask_needs_did_and_proposes(L):
    out = L.ask(context="voice", shape="quick")
    assert out["missing"] == ["did", "proposes"]
    assert "three parts" in out["why"] and "did=" in out["why"] and "proposes=" in out["why"]
    out = L.ask(context="voice", shape="quick", did="Checked invoices", now=T0 + 5)
    assert out["missing"] == ["proposes"]
    out = L.ask(context="voice", shape="answer", did="Checked invoices", proposes="Send them",
                now=T0 + 6)  # "answer" reads as quick
    assert out["ok"] and L.ledger()[out["id"]]["shape"] == "quick"


def test_a_conversation_needs_one_line_on_why_in_did(L):
    out = L.ask(context="desk", shape="conversation")
    assert out["missing"] == ["did"] and "back-and-forth" in out["why"]
    out = L.ask(context="desk", shape="conversation", did="Three options to weigh", now=T0 + 5)
    assert out["ok"] and out["recorded"]


def test_a_bounced_ask_sent_again_complete_goes_straight_through(L):
    assert L.ask()["refused"] == "not_ready"
    out = L.ask(now=T0 + 30, **QUICK)
    assert out["ok"] and out["id"] == "A-2"
    assert L.ledger()["A-1"]["state"] == "bounced" and L.ledger()["A-2"]["state"] == "open"


def test_urgent_and_priority_3_are_never_held_back_but_logged_unclarified(L):
    out = L.ask(priority=3)
    assert out["ok"] and out["recorded"] and out["unclarified"] == ["context", "shape"]
    assert "passed on because it is urgent" in out["clarify_note"]
    out = L.ask("The supplier order for the frames closes at 5 PM; order the walnut ones now?",
                urgent="the supplier order closes at 5 PM", now=T0 + 10)
    assert out["ok"] and out["unclarified"] == ["context", "shape"]
    kinds = [(r["kind"], r["ask_id"]) for r in L.listed()]
    assert kinds == [("unclarified", "A-1"), ("unclarified", "A-2")]
    assert len(L.inbox()) == 2


def test_hard_blocks_never_pass_through_the_filter(L, monkeypatch):
    # blocked_on_owner records its ask through the heartbeat mirror, not ask_owner: untouched
    calls = []
    monkeypatch.setattr(fleet, "_clarify_mode", lambda: calls.append(1) or "on")
    view = {"s9": {"name": "2DBot", "machine": "redmac", "hard_block":
                   {"ask": "Plug in the printer at the shop", "since_ts": T0}}}
    fleet._asks_pass(view, set(), now=T0)
    rec = next(iter(L.ledger().values()))
    assert rec["source"] == "hard_block" and rec["state"] == "open" and calls == []


def test_the_setting_log_only_and_off(L):
    L.cfg = {"clarify_filter": "log"}
    out = L.ask()
    assert out["ok"] and out["recorded"] and out["would_bounce"] == ["context", "shape"]
    assert "log mode" in out["clarify_note"] and L.listed() == []
    assert any(e["event"] == "would_bounce" for e in L.log())
    L.cfg = {"clarify_filter": "off"}
    out = L.ask("Which walnut frame should I order for the gallery piece?", now=T0 + 10)
    assert out["ok"] and "would_bounce" not in out and "unclarified" not in out
    L.cfg = {"clarify_filter": False}
    assert fleet._clarify_mode() == "off"
    L.cfg = {"clarify_filter": "garbage"}
    assert fleet._clarify_mode() == "on"
    L.cfg = {}
    assert fleet._clarify_mode() == "on"  # default on, as Casey asked


def test_an_already_answered_repeat_is_still_refused_and_now_listed(L):
    out = L.ask(**QUICK)
    L.answer(out["id"], "Yes, send them both.")
    out = L.ask(now=T0 + 600, **QUICK)
    assert out["ok"] is False and out["refused"] == "answered"
    row = next(r for r in L.listed() if r["kind"] == "bounce")
    assert (row["kind"], row["bounce"], row["ask_id"], row["verdict"]) == \
        ("bounce", "answered", "A-1", "answered")
    # the same session asked again within 30 minutes of his quick answer: logged as well
    assert [r["kind"] for r in L.listed()] == ["bounce", "followup_after_quick"]


def test_queued_asks_are_not_bounced_afterwards(L, monkeypatch):
    monkeypatch.setenv("FLEET_CLARIFY_FILTER", "off")
    assert L.ask()["ok"]
    monkeypatch.delenv("FLEET_CLARIFY_FILTER")
    assert [r["id"] for r in fleet._owner_asks_local(now=T0 + 60)["asks"]] == ["A-1"]
    assert L.ledger()["A-1"]["state"] == "open" and L.listed() == []


def test_did_and_proposes_cross_to_the_operator_host(monkeypatch):
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: False)
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {"machine": "bluemac"})
    monkeypatch.setattr(fleet, "_hosts", lambda: {"bluemac": {"ssh": "b@bluemac"}})
    calls = []
    monkeypatch.setattr(fleet, "_remote", lambda e, args, timeout=30, cached=True: (
        calls.append(args) or {"ok": True}))
    fleet._ask_owner(dict(ME), ASK, "memory", "", "", 1, "", "", "voice", 0, "quick", "",
                     "Checked invoices", "Send reminders")
    a = calls[0]
    assert [a[a.index(k) + 1] for k in ("--did", "--proposes")] == ["Checked invoices", "Send reminders"]
    calls.clear()
    fleet._ask_owner(dict(ME), ASK, "memory", "", "", 1)
    assert not {"--did", "--proposes"} & set(calls[0])


# ---------------------------------------------------------------- C: the operator's ask_bounce

def test_only_the_operator_bounces(L):
    out = L.ask(**QUICK)
    r = fleet._ask_bounce_local(dict(ME), out["id"], "too vague", "vague")
    assert r["ok"] is False and r["refused"] == "not_operator"
    assert L.ledger()["A-1"]["state"] == "open"


def test_the_operator_sends_a_vague_ask_back_with_a_reason(L):
    out = L.ask(**QUICK, loop_id="L-3")
    r = fleet._ask_bounce_local(dict(OPERATOR), out["id"], "Which clients? Name them.", "vague",
                                now=T0 + 60)
    assert r["ok"] and r["kind"] == "vague" and r["agent"] == "CoinBot"
    rec = L.ledger()["A-1"]
    assert rec["state"] == "bounced" and rec["bounced"]["by"] == "operator"
    assert fleet._owner_asks_local(now=T0 + 61)["asks"] == []
    sid, machine, text, wake = L.told[-1]
    assert sid == "s1" and wake and "Which clients? Name them." in text
    assert "one clear sentence" in text and "not shown to him" in text
    _no_dash(text)
    row = L.listed()[-1]
    assert (row["kind"], row["bounce"], row["by"], row["ask_id"], row["loop_id"]) == \
        ("bounce", "vague", "operator", "A-1", "L-3")
    assert "sent back to CoinBot" in asks.dead_reason(rec)
    again = L.ask(now=T0 + 120, **QUICK)  # the agent may ask again
    assert again["ok"] and again["id"] == "A-2"


def test_ask_bounce_refusals(L):
    out = L.ask(**QUICK)
    assert fleet._ask_bounce_local(dict(OPERATOR), out["id"], "x", "rude")["refused"] == "bad_kind"
    assert fleet._ask_bounce_local(dict(OPERATOR), out["id"], " ", "vague")["refused"] == "no_reason"
    assert fleet._ask_bounce_local(dict(OPERATOR), "A-99", "x", "vague")["refused"] == "unknown_id"
    L.answer(out["id"], "Yes.")
    assert fleet._ask_bounce_local(dict(OPERATOR), out["id"], "x", "vague")["refused"] == "not_open"
    urgent = L.ask("The frames order closes at 5 PM; order the walnut ones now?", priority=3,
                   now=T0 + 900)
    r = fleet._ask_bounce_local(dict(OPERATOR), urgent["id"], "x", "lookup")
    assert r["refused"] == "hard_block"
    for k in ("lookup", "answered", "other"):
        assert asks.bounce_hint(k)


# ---------------------------------------------------------------- E: quick answers close loops

def test_a_quick_answer_tells_the_agent_to_close_without_a_follow_up(L):
    out = L.ask(**QUICK, loop_id="L-3")
    L.answer(out["id"], "Yes, send them.")
    text = L.told[-1][2]
    assert text.endswith(asks.QUICK_DONE)
    convo = L.ask("Which supplier should we use for the walnut frames this month?", context="desk",
                  shape="conversation", did="Three quotes", now=T0 + 400)
    L.answer(convo["id"], "Let's talk tomorrow about it.", now=T0 + 500)
    assert asks.QUICK_DONE not in L.told[-1][2]


def test_a_new_ask_on_the_same_loop_soon_after_a_quick_answer_is_logged_not_blocked(L):
    out = L.ask(**QUICK, loop_id="L-3")
    L.answer(out["id"], "Yes, send them.", now=T0 + 300)
    fu = L.ask("Should the reminder mention the late fee as well as the amount?",
               loop_id="L-3", now=T0 + 600, context="voice", shape="quick",
               did="Drafted the reminder", proposes="Mention the fee")
    assert fu["ok"] and fu["recorded"] and fu["followup_of"] == "A-1" and "followup_note" in fu
    row = L.listed()[-1]
    assert (row["kind"], row["of"], row["ask_id"], row["loop_id"]) == \
        ("followup_after_quick", "A-1", fu["id"], "L-3")
    later = L.ask("Should I also send a reminder to the client from November?", loop_id="L-3",
                  now=T0 + 300 + 31 * 60, **QUICK)
    assert later["ok"] and "followup_of" not in later
    other_loop = L.ask("Should I archive the paid invoices for November now?", loop_id="L-9",
                       now=T0 + 700, **QUICK)
    assert "followup_of" not in other_loop
    assert [r["kind"] for r in L.listed()].count("followup_after_quick") == 1


# ---------------------------------------------------------------- F: the someday link

def _row(lid="L-5"):
    return {"agent": "CoinBot", "machine": "redmac", "id": lid, "title": "Invoice fees",
            "question": "Charge a late fee on overdue invoices?", "waits_on": "Casey",
            "status": "open", "since": "2026-12-01", "notes": ["2026-12-07 CoinBot: asked"]}


def _feed():
    led = json.loads((fleet.FLEET_DIR / "asks.json").read_text())
    rows = list(led["asks"].values())
    return loopfeed.classify([_row()], rows, [r["id"] for r in asks.queue(led, T0 + 1000)],
                             {}, T0 + 1000)


def test_someday_moves_the_loop_out_and_his_later_answer_brings_it_back(L):
    out = L.ask("Should I start charging a late fee on overdue invoices?", loop_id="L-5", **QUICK)
    r = L.answer(out["id"], "Someday, not now.", state="someday")
    assert r["loop"] == "L-5" and r["loop_status"] == "someday"
    text = L.told[-1][2]
    assert "`Status: someday`" in text and "L-5" in text
    feed = _feed()
    assert feed["items"] == [] and feed["all"] == [] and feed["someday_by_ask"] == ["CoinBot@redmac/L-5"]
    assert feed["by_agent"] == {}  # out of every count
    r = L.answer(out["id"], "Actually yes, start the late fee in January.", now=T0 + 900)
    assert r["loop_status"] == "open"
    assert "no longer someday" in L.told[-1][2] and "Status back to open" in L.told[-1][2]
    feed = _feed()
    assert "someday_by_ask" not in feed and [i["id"] for i in feed["all"]] == ["L-5"]


def test_a_re_ask_with_a_reason_takes_a_someday_loop_up_again(L):
    out = L.ask("Should I start charging a late fee on overdue invoices?", loop_id="L-5", **QUICK)
    L.answer(out["id"], "Someday.", state="someday", grade="not_found")  # soft: a reason reopens
    again = L.ask("Re-asking because two invoices are now 60 days late: charge a late fee on "
                  "overdue invoices?", reason="two invoices are now 60 days late", now=T0 + 600,
                  **QUICK)
    assert again["ok"] and again["reopened_from"] == out["id"]
    assert again["loop_status"] == "open" and "L-5" in again["loop_note"]
    assert L.ledger()[again["id"]]["loop_id"] == "L-5"
    feed = _feed()
    assert "someday_by_ask" not in feed and feed["items"] == [] and feed["excluded"] == {"ask": 1}


def test_a_status_someday_loop_and_a_bounced_ask_do_not_count_as_someday_by_ask():
    linked = [{"state": "someday", "created": 1, "closed": 2},
              {"state": "bounced", "created": 5}, {"state": "withdrawn", "created": 6}]
    assert loopfeed.someday_by_ask(linked)
    assert not loopfeed.someday_by_ask(linked + [{"state": "open", "created": 7}])
    assert not loopfeed.someday_by_ask([])


# ---------------------------------------------------------------- D: the reader

def test_the_reader_shows_bounces_apart_from_closes(L):
    L.ask()  # bounced
    L.ask("The frames order closes at 5 PM; order the walnut ones now?", priority=3, now=T0 + 5)
    closedby.append(L.tmp / closedby.FILE, [closedby.close_entry(
        {"agent": "sketch2cnc", "machine": "redmac", "id": "L-2", "title": "Board",
         "closed_on": "2026-12-08", "notes": ["2026-12-08 sketch2cnc: the board came online."]},
        T0)])
    import time as _t
    res = fleet._closed_by_agents(36500, local=True)
    assert [e["kind"] for e in res["items"]] == ["close"] and res["count"] == 1
    assert [e["bounce"] for e in res["bounces"]] == ["incomplete"]
    assert len(res["unclarified"]) == 1 and res["followups"] == []
    assert res["counts"] == {"closes": 1, "bounces": 1, "bounces_by_kind": {"incomplete": 1},
                             "unclarified": 1, "followup_after_quick": 0, "reopened": 0}
    text = closedby.report_text(closedby.recent(closedby.read(L.tmp / closedby.FILE), _t.time(), 36500))
    assert "Sent back to their agents" in text and "Let through unclarified" in text
    assert "Closed by agents (1)" in text
    _no_dash(text)


def test_the_operator_hook_line_names_who_waits_without_the_ask():
    # Since Dec 17 (L-299) the operator never carries the ask, so its lines are not in the hook;
    # the [ask for the owner] message still carries them and the ask_bounce check.
    r = asks.new_record("A-9", "s1", ASK, T0, agent="CoinBot", verified_at=T0, checked=["notes"],
                        did="Checked invoices", proposes="Send reminders")
    t = asks.hook_text([r], T0 + 60)
    assert "from CoinBot" in t and "Checked invoices" not in t
    _no_dash(t)


def test_the_mcp_tools_have_the_new_parameters():
    pytest.importorskip("mcp.server.fastmcp")
    import asyncio
    tools = {t.name: t for t in asyncio.run(fleet.build_mcp().list_tools())}
    props = tools["ask_owner"].inputSchema["properties"]
    assert {"did", "proposes", "context", "shape"} <= set(props)
    assert set(tools["ask_bounce"].inputSchema["properties"]) == {"ask_id", "reason", "kind"}
