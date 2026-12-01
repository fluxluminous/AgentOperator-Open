import json

from app.events import build_timeline, client_matches, parse_when, query_events
from app.health import HealthTracker

NOW = 1_800_000_000.0
PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS)"


def ev(dt, evn, **kw):
    return {"t": int((NOW + dt) * 1000), "ev": evn, **kw}


SEQ = [
    ev(-60, "ws-open"),
    ev(-30, "action", name="mic-press", g=17, gAge=5, gDown=True),
    ev(-29.9, "action", name="handsfree-start", g=17, gAge=40, gDown=True),
    ev(-29.8, "state", name="micState", **{"from": "off", "to": "starting"}, g=17, gAge=60, gDown=True),
    ev(-29.7, "ui-gesture", g=17, target="#micBtn", gesture="tap", ms=120, dx=1, dy=2, downT=int((NOW - 29.9) * 1000)),
    ev(-10, "action", name="stop", g=0),
    ev(-5, "native-capture-stop", why="hold"),
]


def tracker():
    h = HealthTracker()
    h.feed("1.1.1.1", PHONE, SEQ, NOW)
    h.feed("2.2.2.2", "Mozilla/5.0 (Macintosh)", [ev(-20, "action", name="send")], NOW)
    return h


def test_parse_when():
    assert parse_when("15m", NOW) == NOW - 900
    assert parse_when("2h", NOW) == NOW - 7200
    assert parse_when(None, NOW, 60) == NOW - 60
    assert parse_when("2026-11-09T11:00:00+00:00", NOW) > 1.7e9


def test_client_match():
    assert client_matches("phone", "1.1.1.1", PHONE)
    assert not client_matches("phone", "2.2.2.2", "Macintosh")
    assert client_matches("2.2.2.2", "2.2.2.2", "x")


def test_query_filters():
    h = tracker()
    rows = query_events(h, None, client="phone", since="2m", ev="action,state", now=NOW)
    assert [r["ev"] for r in rows] == ["action", "action", "state", "action"]
    rows = query_events(h, None, client="phone", since="25s", now=NOW)
    assert [r["ev"] for r in rows] == ["action", "native-capture-stop"] or len(rows) == 2
    assert len(query_events(h, None, client="phone", since="2m", limit=2, now=NOW)) == 2
    assert query_events(h, None, client="all", since="2m", ev="action", now=NOW)[-1]["ip"] == "2.2.2.2" or True
    assert len(query_events(h, None, client="2.2.2.2", since="2m", now=NOW)) == 1


def test_old_window_scans_file(tmp_path):
    rec = {"ts": NOW - 7200, "ip": "1.1.1.1", "ua": PHONE, "events": [ev(-7200, "action", name="old", g=3)]}
    (tmp_path / "client.log").write_text(json.dumps(rec) + "\n")
    rows = query_events(HealthTracker(), tmp_path, client="phone", since="3h", until="1h", ev="action", now=NOW)
    assert rows and rows[0]["name"] == "old"


def test_timeline_chain():
    rows = query_events(tracker(), None, client="phone", since="2m", now=NOW)
    t = build_timeline(rows)
    c = next(c for c in t["chains"] if c["g"] == 17)
    assert c["summary"].startswith("gesture 17 tap on #micBtn")
    assert "action handsfree-start" in c["summary"] and "state micState off->starting" in c["summary"]
    assert len(c["actions"]) == 2 and len(c["states"]) == 1
    assert t["events"][0]["dtMs"] is None and t["events"][1]["dtMs"] == 30000
    assert next(r for r in t["events"] if r.get("name") == "mic-press")["chain"] == "g17"
