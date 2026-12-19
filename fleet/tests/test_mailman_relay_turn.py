"""Item 17 (Dec 16): The Mailman's turns that only bring other agents' requests are relay turns:
RELAY_TAG leads the delivered context, so the voice bridge never presents them to him. Its own
alerts, his words, the operator's messages and a mixed inbox stay normal (fail toward speaking)."""

import io
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402

MAIL = "11111111-2222-3333-4444-555555555555"
AGENT = {"session_id": "aaaaaaaa-0000-0000-0000-000000000001", "trust": "verified", "name": "CoinBot",
         "machine": "goldmac"}


@pytest.fixture()
def fl(tmp_path, monkeypatch):
    d = tmp_path / "fleet"
    (d / "inbox").mkdir(parents=True)
    for name, path in {"FLEET_DIR": d, "STATUS_LOG": d / "status.jsonl", "INBOX_DIR": d / "inbox",
                       "PERSONAS": d / "personas.json", "POLICY": d / "policy.json",
                       "LINEAGE": d / "lineage.json", "FLEET_CONFIG": tmp_path / "config.json"}.items():
        monkeypatch.setattr(fleet, name, path)
    monkeypatch.setattr(fleet, "MAILMAN_PERSONAS", {"postbot"})  # the product names no agent itself
    monkeypatch.setattr(fleet, "_sender_is_operator", lambda who, mode="local": who.get("name") == "operator")
    (d / "personas.json").write_text(json.dumps({MAIL: {"name": "PostBot", "title": "The Mailman"},
                                                 "other-sid": {"name": "CoinBot"}}))
    return fleet


def _deliver(fl, monkeypatch, sid, msgs, answer=False):
    with (fl.INBOX_DIR / f"{sid}.jsonl").open("w") as f:
        for i, (who, text) in enumerate(msgs):
            f.write(json.dumps({"ts": 1_800_000_000 + i, "sender": who, "text": text}) + "\n")
    out = io.StringIO()
    monkeypatch.setattr(sys, "stdout", out)
    fl._deliver_inbox(sid, answer=answer)
    return json.loads(out.getvalue())["hookSpecificOutput"]["additionalContext"]


def test_agent_requests_to_the_mailman_are_a_relay_turn(fl, monkeypatch):
    ctx = _deliver(fl, monkeypatch, MAIL, [(AGENT, "Please send this reply to Dana."), (AGENT, "And this one.")])
    assert ctx.startswith(fl.RELAY_TAG + " ") and "message_session" in ctx


@pytest.mark.parametrize("who", [
    {"session_id": "", "trust": "unverified", "name": "someone"},  # not a verified agent
    {"session_id": "op-sid", "trust": "verified", "name": "operator"},  # the operator may carry his ask
])
def test_mixed_or_unverified_inbox_stays_normal(fl, monkeypatch, who):
    ctx = _deliver(fl, monkeypatch, MAIL, [(AGENT, "Send this."), (who, "Something else.")])
    assert fl.RELAY_TAG not in ctx


def test_only_the_mailman_and_never_over_an_answer_hop(fl, monkeypatch):
    assert fl.RELAY_TAG not in _deliver(fl, monkeypatch, "other-sid", [(AGENT, "FYI.")])
    ctx = _deliver(fl, monkeypatch, MAIL, [(AGENT, "Here is your answer.")], answer=True)
    assert ctx.startswith(fl.ANSWER_TAG) and fl.RELAY_TAG not in ctx
