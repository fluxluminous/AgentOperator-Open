"""Places (app/places.py): named places, the phone's enter / exit events, bounce rules,
subscriptions, delivery to sessions as fleet wakes, "here", and coordinates kept out of logs."""

import asyncio
import json
import logging
import re
import time
from pathlib import Path

import pytest

from app import main
from app.places import PlaceError, PlacesStore

from test_sessions import client  # noqa: F401  (fixture)

WEB = Path(__file__).resolve().parents[2] / "web"
KITCHEN = (1.234567, 2.765432)


class Clock:
    def __init__(self):
        self.t = 1_800_000_000.0

    def __call__(self):
        return self.t


def store(tmp_path, clock=None, allow=("operator",)):
    """A store with these personas switched on in Settings > Places (the event tests need one)."""
    s = PlacesStore(tmp_path, now=clock or Clock())
    for name in allow:
        s.set_access({"name": name, "persona": name}, True, by="iPhone (dev-phone)")
    return s


def lines(p: Path):
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


def ev(clock, kind="enter", place="kitchen", dt=0.0, acc=40, device="dev-phone"):
    return {"device": device, "place": place, "kind": kind, "at": int((clock.t + dt) * 1000), "accuracy_m": acc}


# ---------------------------------------------------------------- places

def test_put_move_remove_and_the_change_log(tmp_path):
    c = Clock()
    s = store(tmp_path, c, allow=())
    rec = s.put("  The Kitchen ", *KITCHEN, by="agent:operator")
    assert rec == {"name": "the kitchen", "lat": KITCHEN[0], "lon": KITCHEN[1], "radius_m": 150,
                   "updated": int(c.t * 1000), "by": "agent:operator"}
    s.put("the kitchen", 1.1, 2.6, 300, by="dev-phone")
    assert s.places()[0]["radius_m"] == 300
    s.put("the kitchen", 1.2, 2.7, by="dev-phone")  # moved: keeps its radius
    assert s.places()[0]["radius_m"] == 300
    assert s.remove("THE KITCHEN", by="agent:x") is True and s.places() == []
    assert s.remove("the kitchen") is False
    log = lines(tmp_path / "places_log.jsonl")
    assert [x["action"] for x in log] == ["add", "move", "move", "remove"]
    assert log[0]["by"] == "agent:operator" and log[-1]["by"] == "agent:x"


@pytest.mark.parametrize("name,lat,lon,r", [("", 1, 1, None), ("state", 1, 1, None), ("x" * 41, 1, 1, None),
                                            ("a/b", 1, 1, None), ("ok", 91, 1, None), ("ok", 1, 181, None),
                                            ("ok", 1, 1, 50), ("ok", 1, 1, 5000), ("ok", "1", 1, None)])
def test_bad_places_are_refused(tmp_path, name, lat, lon, r):
    with pytest.raises(PlaceError) as e:
        store(tmp_path, allow=()).put(name, lat, lon, r)
    assert e.value.status == 400 and not (tmp_path / "places.json").exists()


def test_at_most_twenty_places(tmp_path):
    s = store(tmp_path)
    for i in range(20):
        s.put(f"p{i}", 1, i / 100)
    with pytest.raises(PlaceError) as e:
        s.put("one more", 1, 0)
    assert e.value.code == "too_many"
    s.put("p3", 2, 0)  # moving one is fine


# ---------------------------------------------------------------- events

def test_enter_and_exit_update_where_he_is(tmp_path):
    c = Clock()
    s = store(tmp_path, c)
    s.put("kitchen", *KITCHEN)
    ans, who, text = s.event(ev(c))
    assert ans["outcome"] == "delivering" and who == [{"session": "operator", "machine": ""}]
    assert re.fullmatch(r"Places: The owner arrived at kitchen, \d{1,2}:\d\d [AP]M\.", text)
    st = s.state()
    assert st["here"][0]["place"] == "kitchen" and st["places"]["kitchen"]["inside"] is True
    c.t += 3600
    ans, who, text = s.event(ev(c, "exit"))
    assert ans["outcome"] == "no_subscribers" and who == []  # departures tell nobody by default
    assert text.startswith("Places: The owner left kitchen, ")
    st = s.state()
    assert st["here"] == [] and st["places"]["kitchen"]["inside"] is False
    assert st["places"]["kitchen"]["enter"] < st["places"]["kitchen"]["exit"]
    assert st["last_event"]["kind"] == "exit"


def test_bounces_repeats_and_bad_events_are_dropped(tmp_path):
    c = Clock()
    s = store(tmp_path, c)
    s.put("kitchen", *KITCHEN)
    assert s.event(ev(c))[0]["outcome"] == "delivering"
    assert s.event(ev(c))[0]["outcome"] == "duplicate"  # the phone retried the same post
    c.t += 60
    assert s.event(ev(c, "exit"))[0]["outcome"] == "no_subscribers"
    c.t += 60
    assert s.event(ev(c))[1] == []  # enter again 2 minutes after the first: a bounce
    assert s.event(ev(c, dt=-1))[0]["outcome"] == "bounce"
    c.t += 5 * 60
    assert s.event(ev(c))[0]["outcome"] == "delivering"  # past 5 minutes: real
    assert s.event(ev(c, "exit", dt=-3600))[0]["outcome"] == "out_of_order"
    c.t += 600
    assert s.event(ev(c, "exit", acc=1500))[0]["outcome"] == "inaccurate"
    assert s.event(ev(c, "exit", acc=None))[0]["outcome"] == "no_subscribers"  # no fix known: iOS's word is taken
    assert s.event(ev(c, place="nowhere"))[0]["outcome"] == "unknown_place"
    assert s.event(ev(c, place="a/b"))[0]["outcome"] == "unknown_place"
    with pytest.raises(PlaceError):
        s.event(ev(c, kind="dwell"))


def test_late_events_say_so_and_very_late_ones_tell_nobody(tmp_path):
    c = Clock()
    s = store(tmp_path, c)
    s.put("kitchen", *KITCHEN)
    ans, who, text = s.event(ev(c, dt=-30 * 60))  # off the tailnet for half an hour
    assert who and "reported it 30 minutes late" in text
    ans, who, text = s.event(ev(c, "exit", dt=-0.5))
    c.t += 4 * 3600
    ans, who, text = s.event(ev(c, dt=-3 * 3600))
    assert ans["outcome"] == "late" and who == []
    assert s.state()["places"]["kitchen"]["inside"] is True  # where the owner is still follows
    ans, _, _ = s.event(ev(c, dt=+3600))  # a clock from the future is now
    assert ans["outcome"] in ("delivering", "bounce")


# ---------------------------------------------------------------- subscriptions

def test_nobody_hears_by_default_not_even_the_operator(tmp_path):
    c = Clock()
    s = store(tmp_path, c, allow=())
    s.put("kitchen", *KITCHEN)
    s.subscribe("kitchen", "both", "Plannerbot", by="agent:Plannerbot")
    assert s.subscribers("kitchen", "enter") == [] and s.subscribers("kitchen", "exit") == []
    ans, who, _ = s.event(ev(c))
    assert ans["outcome"] == "no_subscribers" and who == []
    assert s.state()["places"]["kitchen"]["inside"] is True  # where the owner is still follows, on this Mac only
    assert s.get()["allowed"] == []
    assert {(x["session"], x["kind"]) for x in s.get()["dormant"]} == {("Plannerbot", "enter"), ("Plannerbot", "exit")}


def test_allowed_agents_hear_arrivals_until_they_subscribe_narrower(tmp_path):
    c = Clock()
    s = store(tmp_path, c, allow=())
    s.put("kitchen", *KITCHEN)
    s.put("library", 1, 0)
    s.set_access({"name": "U", "persona": "U", "machine": "studiomac"}, True, by="iPhone")
    u = {"session": "U", "machine": "studiomac"}
    # the default for an allowed agent: every arrival, no departures
    assert s.subscribers("kitchen", "enter") == [u] and s.subscribers("library", "enter") == [u]
    assert s.subscribers("kitchen", "exit") == []
    # once it subscribes to something, exactly that applies
    s.subscribe("kitchen", "exit", "U", machine="studiomac", by="agent:U")
    assert s.subscribers("kitchen", "enter") == [] and s.subscribers("kitchen", "exit") == [u]
    s.subscribe("*", "enter", "U", machine="studiomac", by="agent:U")
    assert s.subscribers("library", "enter") == [u]
    # a named session (not a persona) is matched by its name or its id
    s.set_access({"name": "Bake list", "session_id": "abc-123", "machine": "travelmac"}, True, by="iPhone")
    assert {"session": "abc-123", "machine": "travelmac"} in s.subscribers("library", "enter")
    assert s.allowed("bake list") and s.allowed("abc-123") and not s.allowed("abc-123", "studiomac")
    s.subscribe("library", "enter", "plannerbot")  # not allowed: kept, dormant
    assert all(x["session"] != "plannerbot" for x in s.subscribers("library", "enter"))
    with pytest.raises(PlaceError) as e:
        s.subscribe("nowhere", "enter", "x")
    assert e.value.code == "unknown_place"
    with pytest.raises(PlaceError):
        s.subscribe("kitchen", "dwell", "x")
    with pytest.raises(PlaceError):
        s.subscribe("kitchen", "enter", "rm -rf; x")
    s.remove("kitchen")
    assert "kitchen" not in s.get()["subs"]


def test_a_dormant_subscription_wakes_when_owner_allows_the_agent(tmp_path):
    c = Clock()
    s = store(tmp_path, c, allow=())
    s.put("kitchen", *KITCHEN)
    out = s.subscribe("kitchen", "exit", "Plannerbot", by="agent:U")
    assert out["dormant"] is True and "Settings > Places" in out["message"]
    assert s.subscribers("kitchen", "exit") == []
    s.set_access({"name": "Planner bot", "persona": "Plannerbot"}, True, by="iPhone (dev-phone)")
    assert s.subscribers("kitchen", "exit") == [{"session": "Plannerbot", "machine": ""}]
    assert s.subscribers("kitchen", "enter") == []  # it chose departures only
    assert s.get()["dormant"] == []
    s.set_access({"name": "Planner bot", "persona": "Plannerbot"}, False, by="iPhone (dev-phone)")
    assert s.subscribers("kitchen", "exit") == [] and s.get()["dormant"]  # off again: kept, quiet


def test_the_allow_list_change_log_and_bad_entries(tmp_path):
    c = Clock()
    s = store(tmp_path, c, allow=())
    assert s.set_access({"name": "U", "persona": "U"}, True, by="iPhone (dev-phone)")["changed"] is True
    assert s.set_access({"name": "U", "persona": "u"}, True, by="iPhone")["changed"] is False  # same agent
    assert [e["name"] for e in s.get()["allowed"]] == ["U"]  # one entry, not two
    s.set_access({"persona": "U"}, False, by="iPhone (dev-phone)")
    log = lines(tmp_path / "places_log.jsonl")
    assert [(x["action"], x["agent"], x["by"]) for x in log] == [("allow", "U", "iPhone (dev-phone)"),
                                                                 ("disallow", "U", "iPhone (dev-phone)")]
    assert all("ts" in x for x in log)
    for bad in (None, {}, {"name": "rm -rf; x"}, {"name": "x", "session_id": "../etc"}, {"name": "x", "machine": "a b"}):
        with pytest.raises(PlaceError):
            s.set_access(bad, True, by="iPhone")
    with pytest.raises(PlaceError) as e:
        s.require_allowed("U")
    assert e.value.status == 403 and "Settings > Places" in e.value.message


def test_migration_keeps_places_and_subscriptions_and_sends_nothing(tmp_path):
    """A places.json from before the allow list (the operator heard arrivals by default)."""
    c = Clock()
    (tmp_path / "places.json").write_text(json.dumps({
        "places": {"kitchen": {"name": "kitchen", "lat": KITCHEN[0], "lon": KITCHEN[1], "radius_m": 150, "updated": 1, "by": "dev-1"}},
        "subs": {}}))
    s = PlacesStore(tmp_path, now=c)
    assert [p["name"] for p in s.places()] == ["kitchen"]
    ans, who, _ = s.event(ev(c))
    assert ans["outcome"] == "no_subscribers" and who == []
    # one that had the old default written out ([operator] plus a session) keeps it, dormant
    (tmp_path / "places.json").write_text(json.dumps({
        "places": {"kitchen": {"name": "kitchen", "lat": KITCHEN[0], "lon": KITCHEN[1], "radius_m": 150}},
        "subs": {"kitchen": {"enter": [{"session": "operator", "machine": ""}, {"session": "Plannerbot", "machine": ""}]}}}))
    s = PlacesStore(tmp_path, now=c)
    assert s.subscribers("kitchen", "enter") == [] and len(s.get()["dormant"]) == 2
    s.put("library", 1, 0)  # the next write keeps everything and adds the empty allow list
    d = json.loads((tmp_path / "places.json").read_text())
    assert d["v"] == 2 and d["allowed"] == [] and set(d["places"]) == {"kitchen", "library"}
    assert len(d["subs"]["kitchen"]["enter"]) == 2
    s.set_access({"name": "Plannerbot", "persona": "Plannerbot"}, True, by="iPhone")
    assert s.subscribers("kitchen", "enter") == [{"session": "Plannerbot", "machine": ""}]


def test_a_radius_alone_resizes_without_coordinates(tmp_path):
    s = store(tmp_path)
    s.put("kitchen", *KITCHEN)
    rec = s.put("kitchen", None, None, 400, by="agent:operator")
    assert (rec["lat"], rec["lon"], rec["radius_m"]) == (KITCHEN[0], KITCHEN[1], 400)
    with pytest.raises(PlaceError) as e:
        s.put("nowhere", None, None, 400)
    assert e.value.code == "unknown_place"


# ---------------------------------------------------------------- privacy

def test_coordinates_never_reach_the_logs(tmp_path, caplog):
    caplog.set_level(logging.DEBUG)
    c = Clock()
    s = store(tmp_path, c)
    s.put("kitchen", *KITCHEN)
    s.event(ev(c))
    c.t += 600
    s.event(ev(c, "exit"))
    s.delivered("kitchen", "exit", "operator", True)
    blob = (tmp_path / "places_events.jsonl").read_text() + caplog.text
    for x in (str(KITCHEN[0]), str(KITCHEN[1]), "1.2345", "2.7654"):
        assert x not in blob
    assert "kitchen" in blob


def test_the_page_logs_no_coordinates():
    """places.js: every clog line carries names and outcomes, never lat / lon."""
    js = (WEB / "places.js").read_text()
    calls = re.findall(r"log\(\s*\"[^\"]+\"\s*,\s*\{([^}]*)\}", js)
    assert calls, "places.js logs through log(...)"
    for body in calls:
        assert not re.search(r"\b(lat|lon|latitude|longitude|coords?)\b", body), body


# ---------------------------------------------------------------- HTTP

def _fake_fleet(calls, rc=0, out='{"mode": "tmux", "delivered": true}'):
    async def run(target, machine, args, timeout):
        calls.append((target, machine, args))
        return rc, out
    return run


def _wait(pred, t=3.0):
    end = time.time() + t
    while time.time() < end:
        if pred():
            return True
        time.sleep(0.02)
    return False


def _paired(c):
    """The owner's paired app: the header the page sends (approvals.js deviceAuth)."""
    _dev, token = c.app.state.devices.add("The owner's iPhone")
    return {"Authorization": f"Device {token}"}


def _allow(c, h, name, **extra):
    r = c.post("/api/places/access", headers=h, json={"agent": {"name": name, "persona": name, **extra},
                                                       "allow": True, "by": "dev-1"})
    assert r.status_code == 200, r.text


def test_http_default_deny_then_allow_then_deliver(client):  # noqa: F811
    c, m = client
    h = _paired(c)
    calls = []
    main.app.state.fleet_exec = _fake_fleet(calls)
    m.hosts_loader = lambda: {"travelmac": "owner@travelmac"}
    try:
        assert c.get("/api/places", headers=h).json()["places"] == []
        r = c.put("/api/places/Kitchen", headers=h, json={"lat": KITCHEN[0], "lon": KITCHEN[1], "by": "dev-1"})
        assert r.status_code == 200 and r.json()["place"]["name"] == "kitchen" and r.json()["place"]["lat"] == KITCHEN[0]
        assert c.put("/api/places/state", headers=h, json={"lat": 1, "lon": 1}).status_code == 400
        assert c.put("/api/places/x", headers=h, json={"lat": 1, "lon": 1, "radius_m": 9}).status_code == 400
        assert c.put("/api/places/x", headers=h, json={"lat": 1}).status_code == 400
        at = int(time.time() * 1000)
        # nobody allowed: the event is taken (where the owner is), nobody is told
        r = c.post("/api/places/event", json={"device": "dev-1", "place": "kitchen", "kind": "enter",
                                              "at": at - 600_000, "accuracy_m": 35})
        assert r.json()["outcome"] == "no_subscribers" and calls == []
        _allow(c, h, "U")
        _allow(c, h, "Plannerbot", machine="travelmac")
        r = c.post("/api/places/event", json={"device": "dev-1", "place": "kitchen", "kind": "exit", "at": at - 300_000})
        assert r.json()["outcome"] == "no_subscribers"  # departures: nobody by default
        r = c.post("/api/places/event", json={"device": "dev-1", "place": "kitchen", "kind": "enter",
                                              "at": at - 10_000, "accuracy_m": 35})
        assert r.json()["outcome"] == "delivering" and r.json()["to"] == ["U", "Plannerbot"]
        assert _wait(lambda: len(calls) == 2)
        assert calls[0][0] is None and calls[0][2][:2] == ["wake", "U"] and calls[0][2][3] == "places"
        assert calls[1][0] == "owner@travelmac" and calls[1][1] == "travelmac" and calls[1][2][1] == "Plannerbot"
        assert calls[0][2][2].startswith("Places: The owner arrived at kitchen, ")
        st = c.get("/api/places/state", params={"by": "agent:U"}).json()
        assert st["here"][0]["place"] == "kitchen"
        g = c.get("/api/places", params={"by": "agent:planner bot"}).json()  # allowed, by its name
        assert "lat" not in g["places"][0] and "lon" not in g["places"][0]  # agents never get coordinates
        assert c.post("/api/places/event", json=[1]).status_code == 400
        assert _wait(lambda: len([x for x in lines(m.config_dir / "places_events.jsonl") if "delivery" in x]) == 2)
        r = c.put("/api/places/kitchen", json={"radius_m": 300, "by": "agent:U"})  # resize: no coordinates needed
        assert r.status_code == 200 and r.json()["place"] == {"name": "kitchen", "radius_m": 300,
                                                               "updated": r.json()["place"]["updated"], "by": "agent:U"}
        assert c.delete("/api/places/kitchen?by=agent:U").json()["removed"] == "kitchen"
        assert c.delete("/api/places/kitchen", headers=h).status_code == 404
        blob = (m.config_dir / "places_events.jsonl").read_text()
        assert str(KITCHEN[0]) not in blob and str(KITCHEN[1]) not in blob
    finally:
        del main.app.state.fleet_exec


def test_http_a_disallowed_agent_is_refused_everywhere(client):  # noqa: F811
    c, m = client
    h = _paired(c)
    c.put("/api/places/kitchen", headers=h, json={"lat": KITCHEN[0], "lon": KITCHEN[1]})
    _allow(c, h, "U")
    for r in (c.get("/api/places", params={"by": "agent:operator"}),
              c.get("/api/places/state", params={"by": "agent:operator"}),
              c.put("/api/places/library", json={"lat": 1, "lon": 0, "by": "agent:operator"}),
              c.delete("/api/places/kitchen?by=agent:operator"),
              c.post("/api/places/library/here", json={"by": "agent:operator"}),
              c.post("/api/places/subscribe", json={"place": "*", "kind": "enter", "session": "operator",
                                                    "by": "agent:operator"})):
        assert r.status_code == 403 and r.json()["code"] == "not_allowed", r.text
        assert "Settings > Places" in r.json()["message"] and "operator" in r.json()["message"]
    # no device and no agent name: refused too (an agent cannot get in by leaving out its name)
    for r in (c.get("/api/places"), c.get("/api/places/state"), c.delete("/api/places/kitchen"),
              c.put("/api/places/library", json={"lat": 1, "lon": 0})):
        assert r.status_code == 401 and r.json()["code"] == "not_paired", r.text
    assert c.get("/api/places", headers={"Authorization": "Device nope"}).status_code == 401
    assert [p["name"] for p in c.get("/api/places", headers=h).json()["places"]] == ["kitchen"]
    # an allowed agent may subscribe another agent: kept, dormant until the owner allows it
    r = c.post("/api/places/subscribe", json={"place": "kitchen", "kind": "exit", "session": "operator", "by": "agent:U"})
    assert r.status_code == 200 and r.json()["dormant"] is True


def test_http_no_agent_can_change_who_may_know(client):  # noqa: F811
    c, m = client
    h = _paired(c)
    body = {"agent": {"name": "operator", "persona": "operator"}, "allow": True}
    assert c.post("/api/places/access", json=dict(body, by="agent:operator")).status_code == 403
    assert c.post("/api/places/access", json=body).status_code == 403  # no paired device
    from app import paneprompts
    key = paneprompts.agent_key(create=False)
    if key:  # the agent key proves "an agent on this Mac", which is exactly who may not
        r = c.post("/api/places/access", headers={"Authorization": f"Agent {key}"}, json=dict(body, by="agent:operator"))
        assert r.status_code == 403 and r.json()["code"] == "human_only"
    r = c.post("/api/places/access", headers=h, json=dict(body, by="agent:operator"))  # paired, but says agent
    assert r.status_code == 403 and "Settings > Places" in r.json()["message"]
    assert c.get("/api/places", headers=h).json()["allowed"] == []
    assert not (m.config_dir / "places_log.jsonl").exists()
    r = c.post("/api/places/access", headers=h, json=dict(body, by="dev-1"))
    assert r.status_code == 200 and r.json()["changed"] is True
    log = lines(m.config_dir / "places_log.jsonl")
    assert log[-1]["action"] == "allow" and log[-1]["agent"] == "operator" and log[-1]["by"] == "The owner's iPhone (dev-1)"
    assert c.get("/api/places", params={"by": "agent:operator"}).status_code == 200
    # the settings store refuses an allow list key by name too (settings.py SAFETY)
    r = c.put("/api/settings", json={"scope": "global", "values": {"placesAllow": ["operator"]}, "by": "agent:x"})
    assert r.status_code == 403


def test_http_here_asks_the_open_app(client, monkeypatch):  # noqa: F811
    c, m = client
    h = _paired(c)
    _allow(c, h, "operator")
    assert c.post("/api/places/kitchen/here", json={"by": "agent:operator"}).json()["code"] == "no_app"  # no page open

    sent = []

    def broadcast(e):
        sent.append(e)
        if e.get("type") == "places_here":
            waits = main.app.state.places_here
            fix = {"req": e["req"], "device": "dev-1", "lat": KITCHEN[0], "lon": KITCHEN[1], "accuracy_m": 12}
            asyncio.get_running_loop().call_later(0.05, lambda: waits[e["req"]].set_result(fix))
        return 1
    monkeypatch.setattr(m, "broadcast_all", broadcast)
    r = c.post("/api/places/kitchen/here", json={"by": "agent:operator", "radius_m": 200})
    assert r.status_code == 200, r.text
    assert r.json()["place"]["radius_m"] == 200 and "lat" not in r.json()["place"]  # an agent: no coordinates
    assert c.get("/api/places", headers=h).json()["places"][0]["lat"] == KITCHEN[0]
    assert {"type": "places_changed"} in sent

    def rough(e):
        if e.get("type") == "places_here":
            waits = main.app.state.places_here
            fix = {"req": e["req"], "lat": 1.0, "lon": 1.0, "accuracy_m": 900}
            asyncio.get_running_loop().call_later(0.05, lambda: waits[e["req"]].set_result(fix))
        return 1
    monkeypatch.setattr(m, "broadcast_all", rough)
    assert c.post("/api/places/library/here", headers=h, json={}).json()["code"] == "rough_fix"

    monkeypatch.setattr(m, "broadcast_all", lambda e: 1)
    main.app.state.places_here_wait = 0.1
    try:
        assert c.post("/api/places/library/here", json={"by": "agent:operator"}).json()["code"] == "no_fix"
    finally:
        del main.app.state.places_here_wait
    assert c.post("/api/places/fix", json={"req": "nope"}).json()["code"] == "not_waiting"
    assert [p["name"] for p in c.get("/api/places", headers=h).json()["places"]] == ["kitchen"]
