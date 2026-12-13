"""The round's refresh (H-039, Casey, Dec 7, 2026, about 4:30 PM: [the owner's words, omitted]
). fleet.py
loop-refresh asks the agents of the round's stops (once per agent per window) through the inbox
and the safe wake, as a fleet service note (never his words); the bridge's feed reads mark a loop
its agent changed since as refreshed and log what each agent did.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_round_refresh.py -q
"""
import json
import sys
import time
from datetime import date
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
import loopfeed as F  # noqa: E402

T = date.today().isoformat()

BIZ = f"""# Open loops: DeskBot

## Open

### L-1 Board finish
- Waits on: Casey
- Since: {T}
- Closes when: he picks
- Question: Matte or gloss for the boards?
- Status: open

### L-2 Booth budget
- Waits on: Casey
- Since: {T}
- Closes when: he sets it
- Question: What is the booth budget?
- Status: open

### L-3 Logo color
- Waits on: Casey
- Since: {T}
- Closes when: he picks
- Question: Blue or green logo?
- Status: open
"""


@pytest.fixture()
def fl(tmp_path, monkeypatch):
    dd = tmp_path / "fleet"
    dd.mkdir()
    for name, path in {"FLEET_DIR": dd, "STATUS_LOG": dd / "status.jsonl",
                       "PERSONAS": dd / "personas.json", "LINEAGE": dd / "lineage.json",
                       "MESSAGES_LOG": dd / "messages.jsonl", "HOSTS": dd / "hosts.json",
                       "LOOP_NOTE_LOCKS": dd / "locks", "INBOX_DIR": dd / "inbox",
                       "LOOP_GATE_STATE": dd / "loop-gate-state.json",
                       "LOOP_GATE_LOG": dd / "loop-gate.jsonl",
                       "LOOP_REFRESH_STATE": dd / "loop-refresh-state.json",
                       "LOOP_DISMISSED": dd / "loop-dismissed.json",
                       "LOOP_ANSWERS": dd / "loop-answers.json"}.items():
        monkeypatch.setattr(fleet, name, path)
    monkeypatch.setattr(fleet, "_this_machine", lambda: "testmac")
    monkeypatch.setattr(fleet, "_hosts", lambda: {})
    woke = []
    monkeypatch.setattr(fleet, "_spawn_autowake", lambda sid, watch=False: woke.append(sid))
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    f = tmp_path / "DeskBot"
    f.mkdir()
    (f / "OPEN_LOOPS.md").write_text(BIZ)
    (dd / "personas.json").write_text(json.dumps({"biz-sid": {"name": "DeskBot", "cwd": str(f)}}))
    fleet._biz = f
    fleet._woke = woke
    return fleet


def feed(fl, now=None):
    roll = fl._loops_rollup_local("owner", "", None, "all")
    st = fl._json_file(fl.LOOP_REFRESH_STATE)
    return F.classify(roll["loops"], [], [], {}, now or time.time(),
                      refresh=F.refresh_index(st if isinstance(st, dict) else {}))


def target(res, agent="DeskBot", ids=("L-1", "L-2")):
    its = [i for i in res["items"] if i["agent"] == agent and i["id"] in ids]
    return {"agent": agent, "machine": "testmac", "ids": [i["id"] for i in its],
            "snap": {i["ref"]: {"sig": i["sig"], "conf": i["confirmed"]} for i in its}}


def events(fl):
    return [json.loads(x) for x in fl.LOOP_GATE_LOG.read_text().splitlines()]


def told():
    out = []

    def tell(agent, machine, text, wake=True, kind="loop-gate"):
        out.append({"agent": agent, "machine": machine, "text": text, "wake": wake, "kind": kind})
        return {"ok": True, "sid": "biz-sid"}
    return out, tell


# ------------------------------------------------------------------ the request

def test_the_request_says_what_to_do_per_loop_and_nothing_else():
    t = F.refresh_text(["L-1", "L-2"], "Casey")
    assert t.startswith("[Lightning round refresh] Casey just started Lightning round")
    assert "L-1, L-2" in t
    for must in ("close it or fix its Waits on", "rewrite its one Question line",
                 "standing alone and answerable cold by voice", "loop_confirm",
                 "Edit only your own OPEN_LOOPS.md", "Do not message Casey", "do not use ask_owner",
                 "start no other work", "Be quick", "[quiet]", "never ask him again",
                 "Kind: conversation"):
        assert must in t, must
    assert "—" not in t and "–" not in t  # no em or en dashes
    assert len(t) < 1200  # short: it rides in every asked agent's context


def test_each_agent_is_asked_once_with_its_stops_and_the_state_is_kept(fl):
    res = feed(fl)
    out, tell = told()
    now = time.time()
    r = fl._loop_refresh([target(res)], "round-tap", now, fl._loops_cfg(), tell=tell)
    assert r["ok"] and r["asked"] == 1 and r["skipped"] == {}
    assert len(out) == 1 and out[0]["agent"] == "DeskBot" and out[0]["wake"] is True
    assert out[0]["kind"] == "loop-refresh" and "L-1, L-2" in out[0]["text"]
    st = json.loads(fl.LOOP_REFRESH_STATE.read_text())
    e = st["agents"]["deskbot@testmac"]
    assert e["ids"] == ["L-1", "L-2"] and e["at"] == now and len(e["snap"]) == 2
    asked = [x for x in events(fl) if x["event"] == "loop-refresh-asked"]
    assert asked and asked[0]["agent"] == "DeskBot" and asked[0]["why_asked"] == "round-tap"


def test_throttled_within_the_window_then_asked_again(fl):
    res = feed(fl)
    out, tell = told()
    now = time.time()
    cfg = fl._loops_cfg()
    assert cfg["refresh_window_min"] == 30
    fl._loop_refresh([target(res)], "round-tap", now, cfg, tell=tell)
    r = fl._loop_refresh([target(res)], "round-tap", now + 29 * 60, cfg, tell=tell)
    assert r["asked"] == 0 and r["skipped"] == {"recent": 1} and len(out) == 1
    skip = [x for x in events(fl) if x["event"] == "loop-refresh-skipped"]
    assert skip[-1]["why"] == "recent" and skip[-1]["age_min"] == 29
    r = fl._loop_refresh([target(res)], "round-tap", now + 31 * 60, cfg, tell=tell)
    assert r["asked"] == 1 and len(out) == 2


def test_skip_rules_off_log_no_stops_cap_and_a_failed_send(fl):
    res = feed(fl)
    out, tell = told()
    now = time.time()
    cfg = dict(fl._loops_cfg(), refresh="off")
    r = fl._loop_refresh([target(res)], "x", now, cfg, tell=tell)
    assert r["skipped"] == {"off": 1} and out == []
    cfg = dict(fl._loops_cfg(), refresh="log")
    r = fl._loop_refresh([target(res)], "x", now, cfg, tell=tell)
    assert r["asked"] == 1 and out == [] and any(e["event"] == "would-loop-refresh" for e in r["events"])
    assert not fl.LOOP_REFRESH_STATE.exists() or not json.loads(fl.LOOP_REFRESH_STATE.read_text())["agents"]
    cfg = dict(fl._loops_cfg(), refresh_agents_max=1)
    many = [dict(target(res), agent=a) for a in ("DeskBot", "Other", "Third")] + [
        {"agent": "Empty", "machine": "testmac", "ids": [], "snap": {}}]
    r = fl._loop_refresh(many, "x", now, cfg, tell=tell)
    assert r["asked"] == 1 and r["skipped"] == {"cap": 2, "no-stops": 1}
    assert [o["agent"] for o in out] == ["DeskBot"]

    def fails(*a, **k):
        return {"ok": False, "why": "no session for Ghost on testmac"}
    r = fl._loop_refresh([dict(target(res), agent="Ghost")], "x", now, fl._loops_cfg(), tell=fails)
    assert any(e["event"] == "loop-refresh-failed" for e in r["events"])
    assert "ghost@testmac" not in json.loads(fl.LOOP_REFRESH_STATE.read_text())["agents"]  # tried again next round


def test_the_note_is_a_fleet_service_message_never_his_words(fl):
    res = feed(fl)
    r = fl._loop_refresh([target(res)], "round-tap", time.time(), fl._loops_cfg())  # the real tell
    assert r["asked"] == 1
    rows = [json.loads(x) for x in (fl.INBOX_DIR / "biz-sid.jsonl").read_text().splitlines()]
    assert len(rows) == 1 and rows[0]["driven"] == "fleet"
    assert rows[0]["sender"]["trust"] == "service" and rows[0]["sender"]["name"] == "fleet-loops"
    assert rows[0]["text"].startswith("[Lightning round refresh]")
    assert fl._woke == ["biz-sid"]  # the safe wake: never typed over a busy turn
    msg = [json.loads(x) for x in fl.MESSAGES_LOG.read_text().splitlines()]
    assert msg[-1]["kind"] == "loop-refresh" and msg[-1]["sender"] == "fleet-loops"
    # The turn it starts is the fleet's: the wake's prompt, and the hook's view of it.
    prompt = fl._nudge_text(1)
    assert fl._prompt_origin(prompt) == "fleet"
    assert fl._hook_prompt_origin({"prompt": prompt}) == "fleet"
    assert not fl._inbox_has_human("biz-sid")


def test_only_the_bridge_command_line_asks(fl, monkeypatch):
    monkeypatch.setattr(fleet, "_arriving_sender", lambda label, carried="": {"trust": "verified", "name": "DeskBot"})
    assert fl._loop_refresh_caller_ok() is False
    monkeypatch.setattr(fleet, "_arriving_sender", lambda label, carried="": {"trust": "unverified", "over_ssh": True})
    assert fl._loop_refresh_caller_ok() is False
    monkeypatch.setattr(fleet, "_arriving_sender", lambda label, carried="": {"trust": "unverified", "machine": "testmac"})
    assert fl._loop_refresh_caller_ok() is True


# ------------------------------------------------------------------ freshness in the feed

def test_fresh_only_once_the_agent_changed_the_loop(fl):
    res = feed(fl)
    fl._loop_refresh([target(res)], "round-tap", time.time(), fl._loops_cfg(), tell=told()[1])
    res = feed(fl)
    by = {i["id"]: i for i in res["items"]}
    assert by["L-1"]["refresh_asked"] and "refreshed" not in by["L-1"]
    assert "refresh_asked" not in by["L-3"]  # not a stop: never asked
    # L-1 rewritten, L-2 confirmed as it stands
    p = fl._biz / "OPEN_LOOPS.md"
    p.write_text(p.read_text().replace("Matte or gloss for the boards?",
                                       "The printer needs it by Friday: matte or gloss?"))
    me = {"trust": "verified", "session_id": "biz-sid", "name": "DeskBot", "machine": "testmac"}
    assert fl._loop_confirm_local("L-2", "my notes and the ask ledger", me)["ok"]
    res = feed(fl)
    by = {i["id"]: i for i in res["items"]}
    assert by["L-1"]["refreshed"] == by["L-1"]["refresh_asked"]
    assert by["L-1"]["line"] == "The printer needs it by Friday: matte or gloss?"
    assert by["L-2"]["refreshed"]
    row = next(r for r in res["all"] if r["id"] == "L-1")
    assert row["refreshed"]  # the open loops list carries it too


def test_a_rewritten_question_beats_an_older_ask(fl):
    row = {"ref": "DeskBot@m/L-1", "machine": "m", "title": "t", "waits_on": "Casey",
           "question": "New question?", "id": "L-1"}
    assert F.item_line(row, "Old ask?") == ("Old ask?", "ask")
    assert F.item_line(row, "Old ask?", fresh=True) == ("New question?", "question")


def test_results_closed_rewritten_confirmed_untouched_logged_once(fl):
    t0 = time.time()
    res = feed(fl, t0)
    fl._loop_refresh([target(res, ids=("L-1", "L-2", "L-3"))], "round-tap", t0, fl._loops_cfg(), tell=told()[1])
    p = fl._biz / "OPEN_LOOPS.md"
    text = p.read_text().replace("Matte or gloss for the boards?", "Matte or gloss, printer waits?")
    text = text.replace("### L-2 Booth budget\n- Waits on: Casey", "### L-2 Booth budget\n- Waits on: Nora")
    p.write_text(text)
    res = feed(fl, t0 + 60)
    ev = fl._loop_refresh_results(res, t0 + 60, fl._loops_cfg())
    got = {e["id"]: e["outcome"] for e in ev}
    assert got == {"L-1": "rewritten", "L-2": "closed"}
    assert fl._loop_refresh_results(res, t0 + 61, fl._loops_cfg()) == []  # once each
    ev = fl._loop_refresh_results(feed(fl, t0 + 31 * 60), t0 + 31 * 60, fl._loops_cfg())
    assert [(e["id"], e["outcome"]) for e in ev] == [("L-3", "untouched")]
    assert sum(1 for e in events(fl) if e["event"] == "loop-refresh-result") == 3


def test_an_unreachable_mac_decides_nothing():
    snap = {"sig": "a", "conf": ""}
    assert F.refresh_outcome(snap, None) == "closed"
    assert F.refresh_outcome(snap, {"sig": "a", "confirmed": "", "why": "deferred"}) == "out"
    assert F.refresh_outcome(snap, {"sig": "b", "confirmed": ""}) == "rewritten"
    assert F.refresh_outcome(snap, {"sig": "a", "confirmed": "2026-12-07 (by X; checked: y)"}) == "confirmed"
    assert F.refresh_outcome(snap, {"sig": "a", "confirmed": ""}) == ""


def test_old_requests_drop_out_of_the_index():
    st = {"agents": {"a@m": {"at": 1000.0, "snap": {"a@m/L-1": {"sig": "s", "conf": ""}}}}}
    assert F.refresh_index(st, 1000.0 + 60)["a@m/L-1"]["asked"] == 1000.0
    assert F.refresh_index(st, 1000.0 + F.REFRESH_KEEP_S + 1) == {}
    assert F.refresh_mark({}, "x", "s", "") == {}


# ------------------------------------------------------------------ where he is (GTD pass 1b)

def test_the_request_says_where_he_is_only_when_something_is_held(fl):
    """Casey, Dec 8, about 12:10 AM, of the plan [the owner's words, omitted]:
    "Yes, go ahead and build it all, please." The bridge sends his contexts (herenow.py) so a
    refreshed question fits where he is; with none, or all four, the request is word for word."""
    plain = F.refresh_text(["L-1"], "Casey")
    assert F.refresh_text(["L-1"], "Casey", None) == plain
    assert F.refresh_text(["L-1"], "Casey", ["voice", "screen", "desk", "shop"]) == plain
    t = F.refresh_text(["L-1"], "Casey", ["voice"])
    assert "Where he is now he can only deal with voice:" in t and "Context: line" in t
    assert t.endswith("Start your reply with [quiet] and keep it to one line.")
    assert "—" not in t and "–" not in t and len(t) < 1200
    assert "voice and screen" in F.refresh_text(["L-1"], "Casey", ["screen", "voice"])
    res = feed(fl)
    out, tell = told()
    fl._loop_refresh([target(res)], "round-tap", time.time(), fl._loops_cfg(), tell=tell, contexts=["voice"])
    assert "only deal with voice" in out[0]["text"]


def test_the_cli_takes_contexts_from_the_bridge(fl, monkeypatch, capsys):
    got = []
    monkeypatch.setattr(fl, "_loop_refresh", lambda t, why, now, cfg, contexts=None: got.append(contexts) or {"ok": True})
    monkeypatch.setattr(fl, "_loop_refresh_caller_ok", lambda carried="": True)
    fl.cmd_loop_refresh(["--targets", "[]", "--why", "x", "--contexts", "voice,screen"])
    fl.cmd_loop_refresh(["--targets", "[]"])
    assert got == [["voice", "screen"], None]


def test_agent_loops_carries_where_the_owner_is_when_the_bridge_answers(fl, monkeypatch):
    monkeypatch.setattr(fl, "_ble", lambda *a, **k: {"ok": True, "contexts": ["voice"], "why": "driving", "filter": True})
    out = fl._with_owner_contexts({"agent": "DeskBot", "loops": []})
    assert out["owner_contexts"] == {"contexts": ["voice"], "why": "driving", "filter": True}
    assert "owner_contexts" not in fl._with_owner_contexts({"error": "no file"})
    monkeypatch.setattr(fl, "_ble", lambda *a, **k: {"ok": False, "code": "no_bridge"})
    assert "owner_contexts" not in fl._with_owner_contexts({"agent": "DeskBot"})
