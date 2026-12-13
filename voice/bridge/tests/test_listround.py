"""The list round (listround.py): the built-in todos feed read in place and tolerant, what reaches the
page (never a field marked not aloud), each answer's fleet message, the setting, and the feed
registry. Works with no extension (AO_EXTENSIONS=off) and with any. Fixtures: tests/fixtures/listround."""
import datetime as dt
import json
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import herenow as H
from app import listround as R

FIX = Path(__file__).parent / "fixtures" / "listround"


@pytest.fixture
def S(tmp_path, monkeypatch):
    """A bridge app with the todos feed on this Mac, in a tmp copy of the fixture."""
    monkeypatch.setenv("FLEETVOICE_FLEET_DIR", str(tmp_path))
    d = json.loads((FIX / "round.json").read_text())
    d["generated_at"] = dt.datetime.now().astimezone().isoformat(timespec="seconds")
    (tmp_path / "round.json").write_text(json.dumps(d))
    (tmp_path / "list-round.json").write_text(json.dumps({
        "todos": {"machine": "", "agent": "okrbot", "path": str(tmp_path / "round.json")}}))

    class O:
        pass
    o = O()
    o.sent = []
    o.labels = []
    o.mode = "all"

    async def send(cfg, text):
        o.sent.append((cfg["agent"], text))
        o.labels.append(cfg.get("label"))
        return True
    app = FastAPI()
    app.include_router(R.router)
    app.state.listround_send = send
    app.state.listround_reader = R.Reader("redmac", {})
    from app import loopfeed as L

    async def no_loops():
        return {"all": [], "items": [], "at": 0}
    app.state.loopfeed = L.Feed(runner=no_loops, store=L.AnswerStore(tmp_path / "loop-answers.json"))
    monkeypatch.setattr(R, "mode", lambda request: o.mode)
    o.c = TestClient(app)
    o.tmp = tmp_path
    return o


def test_setting_default_all_and_values():
    from app import settings as S
    names = R.names()  # the registry first: extensions (if any) add their lists to the values
    assert S.SCHEMA["listRound"]["default"] == "all"
    vals = S.SCHEMA["listRound"]["values"]
    assert vals[0] == "off" and vals[-1] == "all" and "todos" in vals and vals[1:-1] == list(names)
    assert S.check_value("listRound", "todos") == "todos"
    with pytest.raises(S.SettingError):
        S.check_value("listRound", "nonsense")
    assert R.feeds_of("all") == R.names() and R.feeds_of("off") == () and R.feeds_of("todos") == ("todos",)
    assert R.mode_of("nonsense") == "all" and R.mode_of("both") == "all"  # a stored "both" means every list
    assert R.names()[0] == "todos" and R.feed("todos")["kind"] == "to-do" and "to-do" in R.kinds()


def test_todos_view_own_items_with_their_ready_line():
    now = dt.datetime(2026, 12, 6, 9, 0, tzinfo=dt.timezone(dt.timedelta(hours=-7)))
    v = R.todos_view(json.loads((FIX / "round.json").read_text()), now)
    assert v["ok"] and v["weekend"] is True and v["not_before"].startswith("2026-12-06T10:00")
    ids = [i["id"] for i in v["items"]]
    assert ids == ["water-plants", "shop-cleanup", "call-dentist"]  # another person's and the slugless left out
    assert v["skipped"] == {"someone-else": 1, "no-slug": 1}
    assert v["items"][0]["line"] == "Water the plants, about 10 minutes. Do it now?"  # as is
    assert v["items"][1]["kind"] == "project"
    # no prompt: the spoken title plus the estimate (the brief's own form)
    assert v["items"][2]["line"] == "Dentist, about five minutes."
    assert "why" not in v["items"][0] and "assignee" not in v["items"][0]


def test_todos_older_than_a_day_are_stale():
    d = json.loads((FIX / "round.json").read_text())
    later = dt.datetime(2026, 12, 7, 8, 0, tzinfo=dt.timezone(dt.timedelta(hours=-7)))
    assert R.todos_view(d, later) == {"ok": False, "error": "stale", "items": []}


@pytest.mark.parametrize("raw,err", [(None, "missing"), ("{not json", "malformed"),
                                     ("x" * (R.MAX_BYTES + 1), "too-large")])
def test_parse_is_tolerant(raw, err):
    assert R._parse(raw) == (None, err)
    assert R.todos_view([1, 2])["ok"] is False


def test_get_round_reads_in_place_and_respects_the_setting(S):
    j = S.c.get("/api/listround").json()
    assert j["on"] and j["mode"] == "all" and j["feeds"] == list(R.names())
    assert len(j["todos"]["items"]) == 3 and j["todos"]["kind"] == "to-do"
    assert (j["todos"]["agent"], j["todos"]["machine"]) == ("okrbot", "redmac")
    S.mode = "todos"
    j = S.c.get("/api/listround").json()
    assert j["todos"]["ok"] and all(j[n] is None for n in j["feeds"] if n != "todos")
    S.mode = "off"
    assert S.c.get("/api/listround").json() == {"on": False, "mode": "off", "feeds": list(R.names()),
                                                **{n: None for n in R.names()}}


def test_a_missing_file_is_an_empty_feed(S):
    (S.tmp / "round.json").unlink()
    j = S.c.get("/api/listround").json()
    assert {k: v for k, v in j["todos"].items() if k not in ("agent", "machine", "kind")} == {
        "ok": False, "error": "missing", "items": []}


def test_unknown_mac_is_an_error_not_a_read(tmp_path):
    import asyncio
    rd = R.Reader("redmac", {"workmac": "workmac.ts"})
    out = asyncio.run(rd.todos({"machine": "nowhere", "path": "/x"}))
    assert out == {"ok": False, "error": "unknown-mac", "items": []}


def test_config_file_and_env(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_FLEET_DIR", str(tmp_path))
    assert R.config()["todos"]["path"] == R.feed("todos")["defaults"]["path"]  # no file: the defaults
    (tmp_path / "list-round.json").write_text(json.dumps({"todos": {"path": "/a.json", "n": 3}}))
    assert R.config()["todos"]["path"] == "/a.json" and "n" not in R.config()["todos"]  # text values only
    other = tmp_path / "other.json"
    other.write_text(json.dumps({"todos": {"path": "/b.json"}}))
    monkeypatch.setenv("FLEETVOICE_LISTROUND_CONFIG", str(other))
    assert R.config()["todos"]["path"] == "/b.json"


@pytest.mark.parametrize("decision,arg,at,want", [
    ("done", "", "", "[todo water-plants] done"),
    ("done", "end", "2026-12-06T10:20:00-07:00", "[todo water-plants] done end: 2026-12-06T10:20:00-07:00"),
    ("doing", "", "2026-12-06T10:05:00-07:00", "[todo water-plants] doing start: 2026-12-06T10:05:00-07:00"),
    ("stopped", "", "2026-12-06T10:15:00-07:00", "[todo water-plants] doing end: 2026-12-06T10:15:00-07:00"),
    ("date", "next Tuesday after lunch", "", "[todo water-plants] date: next Tuesday after lunch"),
    ("hand", "DemoBot", "", "[todo water-plants] hand: DemoBot"),
    ("drop", "", "", "[todo water-plants] drop"),
    ("keep", "", "", "[todo water-plants] keep"),
    ("more", "", "", "[todo more]"),
    ("said", "I already did it", "", "[todo water-plants] said: I already did it"),
    ("said", "  ", "", None),
    ("doing", "", "", None), ("date", "", "", None), ("nope", "", "", None)])
def test_todo_message_format(decision, arg, at, want):
    assert R.todo_text("water-plants", decision, arg, at) == want


def test_answers_go_as_one_fleet_message_each(S):
    r = S.c.post("/api/listround/answer", json={"feed": "todos", "id": "water-plants", "decision": "drop"})
    assert r.json() == {"ok": True, "sent": True}
    assert S.sent == [("okrbot", "[todo water-plants] drop")]
    assert S.labels == ["voice-bridge todo-round"]  # the to-do agent's fixed form, one line, its own label
    assert "\n" not in S.sent[0][1]


def test_todo_answers_are_one_fixed_line_keep_included(S):
    for decision, arg, want in [("keep", "", "[todo water-plants] keep"),
                                ("date", "next\nTuesday   after lunch", "[todo water-plants] date: next Tuesday after lunch"),
                                ("hand", "Demo\nBot", "[todo water-plants] hand: Demo Bot")]:
        r = S.c.post("/api/listround/answer", json={"feed": "todos", "id": "water-plants", "decision": decision, "arg": arg})
        assert r.json() == {"ok": True, "sent": True}
        assert S.sent[-1] == ("okrbot", want) and S.labels[-1] == "voice-bridge todo-round"


def test_a_bad_answer_or_a_list_that_is_off_is_refused(S):
    r = S.c.post("/api/listround/answer", json={"feed": "todos", "id": "water-plants", "decision": "nope"})
    assert r.status_code == 409 and r.json() == {"ok": False, "sent": False, "why": "bad-answer"}
    r = S.c.post("/api/listround/answer", json={"feed": "nolist", "id": "x", "decision": "done"})
    assert r.status_code == 409 and r.json()["why"] == "off"
    S.mode = "off"
    r = S.c.post("/api/listround/answer", json={"feed": "todos", "id": "water-plants", "decision": "done"})
    assert r.status_code == 409 and r.json()["why"] == "off" and S.sent == []


def test_nothing_of_their_text_in_the_log(S, caplog):
    caplog.set_level("INFO")
    R._logged.clear()
    S.c.get("/api/listround")
    S.c.post("/api/listround/answer", json={"feed": "todos", "id": "water-plants", "decision": "date",
                                            "arg": "secret words here"})
    text = caplog.text
    assert "secret words" not in text and "Water the plants" not in text
    assert "listround-answer" in text and "listround-feed todos" in text


def test_a_todo_with_its_own_context_tag_is_held_like_a_loop():
    driving = H.compute(driving=True)["contexts"]
    v = R.todos_view({"items": [
        {"slug": "solder", "assignee": "Casey", "prompt": "Solder the board. Do it now?", "context": "shop"},
        {"slug": "call", "assignee": "Casey", "prompt": "Call Sam. Do it now?"}]})
    assert v["items"][0]["context"] == "shop" and "context" not in v["items"][1]
    held = R.hold_own(v, driving)
    assert [it["id"] for it in held["items"]] == ["solder", "call"]  # nothing removed
    assert [it["id"] for it in held["items"] if it.get("ctx_held")] == ["solder"]
    assert json.dumps(R.hold_own(v, None)) == json.dumps(v)  # the filter off: as before
    # a feed's own rule for an item with no tag (FEED_SPEC context_of)
    held = R.hold_own(v, driving, lambda it: "desk" if it["id"] == "call" else "")
    assert [it["id"] for it in held["items"] if it.get("ctx_held")] == ["solder", "call"]


def test_a_feed_spec_is_checked():
    async def rd(r, cfg):
        return {"ok": True, "items": []}
    ok = R.check_spec("errands", {"kind": "errand", "read": rd, "answer": rd})
    assert ok["label"] == R.LABEL and ok["batch"] is None and ok["loop_fields"] == {}
    for bad in ({"kind": "Errand", "read": rd, "answer": rd}, {"kind": "errand", "answer": rd},
                {"kind": "errand", "read": rd, "answer": rd, "batch": 0},
                {"kind": "errand", "read": rd, "answer": rd, "defaults": {"n": 1}}, "nope"):
        with pytest.raises(ValueError):
            R.check_spec("errands", bad)
