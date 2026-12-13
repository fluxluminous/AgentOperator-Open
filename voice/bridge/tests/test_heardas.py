"""Heard-as forms from the names list put back to the written name after transcription
(app/heardas.py, Dec 8, 2026), and the same rule refusing ordinary-word forms at add time
(fleet/namebook.py)."""

import json

import pytest

from app import attention, heardas, wake

from test_phone_stt import no_voice, post_text  # noqa: F401  (pytest fixture)
from test_wake import TARGETS, client  # noqa: F401  (pytest fixture)

NB = attention._load("namebook")
WORDS = frozenset({"dog", "bob", "cat", "check", "invoice", "hello"})

ENTRIES = {
    "tiah": {"name": "Tiah", "kind": "person", "heard_as": ["Taya"]},
    "deskbot": {"name": "DeskBot", "kind": "agent", "heard_as": ["DeskBob", "Desk Bob Jr"]},
    "cutshop": {"name": "CUTSHOP", "kind": "other", "heard_as": ["FABCO PCP"]},
    # stored before the add-time check: never applied
    "spot": {"name": "Spot", "kind": "other", "heard_as": ["dog", "Tiah"]},
}


def fix(text):
    rx, to = heardas.build(ENTRIES, WORDS)
    return heardas.correct(text, "s1", rx, to)


@pytest.mark.parametrize("said,want", [
    ("Taya", "Tiah"),
    ("Tell DeskBob to check the invoice", "Tell DeskBot to check the invoice"),
    ("deskbob, hello", "DeskBot, hello"),
    ("That is Taya's car.", "That is Tiah's car."),
    ("I saw taya and DESKBOB today", "I saw Tiah and DeskBot today"),
    ("Order from FABCO  PCP now", "Order from CUTSHOP now"),
    ("Ask Desk Bob Jr.", "Ask DeskBot."),
    ("The Tayas and Tayaville", "The Tayas and Tayaville"),   # inside a longer word: untouched
    ("my dog and Spot", "my dog and Spot"),                 # an ordinary-word form: never applied
    ("Tiah already right", "Tiah already right"),
])
def test_forms_put_back(said, want):
    assert fix(said)[0] == want


def test_changes_are_reported_and_logged(caplog):
    caplog.set_level("INFO", logger="fleetvoice.wake")
    out, ch = fix("Taya asked DeskBob")
    assert ch == [{"heard": "Taya", "name": "Tiah"}, {"heard": "DeskBob", "name": "DeskBot"}]
    lines = [r.getMessage() for r in caplog.records if "heard-as fix" in r.getMessage()]
    assert lines == ["heard-as fix: Taya -> Tiah session=s1", "heard-as fix: DeskBob -> DeskBot session=s1"]
    assert all("asked" not in x for x in lines)  # never the words


def test_ambiguous_and_name_forms_skipped():
    rx, to = heardas.build(ENTRIES, WORDS)
    assert to == {"taya": "Tiah", "deskbob": "DeskBot", "desk bob jr": "DeskBot", "fabco pcp": "CUTSHOP"}
    # a form stored on two entries picks neither (never a guess)
    two = dict(ENTRIES, spot={"name": "Spot", "kind": "other", "heard_as": ["Taya"]})
    assert "taya" not in heardas.build(two, WORDS)[1]


def test_kill_switch(monkeypatch):
    monkeypatch.setenv("FLEETVOICE_HEARD_AS", "0")
    assert fix("Taya asked DeskBob") == ("Taya asked DeskBob", [])


def test_reads_the_list_once_and_again_on_change(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_FLEET_DIR", str(tmp_path))
    p = tmp_path / "names.json"
    p.write_text(json.dumps({"v": 1, "entries": {"tiah": ENTRIES["tiah"]}}))
    reads = []
    real = attention._json
    monkeypatch.setattr(attention, "_json", lambda path: reads.append(path) or real(path))
    assert heardas.correct("hi Taya")[0] == "hi Tiah"
    assert heardas.correct("bye Taya")[0] == "bye Tiah"
    assert len(reads) == 1
    p.write_text(json.dumps({"v": 1, "entries": {"deskbot": ENTRIES["deskbot"]}}))
    assert heardas.correct("hi Taya DeskBob")[0] == "hi Taya DeskBot"
    assert len(reads) == 2
    p.unlink()
    assert heardas.correct("hi DeskBob")[0] == "hi DeskBob"


def test_wake_matcher_sees_the_words_as_heard(client, no_voice, tmp_path, monkeypatch):  # noqa: F811
    monkeypatch.setenv("FLEETVOICE_FLEET_DIR", str(tmp_path))
    (tmp_path / "names.json").write_text(json.dumps({"v": 1, "entries": {"tiah": ENTRIES["tiah"]}}))
    seen = []
    real = wake.match_wake
    monkeypatch.setattr(wake, "match_wake", lambda text, *a, **kw: seen.append(text) or real(text, *a, **kw))
    meta = {"uid": "u-h1", "session_id": "s9", "mode": "hands-free"}
    r = post_text(client, "Hey FitBot, ask Taya's mom", wake=TARGETS, meta=meta).json()
    # wake matching first, on the words as heard (the matcher also looks at the rest itself)
    assert seen[0] == "Hey FitBot, ask Taya's mom" and not any("Tiah" in x for x in seen)
    assert r["wake"]["id"] == "hb" and r["wake"]["rest"] == "ask Tiah's mom"
    assert r["text"] == "Hey FitBot, ask Tiah's mom"   # what his bubble shows


# --- add-time refusal (fleet/namebook.py) ---

WHO = {"name": "t", "machine": "m", "via": "test"}


def test_add_refuses_ordinary_word_form():
    doc = {}
    r = NB.add(doc, "Spot", "other", WHO, 1.0, heard_as="dog", words=WORDS)
    assert r["refused"] == "bad_heard_as" and "ordinary word" in r["why"] and doc["entries"] == {}
    assert NB.add(doc, "Tiah", "person", WHO, 1.0, heard_as="the")["refused"] == "bad_heard_as"  # COMMON, no list
    assert NB.add(doc, "DeskBot", "agent", WHO, 1.0, heard_as="Hello Bob", words=WORDS)["refused"] == "bad_heard_as"


def test_add_refuses_other_names_and_shared_forms():
    doc = {}
    assert NB.add(doc, "Tiah", "person", WHO, 1.0, heard_as="Taya", words=WORDS)["created"]
    r = NB.add(doc, "Spot", "other", WHO, 1.0, heard_as="Tiah", words=WORDS)
    assert r["refused"] == "bad_heard_as" and "is the name" in r["why"]
    r = NB.add(doc, "Spot", "other", WHO, 1.0, heard_as="taya", words=WORDS)
    assert r["refused"] == "bad_heard_as" and "already a mishearing" in r["why"]
    assert NB.add(doc, "DeskBot", "agent", WHO, 1.0, heard_as="DeskBob", words=WORDS)["created"]


def test_correct_refuses_ordinary_word_form():
    doc = {}
    NB.add(doc, "Tiah", "person", WHO, 1.0, heard_as="Taya", words=WORDS)
    r = NB.correct(doc, "Tiah", "t", 2.0, True, heard_as="Taya, cat", words=WORDS)
    assert r["refused"] == "bad_heard_as" and doc["entries"]["tiah"]["heard_as"] == ["Taya"]
