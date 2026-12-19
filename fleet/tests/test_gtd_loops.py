"""GTD pass 1a (Dec 8, 2026): the new optional loop lines, Status: someday, the ask fields, the
Closed by agents list and the gated standard text. Spec: ~/code/TempBot/.agent/handoff/
gtd-spec-for-operatorlab.md (every decision Casey's). Nothing here changes what he sees or hears.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_gtd_loops.py -q
"""
import json
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import asks  # noqa: E402
import closedby  # noqa: E402
import fleet  # noqa: E402
import handoff  # noqa: E402
import loopfeed as F  # noqa: E402
import loops  # noqa: E402
import looptimes  # noqa: E402

HEAD = "# Open loops: CoinBot\nReviewed: 2026-12-01\n\n## Open\n\n"
BASE = ("### L-4 Invoice draft\n- Waits on: Casey\n- Since: 2026-12-06\n"
        "- Closes when: he approves it\n")


def one(lines: str, status: str = "- Status: open\n") -> dict:
    return loops.parse(HEAD + BASE + lines + status, owner="Casey", today="2026-12-08")["loops"][0]


# ------------------------------------------------------------------ parser: each line round trip

@pytest.mark.parametrize("line,key,value", [
    ("- Next: CoinBot sends the Dec invoice draft", "next", "CoinBot sends the Dec invoice draft"),
    ("- Next action: Casey picks one", "next", "Casey picks one"),
    ("- Context: voice", "context", "voice"),
    ("- Context: Screen", "context", "screen"),
    ("- Context: desk (review a draft)", "context", "desk"),
    ("- Context: shop", "context", "shop"),
    ("- Context: agenda: Theo", "context", "agenda: Theo"),
    ("- Context: errand: Home Depot", "context", "errands"),  # Dec 12 (L-254): errands, Where Home Depot
    ("- Context: errand: Home Depot", "where", "Home Depot"),
    ("- Where: hardware store", "where", "hardware store"),
    ("- Chase after: 2026-12-10", "chase_after", "2026-12-10"),
    ("- Reviewed: 2026-12-06", "reviewed", "2026-12-06"),
    ("- Shape: quick", "shape", "quick"),
    ("- Shape: conversation", "shape", "conversation"),
    ("- Important: high", "important", "high"),
    ("- Important: Normal", "important", "normal"),
    ("- **Important:** low", "important", "low"),
])
def test_each_new_line_is_read(line, key, value):
    lp = one(line + "\n")
    assert lp[key] == value and lp["problems"] == [] and lp["status"] == "open"
    assert loops.gtd_fields(lp)[key] == value


def test_estimate_still_reads_and_all_lines_together():
    lp = one("- Next: CoinBot sends it\n- Context: voice\n- Estimate: 3\n- Chase after: "
             "2026-12-10\n- Reviewed: 2026-12-06\n- Shape: quick\n- Important: high\n")
    assert (lp["next"], lp["context"], lp["estimate_min"], lp["chase_after"], lp["reviewed"],
            lp["shape"], lp["important"]) == ("CoinBot sends it", "voice", 3, "2026-12-10",
                                              "2026-12-06", "quick", "high")
    assert lp["closes_when"] == "he approves it" and lp["notes"] == []


def test_unknown_values_are_kept_and_flagged_not_dropped():
    lp = one("- Context: garage\n- Shape: chitchat\n- Important: urgent\n- Chase after: soon\n"
             "- Reviewed: last week\n")
    assert lp["context"] == "" and lp["context_raw"] == "garage" and lp["context_unknown"]
    assert lp["shape"] == "" and lp["shape_raw"] == "chitchat" and lp["shape_unknown"]
    assert lp["important"] == "" and lp["important_raw"] == "urgent" and lp["important_unknown"]
    assert lp["chase_after"] == "" and lp["chase_after_invalid"]
    assert len(lp["problems"]) == 5 and all(p.startswith("L-4 has ") for p in lp["problems"])
    g = loops.gtd_fields(lp)
    assert g["context_raw"] == "garage" and g["context_unknown"] is True
    assert g["shape_raw"] == "chitchat" and g["important_raw"] == "urgent"


def test_kind_answer_reads_as_shape_quick_and_kind_is_unchanged():
    lp = one("- Kind: answer\n")
    assert lp["kind"] == "answer" and lp["shape"] == "quick" and lp["shape_from"] == "kind"
    lp = one("- Kind: conversation\n")
    assert lp["kind"] == "conversation" and lp["shape"] == "conversation"
    lp = one("- Kind: to-do\n")
    assert lp["kind"] == "to-do" and lp["shape"] == ""
    lp = one("- Kind: answer\n- Shape: conversation\n")  # Shape wins
    assert lp["shape"] == "conversation" and lp["shape_from"] == "shape" and lp["kind"] == "answer"


def test_loop_kind_reads_shape_when_there_is_no_kind():
    assert F.loop_kind({"shape": "quick"}) == "answer"
    assert F.loop_kind({"shape": "conversation"}) == "conversation"
    assert F.loop_kind({"kind": "answer", "shape": "conversation"}) == "answer"
    assert F.loop_kind({}) == ""


def test_bare_lines_keep_their_old_meaning():
    """A bare "Reviewed:" (the header form, InkBot writes one after a closed loop's notes) and an
    unbulleted "Next:" sentence stay what they were: only bullets are the new fields."""
    t = HEAD + BASE + "- Status: open\n- Notes:\n  - 2026-12-01 x: hi\nNext: I will call\n\nReviewed: 2026-12-02\n"
    lp = loops.parse(t, owner="Casey")["loops"][0]
    assert lp["next"] == "" and lp["reviewed"] == "" and "Next: I will call" in lp["notes"]


def test_a_bare_context_line_among_the_fields_is_read():
    """Dec 10: TeamClip's L-7 carried "Context: shop" with no bullet, read as untagged, so its shop-only
    question reached him at home. A bare Context line before Notes counts; after Notes it stays a note."""
    t = HEAD + BASE + "- Deferred until: 2026-12-01\nContext: shop\nQuestion: Check it at the shop?\n" \
        "- Status: open\n- Notes:\n  - 2026-12-01 x: hi\n"
    lp = loops.parse(t, owner="Casey")["loops"][0]
    assert lp["context"] == "shop" and lp["question"] == "Check it at the shop?"
    t2 = HEAD + BASE + "- Status: open\n- Notes:\n  - 2026-12-01 x: hi\nContext: shop\n"
    lp2 = loops.parse(t2, owner="Casey")["loops"][0]
    assert lp2["context"] == "" and "Context: shop" in lp2["notes"]


def test_someday_status_section_and_its_writes():
    t = HEAD + BASE + "- Status: someday\n\n### L-5 Maybe a booth\n- Waits on: Casey\n- Status: some day\n" \
        "\n## Someday\n\n### L-6 Paint the van\n- Waits on: Casey\n\n## Closed\n"
    p = loops.parse(t, owner="Casey")
    assert [lp["status"] for lp in p["loops"]] == ["someday", "someday", "someday"]
    out = loops.add_note(t, "L-4", "  - 2026-12-08 x: still someday")
    assert "still someday" in out  # its monthly review may note it
    with pytest.raises(ValueError, match="L-4 is someday"):
        loops.set_confirmed(t, "L-4", "2026-12-08 (by x; checked: abc)")


def test_a_note_after_a_gtd_line_lands_in_notes():
    t = HEAD + BASE + "- Status: open\n- Notes:\n  - 2026-12-01 x: hi\n- Next: Casey decides\n"
    out = loops.add_note(t, "L-4", "  - 2026-12-08 y: more")
    lp = loops.parse(out, owner="Casey")["loops"][0]
    assert lp["notes"] == ["2026-12-01 x: hi", "2026-12-08 y: more"] and lp["next"] == "Casey decides"


# ------------------------------------------------------------------ someday out of counts and rounds

@pytest.fixture()
def fl(tmp_path, monkeypatch):
    d = tmp_path / "fleet"
    d.mkdir()
    for name, path in {"FLEET_DIR": d, "PERSONAS": d / "personas.json", "HOSTS": d / "hosts.json",
                       "MESSAGES_LOG": d / "messages.jsonl", "LOOP_NOTE_LOCKS": d / "locks",
                       "CLOSED_BY_AGENTS": d / "closed-by-agents.jsonl",
                       "LOOP_GATE_LOG": d / "loop-gate.jsonl"}.items():
        monkeypatch.setattr(fleet, name, path)
    monkeypatch.setattr(fleet, "_this_machine", lambda: "testmac")
    monkeypatch.setattr(fleet, "_hosts", lambda: {})
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    folder = tmp_path / "CoinBot"
    folder.mkdir()
    today = time.strftime("%Y-%m-%d")
    (folder / "OPEN_LOOPS.md").write_text(
        HEAD + BASE + "- Context: voice\n- Shape: quick\n- Status: open\n\n"
        "### L-5 A booth at the fair\n- Waits on: Casey\n- Since: 2026-12-01\n- Status: someday\n\n"
        "## Closed\n\n### L-3 Flower of life online\n- Waits on: Casey\n- Since: 2026-12-05\n"
        f"- Status: closed {today} by CoinBot\n- Notes:\n  - 2026-12-05 CoinBot: asked\n"
        f"  - {today} CoinBot: closed: device flower-1 came online at the shop at 9:12 PM "
        "(ble_status shows it connected). Nothing else.\n")
    (d / "personas.json").write_text(json.dumps({"s1": {"name": "CoinBot", "cwd": str(folder)}}))
    fleet._folder = folder
    return fleet


def test_someday_is_listed_apart_and_never_counted_open(fl):
    r = fl._agent_loops_local("CoinBot")
    assert r["open"] == 1 and [lp["id"] for lp in r["loops"]] == ["L-4"]
    assert [lp["id"] for lp in r["someday"]] == ["L-5"]
    assert r["loops"][0]["context"] == "voice" and r["loops"][0]["shape"] == "quick"
    roll = fl._loops_rollup_local("owner", "", "Casey", "all")
    assert [x["ref"] for x in roll["loops"]] == ["CoinBot/L-4"]
    assert roll["agents"]["CoinBot"]["open"] == 1 and roll["agents"]["CoinBot"]["someday"] == 1
    assert roll["loops"][0]["context"] == "voice"
    some = fl._loops_rollup_local("owner", "", "Casey", "all", "yes")
    assert [x["ref"] for x in some["loops"]] == ["CoinBot/L-5"] and some["loops"][0]["status"] == "someday"


def test_someday_rows_never_reach_the_round_or_its_counts():
    rows = [{"ref": "CoinBot/L-4", "machine": "m", "title": "Invoice", "waits_on": "Casey",
             "since": time.strftime("%Y-%m-%d"), "context": "voice", "shape": "quick", "next": "x"},
            {"ref": "CoinBot/L-5", "machine": "m", "title": "Booth", "waits_on": "Casey",
             "since": time.strftime("%Y-%m-%d"), "status": "someday"}]
    res = F.classify(rows, now=time.time())
    assert [i["id"] for i in res["items"]] == ["L-4"] and [i["id"] for i in res["all"]] == ["L-4"]
    assert res["by_agent"]["CoinBot@m"]["waiting"] == 1 and "someday" not in res["excluded"]
    it = res["items"][0]
    assert (it["context"], it["shape"], it["next"], it["loop_kind"]) == ("voice", "quick", "x", "answer")


def test_rows_without_gtd_lines_come_out_as_before():
    r = {"ref": "A/L-1", "machine": "m", "title": "T", "waits_on": "Casey",
         "since": time.strftime("%Y-%m-%d")}
    res = F.classify([r], now=time.time())
    assert not set(res["items"][0]) & set(F.GTD_KEYS) and not set(res["all"][0]) & set(F.GTD_KEYS)


# ------------------------------------------------------------------ ask fields land on the loop

def test_gtd_values_clean_and_keep_unknowns():
    v, notes = asks.gtd_values("Voice", 4, "talk", "HIGH")
    assert v == {"context": "voice", "estimate_min": 4, "shape": "conversation", "important": "high"}
    assert notes == []
    v, notes = asks.gtd_values("garage", "abc", "", "")
    assert v == {"context": "garage"} and len(notes) == 2


def test_loop_fields_carry_the_ask_fields():
    rec = {"id": "A-9", "text": "Approve the Dec invoice draft for the gallery?", "created": 1.8e9,
           "context": "voice", "estimate_min": 2, "shape": "quick", "important": "high"}
    f = dict((k, v) for k, v in asks.loop_fields(rec, "Casey", "2026-12-08") if not isinstance(v, list))
    assert (f["Context"], f["Estimate"], f["Shape"], f["Important"]) == ("voice", 2, "quick", "high")
    keys = [k for k, _ in asks.loop_fields(rec, "Casey", "2026-12-08")]
    assert keys.index("Question") < keys.index("Context") < keys.index("Status")
    plain = [k for k, _ in asks.loop_fields({"id": "A-1", "text": "x", "created": 1.8e9}, "Casey", "d")]
    assert plain == ["Waits on", "Since", "Closes when", "Question", "Status", "Notes"]


def _visit(agent, lid, kind, minutes):
    return {"agent": agent, "machine": "m", "loop_id": lid, "kind": kind, "actual_min": minutes,
            "reason": "closed", "start": f"2026-12-0{len(lid)}T10:00:00", "end": "x"}


def test_estimate_from_loop_times_agent_then_fleet_then_none():
    mine = [_visit("CoinBot", f"L-{i}", "answer", m) for i, m in enumerate((1.2, 2.5, 4.0), 1)]
    assert looptimes.estimate_for(mine, "CoinBot", "quick") == (3, "loop_times: agent, answer")
    assert looptimes.estimate_for(mine, "CoinBot", "conversation") == (None, "none")
    other = [_visit(f"Bot{i}", "L-1", "conversation", 20) for i in range(5)]
    assert looptimes.estimate_for(mine + other, "CoinBot", "conversation") == \
        (20, "loop_times: fleet, conversation")
    assert looptimes.estimate_for(mine[:2], "CoinBot") == (None, "none")
    left = [dict(v, reason="left") for v in mine]
    assert looptimes.estimate_for(left, "CoinBot") == (None, "none")


ASK = "Should I send the Dec invoice draft to the gallery today?"
ME = {"trust": "verified", "session_id": "s1", "name": "CoinBot", "machine": "redmac"}


@pytest.fixture
def L(tmp_path, monkeypatch):
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "INBOX_DIR", tmp_path / "inbox")
    monkeypatch.setattr(fleet, "MESSAGES_LOG", tmp_path / "messages.jsonl")
    monkeypatch.setattr(fleet, "LOOP_NOTE_LOCKS", tmp_path / "locks")
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {"machine": "redmac", "persona": "operator"})
    monkeypatch.setattr(fleet, "_this_machine", lambda: "redmac")
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "OP")
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: True)
    monkeypatch.setattr(fleet, "_auto_wake", lambda sid, reason="", driven="": {"status": "woken"})
    told = []
    monkeypatch.setattr(fleet, "_asks_tell_agent", lambda sid, m, text, wake: told.append(text))
    folder = tmp_path / "CoinBot"
    folder.mkdir()
    (folder / "OPEN_LOOPS.md").write_text("# Open loops: CoinBot\n\n## Open\n\n## Closed\n")
    monkeypatch.setattr(fleet, "_personas", lambda: {"s1": {"name": "CoinBot", "cwd": str(folder)}})
    monkeypatch.setattr(fleet, "_owner_name", lambda: "Casey")
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"asks": {"auto_loops": "on"}})
    monkeypatch.setenv("FLEET_CLARIFY_FILTER", "off")  # pass-1 behaviour; the filter: test_clarify_filter.py
    return folder


def test_ask_fields_are_stored_and_written_onto_the_unanswered_loop(L, tmp_path):
    out = fleet._ask_owner_local(dict(ME), ASK, ["memory"], now=1.8e9, context="voice",
                                 shape="quick", important="high")
    assert out["ok"] and out["gtd"]["context"] == "voice" and "estimate_min" not in out["gtd"]
    rec = json.loads((tmp_path / "asks.json").read_text())["asks"][out["id"]]
    assert (rec["context"], rec["shape"], rec["important"], rec["estimate_source"]) == \
        ("voice", "quick", "high", "none")
    fleet._asks_pass({}, set(), now=1.8e9 + 121 * 60)
    lp = loops.parse((L / "OPEN_LOOPS.md").read_text(), owner="Casey")["loops"][0]
    assert lp["title"].startswith("Unanswered:") and lp["context"] == "voice"
    assert lp["shape"] == "quick" and lp["important"] == "high" and lp["estimate_min"] is None


def test_an_empty_estimate_is_filled_from_loop_times_and_a_given_one_kept(L, tmp_path):
    (tmp_path / looptimes.FILE).write_text("".join(json.dumps(_visit("CoinBot", f"L-{i}", "answer", m)) + "\n"
                                                   for i, m in enumerate((1, 2, 2), 1)))
    out = fleet._ask_owner_local(dict(ME), ASK, ["memory"], now=1.8e9, shape="quick")
    assert out["gtd"]["estimate_min"] == 2 and out["gtd"]["estimate_source"] == "loop_times: agent, answer"
    out = fleet._ask_owner_local(dict(ME), "Which frame color for the gallery piece, oak or black?",
                                 ["memory"], now=1.8e9, estimate_min=7)
    assert out["gtd"]["estimate_min"] == 7 and out["gtd"]["estimate_source"] == "agent"


def test_nothing_is_refused_for_lacking_or_odd_fields(L):
    out = fleet._ask_owner_local(dict(ME), ASK, ["memory"], now=1.8e9, context="garage")
    assert out["ok"] and "garage" in out["gtd_note"] and out["gtd"]["context"] == "garage"


def test_ask_fields_cross_to_the_operator_host(monkeypatch):
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: False)
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {"machine": "bluemac"})
    monkeypatch.setattr(fleet, "_hosts", lambda: {"bluemac": {"ssh": "b@bluemac"}})
    calls = []
    monkeypatch.setattr(fleet, "_remote", lambda e, args, timeout=30, cached=True: (
        calls.append(args) or {"ok": True}))
    fleet._ask_owner(dict(ME), ASK, "memory", "", "", 1, "", "", "desk", 5, "conversation", "low")
    a = calls[0]
    assert [a[a.index(k) + 1] for k in ("--context", "--estimate", "--shape", "--important")] == \
        ["desk", "5", "conversation", "low"]
    calls.clear()
    fleet._ask_owner(dict(ME), ASK, "memory", "", "", 1)
    assert not {"--context", "--estimate", "--shape", "--important"} & set(calls[0])


def test_the_mcp_tools_take_the_new_fields():
    pytest.importorskip("mcp.server.fastmcp")
    import asyncio
    tools = {t.name: t for t in asyncio.run(fleet.build_mcp().list_tools())}
    assert {"context", "estimate_min", "shape", "important"} <= set(tools["ask_owner"].inputSchema["properties"])
    assert set(tools["ask_owner"].inputSchema["required"]) == {"ask", "checked"}
    assert "someday" in tools["open_loops"].inputSchema["properties"]
    assert set(tools["closed_by_agents_reopen"].inputSchema["properties"]) == {"entry_id", "words"}
    assert "closed_by_agents" in tools


# ------------------------------------------------------------------ Closed by agents

def test_closed_by_agents_lists_an_agent_close_with_its_hard_evidence(fl):
    rows = fl._loops_rollup_local("owner", "", "Casey", "all")["closed_recent"]
    assert [r["id"] for r in rows] == ["L-3"]
    ev = fl._closed_by_agents_pass([dict(r, machine="testmac") for r in rows], [], {}, "Casey", 1.8e9)
    assert ev[0]["event"] == "closed-by-agents" and ev[0]["added"] == 1
    e = closedby.read(fl.CLOSED_BY_AGENTS)[0]
    assert e["kind"] == "close" and e["agent"] == "CoinBot" and e["loop_id"] == "L-3"
    assert e["ref"] == "CoinBot@testmac/L-3" and e["closed_by"] == "CoinBot"
    assert "device flower-1 came online" in e["evidence"] and e["evidence_dated"] is True
    assert e["reason"].startswith("closed: device flower-1 came online") and e["id"].startswith("C-")
    # listed once, however often the feed reads it
    assert fl._closed_by_agents_pass([dict(r, machine="testmac") for r in rows], [], {}, "Casey", 1.8e9 + 60) == []
    assert len(closedby.read(fl.CLOSED_BY_AGENTS)) == 1


def test_closes_with_his_answer_or_by_him_are_not_listed():
    row = {"ref": "CoinBot/L-3", "agent": "CoinBot", "machine": "m", "id": "L-3", "title": "T",
           "closed_on": "2026-12-08", "closed_by": "CoinBot", "notes": ["2026-12-08 CoinBot: done"]}
    assert len(closedby.detect([row], now=1.0)) == 1
    assert closedby.detect([dict(row, closed_by="Casey")], owner="Casey") == []
    ans = {"agent": "CoinBot", "loop_id": "L-3", "state": "answered", "answer": {"words": "yes"}}
    assert closedby.detect([row], asks=[ans]) == []
    assert closedby.detect([row], asks=[dict(ans, state="open", answer=None)], now=1.0) != []
    assert closedby.detect([row], answered={"CoinBot@m/L-3": {"sig": "x"}}) == []
    lr = dict(row, notes=['2026-12-08 lightning-round: Casey\'s answer in Lightning round, 9:00 PM: "yes"'])
    assert closedby.detect([lr]) == []
    bare = closedby.detect([dict(row, notes=[])], now=1.0)[0]
    assert bare["evidence"] == "" and bare["reason"] == "no closing note"
    assert closedby.detect([dict(row, notes=[], status_raw="closed 2026-12-08 by CoinBot")],
                           now=1.0)[0]["reason"] == "Status: closed 2026-12-08 by CoinBot"


def test_an_earlier_answer_to_another_question_is_not_on_record_for_a_later_close():
    """Dec 15 audit (ProChat L-23, cf. OperatorLab L-195): an answer days before the close, to
    another question, no longer keeps the close off his list; a recent one or one to the same
    question still does."""
    from datetime import datetime
    q = "Which two apps take the free slots?"
    row = {"ref": "ProChat/L-23", "agent": "ProChat", "machine": "m", "id": "L-23", "title": "T",
           "question": q, "closed_on": "2026-12-12", "closed_by": "ProChat",
           "notes": ["2026-12-10 lightning-round: Casey's answer in Lightning round, 9:45 PM: \"later\"",
                     "2026-12-12 ProChat: closed, moot after the move"]}
    assert len(closedby.detect([row], now=1.0)) == 1          # old round note: listed now
    fresh = dict(row, notes=["2026-12-11 lightning-round: Casey's answer in Lightning round, 9:00 PM: \"yes\""])
    assert closedby.detect([fresh]) == []
    dec10 = datetime(2026, 12, 10, 21, 45).timestamp()
    old_ask = {"agent": "ProChat", "loop_id": "L-23", "state": "answered", "text": "Keep the app slot order?",
               "answer": {"words": "later", "at": dec10}}
    assert len(closedby.detect([row], asks=[old_ask], now=1.0)) == 1
    same = dict(old_ask, text="Which two apps should take the free slots?")
    assert closedby.detect([row], asks=[same]) == []
    store = {"ProChat@m/L-23": {"sig": "x", "at": dec10, "q": "0" * 12}}
    assert len(closedby.detect([row], answered=store, now=1.0)) == 1
    store["ProChat@m/L-23"]["q"] = closedby._qsig(q)
    assert closedby.detect([row], answered=store) == []
    store["ProChat@m/L-23"] = {"sig": "x", "at": datetime(2026, 12, 12, 9, 0).timestamp()}
    assert closedby.detect([row], answered=store) == []


def test_reopen_is_the_operators_alone_and_tells_the_agent(fl, monkeypatch):
    rows = fl._loops_rollup_local("owner", "", "Casey", "all")["closed_recent"]
    fl._closed_by_agents_pass([dict(r, machine="testmac") for r in rows], [], {}, "Casey", time.time())
    cid = fl._closed_by_agents(7, local=True)["items"][0]["id"]
    monkeypatch.setattr(fl, "_sender_is_operator", lambda s, mode="local": (s or {}).get("session_id") == "OP")
    sent = []
    tell = lambda agent, machine, text, wake, kind: sent.append((agent, machine, text, kind)) or {"ok": True}  # noqa: E731
    out = fl._closed_by_agents_reopen(cid, "reopen", {"session_id": "s1", "trust": "verified"}, tell=tell)
    assert out["refused"] == "not_operator" and sent == []
    out = fl._closed_by_agents_reopen(cid, "reopen that one", {"session_id": "OP", "name": "operator"}, tell=tell)
    assert out["ok"] and out["told"] and sent[0][0] == "CoinBot" and sent[0][3] == "closed-by-agents-reopen"
    assert "Reopen it in your OPEN_LOOPS.md" in sent[0][2] and "reopen that one" in sent[0][2]
    item = fl._closed_by_agents(7, local=True)["items"][0]
    assert item["reopened"]["by"] == "operator" and item["reopened"]["words"] == "reopen that one"
    again = fl._closed_by_agents_reopen(cid, "reopen", {"session_id": "OP"}, tell=tell)
    assert again["already"] and len(sent) == 1


def test_a_bounce_entry_has_the_same_shape_for_the_clarify_filter():
    b = closedby.bounce_entry("CoinBot", "m", "L-4", "Invoice", "missing a line", "ask text", 1.0)
    assert b["kind"] == "bounce" and b["ref"] == "CoinBot@m/L-4"
    assert closedby.fold([b])[0]["id"] == b["id"]


def test_cli_lists_the_closed_by_agents(fl, capsys):
    rows = fl._loops_rollup_local("owner", "", "Casey", "all")["closed_recent"]
    fl._closed_by_agents_pass([dict(r, machine="testmac") for r in rows], [], {}, "Casey", time.time())
    fl.cmd_closed_by_agents(["--local"])
    out = capsys.readouterr().out
    assert "CoinBot L-3 closed" in out and "evidence:" in out


# ------------------------------------------------------------------ the standard text, gated

def test_the_gtd_lines_are_off_by_default_and_on_with_the_setting(tmp_path, monkeypatch):
    monkeypatch.delenv("FLEET_GTD_LOOP_RULE", raising=False)
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    assert not fleet._gtd_loop_rule_on()
    assert loops.block("Casey") == loops.block("Casey", gtd=False)
    assert fleet._loops_block(str(tmp_path), "Casey") == loops.block("Casey")
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"gtd_loop_rule": True})
    assert fleet._gtd_loop_rule_on()
    on = fleet._loops_block(str(tmp_path), "Casey")
    assert on == loops.block("Casey", gtd=True) and "`Status: someday`" in on
    monkeypatch.setenv("FLEET_GTD_LOOP_RULE", "0")
    assert not fleet._gtd_loop_rule_on()


def test_standard_rules_writes_no_gtd_line_by_default(tmp_path, monkeypatch):
    monkeypatch.delenv("FLEET_GTD_LOOP_RULE", raising=False)
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    monkeypatch.setattr(fleet, "_owner_name", lambda: "Casey")
    fleet._ensure_standard_rules(str(tmp_path))
    text = (tmp_path / "CLAUDE.md").read_text()
    # Working with other agents (Dec 10) names a tracking loop's `Chase after:` date itself; the
    # GTD lines stay out of the open loops block.
    import otheragents
    text = text.replace(otheragents.block("Casey"), "")
    assert loops.block("Casey") in text and "Chase after" not in text and "two minutes" not in text


def test_the_gated_block_rolls_in_and_is_kept_when_turned_off(tmp_path, monkeypatch):
    (tmp_path / "CLAUDE.md").write_text("# Bot\n\n" + loops.block("Casey"))
    monkeypatch.setattr(fleet, "_owner_name", lambda: "Casey")
    monkeypatch.setenv("FLEET_GTD_LOOP_RULE", "on")
    assert fleet._ensure_standard_rules(str(tmp_path))["open_loops"] == "updated"
    assert loops.block("Casey", gtd=True) in (tmp_path / "CLAUDE.md").read_text()
    monkeypatch.setenv("FLEET_GTD_LOOP_RULE", "off")
    assert fleet._ensure_standard_rules(str(tmp_path))["open_loops"] == "present"


def test_the_gtd_text_has_one_line_per_field_and_the_rules():
    b = loops.block("Casey", gtd=True).split(loops.GTD_MARKER)[1]
    for s in ("`Next:`", "`Context:`", "`Estimate:`", "`Chase after: YYYY-MM-DD`", "`Reviewed: YYYY-MM-DD`",
              "`Shape: quick`", "`Important: high`", "`Status: someday`", "three lines",
              "two minutes", "hard evidence", "Never ask Casey for an estimate"):
        assert s in b, s
    assert "\u2014" not in b and "OWNER" not in b


# ---------------------------------------------- the block reads as one text with the gate on

# main's block with the GTD lines before the rollout reworded the Estimate and Kind sentences
OLD_GTD = loops.block("Casey") + loops._GTD_TEMPLATE.replace("OWNER", "Casey")


def test_gate_off_text_is_unchanged():
    from test_loops import ANNOUNCED
    assert loops.block("Casey") == ANNOUNCED
    assert "your guess of" in loops.block("Casey") and loops.GTD_MARKER not in loops.block("Casey")


def test_gate_on_block_is_consistent():
    on = loops.block("Casey", gtd=True)
    assert "your guess" not in on and "`Kind: answer` (one reply" not in on
    assert "`Kind: to-do` (or a title starting `To-do:`)" in on
    assert "Optional: `Estimate: <minutes>` of Casey's own time to answer or do it" in on
    assert "from `loop_times`; never ask him for one." in on
    assert "Shape replaces `Kind: answer` and `Kind: conversation`" in on
    assert on.count(loops.GTD_MARKER) == 1 and on.endswith("ask him about it once.\n")  # the clock lines last (Dec 8)
    assert "\u2014" not in on and "OWNER" not in on
    # the same bullets in the same order apart from the GTD ones: the old run bounds cleanly
    assert on.startswith(loops.block("Casey").split("Optional: `Estimate:")[0])


def _run(tmp_path, monkeypatch, before: str):
    (tmp_path / "CLAUDE.md").write_text(before)
    monkeypatch.setattr(fleet, "_owner_name", lambda: "Casey")
    monkeypatch.setenv("FLEET_GTD_LOOP_RULE", "on")
    first = fleet._ensure_standard_rules(str(tmp_path))
    after = (tmp_path / "CLAUDE.md").read_text()
    second = fleet._ensure_standard_rules(str(tmp_path))
    assert (tmp_path / "CLAUDE.md").read_text() == after  # a second run changes nothing
    assert second["open_loops"] == "present"
    return first, after


@pytest.mark.parametrize("old", [loops.block("Casey"), OLD_GTD, loops.block("Casey", gtd=True)],
                         ids=["announced", "gtd-before-reword", "already-new"])
def test_gate_on_rewrites_idempotently(tmp_path, monkeypatch, old):
    before = "# Bot\n\nmine\n\n" + old + "\n## After\nkept\n"
    first, after = _run(tmp_path, monkeypatch, before)
    assert after.startswith("# Bot\n\nmine\n\n" + loops.block("Casey", gtd=True) + "\n## After\nkept\n")
    assert first["open_loops"] == ("present" if old == loops.block("Casey", gtd=True) else "updated")
    assert after.count(loops.RULE_HEADING) == 1


def test_gate_off_keeps_the_new_text_in_a_file_that_has_it(tmp_path, monkeypatch):
    new = "# Bot\n\n" + loops.block("Casey", gtd=True)
    (tmp_path / "CLAUDE.md").write_text(new)
    monkeypatch.setattr(fleet, "_owner_name", lambda: "Casey")
    monkeypatch.setenv("FLEET_GTD_LOOP_RULE", "off")
    assert fleet._ensure_standard_rules(str(tmp_path))["open_loops"] == "present"
    assert (tmp_path / "CLAUDE.md").read_text().startswith(new)


def test_a_customized_block_is_left_alone_and_reported(tmp_path, monkeypatch):
    custom = loops.block("Casey").replace(
        "- Your goal is zero open loops.",
        "- TempBot keeps its own triage list in notes/triage.md every morning.\n"
        "- Your goal is zero open loops.")
    before = "# Bot\n\n" + custom + "\n## After\nkept\n"
    (tmp_path / "CLAUDE.md").write_text(before)
    monkeypatch.setattr(fleet, "_owner_name", lambda: "Casey")
    monkeypatch.setenv("FLEET_GTD_LOOP_RULE", "on")
    res = fleet._ensure_standard_rules(str(tmp_path))
    assert res["open_loops"] == "needs_review" and "open_loops" in res["needs_review"]
    text = (tmp_path / "CLAUDE.md").read_text()
    assert text.split("\n## Human files")[0].startswith(before.split("\n## After")[0])
    assert loops.GTD_MARKER not in text
