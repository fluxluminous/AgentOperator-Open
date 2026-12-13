"""Web-to-bridge contract checks (integration pass, 2026-11-08)."""

import asyncio
import os

from claude_agent_sdk import ResultMessage, StreamEvent

from app.sessions import BridgeSession, SessionManager
from app.voices import VoiceStore

from test_sessions import client  # noqa: F401  (fixture)


def test_create_expands_tilde_and_returns_id_up_front(client, tmp_path, monkeypatch):  # noqa: F811
    c, m = client
    monkeypatch.setenv("HOME", str(tmp_path))
    r = c.post("/api/sessions", json={"cwd": "~/scratch/tilde-test", "name": "t"})
    assert r.status_code == 201
    body = r.json()
    assert body["cwd"] == os.path.realpath(tmp_path / "scratch" / "tilde-test")
    assert os.path.isdir(body["cwd"])
    assert body["session_id"] and body["attachable"] is True
    assert m.meta[body["session_id"]]["pending"] is True


def _ev(event):
    return StreamEvent(uuid="u", session_id="s", event=event)


class FakeClient:
    def __init__(self, msgs):
        self.msgs = msgs

    async def receive_messages(self):
        for msg in self.msgs:
            yield msg


def test_turn_id_on_every_turn_event(tmp_path):
    async def run():
        m = SessionManager(VoiceStore(tmp_path / "v.json"), tmp_path / "cfg",
                           scratch_root=tmp_path / "scratch")
        q = m.subscribe("s")
        s = BridgeSession(m, "s", str(tmp_path), new=False, name=None)
        s._begin_turn("t1")
        msgs = [
            _ev({"type": "content_block_start", "index": 0, "content_block": {"type": "text"}}),
            _ev({"type": "content_block_delta", "index": 0,
                 "delta": {"type": "text_delta", "text": "Blue is calm. "}}),
            _ev({"type": "content_block_delta", "index": 0,
                 "delta": {"type": "text_delta", "text": "Sky is blue."}}),
            _ev({"type": "content_block_stop", "index": 0}),
            _ev({"type": "content_block_start", "index": 1,
                 "content_block": {"type": "tool_use", "name": "Read"}}),
            ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False,
                          num_turns=1, session_id="s"),
        ]
        await s._read_loop(FakeClient(msgs))
        out = []
        while not q.empty():
            out.append(q.get_nowait())
        return out

    events = asyncio.run(run())
    types = [e["type"] for e in events]
    assert types[0] == "turn_start" and types[-1] == "turn_end"
    assert [e["text"] for e in events if e["type"] == "sentence"] == ["Blue is calm.", "Sky is blue."]
    assert "tool" in types and "delta" in types
    assert all(e.get("turn_id") == "t1" for e in events)
