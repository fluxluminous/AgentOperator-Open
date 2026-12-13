import json
import sys
import time
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import phonealerts as pa

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "fleet"))
import fleet  # noqa: E402

NOW = 1_800_000_000.0


def row(i, **over):
    r = {"ts": NOW - 60 + i, "priority": 2, "message": f"alert {i}", "id": f"id{i}", "sid": "s1",
         "from": "Bot", "quiet": False}
    r.update(over)
    return r


def write(path, *rows):
    with path.open("a") as f:
        for r in rows:
            f.write(json.dumps(r) + "\n")


@pytest.mark.parametrize("hour,quiet", [(22, False), (23, True), (0, True), (7, True), (8, False), (12, False)])
def test_quiet_hours_match_the_fleet_rule(hour, quiet):
    assert pa.in_quiet_hours(hour) is quiet
    assert fleet._quiet_now.__code__  # the rule it mirrors
    assert pa.in_quiet_hours(hour, (9, 17)) is (9 <= hour < 17)


def test_priority_filter():
    assert pa.to_alert(row(0, priority=0), NOW) is None
    assert pa.to_alert(row(0, priority=1), NOW) is None
    assert pa.to_alert(row(0, priority=2), NOW)["priority"] == 2
    assert pa.to_alert(row(0, priority="3"), NOW)["priority"] == 3


def test_quiet_priority_2_waits_and_old_rows_never_pop_up():
    assert pa.to_alert(row(0, quiet=True), NOW) is None  # held for 8 AM, not shown now
    assert pa.to_alert(row(0, ts=NOW - pa.MAX_AGE_S - 1), NOW) is None
    assert pa.to_alert(row(0, message="  "), NOW) is None
    assert pa.to_alert("junk", NOW) is None
    assert pa.to_alert(row(0, ts="x"), NOW) is None


def test_row_without_quiet_field_is_judged_by_the_hour(monkeypatch):
    r = row(0)
    del r["quiet"]
    monkeypatch.setattr(pa.time, "localtime", lambda ts=None: time.struct_time((2026, 1, 1, 2, 0, 0, 0, 1, 0)))
    assert pa.to_alert(r, NOW) is None
    monkeypatch.setattr(pa.time, "localtime", lambda ts=None: time.struct_time((2026, 1, 1, 14, 0, 0, 0, 1, 0)))
    assert pa.to_alert(r, NOW)["text"] == "alert 0"


def test_alert_shape_and_fallback_id():
    a = pa.to_alert(row(0, message="line one\n  line two"), NOW)
    assert a == {"id": "id0", "ts": NOW - 60, "priority": 2, "text": "line one line two", "sid": "s1", "from": "Bot"}
    r = row(1)
    del r["id"], r["sid"], r["from"]
    b = pa.to_alert(r, NOW)
    assert b["id"] == pa.alert_id(r) and len(b["id"]) == 16 and b["sid"] == "" and b["from"] == ""


def test_a_prompt_alert_says_so_and_carries_no_more_words():
    a = pa.to_alert(row(0, kind="prompt"), NOW)
    assert a["kind"] == "prompt" and a["text"] == row(0)["message"].strip() and a["sid"] == "s1"
    assert "kind" not in pa.to_alert(row(0), NOW)
    assert "kind" not in pa.to_alert(row(0, kind="other"), NOW)
    assert "kind" not in pa.to_alert(row(0, kind="prompt", sid=""), NOW)  # nothing to read


def test_an_approval_alert_carries_the_cards_id_so_the_page_raises_the_card():
    aid = "0123456789abcdef0123456789abcdef"
    assert pa.to_alert(row(0, approval=aid), NOW)["approval"] == aid
    assert "approval" not in pa.to_alert(row(0), NOW)
    for bad in ("", "../x", "ABC", 5, "a" * 80):
        assert "approval" not in pa.to_alert(row(0, approval=bad), NOW)


def test_fleets_alert_row_names_the_approval(monkeypatch):
    monkeypatch.setattr(fleet, "_session_name", lambda sid: "operator")
    monkeypatch.setattr(fleet, "_quiet_now", lambda cfg: False)
    monkeypatch.setattr(fleet, "_owner_wait_cfg", lambda: {"quiet": [23, 8]})
    r = fleet._alert_row("Approval needed", 2, "op-sid", approval="ab" * 16)
    assert r["approval"] == "ab" * 16 and pa.to_alert(dict(r, ts=NOW), NOW)["approval"] == "ab" * 16
    assert "approval" not in fleet._alert_row("x", 2)


def test_an_ask_alert_carries_the_agents_question_whole(monkeypatch):
    """Dec 10, 2:45 PM: his tap on "Waiting on you" must land on the reply holding the question,
    so the alert carries the question whole (its text is cut at 120 characters)."""
    monkeypatch.setattr(fleet, "_session_name", lambda sid: "builder")
    monkeypatch.setattr(fleet, "_quiet_now", lambda cfg: False)
    monkeypatch.setattr(fleet, "_owner_wait_cfg", lambda: {"quiet": [23, 8]})
    q = "One question: should the older reply still play when the newer one repeats it?"
    r = fleet._alert_row("Waiting on you: builder (12m): One question: should the...", 2, "s-b",
                         kind="ask", ask=q)
    a = pa.to_alert(dict(r, ts=NOW), NOW)
    assert a["kind"] == "ask" and a["ask"] == q and a["sid"] == "s-b"
    assert "ask" not in fleet._alert_row("x", 2, "s-b")
    assert "ask" not in pa.to_alert(row(0, kind="ask"), NOW)  # no words: an ordinary alert
    assert "kind" not in pa.to_alert(row(0, kind="ask", ask=q, sid=""), NOW)  # no session


def test_watcher_starts_at_the_end_then_broadcasts_each_new_alert_once(tmp_path):
    log = tmp_path / "alerts.jsonl"
    write(log, row(0))  # before the bridge started: never pushed
    sent = []
    feed = pa.AlertFeed(log, broadcast=sent.append, clock=lambda: NOW)
    assert feed.poll() == []
    write(log, row(1), row(2, priority=1), row(3, quiet=True), row(1))
    got = feed.poll()
    assert [a["id"] for a in got] == ["id1"]
    assert sent == [{"type": "phone_alert", **got[0]}]
    write(log, row(1))
    assert feed.poll() == [] and len(sent) == 1


def test_watcher_waits_for_a_whole_line(tmp_path):
    log = tmp_path / "alerts.jsonl"
    log.write_text("")
    feed = pa.AlertFeed(log, clock=lambda: NOW)
    feed.poll()
    with log.open("a") as f:
        f.write(json.dumps(row(5))[:20])
    assert feed.poll() == []
    with log.open("a") as f:
        f.write(json.dumps(row(5))[20:] + "\n")
    assert [a["id"] for a in feed.poll()] == ["id5"]


def test_watcher_missing_file_then_created(tmp_path):
    log = tmp_path / "alerts.jsonl"
    feed = pa.AlertFeed(log, clock=lambda: NOW)
    assert feed.poll() == []
    write(log, row(7))
    assert [a["id"] for a in feed.poll()] == ["id7"]


def test_recent_since_and_dedupe(tmp_path):
    log = tmp_path / "alerts.jsonl"
    write(log, row(0), row(1), row(1), row(2, priority=1), "not json")
    feed = pa.AlertFeed(log, clock=lambda: NOW)
    assert [a["id"] for a in feed.recent()] == ["id0", "id1"]
    assert [a["id"] for a in feed.recent(since=NOW - 60)] == ["id1"]
    assert pa.AlertFeed(tmp_path / "none.jsonl").recent() == []


def test_endpoint(tmp_path):
    log = tmp_path / "alerts.jsonl"
    write(log, row(0), row(1, priority=3))
    app = FastAPI()
    app.include_router(pa.router)
    c = TestClient(app)
    assert c.get("/api/alerts").json()["alerts"] == []  # no feed wired: empty, not an error
    app.state.phone_alerts = pa.AlertFeed(log, clock=lambda: NOW)
    j = c.get("/api/alerts", params={"since": NOW - 60}).json()
    assert [a["id"] for a in j["alerts"]] == ["id1"] and j["now"] == NOW


def test_fleet_alert_row_names_the_session_and_quiet_hours(monkeypatch):
    monkeypatch.setattr(fleet, "_session_name", lambda sid: "Bot")
    monkeypatch.setattr(fleet, "_quiet_now", lambda cfg: cfg["quiet"] == [23, 8])
    monkeypatch.setattr(fleet, "_owner_wait_cfg", lambda: {"quiet": [23, 8]})
    r = fleet._alert_row("hi", 2, "s1")
    assert r["sid"] == "s1" and r["from"] == "Bot" and r["quiet"] is True and r["priority"] == 2
    assert len(r["id"]) == 16 and r["message"] == "hi"
    assert "sid" not in fleet._alert_row("hi", 2, "")
    a = pa.to_alert(dict(fleet._alert_row("hi", 3, "s1"), quiet=False), time.time())
    assert a["sid"] == "s1" and a["from"] == "Bot" and a["priority"] == 3


def test_fleet_alert_source_never_raises(monkeypatch):
    def boom():
        raise RuntimeError("ps failed")
    monkeypatch.setattr(fleet, "_session_of_process", boom)
    assert fleet._alert_source() == ""
    monkeypatch.setattr(fleet, "_session_of_process", lambda: {"session_id": "abc"})
    assert fleet._alert_source() == "abc"


# Quiet hours (Casey, 2026-11-26): priority 3 at any hour; priority 2 held until 8 AM.
from datetime import datetime  # noqa: E402

NIGHT = datetime(2026, 11, 26, 2, 0).timestamp()      # 2 AM local, in quiet hours
EIGHT = datetime(2026, 11, 26, 8, 0).timestamp()      # the end of that quiet window


def test_quiet_end_is_the_next_8_am():
    assert pa.quiet_end(NIGHT) == EIGHT
    assert pa.quiet_end(datetime(2026, 11, 25, 23, 30).timestamp()) == EIGHT
    assert pa.quiet_end(EIGHT) == datetime(2026, 11, 27, 8, 0).timestamp()


def test_priority_3_pops_up_in_quiet_hours():
    a = pa.to_alert(row(0, ts=NIGHT, priority=3, quiet=True), NIGHT + 5)
    assert a["ts"] == NIGHT and "held" not in a


def test_priority_2_in_quiet_hours_is_held_until_8_am_then_ages_out():
    r = row(0, ts=NIGHT, quiet=True)
    assert pa.to_alert(r, NIGHT + 5) is None
    assert pa.to_alert(r, EIGHT - 1) is None
    a = pa.to_alert(r, EIGHT + 1)
    assert a["held"] is True and a["raised"] == NIGHT and EIGHT <= a["ts"] < EIGHT + 1
    assert pa.to_alert(r, EIGHT + pa.MAX_AGE_S + 2) is None  # only the night just ended
    assert pa.to_alert(r, EIGHT + 86400) is None             # never days later


def test_held_alerts_keep_their_order_with_distinct_times():
    a = pa.judge(row(0, ts=NIGHT, quiet=True))
    b = pa.judge(row(1, ts=NIGHT + 1, quiet=True))
    assert EIGHT < a["ts"] < b["ts"] < EIGHT + 1


def test_watcher_holds_quiet_priority_2_and_broadcasts_it_at_8(tmp_path):
    log = tmp_path / "alerts.jsonl"
    log.write_text("")
    now = [NIGHT]
    sent = []
    feed = pa.AlertFeed(log, broadcast=sent.append, clock=lambda: now[0])
    feed.poll()
    write(log, row(0, ts=NIGHT, quiet=True), row(1, ts=NIGHT, priority=3, quiet=True))
    assert [a["id"] for a in feed.poll()] == ["id1"]  # priority 3 at once
    now[0] = EIGHT - 1
    assert feed.poll() == []
    now[0] = EIGHT + 2
    got = feed.poll()
    assert [a["id"] for a in got] == ["id0"] and got[0]["held"] is True
    assert [e["id"] for e in sent] == ["id1", "id0"]
    assert feed.poll() == [] and feed.held == {}


def test_held_alert_too_old_at_release_is_dropped(tmp_path):
    log = tmp_path / "alerts.jsonl"
    log.write_text("")
    now = [NIGHT]
    feed = pa.AlertFeed(log, clock=lambda: now[0])
    feed.poll()
    write(log, row(0, ts=NIGHT, quiet=True))
    feed.poll()
    now[0] = EIGHT + pa.MAX_AGE_S + 5  # the bridge was not polling at 8 (asleep)
    assert feed.poll() == [] and feed.held == {}


def test_bridge_restarted_in_the_night_still_releases_at_8(tmp_path):
    log = tmp_path / "alerts.jsonl"
    write(log, row(0, ts=NIGHT, quiet=True), row(1, ts=NIGHT - 86400, quiet=True))
    now = [NIGHT + 60]
    feed = pa.AlertFeed(log, clock=lambda: now[0])
    assert feed.poll() == [] and list(feed.held) == ["id0"]  # last night's is long past
    now[0] = EIGHT + 1
    assert [a["id"] for a in feed.poll()] == ["id0"]


def test_recent_lists_a_held_alert_from_8_am(tmp_path):
    log = tmp_path / "alerts.jsonl"
    write(log, row(0, ts=NIGHT, quiet=True))
    now = [EIGHT - 10]
    feed = pa.AlertFeed(log, clock=lambda: now[0])
    assert feed.recent(since=NIGHT) == []
    now[0] = EIGHT + 10
    assert [a["id"] for a in feed.recent(since=EIGHT - 10)] == ["id0"]
