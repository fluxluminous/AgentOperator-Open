"""Session mute vs the nagger's timed mute (Dec 18, 2026). fleet.py defined cmd_mute twice; the
later one (the nagger's `mute <name> [hours]`) won, so `fleet.py mute ZESTFX on` run on bluemac over
ssh crashed on float("on") and the caller said "no agent named 'ZESTFX' on any Mac". Now:
cmd_mute is the session mute and hands one word or a number of hours to cmd_nag_mute; a remote
failure reports its real reason; and no top-level function of fleet.py is defined twice.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_mute_crash_1218.py -q
"""
import ast
import collections
import io
import json
import time
from contextlib import redirect_stdout
from pathlib import Path

import pytest

import fleet

WHO = {"name": "OperatorLab", "trust": "verified"}


@pytest.fixture()
def fx(monkeypatch, tmp_path):
    here = {"sid-dev": {"name": "OperatorLab"}}
    there = {"sid-flex": {"name": "ZESTFX", "kind": "codebase", "project": "The Examiner"},
             "sid-core": {"name": "RETRO_CORE", "kind": "codebase", "project": "The Examiner"},
             "sid-aud": {"name": "The Examiner"}}
    mac = {"now": "goldmac"}
    reg = lambda: here if mac["now"] == "goldmac" else there  # noqa: E731
    monkeypatch.setattr(fleet, "_personas", reg)
    monkeypatch.setattr(fleet, "_edit_personas", lambda mutate: mutate(reg()))
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "SESSION_MUTE_LOG", tmp_path / "mute.jsonl")
    monkeypatch.setattr(fleet, "NAG_MUTES", tmp_path / "nag-mutes.json")
    monkeypatch.setattr(fleet, "_this_machine", lambda: mac["now"])
    monkeypatch.setattr(fleet, "_hosts", lambda: {"bluemac": {"ssh": "bluemac@bluemac"},
                                                  "goldmac": {"ssh": "goldmac@goldmac"}})
    monkeypatch.setattr(fleet, "_safe_owner_name", lambda: "Casey")
    calls = []

    def fake_remote(entry, args, timeout=30, cached=True):
        """bluemac running `fleet.py <args>` over ssh: its stdout JSON, or (non-zero exit) the
        output handed back as "error", as _remote_dial does."""
        calls.append(list(args))
        assert args[0] == "mute"
        mac["now"] = "bluemac"
        out = io.StringIO()
        code = 0
        try:
            with redirect_stdout(out):
                monkeypatch.setattr(fleet, "_arriving_sender",
                                    lambda s, carried: dict(json.loads(carried), over_ssh=True))
                fleet.cmd_mute(list(args[1:]))
        except SystemExit as e:
            code = e.code or 0
        finally:
            mac["now"] = "goldmac"
        if code:
            return {"error": out.getvalue().strip()[-300:]}
        return json.loads(out.getvalue())

    monkeypatch.setattr(fleet, "_remote", fake_remote)
    return {"there": there, "calls": calls, "mac": mac}


def test_session_mute_of_an_agent_on_another_mac(fx):
    for name in ("ZESTFX", "RETRO_CORE"):
        r = fleet._session_mute_set(name, True, WHO, "bluemac")
        assert r["ok"] and r["muted"] is True and r["machine"] == "bluemac", r
        assert r["leader"] == "The Examiner"
    assert fx["there"]["sid-flex"]["muted"] is True and fx["there"]["sid-core"]["muted"] is True
    assert "muted" not in fx["there"]["sid-aud"]
    assert fx["calls"][0][:3] == ["mute", "ZESTFX", "on"] and "--from-json" in fx["calls"][0]
    fx["mac"]["now"] = "bluemac"
    out = io.StringIO()
    with redirect_stdout(out):
        fleet.cmd_mute([])
    listed = json.loads(out.getvalue())
    assert {m["agent"]: m.get("leader") for m in listed["muted"]} == {
        "ZESTFX": "The Examiner", "RETRO_CORE": "The Examiner"}


def test_a_missing_agent_is_still_no_agent_named(fx):
    r = fleet._session_mute_set("Nobody", True, WHO)
    assert not r["ok"] and r["why"] == "no agent named 'Nobody' on any Mac"


def test_a_remote_crash_reports_the_real_error(fx, monkeypatch):
    monkeypatch.setattr(fleet, "_remote", lambda e, a, t=30, cached=True: {"error": (
        'Traceback (most recent call last):\n  File "fleet.py", line 27279, in cmd_mute\n'
        "ValueError: could not convert string to float: 'on'")})
    r = fleet._session_mute_set("ZESTFX", True, WHO, "bluemac")
    assert not r["ok"] and "no agent named" not in r["why"]
    assert "ValueError: could not convert string to float" in r["why"] and "bluemac" in r["why"]


def test_the_nag_timed_mute_still_works(fx):
    for argv in (["sid-dev", "2"], ["sid-dev"]):
        with redirect_stdout(io.StringIO()) as out:
            fleet.cmd_mute(argv)
        assert out.getvalue().startswith("muted sid-dev")
    mutes = json.loads(fleet.NAG_MUTES.read_text())
    assert mutes["sid-dev"] == "forever"
    with redirect_stdout(io.StringIO()):
        fleet.cmd_nag_mute(["sid-dev", "1.5"])
    until = json.loads(fleet.NAG_MUTES.read_text())["sid-dev"]
    assert abs(until - (time.time() + 1.5 * 3600)) < 60
    with redirect_stdout(io.StringIO()):
        fleet.cmd_nag_unmute(["sid-dev"])
    assert "sid-dev" not in json.loads(fleet.NAG_MUTES.read_text())
    assert "muted" not in fleet._personas()["sid-dev"]


def test_the_cli_verbs_reach_both():
    src = (Path(fleet.__file__)).read_text()
    assert 'elif mode == "nag-mute":\n        cmd_nag_mute(' in src
    assert 'elif mode in ("unmute", "nag-unmute"):\n        cmd_nag_unmute(' in src
    assert src.count('elif mode == "mute":') == 1


def test_no_function_of_fleet_py_is_defined_twice():
    tree = ast.parse(Path(fleet.__file__).read_text())
    seen = collections.defaultdict(list)
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            seen[node.name].append(node.lineno)
    twice = {k: v for k, v in seen.items() if len(v) > 1}
    assert not twice, f"defined more than once (the later one silently wins): {twice}"
