"""Task writing (Dec 8, 2026, afternoon): the task lines on a loop (Project, Outcome, Done when,
First step, Knowledge), the next-action warnings, links between loops (Blocked by: L-n), the
release pass, the ask fields, the clarifier's bounce, and the gated standard text.

Spec ~/code/TempBot/.agent/handoff/task-writing-spec.md, every decision the owner's. Every
test runs on temp files, an injected clock and a recorder for agent messages; nothing reaches a
session, a phone or another Mac. Names here are made up (owner Alex, agents AgentA, AgentB)."""
import json

import pytest

import asks
import fleet
import loopfeed
import loops as L

T0 = 1_800_000_000.0
OWNER = "Alex"
HEAD = "# Open loops: AgentA\n\n## Open\n\n"


def loop(n, title, *lines, waits="self"):
    body = "".join(f"- {x}\n" for x in lines)
    return (f"### L-{n} {title}\n- Waits on: {waits}\n- Since: 2026-12-01\n- Closes when: done\n"
            f"{body}- Status: open\n\n")


# ---------------------------------------------------------------- the lines and the warnings

def test_task_lines_are_read_and_passed_on_only_when_set():
    text = HEAD + loop(1, "Hang the frames", "Next: Alex hangs the frames",
                       "Done when: photo of the hung wall in the install folder",
                       "First step: carry the frames box from the car to the shop wall",
                       "Context: shop", "Outcome: Gallery wall hung at the shop",
                       "Project: Shop refresh", "Knowledge: shop-wiki/gallery-wall", waits=OWNER)
    lp = L.parse(text, owner=OWNER, me="AgentA")["loops"][0]
    assert lp["done_when"].startswith("photo") and lp["first_step"].startswith("carry")
    assert lp["outcome"] == "Gallery wall hung at the shop" and lp["project"] == "Shop refresh"
    assert lp["knowledge"] == "shop-wiki/gallery-wall"
    assert lp["task_warnings"] == [] and lp["problems"] == []
    g = L.gtd_fields(lp)
    assert {"project", "outcome", "done_when", "first_step", "knowledge"} <= set(g)
    plain = L.parse(HEAD + loop(2, "Old style loop"), owner=OWNER)["loops"][0]
    assert L.gtd_fields(plain) == {} and plain["task_warnings"] == [] and plain["after"] == []


def test_task_lines_in_notes_stay_notes():
    text = HEAD + ("### L-1 X\n- Waits on: self\n- Notes:\n  - Outcome: not a field here\n"
                   "  - Done when: nor this\n- Status: open\n")
    lp = L.parse(text)["loops"][0]
    assert lp["outcome"] == "" and lp["done_when"] == "" and len(lp["notes"]) == 2


def test_next_action_warnings_never_refuse():
    def warns(*lines, waits="self", agents=("AgentA", "AgentB")):
        return L.parse(HEAD + loop(1, "T", *lines, waits=waits), owner=OWNER, me="AgentA",
                       agents=list(agents))["loops"][0]["task_warnings"]
    assert warns("Next: AgentA orders the frames", "Done when: order saved") == []
    w = warns("Next: AgentA figures out the frames", "Done when: x")
    assert len(w) == 1 and "figures out" in w[0]
    assert any("'plans'" in x for x in warns("Next: AgentB plans the install", "Done when: x"))
    assert warns("Next: AgentB sends the plan", "Done when: x") == []   # plan as a noun is fine
    assert any("one owner" in x for x in warns("Next: Order the frames", "Done when: x"))
    assert any("Done when" in x for x in warns("Next: AgentA orders the frames"))
    long_one = "Next: AgentA orders " + "the frames and then " * 12
    assert any("outcome" in x for x in warns(long_one, "Done when: x"))
    mine = warns("Next: Alex measures the stairwell rail", "Done when: length in the folder")
    assert any("First step" in x for x in mine) and any("Context" in x for x in mine)
    assert warns("Next: Alex measures the rail", "Done when: x", "Context: shop",
                 "First step: take the tape off the bench") == []


def test_vague_verb_reads_tenses_and_the_verb_position():
    assert L.vague_verb("AgentA is handling it") == ""          # third word: not its verb
    assert L.vague_verb("AgentA handles the refund") == "handles"
    assert L.vague_verb("Work on the site") == "work on"
    assert L.vague_verb("AgentA looks into the flicker") == "looks into"
    assert L.vague_verb("AgentA calls the supplier") == ""


# ---------------------------------------------------------------- links (Blocked by: L-n)

def test_only_a_value_of_loop_references_is_a_link():
    assert L.after_refs("L-6 (his Confirm tap first)") == ["L-6"]
    assert L.after_refs("AgentB/L-12, L-3") == ["AgentB/L-12", "L-3"]
    assert L.after_refs("AgentB L-12 and AgentB@othermac/L-2") == ["AgentB/L-12", "AgentB/L-2"]
    for old in ("Alex (L-21 listing must be live first)", "external: Shop/Quest (results, L-1)",
                "AgentB", "external: Wade", "none"):
        assert L.after_refs(old) == []


def _graph(files, complete=False):
    g = L.dep_graph({k: L.parse(v, owner=OWNER, me=k)["loops"] for k, v in files.items()})
    return g


def test_resolve_held_released_missing_someday_unknown_and_cycles():
    a = HEAD + loop(1, "Order") + loop(2, "Hang", "Blocked by: L-1") + \
        loop(3, "Wait on a gone loop", "Blocked by: L-99") + \
        loop(4, "Other Mac", "Blocked by: AgentZ/L-1") + \
        loop(5, "Cycle one", "Blocked by: L-6") + loop(6, "Cycle two", "Blocked by: L-5") + \
        loop(7, "After someday", "Blocked by: L-8") + \
        "### L-8 Later\n- Waits on: self\n- Status: someday\n\n"
    g = _graph({"AgentA": a})
    r = L.resolve_after(g, "agenta/L-2")
    assert r["state"] == "held" and r["waiting"] == ["agenta/L-1"]
    assert L.resolve_after(g, "agenta/L-3")["state"] == "released"      # its agent has no L-99
    assert L.resolve_after(g, "agenta/L-4")["state"] == "held"          # no Mac answered for AgentZ
    done = L.resolve_after(g, "agenta/L-4", complete=True)
    assert done["state"] == "released" and done["no_agent"] == ["agentz/L-1"]
    assert "no Mac has that agent" in L.after_warnings("L-4", done)[0]
    c = L.resolve_after(g, "agenta/L-5")
    assert c["state"] == "held" and set(c["cycle"]) == {"agenta/L-5", "agenta/L-6"}
    assert "waiting on each other" in L.after_warnings("L-5", c)[0]
    s = L.resolve_after(g, "agenta/L-7")
    assert s["state"] == "held" and s["someday"] == ["agenta/L-8"]
    assert L.resolve_after(g, "agenta/L-1")["state"] == ""


def test_links_across_agents_and_aliases():
    a = HEAD + loop(1, "Order")
    b = "# Open loops: AgentB\n\n## Open\n\n" + loop(1, "Hang", "Blocked by: aa/L-1")
    g = L.dep_graph({"AgentA": L.parse(a)["loops"], "AgentB": L.parse(b)["loops"]},
                    aliases={"aa": "AgentA"})
    assert L.resolve_after(g, "agentb/L-1")["state"] == "held"
    closed = a.replace("- Status: open", "- Status: closed 2026-12-08 by AgentA")
    g2 = L.dep_graph({"AgentA": L.parse(closed)["loops"], "AgentB": L.parse(b)["loops"]},
                     aliases={"aa": "AgentA"})
    assert L.resolve_after(g2, "agentb/L-1")["state"] == "released"


def test_outcomes_flag_one_with_no_live_next_action():
    text = HEAD + loop(1, "Order", "Next: AgentA orders frames", "Done when: x",
                       "Outcome: Wall hung", "Project: Shop") + \
        loop(2, "Hang", "Next: Alex hangs them", "Blocked by: L-1", "Outcome: wall  HUNG") + \
        loop(3, "Paint", "Outcome: Room painted", "Blocked by: L-1")
    outs = L.outcomes(L.parse(text, owner=OWNER)["loops"])
    wall = next(o for o in outs if o["outcome"] == "Wall hung")
    assert wall["live"] == ["L-1"] and wall["held"] == ["L-2"] and wall["project"] == "Shop"
    assert "no_live_next" not in wall
    room = next(o for o in outs if o["outcome"] == "Room painted")
    assert room["no_live_next"] is True


# ---------------------------------------------------------------- the roll-up, the round, the pass

@pytest.fixture()
def fl(tmp_path, monkeypatch):
    d = tmp_path / "fleet"
    d.mkdir()
    for name, path in {"FLEET_DIR": d, "PERSONAS": d / "personas.json", "HOSTS": d / "hosts.json",
                       "MESSAGES_LOG": d / "messages.jsonl", "LOOP_NOTE_LOCKS": d / "locks",
                       "LOOP_GATE_LOG": d / "loop-gate.jsonl", "DEPS_STATE": d / "deps.json",
                       "TASKS_LEDGER": d / "task-bounces.json", "INBOX_DIR": d / "inbox"}.items():
        monkeypatch.setattr(fleet, name, path)
    monkeypatch.setattr(fleet, "_this_machine", lambda: "testmac")
    monkeypatch.setattr(fleet, "_hosts", lambda: {})
    monkeypatch.setattr(fleet, "_moved_machine", lambda ref: "")
    monkeypatch.setenv("FLEET_OWNER_NAME", OWNER)
    monkeypatch.delenv("FLEET_TASKS_CLARIFIER", raising=False)
    monkeypatch.delenv("FLEET_TASK_LOOP_RULE", raising=False)
    monkeypatch.delenv("FLEET_GTD_LOOP_RULE", raising=False)
    cfg = {}
    monkeypatch.setattr(fleet, "_fleet_config", lambda: cfg)
    folders = {}
    for name in ("AgentA", "AgentB"):
        folders[name] = tmp_path / name
        folders[name].mkdir()
    (d / "personas.json").write_text(json.dumps(
        {f"s-{n}": {"name": n, "cwd": str(f)} for n, f in folders.items()}))

    class O:
        pass
    o = O()
    o.cfg, o.folders, o.told = cfg, folders, []
    o.tell = lambda agent, machine, text, wake=True, kind="": o.told.append((agent, text, wake))

    def write(name, text):
        (folders[name] / "OPEN_LOOPS.md").write_text(text)
    o.write = write
    o.events = lambda: [json.loads(x) for x in (d / "loop-gate.jsonl").read_text().splitlines()] \
        if (d / "loop-gate.jsonl").exists() else []
    return o


ORDER = loop(1, "Order the frames", "Next: AgentA orders the frames", "Done when: order saved")
HANG = loop(2, "Hang the frames", "Blocked by: L-1", "Question: Can you hang the frames Saturday?",
            "Next: Alex hangs the frames", "Done when: photo in the folder", "Context: shop",
            "First step: carry the box to the wall", waits=OWNER)


def _feed(rows):
    return loopfeed.classify(rows, now=T0, fresh_days=100000, review_gate="off")


def test_a_dependent_step_is_held_out_of_the_round_until_its_link_closes(fl):
    fl.write("AgentA", HEAD + ORDER + HANG)
    roll = fleet._loops_rollup("owner", "", "all", "all", cap=0, keep_graph=True)
    row = next(r for r in roll["loops"] if r["ref"] == "AgentA/L-2")
    assert row["blocked_by"] == "L-1" and row["after_waiting"] == ["agenta/L-1"]
    assert row["after"] == ["L-1"] and row["first_step"].startswith("carry")
    res = _feed(roll["loops"])
    assert res["items"] == [] and res["excluded"] == {"blocked-by": 1}
    assert fleet._deps_pass(roll["graph"], roll["graph_complete"], T0, tell=fl.tell) == []

    fl.write("AgentA", HEAD + ORDER.replace("- Status: open", "- Status: closed 2026-12-08 by AgentA")
             + HANG)
    roll = fleet._loops_rollup("owner", "", "all", "all", cap=0, keep_graph=True)
    row = next(r for r in roll["loops"] if r["ref"] == "AgentA/L-2")
    assert "blocked_by" not in row and row["after_released"] is True
    res = _feed(roll["loops"])
    assert [i["ref"] for i in res["items"]] == ["AgentA@testmac/L-2"], res
    assert res["items"][0]["line"] == "Can you hang the frames Saturday?"   # what he hears: as before
    ev = fleet._deps_pass(roll["graph"], roll["graph_complete"], T0 + 600, tell=fl.tell)
    assert [e["event"] for e in ev] == ["dep-released"] and ev[0]["ref"] == "AgentA/L-2"
    assert fl.told[-1][0] == "AgentA" and "L-2" in fl.told[-1][1] and fl.told[-1][2] is True
    assert "dep-released" in [e["event"] for e in fl.events()]
    assert fleet._deps_pass(roll["graph"], True, T0 + 1200, tell=fl.tell) == []   # told once


def test_the_blocked_filter_and_agent_loops_see_the_release(fl):
    fl.write("AgentA", HEAD + ORDER.replace("- Status: open", "- Status: closed 2026-12-08 by AgentA")
             + HANG)
    r = fleet._loops_rollup_local("owner", "no", OWNER, "all")
    assert [x["ref"] for x in r["loops"]] == ["AgentA/L-2"]
    view = fleet._agent_loops_local("AgentA")
    lp = view["loops"][0]
    assert lp["after_released"] is True and lp["blocked_by"] is None and lp["after"] == ["L-1"]


def test_a_link_to_another_agents_loop_and_a_cycle_are_told_to_their_agents(fl):
    fl.write("AgentA", HEAD + ORDER + loop(3, "One", "Blocked by: L-4") +
             loop(4, "Two", "Blocked by: L-3"))
    fl.write("AgentB", "# Open loops: AgentB\n\n## Open\n\n" +
             loop(1, "Paint", "Blocked by: AgentA/L-1", waits=OWNER))
    roll = fleet._loops_rollup("", "", "all", "all", cap=0, keep_graph=True)
    b = next(r for r in roll["loops"] if r["ref"] == "AgentB/L-1")
    assert b["after_waiting"] == ["agenta/L-1"]
    ev = fleet._deps_pass(roll["graph"], True, T0, tell=fl.tell)
    cyc = [e for e in ev if e["event"] == "dep-cycle"]
    assert {e["ref"] for e in cyc} == {"AgentA/L-3", "AgentA/L-4"}
    assert all(not w for _, _, w in fl.told)                    # told, not woken
    n = len(fl.told)
    assert fleet._deps_pass(roll["graph"], True, T0 + 600, tell=fl.tell) == [] and len(fl.told) == n
    again = fleet._deps_pass(roll["graph"], True, T0 + fleet.DEPS_RETELL_S + 1, tell=fl.tell)
    assert len([e for e in again if e["event"] == "dep-cycle"]) == 2    # a day later, once more


def test_rows_held_on_one_mac_are_released_with_every_macs_graph():
    here = {"agents": {"agentb": "m1"}, "names": {"agentb": "AgentB"},
            "open": {"agentb/L-1": ["agenta/L-1"]}, "someday": [], "alias": {}}
    there_open = {"agents": {"agenta": "m2"}, "names": {"agenta": "AgentA"},
                  "open": {"agenta/L-1": []}, "someday": [], "alias": {}}
    row = {"ref": "AgentB/L-1", "blocked_by": "AgentA/L-1", "after": ["AgentA/L-1"],
           "after_waiting": ["agenta/L-1"]}
    g, complete = fleet._loops_graph_merge([{"graph": here}, {"graph": there_open}], {})
    assert complete and fleet._loops_after_rows([dict(row)], g, complete)[0]["blocked_by"]
    there_closed = dict(there_open, open={})
    g, complete = fleet._loops_graph_merge([{"graph": here}, {"graph": there_closed}], {})
    out = fleet._loops_after_rows([dict(row)], g, complete)[0]
    assert "blocked_by" not in out and out["after_released"] and "after_waiting" not in out
    g, complete = fleet._loops_graph_merge([{"graph": here}, {}], {})     # older code: no graph
    assert not complete
    g, complete = fleet._loops_graph_merge([{"graph": here}], {"m2": "timeout"})
    assert not complete and fleet._loops_after_rows([dict(row)], g, complete)[0]["blocked_by"]


def test_the_existing_blocked_by_forms_are_untouched(fl):
    fl.write("AgentA", HEAD + loop(1, "Wait", "Blocked by: Alex (L-21 must be live first)",
                                   waits="AgentB") +
             loop(2, "Ext", "Blocked by: external: Wade (reply, L-1)", waits=OWNER))
    roll = fleet._loops_rollup("", "", "all", "all", cap=0)
    for r in roll["loops"]:
        assert r["blocked_by"] and not any(k.startswith("after") for k in r)


# ---------------------------------------------------------------- ask_owner fields

def test_ask_fields_are_kept_and_written_onto_the_fleet_made_loop():
    rec = {"id": "A-7", "created": T0, "text": "Can you measure the rail Saturday?",
           **asks.task_values(project="Shop refresh", outcome="Rail lights installed",
                              done_when="length in the folder", first_step="tape in the car")}
    fields = asks.loop_fields(rec, OWNER, "2026-12-08")
    labels = [k for k, _ in fields]
    assert labels.index("Project") < labels.index("Status")
    assert ("First step", "tape in the car") in fields and ("Done when", "length in the folder") in fields
    text = L.add_loop(HEAD, "L-1", fields, "Measure the rail")
    lp = L.parse(text, owner=OWNER)["loops"][0]
    assert lp["outcome"] == "Rail lights installed" and lp["first_step"] == "tape in the car"
    assert asks.task_values(project="  ", outcome="") == {}


def test_ask_owner_records_and_returns_the_task_fields(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEET_CLARIFY_FILTER", "off")
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "INBOX_DIR", tmp_path / "inbox")
    monkeypatch.setattr(fleet, "MESSAGES_LOG", tmp_path / "messages.jsonl")
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {"machine": "testmac", "persona": "operator"})
    monkeypatch.setattr(fleet, "_this_machine", lambda: "testmac")
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "OP")
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: True)
    monkeypatch.setattr(fleet, "_ble_hub", lambda: (None, None))
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    monkeypatch.setattr(fleet, "_auto_wake", lambda sid, reason="", driven="": {"status": "woken"})
    who = {"trust": "verified", "session_id": "s1", "name": "AgentA", "machine": "testmac"}
    out = fleet._ask_owner_local(who, "Can you measure the rail Saturday?", ["OPEN_LOOPS.md"],
                                 now=T0, context="shop", shape="quick",
                                 task={"outcome": "Rail lights installed",
                                       "first_step": "tape in the car", "bogus": "x"})
    assert out["ok"] and out["task"] == {"outcome": "Rail lights installed",
                                         "first_step": "tape in the car"}
    rec = json.loads((tmp_path / "asks.json").read_text())["asks"][out["id"]]
    assert rec["outcome"] == "Rail lights installed" and "bogus" not in rec


# ---------------------------------------------------------------- the clarifier's bounce

CLAR = {"trust": "verified", "session_id": "c1", "name": "Clarifier", "machine": "testmac"}
SRC = {"trust": "verified", "session_id": "s-AgentA", "name": "AgentA", "machine": "testmac"}


def test_no_clarifier_is_named_by_default_and_others_are_refused(fl):
    r = fleet._task_bounce_local(CLAR, "AgentA", "the stairwell", "verb", now=T0, tell=fl.tell)
    assert r["refused"] == "no_clarifier" and fl.told == []
    fl.cfg["tasks"] = {"clarifier": "Clarifier"}
    r = fleet._task_bounce_local(SRC, "AgentB", "x", "verb", now=T0, tell=fl.tell)
    assert r["refused"] == "not_clarifier"
    assert fleet._task_bounce_local(CLAR, "AgentA", "x", "", now=T0, tell=fl.tell)["refused"] == \
        "no_missing"
    assert fleet._task_bounce_local(CLAR, "Nobody", "x", "verb", now=T0, tell=fl.tell)["refused"] == \
        "unknown_source"


def test_bounce_resubmit_twice_then_it_goes_to_the_owner(fl):
    fl.cfg["tasks"] = {"clarifier": "Clarifier"}
    r = fleet._task_bounce_local(CLAR, "AgentA", "Figure out the stairwell", ["verb", "done when"],
                                 "Which rail?", now=T0, tell=fl.tell)
    assert r["ok"] and r["id"] == "T-1" and r["bounces"] == 1
    agent, text, wake = fl.told[-1]
    assert agent == "AgentA" and wake and "[task bounced T-1]" in text and "done when:" in text
    assert "bounce 1 of 2" in text and "task_resubmit" in text and "Alex" in text
    assert "—" not in text
    bad = fleet._task_resubmit_local(dict(CLAR, name="AgentB"), "T-1", "x", now=T0, tell=fl.tell)
    assert bad["refused"] == "not_source"
    ok = fleet._task_resubmit_local(SRC, "T-1", "Measure the stairwell rail", now=T0 + 60,
                                    tell=fl.tell)
    assert ok["ok"] and fl.told[-1][0] == "Clarifier" and "[task resubmitted T-1]" in fl.told[-1][1]
    assert fleet._task_resubmit_local(SRC, "T-1", "again", now=T0 + 61, tell=fl.tell)["refused"] == \
        "not_bounced"
    # the same words again without the id still count against T-1
    r2 = fleet._task_bounce_local(CLAR, "AgentA", "Measure the stairwell rail", "first step",
                                  now=T0 + 120, tell=fl.tell)
    assert r2["id"] == "T-1" and r2["bounces"] == 2
    fleet._task_resubmit_local(SRC, "T-1", "Measure the rail with the tape", now=T0 + 180,
                               tell=fl.tell)
    r3 = fleet._task_bounce_local(CLAR, "AgentA", "Measure the rail with the tape", "first step",
                                  item_id="T-1", now=T0 + 240, tell=fl.tell)
    assert r3["escalated"] and r3["bounces"] == 2
    assert "[task to Alex T-1]" in fl.told[-1][1] and "ask_owner" in fl.told[-1][1]
    assert fleet._task_bounce_local(CLAR, "AgentA", "x", "verb", item_id="T-1", now=T0 + 300,
                                    tell=fl.tell)["refused"] == "escalated"
    rec = json.loads(fleet.TASKS_LEDGER.read_text())["items"]["T-1"]
    assert rec["state"] == "escalated" and len(rec["bounces"]) == 2 and rec["resubmits"] == 2
    kinds = [e["event"] for e in fl.events()]
    assert kinds.count("task-bounced") == 2 and "task-escalated" in kinds


def test_the_clarifier_can_come_from_the_environment(fl, monkeypatch):
    monkeypatch.setenv("FLEET_TASKS_CLARIFIER", "Clarifier")
    assert fleet._task_clarifier() == "Clarifier"
    monkeypatch.setenv("FLEET_TASKS_CLARIFIER", "")
    fl.cfg["tasks"] = {"clarifier": "Clarifier"}
    assert fleet._task_clarifier() == ""                         # set at all: the env wins


# ---------------------------------------------------------------- the standard text, gated

def test_the_task_lines_join_the_block_only_with_the_gate(fl):
    before = L.block(OWNER, gtd=True)
    assert L.TASK_MARKER not in before and L.TASK_MARKER not in L.block(OWNER)
    on = L.block(OWNER, task=True)
    assert on.startswith(before) and L.TASK_MARKER in on and L.GTD_MARKER in on
    assert "OWNER" not in on and "—" not in on and "–" not in on
    folder = fl.folders["AgentA"]
    assert L.TASK_MARKER not in fleet._loops_block(str(folder), OWNER)
    fl.cfg["task_loop_rule"] = True
    assert L.TASK_MARKER in fleet._loops_block(str(folder), OWNER)
    fl.cfg["task_loop_rule"] = False
    (folder / "CLAUDE.md").write_text("x\n" + on)                # already rolled out: kept
    assert L.TASK_MARKER in fleet._loops_block(str(folder), OWNER)


def test_the_mcp_tools_have_the_task_parameters():
    pytest.importorskip("mcp.server.fastmcp")
    import asyncio
    tools = {t.name: t for t in asyncio.run(fleet.build_mcp().list_tools())}
    assert {"project", "outcome", "done_when", "first_step"} <= set(
        tools["ask_owner"].inputSchema["properties"])
    assert set(tools["task_bounce"].inputSchema["properties"]) == {
        "source", "item", "missing", "reason", "item_id", "loop_id", "source_machine"}
    assert set(tools["task_resubmit"].inputSchema["properties"]) == {"item_id", "item"}


def test_the_release_pass_runs_on_the_clock_at_most_every_ten_minutes(fl, monkeypatch):
    fl.write("AgentA", HEAD + ORDER + HANG)
    calls = []
    real = fleet._loops_rollup
    monkeypatch.setattr(fleet, "_loops_rollup", lambda *a, **k: calls.append(1) or real(*a, **k))
    monkeypatch.setattr(fleet, "_DEPS_SEEN", {"at": 0.0})
    assert fleet._cw_deps({}, T0)["status"] == "started"
    assert fleet._DEPS_LOCK.acquire(timeout=10)
    fleet._DEPS_LOCK.release()
    assert calls == [1] and json.loads(fleet.DEPS_STATE.read_text())["held"] == {
        "agenta/L-2": {"waiting": ["agenta/L-1"], "since": pytest.approx(fleet.time.time(), abs=60)}}
    assert fleet._cw_deps({}, T0 + 60)["status"] == "skip"
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: False)
    monkeypatch.setattr(fleet, "_cw_reconcile", lambda e, now: {"status": "skip"})
    assert "deps" not in fleet._clockwork_minute(T0 + 9999)
