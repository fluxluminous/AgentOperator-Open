"""play_sound, fleet side (L-299, Dec 16, 2026): any agent plays one named sound, no label, on an event of
its own (first use: The Mailman plays message_sent once per confirmed send).

- The tool posts {sound, by, event_id} to /api/play_sound, with the caller's session id when known; a
  caller outside any session (a daemon) still may.
- The CLI: fleet.py play-sounds --cue SOUND --sender NAME --event ID.
Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_playsound_1216.py -q
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import playsounds as P  # noqa: E402
from test_playsounds_1212 import setup  # noqa: E402


def test_tool_posts_one_sound_with_event_id():
    m, calls = setup(answer={"ok": True, "status": "playing", "sound": "message_sent"})
    out = json.loads(m.tools["play_sound"]("DeskBot", "message_sent", event_id="msg-7"))
    assert out["ok"] and out["status"] == "playing"
    method, path, body = calls[-1]
    assert (method, path) == ("POST", "/api/play_sound")
    assert body == {"sound": "message_sent", "by": "DeskBot", "event_id": "msg-7", "session_id": "s-desk",
                    "name": "DeskBot", "device": ""}


def test_daemon_outside_a_session_may_call_and_blank_sender_is_refused():
    m, calls = setup(answer={"ok": True, "status": "playing"})
    out = json.loads(m.tools["play_sound"]("The Mailman", "message_sent"))
    assert out["ok"] and calls[-1][2]["by"] == "The Mailman" and calls[-1][2]["session_id"] == ""
    n = len(calls)
    out = json.loads(m.tools["play_sound"]("", "message_sent"))
    assert out["code"] == "bad_args" and len(calls) == n


def test_old_bridge_and_refusals_pass_through():
    m, _ = setup(answer={"ok": False, "code": "http_404"})
    assert json.loads(m.tools["play_sound"]("DeskBot", "message_sent"))["code"] == "bridge_needs_update"
    m, _ = setup(answer={"ok": False, "code": "too_soon", "message": "x"})
    assert json.loads(m.tools["play_sound"]("DeskBot", "message_sent"))["code"] == "too_soon"


def test_cli_cue(capsys):
    calls = []

    def http(method, path, body, timeout):
        calls.append((path, body))
        return {"ok": True, "status": "playing"}

    rc = P.cmd(["--cue", "message_sent", "--sender", "The Mailman", "--event", "abc"], http, lambda s: {})
    assert rc == 0 and calls == [("/api/play_sound", {"sound": "message_sent", "by": "The Mailman", "event_id": "abc",
                                                       "session_id": "", "name": "The Mailman", "device": ""})]
    assert json.loads(capsys.readouterr().out)["ok"]
