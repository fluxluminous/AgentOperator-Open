"""play_sounds, fleet side (L-192, Dec 12, 2026): an agent plays the owner named app sounds by voice.

Sam, Dec 12 (driving), about the round end sound choices: [the owner's words, omitted]


- The tool posts the items with the caller's own session id (the bridge checks he is with it); a call
  that does not come from a known session is refused before the bridge.
- list_only returns the bridge's names with a note on which are the round end choices.
- The CLI takes SOUND=LABEL words.
Neutral names only. Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_playsounds_1212.py -q
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import playsounds as P  # noqa: E402


class MCP:
    def __init__(self):
        self.tools = {}

    def tool(self):
        def deco(fn):
            self.tools[fn.__name__] = fn
            return fn
        return deco


def setup(answer=None):
    calls = []

    def http(method, path, body, timeout):
        calls.append((method, path, body))
        if path.endswith("/names"):
            return {"ok": True, "names": [{"sound": "round_end_a", "setting": "roundEndSound", "value": "a"},
                                          {"sound": "cancel"}]}
        return answer or {"ok": True, "status": "done", "played": [i["sound"] for i in body["items"]]}

    m = MCP()
    P.register(m, http, lambda s: {"session_id": "s-desk", "name": "DeskBot"} if s == "DeskBot" else {})
    return m, calls


THREE = [{"sound": "round_end_a", "label": "Option A"}, {"sound": "round_end_b", "label": "Option B"},
         {"sound": "round_end_c", "label": "Option C"}]


def test_plays_with_the_callers_session():
    m, calls = setup()
    assert set(m.tools) == {"play_sounds"}
    out = json.loads(m.tools["play_sounds"]("DeskBot", THREE))
    assert out["played"] == ["round_end_a", "round_end_b", "round_end_c"]
    method, path, body = calls[-1]
    assert (method, path) == ("POST", "/api/play_sounds")
    assert body == {"items": THREE, "session_id": "s-desk", "by": "agent:DeskBot", "name": "DeskBot", "device": ""}


def test_items_as_json_text_too():
    m, calls = setup()
    json.loads(m.tools["play_sounds"]("DeskBot", json.dumps(THREE[:1])))
    assert calls[-1][2]["items"] == THREE[:1]


def test_unknown_caller_refused_before_the_bridge():
    m, calls = setup()
    out = json.loads(m.tools["play_sounds"]("stranger", THREE))
    assert out["code"] == "not_with_him" and not calls
    out = json.loads(m.tools["play_sounds"]("", THREE))
    assert out["code"] == "bad_args" and not calls


def test_list_mode():
    m, calls = setup()
    out = json.loads(m.tools["play_sounds"]("DeskBot", list_only=True))
    assert [n["sound"] for n in out["names"]] == ["round_end_a", "cancel"] and "roundEndSound" in out["note"]
    assert calls[-1][:2] == ("GET", "/api/play_sounds/names")


def test_bridge_refusal_and_old_bridge_pass_through():
    m, _ = setup({"ok": False, "code": "talking", "message": "He is talking right now"})
    assert json.loads(m.tools["play_sounds"]("DeskBot", THREE))["code"] == "talking"
    m, _ = setup({"ok": False, "code": "http_404", "message": "Not Found"})
    assert json.loads(m.tools["play_sounds"]("DeskBot", THREE))["code"] == "bridge_needs_update"


def test_cli_words(capsys):
    assert P.parse_items(["round_end_a=Option A", "cancel"]) == [{"sound": "round_end_a", "label": "Option A"},
                                                                  {"sound": "cancel", "label": ""}]
    calls = []

    def http(method, path, body, timeout):
        calls.append((method, path, body))
        return {"ok": True, "played": ["round_end_a"]} if body else {"ok": True, "names": [{"sound": "cancel"}]}

    assert P.cmd(["--sender", "DeskBot", "round_end_a=Option A"], http, lambda s: {"session_id": "s-desk"}) == 0
    assert calls[-1][2]["items"] == [{"sound": "round_end_a", "label": "Option A"}]
    assert P.cmd(["--list"], http, lambda s: {}) == 0
    assert "cancel" in capsys.readouterr().out
    assert P.cmd([], http, lambda s: {}) == 2
