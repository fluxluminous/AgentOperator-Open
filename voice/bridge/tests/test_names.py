"""Session names (app/names.py): the name is Claude's real name per session kind, nicknames
are optional extra spoken addresses; storage and migration, uniqueness across Macs, the wake
matcher answering to nicknames, and the similarity warnings."""

import json
import logging
import re
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import main
from app import names as N
from app import remote as remote_mod
from app.wake import match_wake, near_wake
from test_relay import FakeTmux, make_mgr

# One Mac's probe output (the same shape as test_remote.PROBE_OUT): a persona session with an
# auto name, a session Claude named, and a background one.
PROBE_OUT = "\n".join([
    "@@AGENTS",
    json.dumps([
        {"pid": 1830, "cwd": "/Users/kim/code/HouseKit", "kind": "interactive", "startedAt": 5,
         "sessionId": "r-home", "name": "housekit-3f", "status": "idle"},
        {"pid": 2429, "cwd": "/Users/kim/code/tide", "kind": "interactive", "startedAt": 4,
         "sessionId": "r-tide", "name": "Tide OS", "status": "idle"},
        {"cwd": "/Users/kim", "kind": "background", "sessionId": "r-bg", "name": "bg", "state": "blocked"},
    ]),
    "",
    "@@PANES",
    "900\t%3\t0\tHouseKit",
    "901\t%4\t1\tzsh",
    "@@PS",
    "1830 900", "900 1", "2429 77", "77 1",
    "@@PERSONAS",
    json.dumps({"r-home": {"name": "housekit", "pane": "%3", "cwd": "/Users/kim/code/HouseKit"}}),
    "@@HOME",
    "/Users/kim",
])

FIX = json.loads((Path(__file__).parent / "fixtures" / "name_pairs.json").read_text())
WEB = Path(__file__).resolve().parents[2] / "web"


@pytest.mark.parametrize("a,b,why", FIX["pairs"])
def test_pairs(a, b, why):
    assert N.compare(a, b) == why
    assert N.compare(b, a) == why


@pytest.mark.parametrize("word,key", FIX["keys"].items())
def test_keys(word, key):
    assert N.phon_key(word) == key


@pytest.mark.parametrize("name,kind,against", FIX["words"])
def test_word_warnings(name, kind, against):
    w = N.warnings(name, [], [], {}, "k")
    if kind is None:
        assert w == []
    else:
        assert any(x["kind"] == kind and x["against"] == against for x in w), w


def test_word_lists_match_the_page():
    js = (WEB / "names.js").read_text()
    for var in ("COMMAND_WORDS", "COMMON_WORDS"):
        line = re.search(rf"^export const {var} = (\[.*\]);$", js, re.M)
        assert line, f"web/names.js: {var} must stay one line of JSON"
        assert json.loads(line.group(1)) == getattr(N, var)


def test_clean_nicknames():
    assert N.clean_nicknames(["  fit  bot ", "Fit-Bot", "Doc", "x", "a", "b c d", "e f g", "h i j", "k l m", "n o p"], "Doc") == \
        ["fit bot", "b c d", "e f g", "h i j", "k l m"]
    assert N.clean_name("  Doc   Brown ") == "Doc Brown" and N.clean_name("   ") is None


def test_store_and_apply_keep_the_real_name(tmp_path):
    st = N.NamesStore(tmp_path / "n.json")
    st.put("persona:redmac:fitbot", ["Doc", "dock", "doc bot"], by="dev-1", label="FitBot")
    rows = [{"session_id": "s1", "name": "FitBot", "persona": "fitbot", "machine": "redmac",
             "aliases": ["FitBot", "fitbot"], "live": True},
            {"session_id": "s2", "name": "SproutBot", "machine": "redmac", "live": True}]
    N.apply(rows, N.NamesStore(tmp_path / "n.json").load())  # survives a restart: read from disk
    r = rows[0]
    assert r["name"] == "FitBot" and r["persona"] == "fitbot"  # the real name, untouched
    assert r["nicknames"] == ["Doc", "dock", "doc bot"] == r["alternates"]
    assert {"FitBot", "fitbot", "Doc", "dock", "doc bot"} <= set(r["aliases"])
    assert rows[1]["name"] == "SproutBot" and rows[1]["nicknames"] == [] and rows[1]["name_key"] == "sid:s2"
    st.put("persona:redmac:fitbot", [])  # no nicknames: the entry goes
    assert st.load() == {}


def test_migration_keeps_every_spoken_name(tmp_path):
    """An old entry's custom spoken name becomes a nickname, its alternates stay nicknames; a
    custom name equal to the real name drops out (it is the name). The file is rewritten."""
    f = tmp_path / "session_names.json"
    f.write_text(json.dumps({"names": {
        "persona:redmac:fitbot": {"name": "Doc", "alternates": ["dock", "doc bot", "Docky"], "label": "FitBot"},
        "sid:s2": {"name": None, "alternates": ["sprout bought"], "label": "SproutBot"},
        "sid:s3": {"name": "Tide OS", "alternates": [], "label": "Tide"}}}))
    names = N.NamesStore(f).load()
    assert names["persona:redmac:fitbot"]["nicknames"] == ["Doc", "dock", "doc bot", "Docky"]
    assert names["sid:s2"]["nicknames"] == ["sprout bought"]
    on_disk = json.loads(f.read_text())["names"]
    assert all("name" not in e and "alternates" not in e for e in on_disk.values())
    assert on_disk["persona:redmac:fitbot"]["label"] == "FitBot"
    rows = [{"session_id": "s1", "name": "FitBot", "persona": "fitbot", "machine": "redmac", "live": True},
            {"session_id": "s3", "name": "Tide OS", "live": True}]
    N.apply(rows, names)
    assert rows[0]["name"] == "FitBot" and rows[0]["nicknames"][0] == "Doc"
    assert rows[1]["name"] == "Tide OS" and rows[1]["nicknames"] == []  # same as the real name


def test_sid_nicknames_follow_a_clear():
    names = {"sid:old": {"nicknames": ["Scratchy"]}}
    rows = [{"session_id": "new", "name": "voice test", "live": True}]
    N.apply(rows, names, {"old": "new"})
    assert rows[0]["name"] == "voice test" and rows[0]["nicknames"] == ["Scratchy"]
    assert rows[0]["name_key"] == "sid:old"


def test_matcher_uses_real_name_and_nicknames():
    rows = [{"session_id": "s1", "name": "FitBot", "persona": "fitbot", "machine": "m",
             "aliases": ["FitBot"], "live": True}]
    N.apply(rows, {"persona:m:fitbot": {"nicknames": ["Juniper", "Juno Purr"]}})
    t = [{"id": r["session_id"], "names": [r["name"], *r["aliases"]], "label": r["name"]} for r in rows]
    for said in ("Hey Juniper, how am I", "Hey juno purr, how am I", "Quietly Juniper, log tea",
                 "Silently juno purr, log it", "Hey FitBot, still you"):
        m = match_wake(said, t, aliases={})
        assert m and m["id"] == "s1", said
    assert near_wake("hey junipr", t, aliases={})["candidates"][0]["id"] == "s1"


def test_prefix_resolution():
    """"Operator" and "OperatorLab": the full longer name wins, a bare "Operator" goes to
    Operator; that is why a prefix pair is warned about (a misheard ending goes short)."""
    t = [{"id": "a", "names": ["Operator"]}, {"id": "b", "names": ["OperatorLab"]}]
    assert match_wake("Hey operator lab, run it", t, aliases={})["id"] == "b"
    assert match_wake("Hey operator, run it", t, aliases={})["id"] == "a"
    assert match_wake("Hey operator death, run it", t, aliases={})["id"] == "a"


async def _mgr(tmp_path):
    jsonl = tmp_path / "t.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, lambda p: [], delay=0.01))
    m.hosts_loader = lambda: {"graymac": "graymac"}

    async def prober(machine, target):
        return remote_mod.parse_probe(machine, PROBE_OUT)
    m.prober = prober
    return m


async def test_real_name_per_session_kind(tmp_path):
    """Live sessions, any Mac: Claude's own session name when a human set it there (it follows
    a /rename on the next list with no restart); a fleet persona with only Claude's auto name
    keeps its persona name. "name_source" says which. A closed session: its /rename title. A
    bridge-created one: its creation name until Claude has it."""
    from app.sessions import merge_roster
    voices = lambda sid, cwd=None: {"voice": "af_heart", "speed": 1.0}  # noqa: E731
    m = await _mgr(tmp_path)
    rows = {r["session_id"]: r for r in await m.roster()}
    # A persona whose name in Claude is the auto one: the persona name, as before nicknames.
    assert rows["r-home"]["name"] == "HouseKit" and rows["r-home"]["persona"] == "housekit"
    assert rows["r-home"]["name_source"] == "persona"
    assert "housekit-3f" in rows["r-home"]["aliases"]
    assert (rows["r-tide"]["name"], rows["r-tide"]["name_source"]) == ("Tide OS", "claude")
    # He runs /rename in it: Claude's name wins on the next list. The probe's @@NAMESRC
    # (nameSource "user") makes that hold even for a name that looks like an auto one.
    for new in ("Home Base", "housekit-3f"):
        renamed = PROBE_OUT.replace('"name": "housekit-3f"', f'"name": "{new}"').replace(
            "@@PANES", '@@NAMESRC\n/Users/kim/.claude/sessions/1830.json:"nameSource":"user"\n@@PANES')
        assert "@@NAMESRC" in renamed

        async def prober(machine, target, out=renamed):
            return remote_mod.parse_probe(machine, out)
        m.prober = prober
        m.remote_cache.clear()
        rows = {r["session_id"]: r for r in await m.roster()}
        assert (rows["r-home"]["name"], rows["r-home"]["name_source"]) == (new, "claude")
    closed = merge_roster([], [{"session_id": "c1", "custom_title": "Ledger", "cwd": "/h/x"}], {}, voices, set(),
                          meta={"c1": {"name": "old name", "cwd": "/h/x", "created": 1}})
    assert closed[0]["name"] == "Ledger" and closed[0]["name_source"] == "claude"
    pending = merge_roster([], [{"session_id": "c2", "custom_title": None, "cwd": "/h/y"}], {}, voices, set(),
                           meta={"c2": {"name": "Fresh", "cwd": "/h/y", "created": 1, "pending": True}})
    assert pending[0]["name"] == "Fresh" and pending[0]["name_source"] == "default"


async def test_nicknames_across_machines(tmp_path, caplog):
    m = await _mgr(tmp_path)
    rows = await m.roster()
    local = next(r for r in rows if r["machine"] != "graymac" and r["live"])
    with caplog.at_level(logging.INFO):
        out = await m.set_nicknames("r-home", ["Jarvis", "jar viss", "Jar Vis", "service"], by="dev-abc")
    assert out["name"] == "HouseKit" and out["name_source"] == "persona" and out["nicknames"] == ["Jarvis", "jar viss", "service"]
    assert out["name_key"] == "persona:graymac:housekit"
    assert "dev-abc" in caplog.text and "'Jarvis'" in caplog.text
    m.remote_cache.clear()
    after = {r["session_id"]: r for r in await m.roster()}
    h = after["r-home"]
    assert h["name"] == "HouseKit" and h["name_source"] == "persona" and "Jarvis" in h["aliases"] and h["pane"] == "%3"
    assert h["persona"] == "housekit" and h["cwd"] == "/Users/kim/code/HouseKit"  # identifiers untouched
    assert m.remote_index["r-home"]["pane"] == "%3"
    # Unique across Macs: the local session cannot take the remote one's nicknames.
    for taken in ("jarvis", "Jar-Viss"):
        with pytest.raises(Exception) as e:
            await m.set_nicknames(local["session_id"], [taken])
        assert getattr(e.value, "extra", {}).get("status_override") == 409
    # Another session's real name as a nickname: a warning, not a refusal.
    ok = await m.set_nicknames(local["session_id"], ["Tide OS"])
    assert any(w["why"] == "same" and w["against"] == "Tide OS" for w in ok["warnings"])
    # A Mac that is offline still holds its nicknames (the store, not only the rows).
    m.hosts_loader = lambda: {}
    m.remote_cache.clear()
    await m.roster()
    with pytest.raises(Exception):
        await m.set_nicknames(local["session_id"], ["Jarvis"])
    ok = await m.set_nicknames(local["session_id"], ["Jarvas"])
    assert any(w["kind"] == "session" and w["against"] == "Jarvis" for w in ok["warnings"])
    # No nicknames: the entry goes.
    await m.set_nicknames(local["session_id"], [])
    assert all(not k.startswith("sid:" + local["session_id"]) for k in m.names.load())


async def test_nickname_endpoint(tmp_path):
    m = await _mgr(tmp_path)
    await m.roster()
    main.app.state.mgr = m
    try:
        c = TestClient(main.app)
        r = c.put("/api/sessions/r-home/name", json={"nicknames": ["Halo", "hey low"], "device": "dev-x"})
        assert r.status_code == 200, r.text
        assert r.json()["name"] == "HouseKit" and r.json()["nicknames"] == ["Halo", "hey low"]
        r = c.post("/api/sessions/r-tide/name/check", json={"nicknames": ["Hallo"]})
        body = r.json()
        assert body["conflicts"] == [] and any(w["against"] == "Halo" for w in body["warnings"])
        r = c.put("/api/sessions/r-tide/name", json={"nicknames": ["halo"]})
        assert r.status_code == 409 and "HouseKit" in r.json()["detail"]
        assert c.put("/api/sessions/r-tide/name", json={"nicknames": ["x!"]}).status_code == 400
        assert c.put("/api/sessions/nope/name", json={"nicknames": ["Zed"]}).status_code == 404
        # An older page: its spoken name (not the real one) and alternates become nicknames.
        r = c.put("/api/sessions/r-tide/name", json={"name": "Tidey", "alternates": ["tide ee"]})
        assert r.status_code == 200 and r.json()["name"] == "Tide OS"
        assert r.json()["nicknames"] == ["Tidey", "tide ee"]
    finally:
        del main.app.state.mgr
