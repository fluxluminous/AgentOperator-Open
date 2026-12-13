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
from app.places import NOTE_MAX, PlaceError, PlacesStore, message

from test_sessions import client  # noqa: F401  (fixture)

WEB = Path(__file__).resolve().parents[2] / "web"
SHOP = (40.123456, -105.654321)


@pytest.fixture(autouse=True)
def _owner_named_owner(monkeypatch):
    """The owner's name comes from this install's voice/config/site.json (gitignored), so a
    fresh checkout or a worktree has none and greets "there". Pin it, so these tests read the
    same on every install."""
    from app import settings
    monkeypatch.setitem(settings.SCHEMA["userName"], "default", "Casey")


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


def ev(clock, kind="enter", place="shop", dt=0.0, acc=40, device="dev-phone"):
    return {"device": device, "place": place, "kind": kind, "at": int((clock.t + dt) * 1000), "accuracy_m": acc}


# ---------------------------------------------------------------- places

def test_put_move_remove_and_the_change_log(tmp_path):
    c = Clock()
    s = store(tmp_path, c, allow=())
    rec = s.put("  The Shop ", *SHOP, by="agent:operator")
    assert rec == {"name": "the shop", "lat": SHOP[0], "lon": SHOP[1], "radius_m": 150,
                   "updated": int(c.t * 1000), "by": "agent:operator"}
    s.put("the shop", 40.1, -105.6, 300, by="dev-phone")
    assert s.places()[0]["radius_m"] == 300
    s.put("the shop", 40.2, -105.7, by="dev-phone")  # moved: keeps its radius
    assert s.places()[0]["radius_m"] == 300
    assert s.remove("THE SHOP", by="agent:x") is True and s.places() == []
    assert s.remove("the shop") is False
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
        s.put(f"p{i}", 40, -105 + i / 100)
    with pytest.raises(PlaceError) as e:
        s.put("one more", 40, -105)
    assert e.value.code == "too_many"
    s.put("p3", 41, -105)  # moving one is fine


# ---------------------------------------------------------------- events

def test_enter_and_exit_update_where_he_is(tmp_path):
    c = Clock()
    s = store(tmp_path, c)
    s.put("shop", *SHOP)
    ans, who, text = s.event(ev(c))
    assert ans["outcome"] == "delivering" and who == [{"session": "operator", "machine": ""}]
    assert re.fullmatch(r"Places: Casey arrived at shop, \d{1,2}:\d\d [AP]M\.", text)
    st = s.state()
    assert st["here"][0]["place"] == "shop" and st["places"]["shop"]["inside"] is True
    c.t += 3600
    ans, who, text = s.event(ev(c, "exit"))
    assert ans["outcome"] == "no_subscribers" and who == []  # departures tell nobody by default
    assert text.startswith("Places: Casey left shop, ")
    st = s.state()
    assert st["here"] == [] and st["places"]["shop"]["inside"] is False
    assert st["places"]["shop"]["enter"] < st["places"]["shop"]["exit"]
    assert st["last_event"]["kind"] == "exit"


def test_bounces_repeats_and_bad_events_are_dropped(tmp_path):
    c = Clock()
    s = store(tmp_path, c)
    s.put("shop", *SHOP)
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
    s.put("shop", *SHOP)
    ans, who, text = s.event(ev(c, dt=-30 * 60))  # off the tailnet for half an hour
    assert who and "reported it 30 minutes late" in text
    ans, who, text = s.event(ev(c, "exit", dt=-0.5))
    c.t += 4 * 3600
    ans, who, text = s.event(ev(c, dt=-3 * 3600))
    assert ans["outcome"] == "late" and who == []
    assert s.state()["places"]["shop"]["inside"] is True  # where he is still follows
    ans, _, _ = s.event(ev(c, dt=+3600))  # a clock from the future is now
    assert ans["outcome"] in ("delivering", "bounce")


# ---------------------------------------------------------------- subscriptions

def test_nobody_hears_by_default_not_even_the_operator(tmp_path):
    c = Clock()
    s = store(tmp_path, c, allow=())
    s.put("shop", *SHOP)
    s.subscribe("shop", "both", "OKRbot", by="agent:OKRbot")
    assert s.subscribers("shop", "enter") == [] and s.subscribers("shop", "exit") == []
    ans, who, _ = s.event(ev(c))
    assert ans["outcome"] == "no_subscribers" and who == []
    assert s.state()["places"]["shop"]["inside"] is True  # where he is still follows, on this Mac only
    assert s.get()["allowed"] == []
    assert {(x["session"], x["kind"]) for x in s.get()["dormant"]} == {("OKRbot", "enter"), ("OKRbot", "exit")}


def test_allowed_agents_hear_arrivals_until_they_subscribe_narrower(tmp_path):
    c = Clock()
    s = store(tmp_path, c, allow=())
    s.put("shop", *SHOP)
    s.put("home", 40, -105)
    s.set_access({"name": "U", "persona": "U", "machine": "redmac"}, True, by="iPhone")
    u = {"session": "U", "machine": "redmac"}
    # the default for an allowed agent: every arrival, no departures
    assert s.subscribers("shop", "enter") == [u] and s.subscribers("home", "enter") == [u]
    assert s.subscribers("shop", "exit") == []
    # once it subscribes to something, exactly that applies
    s.subscribe("shop", "exit", "U", machine="redmac", by="agent:U")
    assert s.subscribers("shop", "enter") == [] and s.subscribers("shop", "exit") == [u]
    s.subscribe("*", "enter", "U", machine="redmac", by="agent:U")
    assert s.subscribers("home", "enter") == [u]
    # a named session (not a persona) is matched by its name or its id
    s.set_access({"name": "Shop list", "session_id": "abc-123", "machine": "greenmac"}, True, by="iPhone")
    assert {"session": "abc-123", "machine": "greenmac"} in s.subscribers("home", "enter")
    assert s.allowed("shop list") and s.allowed("abc-123") and not s.allowed("abc-123", "redmac")
    s.subscribe("home", "enter", "okrbot")  # not allowed: kept, dormant
    assert all(x["session"] != "okrbot" for x in s.subscribers("home", "enter"))
    with pytest.raises(PlaceError) as e:
        s.subscribe("nowhere", "enter", "x")
    assert e.value.code == "unknown_place"
    with pytest.raises(PlaceError):
        s.subscribe("shop", "dwell", "x")
    with pytest.raises(PlaceError):
        s.subscribe("shop", "enter", "rm -rf; x")
    s.remove("shop")
    assert "shop" not in s.get()["subs"]


def test_a_dormant_subscription_wakes_when_owner_allows_the_agent(tmp_path):
    c = Clock()
    s = store(tmp_path, c, allow=())
    s.put("shop", *SHOP)
    out = s.subscribe("shop", "exit", "OKRbot", by="agent:U")
    assert out["dormant"] is True and "Settings > Places" in out["message"]
    assert s.subscribers("shop", "exit") == []
    s.set_access({"name": "OKR bot", "persona": "OKRbot"}, True, by="iPhone (dev-phone)")
    assert s.subscribers("shop", "exit") == [{"session": "OKRbot", "machine": ""}]
    assert s.subscribers("shop", "enter") == []  # it chose departures only
    assert s.get()["dormant"] == []
    s.set_access({"name": "OKR bot", "persona": "OKRbot"}, False, by="iPhone (dev-phone)")
    assert s.subscribers("shop", "exit") == [] and s.get()["dormant"]  # off again: kept, quiet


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


def test_all_agents_allows_everyone_but_wakes_only_subscribers(tmp_path):
    """Casey's "All agents" (2026-12-07): every agent counts as allowed, but one allowed only
    through it hears only its own subscriptions (no fleet-wide arrival broadcast); agents he
    allowed one by one keep their default; off again leaves the per-agent list as it was."""
    c = Clock()
    s = store(tmp_path, c, allow=("U",))
    s.put("shop", *SHOP)
    s.subscribe("shop", "exit", "OKRbot", by="agent:U")  # dormant for now
    assert s.get()["all_agents"] is False and s.allowed("OKRbot") is None
    out = s.set_all_agents(True, by="iPhone (dev-phone)")
    assert out["changed"] is True and out["all_agents"] is True and [e["name"] for e in out["allowed"]] == ["U"]
    assert s.require_allowed("SproutBot")["all_agents"] is True  # anyone may read now
    assert s.allowed("") is None  # but never a nameless caller
    assert s.get()["dormant"] == []  # OKRbot's subscription is live
    assert s.subscribers("shop", "exit") == [{"session": "OKRbot", "machine": ""}]
    # arrivals: only U (allowed one by one, no subscriptions of its own), not every agent
    assert s.subscribers("shop", "enter") == [{"session": "U", "machine": ""}]
    ans, who, _ = s.event(ev(c))
    assert [w["session"] for w in who] == ["U"]
    assert s.subscribe("shop", "enter", "SproutBot", by="agent:SproutBot").get("dormant") is None
    assert {"session": "SproutBot", "machine": ""} in s.subscribers("shop", "enter")
    assert s.set_all_agents(True, by="iPhone")["changed"] is False
    s.set_all_agents(False, by="iPhone (dev-phone)")
    assert s.get()["all_agents"] is False and [e["name"] for e in s.get()["allowed"]] == ["U"]
    assert s.subscribers("shop", "exit") == [] and s.allowed("SproutBot") is None
    with pytest.raises(PlaceError):
        s.require_allowed("SproutBot")
    log = [x for x in lines(tmp_path / "places_log.jsonl") if x.get("agent") == "*"]
    assert [(x["action"], x["by"]) for x in log] == [("allow", "iPhone (dev-phone)"), ("disallow", "iPhone (dev-phone)")]
    assert json.loads((tmp_path / "places.json").read_text())["all_agents"] is False


def test_a_place_note_is_kept_shown_and_sent_with_events(tmp_path):
    """What agents should know here (Casey, 2026-12-08): plain text, at most 500 characters, kept
    when the place is moved or resized, shown to agents, added to the event message, never
    written to the change log in words."""
    c = Clock()
    s = store(tmp_path, c)
    s.put("home", *SHOP)
    assert s.get(coords=False)["places"][0]["note"] == "" and s.get()["places"][0]["note"] == ""
    text = "No access to installations.\nHas the gray Mac; can remote in if needed,\x07 not preferable."
    out = s.set_note("Home", text, by="Casey's iPhone (dev-1)")
    assert out["changed"] is True and out["note"] == text.replace("\x07", "")
    s.put("home", None, None, 400, by="agent:operator")  # an agent resizes: the note stays
    s.put("home", 40, -105, by="agent:operator")  # or moves it
    assert s.get(coords=False)["places"][0]["note"] == out["note"]
    ans, who, msg = s.event(ev(c, place="home"))
    assert re.fullmatch(r"Places: \w+ arrived at home, \d{1,2}:\d\d [AP]M\. What agents should know here: "
                        r"No access to installations\. Has the gray Mac; can remote in if needed, not preferable\.", msg), msg
    assert "should know" not in message("home", "exit", c.t, 0, "Casey", "")  # no note: the message as before
    with pytest.raises(PlaceError) as e:
        s.set_note("home", "x" * (NOTE_MAX + 1), by="iPhone")
    assert e.value.code == "too_long" and NOTE_MAX == 500
    with pytest.raises(PlaceError) as e:
        s.set_note("nowhere", "x", by="iPhone")
    assert e.value.code == "unknown_place"
    with pytest.raises(PlaceError):
        s.set_note("home", 5, by="iPhone")
    assert s.set_note("home", "  ", by="iPhone")["note"] == ""  # cleared
    assert "note" not in json.loads((tmp_path / "places.json").read_text())["places"]["home"]
    log = [x for x in lines(tmp_path / "places_log.jsonl") if x.get("action") == "note"]
    assert [x["chars"] for x in log] == [len(out["note"]), 0]
    assert "installations" not in (tmp_path / "places_log.jsonl").read_text()


def test_migration_keeps_places_and_subscriptions_and_sends_nothing(tmp_path):
    """A places.json from before the allow list (the operator heard arrivals by default)."""
    c = Clock()
    (tmp_path / "places.json").write_text(json.dumps({
        "places": {"shop": {"name": "shop", "lat": SHOP[0], "lon": SHOP[1], "radius_m": 150, "updated": 1, "by": "dev-1"}},
        "subs": {}}))
    s = PlacesStore(tmp_path, now=c)
    assert [p["name"] for p in s.places()] == ["shop"]
    ans, who, _ = s.event(ev(c))
    assert ans["outcome"] == "no_subscribers" and who == []
    # one that had the old default written out ([operator] plus a session) keeps it, dormant
    (tmp_path / "places.json").write_text(json.dumps({
        "places": {"shop": {"name": "shop", "lat": SHOP[0], "lon": SHOP[1], "radius_m": 150}},
        "subs": {"shop": {"enter": [{"session": "operator", "machine": ""}, {"session": "OKRbot", "machine": ""}]}}}))
    s = PlacesStore(tmp_path, now=c)
    assert s.subscribers("shop", "enter") == [] and len(s.get()["dormant"]) == 2
    s.put("home", 40, -105)  # the next write keeps everything and adds the empty allow list
    d = json.loads((tmp_path / "places.json").read_text())
    assert d["v"] == 2 and d["allowed"] == [] and set(d["places"]) == {"shop", "home"}
    assert len(d["subs"]["shop"]["enter"]) == 2
    s.set_access({"name": "OKRbot", "persona": "OKRbot"}, True, by="iPhone")
    assert s.subscribers("shop", "enter") == [{"session": "OKRbot", "machine": ""}]


def test_a_radius_alone_resizes_without_coordinates(tmp_path):
    s = store(tmp_path)
    s.put("shop", *SHOP)
    rec = s.put("shop", None, None, 400, by="agent:operator")
    assert (rec["lat"], rec["lon"], rec["radius_m"]) == (SHOP[0], SHOP[1], 400)
    with pytest.raises(PlaceError) as e:
        s.put("nowhere", None, None, 400)
    assert e.value.code == "unknown_place"


# ---------------------------------------------------------------- privacy

def test_coordinates_never_reach_the_logs(tmp_path, caplog):
    caplog.set_level(logging.DEBUG)
    c = Clock()
    s = store(tmp_path, c)
    s.put("shop", *SHOP)
    s.event(ev(c))
    c.t += 600
    s.event(ev(c, "exit"))
    s.delivered("shop", "exit", "operator", True)
    blob = (tmp_path / "places_events.jsonl").read_text() + caplog.text
    for x in (str(SHOP[0]), str(SHOP[1]), "40.12", "105.65"):
        assert x not in blob
    assert "shop" in blob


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
    """Casey's paired app: the header the page sends (approvals.js deviceAuth)."""
    _dev, token = c.app.state.devices.add("Casey's iPhone")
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
    m.hosts_loader = lambda: {"greenmac": "casey@greenmac"}
    try:
        assert c.get("/api/places", headers=h).json()["places"] == []
        r = c.put("/api/places/Shop", headers=h, json={"lat": SHOP[0], "lon": SHOP[1], "by": "dev-1"})
        assert r.status_code == 200 and r.json()["place"]["name"] == "shop" and r.json()["place"]["lat"] == SHOP[0]
        assert c.put("/api/places/state", headers=h, json={"lat": 1, "lon": 1}).status_code == 400
        assert c.put("/api/places/x", headers=h, json={"lat": 1, "lon": 1, "radius_m": 9}).status_code == 400
        assert c.put("/api/places/x", headers=h, json={"lat": 1}).status_code == 400
        at = int(time.time() * 1000)
        # nobody allowed: the event is taken (where he is), nobody is told
        r = c.post("/api/places/event", json={"device": "dev-1", "place": "shop", "kind": "enter",
                                              "at": at - 600_000, "accuracy_m": 35})
        assert r.json()["outcome"] == "no_subscribers" and calls == []
        _allow(c, h, "U")
        _allow(c, h, "OKRbot", machine="greenmac")
        r = c.post("/api/places/event", json={"device": "dev-1", "place": "shop", "kind": "exit", "at": at - 300_000})
        assert r.json()["outcome"] == "no_subscribers"  # departures: nobody by default
        r = c.post("/api/places/event", json={"device": "dev-1", "place": "shop", "kind": "enter",
                                              "at": at - 10_000, "accuracy_m": 35})
        assert r.json()["outcome"] == "delivering" and r.json()["to"] == ["U", "OKRbot"]
        assert _wait(lambda: len(calls) == 2)
        assert calls[0][0] is None and calls[0][2][:2] == ["wake", "U"] and calls[0][2][3] == "places"
        assert calls[1][0] == "casey@greenmac" and calls[1][1] == "greenmac" and calls[1][2][1] == "OKRbot"
        assert calls[0][2][2].startswith("Places: Casey arrived at shop, ")
        st = c.get("/api/places/state", params={"by": "agent:U"}).json()
        assert st["here"][0]["place"] == "shop"
        g = c.get("/api/places", params={"by": "agent:okr bot"}).json()  # allowed, by its name
        assert "lat" not in g["places"][0] and "lon" not in g["places"][0]  # agents never get coordinates
        assert c.post("/api/places/event", json=[1]).status_code == 400
        assert _wait(lambda: len([x for x in lines(m.config_dir / "places_events.jsonl") if "delivery" in x]) == 2)
        r = c.put("/api/places/shop", json={"radius_m": 300, "by": "agent:U"})  # resize: no coordinates needed
        assert r.status_code == 200 and r.json()["place"] == {"name": "shop", "radius_m": 300,
                                                               "updated": r.json()["place"]["updated"], "by": "agent:U"}
        assert c.delete("/api/places/shop?by=agent:U").json()["removed"] == "shop"
        assert c.delete("/api/places/shop", headers=h).status_code == 404
        blob = (m.config_dir / "places_events.jsonl").read_text()
        assert str(SHOP[0]) not in blob and str(SHOP[1]) not in blob
    finally:
        del main.app.state.fleet_exec


def test_http_a_disallowed_agent_is_refused_everywhere(client):  # noqa: F811
    c, m = client
    h = _paired(c)
    c.put("/api/places/shop", headers=h, json={"lat": SHOP[0], "lon": SHOP[1]})
    _allow(c, h, "U")
    for r in (c.get("/api/places", params={"by": "agent:operator"}),
              c.get("/api/places/state", params={"by": "agent:operator"}),
              c.put("/api/places/home", json={"lat": 40, "lon": -105, "by": "agent:operator"}),
              c.delete("/api/places/shop?by=agent:operator"),
              c.post("/api/places/home/here", json={"by": "agent:operator"}),
              c.post("/api/places/subscribe", json={"place": "*", "kind": "enter", "session": "operator",
                                                    "by": "agent:operator"})):
        assert r.status_code == 403 and r.json()["code"] == "not_allowed", r.text
        assert "Settings > Places" in r.json()["message"] and "operator" in r.json()["message"]
    # no device and no agent name: refused too (an agent cannot get in by leaving out its name)
    for r in (c.get("/api/places"), c.get("/api/places/state"), c.delete("/api/places/shop"),
              c.put("/api/places/home", json={"lat": 40, "lon": -105})):
        assert r.status_code == 401 and r.json()["code"] == "not_paired", r.text
    assert c.get("/api/places", headers={"Authorization": "Device nope"}).status_code == 401
    assert [p["name"] for p in c.get("/api/places", headers=h).json()["places"]] == ["shop"]
    # an allowed agent may subscribe another agent: kept, dormant until Casey allows it
    r = c.post("/api/places/subscribe", json={"place": "shop", "kind": "exit", "session": "operator", "by": "agent:U"})
    assert r.status_code == 200 and r.json()["dormant"] is True


def test_http_no_agent_can_change_who_may_know(client):  # noqa: F811
    c, m = client
    h = _paired(c)
    body = {"agent": {"name": "operator", "persona": "operator"}, "allow": True}
    assert c.post("/api/places/access", json=dict(body, by="agent:operator")).status_code == 403
    r = c.post("/api/places/access", json=body)  # no paired device
    assert r.status_code == 403 and r.json()["detail"] == ("Only Casey chooses who may know his location, in the app: "
                                                          "Settings > Places. Agents cannot change it.")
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
    assert log[-1]["action"] == "allow" and log[-1]["agent"] == "operator" and log[-1]["by"] == "Casey's iPhone (dev-1)"
    assert c.get("/api/places", params={"by": "agent:operator"}).status_code == 200
    # the settings store refuses an allow list key by name too (settings.py SAFETY)
    r = c.put("/api/settings", json={"scope": "global", "values": {"placesAllow": ["operator"]}, "by": "agent:x"})
    assert r.status_code == 403


def test_http_here_asks_the_open_app(client, monkeypatch):  # noqa: F811
    c, m = client
    h = _paired(c)
    _allow(c, h, "operator")
    assert c.post("/api/places/shop/here", json={"by": "agent:operator"}).json()["code"] == "no_app"  # no page open

    sent = []

    def broadcast(e):
        sent.append(e)
        if e.get("type") == "places_here":
            waits = main.app.state.places_here
            fix = {"req": e["req"], "device": "dev-1", "lat": SHOP[0], "lon": SHOP[1], "accuracy_m": 12}
            asyncio.get_running_loop().call_later(0.05, lambda: waits[e["req"]].set_result(fix))
        return 1
    monkeypatch.setattr(m, "broadcast_all", broadcast)
    r = c.post("/api/places/shop/here", json={"by": "agent:operator", "radius_m": 200})
    assert r.status_code == 200, r.text
    assert r.json()["place"]["radius_m"] == 200 and "lat" not in r.json()["place"]  # an agent: no coordinates
    assert c.get("/api/places", headers=h).json()["places"][0]["lat"] == SHOP[0]
    assert {"type": "places_changed"} in sent

    def rough(e):
        if e.get("type") == "places_here":
            waits = main.app.state.places_here
            fix = {"req": e["req"], "lat": 1.0, "lon": 1.0, "accuracy_m": 900}
            asyncio.get_running_loop().call_later(0.05, lambda: waits[e["req"]].set_result(fix))
        return 1
    monkeypatch.setattr(m, "broadcast_all", rough)
    assert c.post("/api/places/home/here", headers=h, json={}).json()["code"] == "rough_fix"

    monkeypatch.setattr(m, "broadcast_all", lambda e: 1)
    main.app.state.places_here_wait = 0.1
    try:
        assert c.post("/api/places/home/here", json={"by": "agent:operator"}).json()["code"] == "no_fix"
    finally:
        del main.app.state.places_here_wait
    assert c.post("/api/places/fix", json={"req": "nope"}).json()["code"] == "not_waiting"
    assert [p["name"] for p in c.get("/api/places", headers=h).json()["places"]] == ["shop"]


def test_http_no_agent_can_turn_on_all_agents(client):  # noqa: F811
    """The "All agents" choice has exactly the per-agent switch's protection: only Casey's paired
    app, never an agent (by agent:..., the agent key, or no device at all)."""
    c, m = client
    h = _paired(c)
    body = {"all_agents": True, "allow": True}
    assert c.post("/api/places/access", json=dict(body, by="agent:operator")).status_code == 403
    assert c.post("/api/places/access", json=body).status_code == 403  # no paired device
    from app import paneprompts
    key = paneprompts.agent_key(create=False)
    if key:
        r = c.post("/api/places/access", headers={"Authorization": f"Agent {key}"}, json=dict(body, by="agent:operator"))
        assert r.status_code == 403 and r.json()["code"] == "human_only"
    r = c.post("/api/places/access", headers=h, json=dict(body, by="agent:operator"))  # paired, but says agent
    assert r.status_code == 403 and r.json()["code"] == "human_only"
    assert c.get("/api/places", headers=h).json()["all_agents"] is False
    assert c.get("/api/places", params={"by": "agent:operator"}).status_code == 403
    assert not (m.config_dir / "places_log.jsonl").exists()
    for k in ("placesAllowAll", "placesAllAgents", "all_agents"):  # no setting turns it on either
        r = c.put("/api/settings", json={"scope": "global", "values": {k: True}, "by": "agent:x"})
        assert r.status_code >= 400, (k, r.text)
    assert c.get("/api/places", headers=h).json()["all_agents"] is False
    r = c.post("/api/places/access", headers=h, json=dict(body, by="dev-1"))
    assert r.status_code == 200 and r.json()["all_agents"] is True and r.json()["changed"] is True
    assert c.get("/api/places", params={"by": "agent:operator"}).status_code == 200
    r = c.post("/api/places/access", headers=h, json={"all_agents": True, "allow": False, "by": "dev-1"})
    assert r.status_code == 200 and r.json()["all_agents"] is False
    assert c.get("/api/places", params={"by": "agent:operator"}).status_code == 403
    assert c.post("/api/places/access", headers=h, json={"allow": True}).status_code == 400  # neither agent nor all


def test_http_only_owner_writes_a_place_note(client):  # noqa: F811
    """The note has the allow list's protection: only Casey's paired app, never an agent, and an
    agent's set_place (PUT) cannot set or change it. An agent's one route to a note is on his own
    word (note/said, the fleet's save_place_note): without his words on the voice app's own
    record it writes nothing, whatever the agent sends."""
    c, m = client
    h = _paired(c)
    assert c.put("/api/places/home", headers=h, json={"lat": SHOP[0], "lon": SHOP[1]}).status_code == 200
    _allow(c, h, "operator")
    body = {"note": "No installs here."}
    for r in (c.post("/api/places/home/note", json=dict(body, by="agent:operator")),
              c.post("/api/places/home/note", json=body),  # no paired device
              c.post("/api/places/home/note", headers=h, json=dict(body, by="agent:operator"))):  # paired, but says agent
        assert r.status_code == 403 and r.json()["code"] == "human_only", r.text
    from app import paneprompts
    key = paneprompts.agent_key(create=False)
    if key:
        r = c.post("/api/places/home/note", headers={"Authorization": f"Agent {key}"}, json=dict(body, by="agent:operator"))
        assert r.status_code == 403 and r.json()["code"] == "human_only"
    for words in ("", "save the home note", "I'm at home, save this context"):  # nothing on record
        r = c.post("/api/places/home/note/said", json={"note": "No installs here.", "session_id": "sid-x",
                                                        "words": words, "whole": words, "by": "agent:operator"})
        assert r.status_code in (400, 403) and r.json()["code"] in ("no_words", "not_on_record"), r.text
    # set_place's route ignores a note it is handed
    r = c.put("/api/places/home", json={"radius_m": 300, "note": "agent words", "by": "agent:operator"})
    assert r.status_code == 200
    assert c.get("/api/places", params={"by": "agent:operator"}).json()["places"][0]["note"] == ""
    r = c.post("/api/places/home/note", headers=h, json=dict(body, by="dev-1"))
    assert r.status_code == 200 and r.json()["note"] == "No installs here."
    r = c.put("/api/places/home", json={"radius_m": 400, "note": "", "by": "agent:operator"})
    got = c.get("/api/places", params={"by": "agent:operator"}).json()["places"][0]
    assert got["note"] == "No installs here." and got["radius_m"] == 400 and "lat" not in got
    assert c.post("/api/places/home/note", headers=h, json={"note": "x" * 501}).json()["code"] == "too_long"
    assert c.post("/api/places/nowhere/note", headers=h, json=body).status_code == 404


# ---------------------------------------------------------------- a note on his word (save_place_note)

SID_A, SID_B = "11111111-1111-4111-8111-111111111111", "33333333-3333-4333-8333-333333333333"
ASK = "I'm at the garage. Please save this context: no soldering iron, laptop only."


def test_words_ask_for_is_the_place_name_or_the_notes_key_words():
    from app.places import words_ask_for
    assert words_ask_for("I'm at the Garage, save this context", "garage", "anything")
    assert words_ask_for("save it for my mom's house", "mom's house", "x")
    assert not words_ask_for("save it for the garages", "garage", "x")  # whole words only
    assert words_ask_for("remember: no soldering iron here", "garage", "No soldering iron, laptop only.")
    assert not words_ask_for("remember the soldering", "garage", "No soldering iron, laptop only.")  # one of two
    assert words_ask_for("laptop", "garage", "Laptop.")  # the note's only key word
    assert not words_ask_for("sounds good, thanks", "garage", "No soldering iron, laptop only.")
    assert not words_ask_for("save this context here please", "garage", "save this context here please")  # common words


def _said_client(client, monkeypatch, fix=True):
    """The bridge with its places store on a pinned clock, his paired app, and (fix) an open
    iPhone app that answers places_here with one fix."""
    c, m = client
    clock = Clock()
    main.app.state.places = PlacesStore(m.config_dir, now=clock)

    def broadcast(e):
        if e.get("type") == "places_here" and fix:
            waits = main.app.state.places_here
            f = {"req": e["req"], "device": "dev-1", "lat": SHOP[0], "lon": SHOP[1], "accuracy_m": 12}
            asyncio.get_running_loop().call_later(0.02, lambda: waits[e["req"]].set_result(f))
        return 1 if fix else 0
    monkeypatch.setattr(m, "broadcast_all", broadcast)
    return c, m, clock


def _sent(m, clock, text, sid=SID_A, ago=0.0, kind=None):
    """What the voice app sent: an entry in the bridge's own delivery ledger at clock - ago."""
    e = m.delivery.add(sid, f"t{len(m.delivery.items)}", text, f"m{len(m.delivery.items)}")
    e["created"] = clock.t - ago
    if kind:
        e["kind"] = kind
    return e


def _said(c, place, note, words, whole, sid=SID_A, mode="", by="agent:SproutBot"):
    return c.post(f"/api/places/{place}/note/said",
                  json={"note": note, "mode": mode, "session_id": sid, "words": words, "whole": whole, "by": by})


def test_http_a_note_on_his_word_new_place_conflict_replace_append(client, monkeypatch):  # noqa: F811
    c, m, clock = _said_client(client, monkeypatch)
    h = _paired(c)
    _sent(m, clock, ASK, ago=30)
    note = "No soldering iron here; laptop only."
    r = _said(c, "garage", note, "I'm at the garage. Please save this context", ASK)
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True, "place": "garage", "note": note, "created": True, "radius_m": 150,
                        "contexts": None, "ask_contexts": True}  # a new place: the agent asks what he can do there
    assert c.get("/api/places", headers=h).json()["places"][0]["lat"] == SHOP[0]  # saved where the phone is
    # SproutBot is not on his Places list: it still cannot read places
    assert c.get("/api/places", params={"by": "agent:SproutBot"}).json()["code"] == "not_allowed"
    # the same words again with another note: a conflict, nothing written
    r = _said(c, "garage", "Bench is free.", "I'm at the garage. Please save this context", ASK)
    assert r.status_code == 409 and r.json()["code"] == "conflict" and r.json()["note"] == note
    assert set(r.json()) == {"ok", "code", "place", "note", "message"}
    # mode with the words from before the conflict: not his answer
    r = _said(c, "garage", "Bench is free.", "I'm at the garage. Please save this context", ASK, mode="replace")
    assert r.json()["code"] == "no_fresh_answer"
    # mode from another session that was never told of the note
    _sent(m, clock, "Replace it with the bench.", sid=SID_B)
    assert _said(c, "garage", "Bench is free.", "Replace it", "Replace it with the bench.", sid=SID_B,
                 mode="replace").json()["code"] == "conflict_not_shown"
    assert _said(c, "garage", "x y", "Replace it", "Replace it with the bench.", sid=SID_B,
                 mode="swap").json()["code"] == "bad_mode"
    clock.t += 20
    _sent(m, clock, "Replace it.")
    r = _said(c, "garage", "Bench is free.", "Replace it.", "Replace it.", mode="replace")
    assert r.status_code == 200 and r.json()["note"] == "Bench is free." and r.json()["created"] is False
    # the answer is used once: a second replace needs a new conflict
    assert _said(c, "garage", "Other.", "Replace it.", "Replace it.", mode="replace").json()["code"] == "conflict_not_shown"
    clock.t += 20
    _sent(m, clock, "At the garage, save this context: scope on the left shelf.")
    w = "At the garage, save this context: scope on the left shelf."
    assert _said(c, "garage", "Scope on the left shelf.", w, w).status_code == 409
    clock.t += 20
    _sent(m, clock, "Add it.")
    r = _said(c, "garage", "Scope on the left shelf.", "Add it.", "Add it.", mode="append")
    assert r.json()["note"] == "Bench is free.\nScope on the left shelf."
    # too long together: refused, the note kept
    clock.t += 20
    w = "garage: save this context " + "z" * 10
    _sent(m, clock, w)
    assert _said(c, "garage", "y" * 480, w, w).status_code == 409
    clock.t += 20
    _sent(m, clock, "Add that too.")
    r = _said(c, "garage", "y" * 480, "Add that too.", "Add that too.", mode="append")
    assert r.json()["code"] == "too_long" and "at most 500" in r.json()["message"]
    assert c.get("/api/places", headers=h).json()["places"][0]["note"] == "Bench is free.\nScope on the left shelf."
    # every attempt logged: outcome and why, never his words or coordinates
    said = [x for x in lines(m.config_dir / "places_log.jsonl") if x.get("action") == "note_said"]
    assert [x["outcome"] for x in said] == ["saved", "conflict", "refused", "refused", "refused", "saved", "refused",
                                            "conflict", "saved", "conflict", "refused"]
    assert [x.get("why") for x in said if x["outcome"] == "refused"] == [
        "no_fresh_answer", "conflict_not_shown", "bad_mode", "conflict_not_shown", "too_long"]
    blob = json.dumps(said)
    assert "40.12" not in blob and "soldering" not in blob and "Replace it" not in blob
    assert said[0]["created"] is True and said[0]["chars"] == len(note) and "SproutBot" in said[0]["by"]


def test_http_a_note_on_his_word_is_refused_without_his_fresh_recorded_words(client, monkeypatch):  # noqa: F811
    c, m, clock = _said_client(client, monkeypatch)
    h = _paired(c)
    assert c.put("/api/places/shop", headers=h, json={"lat": SHOP[0], "lon": SHOP[1]}).status_code == 200
    w = "I'm at the shop, keep a note: no installs."
    # no record of him sending it, to this session or at all
    assert _said(c, "shop", "No installs.", w, w).json()["code"] == "not_on_record"
    _sent(m, clock, w, sid=SID_B)
    assert _said(c, "shop", "No installs.", w, w).json()["code"] == "not_on_record"  # sent to another session
    _sent(m, clock, w, kind="feedback")
    assert _said(c, "shop", "No installs.", w, w).json()["code"] == "not_on_record"  # a feedback note is not a turn
    _sent(m, clock, w, ago=11 * 60)
    assert _said(c, "shop", "No installs.", w, w).json()["code"] == "stale_words"
    clock.t += 60
    _sent(m, clock, w)
    assert _said(c, "shop", "No installs.", "save the garage", w).json()["code"] == "not_on_record"  # not part of it
    assert _said(c, "shop", "No installs.", "", w).json()["code"] == "no_words"
    assert _said(c, "shop", "No installs.", w, w, sid="").json()["code"] == "no_words"
    assert _said(c, "shop", "", w, w).json()["code"] == "no_note"
    assert _said(c, "shop", "x" * 501, w, w).json()["code"] == "too_long"
    assert _said(c, "%20", "No installs.", w, w).json()["code"] == "needs_name"
    assert _said(c, "state", "No installs.", w, w).json()["code"] == "bad_name"
    _sent(m, clock, "Sounds good, thanks.")
    assert _said(c, "shop", "No installs.", "Sounds good", "Sounds good, thanks.").json()["code"] == "not_asked"
    assert _said(c, "home", "No installs.", "Sounds good", "Sounds good, thanks.").json()["code"] == "not_asked"
    assert [p["note"] for p in c.get("/api/places", headers=h).json()["places"]] == [""]
    assert _said(c, "shop", "No installs.", w, w).json()["note"] == "No installs."


def test_http_a_new_place_on_his_word_needs_a_fresh_fix(client, monkeypatch):  # noqa: F811
    c, m, clock = _said_client(client, monkeypatch, fix=False)
    h = _paired(c)
    w = "I'm at the studio, save this context: paint only."
    _sent(m, clock, w)
    assert _said(c, "studio", "Paint only.", w, w).json()["code"] == "no_app"
    monkeypatch.setattr(m, "broadcast_all", lambda e: 1)  # an app is open but never answers
    main.app.state.places_here_wait = 0.1
    try:
        assert _said(c, "studio", "Paint only.", w, w).json()["code"] == "no_fix"
    finally:
        del main.app.state.places_here_wait
    assert c.get("/api/places", headers=h).json()["places"] == []  # nothing guessed, nothing saved


# ---------------------------------------------------------------- what he can do at a place (his word)
# Casey, 2026-12-08, asked whether an agent saving a place by voice should also ask what he can do
# there: [the owner's words, omitted]
# 

def test_contexts_are_cleaned_and_his_words_must_say_them():
    from app.places import clean_contexts, contexts_asked_for
    assert clean_contexts(None) is None and clean_contexts([]) == []
    assert clean_contexts(["Shop", " desk ", "shop"]) == ["desk", "shop"]
    for bad in (["voice"], ["desk", "kitchen"], "desk", [1], {"desk": 1}):
        with pytest.raises(PlaceError) as e:
            clean_contexts(bad)
        assert e.value.code == "bad_contexts"
    assert contexts_asked_for("At the garage I can do hands-on work and computer stuff", "garage")
    assert contexts_asked_for("the garage is neither", "garage")
    assert not contexts_asked_for("I'm at the garage, save this context", "garage")  # nothing about what he can do
    assert not contexts_asked_for("hands-on work only", "garage")  # no place named


def test_contexts_kept_on_move_shown_to_agents_and_logged(tmp_path):
    c = Clock()
    s = store(tmp_path, c, allow=())
    s.put("garage", *SHOP, by="iPhone")
    s.put("shop", 40.2, -105.2, by="iPhone")
    agent = {p["name"]: p for p in s.get(coords=False)["places"]}
    assert (agent["garage"]["contexts"], agent["garage"]["contexts_said"]) == ([], False)  # not said: nothing
    assert (agent["shop"]["contexts"], agent["shop"]["contexts_said"]) == (["desk", "shop"], False)  # by name
    s.set_contexts("garage", ["shop"], by="agent:x (his words)")
    s.set_contexts("shop", [], by="agent:x (his words)")  # he said neither: wins over the name table
    s.put("garage", None, None, 300, by="agent:operator")  # a resize keeps them
    agent = {p["name"]: p for p in s.get(coords=False)["places"]}
    assert (agent["garage"]["contexts"], agent["garage"]["contexts_said"]) == (["shop"], True)
    assert (agent["shop"]["contexts"], agent["shop"]["contexts_said"]) == ([], True)
    assert "lat" not in json.dumps(s.get(coords=False)["places"])
    got = [x for x in lines(tmp_path / "places_log.jsonl") if x.get("action") == "contexts"]
    assert [(x["place"], x["contexts"]) for x in got] == [("garage", ["shop"]), ("shop", [])]


def _said_ctx(c, place, words, whole, contexts, note="", mode="", sid=SID_A):
    return c.post(f"/api/places/{place}/note/said",
                  json={"note": note, "mode": mode, "session_id": sid, "words": words, "whole": whole,
                        "contexts": contexts, "by": "agent:SproutBot"})


def test_http_a_new_place_then_his_answer_sets_its_contexts(client, monkeypatch):  # noqa: F811
    c, m, clock = _said_client(client, monkeypatch)
    h = _paired(c)
    _sent(m, clock, ASK)
    r = _said(c, "garage", "Laptop only.", "I'm at the garage. Please save this context", ASK)
    assert r.json()["ask_contexts"] is True and r.json()["contexts"] is None
    # his answer to the question, said after it: accepted without naming the place
    clock.t += 15
    _sent(m, clock, "Both, really.")
    # ... but not from another session, and not his old words
    _sent(m, clock, "Both, really.", sid=SID_B)
    assert _said_ctx(c, "garage", "Both, really.", "Both, really.", ["desk", "shop"], sid=SID_B).json()["code"] == \
        "not_asked_contexts"
    assert _said_ctx(c, "garage", "I'm at the garage. Please save this context", ASK,
                     ["desk"]).json()["code"] == "not_asked_contexts"
    r = _said_ctx(c, "garage", "Both, really.", "Both, really.", ["shop", "desk"])
    assert r.status_code == 200, r.text
    assert r.json()["contexts"] == ["desk", "shop"] and r.json()["note"] == "Laptop only."
    assert "ask_contexts" not in r.json() and r.json()["created"] is False
    # the same note again with them: nothing to ask, nothing changed
    r = _said_ctx(c, "garage", "Both, really.", "Both, really.", ["desk", "shop"], note="Laptop only.")
    assert r.status_code == 200 and r.json()["contexts"] == ["desk", "shop"]
    # different contexts: a conflict, never a silent overwrite; the answer was used once
    clock.t += 15
    _sent(m, clock, "Actually just desk.")
    r = _said_ctx(c, "garage", "Actually just desk.", "Actually just desk.", ["desk"])
    assert r.json()["code"] == "not_asked_contexts"  # the question's answer is spent
    w = "At the garage now I can only do computer work."
    _sent(m, clock, w)
    r = _said_ctx(c, "garage", w, w, ["desk"])
    assert r.status_code == 409 and r.json()["code"] == "conflict" and r.json()["contexts"] == ["desk", "shop"]
    assert "note" not in r.json()
    assert _said_ctx(c, "garage", w, w, ["desk"], mode="replace").json()["code"] == "no_fresh_answer"
    clock.t += 15
    _sent(m, clock, "Replace it.")
    r = _said_ctx(c, "garage", "Replace it.", "Replace it.", ["desk"], mode="replace")
    assert r.status_code == 200 and r.json()["contexts"] == ["desk"]
    # append joins them, after a new conflict and his answer
    clock.t += 15
    w = "At the garage I can do hands-on work too."
    _sent(m, clock, w)
    assert _said_ctx(c, "garage", w, w, ["shop"]).status_code == 409
    clock.t += 15
    _sent(m, clock, "Add it.")
    r = _said_ctx(c, "garage", "Add it.", "Add it.", ["shop"], mode="append")
    assert r.json()["contexts"] == ["desk", "shop"]
    assert main.app.state.places.place("garage")["contexts"] == ["desk", "shop"]
    assert main.app.state.places.place("garage")["note"] == "Laptop only."
    assert _said_ctx(c, "garage", "Add it.", "Add it.", ["kitchen"]).json()["code"] == "bad_contexts"
    said = [x for x in lines(m.config_dir / "places_log.jsonl") if x.get("action") == "note_said"]
    assert [x.get("contexts") for x in said if x["outcome"] == "saved"] == [
        None, ["desk", "shop"], ["desk", "shop"], ["desk"], ["desk", "shop"]]
    assert "Both, really" not in json.dumps(lines(m.config_dir / "places_log.jsonl"))


def test_http_contexts_on_his_word_new_and_stale(client, monkeypatch):  # noqa: F811
    c, m, clock = _said_client(client, monkeypatch)
    w = "I'm at the studio. Save it: hands-on work here, no computer."
    _sent(m, clock, w)
    r = _said_ctx(c, "studio", w, w, ["shop"])
    assert r.status_code == 200 and r.json()["created"] is True and r.json()["contexts"] == ["shop"]
    assert "ask_contexts" not in r.json() and r.json()["note"] == ""
    # no words on record, or too old: nothing
    _sent(m, clock, "At the studio, neither.", ago=11 * 60)
    assert _said_ctx(c, "studio", "At the studio, neither.", "At the studio, neither.", []).json()["code"] == \
        "stale_words"
    assert _said_ctx(c, "studio", "At the studio, both", "At the studio, both", ["desk"]).json()["code"] == \
        "not_on_record"
    # a new place whose words name it but say nothing about what he can do: refused, nothing saved
    w2 = "I'm at the cafe, save this place."
    _sent(m, clock, w2)
    assert _said_ctx(c, "cafe", w2, w2, ["desk"]).json()["code"] == "not_asked_contexts"
    assert main.app.state.places.place("cafe") is None
    assert main.app.state.places.place("studio")["contexts"] == ["shop"]
