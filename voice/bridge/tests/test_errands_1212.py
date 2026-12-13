"""The errands context and the errands run, bridge side (L-254, Dec 12, 2026).

Casey, Dec 10: [the owner's words, omitted]
[the owner's words, omitted]
[the owner's words, omitted]

- errands fits ONLY while a run is on: never by default, never when the location is unknown.
- A run: POST /api/errands {on} (his voice command, an agent's errands_start/errands_end), ended by his
  phone arriving at a saved place named shop or home, or by the 6-hour cap; the to-do agent is told on
  each start and end (a recorder here: nothing is ever sent from a test).
- While it is on, the prepare message's line says he is out running errands.
Neutral names only.
"""
import time

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import errands as E
from app import herenow as H

from test_herenow import F, _known  # noqa: F401  (fixture)


class Clock:
    def __init__(self, t=1_800_000_000.0):
        self.t = t

    def __call__(self):
        return self.t


@pytest.fixture
def told(monkeypatch):
    got = []
    monkeypatch.setattr(E, "notify_owner", lambda event, d: got.append((event, dict(d))) or True)
    return got


def test_errands_fits_only_during_a_run():
    assert H.resolve("errands") == "errands" and H.resolve("Errand: hardware store") == "errands"
    assert H.resolve("errands (post office)") == "errands"
    assert "errands" not in H.all_contexts()
    unknown = H.compute(places=[], here=[], watching=True)
    assert unknown["why"] == "location-unknown" and H.held({"context": "errands"}, unknown["contexts"])
    shop = H.compute(places=["home", "shop"], here=["shop"], watching=True)
    assert H.held({"context": "errands"}, shop["contexts"])
    run = H.compute(places=["home", "shop"], here=["shop"], watching=True, errands=True)
    assert run["contexts"] == ["voice", "screen", "errands"] and run["why"] == "errands"
    assert not H.held({"context": "errands", "where": "garage"}, run["contexts"])
    assert H.held({"context": "desk"}, run["contexts"]) and H.held({"context": "shop"}, run["contexts"])
    drive = H.compute(driving=True, errands=True)
    assert drive["contexts"] == ["voice", "errands"] and drive["signals"]["errands"] is True
    assert H.changed_signals(shop, run) == ["errands"]


def test_the_line_says_he_is_out_running_errands():
    run = H.compute(places=["home", "shop"], here=[], watching=True, errands=True)
    w = H.where(run, 30.0)
    assert w["place"] == "errands"
    assert w["line"] == ("Where he is now: out running errands (an errands run is on). He can talk, look at and tap "
                         "his phone and run errands (the stops on his errands list); he cannot do computer work at a "
                         "Mac or do hands-on work at the shop (hardware, the shop Macs).")
    drive = H.where(H.compute(driving=True, errands=True), None)
    assert drive["place"] == "errands" and "driving between stops" in drive["line"]
    assert "he cannot look at a screen" in drive["line"]


def test_store_start_end_and_the_cap(tmp_path):
    c = Clock()
    s = E.ErrandsStore(tmp_path / "errands.json", clock=c)
    assert s.start("voice command", "voice")[0] is True
    assert s.start("DeskBot", "tool")[0] is False  # one run at a time
    assert s.read()["by"] == "voice command"
    c.t += E.MAX_S - 1
    assert s.state() == (s.read(), None)
    c.t += 2
    d, capped = s.state()
    assert d["on"] is False and capped["end_why"] == "cap" and capped["ended"] == 1_800_000_000.0 + E.MAX_S
    assert s.end("x", "y")[0] is False  # nothing on


def _app(tmp_path):
    app = FastAPI()
    app.include_router(E.router)

    class M:
        config_dir = str(tmp_path)
    app.state.mgr = M()
    return app, TestClient(app)


def test_routes_start_and_end_and_tell_the_todo_agent(tmp_path, told):
    app, c = _app(tmp_path)
    assert c.get("/api/errands").json() == {"ok": True, "on": False}
    r = c.post("/api/errands", json={"on": True, "by": "voice command", "how": "voice"}).json()
    assert r["on"] is True and r["changed"] is True and r["max_hours"] == 6
    assert c.post("/api/errands", json={"on": True, "by": "DeskBot", "how": "tool"}).json()["changed"] is False
    assert [e for e, _ in told] == ["start"] and told[0][1]["by"] == "voice command"
    r = c.post("/api/errands", json={"on": False, "by": "DeskBot", "how": "tool"}).json()
    assert r["on"] is False and r["end_why"] == "ended by tool" and r["end_by"] == "DeskBot"
    assert [e for e, _ in told] == ["start", "end"]


def test_arriving_at_the_shop_or_home_ends_the_run(tmp_path, told):
    app, c = _app(tmp_path)
    c.post("/api/errands", json={"on": True, "by": "voice command", "how": "voice"})
    assert E.arrived(app, "Hardware Store") is False and E.is_on(app)
    assert E.arrived(app, "Shop") is True and not E.is_on(app)
    assert told[-1][0] == "end" and told[-1][1]["end_why"] == "arrived at shop" and told[-1][1]["end_by"] == "phone"
    assert E.arrived(app, "home") is False  # nothing on: nothing to end, nobody told
    assert len(told) == 2


def test_the_phone_event_ends_the_run_and_herenow_follows_it(F, told):  # noqa: F811
    from app import places as P
    F.app.include_router(E.router)
    F.app.include_router(P.router)
    _known(F)
    F.c.post("/api/errands", json={"on": True, "by": "voice command", "how": "voice"})
    hn = F.c.get("/api/herenow").json()
    assert hn["why"] == "errands" and "errands" in hn["contexts"]
    at = int(time.time() * 1000)
    r = F.c.post("/api/places/event", json={"device": "dev-phone", "place": "home", "kind": "enter", "at": at})
    assert r.json()["outcome"] in ("no_subscribers", "delivering")
    assert F.c.get("/api/errands").json()["on"] is False
    assert F.c.get("/api/herenow").json()["why"] != "errands"
    assert [e for e, _ in told] == ["start", "end"]
