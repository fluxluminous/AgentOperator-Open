"""Every other agent's `Kind: to-do` loop in the list round's todos section (Dec 7, 2026). Casey:
[the owner's words, omitted] and [the owner's words, omitted]
. Before, the fleet feed left these loops out of
Lightning round and the list's agent rows, and the list round read only the lists' own files:
sketch2cnc L-17 and L-31 and coinbot L-14 were shown nowhere.

The fleet's own classify (fleet/loopfeed.py) is run over roll-up rows here, so the whole chain from
OPEN_LOOPS.md fields to the page's three places is checked."""
import datetime as dt
import json
import time
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import loopfeed as L
from app import listround as R

FIX = Path(__file__).parent / "fixtures" / "listround"
FUTURE = (dt.date.today() + dt.timedelta(days=30)).isoformat()


def _row(agent, lid, title, **kw):
    return {"agent": agent, "machine": "redmac", "id": lid, "title": title, "status": "open",
            "waits_on": "Casey", "since": "2026-12-01", **kw}


ROWS = [
    _row("sketch2cnc", "L-17", "Flower of Life back cover test print", kind="to-do",
         question="Could you print the latest Flower of Life back cover?"),
    _row("sketch2cnc", "L-31", "To-do: print the test coupon", closes_when="he picks a version"),
    _row("coinbot", "L-14", "Plug in the iPhone at redmac", kind="to-do"),
    _row("okrbot", "L-25", "Start the licensing talk with Owen", kind="to-do", question="Done?"),
    _row("DeskBot", "L-3", "Pick the finish", question="Matte or gloss?"),
    _row("DeskBot", "L-4", "Order the boxes", kind="to-do", deferred=True, deferred_until=FUTURE),
    _row("ZestFX", "L-9", "Ship the cube", question="Ship?", blocked_by="external: UPS"),
]
SESSIONS = [
    {"session_id": "vec-sid", "persona": "sketch2cnc", "machine": "redmac", "live": True},
    {"session_id": "biz-sid", "persona": "DeskBot", "machine": "redmac", "live": True},
    {"session_id": "flex-sid", "persona": "ZestFX", "machine": "redmac", "live": True},
]


@pytest.fixture
def S(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_FLEET_DIR", str(tmp_path))
    d = json.loads((FIX / "round.json").read_text())
    d["generated_at"] = dt.datetime.now().astimezone().isoformat(timespec="seconds")
    (tmp_path / "round.json").write_text(json.dumps(d))
    (tmp_path / "list-round.json").write_text(json.dumps({
        "todos": {"machine": "", "agent": "okrbot", "path": str(tmp_path / "round.json")}}))

    class O:
        pass
    o = O()
    o.fleet_sent, o.session_sent, o.mode = [], [], "all"
    o.res = L._feed().classify(ROWS, now=time.time())
    o.res["at"] = time.time()

    async def runner():
        return o.res

    async def fleet_send(cfg, text):
        o.fleet_sent.append((cfg["agent"], cfg["machine"], text))
        return True

    async def noter(*a):
        return {"ok": True}

    class M:
        _last_rows = SESSIONS

        async def send(self, sid, text, _x=None, message_id=None):
            o.session_sent.append((sid, text, message_id))
            return "turn-1"
    app = FastAPI()
    app.include_router(R.router)
    app.include_router(L.router)
    app.state.mgr = M()
    app.state.listround_send = fleet_send
    app.state.listround_reader = R.Reader("redmac", {})
    app.state.loopfeed = L.Feed(runner=runner, store=L.AnswerStore(tmp_path / "loop-answers.json"),
                                noter=noter)
    monkeypatch.setattr(R, "mode", lambda request: o.mode)
    monkeypatch.setattr(L, "mode", lambda request: "all")
    o.c = TestClient(app)
    o.tmp = tmp_path
    return o


def _loop_refs(feed):
    return [it["loop"]["ref"] for it in (feed or {}).get("items") or [] if it.get("loop")]


def test_the_fleet_gives_each_todo_loop_the_line_the_round_reads():
    res = L._feed().classify(ROWS, now=time.time())
    by = {r["ref"]: r for r in res["all"]}
    assert by["sketch2cnc@redmac/L-17"]["say"] == "Could you print the latest Flower of Life back cover?"
    assert by["sketch2cnc@redmac/L-31"]["say"] == "To-do: print the test coupon. Closes when he picks a version."
    assert by["sketch2cnc@redmac/L-31"]["why"] == "to-do"  # the title form counts
    assert "say" not in by["DeskBot@redmac/L-3"]  # a Lightning round loop: unchanged


def test_todo_loops_of_other_agents_are_in_todos_after_okrbots_own(S):
    r = S.c.get("/api/listround").json()
    t = r["todos"]
    assert t["ok"] is True and t["loops"] == 3
    # In the fleet's one order (due, priority, oldest, then agent and id), after OKRbot's own.
    assert _loop_refs(t) == ["coinbot@redmac/L-14", "sketch2cnc@redmac/L-17", "sketch2cnc@redmac/L-31"]
    own = [it for it in t["items"] if not it.get("loop")]
    assert own and t["items"][:len(own)] == own  # OKRbot's own items first, in its order
    it = t["items"][len(own) + 1]
    assert it["id"] == "loop:sketch2cnc@redmac/L-17" and it["feed"] == "todos" and it["kind"] == "quick"
    assert it["line"] == "Could you print the latest Flower of Life back cover?"
    assert it["loop"]["sid"] == "vec-sid" and it["loop"]["id"] == "L-17" and it["loop"]["agent"] == "sketch2cnc"
    assert t["batch"] == len(t["items"])
    # OKRbot's own loop (L-25) is its file's item, never twice; a deferred to-do stays out.
    assert "okrbot@redmac/L-25" not in _loop_refs(t) and "DeskBot@redmac/L-4" not in _loop_refs(t)


def test_none_of_them_in_lightning_round_or_the_agent_rows(S):
    owner = [i["ref"] for i in S.c.get("/api/loops/owner").json()["items"]]
    rows = [i["ref"] for i in S.c.get("/api/loops/all").json()["items"]]
    assert owner == ["DeskBot@redmac/L-3"]
    # The agent rows: the Lightning round loop, the blocked one, and the deferred ones (listed as
    # deferred, as before); never a to-do loop.
    assert sorted(rows) == ["DeskBot@redmac/L-3", "DeskBot@redmac/L-4", "ZestFX@redmac/L-9"]


def test_every_open_loop_on_him_that_is_not_deferred_lands_in_exactly_one_place(S):
    """The invariant: the open loops list's agent rows (Lightning round's items are among them), the
    To-dos section; a feed agent's own to-do loops are its file's."""
    rows = {i["ref"] for i in S.c.get("/api/loops/all").json()["items"]}
    owner = {i["ref"] for i in S.c.get("/api/loops/owner").json()["items"]}
    r = S.c.get("/api/listround").json()
    todos = set(_loop_refs(r["todos"]))
    own = {"okrbot@redmac/L-25"}
    assert owner <= rows and not owner & todos
    F = L._feed()
    for row in ROWS:
        ref = F.ref(row)
        places = [ref in rows, ref in todos, ref in own]
        if row.get("deferred"):  # listed in the agent rows as deferred (as before), never asked
            assert places == [True, False, False] and ref not in owner, (ref, places)
        else:
            assert sum(places) == 1, (ref, places)


def test_an_answer_goes_to_that_agent_tagged_and_the_loop_leaves_the_section(S):
    text = "[loop L-17] the vents fit\n(App note: Casey said this at your loop L-17 stop, right after the app asked him its question: \"Could you print the latest Flower of Life back cover?\")"
    r = S.c.post("/api/listround/answer", json={"feed": "todos", "id": "loop:sketch2cnc@redmac/L-17",
                                             "decision": "answer", "arg": "the vents fit", "text": text})
    assert r.status_code == 200 and r.json() == {"ok": True, "sent": True}
    assert S.session_sent == [("vec-sid", text, S.session_sent[0][2])] and S.session_sent[0][2].startswith("loop-dismiss-")
    assert S.fleet_sent == []  # never to OKRbot: the loop's own agent has it
    store = json.loads((S.tmp / "loop-answers.json").read_text())
    assert "sketch2cnc@redmac/L-17" in store  # held as answered, as in Lightning round
    assert "sketch2cnc@redmac/L-17" not in _loop_refs(S.c.get("/api/listround").json()["todos"])


def test_no_session_falls_back_to_a_fleet_message_to_that_agent(S):
    r = S.c.post("/api/listround/answer", json={"feed": "todos", "id": "loop:coinbot@redmac/L-14",
                                             "decision": "answer", "arg": "done", "text": "[loop L-14] done"})
    assert r.json()["sent"] is True
    assert S.fleet_sent == [("coinbot", "redmac", "[loop L-14] done")] and S.session_sent == []


@pytest.mark.parametrize("body,why", [
    ({"feed": "todos", "id": "loop:sketch2cnc@redmac/L-17", "decision": "answer", "arg": "x", "text": "[loop L-31] x"}, "bad-answer"),
    ({"feed": "todos", "id": "loop:sketch2cnc@redmac/L-17", "decision": "done", "text": "[loop L-17] done"}, "bad-answer"),
    ({"feed": "todos", "id": "loop:sketch2cnc@redmac/L-17", "decision": "answer", "arg": "", "text": "[loop L-17] "}, "bad-answer"),
    ({"feed": "todos", "id": "loop:DeskBot@redmac/L-4", "decision": "answer", "arg": "x", "text": "[loop L-4] x"}, "not-in-round"),
    ({"feed": "todos", "id": "loop:DeskBot@redmac/L-3", "decision": "answer", "arg": "x", "text": "[loop L-3] x"}, "not-in-round"),
])
def test_answers_fail_closed(S, body, why):
    r = S.c.post("/api/listround/answer", json=body)
    assert r.status_code == 409 and r.json()["why"] == why
    assert S.session_sent == [] and S.fleet_sent == []


def test_dismissed_and_later_stay_hidden_and_the_setting_decides(S):
    F = L._feed()
    sig = next(r["sig"] for r in S.res["all"] if r["ref"] == "sketch2cnc@redmac/L-31")
    (S.tmp / "loop-dismissed.json").write_text(json.dumps(F.record_dismiss({}, {"ref": "sketch2cnc@redmac/L-31", "sig": sig}, time.time())))
    (S.tmp / "loop-later.json").write_text(json.dumps({"coinbot@redmac/L-14": {"until": time.time() + 3600}}))
    assert _loop_refs(S.c.get("/api/listround").json()["todos"]) == ["sketch2cnc@redmac/L-17"]  # L-31 dismissed, L-14 later
    S.mode = "todos"
    r = S.c.get("/api/listround").json()
    assert all(r[n] is None for n in r["feeds"] if n != "todos") and _loop_refs(r["todos"])
    S.mode = "off"
    assert S.c.post("/api/listround/answer", json={"feed": "todos", "id": "loop:sketch2cnc@redmac/L-17", "decision": "answer",
                                                "arg": "x", "text": "[loop L-17] x"}).json()["why"] == "off"


def test_a_feed_that_cannot_be_read_still_offers_the_loops(S):
    (S.tmp / "round.json").unlink()
    t = S.c.get("/api/listround").json()["todos"]
    assert t["ok"] is True and t["feed_error"] == "missing" and len(t["items"]) == 3 and t["round_done"] is False


def test_pure_merge_keeps_the_feed_when_there_are_no_loops():
    f = {"ok": False, "error": "stale", "items": []}
    assert R.merge_loops(f, []) is f


def test_each_section_names_whose_own_items_it_holds(S):
    """Dec 8 (kind bolts): the page counts a section's own items on its agent's row, so each section
    says whose they are: the config's agent and Mac, else this Mac. A loop's item keeps its own."""
    r = S.c.get("/api/listround").json()
    assert (r["todos"]["agent"], r["todos"]["machine"]) == ("okrbot", "redmac")
    assert r["todos"]["items"][-1]["loop"]["agent"] == "sketch2cnc"
    assert R.with_owner(None, {"agent": "x"}) is None
    assert R.with_owner({"ok": True}, {"agent": "a", "machine": "m"}, "here") == {"ok": True, "agent": "a", "machine": "m"}


# Casey, Dec 9, 2026, about 1:15 PM, at CoinBot L-14's list stop: [the owner's words, omitted]
#
# The item carries the loop's latest note (for the app note), and a question back goes to
# the agent but is never recorded as his answer.
def test_a_list_item_carries_the_loops_latest_note():
    note = "2026-12-02 CoinBot: cable install; he only plugs in and unlocks."
    rows = [dict(ROWS[2], last_note=note)]
    items = R.loop_items(L._feed().classify(rows, now=time.time()), "todos", "okrbot", rows=SESSIONS,
                         now=time.time())
    assert items[0]["loop"]["note"] == note
    assert items[0]["title"] == "Plug in the iPhone at redmac"
    plain = R.loop_items(L._feed().classify(ROWS, now=time.time()), "todos", "okrbot", rows=SESSIONS,
                         now=time.time())
    assert all("note" not in it["loop"] for it in plain)  # a loop with no notes: none


def test_a_question_back_at_a_list_stop_is_sent_but_never_recorded(S):
    text = "[loop L-17] Which print? The matte one?\n(App note: ...)"
    r = S.c.post("/api/listround/answer", json={"feed": "todos", "id": "loop:sketch2cnc@redmac/L-17",
                                             "decision": "answer", "arg": "Which print? The matte one?",
                                             "text": text})
    assert r.json() == {"ok": True, "sent": True}
    assert S.session_sent and S.session_sent[0][:2] == ("vec-sid", text)
    p = S.tmp / "loop-answers.json"
    assert not p.exists() or "sketch2cnc@redmac/L-17" not in json.loads(p.read_text())
    assert "sketch2cnc@redmac/L-17" in _loop_refs(S.c.get("/api/listround").json()["todos"])  # still asked


def test_a_list_loop_passes_the_freshness_gate_too():
    """Dec 9, CoinBot L-14 (`Kind: to-do`) was read at a list stop from a Dec 2 note: to-do loops
    skipped the freshness gate (F-051), which only Lightning round loops passed. Now a
    stale one is held (listed, with its hold, and in the gate's held list so its agent is asked to
    recheck it) and the list stop never reads it; a fresh one is read as before."""
    today = dt.date.today()
    old = (today - dt.timedelta(days=7)).isoformat()
    rows = [_row("coinbot", "L-14", "Plug in the iPhone at redmac", kind="to-do", question="Plug in your iPhone?",
                 fresh={"touched": old}),
            _row("sketch2cnc", "L-17", "Print the cover", kind="to-do", question="Print it?",
                 fresh={"touched": today.isoformat()})]
    res = L._feed().classify(rows, now=time.time())
    by = {r["ref"]: r for r in res["all"]}
    assert by["coinbot@redmac/L-14"]["why"] == "to-do", "still its section's loop, never Lightning round's"
    assert by["coinbot@redmac/L-14"]["held"]["reason"] == "stale"
    assert [h["ref"] for h in res["held"]] == ["coinbot@redmac/L-14"]
    assert "held" not in by["sketch2cnc@redmac/L-17"]
    refs = [it["loop"]["ref"] for it in R.loop_items(res, "todos")]
    assert refs == ["sketch2cnc@redmac/L-17"]
