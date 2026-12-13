"""Where he is now (herenow.py, GTD pass 1b, Dec 8 2026): his contexts from driving mode, saved
places and the device he used last; the loop feed's and the list round's ctx_held marks; the
setting contextFilter; the iPhone's watch report; the refresh request's contexts.

Casey, Dec 8, about 12:10 AM, of the plan [the owner's words, omitted]: [the owner's words, omitted]
"""
import json
import logging
import time
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import herenow as H
from app import loopfeed as L
from app import listround as R
from app.places import PlacesStore
from app.settings import SettingsStore

from test_sessions import client  # noqa: F401  (fixture)

ALL = ["voice", "screen", "desk", "shop"]
BOTH = ["home", "shop"]
SEED = [{"id": "desk", "name": "Computer work"}, {"id": "shop", "name": "Hands-on work"}]


# ---------------------------------------------------------------- the set, per signal

@pytest.mark.parametrize("kw,want,why", [
    # driving: voice only, whatever else is true
    (dict(driving=True, places=BOTH, here=["shop"], watching=True, device_kind="mac"), ["voice"], "driving"),
    (dict(driving=True), ["voice"], "driving"),
    # known location
    (dict(places=BOTH, here=[], watching=True, device_kind="phone"), ["voice", "screen"], "known"),
    (dict(places=BOTH, here=["home"], watching=True, device_kind="phone"), ["voice", "screen", "desk"], "known"),
    (dict(places=BOTH, here=["shop"], watching=True, device_kind="phone"), ALL, "known"),
    (dict(places=BOTH, here=[], watching=True, device_kind="mac"), ["voice", "screen", "desk"], "known"),
    (dict(places=BOTH, here=[], watching=True, device_kind="desktop"), ["voice", "screen", "desk"], "known"),
    (dict(places=BOTH, here=[], watching=True, device_kind="tablet"), ["voice", "screen"], "known"),
    (dict(places=BOTH, here=["home"], watching=True, device_kind="mac"), ["voice", "screen", "desk"], "known"),
    (dict(places=["Shop", "gym"], here=["gym"], watching=True), ["voice", "screen"], "known"),
    # unknown location: every context (nothing held back forever)
    (dict(places=[], here=[], watching=True, device_kind="phone"), ALL, "location-unknown"),
    (dict(places=BOTH, here=[], watching=False, device_kind="phone"), ALL, "location-unknown"),
    (dict(places=["gym", "cafe"], here=["gym"], watching=True), ALL, "location-unknown"),
])
def test_the_set_for_each_signal(kw, want, why):
    v = H.compute(**kw)
    assert v["contexts"] == want and v["why"] == why


def test_place_names_map_case_folded_from_one_table():
    assert H.place_contexts("shop") == ("desk", "shop")
    assert H.place_contexts("  The   Shop ") == ()  # by the name, not a guess at it
    assert H.place_contexts("SHOP") == ("desk", "shop") and H.place_contexts("Home") == ("desk",)
    assert H.place_contexts("gym") == () and H.place_contexts(None) == ()
    assert set(H.PLACE_CONTEXTS) == {"shop", "home"}


def test_eligibility_tagged_in_out_untagged_agenda_errand_unknown():
    here = ["voice", "screen"]
    assert H.held({"context": "desk"}, here) and H.held({"context": "shop"}, here)
    assert not H.held({"context": "voice"}, here) and not H.held({"context": "Screen"}, here)
    assert not H.held({}, here) and not H.held({"context": ""}, here)
    assert not H.held({"context": "agenda: Theo"}, here)
    # Dec 12 (L-254): errands is a context now, held unless an errands run is on (until then untagged)
    assert H.held({"context": "errand: Home Depot"}, here) and not H.held({"context": "errands"}, here + ["errands"])
    assert not H.held({"context_raw": "garage", "context_unknown": True}, here)
    assert not H.held({"context": "desk"}, None)  # the filter off: nothing is held
    assert not any(H.held({"context": c}, ALL) for c in ALL)


# ---------------------------------------------------------------- the loop feed's marks

RES = {"items": [
    {"ref": "A@redmac/L-1", "id": "L-1", "agent": "A", "machine": "redmac", "line": "Q1?", "sig": "1",
     "context": "desk"},
    {"ref": "A@redmac/L-2", "id": "L-2", "agent": "A", "machine": "redmac", "line": "Q2?", "sig": "2",
     "context": "voice"},
    {"ref": "B@redmac/L-3", "id": "L-3", "agent": "B", "machine": "redmac", "line": "Q3?", "sig": "3"},
    {"ref": "B@redmac/L-4", "id": "L-4", "agent": "B", "machine": "redmac", "line": "Q4?", "sig": "4",
     "context": "agenda: Theo"}],
    "excluded": {}, "by_agent": {"A@redmac": {"waiting": 2, "items": 2}, "B@redmac": {"waiting": 2, "items": 2}},
    "at": 0}


def test_shape_marks_only_what_does_not_fit_and_keeps_every_item_and_count():
    off = L.shape(RES, [], {}, 1000.0)
    on = L.shape(RES, [], {}, 1000.0, contexts=["voice"])
    assert [i["ref"] for i in on["items"]] == [i["ref"] for i in off["items"]]  # nothing removed
    assert [i["ref"] for i in on["items"] if i.get("ctx_held")] == ["A@redmac/L-1"]
    assert on["by_agent"] == off["by_agent"] and on["excluded"] == off["excluded"]
    assert not any("ctx_held" in i for i in off["items"])  # off: exactly as before
    assert json.dumps(off) == json.dumps(L.shape(RES, [], {}, 1000.0, contexts=None))


@pytest.fixture
def F(tmp_path, monkeypatch):
    """A bridge with the loop feed (a stub run), settings and places in a tmp config folder."""
    monkeypatch.setenv("FLEETVOICE_FLEET_DIR", str(tmp_path))
    cfg = tmp_path / "config"
    cfg.mkdir()

    class O:
        pass
    o = O()
    o.res = dict(RES)
    o.cfg = cfg

    async def runner():
        return o.res
    app = FastAPI()
    app.include_router(L.router)
    app.include_router(H.router)
    app.include_router(R.router)

    class M:
        _last_rows = [{"session_id": "a-sid", "persona": "A", "machine": "redmac", "live": True},
                      {"session_id": "b-sid", "persona": "B", "machine": "redmac", "live": True}]
        config_dir = cfg
    app.state.mgr = M()
    app.state.loopfeed = L.Feed(runner=runner, store=L.AnswerStore(tmp_path / "loop-answers.json"))
    o.app = app
    o.c = TestClient(app)
    o.settings = SettingsStore(cfg / "settings.json")
    o.places = PlacesStore(cfg)
    monkeypatch.setattr(L, "mode", lambda request: "all")
    return o


def _known(o, here=None, kind="phone"):
    """Places saved and watched; he is at here (None: nowhere); the device he used last."""
    for n, lat in (("home", 40.0), ("shop", 40.1)):
        o.places.put(n, lat, -105.0, by="test")
    o.places.set_watch("dev-phone", True, "always")
    if here:
        o.places.event({"device": "dev-phone", "place": here, "kind": "enter", "at": time.time() - 5})
    o.app.state.active_device = {"id": "d", "name": "x", "t": time.time(), "kind": kind}


def test_owner_route_marks_and_says_where_he_is_and_counts_stay(F):
    _known(F)  # out and about, phone in hand
    d = F.c.get("/api/loops/owner").json()
    assert d["here"] == {"contexts": ["voice", "screen"], "why": "known"}
    assert [i["ref"] for i in d["items"] if i.get("ctx_held")] == ["A@redmac/L-1"]
    assert len(d["items"]) == 4 and d["by_agent"]["A@redmac"] == {"waiting": 2, "items": 2}
    F.settings.put("global", {"drivingMode": True}, "motion:dev-phone")
    d = F.c.get("/api/loops/owner").json()
    assert d["here"]["contexts"] == ["voice"] and d["here"]["why"] == "driving"
    assert [i["ref"] for i in d["items"] if i.get("ctx_held")] == ["A@redmac/L-1"]  # voice and untagged come


def test_at_the_shop_everything_fits(F):
    _known(F, here="shop")
    d = F.c.get("/api/loops/owner").json()
    assert d["here"]["contexts"] == ALL and not any(i.get("ctx_held") for i in d["items"])


def test_location_unknown_holds_nothing_back_but_driving_still_does(F):
    for n, lat in (("home", 40.0), ("shop", 40.1)):
        F.places.put(n, lat, -105.0, by="test")  # saved, but no iPhone reports it watches them
    d = F.c.get("/api/loops/owner").json()
    assert d["here"] == {"contexts": ALL, "why": "location-unknown"}
    assert not any(i.get("ctx_held") for i in d["items"])
    F.places.set_watch("dev-phone", True, "whenInUse")  # arrivals missed while closed: not trusted
    assert F.c.get("/api/herenow").json()["why"] == "location-unknown"
    F.settings.put("global", {"drivingMode": True}, "test")
    assert F.c.get("/api/herenow").json()["contexts"] == ["voice"]


def test_setting_off_is_byte_identical_to_before(F, monkeypatch):
    _known(F)
    F.settings.put("global", {"contextFilter": False}, "agent:test")
    off = F.c.get("/api/loops/owner").json()
    # Today's route, with no herenow at all:
    monkeypatch.setattr(H, "view", lambda request: None)
    before = F.c.get("/api/loops/owner").json()
    off.pop("age_s"), before.pop("age_s")
    assert json.dumps(off, sort_keys=True) == json.dumps(before, sort_keys=True)
    assert "here" not in off and not any("ctx_held" in i for i in off["items"])
    monkeypatch.undo()
    r = F.c.get("/api/herenow").json()
    assert r["ok"] and r["filter"] is False and r["contexts"] == ["voice", "screen"]


def test_herenow_route_names_no_place(F):
    _known(F, here="home")
    r = F.c.get("/api/herenow").json()
    assert r == {"ok": True, "contexts": ["voice", "screen", "desk"], "why": "known", "filter": True, "kinds": SEED}
    assert "home" not in json.dumps(r)


def test_every_change_is_logged_once_with_its_signal(F, caplog):
    caplog.set_level(logging.INFO, logger="fleetvoice.herenow")
    _known(F)
    F.c.get("/api/herenow")
    F.c.get("/api/herenow")  # no change: no line
    F.settings.put("global", {"drivingMode": True}, "test")
    F.c.get("/api/herenow")
    F.settings.put("global", {"drivingMode": False}, "test")
    F.app.state.active_device = dict(F.app.state.active_device, kind="mac")
    F.c.get("/api/herenow")
    rows = [json.loads(r.getMessage().split(": ", 1)[1]) for r in caplog.records
            if r.getMessage().startswith("context-set:")]
    assert [x["to"] for x in rows] == [["voice", "screen"], ["voice"], ["voice", "screen", "desk"]]
    assert rows[1]["changed"] == ["driving"] and rows[2]["changed"] == ["driving", "device"]
    gate = [json.loads(x) for x in (Path(F.cfg).parent / "loop-gate.jsonl").read_text().splitlines()]
    sets = [g for g in gate if g["event"] == "context-set"]
    assert len(sets) == 3 and all("signals" not in g for g in sets)  # no place names for the audit


def test_unreadable_signals_mean_no_filter(tmp_path, monkeypatch):
    """A bridge app without a config folder (as the older tests build it): today's answer."""
    monkeypatch.setenv("FLEETVOICE_FLEET_DIR", str(tmp_path))
    app = FastAPI()
    app.include_router(L.router)
    app.include_router(H.router)

    class M:
        _last_rows = []
    app.state.mgr = M()

    async def runner():
        return dict(RES)
    app.state.loopfeed = L.Feed(runner=runner, store=L.AnswerStore(tmp_path / "a.json"))
    monkeypatch.setattr(L, "mode", lambda request: "all")
    c = TestClient(app)
    d = c.get("/api/loops/owner").json()
    assert "here" not in d and not any("ctx_held" in i for i in d["items"])
    assert c.get("/api/herenow").json()["ok"] is False


# ---------------------------------------------------------------- the round's refresh

def test_refresh_carries_the_set_only_when_it_holds_something(F):
    calls = []

    async def refresher(targets, why, contexts=None):
        calls.append(contexts)
        return {"ok": True, "asked": 1}
    F.app.state.loopfeed.refresher = refresher
    _known(F)
    F.c.get("/api/loops/owner")
    assert F.c.post("/api/loops/refresh", json={"refs": ["B@redmac/L-3"]}).json()["agents"] == 1
    F.app.state.loopfeed.fast_until = 0
    F.settings.put("global", {"contextFilter": False}, "test")
    F.c.post("/api/loops/refresh", json={"refs": ["B@redmac/L-3"]})
    F.settings.put("global", {"contextFilter": True}, "test")
    F.app.state.active_device = None
    F.places.set_watch("dev-phone", False, "always")  # location unknown: all four, nothing to say
    F.c.post("/api/loops/refresh", json={"refs": ["B@redmac/L-3"]})
    t0 = time.time()
    while len(calls) < 3 and time.time() - t0 < 3:
        time.sleep(0.02)
    assert calls == [["voice", "screen"], None, None]


# ---------------------------------------------------------------- the iPhone's watch report

def test_watch_report_needs_the_paired_app_and_is_kept_per_device(tmp_path):
    s = PlacesStore(tmp_path)
    assert s.watching() is False
    assert s.set_watch("dev-1", True, "always")["changed"] is True
    assert s.watching() is True and s.set_watch("dev-1", True, "always")["changed"] is False
    s.set_watch("dev-1", False, "always")
    assert s.watching() is False
    for i in range(12):
        s.set_watch(f"d{i}", False, "denied")
    assert len(json.loads((tmp_path / "places_state.json").read_text())["watch"]) == 10


def test_watch_route_and_device_kind_on_the_real_bridge(client):  # noqa: F811
    from test_places import _paired
    c, m = client
    body = {"device": "dev-1", "enabled": True, "auth": "always"}
    assert c.post("/api/places/watch", json=body).status_code == 401  # only the paired app
    r = c.post("/api/places/watch", headers=_paired(c), json=body)
    assert r.status_code == 200 and r.json()["watching"] is True
    r = c.post("/api/device/active", json={"device_id": "dev-mac", "name": "Mac", "kind": "mac"})
    assert r.json()["kind"] == "mac" and c.get("/api/device/active").json()["kind"] == "mac"
    r = c.post("/api/device/active", json={"device_id": "dev-old", "name": "iPhone"})
    assert "kind" not in r.json()  # an older page: no kind, no desk
    assert c.get("/api/herenow").json()["ok"] is True


# ---------------------------------------------------------------- the list round

def test_list_round_loops_marked_not_removed(tmp_path):
    res = {"all": [
        {"ref": "V@redmac/L-17", "id": "L-17", "agent": "V", "machine": "redmac", "why": "to-do",
         "line": "Print it?", "sig": "a", "context": "shop"},
        {"ref": "P@redmac/L-14", "id": "L-14", "agent": "P", "machine": "redmac", "why": "to-do",
         "line": "Plug it in?", "sig": "b"}]}
    off = R.loop_items(res, "todos", now=1000.0)
    on = R.loop_items(res, "todos", now=1000.0, contexts=["voice"])
    assert [x["id"] for x in on] == [x["id"] for x in off]
    assert [x["loop"]["id"] for x in on if x.get("ctx_held")] == ["L-17"]
    assert not any("ctx_held" in x for x in off)
    assert not any(x.get("ctx_held") for x in R.loop_items(res, "todos", now=1000.0, contexts=ALL))


# ---------------------------------------------------------------- a place's own contexts (his word)
# Casey, Dec 8, about 2:15 AM, asked whether an agent saving a place should also ask what he can do
# there: [the owner's words, omitted]
# 

@pytest.mark.parametrize("places,here,want", [
    # his own contexts win over the name table
    ([{"name": "shop", "contexts": ["desk"]}, "home"], ["shop"], ["voice", "screen", "desk"]),
    ([{"name": "shop", "contexts": []}, "home"], ["shop"], ["voice", "screen"]),
    ([{"name": "home", "contexts": ["desk", "shop"]}], ["home"], ALL),
    # a place the table does not know, mapped by his word
    ([{"name": "garage", "contexts": ["shop"]}], ["garage"], ["voice", "screen", "shop"]),
    ([{"name": "garage", "contexts": ["shop"]}], [], ["voice", "screen"]),
    # empty (he said neither) still counts as mapped: where he is is known
    ([{"name": "garage", "contexts": []}], ["garage"], ["voice", "screen"]),
    # not said: the name table as before, other names add nothing
    ([{"name": "shop"}, {"name": "gym"}], ["shop"], ALL),
    ([{"name": "shop"}, {"name": "gym"}], ["gym"], ["voice", "screen"]),
])
def test_a_places_own_contexts(places, here, want):
    v = H.compute(places=places, here=here, watching=True, device_kind="phone")
    assert v["contexts"] == want and v["why"] == "known"


def test_own_contexts_unset_fall_back_and_driving_still_wins():
    v = H.compute(places=[{"name": "gym"}, {"name": "cafe"}], here=["gym"], watching=True)
    assert v["why"] == "location-unknown" and v["contexts"] == ALL  # nothing maps: as before
    v = H.compute(driving=True, places=[{"name": "garage", "contexts": ["desk", "shop"]}], here=["garage"],
                  watching=True)
    assert v["contexts"] == ["voice"]
    assert H.place_contexts("shop", []) == () and H.place_contexts("gym", ["shop", "voice"]) == ("shop",)
    assert H.place_contexts("shop", None) == ("desk", "shop")


class _Clock:
    def __init__(self):
        self.t = 1_800_000_000.0

    def __call__(self):
        return self.t


def test_the_bridge_reads_a_places_own_contexts_and_logs_the_change(F, caplog):
    caplog.set_level(logging.INFO, logger="fleetvoice.herenow")
    clock = _Clock()
    F.places = ps = PlacesStore(F.cfg, now=clock)
    F.app.state.places = ps
    ps.put("garage", 40.2, -105.0, by="test")
    ps.set_watch("dev-phone", True, "always")
    ps.event({"device": "dev-phone", "place": "garage", "kind": "enter", "at": clock.t - 5})
    F.app.state.active_device = {"id": "d", "name": "x", "t": clock.t, "kind": "phone"}
    assert F.c.get("/api/herenow").json()["why"] == "location-unknown"  # garage maps to nothing yet
    ps.set_contexts("garage", ["shop"], by="agent:x (his words)")
    r = F.c.get("/api/herenow").json()
    assert r == {"ok": True, "contexts": ["voice", "screen", "shop"], "why": "known", "filter": True, "kinds": SEED}
    ps.set_contexts("garage", [], by="agent:x (his words)")
    assert F.c.get("/api/herenow").json()["contexts"] == ["voice", "screen"]
    rows = [json.loads(x.getMessage().split(": ", 1)[1]) for x in caplog.records
            if x.getMessage().startswith("context-set:")]
    assert [x["to"] for x in rows] == [ALL, ["voice", "screen", "shop"], ["voice", "screen"]]
    assert "own" in rows[1]["changed"] and rows[2]["changed"] == ["own"]
    assert rows[2]["signals"]["own"] == ["garage:none"]


# ---------------------------------------------------------------- in words (Dec 10, the live round)

FRESH = 60.0


@pytest.mark.parametrize("kw,place,line", [
    (dict(driving=True, places=BOTH, here=["shop"], watching=True),
     "driving", "Where he is now: driving. Voice only: he can talk, but he cannot look at a screen or touch anything."),
    (dict(places=BOTH, here=["shop"], watching=True), "shop",
     "Where he is now: at the shop. He can talk, look at and tap his phone, do computer work at a Mac and do "
     "hands-on work at the shop (hardware, the shop Macs): everything is possible there."),
    (dict(places=BOTH, here=["home"], watching=True), "home",
     "Where he is now: at home. He can talk, look at and tap his phone and do computer work at a Mac; he cannot "
     "do hands-on work at the shop (hardware, the shop Macs)."),
    (dict(places=BOTH, here=[], watching=True, device_kind="phone"), "out",
     "Where he is now: out, not at the shop or home. He can talk and look at and tap his phone; he cannot do "
     "computer work at a Mac or do hands-on work at the shop (hardware, the shop Macs)."),
    (dict(places=BOTH, here=[], watching=False), "unknown", "Where he is now: unknown (the app cannot tell right now)."),
])
def test_where_in_words_for_each_place(kw, place, line):
    w = H.where(H.compute(kinds=SEED, **kw), FRESH, kinds=SEED)
    assert w == {"place": place, "line": line}


def test_where_says_unknown_rather_than_guess():
    v = H.compute(places=BOTH, here=["shop"], watching=True, kinds=SEED)
    assert H.where(v, H.WATCH_STALE_S + 1, kinds=SEED)["place"] == "unknown"  # the iPhone has not reported for a day
    assert H.where(v, None, kinds=SEED)["place"] == "unknown"                 # its age cannot be read
    assert H.where(None, FRESH)["place"] == "unknown"                         # the set cannot be read
    # driving needs no fix: the motion detector says it
    assert H.where(H.compute(driving=True, kinds=SEED), None, kinds=SEED)["place"] == "driving"


def test_where_names_no_place_but_shop_and_home_and_his_own_kinds():
    kinds = SEED + [{"id": "music", "name": "Music practice"}]
    v = H.compute(places=[{"name": "Studio 4B on Elm", "contexts": ["music"]}, "home", "shop"],
                  here=["Studio 4B on Elm"], watching=True, kinds=kinds)
    w = H.where(v, FRESH, kinds=kinds)
    assert w["place"] == "place" and "Studio" not in w["line"] and "Elm" not in w["line"]
    assert w["line"].startswith("Where he is now: at one of his saved places, not the shop. He can talk, look at "
                                "and tap his phone and do music practice; he cannot ")


def test_owner_route_carries_where_in_words(F):
    _known(F, here="home")
    d = F.c.get("/api/loops/owner").json()
    assert d["where"].startswith("Where he is now: at home.")
    F.settings.put("global", {"drivingMode": True}, "motion:dev-phone")
    assert F.c.get("/api/loops/owner").json()["where"].startswith("Where he is now: driving.")
    F.settings.put("global", {"drivingMode": False, "contextFilter": False}, "agent:test")
    assert "where" not in F.c.get("/api/loops/owner").json()  # the filter off: nothing added anywhere
