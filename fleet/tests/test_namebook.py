"""The names list (Dec 8, 2026): unique names spelled right, for dictation. The owner on Dec 8:
[the owner's words, omitted]
. Fictional names and agents only; every clock
pinned."""
import json
from datetime import datetime

import pytest

import fleet
import namebook as Nb

T = datetime(2026, 12, 8, 14, 0).timestamp()
OPERATOR = {"trust": "verified", "session_id": "OP", "name": "operator", "machine": "alpha"}
ANNA = {"trust": "verified", "session_id": "s1", "name": "AnnaBot", "machine": "alpha"}
BEN = {"trust": "verified", "session_id": "s2", "name": "BenBot", "machine": "alpha"}
KEEPER = {"trust": "verified", "session_id": "s3", "name": "Keeper", "machine": "alpha"}
NOBODY = {"trust": "unverified", "claimed": "AnnaBot", "machine": "alpha"}


@pytest.fixture
def F(tmp_path, monkeypatch):
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {"machine": "alpha", "persona": "operator"})
    monkeypatch.setattr(fleet, "_this_machine", lambda: "alpha")
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: True)
    monkeypatch.setattr(fleet, "_remote", lambda *a, **k: pytest.fail("never ssh"))
    monkeypatch.setattr(fleet, "_sender_is_operator",
                        lambda s, mode="local": (s or {}).get("session_id") == "OP")
    (tmp_path / "knowledge-config.json").write_text(json.dumps({"keepers": ["Keeper"]}))
    return tmp_path


def _log(F):
    p = F / "names.jsonl"
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


def test_add_keeps_exact_spelling_with_provenance(F):
    r = fleet._names_add_local(ANNA, "  Quillon   Vex ", "person", heard_as="Kwill on, Kwillon",
                               note="a friend", now=T)
    assert r["ok"] and r["created"]
    e = fleet._names_read()["entries"]["quillon vex"]
    assert e["name"] == "Quillon Vex" and e["kind"] == "person" and e["note"] == "a friend"
    assert e["heard_as"] == ["Kwill on", "Kwillon"]
    assert e["added_by"]["name"] == "AnnaBot" and e["added_at"] == T
    assert _log(F)[-1] == {"at": T, "event": "added", "name": "Quillon Vex", "by": "AnnaBot",
                           "machine": "alpha"}


def test_duplicates_merge_case_insensitively_keeping_the_first_spelling(F):
    fleet._names_add_local(ANNA, "ZephCo", "product", heard_as="Zeff co", now=T)
    r = fleet._names_add_local(BEN, "zephco", "other", heard_as="Zef co, zeff CO", note="x", now=T + 5)
    assert r["ok"] and r["merged"] and not r["created"]
    ents = fleet._names_read()["entries"]
    assert list(ents) == ["zephco"]
    e = ents["zephco"]
    assert e["name"] == "ZephCo" and e["kind"] == "product" and e["note"] == ""
    assert e["heard_as"] == ["Zeff co", "Zef co"] and e["added_by"]["name"] == "AnnaBot"
    r = fleet._names_add_local(BEN, "ZEPHCO", "product", now=T + 9)
    assert r["ok"] and r["merged"] and _log(F)[-1]["same"] is True


def test_refuses_contact_details_bad_kind_and_unverified(F):
    for bad in ("someone@example.com", "555 123 " + "4567", "https://x.test", ""):
        assert fleet._names_add_local(ANNA, bad, "person", now=T)["refused"] == "bad_name"
    assert fleet._names_add_local(ANNA, "Orla", "friend", now=T)["refused"] == "bad_kind"
    assert fleet._names_add_local(ANNA, "Orla", "person", note="call +1 555 123 " + "4567",
                                  now=T)["refused"] == "bad_note"
    assert fleet._names_add_local(NOBODY, "Orla", "person", now=T)["refused"] == "no_session"
    assert fleet._names_read()["entries"] == {}


def test_remove_and_correct_only_by_adder_keeper_or_operator(F):
    fleet._names_add_local(ANNA, "Brightwater", "place", now=T)
    fleet._names_add_local(ANNA, "Copperfin", "project", now=T)
    fleet._names_add_local(ANNA, "Duskmere", "other", now=T)
    assert fleet._names_remove_local(BEN, "brightwater", now=T)["refused"] == "not_yours"
    assert fleet._names_correct_local(BEN, "Brightwater", spelling="BrightWater", now=T)["refused"] == "not_yours"
    assert fleet._names_remove_local(ANNA, "BRIGHTWATER", now=T) == {"ok": True, "removed": "Brightwater"}
    r = fleet._names_correct_local(KEEPER, "copperfin", spelling="CopperFin", kind="product",
                                   heard_as="Coppur fin", now=T + 1)
    assert r["ok"] and r["changed"] and r["name"]["name"] == "CopperFin" and r["name"]["kind"] == "product"
    assert r["name"]["heard_as"] == ["Coppur fin"]
    assert fleet._names_remove_local(OPERATOR, "Duskmere", now=T)["ok"]
    assert sorted(fleet._names_read()["entries"]) == ["copperfin"]
    assert fleet._names_remove_local(ANNA, "Nowhere", now=T)["refused"] == "not_found"
    assert [x["event"] for x in _log(F)][-3:] == ["removed", "corrected", "removed"]


def test_correct_refuses_a_spelling_already_taken(F):
    fleet._names_add_local(ANNA, "Elmrow", "place", now=T)
    fleet._names_add_local(ANNA, "Fenwick", "place", now=T)
    assert fleet._names_correct_local(ANNA, "Elmrow", spelling="fenwick", now=T)["refused"] == "taken"


def test_list_filters_by_kind_sorted(F):
    fleet._names_add_local(ANNA, "Yarrow", "person", now=T)
    fleet._names_add_local(ANNA, "alder", "person", now=T)
    fleet._names_add_local(ANNA, "GlowCo", "product", now=T)
    r = fleet._names_list_local("person")
    assert r["count"] == 2 and [x["name"] for x in r["names"]] == ["alder", "Yarrow"]
    assert fleet._names_list_local()["count"] == 3


SESSIONS = [
    {"name": "AnnaBot", "name_source": "claude", "machine": "alpha", "nicknames": ["Anna"]},
    {"name": "Garden (Beta Mac)", "name_source": "claude", "machine": "beta", "nicknames": []},
    {"name": "Pixel alpha", "name_source": "persona", "machine": "alpha"},
    {"name": "beta", "name_source": "default", "machine": "beta"},
    {"name": "Scratchy", "name_source": "claude", "scratch": True},
    {"name": "annabot", "name_source": "claude", "machine": "beta"},
]
PLACES = [{"name": "Workshop", "lat": 1, "lon": 2}, {"name": "Cabin"}]


def test_seed_rows_take_agent_names_nicknames_and_places_only():
    rows = Nb.seed_rows(SESSIONS, PLACES)
    assert [(r["name"], r["kind"]) for r in rows] == [
        ("AnnaBot", "agent"), ("Anna", "agent"), ("Garden", "agent"), ("Pixel", "agent"),
        ("Workshop", "place"), ("Cabin", "place")]
    assert rows[1]["note"] == "nickname for AnnaBot"


def test_seeding_twice_changes_nothing(F):
    fleet._names_add_local(BEN, "workshop", "other", now=T)
    r1 = fleet._names_seed_local(SESSIONS, PLACES, now=T + 1)
    assert r1 == {"ok": True, "added": 5, "kept": 1}
    before = (F / "names.json").read_text()
    r2 = fleet._names_seed_local(SESSIONS, PLACES, now=T + 2)
    assert r2 == {"ok": True, "added": 0, "kept": 6}
    assert (F / "names.json").read_text() == before
    e = fleet._names_read()["entries"]
    assert e["workshop"]["name"] == "workshop" and e["workshop"]["added_by"]["name"] == "BenBot"
    assert e["annabot"]["added_by"]["name"] == "fleet (seed)"
    assert e["annabot"]["history"][0]["action"] == "seeded"


def test_dictation_order_agents_first_then_newest_and_cap():
    doc = {}
    who = {"name": "AnnaBot"}
    Nb.add(doc, "OldFriend", "person", who, T)
    Nb.add(doc, "Helper", "agent", who, T - 100)
    Nb.add(doc, "NewPlace", "place", who, T + 50)
    Nb.add(doc, "Bot2", "agent", who, T + 10)
    assert Nb.dictation(list(doc["entries"].values())) == ["Bot2", "Helper", "NewPlace", "OldFriend"]
    for i in range(150):
        Nb.add(doc, f"Name{i:03d}", "person", who, T + 100 + i)
    out = Nb.dictation(list(doc["entries"].values()))
    assert len(out) == Nb.DICTATION_CAP == 100
    assert out[:3] == ["Bot2", "Helper", "Name149"]


def test_heard_as_that_is_ordinary_speech_is_refused(F):
    # Dec 8: heard_as forms are put back to the name after transcription, so a form made of
    # ordinary words ("Quill on") would change ordinary speech: refused, nothing stored.
    r = fleet._names_add_local(ANNA, "Quillon Vex", "person", heard_as="Quill on", now=T)
    assert r["ok"] is False and r["refused"] == "bad_heard_as" and "ordinary word" in r["why"]
    assert fleet._names_read()["entries"] == {}
