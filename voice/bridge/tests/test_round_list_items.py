"""Lightning round never reads a list item; the agents that own them prepare (Dec 9, 2026).

Casey, 7:55 PM, with a screenshot of a list item read by the app at a stop headed by a helper
session with no history: "Also, [an agent] is still showing canned messages. What is going on?" A few
minutes later: [the owner's words, omitted]

The bridge's half: a round stop carries the agent's list items (ids, short titles, kinds) to the
prepare message; the opening belongs to the session that wrote it (re-keyed from a helper session the
page named); a list item id longer than 20 characters survives; the list sections name the agent's
main session (not a helper in its folder); and a reply written in a prepare turn (the 6:53 PM round's
openings, repeated under [quiet] and stored as replies that need him) is quiet, never a stop again.
Every test here fails on the code before this change. Fakes only."""
import json

from app import liveround as R
from app import pilesum
from app import listround as S
from app.receipts import ReceiptStore


class Clock:
    def __init__(self, t=1000.0):
        self.t = t

    def __call__(self):
        return self.t


def book(tmp_path, clock=None):
    return R.RoundBook(tmp_path / "round.json", log_path=tmp_path / "rounds.jsonl", clock=clock or Clock())


ITEMS = [{"id": "task-335-2026-11-23", "title": "Sam's parcel", "kind": "to-do"},
         {"id": "task-17874226876-2026-11-23-l1", "title": "", "kind": "to-do"}]


def test_a_stop_with_list_items_only_is_asked_with_them(tmp_path):
    b = book(tmp_path)
    ask = b.start([{"session_id": "planner", "name": "PlannerBot", "agent": "PlannerBot", "machine": "redmac",
                    "loops": [], "items": ITEMS + [{"id": "x", "kind": "weird"}]}], fresh=True)
    assert [s["agent"] for s in ask] == ["PlannerBot"]
    assert [i["id"] for i in ask[0]["items"]] == ["task-335-2026-11-23", "task-17874226876-2026-11-23-l1", "x"]
    assert ask[0]["items"][2]["kind"] == "to-do"  # an unknown kind is a to-do
    ev = [json.loads(x) for x in (tmp_path / "rounds.jsonl").read_text().splitlines()]
    assert ev[-1]["ids"]["PlannerBot"][:2] == ["task-335-2026-11-23", "task-17874226876-2026-11-23-l1"]


def test_the_prepare_run_gets_the_items(tmp_path):
    import asyncio

    got = {}

    async def runner(targets, rid):
        got["t"] = targets
        return {"ok": True, "asked": [t["agent"] for t in targets], "failed": {}}

    class App:
        class state:
            round_preparer = staticmethod(runner)

    class Req:
        app = App

    b = book(tmp_path)
    ask = b.start([{"session_id": "planner", "agent": "PlannerBot", "machine": "redmac", "loops": [{"id": "L-58"}],
                    "items": ITEMS}], fresh=True)
    asyncio.run(R._prepare(Req, b, ask))
    assert got["t"][0]["loops"] == [{"id": "L-58", "title": ""}]
    assert [i["id"] for i in got["t"][0]["items"]] == [i["id"] for i in ITEMS]


def test_the_opening_goes_to_the_session_that_wrote_it(tmp_path):
    # 7:53 PM: the page named the helper session (bd02a149, "plannerbot-f6", no history); the agent itself
    # (5cf21aea) answers round_ready. He must land where the agent he talks to is.
    b = book(tmp_path)
    b.start([{"session_id": "helper", "name": "PlannerBot", "agent": "PlannerBot", "machine": "redmac", "items": ITEMS}],
            fresh=True)
    code, out = b.ready({"session_id": "main", "name": "PlannerBot", "machine": "redmac"},
                        "PlannerBot here. Sam asked about Saturday. Keep the plan or move it?",
                        "task-17874226876-2026-11-23-l1")
    assert code == 200 and out["session_id"] == "main"
    v = {a["session_id"]: a for a in b.view()["agents"]}
    assert set(v) == {"main"} and v["main"]["status"] == "ready"
    assert v["main"]["loop"] == "task-17874226876-2026-11-23-l1"  # a list item's id is kept whole (was cut at 20)
    assert v["main"]["agent"] == "PlannerBot"
    ev = [json.loads(x) for x in (tmp_path / "rounds.jsonl").read_text().splitlines()]
    assert any(e["event"] == "round-rekey" and e["from"] == "helper" and e["to"] == "main" for e in ev)


def test_the_list_section_names_the_agents_main_session():
    rows = [  # the helper first in the list, as at 7:53 PM
        {"session_id": "bd02a149", "persona": "PlannerBot", "name": "plannerbot-f6", "machine": "redmac", "live": True,
         "persona_main": False, "last_active": 9},
        {"session_id": "5cf21aea", "persona": "PlannerBot", "name": "PlannerBot", "machine": "redmac", "live": True,
         "persona_main": True, "last_active": 1},
    ]
    f = S.with_owner({"ok": True, "items": []}, {"agent": "PlannerBot", "machine": "redmac"}, "redmac", rows)
    assert f["sid"] == "5cf21aea"
    assert "sid" not in S.with_owner({"ok": True}, {"agent": "PlannerBot"}, "redmac", [])


def _old_opening(store, sid, tid, t0, origin="agent", declared=None):
    store.on_event(sid, {"type": "turn_start", "turn_id": tid, "origin": origin})
    for i, s in enumerate(["Sprout Bot here.", "First coaching hour: still Thursday at 4, or push to Tuesday?"]):
        store.on_event(sid, {"type": "sentence", "turn_id": tid, "index": i, "text": s})
    store.on_event(sid, {"type": "turn_end", "turn_id": tid})
    t = store._turn(sid, tid)
    t["t0"] = t0
    if declared:
        t["declared"] = declared


def test_a_reply_written_in_a_prepare_turn_is_quiet_never_a_stop(tmp_path):
    # The 6:53 PM round's log, as written (ids by their first 8 characters), and the stored replies.
    log = tmp_path / "rounds.jsonl"
    rows = [{"ts": 1000.0, "event": "round-asked", "round": "a", "agent": "sproutbot", "sid": "ef164742"},
            {"ts": 1017.6, "event": "round-ready", "round": "b", "agent": "sproutbot", "sid": "ef164742"},
            {"ts": 1001.0, "event": "round-asked", "round": "a", "agent": "tideos", "sid": "5b0391fe"}]
    log.write_text("\n".join(json.dumps(r) for r in rows) + "\n")
    w = R.prepare_windows(log, now=1100.0)
    assert ("ef164742", 1000.0 - R.PREP_BEFORE_S, 1017.6 + R.PREP_AFTER_S) in w
    assert ("5b0391fe", 1001.0 - R.PREP_BEFORE_S, 1001.0 + R.READY_S + R.PREP_AFTER_S) in w  # no answer: its wait
    st = ReceiptStore(tmp_path / "r.json")
    gb = "ef164742-0000-0000-0000-000000000000"
    _old_opening(st, gb, "ext-7fed250182", 1035.2)                      # the old opening: quiet
    _old_opening(st, gb, "ext-his", 1036.0, origin="him")               # he started it: untouched
    _old_opening(st, gb, "ext-needs", 1037.0, declared="needs")         # declared [needs you]: untouched
    _old_opening(st, gb, "ext-later", 1017.6 + R.PREP_AFTER_S + 60)     # after the window: untouched
    before = {t["turn_id"] for t in st.raw(gb) if pilesum.in_unheard(t)}
    assert "ext-7fed250182" in before  # the old code: a reply that needs him
    assert st.quiet_prepared(w) == 1
    sums = {s["turn_id"]: s for s in st.receipts(gb)}
    assert sums["ext-7fed250182"].get("quiet") is True
    assert not sums["ext-his"].get("quiet") and not sums["ext-needs"].get("quiet") and not sums["ext-later"].get("quiet")
    after = {t["turn_id"] for t in st.raw(gb) if pilesum.in_unheard(t)}
    assert "ext-7fed250182" not in after and {"ext-his", "ext-needs", "ext-later"} <= after
    lat = st.latest(window_s=10 ** 9)["sessions"].get(gb, [])
    assert all(t.get("quiet") for t in lat if t["turn_id"] == "ext-7fed250182")
    assert st.quiet_prepared(w) == 0  # once
    assert json.loads((tmp_path / "r.json").read_text())[gb][0]["quiet"] is True  # stored: every view agrees


def test_quiet_prepared_at_start_reads_the_rounds_own_log(tmp_path):
    # main.py lifespan calls it once at the bridge's start: the replies stored before this change.
    log = tmp_path / "rounds.jsonl"
    log.write_text(json.dumps({"ts": 1000.0, "event": "round-asked", "sid": "aa11bb22"}) + "\n")
    st = ReceiptStore(tmp_path / "r.json")
    sid = "aa11bb22-xyz"
    _old_opening(st, sid, "t1", 1010.0)

    class App:
        class state:
            class mgr:
                receipts = st

    assert R.quiet_prepared(App, log, now=1100.0) == 1
    assert st.receipts(sid)[0].get("quiet") is True
    assert R.quiet_prepared(object(), log, now=1100.0) == 0  # no receipts: never raises
