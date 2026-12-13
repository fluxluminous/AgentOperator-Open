"""Review of the mirror name scrub (2026-12-12): the refusal routes its handoff listed as proven
by reading only. With the owner configured (here "Casey"), each text is exactly the old wording
with that name in it, so on a fleet whose owner is set nothing he or his agents read changes.
"""
import json
import os
import subprocess
from pathlib import Path

import pytest

import consult
import fleet
import repos

FLEET = Path(__file__).resolve().parents[1]


@pytest.fixture()
def casey(monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    return "Casey"


# ---------------------------------------------------------------- consult: the six refusals

@pytest.fixture()
def cenv(tmp_path, monkeypatch, casey):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path / "fleet")
    monkeypatch.setattr(fleet, "_find_bin",
                        lambda name: str(bin_dir / name) if (bin_dir / name).exists() else "")
    monkeypatch.setattr(fleet, "_this_machine", lambda: "testmac")
    for prov in ("codex", "gemini"):
        auth = tmp_path / f"{prov}-auth.json"
        auth.write_text("{}")
        monkeypatch.setitem(consult.PROVIDERS[prov], "auth_files", [str(auth)])
    exe = bin_dir / "codex"
    exe.write_text("#!/bin/sh\nexit 0\n")
    exe.chmod(0o755)
    cfg = {"consult": {"codex": True}}
    monkeypatch.setattr(fleet, "_fleet_config", lambda: cfg)
    proj = tmp_path / "proj"
    (proj / ".git").mkdir(parents=True)
    caller = {"caller": "sketch2cnc", "session": "sess-1", "project": str(proj)}
    return {"dir": tmp_path, "cfg": cfg, "caller": caller, "bin": bin_dir}


def _consult(e, provider="codex", **kw):
    return fleet._consult(provider, "Is this right?", caller=e["caller"], **kw)


def test_consult_off_and_missing_name_the_owner(cenv):
    r = _consult(cenv, "gemini")
    assert r["code"] == "off"
    hint = " " + consult.PROVIDERS["gemini"]["refusal_note"] if consult.PROVIDERS["gemini"].get("refusal_note") else ""
    assert r["error"] == ("gemini consults are off on testmac until Casey turns them on "
                          "(fleet/config.json \"consult\": {\"gemini\": true}); no gemini call "
                          "was made." + hint)
    cenv["cfg"]["consult"]["gemini"] = True
    r = _consult(cenv, "gemini")
    assert r["code"] == "missing"
    assert r["error"] == (f"gemini is not installed on testmac: Casey installs it once with "
                          f"`{consult.PROVIDERS['gemini']['install']}`; no call was made.")


def test_consult_upload_refusals_name_the_owner(cenv, tmp_path):
    up = tmp_path / "voice" / "uploads"
    up.mkdir(parents=True)
    gone = str(up / "gone.png")
    r = _consult(cenv, context_paths=[gone])
    assert r["code"] == "remote_upload"
    assert r["error"] == (f"{gone} is a file Casey sent in the voice app; it is stored on the Mac that "
                          "runs the voice app, not on testmac, and consult cannot fetch it from another "
                          "Mac yet. No call was made.")
    other = up / "other.png"
    other.write_bytes(b"x")
    r = _consult(cenv, context_paths=[str(other)])
    assert r["code"] == "not_yours"
    assert r["error"] == (f"{other} is not a file Casey sent to you in the voice app; you may pass on "
                          "only files he sent to your own session.")
    mine = up / "mine.png"
    mine.write_bytes(b"x")
    (tmp_path / "fleet").mkdir(exist_ok=True)
    (tmp_path / "fleet" / consult.SENDS_NAME).write_text(
        json.dumps({"session": "sess-1", "path": str(mine)}) + "\n")
    cenv["cfg"]["consult"]["write"] = True
    r = _consult(cenv, context_paths=[str(mine)], mode="write")
    assert r["code"] == "upload_write"
    assert r["error"] == f"{mine} is a file Casey sent you; it goes only to read-mode consults."


def test_consult_no_key_names_the_owner(cenv, monkeypatch):
    share = cenv["bin"] / "secureShare"
    share.write_text("#!/bin/sh\nexit 1\n")
    share.chmod(0o755)
    gem = cenv["bin"] / "gemini"
    gem.write_text("#!/bin/sh\nexit 0\n")
    gem.chmod(0o755)
    cenv["cfg"]["consult"].update({"gemini": True, "keys": {"gemini": "MISSING_NAME"}})
    r = _consult(cenv, "gemini")
    assert r["code"] == "no_key"
    assert r["error"] == ("secureShare has no MISSING_NAME on testmac: Casey stores it once by running "
                          "`secureShare MISSING_NAME` himself.")


# ---------------------------------------------------------------- repos: outside_project

def test_repos_outside_project_names_the_owner(tmp_path, casey):
    proj = tmp_path / "proj"
    proj.mkdir()
    other = tmp_path / "other"
    other.mkdir()
    r = repos.create("thing", directory=str(other), caller={"session": "s", "persona": "p", "project": str(proj)},
                     pol={"default": {"create": "on", "public": "off"}}, runner=lambda *a, **k: None)
    assert r["reason"] == "outside_project", r
    assert r["why"] == (f"{os.path.realpath(other)} is outside your own project folder ({proj}). Fleet sessions "
                        "work only in their own repo; Casey must say yes to anything else.")


# ---------------------------------------------------------------- install.sh: the grants line

def _grants_line(env: dict) -> str:
    src = (FLEET / "install.sh").read_text()
    lines = [x for x in src.splitlines() if x.startswith(("FH_OWNER=", "FH_GRANTS="))]
    assert len(lines) == 2, lines
    script = f'FLEET_DIR={str(FLEET)!r}\n' + "\n".join(lines) + '\nprintf %s "$FH_GRANTS"\n'
    return subprocess.run(["bash", "-c", script], capture_output=True, text=True, env=env, timeout=30).stdout


def test_install_grants_line_names_the_owner(tmp_path):
    env = dict(os.environ, FLEET_OWNER_NAME="Casey")
    assert _grants_line(env) == ("Casey turns on FleetBun in System Settings > Privacy & Security, under "
                                 "'Screen & System Audio Recording' and under 'Accessibility'")


# ---------------------------------------------------------------- apptools: refusal routes

@pytest.fixture()
def app_tools(tmp_path, casey):
    fastmcp = pytest.importorskip("mcp.server.fastmcp")
    import apptools
    answers = {}

    def http(method, path, body=None, timeout=30, headers=None):
        key = (method, path.split("?")[0])
        v = answers.get(key, {})
        return v(body) if callable(v) else v

    def words(sender, quote):
        return {"status": "confirmed", "quote": quote, "said_at": 1000.0, "whole_text": quote,
                "session_id": "sid-1"}

    mcp = fastmcp.FastMCP("t")
    apptools.register(mcp, http, lambda: "testmac", tmp_path / "app-actions.jsonl",
                      owner_check=lambda s, q: {"status": "not_found", "why": "not_found"},
                      is_operator=lambda s: False, owner_words_check=words, clock=lambda: 1005.0)
    t = {x.name: x.fn for x in mcp._tool_manager.list_tools()}
    return t, answers


def _j(s):
    return json.loads(s)


def test_apptools_update_receipts_and_needs_you_name_the_owner(app_tools):
    t, answers = app_tools
    r = _j(t["update_now"](sender="SproutBot", owner_quote="go"))
    assert r["code"] == "needs_owner_yes"
    assert r["message"] == ("Update now goes only on Casey's word: pass owner_quote with his exact words "
                            "from the last 30 minutes, said through the voice app. Not released: not_found.")
    answers[("GET", "/api/settings")] = {"scopes": {"global": {}}}
    r = _j(t["session_receipts"](session="x"))
    assert r["message"] == ("Casey has turned off telling agents what he has seen or heard "
                            "(app setting shareSeenStateWithAgents).")
    r = _j(t["open_needs_you"](session="x", sender="SproutBot"))
    assert r["message"] == "Only the operator session may open a Needs you card on Casey's phone."


def test_apptools_place_note_refusals_name_the_owner(app_tools):
    t, answers = app_tools
    save = lambda **kw: _j(t["save_place_note"](sender="SproutBot", **kw))  # noqa: E731
    assert save(place="", note="n", owner_words="w")["message"] == (
        "Not saved: no place name. Ask Casey what to call this place, then call again with his words that name it.")
    assert save(place="shop", note="n")["message"] == (
        "Not saved: pass owner_words, Casey's exact words in this conversation asking you to save this place or "
        "its note.")
    path = ("POST", "/api/places/shop/note/said")
    answers[path] = {"ok": False, "code": "no_fix", "message": "the phone is closed."}
    assert save(place="shop", note="n", owner_words="save it")["message"] == (
        "Not saved: this is a new place and the iPhone gave no fresh position (the phone is closed). Nothing was "
        "guessed. Ask Casey to open Agent Operator on the iPhone, in front, with Places on in Settings, then try "
        "again.")
    answers[path] = {"ok": False, "code": "conflict", "note": "old"}
    assert save(place="shop", note="n", owner_words="save it")["message"] == (
        "Nothing saved: this place already has a note. Tell Casey there is already a note, read it to him in one "
        "sentence, and ask whether to replace it, add to it, or leave it. Then call again with mode replace or "
        "append and his answer as owner_words; if he says leave it, do nothing.")
    answers[path] = {"ok": False, "code": "not_on_record"}
    assert save(place="shop", note="n", owner_words="save it")["message"] == (
        "Not saved: the voice app has no record of Casey sending you those words. Pass his own words from this "
        "conversation.")


def test_apptools_button_refusals_name_the_owner(app_tools):
    t, answers = app_tools
    answers[("GET", "/api/settings")] = {"schema": {"buttonMap": {"actions": [{"id": "talk", "label": "Talk", "locked": "yes"}]}},
                                         "scopes": {}}
    answers[("GET", "/api/devices")] = {"devices": []}
    r = _j(t["app_buttons"](device="dev-abc"))
    assert r["message"] == ("No Bluetooth button on this phone yet: Casey adds one himself in the app "
                            "(Bluetooth lab > Use as my button); its buttons show here once the app has seen it.")
    r = _j(t["set_button_action"](button="ptt", slot="press", action="talk", sender="SproutBot", device="dev-abc"))
    assert r["code"] == "no_button"
    assert r["message"] == ("No Bluetooth button on this phone yet: Casey adds one himself in the app "
                            "(Bluetooth lab > Use as my button).")


# ---------------------------------------------------------------- the handoff block keeps his name

def test_handoff_block_is_not_rewritten_without_an_owner_name(tmp_path, monkeypatch):
    import handoff
    folder = tmp_path / "agent"
    folder.mkdir()
    named = handoff.block("Casey")
    (folder / "CLAUDE.md").write_text("# Agent\n\n" + named)
    monkeypatch.setattr(fleet, "_owner_name", lambda: "")
    fleet._ensure_handoff_detail(str(folder))
    assert named in (folder / "CLAUDE.md").read_text()
    monkeypatch.setattr(fleet, "_owner_name", lambda: "Casey")
    fleet._ensure_handoff_detail(str(folder))  # with a name: the current block, as before the scrub
    assert handoff.RULE_BLOCK in (folder / "CLAUDE.md").read_text()
