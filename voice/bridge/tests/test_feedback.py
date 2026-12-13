"""Feedback notes (feedback.py, Dec 7, 2026): a hold on the agent's name in the header opens a box;
his words go to the session in the setting feedbackSession as HIS OWN MESSAGE (Dec 7 evening:
[the owner's words, omitted]
): through the bridge's ordinary send path (SessionManager.send), kept first in
config/feedback.jsonl, with the app's context as an agent-only block after his words. Nothing
asserts trust: the ordinary ledger entry and his turn in the transcript are the record. Off (409)
while the setting is empty."""
import json
import os
import stat
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import delivery as D
from app import feedback as F
from app import settings as S
from app.sessions import Unavailable

ROSTER = [{"session_id": "hb-1", "name": "FitBot", "live": True},
          {"session_id": "old-od", "name": "OperatorLab", "live": False},
          {"session_id": "od-1", "name": "OperatorLab", "nicknames": ["dev"], "mode": "relay"}]


class Mgr:
    def __init__(self, d: Path):
        self.config_dir = d
        self.machine = "redmac"
        self.delivery = D.DeliveryLedger(d / "delivery.json")
        self.sends, self.events, self.fail = [], [], None

    async def send(self, sid, text, utterance_id=None, message_id=None, brief=False, said_at=None):
        if self.fail:
            raise self.fail
        self.sends.append({"sid": sid, "text": text, "message_id": message_id, "said_at": said_at})
        self.delivery.add(sid, "t-" + str(len(self.sends)), text, message_id)
        return "t-" + str(len(self.sends))

    def resolve(self, sid):
        return sid

    def broadcast(self, sid, ev):
        self.events.append((sid, ev))

    async def roster(self):
        return ROSTER


@pytest.fixture
def T(tmp_path):
    app = FastAPI()
    app.include_router(F.router)
    m = app.state.mgr = Mgr(tmp_path)
    return SimpleNamespace(m=m, c=TestClient(app), path=tmp_path / "feedback.jsonl",
                           store=lambda: S.SettingsStore(tmp_path / "settings.json"))


def body(**kw):
    b = {"words": "The round moved me while it was still talking.", "at": 1796700000000,
         "session": {"id": "11111111-aaaa-4bbb-8ccc-000000000001", "name": "FitBot", "machine": "redmac"},
         "device": {"id": "dev-abc", "name": "iPhone", "kind": "iphone"}, "build": "abc123",
         "round": {"on": True, "stop": "FitBot", "loop": "L-12", "by": "rapid"},
         "items": [{"kind": "his message", "text": "Log my swim"}, {"kind": "reply", "text": "Logged."}],
         "clip": {"state": "paused", "text": "Logged a 30 minute swim.", "at_s": 1.4},
         "log": {"from": 1796699940000, "to": 1796700000000, "events": [{"t": 1, "ev": "barge-pause"}]},
         "view": {"status": "Paused", "mic": "Hold to talk."},
         "to": {"name": "OperatorLab", "session_id": "99999999-0000", "machine": "redmac"}}
    b.update(kw)
    return b


def put(o, v):
    o.store().put("global", {"feedbackSession": v}, by="test")


def test_setting_is_empty_by_default_and_then_the_hold_does_nothing(T):
    assert S.SCHEMA["feedbackSession"]["default"] == ""
    r = T.c.post("/api/feedback", json=body())
    assert r.status_code == 409 and r.json() == {"ok": False, "sent": False, "why": "off"}
    assert T.m.sends == [] and not T.path.exists()


def test_a_note_goes_into_the_recipient_as_his_own_message(T):
    put(T, "OperatorLab")
    r = T.c.post("/api/feedback", json=body()).json()
    assert r["ok"] and r["sent"] and r["to"] == "OperatorLab" and r["id"].startswith("fb-")
    [s] = T.m.sends
    assert s["sid"] == "99999999-0000" and s["message_id"] == r["id"] and s["said_at"] == 1796700000000
    text = s["text"]
    first, second = text.split("\n")[:2]
    assert first == "[feedback on FitBot] The round moved me while it was still talking."
    assert second.startswith("(Feedback context " + r["id"] + f": automatic, for you only, not {F.owner_name()}'s words")
    assert "[quiet]" not in text and "not waiting for an answer" not in text  # reply kinds as for any message
    for part in ("session 11111111 on redmac", "iPhone (iphone, dev-abc), web build abc123",
                 "Lightning round: on; stop FitBot, loop L-12, by rapid",
                 'Voice: paused: "Logged a 30 minute swim." at 1.4 s', 'his message: "Log my swim"',
                 'reply: "Logged."', '{"t":1,"ev":"barge-pause"}', "logs/client.log, device dev-abc"):
        assert part in text.split("(Feedback context", 1)[1], part
    # one event: his bubble in a page showing that session; nothing spoken, nothing switched
    assert T.m.events == [("99999999-0000", {"type": "user_message", "text": text, "source": None,
                                             "ts": T.m.events[0][1]["ts"]})]


def test_it_is_an_ordinary_ledger_entry_never_a_note_record(T):
    put(T, "OperatorLab")
    fid = T.c.post("/api/feedback", json=body()).json()["id"]
    items = json.loads((T.path.parent / "delivery.json").read_text())["items"]
    [e] = items
    assert e["id"] == fid and not e.get("kind") and e["sid"] == "99999999-0000"
    assert e["owner_digest"] == D.text_digest(T.m.sends[0]["text"])  # the fleet's _bridge_sent record


def test_kept_first_in_feedback_jsonl_mode_600_with_its_outcome(T):
    put(T, "OperatorLab")
    fid = T.c.post("/api/feedback", json=body()).json()["id"]
    a, b = [json.loads(x) for x in T.path.read_text().splitlines()]
    assert a["id"] == b["id"] == fid and a["words"].startswith("The round moved me")
    assert a["to"] == "OperatorLab" and a["sid"] == "99999999-0000" and a["session"]["name"] == "FitBot"
    assert b["outcome"] == "sent" and b["chars"] > 100
    assert stat.S_IMODE(os.stat(T.path).st_mode) == 0o600


def test_a_failed_send_is_kept_and_said(T):
    put(T, "OperatorLab")
    T.m.fail = Unavailable("bridge updating, send again in a moment", updating=True)
    r = T.c.post("/api/feedback", json=body()).json()
    assert r["ok"] and r["sent"] is False and T.m.events == []
    a, b = [json.loads(x) for x in T.path.read_text().splitlines()]
    assert a["words"] and b["outcome"] == "failed" and "bridge updating" in b["why"]


def test_the_recipient_is_the_pages_row_only_when_it_names_the_setting_else_the_roster(T):
    put(T, "OperatorLab")
    T.c.post("/api/feedback", json=body(to={"name": "operatorlab", "session_id": "row-od"}))
    assert T.m.sends[-1]["sid"] == "row-od"
    T.c.post("/api/feedback", json=body(to={"name": "FitBot", "session_id": "hb-1"}))
    assert T.m.sends[-1]["sid"] == "od-1"  # another session's row: ignored; the live roster row of that name
    put(T, "Dev")
    T.c.post("/api/feedback", json=body(to={}))
    assert T.m.sends[-1]["sid"] == "od-1"  # a nickname
    put(T, "NoSuchBot")
    n = len(T.m.sends)
    r = T.c.post("/api/feedback", json=body(to={})).json()
    assert r["sent"] is False and len(T.m.sends) == n
    assert json.loads(T.path.read_text().splitlines()[-1])["why"] == "no session found for the feedback setting"


def test_bounds(T):
    put(T, "OperatorLab")
    many = [{"kind": "reply", "text": "x" * 5000} for _ in range(40)]
    T.c.post("/api/feedback", json=body(words="w" * 5000, items=many,
                                         log={"events": [{"ev": "e", "d": "y" * 900}] * 60}))
    a = json.loads(T.path.read_text().splitlines()[0])
    assert len(a["words"]) == F.MAX_WORDS and len(a["items"]) == F.MAX_ITEMS
    assert all(len(x["text"]) <= F.MAX_ITEM for x in a["items"])
    assert len(a["log"]["events"]) == F.MAX_EVENTS and all(len(e) <= F.MAX_EVENT for e in a["log"]["events"])
    text = T.m.sends[-1]["text"]
    assert len(text) <= F.MAX_NOTE and text.endswith("(cut; the whole note is in feedback.jsonl)")
    assert text.startswith("[feedback on FitBot] " + "w" * F.MAX_WORDS + "\n")  # his words are never cut


def test_empty_words_are_refused(T):
    put(T, "OperatorLab")
    r = T.c.post("/api/feedback", json=body(words="   "))
    assert r.status_code == 400 and T.m.sends == []


def test_owner_name_is_the_installs_own_never_hard_coded(monkeypatch):
    monkeypatch.setattr(F.site, "SITE", {})
    assert F.owner_name() == "The owner"
    monkeypatch.setattr(F.site, "SITE", {"owner_name": "Sam"})
    n = F.bounded(body())
    assert "not Sam's words. Sam sent the note above" in F.note_text(n, "fb-1", F.owner_name())


def test_pasted_screenshots_go_as_his_attachment_line_right_after_his_words(T, tmp_path, monkeypatch):
    from app import uploads
    root = tmp_path / "uploads"
    shot = root / "99999999-0000" / "2026-12-07" / "a1.png"
    shot.parent.mkdir(parents=True)
    shot.write_bytes(b"\x89PNG")
    monkeypatch.setattr(uploads, "UPLOAD_ROOT", root)
    monkeypatch.setitem(uploads.site.SITE, "owner_name", "Casey")
    put(T, "OperatorLab")
    real = os.path.realpath(shot)
    r = T.c.post("/api/feedback", json=body(attachments=[str(shot)])).json()
    assert r["sent"]
    lines = T.m.sends[-1]["text"].split("\n")
    assert lines[1] == f"(Casey attached 1 file; read with the Read tool: {real})"
    assert lines[2].startswith("(Feedback context fb-")
    r = T.c.post("/api/feedback", json=body(words="", attachments=[str(shot)])).json()
    assert T.m.sends[-1]["text"].startswith(f"[feedback on FitBot]\n(Casey attached 1 file; read with the Read tool: {real})\n")
    a = json.loads(T.path.read_text().splitlines()[-2])
    assert a["attachments"] == [real] and a["words"] == ""
    # only stored uploads: anything else is refused and nothing is sent
    n = len(T.m.sends)
    bad = T.c.post("/api/feedback", json=body(attachments=["/etc/passwd"]))
    assert bad.status_code == 400 and bad.json()["why"] == "attachment" and len(T.m.sends) == n


def test_his_words_are_never_asserted_by_the_caller(T):
    """No flag or record says "these are his words": the bridge sends an ordinary message of his,
    which the fleet confirms only from its own records (the ledger digest of the typed turn)."""
    put(T, "OperatorLab")
    T.c.post("/api/feedback", json=body())
    items = json.loads((T.path.parent / "delivery.json").read_text())["items"]
    assert [e.get("kind") for e in items] == [None]  # no record_note entry
    assert "--owner-note" not in T.m.sends[-1]["text"] and "--owner-words" not in T.m.sends[-1]["text"]


async def test_end_to_end_typed_as_his_turn_and_answered_by_a_normal_reply(tmp_path):
    """The real send path: the note is typed into the recipient's pane like his messages, the
    transcript turn is his (origin "him"), and its reply streams as a normal reply (spoken where
    he is looking at that session, held as unheard where he is not), never a quiet one."""
    from app.transcript import prompt_origin
    from tests.test_delivery import reply_script, typed_texts
    from tests.test_relay import FakeTmux, collect, make_mgr
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    m = make_mgr(tmp_path, tmux)
    S.SettingsStore(m.config_dir / "settings.json").put("global", {"feedbackSession": "Scratch"}, by="test")
    q = m.subscribe("relay-1")
    req = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(mgr=m)))
    b = body(to={"name": "Scratch", "session_id": "relay-1"}, at=None)
    r = await F.post_feedback(req, F.FeedbackReq(**b))
    assert r["sent"] is True
    evs = await collect(q, lambda ev, _: ev["type"] == "turn_end")
    [typed] = typed_texts(tmux)
    # typed on one line, as every message into a terminal pane (relay.py)
    assert typed.startswith("[feedback on FitBot] The round moved me while it was still talking. (Feedback context fb-")
    user = [ev for ev in evs if ev["type"] == "user_message"]
    assert len(user) == 1 and " ".join(user[0]["text"].split()) == typed  # ours, once (the relay claims the typed turn)
    said = [ev for ev in evs if ev["type"] == "sentence"]
    assert said and all(not ev.get("quiet") for ev in said) and not [ev for ev in evs if ev["type"] == "quiet_sentence"]
    rec = json.loads(jsonl.read_text().splitlines()[0])
    assert prompt_origin(rec) == "him"
    e = m.delivery.find(r["id"])
    assert e and e["state"] == "delivered" and not e.get("kind")
    await m.shutdown()
