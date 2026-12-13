"""Ask about a prompt card (cardask.py, L-211, Casey, Dec 9, 2026, 4:48 AM: [the owner's words, omitted]

). A question goes to the operator as an ordinary fleet message with the card's whole
context and a firm instruction; its tagged [quiet] reply is taken from the event taps and lands on
the card only (GET /api/cardask/{id}): never his turn, never spoken, never a Lightning round hold."""
import asyncio
import json
import os
import stat
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import cardask as C
from app import delivery as D
from app import loopfeed

OP = "op-11111111"
ROSTER = [{"session_id": "hb-1", "name": "FitBot", "persona": "FitBot", "live": True, "machine": "redmac"},
          {"session_id": OP, "name": "Agent Operator", "persona": "operator", "persona_main": True, "live": True,
           "machine": "redmac", "cwd": "/Users/x/.agentoperator/operator"}]
AUTH = {"Authorization": "Device tok"}

CARD = {"family": "terminal", "kind": "choice", "key": "pk-1", "sid": "bro-1", "who": "Otters", "machine": "bluemac",
        "title": "Otters: this agent was started under a different Claude account",
        "text": ["It was started as a@x.com; this Mac is now signed in as b@y.com."],
        "options": [{"label": "Exit Claude Code", "about": "Stops this agent."},
                    {"label": "Continue, and don't ask again", "about": "Keeps this agent as it is.", "usual": True}],
        "details": "This session belongs to another account\nStarted as a@x.com\nLogged in as b@y.com"}


class Clock:
    def __init__(self):
        self.t = 1_800_000_000.0

    def __call__(self):
        return self.t


class Mgr:
    def __init__(self, d: Path, rows=ROSTER):
        self.config_dir = d
        self.machine = "redmac"
        self.delivery = D.DeliveryLedger(d / "delivery.json")
        self.taps, self.events, self.sends, self.attached, self.rows = [], [], [], [], rows

    async def send(self, *a, **k):  # his own message path: a card question must never use it
        self.sends.append((a, k))
        raise AssertionError("a card question never goes through SessionManager.send")

    def broadcast(self, sid, ev):  # as SessionManager.broadcast: every tap sees every event
        for t in self.taps:
            t(sid, ev)
        self.events.append((sid, ev))

    async def roster(self):
        return self.rows

    async def attach(self, sid):
        self.attached.append(sid)

    def hosts_loader(self):
        return {}


class Devices:
    def verify(self, tok):
        return {"id": "dev-1", "name": "iPhone"} if tok == "tok" else None


@pytest.fixture
def T(tmp_path):
    app = FastAPI()
    app.include_router(C.router)
    m = app.state.mgr = Mgr(tmp_path)
    app.state.devices = Devices()
    clock = Clock()
    book = app.state.cardask = C.Book(tmp_path / C.FILE, now=clock)
    m.taps.append(book)
    sent = []

    async def fake_send(r, text):
        sent.append(text)
        return True, "", OP
    app.state.cardask_send = fake_send
    return SimpleNamespace(app=app, m=m, c=TestClient(app), book=book, clock=clock, sent=sent, log=tmp_path / C.FILE)


def ask(T, q="Which one should I pick?", **kw):
    r = T.c.post("/api/cardask", json={"card": CARD, "question": q, **kw}, headers=AUTH)
    assert r.status_code == 200, r.text
    return r.json()["id"]


def reply(T, text, sid=OP):
    T.m.broadcast(sid, {"type": "turn_end", "turn_id": "t-9", "text": text, "external": True, "quiet": True})


def get(T, aid):
    return T.c.get(f"/api/cardask/{aid}", headers=AUTH).json()


def test_a_paired_device_only(T):
    assert T.c.post("/api/cardask", json={"card": CARD, "question": "What is this?"}).status_code == 401
    assert T.c.post("/api/cardask", json={"card": CARD, "question": "x"}, headers={"Authorization": "Device nope"}).status_code == 401
    assert T.c.post("/api/cardask", json={"card": CARD, "question": "   "}, headers=AUTH).status_code == 400
    assert T.c.get("/api/cardask/ca-00000000").status_code == 401


def test_the_question_carries_the_whole_card_and_the_firm_instruction(T):
    aid = ask(T, thread=[{"q": "What is this?", "a": "It asks which account to use."}])
    assert get(T, aid)["state"] == "waiting"
    text = T.sent[0]
    for part in ("Otters on bluemac", "a prompt on an agent's terminal (choice)", CARD["title"], CARD["text"][0],
                 "1. Exit Claude Code: Stops this agent.", "2. Continue, and don't ask again: Keeps this agent as it is. (marked: usually this one)",
                 "Logged in as b@y.com", "He asked: What is this?", "You answered: It asks which account to use.",
                 'His question, typed on the card: "Which one should I pick?"'):
        assert part in text, part
    assert "two or three short plain sentences" in text
    assert "Recommend an option only if he asks" in text
    assert "Never answer the prompt yourself and never act on it" in text
    assert f"[quiet]\n[card-answer {aid}]\n<your answer>" in text  # the reply's shape: quiet, tagged
    assert "not his words" in text  # the card context is the app's, never taken for his
    assert chr(0x2014) not in text


def test_the_answer_lands_on_the_card_and_nowhere_else(T):
    aid = ask(T)
    T.m.events.clear()
    reply(T, f"[quiet]\n[card-answer {aid}]\nPick Continue. It keeps this agent as it is under the new account.")
    g = get(T, aid)
    assert g["state"] == "answered"
    assert g["answer"] == "Pick Continue. It keeps this agent as it is under the new account."
    # Nothing new was broadcast by the card's chat (the only event is the operator's own turn end),
    # nothing was sent as his message, and the delivery ledger has no entry: no Lightning round hold.
    assert [e["type"] for _, e in T.m.events] == ["turn_end"]
    assert T.m.sends == [] and T.m.delivery.items == {}
    assert loopfeed.talk_sids(list(T.m.delivery.items.values()), ROSTER, 0.0, T.clock()) == set()


def test_not_spoken_the_reply_is_quiet_and_the_page_only_polls(T):
    aid = ask(T)
    assert "[quiet]" in T.sent[0].split(f"[card-answer {aid}]")[0]
    # The bridge sends the page nothing for it: no event of its own, only GET answers.
    assert T.m.events == []


def test_a_tagged_reply_from_another_session_or_an_unknown_tag_is_ignored(T):
    aid = ask(T)
    reply(T, f"[card-answer {aid}]\nI am FitBot.", sid="hb-1")
    reply(T, "[card-answer ca-deadbeef]\nNobody asked.")
    reply(T, "An ordinary reply with no tag.")
    assert get(T, aid)["state"] == "waiting"


def test_two_answers_in_one_reply_and_marker_lines_dropped(T):
    a1, a2 = ask(T, "What is this?"), ask(T, "Is it safe?")
    reply(T, f"[quiet]\n[card-answer {a1}]\nIt asks which account.\n\n[card-answer {a2}]\n[news]\nYes, nothing is deleted.")
    assert get(T, a1)["answer"] == "It asks which account."
    assert get(T, a2)["answer"] == "Yes, nothing is deleted."


def test_no_answer_in_time_says_so_and_a_late_answer_still_lands(T):
    aid = ask(T)
    T.clock.t += C.NO_ANSWER_S + 1
    g = get(T, aid)
    assert g["state"] == "failed" and g["why"] == "no_answer"
    reply(T, f"[card-answer {aid}]\nSorry, I was busy. It asks which account.")
    assert get(T, aid)["state"] == "answered"
    T2 = ask(T)
    T.clock.t += C.LATE_S + 1
    reply(T, f"[card-answer {T2}]\nToo late.")
    assert get(T, T2)["state"] == "failed"


def test_a_send_that_fails_is_failed_with_its_reason(T):
    async def bad(r, text):
        return False, "no_operator", ""
    T.app.state.cardask_send = bad
    aid = ask(T)
    g = get(T, aid)
    assert g["state"] == "failed" and g["why"] == "no_operator"


def test_too_many_questions_a_minute(T):
    for _ in range(C.RATE_MAX):
        ask(T)
    assert T.c.post("/api/cardask", json={"card": CARD, "question": "again"}, headers=AUTH).status_code == 429


def test_every_question_and_answer_is_logged_mode_600(T):
    aid = ask(T)
    reply(T, f"[card-answer {aid}]\nIt asks which account.")
    T.c.post(f"/api/cardask/{aid}/close", json={"why": "answered"}, headers=AUTH)
    assert stat.S_IMODE(os.stat(T.log).st_mode) == 0o600
    lines = [json.loads(x) for x in T.log.read_text().splitlines()]
    assert [x["event"] for x in lines] == ["asked", "sent", "answered", "closed"]
    asked = lines[0]
    assert asked["device"] == {"id": "dev-1", "name": "iPhone"} and asked["question"] == "Which one should I pick?"
    assert asked["card"]["who"] == "Otters" and asked["card"]["key"] == "pk-1" and asked["card"]["machine"] == "bluemac"
    assert lines[2]["answer"] == "It asks which account." and lines[3]["why"] == "answered"
    assert all(isinstance(x["ts"], float) for x in lines)


def test_an_answer_after_the_card_closed_is_logged_not_lost(T):
    aid = ask(T)
    T.c.post(f"/api/cardask/{aid}/close", json={"why": "dismissed"}, headers=AUTH)
    reply(T, f"[card-answer {aid}]\nLate.")
    last = json.loads(T.log.read_text().splitlines()[-1])
    assert last["event"] == "answered" and last["after_close"] == "dismissed"


def test_the_real_send_is_one_fleet_inbox_message_to_the_operators_session(tmp_path, monkeypatch):
    """No second messaging system: fleet.py msg to the operator's own session, woken, priority 1,
    after making sure the bridge follows that session's transcript (attach)."""
    from app import newagent
    calls = []

    async def fake_exec(target, machine, args, timeout):
        calls.append((target, machine, args))
        return 0, json.dumps({"delivered": "on next turn", "to": OP, "wake": {"status": "queued_held"}})
    monkeypatch.setattr(newagent, "fleet_exec", fake_exec)
    m = Mgr(tmp_path)
    ok, why, sid = asyncio.run(C._send_real(m, "hello"))
    assert (ok, why, sid) == (True, "", OP)
    assert m.attached == [OP]
    assert calls == [(None, "redmac", ["msg", OP, "hello", "prompt-card", "--priority", "1", "--wake"])]
    assert m.sends == []  # never his message


def test_the_real_send_without_an_operator_or_when_the_message_fails(tmp_path, monkeypatch):
    from app import newagent

    async def fails(target, machine, args, timeout):
        return 1, json.dumps({"error": "no such session"})
    monkeypatch.setattr(newagent, "fleet_exec", fails)
    assert asyncio.run(C._send_real(Mgr(tmp_path, rows=ROSTER[:1]), "x"))[:2] == (False, "no_operator")
    assert asyncio.run(C._send_real(Mgr(tmp_path), "x"))[:2] == (False, "unreachable")


def test_the_bridge_wires_the_router_and_the_tap():
    import warnings
    from app import main
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        paths = set(main.app.openapi()["paths"])
    assert {"/api/cardask", "/api/cardask/{aid}", "/api/cardask/{aid}/close"} <= paths
    m = SimpleNamespace(taps=[], config_dir=None)
    app = SimpleNamespace(state=SimpleNamespace(mgr=m))
    b = C.book_for(app)
    assert m.taps == [b] and C.book_for(app) is b and m.taps == [b]


def test_bounds_and_the_long_card_text_gives_way_to_his_question():
    card = C.bounded_card({**CARD, "details": "x" * 20000, "options": [{"label": f"o{i}"} for i in range(40)], "title": "t" * 900})
    assert len(card["options"]) == C.MAX_OPTS and len(card["title"]) == 300 and len(card["details"]) <= 2500
    text = C.operator_text({**card, "details": "y\n" * 3000}, "q" * C.MAX_Q, [{"q": "a" * 900, "a": "b" * 900}] * 6, "ca-12345678", "Casey")
    assert len(text) <= C.MAX_TEXT + 200
    assert text.endswith('"' + "q" * C.MAX_Q + '"')
    assert "Never answer the prompt yourself" in text
