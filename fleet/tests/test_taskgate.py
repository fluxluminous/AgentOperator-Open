"""The task gate (Dec 12, 2026; taskgate.py): a task for the owner that fails the Dec 8 task-writing
rule is held out of his round and handed to the clarifier by the fleet itself, released when it
passes or after the bound with a flag. Temp files, an injected clock and a recorder for agent
messages; nothing reaches a session, a phone or another Mac. Names are made up (owner Alex)."""
import json

import pytest

import fleet
import loopfeed
import taskgate as G

T0 = 1_800_000_000.0
OWNER = "Alex"
AGENTS = ["AgentA", "AgentB", "Clarifier"]
GOOD = {"next": "Alex solders the driver board", "done_when": "the board lights on the bench",
        "first_step": "take the iron off the shelf at the shop bench", "context": "shop"}
CLAR = {"trust": "verified", "session_id": "c1", "name": "Clarifier", "machine": "testmac"}


def row(n, agent="AgentA", **kw):
    r = {"ref": f"{agent}/L-{n}", "machine": "testmac", "title": f"Loop {n}", "waits_on": OWNER,
         "since": "2026-12-12", "closes_when": "done", "question": f"Question {n}?"}
    r.update(kw)
    return r


def vague(n, agent="AgentA", **kw):
    return row(n, agent, next="Alex figures out the stairwell", **kw)


def roll(*rows):
    return {"loops": list(rows), "owner": OWNER,
            "summary": {f"{a}@testmac": {} for a in AGENTS}}


@pytest.fixture()
def fl(tmp_path, monkeypatch):
    d = tmp_path / "fleet"
    d.mkdir()
    for name, path in {"FLEET_DIR": d, "LOOP_GATE_LOG": d / "loop-gate.jsonl",
                       "TASKS_LEDGER": d / "task-bounces.json", "TASK_GATE_STATE": d / "task-gate.json",
                       "LIVE_ROUNDS_LOG": d / "live-rounds.jsonl", "LOOP_NOTE_LOCKS": d / "locks"}.items():
        monkeypatch.setattr(fleet, name, path)
    monkeypatch.setattr(fleet, "_this_machine", lambda: "testmac")
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: True)
    monkeypatch.setattr(fleet, "_where", lambda ref, machine="": ("", None))
    monkeypatch.setenv("FLEET_OWNER_NAME", OWNER)
    for k in ("FLEET_TASKS_CLARIFIER", "FLEET_TASKS_GATE"):
        monkeypatch.delenv(k, raising=False)
    cfg = {"tasks": {"clarifier": "Clarifier", "gate": "enforce"}}
    monkeypatch.setattr(fleet, "_fleet_config", lambda: cfg)

    class O:
        pass
    o = O()
    o.cfg, o.told, o.dir = cfg, [], d
    o.tell = lambda agent, machine, text, wake=True, kind="": o.told.append((agent, text, kind))
    monkeypatch.setattr(fleet, "_loops_tell", o.tell)
    o.events = lambda: [json.loads(x) for x in (d / "loop-gate.jsonl").read_text().splitlines()] \
        if (d / "loop-gate.jsonl").exists() else []
    o.rows = lambda r, now: fleet._task_gate_rows(r, now)
    return o


def classify(rows, now):
    return loopfeed.classify(rows, [], [], {}, now, owner=OWNER)


# ---------------------------------------------------------------- what is a task, the check

def test_the_check_is_the_dec_8_rule_and_only_on_his_tasks():
    assert G.is_task(row(1, **GOOD), OWNER, AGENTS) and G.failures(row(1, **GOOD), OWNER, AGENTS) == []
    v = vague(2)
    assert G.is_task(v, OWNER, AGENTS)
    assert set(G.missing(G.failures(v, OWNER, AGENTS))) == {"verb", "done_when", "first_step", "context"}
    # a Next owned by an agent is not his task; nobody named counts as his (the loop waits on him)
    assert not G.is_task(row(3, next="AgentB sends the draft"), OWNER, AGENTS)
    nobody = row(4, next="Solder the board")
    assert G.is_task(nobody, OWNER, AGENTS) and "owner" in G.missing(G.failures(nobody, OWNER, AGENTS))
    # plain questions and loops with no Next line are not tasks; a quick to-do is
    assert not G.is_task(vague(5, shape="quick"), OWNER, AGENTS)
    assert not G.is_task(vague(6, shape="conversation"), OWNER, AGENTS)
    assert not G.is_task(row(7), OWNER, AGENTS)
    assert G.is_task(vague(8, shape="quick", kind="to-do"), OWNER, AGENTS)
    # Outcome is not required (the Dec 8 rule asks for it only past one line)
    assert "outcome" not in G.missing(G.failures(row(9, **GOOD), OWNER, AGENTS))


def test_modes_default_off():
    assert G.mode_of(None) == "off" and G.mode_of("") == "off" and G.mode_of("report") == "report"
    assert G.mode_of(True) == "enforce" and G.mode_of("on") == "enforce" and G.mode_of("weird") == "off"


# ---------------------------------------------------------------- hold, bounce once, release

def test_vague_task_is_held_and_handed_over_once(fl):
    r = roll(vague(1), row(2, **GOOD))
    out = fl.rows(r, T0)
    assert "task_hold" in out[0] and "task_hold" not in out[1]
    res = classify(out, T0)
    assert [i["ref"] for i in res["items"]] == ["AgentA@testmac/L-2"]
    assert res["excluded"].get("task-unclear") == 1
    assert res["gate"]["held"]["task-unclear"] == 1 if "gate" in res else True
    held = [x for x in res["all"] if x["ref"] == "AgentA@testmac/L-1"][0]
    assert held["why"] == "task-unclear" and held["held"]["task_gate"]["missing"]
    to = [t[0] for t in fl.told]
    assert to == ["AgentA", "Clarifier"]
    assert "[task held L-1]" in fl.told[0][1] and "figures out" in fl.told[0][1]
    assert "task_bounce" in fl.told[1][1] and "T-1" in fl.told[1][1]
    assert all("—" not in t[1] for t in fl.told)
    led = json.loads(fleet.TASKS_LEDGER.read_text())["items"]["T-1"]
    assert led["state"] == "held" and led["source"] == "AgentA" and led["loop_id"] == "L-1"
    # later reads (past the pass interval) never tell anyone again
    for k in range(1, 5):
        fl.rows(r, T0 + k * 600)
    assert len(fl.told) == 2
    assert [e["event"] for e in fl.events()].count("task-held") == 1
    # the clarifier can send it back through the existing path with the fleet's T-n id
    b = fleet._task_bounce_local(CLAR, "AgentA", "Alex figures out the stairwell", ["verb"],
                                 item_id="T-1", now=T0 + 3000, tell=fl.tell)
    assert b["ok"] and b["id"] == "T-1" and fl.told[-1][0] == "AgentA"


def test_fixed_task_is_released(fl):
    fl.rows(roll(vague(1)), T0)
    fixed = row(1, **GOOD)
    out = fl.rows(roll(fixed), T0 + 600)
    assert "task_hold" not in out[0] and "task_released" not in out[0]
    assert [i["ref"] for i in classify(out, T0 + 600)["items"]] == ["AgentA@testmac/L-1"]
    ev = [e for e in fl.events() if e["event"] == "task-released"]
    assert ev and ev[0]["why"] == "fixed"
    assert json.loads(fleet.TASKS_LEDGER.read_text())["items"]["T-1"]["state"] == "released"
    assert fleet._task_gate_status()["held"] == []


def test_timeout_releases_with_a_flag_and_does_not_hold_again(fl):
    r = roll(vague(1))
    fl.rows(r, T0)
    assert "task_hold" in fl.rows(r, T0 + 23 * 3600)[0]
    out = fl.rows(r, T0 + 24 * 3600 + 1)
    assert "task_hold" not in out[0] and out[0]["task_released"]["why"] == "timeout"
    res = classify(out, T0 + 24 * 3600 + 1)
    assert res["items"][0]["task_gate_released"]["why"] == "timeout"
    out2 = fl.rows(r, T0 + 30 * 3600)
    assert "task_hold" not in out2[0]
    assert [e["why"] for e in fl.events() if e["event"] == "task-released"] == ["timeout"]
    assert len(fl.told) == 2  # no new notes on the release
    assert fleet._task_gate_status()["released_by_timeout"] == ["AgentA@testmac/L-1"]


def test_questions_blocks_and_what_is_in_front_of_him_are_untouched(fl):
    q = vague(1, shape="quick")
    c = vague(2, shape="conversation")
    plain = row(3)
    front = vague(4)
    fleet.LIVE_ROUNDS_LOG.write_text(json.dumps(
        {"ts": T0 - 30, "event": "round-ready", "round": "r1", "agent": "AgentA", "loop": "L-4"}) + "\n")
    out = fl.rows(roll(q, c, plain, front), T0)
    assert not any("task_hold" in x for x in out) and fl.told == []
    # once that round ended, it is checked like any other
    with fleet.LIVE_ROUNDS_LOG.open("a") as f:
        f.write(json.dumps({"ts": T0 + 10, "event": "round-end", "round": "r1"}) + "\n")
    out = fl.rows(roll(q, c, plain, front), T0 + 600)
    assert ["task_hold" in x for x in out] == [False, False, False, True]


def test_clarifiers_own_task_is_not_bounced_to_itself(fl):
    out = fl.rows(roll(vague(1, agent="Clarifier")), T0)
    assert "task_hold" in out[0]
    assert [t[0] for t in fl.told] == ["Clarifier"] and "task_bounce" not in fl.told[0][1]
    assert not fleet.TASKS_LEDGER.exists()
    for k in range(1, 4):
        fl.rows(roll(vague(1, agent="Clarifier")), T0 + k * 600)
    assert len(fl.told) == 1


def test_no_clarifier_holds_and_tells_only_its_agent(fl):
    fl.cfg["tasks"] = {"gate": "enforce"}
    out = fl.rows(roll(vague(1)), T0)
    assert "task_hold" in out[0] and [t[0] for t in fl.told] == ["AgentA"]
    assert "clarifier" not in fl.told[0][1]


def test_report_mode_holds_nothing_and_tells_nobody(fl):
    fl.cfg["tasks"]["gate"] = "report"
    out = fl.rows(roll(vague(1), vague(2, agent="AgentB"), row(3, **GOOD)), T0)
    assert not any("task_hold" in x for x in out) and fl.told == []
    rep = fleet._task_gate_status()["report"]
    assert rep["would_hold"] == 2 and rep["tasks"] == 3 and rep["mode"] == "report"
    assert rep["by_agent"] == {"AgentA@testmac": 1, "AgentB@testmac": 1}


def test_off_touches_nothing(fl):
    fl.cfg["tasks"] = {"clarifier": "Clarifier"}
    r = roll(vague(1))
    assert fl.rows(r, T0) is r["loops"] and not fleet.TASK_GATE_STATE.exists()


def test_a_mac_that_did_not_answer_keeps_its_holds(fl):
    r = roll(vague(1))
    fl.rows(r, T0)
    gone = dict(roll(), unreachable={"testmac": "timeout"})
    fl.rows(gone, T0 + 600)
    assert "task_hold" in fl.rows(r, T0 + 1200)[0]
    assert not [e for e in fl.events() if e["event"] == "task-released"]
