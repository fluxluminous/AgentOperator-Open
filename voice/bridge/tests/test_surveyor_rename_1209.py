"""OperatorLab shows as "The Surveyor" (L-212, F-129).

Casey, Dec 9, 2026, about 4:52 AM: [the owner's words, omitted]

and [the owner's words, omitted] then: "The Surveyor".

The Mac's name map ({"OperatorLab": "The Surveyor"}) puts the expected name on its registry
entry with title_map; the app shows it at once, the name check renames it in Claude when idle
and never back, and OperatorLab stays one of its names."""
import asyncio

from app import names as names_mod
from app import namecheck
from app import rename as rename_mod
from app.relay import persona_view
from app.sessions import display_names

SID = "00dc4b9a-0000-c30d-9501-9f0c25d01d98"
CWD = "/Users/sam/code/AgentOperator"


def shown(claude, title_map=True, title="The Surveyor"):
    a = {"sessionId": SID, "pid": 1451, "cwd": CWD, "name": claude, "nameSource": "user"}
    reg = {"name": "OperatorLab", "pane": "%1", "cwd": CWD, "title": title}
    if title_map:
        reg["title_map"] = True
    return display_names([a], {SID: "%1"}, {"%1": "OperatorLab"}, [persona_view(SID, reg)])[SID]


def test_the_app_shows_the_surveyor_before_and_after_the_rename():
    d = shown("OperatorLab")
    assert d["name"] == "The Surveyor" and d["source"] == "persona" and d["persona"] == "OperatorLab"
    assert {"The Surveyor", "OperatorLab"} <= set(d["aliases"])  # "Hey OperatorLab" still finds it
    assert d["check"]["expected"] == "The Surveyor" and "OperatorLab" in d["check"]["own"]
    d = shown("The Surveyor")
    assert d["name"] == "The Surveyor" and d["source"] == "claude"
    assert {"The Surveyor", "OperatorLab"} <= set(d["aliases"])


def test_without_the_map_a_persons_own_name_stands():
    # the title came from a rule, not the map: a /rename to its persona name is left alone
    d = shown("OperatorLab", title_map=False)
    assert d["name"] == "OperatorLab" and d["source"] == "claude" and d["check"]["own"] == []
    assert persona_view(SID, {"name": "x", "title_map": "yes"})["title_map"] is False


class Mgr:
    def __init__(self, tmp_path):
        from app.voices import VoiceStore
        self.config_dir = tmp_path
        self.voices = VoiceStore(tmp_path / "voices.json")
        self.machine = "redmac"
        self.personas_path = tmp_path / "personas.json"
        self.rename_results = {}

    def _load_dict(self, path):
        return {}


def check_row(claude):
    d = shown(claude)
    return {"session_id": SID, "live": True, "machine": "redmac", "persona": d["persona"], "cwd": CWD,
            "name": d["name"], "voice": "am_onyx", "name_check": d["check"]}


def test_the_name_check_renames_operatorlab_once_and_never_back(tmp_path, monkeypatch, _no_real_name_reports):
    calls = []

    async def fake_rename(mgr, sid, name, by="", when_idle=False, why=""):
        calls.append((sid, name, by, when_idle))
        return {"queued": True}
    monkeypatch.setattr(rename_mod, "rename", fake_rename)
    mgr = Mgr(tmp_path)

    async def go():
        namecheck.run(mgr, [check_row("OperatorLab")])
        await asyncio.sleep(0)
        mgr._namecheck["tried"].clear()
        namecheck.run(mgr, [check_row("The Surveyor")])  # renamed: "ok", nothing asked
        namecheck.run(mgr, [check_row("the surveyor")])  # case is never fought
        await asyncio.sleep(0)
    asyncio.run(go())
    assert calls == [(SID, "The Surveyor", "name-check", True)]
    assert _no_real_name_reports == []  # no "differs" report about it


# Made-up names (The Gardener, TheGardenist): the public mirror renames the real ones apart.
def test_a_close_name_against_another_session_is_a_warning_not_a_refusal(tmp_path, monkeypatch):
    rows = [{"session_id": SID, "name": "OperatorLab", "persona": "OperatorLab", "machine": "redmac",
             "live": True, "name_source": "claude"},
            {"session_id": "arch", "name": "TheGardenist", "persona": "TheGardenist", "machine": "redmac",
             "live": True, "nicknames": ["Gardenist"]}]
    warns = rename_mod.name_warnings("The Gardener", rows, {}, rows[0])
    assert any(w["against"] == "TheGardenist" and w["kind"] == "session" for w in warns), warns

    class Names:
        @staticmethod
        def load():
            return {}

    class M:
        config_dir = tmp_path
        _last_rows = rows
        names = Names

    async def find(mgr, sid):
        return SID, rows[0], rows

    async def apply(mgr, sid, row, title):
        return "tmux"
    monkeypatch.setattr(rename_mod, "_find", find)
    monkeypatch.setattr(rename_mod, "_apply", apply)
    monkeypatch.setattr(rename_mod, "remote_title_note", lambda *a: None)
    out = asyncio.run(rename_mod.rename(M(), SID, "The Gardener", by="name-check", when_idle=True))
    assert out["renamed"] is True and out["warnings"] and rows[0]["name"] == "The Gardener"
    # nicknames: "Surveyor" and "The Gardener" do not clash with TheGardenist's "Gardenist"
    names = {"persona:redmac:thegardenist": {"label": "TheGardenist", "nicknames": ["Gardenist"]}}
    assert names_mod.conflicts("The Gardener", ["Gardener"], rows, names,
                               "persona:redmac:operatorlab", SID) == []
