"""Pinned agents for the web sessions list: stored on the bridge, keyed by agent identity."""

from app.sessions import display_names, merge_roster


def test_store_roundtrip_and_order(tmp_path):
    from app.pins import PinStore
    p = PinStore(tmp_path / "pins.json")
    assert p.get() == {"pins": [], "updated": None}  # never set: a client may seed it
    p.set([{"persona": "sproutbot", "dir": "redmac:/h/code/SproutBot", "name": "SproutBot"},
           {"persona": None, "dir": "graymac:/h/code/ZestFX", "name": "ZestFX"}])
    again = PinStore(tmp_path / "pins.json").get()
    assert [e["name"] for e in again["pins"]] == ["SproutBot", "ZestFX"]
    assert again["updated"]
    p.set(list(reversed(again["pins"])))  # a reorder is a whole-list write
    assert [e["name"] for e in PinStore(tmp_path / "pins.json").get()["pins"]] == ["ZestFX", "SproutBot"]


def test_store_drops_junk(tmp_path):
    from app.pins import MAX_PINS, PinStore
    p = PinStore(tmp_path / "pins.json")
    got = p.set([{"name": "no identity"}, "x", {"dir": "m:/a"}] + [{"persona": f"p{i}"} for i in range(80)])
    assert got["pins"][0] == {"persona": None, "dir": "m:/a", "name": ""}
    assert len(got["pins"]) == MAX_PINS
    (tmp_path / "bad.json").write_text("{not json")
    assert PinStore(tmp_path / "bad.json").get()["pins"] == []


def test_pins_endpoint(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from app import main
    from app.pins import PinStore
    store = PinStore(tmp_path / "pins.json")

    class M:
        pins = store
    monkeypatch.setattr(main, "mgr", lambda request: M)
    c = TestClient(main.app)
    assert c.get("/api/roster/pins").json() == {"pins": [], "updated": None}
    r = c.put("/api/roster/pins", json={"pins": [{"persona": "operator", "dir": "redmac:/h/op", "name": "Operator"}]})
    assert r.status_code == 200 and r.json()["pins"][0]["persona"] == "operator"
    assert c.get("/api/roster/pins").json()["pins"][0]["name"] == "Operator"


def test_rows_carry_persona_across_clear():
    """After /clear the new session id still maps to the persona (via its pane), so a
    pin keyed by persona keeps it."""
    plist = [{"session_id": "old-id", "name": "sproutbot", "pane": "%6", "cwd": "/h/code/SproutBot"}]
    agents = [{"sessionId": "new-id", "pid": 1, "cwd": "/h/code/SproutBot", "name": "sproutbot-b4", "startedAt": 2}]
    d = display_names(agents, {"new-id": "%6"}, {}, plist)
    assert d["new-id"]["persona"] == "sproutbot"
    rows = merge_roster(agents, [], {}, lambda sid, cwd=None: {"voice": "af_heart", "speed": 1.0}, set(),
                        alive_check=lambda p: True, relay_panes={"new-id": "%6"}, display=d)
    assert rows[0]["persona"] == "sproutbot"
    none = display_names([{"sessionId": "k", "pid": 2, "cwd": "/h/code/Kynk"}], {}, {}, plist)
    assert none["k"]["persona"] is None


def test_persona_main_is_its_own_session_not_a_job_in_its_folder():
    """PlannerBot, 2026-11-29: a headless job in the persona's folder carried the persona too, and
    a live handoff by name was ambiguous. Only the registered id or the persona's pane is main."""
    plist = [{"session_id": "main", "name": "PlannerBot", "pane": "%3", "cwd": "/h/code/PlannerBot"}]
    agents = [{"sessionId": "main", "pid": 1, "cwd": "/h/code/PlannerBot", "startedAt": 1},
              {"sessionId": "job", "pid": 2, "cwd": "/h/code/PlannerBot", "startedAt": 2},
              {"sessionId": "cleared", "pid": 3, "cwd": "/h/code/PlannerBot", "startedAt": 3}]
    d = display_names(agents, {"main": "%3", "job": "%51", "cleared": "%3"}, {}, plist)
    assert [d[s]["persona"] for s in ("main", "job", "cleared")] == ["PlannerBot"] * 3
    assert [d[s]["persona_main"] for s in ("main", "job", "cleared")] == [True, False, True]
    rows = merge_roster(agents[:2], [], {}, lambda sid, cwd=None: {"voice": "af_heart", "speed": 1.0}, set(),
                        alive_check=lambda p: True, relay_panes={"main": "%3"}, display=d)
    assert {r["session_id"]: r["persona_main"] for r in rows} == {"main": True, "job": False}
