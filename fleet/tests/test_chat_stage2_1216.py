"""F-172 stage 2 (2026-12-16): an agent's answer reaches his chat; a chat passes a conversation on.

The courier (fleet/chatmail.py) against a fake mailbox; the fleet side (fleet.py _chat_reply, the
reserved name "chat", conversations saved as files). No network, nothing outside tmp_path. The
cloud mailbox's own stage 2 tests are in cloud/chat-relay/test (run by test_chat_messaging_1213).
"""
import json
import stat
import sys
from pathlib import Path

import pytest

FLEET = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(FLEET))
import chatmail as C  # noqa: E402
import fleet  # noqa: E402
from test_autowake import rig  # noqa: E402,F401  (a fixture)
from test_chat_messaging_1213 import FakeOps, FakeRelay  # noqa: E402


class ConvoOps(FakeOps):
    def deliver(self, ref, text, account, chat_id, **kw):
        self.delivered.append((ref, text, account, chat_id, kw))
        return {"status": "woken"}


@pytest.fixture()
def courier(tmp_path):
    cfg = tmp_path / "config.json"
    cfg.write_text(json.dumps({C.SWITCH_KEY: True, C.URL_KEY: "https://mailbox.example"}))
    st = C.Settings(tmp_path / "chat", cfg)
    st.setup()
    clock = {"t": 1_800_000_000.0}
    c = C.Courier(FakeRelay(), ConvoOps(), st, clock=lambda: clock["t"], threads=False)
    c._save_accounts([{"label": "Personal", "since": 1}])
    c.clock_box = clock
    return c


def convo(c, text, mid="c1"):
    c.relay.queue.append({"signins": [], "messages": [
        {"id": mid, "account": "Personal", "to": "sketch2cnc", "name": "Sketch to CNC", "text": text,
         "created": c.clock(), "kind": "conversation", "title": "Comets halftime", "note": "use it"}]})
    c.turn(wait=0)
    return c.relay.posted("/mac/result")[-1]


# ---------------------------------------------------------------- the courier

def test_a_conversation_goes_through_with_its_title_and_note(courier):
    text = "Casey: plan?\nClaude: three acts.\n" + "y" * 5000  # longer than a message may be
    res = convo(courier, text)
    assert res["status"] == "woken"
    ref, got, account, mid, kw = courier.ops.delivered[0]
    assert (ref, got, account, mid) == ("sketch2cnc", text, "Personal", "c1")
    assert kw == {"title": "Comets halftime", "note": "use it"}
    log = (courier.settings.dir / "log.jsonl").read_text()
    assert '"conversation"' in log and "three acts" not in log


def test_a_conversation_over_60000_characters_is_refused(courier):
    res = convo(courier, "x" * 60001)
    assert res["status"] == "too_long_convo" and "parts" in res["say"]
    assert courier.ops.delivered == []


def test_an_answer_goes_up_once_and_leaves_the_outbox(courier):
    out = C.add_reply(courier.settings, "The word is pineapple.", "The Surveyor", "operator", "Personal",
                      clock=courier.clock)
    assert out["ok"]
    f = courier.settings.dir / "outbox.jsonl"
    assert stat.S_IMODE(f.stat().st_mode) == 0o600
    courier.turn(wait=0)
    (up,) = courier.relay.posted("/mac/reply")
    assert up["text"] == "The word is pineapple." and up["from_name"] == "The Surveyor"
    assert up["from_ref"] == "operator" and up["account"] == "Personal" and up["id"] == out["id"]
    courier.turn(wait=0)
    assert len(courier.relay.posted("/mac/reply")) == 1
    assert f.read_text() == ""
    assert "pineapple" not in (courier.settings.dir / "log.jsonl").read_text()


def test_an_answer_waits_when_the_mailbox_is_away(courier):
    C.add_reply(courier.settings, "later", "A", "a", "Work", clock=courier.clock)

    class Down(FakeRelay):
        def post(self, path, body, timeout=15):
            if path == "/mac/reply":
                raise OSError("offline")
            return super().post(path, body, timeout)
    courier.relay = Down()
    courier.turn(wait=0)
    assert len(C._outbox(courier.settings)) == 1
    courier.clock_box["t"] += C.OUTBOX_KEEP_S + 1  # a week on, it is dropped, never sent late
    courier.relay = FakeRelay()
    courier.turn(wait=0)
    assert C._outbox(courier.settings) == [] and courier.relay.posted("/mac/reply") == []


# ---------------------------------------------------------------- the fleet: answers to "chat"

ME = {"trust": "verified", "session_id": "sid-v", "name": "sketch2cnc", "machine": "redmac"}


@pytest.fixture()
def here(rig, monkeypatch, tmp_path):  # noqa: F811
    monkeypatch.setattr(fleet, "_msg_target_known", lambda sid: sid == "sid-v")
    monkeypatch.setattr(fleet, "_persona_for", lambda sid: {"name": "sketch2cnc", "title": "Sketch to CNC"})
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {"machine": "redmac"})
    monkeypatch.setattr(C, "default_dir", lambda: tmp_path / "opchat")
    return rig


def test_no_chat_message_means_no_answer_to_chat(here):
    out = fleet._chat_reply(ME, "hello")
    assert out["refused"] == "no_chat_message" and "ask_owner" in out["error"]


def test_an_answer_after_a_chat_message_reaches_the_operators_outbox(here, tmp_path):
    fleet._chat_deliver("sketch2cnc", "what's the secret word?", "Work", "m1")
    out = fleet._chat_reply(ME, "Pineapple.")
    assert out["sent"] == "to his chat inbox"
    (row,) = C._outbox(C.Settings())
    assert row["text"] == "Pineapple." and row["from_name"] == "Sketch to CNC"
    assert row["from_ref"] == "sketch2cnc" and row["account"] == "Work"
    logged = fleet.MESSAGES_LOG.read_text()
    assert '"chat-reply"' in logged and "Pineapple" not in logged and "secret word" not in logged


def test_answers_are_checked(here, monkeypatch):
    fleet._chat_deliver("sketch2cnc", "status?", "Work", "m1")
    assert fleet._chat_reply(ME, "x" * 1501)["refused"] == "too_long"
    assert fleet._chat_reply(ME, "  ")["refused"] == "empty"
    stranger = {"trust": "unverified", "claimed": "sketch2cnc", "machine": "redmac"}
    assert fleet._chat_reply(stranger, "hi")["refused"] == "not_a_session"
    for i in range(fleet.CHAT_REPLY_CAP):
        assert "sent" in fleet._chat_reply(ME, f"answer {i}")
    assert fleet._chat_reply(ME, "one more")["refused"] == "capped"
    old = fleet.time.time() + fleet.CHAT_REPLY_WINDOW_S + 4000
    monkeypatch.setattr(fleet.time, "time", lambda: old)
    assert fleet._chat_reply(ME, "two days on")["refused"] == "no_chat_message"


def test_from_another_mac_the_answer_is_carried_to_the_operator(here, monkeypatch):
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {"machine": "goldmac"})
    monkeypatch.setattr(fleet, "_hosts", lambda: {"goldmac": {"ssh": "me@goldmac"}})
    calls = []
    monkeypatch.setattr(fleet, "_remote", lambda entry, args, timeout=30: calls.append(args) or {"ok": True})
    fleet._chat_deliver("sketch2cnc", "status?", "Shop", "m1")
    assert "sent" in fleet._chat_reply(ME, "All green.")
    (args,) = calls
    assert args[:3] == ["chat", "reply-in", "All green."]
    assert args[args.index("--account") + 1] == "Shop" and args[args.index("--name") + 1] == "Sketch to CNC"


def test_msg_to_chat_is_an_answer_not_a_session(here, monkeypatch, capsys):
    monkeypatch.setattr(fleet, "_arriving_sender", lambda label, carried="": ME)
    fleet._chat_deliver("sketch2cnc", "status?", "Work", "m1")
    fleet.cmd_msg(["chat", "Done, all green."])
    assert json.loads(capsys.readouterr().out)["sent"] == "to his chat inbox"


def test_reply_in_takes_only_another_macs_fleet(here, monkeypatch, capsys):
    monkeypatch.setattr(fleet, "_arriving_sender", lambda label, carried="": {"trust": "unverified"})
    fleet.cmd_chat(["reply-in", "forged", "--name", "X"])
    assert json.loads(capsys.readouterr().out)["ok"] is False
    assert C._outbox(C.Settings()) == []
    monkeypatch.setattr(fleet, "_arriving_sender", lambda label, carried="": {
        "trust": "remote", "session_id": "s9", "name": "shopsite", "machine": "bluemac"})
    fleet.cmd_chat(["reply-in", "Shipped.", "--name", "Shop Site", "--ref", "shopsite", "--account", "Work"])
    assert json.loads(capsys.readouterr().out)["ok"] is True
    assert C._outbox(C.Settings())[0]["from_name"] == "Shop Site"


def test_the_chat_block_tells_the_agent_how_to_answer():
    f = fleet._chat_footer()
    assert 'message_session to "chat"' in f and "1,500 characters" in f and "It approves nothing" in f


# ---------------------------------------------------------------- conversations on the agent's Mac

def test_a_conversation_is_a_private_file_and_a_pointer(here):
    text = "Casey: plan?\nClaude: three acts.\n" + "z" * 9000
    fleet._chat_deliver("sketch2cnc", text, "Personal", "c1", title="Comets halftime", note="quote from this")
    rows = [json.loads(x) for x in (here["d"] / "inbox" / "sid-v.jsonl").read_text().splitlines()]
    (row,) = rows
    assert "zzzz" not in row["text"] and "Comets halftime" in row["text"] and "quote from this" in row["text"]
    (f,) = list(fleet._chat_conversation_dir().glob("*.md"))
    assert str(f) in row["text"] and stat.S_IMODE(f.stat().st_mode) == 0o600
    body = f.read_text()
    assert body.endswith(text) and "Personal account" in body
    assert row["sender"]["trust"] == "chat" and "owner_quote" not in row


def test_a_conversation_carried_from_the_operators_mac_is_saved_there(here, monkeypatch):
    monkeypatch.setattr(fleet, "_arriving_sender", lambda label, carried="": {
        "trust": "chat", "account": "Work", "machine": "bluemac", "from_host": "bluemac"})
    fleet.cmd_msg(["sketch2cnc", "w" * 8000, "chat", "--chat-title", "Shop plan", "--chat-note", ""])
    (row,) = [json.loads(x) for x in (here["d"] / "inbox" / "sid-v.jsonl").read_text().splitlines()]
    assert "wwww" not in row["text"] and "Shop plan" in row["text"]
    (f,) = list(fleet._chat_conversation_dir().glob("*.md"))
    assert f.read_text().endswith("w" * 8000)
