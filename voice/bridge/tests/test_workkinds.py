"""Kinds of work (places.py, herenow.py; Dec 8 2026): his list of kinds of work is data, not code.

Casey, Dec 8, about 10 AM, by voice, to [the owner's words, omitted]

: "Yes, please."
"""
import json
from pathlib import Path

import pytest

from app import herenow as H
from app import loopfeed as L
from app.places import PlaceError, PlacesStore

from test_herenow import F, SEED, _Clock  # noqa: F401  (fixture)
from test_places import _paired
from test_sessions import client  # noqa: F401  (fixture)

CALLS = {"id": "phone-calls", "name": "Phone calls"}


@pytest.fixture(autouse=True)
def _seed_after():
    yield
    H.set_kinds(H.DEFAULT_KINDS)  # the bridge-wide list back to the seed for other tests


def lines(p: Path):
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


def test_seed_and_old_places_read_unchanged(tmp_path):
    """No list yet: the seed, whose ids are the old desk and shop, so a place saved before keeps
    its contexts and nothing is rewritten until he edits the list."""
    old = {"v": 2, "places": {"garage": {"name": "garage", "lat": 40.0, "lon": -105.0, "radius_m": 150,
                                         "updated": 1, "by": "x", "contexts": ["desk"]}},
           "subs": {}, "allowed": []}
    (tmp_path / "places.json").write_text(json.dumps(old))
    s = PlacesStore(tmp_path, now=_Clock())
    assert s.kinds() == SEED
    got = s.get(coords=False)
    assert got["kinds"] == SEED
    assert got["places"][0]["contexts"] == ["desk"] and got["places"][0]["contexts_said"] is True
    assert s.get(coords=True)["places"][0]["contexts"] == ["desk"]
    s.put("garage", 40.1, -105.0, by="x")  # a move keeps them, and the file has no list yet
    assert "kinds" not in json.loads((tmp_path / "places.json").read_text())
    assert s.place("garage")["contexts"] == ["desk"]
    # the seed's names count as the ids do
    s.set_contexts("garage", ["Hands-on work", "computer WORK"], by="x")
    assert s.place("garage")["contexts"] == ["desk", "shop"]


def test_add_rename_remove_and_refusals(tmp_path):
    s = PlacesStore(tmp_path, now=_Clock())
    s.put("office", 40.0, -105.0, by="x")
    out = s.edit_kinds("add", name="  Phone   calls ", by="iPhone")
    assert out["id"] == "phone-calls" and s.kinds() == SEED + [CALLS]
    for name, code in (("phone CALLS", "kind_exists"), ("Computer work", "kind_exists"), ("desk", "kind_exists"),
                       ("Voice", "bad_kind_name"), ("screen", "bad_kind_name"), ("", "bad_kind_name"),
                       ("x" * 41, "bad_kind_name")):
        with pytest.raises(PlaceError) as e:
            s.edit_kinds("add", name=name)
        assert e.value.code == code, name
    s.set_contexts("office", ["phone calls", "desk"], by="x")
    assert s.place("office")["contexts"] == ["desk", "phone-calls"]  # in his list's order
    s.edit_kinds("rename", "desk", "Desk work", by="iPhone")
    assert s.kinds()[0] == {"id": "desk", "name": "Desk work"}  # the id stays
    s.edit_kinds("rename", "phone-calls", "Phone calls", by="iPhone")  # its own name again: fine
    with pytest.raises(PlaceError) as e:
        s.edit_kinds("rename", "nope", "Anything")
    assert e.value.code == "unknown_kind"
    with pytest.raises(PlaceError) as e:
        s.edit_kinds("move", "desk")
    assert e.value.code == "bad_action"
    s.edit_kinds("add", name="Phone-calls!")  # another kind whose id would clash
    assert s.kinds()[-1] == {"id": "phone-calls-2", "name": "Phone-calls!"}
    s.edit_kinds("remove", "phone-calls", by="iPhone")
    assert [k["id"] for k in s.kinds()] == ["desk", "shop", "phone-calls-2"]
    assert s.place("office")["contexts"] == ["desk"]  # taken off the place too
    with pytest.raises(PlaceError) as e:
        s.set_contexts("office", ["phone-calls"], by="x")
    assert e.value.code == "bad_contexts"
    log = [x for x in lines(tmp_path / "places_log.jsonl") if x["action"] == "kinds"]
    assert [(x["change"], x["id"]) for x in log] == [("add", "phone-calls"), ("rename", "desk"),
                                                     ("rename", "phone-calls"), ("add", "phone-calls-2"),
                                                     ("remove", "phone-calls")]
    assert log[1]["old"] == "Computer work" and log[1]["name"] == "Desk work" and log[0]["by"] == "iPhone"


def test_a_place_holds_and_releases_a_loop_by_a_custom_kind():
    kinds = SEED + [CALLS]
    places = [{"name": "office", "contexts": ["phone-calls"]}, "home"]
    away = H.compute(places=places, here=[], watching=True, kinds=kinds)
    there = H.compute(places=places, here=["office"], watching=True, kinds=kinds)
    unknown = H.compute(places=places, here=[], watching=False, kinds=kinds)
    assert away["contexts"] == ["voice", "screen"] and there["contexts"] == ["voice", "screen", "phone-calls"]
    assert unknown["contexts"] == ["voice", "screen", "desk", "shop", "phone-calls"]
    by_id = {"context": "phone-calls"}
    by_name = {"context": "", "context_raw": "Phone calls (the bank)", "context_unknown": True}
    for it in (by_id, by_name):
        assert H.held(it, away["contexts"], kinds)
        assert not H.held(it, there["contexts"], kinds) and not H.held(it, unknown["contexts"], kinds)
    res = {"items": [dict(by_id, ref="A@m/L-1", id="L-1", agent="A", machine="m", line="Q?", sig="1")],
           "excluded": {}, "by_agent": {}, "at": 0}
    H.set_kinds(kinds)  # what the bridge does at each read (signals_of)
    assert L.shape(res, [], {}, 1000.0, contexts=away["contexts"])["items"][0].get("ctx_held") is True
    assert "ctx_held" not in L.shape(res, [], {}, 1000.0, contexts=there["contexts"])["items"][0]


def test_a_removed_kind_is_offered_everywhere():
    """Loops tagged with a kind he removed are untagged: never held, wherever he is."""
    kinds = [k for k in SEED if k["id"] != "shop"]
    assert H.tag_of({"context": "shop"}, kinds) == "" and H.tag_of({"context_raw": "Phone calls"}, kinds) == ""
    assert not H.held({"context": "shop"}, ["voice"], kinds)
    assert not H.held({"context_raw": "Phone calls"}, ["voice"], kinds)
    assert H.held({"context": "desk"}, ["voice"], kinds)
    # the old name table adds only current kinds
    assert H.place_contexts("shop", None, kinds) == ("desk",)
    assert H.compute(places=["shop"], here=["shop"], watching=True, kinds=kinds)["contexts"] == \
        ["voice", "screen", "desk"]


def test_the_bridge_holds_by_his_list_on_the_owner_route(F):  # noqa: F811
    clock = _Clock()
    F.places = ps = PlacesStore(F.cfg, now=clock)
    F.app.state.places = ps
    ps.edit_kinds("add", name="Phone calls", by="test")
    ps.put("office", 40.2, -105.0, by="test")
    ps.set_contexts("office", ["phone-calls"], by="test")
    ps.set_watch("dev-phone", True, "always")
    F.app.state.active_device = {"id": "d", "name": "x", "t": clock.t, "kind": "phone"}
    F.res["items"] = [{"ref": "A@redmac/L-9", "id": "L-9", "agent": "A", "machine": "redmac",
                       "line": "Call the bank?", "sig": "9", "context_raw": "Phone calls", "context_unknown": True}]
    d = F.c.get("/api/loops/owner").json()
    assert d["here"]["contexts"] == ["voice", "screen"] and d["items"][0].get("ctx_held") is True
    ps.event({"device": "dev-phone", "place": "office", "kind": "enter", "at": clock.t - 5})
    d = F.c.get("/api/loops/owner").json()
    assert d["here"]["contexts"] == ["voice", "screen", "phone-calls"] and "ctx_held" not in d["items"][0]
    assert F.c.get("/api/herenow").json()["kinds"] == SEED + [CALLS]
    ps.edit_kinds("remove", "phone-calls", by="test")
    ps.event({"device": "dev-phone", "place": "office", "kind": "exit", "at": clock.t - 1})
    d = F.c.get("/api/loops/owner").json()
    assert "ctx_held" not in d["items"][0]  # removed: offered everywhere


def test_http_the_list_is_read_by_anyone_and_edited_only_by_his_app(client):  # noqa: F811
    c, _m = client
    r = c.get("/api/workkinds").json()
    assert r == {"ok": True, "kinds": SEED, "builtin": ["voice", "screen"]}
    h = _paired(c)
    for kw in ({}, {"headers": h, "json": {"action": "add", "name": "Phone calls", "by": "agent:operator"}}):
        r = c.post("/api/workkinds", **({"json": {"action": "add", "name": "Phone calls"}} | kw))
        assert r.status_code == 403 and r.json()["code"] == "human_only"
    r = c.post("/api/workkinds", headers=h, json={"action": "add", "name": "Phone calls", "by": "dev-1"})
    assert r.status_code == 200 and r.json()["kinds"] == SEED + [CALLS]
    r = c.post("/api/workkinds", headers=h, json={"action": "add", "name": "phone calls"})
    assert r.status_code == 409 and r.json()["code"] == "kind_exists"
    r = c.post("/api/workkinds", headers=h, json={"action": "rename", "id": "shop", "name": "Bench work"})
    assert r.status_code == 200 and r.json()["kinds"][1] == {"id": "shop", "name": "Bench work"}
    assert c.put("/api/places/home", headers=h, json={"lat": 40.0, "lon": -105.0}).status_code == 200
    body = {"contexts": ["desk", "phone-calls"]}
    for r in (c.post("/api/places/home/contexts", json=body),
              c.post("/api/places/home/contexts", headers=h, json=dict(body, by="agent:operator"))):
        assert r.status_code == 403 and r.json()["code"] == "human_only"
    r = c.post("/api/places/home/contexts", headers=h, json=dict(body, by="dev-1"))
    assert r.status_code == 200 and r.json()["contexts"] == ["desk", "phone-calls"]
    r = c.post("/api/places/home/contexts", headers=h, json={"contexts": ["juggling"]})
    assert r.status_code == 400 and r.json()["code"] == "bad_contexts"
    got = c.get("/api/places", headers=h).json()
    assert got["kinds"][2] == CALLS
    assert got["places"][0]["contexts"] == ["desk", "phone-calls"] and got["places"][0]["contexts_said"] is True
    assert c.get("/api/workkinds").json()["kinds"] == got["kinds"]
