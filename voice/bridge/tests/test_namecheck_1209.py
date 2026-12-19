"""The name check (app/namecheck.py) and the voice that follows an agent (VoiceStore.follow).

That night copies made
by Claude's account menu came back titled with the fleet's nudge plus "(Branch)", on the
default voice."""
import asyncio
import json
from pathlib import Path

from app import names as names_mod
from app import namecheck
from app import rename as rename_mod
from app.sessions import display_names
from app.voices import VoiceStore

NUDGE = "[fleet] You have 1 unread fleet inbox message; they arrive with this prompt. (Branch)"


def shown(name, source="user", title="Sketch2CNC", persona="sketch2cnc", sid="new", reg_sid="new"):
    a = {"sessionId": sid, "pid": 5, "cwd": "/h/code/Sketch-to-CNC", "name": name, "nameSource": source}
    pl = [{"session_id": reg_sid, "name": persona, "pane": None, "cwd": "/h/code/Sketch-to-CNC",
           "title": title, "replaces": "old"}]
    return display_names([a], {}, {}, pl)[sid]


def test_the_app_shows_the_expected_name_never_the_garbled_one():
    d = shown(NUDGE)
    assert d["name"] == "Sketch2CNC" and d["source"] == "persona"
    assert d["check"] == {"expected": "Sketch2CNC", "claude": NUDGE, "source": "user", "own": [], "replaces": "old"}
    assert "Sketch2CNC" in d["aliases"] and NUDGE not in d["aliases"]
    assert shown("sketch2cnc-4f", source="derived")["name"] == "Sketch2CNC"   # Claude's auto name
    assert shown("Vector Maker")["name"] == "Vector Maker"                    # a person's name stands
    assert shown(NUDGE, reg_sid="elsewhere")["check"] is None                 # not its own session


# ---- the voice follows the agent

def store(tmp_path):
    return VoiceStore(tmp_path / "voices.json")


def test_a_copy_to_a_new_id_keeps_its_voice_and_the_old_id_stays(tmp_path):
    v = store(tmp_path)
    v.set("old", "bm_lewis", 1.5, cwd="/d/CoinProjects", greeting="Profit here")
    assert v.follow("old", "/d/CoinProjects", "goldmac", "coinbot") is None  # remembered
    # the copy runs in another folder name (or its folder's entry is gone): the agent's record
    out = v.follow("new", "/d/Profit2", "goldmac", "CoinBot")
    assert out["voice"] == "bm_lewis" and out["from"] == "old"
    assert v.get("new", "/d/Profit2") == {"voice": "bm_lewis", "speed": 1.5, "greeting": "Profit here"}
    data = json.loads((tmp_path / "voices.json").read_text())
    assert data["new"]["carried_from"] == "old" and "old" in data
    assert data["agent:goldmac:coinbot"]["ids"][:2] == ["new", "old"]
    assert v.follow("new", "/d/Profit2", "goldmac", "CoinBot") is None  # once


def test_a_move_to_another_mac_keeps_its_voice(tmp_path):
    v = store(tmp_path)
    v.set("s1", "bm_george", 1.5, cwd="/Users/alex/code/2DBot")
    v.follow("s1", "/Users/alex/code/2DBot", "bluemac", "2DBot")
    out = v.follow("s2", "/Users/lee/code/2DBot", "goldmac", "2DBot", moved_from="bluemac")
    assert out["voice"] == "bm_george" and v.get("s2", "/Users/lee/code/2DBot")["voice"] == "bm_george"
    # before any agent record existed: the folder it left
    w = VoiceStore(tmp_path / "w.json")
    w.set("a", "am_puck", 1.5, cwd="/Users/sam/code/TempBot")
    out = w.follow("b", "/Users/lee/code/TempBot", "goldmac", "TempBot", moved_from="redmac",
                   old_cwd="/Users/sam/code/TempBot")
    assert out["voice"] == "am_puck"


def test_no_two_agents_share_a_voice(tmp_path):
    v = store(tmp_path)
    v.set("old", "bm_lewis", 1.5, cwd="/d/P")
    v.follow("old", "/d/P", "goldmac", "coinbot")
    out = v.follow("new", "/d/Q", "goldmac", "coinbot", taken={"bm_lewis"})
    assert out["conflict"] == "bm_lewis" and "voice" not in out
    assert v.get("new", "/d/Q")["voice"] == v.defaults["voice"] and v.get("new", "/d/Q")["speed"] == 1.5


def test_nicknames_follow_a_copy_by_persona_and_mac():
    rows = [{"session_id": "new", "name": "CoinBot", "persona": "coinbot", "machine": "goldmac"}]
    names_mod.apply(rows, {"persona:goldmac:coinbot": {"nicknames": ["Profit"]}})
    assert rows[0]["nicknames"] == ["Profit"]


# ---- the check itself

class Mgr:
    def __init__(self, tmp_path):
        self.config_dir = tmp_path
        self.voices = VoiceStore(tmp_path / "voices.json")
        self.machine = "redmac"
        self.personas_path = tmp_path / "personas.json"
        self.rename_results = {}

    def _load_dict(self, path):
        try:
            return json.loads(Path(path).read_text())
        except OSError:
            return {}


def row(claude=NUDGE, source="user", expected="Sketch2CNC", sid="new", persona="sketch2cnc", **kw):
    return {"session_id": sid, "live": True, "machine": "goldmac", "persona": persona, "cwd": "/d/Sketch-to-CNC",
            "name": expected, "voice": "af_heart",
            "name_check": {"expected": expected, "claude": claude, "source": source, "replaces": None}, **kw}


def test_a_garbled_title_is_renamed_when_idle_once_and_logged(tmp_path, monkeypatch, _no_real_name_reports):
    calls = []

    async def fake_rename(mgr, sid, name, by="", when_idle=False, why=""):
        calls.append((sid, name, by, when_idle, why))
        return {"queued": True}
    monkeypatch.setattr(rename_mod, "rename", fake_rename)
    mgr = Mgr(tmp_path)

    async def go():
        rows = [row()]
        namecheck.run(mgr, rows)
        await asyncio.sleep(0)
        assert rows[0]["expected_name"] == "Sketch2CNC" and "name_check" not in rows[0]
        namecheck.run(mgr, [row()])  # the next roster pass: not asked again within RETRY_S
        await asyncio.sleep(0)
    asyncio.run(go())
    assert len(calls) == 1
    sid, name, by, idle, why = calls[0]
    assert (sid, name, by, idle) == ("new", "Sketch2CNC", "name-check", True) and "fleet's own typed message" in why
    assert _no_real_name_reports == []


def test_a_name_a_person_may_have_chosen_is_reported_quietly_once(tmp_path, monkeypatch, _no_real_name_reports):
    async def never(*a, **kw):
        raise AssertionError("never renamed")
    monkeypatch.setattr(rename_mod, "rename", never)
    mgr = Mgr(tmp_path)

    async def go():
        for _ in range(2):
            namecheck.run(mgr, [row(claude="ZestFX redmac", expected="ZestFX", persona="ZestFX-Discord")])
            await asyncio.sleep(0)
    asyncio.run(go())
    assert len(_no_real_name_reports) == 1 and "ZestFX redmac" in _no_real_name_reports[0]
    assert _no_real_name_reports[0].startswith("[name check]")


def test_a_refused_rename_goes_to_operatorlab_not_his_phone(tmp_path, monkeypatch, _no_real_name_reports):
    async def refuse(mgr, sid, name, **kw):
        raise rename_mod.RenameError("It runs outside tmux.", "not_reachable")
    monkeypatch.setattr(rename_mod, "rename", refuse)

    async def go():
        namecheck.run(Mgr(tmp_path), [row()])
        await asyncio.sleep(0.05)
    asyncio.run(go())
    assert len(_no_real_name_reports) == 1 and "outside tmux" in _no_real_name_reports[0]
    assert namecheck.REPORT_TO == "OperatorLab"


def test_the_check_carries_the_voice_and_logs_it(tmp_path, monkeypatch):
    async def fake_rename(*a, **kw):
        return {}
    monkeypatch.setattr(rename_mod, "rename", fake_rename)
    mgr = Mgr(tmp_path)
    mgr.voices.set("old", "my:sketch-maker", 1.5, cwd="/Users/sam/code/Sketch-to-CNC")
    r = row(claude="Sketch2CNC", moved_from="redmac")
    r["name_check"]["moved_from_cwd"] = "/Users/sam/code/Sketch-to-CNC"

    async def go():
        namecheck.run(mgr, [r])
    asyncio.run(go())
    assert r["voice"] == "my:sketch-maker" and r["speed"] == 1.5
    log = [json.loads(x) for x in (tmp_path / "session_actions.jsonl").read_text().splitlines()]
    assert log[-1]["action"] == "voice_follow" and log[-1]["by"] == "name-check" and log[-1]["reason"]


def test_a_name_check_rename_that_gave_up_is_not_shown_on_his_row():
    class M:
        meta, rename_queue = {}, {}
        rename_results = {"a": {"name": "X", "outcome": "expired", "at": __import__("time").time(), "by": "name-check"},
                          "b": {"name": "Y", "outcome": "expired", "at": __import__("time").time(), "by": "iPhone"}}
    rows = rename_mod.annotate(M(), [{"session_id": "a"}, {"session_id": "b"}])
    assert "rename_failed" not in rows[0] and "rename_failed" in rows[1]


# ---- a differing name is reported once per distinct mismatch (the owner, 2026-12-14)

def _differs(mgr, claude="D&D Beyond filtering and sorting", expected="Dicebot", sid="s1"):
    async def go():
        namecheck.run(mgr, [row(claude=claude, expected=expected, sid=sid, persona="Dicebot")])
        await asyncio.sleep(0)
    asyncio.run(go())


def _never_renamed(monkeypatch):
    async def never(*a, **kw):
        raise AssertionError("never renamed")
    monkeypatch.setattr(rename_mod, "rename", never)


def test_a_differing_name_is_not_reported_again_for_a_week_even_after_a_restart(
        tmp_path, monkeypatch, _no_real_name_reports):
    _never_renamed(monkeypatch)
    now = [1_000_000.0]
    monkeypatch.setattr(namecheck.time, "time", lambda: now[0])
    _differs(Mgr(tmp_path))
    assert len(_no_real_name_reports) == 1 and "Dicebot" in _no_real_name_reports[0]
    assert namecheck.SHARED_STATE.exists()
    for hours in (2, 25, 24 * 6):  # same day, next day, six days on; each a fresh bridge (restart)
        now[0] = 1_000_000.0 + hours * 3600
        _differs(Mgr(tmp_path))
    assert len(_no_real_name_reports) == 1
    now[0] = 1_000_000.0 + 7 * 24 * 3600 + 1  # a week on: once more
    _differs(Mgr(tmp_path))
    assert len(_no_real_name_reports) == 2


def test_a_changed_mismatch_is_reported_at_once(tmp_path, monkeypatch, _no_real_name_reports):
    _never_renamed(monkeypatch)
    mgr = Mgr(tmp_path)
    _differs(mgr)
    _differs(mgr, claude="DND filters")          # its Claude name changed
    _differs(mgr, claude="DND filters", expected="Dicebot2")  # its expected name changed
    _differs(mgr, claude="DND filters", expected="Dicebot2", sid="s2")  # another session
    _differs(mgr, claude="DND filters", expected="Dicebot2", sid="s2")  # the same again: quiet
    assert len(_no_real_name_reports) == 4


def test_two_bridges_on_one_mac_share_what_was_reported(tmp_path, monkeypatch, _no_real_name_reports):
    _never_renamed(monkeypatch)
    a, b = Mgr(tmp_path / "a"), Mgr(tmp_path / "b")
    _differs(a)
    _differs(b)
    assert len(_no_real_name_reports) == 1


def test_a_case_sent_under_the_older_daily_key_is_not_sent_again(tmp_path, monkeypatch, _no_real_name_reports):
    _never_renamed(monkeypatch)
    import time as _t
    old = {"reported": {"differs:goldmac:s1:D&D Beyond filtering and sorting": _t.time() - 3 * 3600}}
    (tmp_path / namecheck.STATE_FILE).write_text(json.dumps(old))
    _differs(Mgr(tmp_path))
    assert _no_real_name_reports == []
