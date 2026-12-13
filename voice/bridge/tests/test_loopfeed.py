"""Lightning round loops (loopfeed.py): the page's route over the fleet's `loop-feed`, cached; the
session each item is put in; the answered store. The fleet run is replaced by a stub here."""
import asyncio
import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import loopfeed as L

RES = {"items": [
    {"ref": "DeskBot@redmac/L-3", "id": "L-3", "agent": "DeskBot", "machine": "redmac",
     "line": "Pick the finish. Closes when he picks.", "source": "title", "sig": "s3",
     "due": "", "since": "2026-12-01"},
    {"ref": "FlexFX@bluemac/L-9", "id": "L-9", "agent": "FlexFX", "machine": "bluemac",
     "line": "Q?", "source": "question", "sig": "s9", "due": "2026-12-08", "since": ""},
    {"ref": "Ghost@redmac/L-1", "id": "L-1", "agent": "Ghost", "machine": "redmac",
     "line": "x.", "source": "title", "sig": "g", "due": "", "since": ""}],
    "excluded": {"to-do": 32, "deferred": 2},
    "by_agent": {"DeskBot@redmac": {"waiting": 3, "items": 1, "no_question": 1, "deferred": 2}},
    "no_question": 2, "at": 0}

ROWS = [
    {"session_id": "biz-old", "persona": "DeskBot", "machine": "redmac", "live": True, "last_active": 50},
    {"session_id": "biz-main", "persona": "deskbot", "persona_main": True, "machine": "redmac", "live": True, "last_active": 10},
    {"session_id": "flex", "persona": None, "name": "FlexFX", "machine": "bluemac", "live": True},
    {"session_id": "flex-lm", "persona": "FlexFX", "machine": "redmac", "live": True},
]


def test_session_for_prefers_the_main_persona_session_on_that_mac():
    assert L.session_for(ROWS, "DeskBot", "redmac") == "biz-main"
    assert L.session_for(ROWS, "flexfx", "bluemac") == "flex"  # by name, on its own Mac
    assert L.session_for(ROWS, "Ghost", "redmac") is None
    closed = [dict(ROWS[1], state="closed"), ROWS[0]]
    assert L.session_for(closed, "DeskBot", "redmac") == "biz-old"


def test_shape_puts_sessions_on_and_applies_answers_again():
    out = L.shape(RES, ROWS, {"DeskBot@redmac/L-3": {"sig": "s3", "at": 1000.0}}, 2000.0)
    assert [i["ref"] for i in out["items"]] == ["FlexFX@bluemac/L-9", "Ghost@redmac/L-1"]
    assert out["items"][0]["sid"] == "flex" and out["items"][1]["sid"] is None
    assert out["excluded"] == {"to-do": 32, "deferred": 2, "answered-pending": 1}
    out = L.shape(RES, ROWS, {"DeskBot@redmac/L-3": {"sig": "older", "at": 1000.0}}, 2000.0)
    assert out["items"][0]["sid"] == "biz-main"  # the loop changed since: offered again


@pytest.fixture
def F(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_FLEET_DIR", str(tmp_path))

    class O:
        pass
    o = O()
    o.runs = 0
    o.res = dict(RES)

    async def runner():
        o.runs += 1
        return o.res
    app = FastAPI()
    app.include_router(L.router)

    class M:
        _last_rows = ROWS
    app.state.mgr = M()
    app.state.loopfeed = L.Feed(runner=runner, store=L.AnswerStore(tmp_path / "loop-answers.json"))
    o.app = app
    o.c = TestClient(app)
    o.on = "all"
    monkeypatch.setattr(L, "mode", lambda request: o.on)
    o.tmp = tmp_path
    return o


def test_all_loops_whatever_the_setting_without_todos_or_messages(F):
    F.on = "off"
    F.res = dict(RES, all=[
        {"ref": "DeskBot@redmac/L-3", "id": "L-3", "agent": "DeskBot", "machine": "redmac",
         "line": "Pick the finish", "due": "", "since": "2026-12-01", "why": "", "estimate_min": None},
        {"ref": "okrbot@redmac/L-9", "id": "L-9", "agent": "okrbot", "machine": "redmac",
         "line": "To-do: plants", "due": "", "since": "", "why": "to-do", "estimate_min": 10},
        {"ref": "FlexFX@bluemac/L-9", "id": "L-9", "agent": "FlexFX", "machine": "bluemac",
         "line": "Q?", "due": "", "since": "", "why": "deferred", "estimate_min": None}])
    j = F.c.get("/api/loops/all").json()
    assert [i["ref"] for i in j["items"]] == ["DeskBot@redmac/L-3", "FlexFX@bluemac/L-9"]
    assert j["items"][0]["sid"] == "biz-main" and j["items"][1]["sid"] == "flex"
    assert F.runs == 1


def test_off_runs_nothing(F):
    F.on = "off"
    j = F.c.get("/api/loops/owner").json()
    assert j == {"on": False, "mode": "off", "items": [], "excluded": {}, "by_agent": {}} and F.runs == 0


def test_due_mode_keeps_only_loops_with_a_due_date(F):
    F.on = "due"
    j = F.c.get("/api/loops/owner").json()
    assert [i["ref"] for i in j["items"]] == ["FlexFX@bluemac/L-9"]
    assert j["excluded"]["no-due"] == 2 and j["mode"] == "due"


def test_mode_reads_the_setting_default_all_and_old_booleans(tmp_path):
    # Default all since Dec 6, 9:47 AM ([the owner's words, omitted]).
    from app import settings as S
    assert S.SCHEMA["rapidLoops"]["default"] == "all"
    assert S.check_value("rapidLoops", True) == "all" and S.check_value("rapidLoops", False) == "off"
    assert S.check_value("rapidLoops", "due") == "due"
    with pytest.raises(S.SettingError):
        S.check_value("rapidLoops", "some")

    class St:
        def __init__(self, v):
            self.v = v

        def value(self, k):
            return self.v
    for stored, want in ((None, "all"), (True, "all"), (False, "off"), ("all", "all"), ("off", "off")):
        orig = S._store
        S._store = lambda request, v=stored: St(v)
        try:
            assert L.mode(object()) == want
        finally:
            S._store = orig


def test_cached_read_at_most_once_per_refresh(F, monkeypatch):
    j = F.c.get("/api/loops/owner").json()
    assert j["on"] is True and F.runs == 1 and len(j["items"]) == 3
    # Ordered again as of now: the loop due Dec 8, 2026 (near, or overdue later) leads.
    assert [i["sid"] for i in j["items"]] == ["flex", "biz-main", None]
    F.c.get("/api/loops/owner")
    assert F.runs == 1  # within REFRESH_S: the cached answer
    F.app.state.loopfeed.read_at -= L.REFRESH_S
    F.c.get("/api/loops/owner")
    assert F.runs == 2


def test_a_failed_read_keeps_the_last_answer(F):
    F.c.get("/api/loops/owner")
    F.res = {"error": "boom"}
    F.app.state.loopfeed.read_at = 0
    j = F.c.get("/api/loops/owner").json()
    assert len(j["items"]) == 3


def test_answered_is_stored_and_applied_at_once(F):
    F.c.get("/api/loops/owner")
    assert F.c.post("/api/loops/answered", json={"ref": "DeskBot@redmac/L-3", "sig": "s3",
                                                 "sid": "biz-main", "text": "Yes.", "note": False}).json() == {"ok": True}
    d = json.loads((F.tmp / "loop-answers.json").read_text())
    assert d["DeskBot@redmac/L-3"]["sig"] == "s3"
    j = F.c.get("/api/loops/owner").json()
    assert [i["ref"] for i in j["items"]] == ["FlexFX@bluemac/L-9", "Ghost@redmac/L-1"]
    assert j["excluded"]["answered-pending"] == 1


# Casey, Dec 6, about 10:20 AM: [the owner's words, omitted]
# The bridge orders again as of now with the setting dueSoonDays.
def test_shape_far_due_date_waits_with_the_undated_and_the_window_is_the_setting():
    import time as _t
    now = _t.mktime((2026, 12, 6, 12, 0, 0, 0, 0, -1))
    res = {"items": [
        {"ref": "Far@redmac/L-1", "id": "L-1", "agent": "Far", "machine": "redmac",
         "sig": "a", "due": "2027-12-06", "since": "2026-12-05"},
        {"ref": "Old@redmac/L-2", "id": "L-2", "agent": "Old", "machine": "redmac",
         "sig": "b", "due": "", "since": "2026-10-01"},
        {"ref": "Soon@redmac/L-3", "id": "L-3", "agent": "Soon", "machine": "redmac",
         "sig": "c", "due": "2026-12-10", "since": "2026-12-05"}], "excluded": {}}
    agents = lambda out: [i["agent"] for i in out["items"]]  # noqa: E731
    assert agents(L.shape(res, [], {}, now)) == ["Soon", "Old", "Far"]
    # At 2 days, Dec 10 is no longer near: one pool, oldest first, then by name (same Since).
    assert agents(L.shape(res, [], {}, now, soon_days=2)) == ["Old", "Far", "Soon"]
    due = L.shape(res, [], {}, now, "due")
    assert agents(due) == ["Soon"] and due["excluded"] == {"no-due": 2}
    from app import settings as S
    assert S.SCHEMA["dueSoonDays"]["default"] == 7 and S.check_value("dueSoonDays", 3) == 3


def test_unreadable_due_is_logged_once_per_loop(caplog):
    f = L.Feed(runner=None, store=L.AnswerStore())
    res = {"all": [{"agent": "A", "machine": "redmac", "id": "L-4", "due_invalid": True},
                   {"agent": "B", "machine": "redmac", "id": "L-1"}]}
    with caplog.at_level("INFO", logger="fleetvoice.loopfeed"):
        f.log_unparsed(res)
        f.log_unparsed(res)
    hits = [r.getMessage() for r in caplog.records if "loop-due-unparsed" in r.getMessage()]
    assert hits == ['loop-due-unparsed: {"agent": "A", "machine": "redmac", "id": "L-4"}']


def test_real_runner_parses_the_last_json_line(monkeypatch):
    class P:
        pass

    async def fake_exec(*a, **k):
        return P()

    async def fake_comm(proc, t):
        return (b'noise\n{"items": [], "excluded": {}}\n', b"")
    monkeypatch.setattr(L.asyncio, "create_subprocess_exec", fake_exec)
    monkeypatch.setattr(L.procs, "communicate", fake_comm)
    assert asyncio.run(L.run_fleet()) == {"items": [], "excluded": {}}


# Dec 7 (Casey: [the owner's words, omitted]): his
# answer holds the loop whatever the agent rewrites, until it stamps a new Confirmed line, and his
# words go into the loop as a dated note on the loop's own Mac.
def test_shape_holds_an_answered_loop_whatever_its_text_until_a_new_confirmation():
    res = dict(RES, items=[dict(RES["items"][0], sig="rewritten", confirmed="2026-12-06 (by B; checked: x)")])
    store = {"DeskBot@redmac/L-3": {"sig": "s3", "at": 1000.0, "conf": "2026-12-06 (by B; checked: x)"}}
    assert L.shape(res, ROWS, store, 2000.0)["items"] == []
    res["items"][0]["confirmed"] = "2026-12-07 (by B; checked: his answer)"
    assert [i["ref"] for i in L.shape(res, ROWS, store, 2000.0)["items"]] == ["DeskBot@redmac/L-3"]


def test_answered_records_the_confirmation_and_notes_his_words(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_FLEET_DIR", str(tmp_path))
    noted = []

    async def runner():
        return dict(RES, all=[dict(RES["items"][0], confirmed="2026-12-06 (by B; checked: x)")])

    async def noter(agent, lid, machine, text, at):
        noted.append((agent, lid, machine, text))
        return {"ok": True}
    app = FastAPI()
    app.include_router(L.router)

    class M:
        _last_rows = ROWS
    app.state.mgr = M()
    app.state.loopfeed = L.Feed(runner=runner, store=L.AnswerStore(tmp_path / "loop-answers.json"),
                                noter=noter)
    monkeypatch.setattr(L, "mode", lambda request: "all")
    with TestClient(app) as c:
        c.get("/api/loops/owner")
        assert c.post("/api/loops/answered", json={"ref": "FlexFX@bluemac/L-9", "sig": "s9", "sid": "flex",
                                                   "text": "Not at the shop."}).json() == {"ok": True}
        assert c.post("/api/loops/answered", json={"ref": "DeskBot@redmac/L-3", "sig": "s3",
                                                   "sid": "biz-main", "text": "Yes.", "note": False}).json() == {"ok": True}
        for _ in range(50):
            if noted:
                break
            c.get("/api/loops/owner")  # lets the note task run
    d = json.loads((tmp_path / "loop-answers.json").read_text())
    assert "conf" not in d["FlexFX@bluemac/L-9"]  # not in the last read's list: its text decides
    assert d["DeskBot@redmac/L-3"]["conf"] == "2026-12-06 (by B; checked: x)"
    assert noted == [("FlexFX", "L-9", "bluemac", "Not at the shop.")]  # note False: no note
    gate = [json.loads(x) for x in (tmp_path / "loop-gate.jsonl").read_text().splitlines()]
    assert gate[-1]["event"] == "loop-answer-noted" and "Not at the shop" not in json.dumps(gate)


def test_a_failed_note_is_logged_and_never_raises(tmp_path, monkeypatch, caplog):
    monkeypatch.setenv("FLEETVOICE_FLEET_DIR", str(tmp_path))

    async def noter(*a):
        raise OSError("ssh down")
    f = L.Feed(runner=None, store=L.AnswerStore(tmp_path / "a.json"), noter=noter)
    with caplog.at_level("INFO", logger="fleetvoice.loopfeed"):
        r = asyncio.run(f.note("FlexFX@bluemac/L-58", "words", 1.0))
    assert r["ok"] is False
    assert any("loop-answer-unnoted" in x.getMessage() and "ssh down" in x.getMessage() for x in caplog.records)


def test_real_note_runner_calls_fleet_loop_answer(monkeypatch):
    seen = []

    class P:
        pass

    async def fake_exec(*a, **k):
        seen.append(a)
        return P()

    async def fake_comm(proc, t):
        return (b'{"ok": true}\n', b"")
    monkeypatch.setattr(L.asyncio, "create_subprocess_exec", fake_exec)
    monkeypatch.setattr(L.procs, "communicate", fake_comm)
    assert asyncio.run(L.run_note("FlexFX", "L-58", "bluemac", "hi", 5.0)) == {"ok": True}
    assert seen[0][5:] == ("loop-answer", "FlexFX", "L-58", "hi", "--machine", "bluemac", "--at", "5.0")


# Casey, Dec 9, 2026, about 1:15 PM (CoinBot L-14: [the owner's words, omitted] answered with
# [the owner's words, omitted]): a question back is never his answer. Not held, not noted.
def test_a_question_back_is_not_recorded_as_his_answer(F):
    F.c.get("/api/loops/owner")
    r = F.c.post("/api/loops/answered", json={"ref": "DeskBot@redmac/L-3", "sig": "s3",
                                              "sid": "biz-main", "text": "Which finish? The matte one?"})
    assert r.json() == {"ok": True, "asked_back": True}
    p = F.tmp / "loop-answers.json"
    assert not p.exists() or "DeskBot@redmac/L-3" not in json.loads(p.read_text())
    assert "DeskBot@redmac/L-3" in [i["ref"] for i in F.c.get("/api/loops/owner").json()["items"]]
    # His answer, once it is one, is recorded as before.
    assert F.c.post("/api/loops/answered", json={"ref": "DeskBot@redmac/L-3", "sig": "s3", "sid": "biz-main",
                                                 "text": "Matte."}).json() == {"ok": True}
    assert "DeskBot@redmac/L-3" in json.loads(p.read_text())
