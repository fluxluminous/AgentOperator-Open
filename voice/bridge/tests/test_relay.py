"""Relay mode: fake tmux + fake JSONL appender, no real terminals touched."""

import asyncio
import os
import json
import pytest
from pathlib import Path

from fastapi.testclient import TestClient

from app import main
from app.policy import Policy
from app.relay import (JsonlTail, RelayTurnParser, box_text, pane_for_pid, prompt_state,
                       session_busy)
from app.sessions import SessionManager, dedupe_rows, merge_roster
from app.voices import VoiceStore

RULE = "\x1b[38;5;244m" + "─" * 60 + "\x1b[39m"
EMPTY = "\n".join(["\x1b[1mhello\x1b[0m", "", RULE,
                   "\x1b[39m❯ \x1b[2mTry \"write a test for <filepath>\"\x1b[0m", RULE,
                   "  \x1b[2mrelay-test  main\x1b[0m"])
BUSY = "\n".join(["\x1b[38;5;174m✻\x1b[39m Pondering…", "", RULE,
                  "\x1b[38;5;246m❯ \x1b[39m", RULE, "  status"])
TYPED = "\n".join(["", RULE, "\x1b[39m❯ half a thought", RULE, ""])
TYPED_TRUECOLOR = "\n".join(["", RULE, "\x1b[38;2;200;200;200m❯ \x1b[38;2;255;255;255mhi there", RULE])
TYPED_MULTILINE = "\n".join(["", RULE, "❯ \x1b[2m\x1b[0m", "   second line typed", RULE])
MENU = "\n".join([RULE, " Accessing workspace:", "", " ❯ No, exit", "   Yes, I trust this folder",
                  "", " Enter to confirm"])


# Captured from the operator pane (2026-11-08): titled rule, no-break space after the
# prompt, a spinner above the box, status line and background agent rows below it.
OPERATOR_TAIL = [
    "\x1b[38;5;244m" + "─" * 63 + " Agent Operator ─",
    "\x1b[39m❯\xa0\x1b[2mETA on the router build\x1b[0m",
    "\x1b[38;5;244m" + "─" * 80,
    "\x1b[39m  \x1b[2m\x1b[38;5;246moperator  Fable 5.1  ctx: 12%\x1b[0m",
    "  \x1b[38;5;220m⏵⏵ auto mode on\x1b[38;5;246m · \x1b[38;5;44m2 shells, 1 monitor\x1b[39m",
    "",
    "\x1b[1m  ⏺ main\x1b[0m",
    "\x1b[38;5;246m  ◯ general-purpose\x1b[39m  \x1b[38;5;246mWaiting for router replay to c…\x1b[39m",
]
OPERATOR_IDLE = "\n".join(["\x1b[38;5;231m⏺\x1b[39m Fix is underway.", ""] + OPERATOR_TAIL)
OPERATOR_BUSY = "\n".join(["\x1b[38;5;231m⏺\x1b[39m Fix is underway.", "",
                            "\x1b[38;5;246m✻\x1b[39m \x1b[38;5;246mWaiting for 2 background "
                            "agents to finish…\x1b[39m", ""] + OPERATOR_TAIL)
OPERATOR_TYPED = OPERATOR_IDLE.replace("\x1b[2mETA on the router build", "relay te")


def test_operator_pane_layout():
    assert prompt_state(OPERATOR_IDLE) == "empty"
    assert prompt_state(OPERATOR_BUSY) == "empty"
    assert prompt_state(OPERATOR_TYPED) == "typed"
    assert box_text(OPERATOR_TYPED) == "relay te"
    assert session_busy(OPERATOR_BUSY) is True
    assert session_busy(OPERATOR_IDLE) is False  # background agent rows below the box ignored
    assert session_busy(BUSY) is True and session_busy(EMPTY) is False


def test_prompt_state():
    assert prompt_state(EMPTY) == "empty"
    assert prompt_state(BUSY) == "empty"
    assert prompt_state(TYPED) == "typed"
    assert prompt_state(TYPED_TRUECOLOR) == "typed"
    assert prompt_state(TYPED_MULTILINE) == "typed"
    assert prompt_state(MENU) == "none"
    assert prompt_state("") == "none"
    assert box_text(TYPED) == "half a thought"
    assert box_text(EMPTY) == ""


def test_pane_for_pid_walks_ancestry():
    panes = {500: "%3", 900: "%7"}
    parents = {1836: 1707, 1707: 500, 500: 1, 4242: 77, 77: 1}
    assert pane_for_pid(1836, panes, parents) == "%3"
    assert pane_for_pid(900, panes, parents) == "%7"  # claude is the pane process itself
    assert pane_for_pid(4242, panes, parents) is None


def _u(text, **kw):
    return {"type": "user", "message": {"role": "user", "content": text}, **kw}


def _a(mid, blocks, stop):
    return {"type": "assistant", "uuid": f"u-{mid}-{len(blocks)}-{stop}",
            "message": {"id": mid, "stop_reason": stop, "content": blocks}}


def tool_turn(prompt):
    return [
        _u(prompt, promptSource="typed", origin={"kind": "human"}),
        {"type": "attachment"},
        _a("m1", [{"type": "thinking", "thinking": "hm"}], "tool_use"),
        _a("m1", [{"type": "text", "text": "Let me check the board."}], "tool_use"),
        _a("m1", [{"type": "tool_use", "name": "Bash", "input": {}}], "tool_use"),
        _u([{"type": "tool_result", "content": "ok"}]),
        {"type": "assistant", "isSidechain": True,
         "message": {"id": "s1", "stop_reason": "end_turn",
                     "content": [{"type": "text", "text": "subagent chatter"}]}},
        _a("m2", [{"type": "text", "text": "The board passed. Two vias moved."}], "end_turn"),
        {"type": "system", "subtype": "stop_hook_summary"},
        {"type": "system", "subtype": "turn_duration", "durationMs": 900},
    ]


def test_parser_tool_turn_speaks_every_prose_block():
    p = RelayTurnParser("what is the board status")
    acts = []
    for rec in [_u("an older prompt", promptSource="typed", origin={"kind": "human"})] \
            + tool_turn("what is the board status"):
        acts += p.feed(rec)
    assert acts == [("start",), ("text", "Let me check the board."), ("tool", "Bash"),
                    ("text", "The board passed. Two vias moved."), ("end", "done")]


def test_parser_interrupt_ends_turn():
    p = RelayTurnParser("go")
    acts = []
    for rec in [_u("go"), _u([{"type": "text", "text": "[Request interrupted by user]"}])]:
        acts += p.feed(rec)
    assert acts == [("start",), ("end", "interrupted")]


def test_jsonl_tail_starts_at_end_and_handles_partials(tmp_path):
    f = tmp_path / "s.jsonl"
    f.write_text(json.dumps({"type": "old"}) + "\n")
    t = JsonlTail(f)
    assert t.read_new() == []
    with open(f, "a") as fh:
        fh.write(json.dumps({"type": "new1"}) + "\n" + '{"type": "ne')
    assert [r["type"] for r in t.read_new()] == ["new1"]
    with open(f, "a") as fh:
        fh.write('w2"}\n')
    assert [r["type"] for r in t.read_new()] == ["new2"]


AGENTS = [
    {"pid": 887, "cwd": "/h/.agentoperator/operator", "kind": "interactive", "startedAt": 2000,
     "sessionId": "op-live", "name": "Agent Operator", "status": "idle"},
    {"pid": 1836, "cwd": "/h/code/Sketch-to-CNC", "kind": "interactive", "startedAt": 1000,
     "sessionId": "v2", "name": "Sketch2CNC", "status": "idle"},
]
INFOS = [
    {"session_id": "op-old", "custom_title": "Agent Operator", "cwd": "/h/.agentoperator/operator",
     "last_modified": 1500},
    {"session_id": "op-live", "custom_title": "Agent Operator", "cwd": "/h/.agentoperator/operator",
     "last_modified": 2100},
]


def test_roster_relay_rows_and_dedupe(tmp_path):
    vs = VoiceStore(tmp_path / "v.json")
    rows = merge_roster(AGENTS, INFOS, {}, vs.get, own_pids=set(), alive_check=lambda p: True,
                        block_reason=lambda cwd: "protected path", relay_panes={"op-live": "%0"})
    by = {r["session_id"]: r for r in rows}
    assert "op-old" not in by  # same dir and name as the live operator: collapsed
    op = by["op-live"]
    assert op["attachable"] and op["mode"] == "relay" and op["pane"] == "%0"
    assert op["reason"] is None and op["owner"] == "terminal"
    v2 = by["v2"]  # terminal-owned but no tmux pane found
    assert v2["attachable"] is False and v2["mode"] is None and "pid 1836" in v2["reason"]


def test_dedupe_prefers_live_then_attached_then_newest():
    rows = [
        {"session_id": "a", "cwd": "/p", "name": "X", "live": False, "last_active": 9},
        {"session_id": "b", "cwd": "/p/", "name": "x", "live": True, "last_active": 1},
        {"session_id": "c", "cwd": "/p", "name": "Other", "live": False, "last_active": 1},
    ]
    assert [r["session_id"] for r in dedupe_rows(rows)] == ["b", "c"]
    # Sketch2CNC, 2026-11-28: a relay still attached under the id /clear ended must not
    # hide the live session that replaced it.
    rows[0]["attached"] = True
    assert [r["session_id"] for r in dedupe_rows(rows)] == ["b", "c"]
    rows[1]["live"] = False  # neither live: the attached one
    assert [r["session_id"] for r in dedupe_rows(rows)] == ["a", "c"]


# ---------------------------------------------------------------------------
# End to end through the manager with a fake tmux and a fake JSONL appender
# ---------------------------------------------------------------------------
class FakeTmux:
    """Pretends to be a Claude Code pane. Enter 'submits' the box and appends the
    scripted transcript records to the JSONL a little later."""

    def __init__(self, jsonl: Path, script, screen=EMPTY, delay=0.05):
        self.jsonl = jsonl
        self.script = script  # callable(prompt) -> list of records, or None for no reply
        self.screen = screen
        self.delay = delay
        self.box = ""
        self.log: list[tuple] = []
        self.tasks = []

    async def list_panes(self):
        return {100: "%9"}

    async def alive(self, pane):
        return pane == "%9"

    async def capture(self, pane):
        if self.box:
            return "\n".join(["", RULE, "❯ " + self.box, RULE])
        return self.screen

    async def send_text(self, pane, text):
        self.log.append(("text", pane, text, self.screen))
        self.box += text

    async def send_key(self, pane, key):
        self.log.append(("key", pane, key))
        if key == "Enter" and self.box:
            prompt, self.box = self.box, ""
            if self.running and self.absorb:
                # Claude Code may fold a prompt submitted mid-turn into the running turn.
                self._write({"type": "attachment", "attachment": {
                    "type": "queued_command", "prompt": prompt, "origin": {"kind": "human"}}})
                return
            if self.running:
                # Like Claude Code: a prompt submitted mid-turn is queued (a queue-operation
                # record now) and runs as the next turn.
                self._write({"type": "queue-operation", "operation": "enqueue", "content": prompt})
            self.running += 1
            self.tasks.append(asyncio.create_task(self._append(prompt)))

    running = 0  # turns submitted and not yet finished
    absorb = False  # a prompt submitted mid-turn joins the running turn (queued_command)
    _turns = None

    def _write(self, rec):
        with open(self.jsonl, "a") as fh:
            fh.write(json.dumps(rec) + "\n")

    async def _append(self, prompt):
        self._turns = self._turns or asyncio.Lock()
        async with self._turns:  # one turn at a time, in the order they were submitted
            try:
                for r in self.script(prompt) or []:
                    await asyncio.sleep(self.delay)
                    self._write(r)
            finally:
                self.running -= 1


def make_mgr(tmp_path, tmux, status="idle", reply_timeout=5.0, busy_wait=5.0):
    jsonl = tmux.jsonl
    agents_state = {"status": status}

    async def agents():
        return [{"pid": os.getpid(), "cwd": str(tmp_path), "kind": "interactive", "startedAt": 1,
                 "sessionId": "relay-1", "name": "Scratch", "status": agents_state["status"]}]

    async def panes(agents_list, own):
        return {"relay-1": "%9"}

    pol = Policy(protected=[str(tmp_path)], orchestrator_yaml=None)
    pol.relay_reply_timeout = reply_timeout
    pol.relay_busy_wait = busy_wait
    m = SessionManager(VoiceStore(tmp_path / "v.json"), tmp_path / "cfg",
                       scratch_root=tmp_path / "scratch", agents_fetcher=agents,
                       sdk_lister=lambda: [], policy=pol, tmux=tmux, pane_finder=panes)
    m.relay_file_finder = lambda sid, cwd: jsonl
    m._agents_state = agents_state
    return m


async def collect(q, until, timeout=5.0):
    evs = []
    async def run():
        while True:
            ev = await q.get()
            evs.append(ev)
            if until(ev, evs):
                return
    await asyncio.wait_for(run(), timeout)
    return evs


async def test_relay_send_streams_sentences(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text(json.dumps(_u("ancient history")) + "\n")
    tmux = FakeTmux(jsonl, tool_turn)
    m = make_mgr(tmp_path, tmux)
    q = m.subscribe("relay-1")
    roster = await m.roster()
    row = next(r for r in roster if r["session_id"] == "relay-1")
    assert row["mode"] == "relay" and row["attachable"]  # protected path ignored for relay

    tid = await m.send("relay-1", "what is the board status\nplease")
    evs = await collect(q, lambda ev, _: ev["type"] == "turn_end")
    delivery = [e["state"] for e in evs if e["type"] == "delivery"]
    assert delivery == ["queued", "typing", "delivered"]
    evs = [e for e in evs if e["type"] != "delivery"]
    types = [e["type"] for e in evs]
    assert types[0] == "turn_start" and evs[0]["turn_id"] == tid
    assert all(e.get("turn_id") == tid for e in evs if "turn_id" in e)
    assert ("tool", "Bash") in [(e["type"], e.get("name")) for e in evs]
    sents = [e["text"] for e in evs if e["type"] == "sentence"]
    assert sents == ["Let me check the board.", "The board passed.", "Two vias moved."]
    assert [e["index"] for e in evs if e["type"] == "sentence"] == [0, 1, 2]
    assert evs[-1]["text"] == "Let me check the board.\n\nThe board passed. Two vias moved."
    # newline flattened, typed once, then Enter
    assert tmux.log[0][:3] == ("text", "%9", "what is the board status please")
    assert tmux.log[1] == ("key", "%9", "Enter")
    assert m.sessions["relay-1"].attached
    roster = await m.roster()
    row = next(r for r in roster if r["session_id"] == "relay-1")
    assert row["owner"] == "terminal" and row["attached"] and row["mode"] == "relay"
    await m.shutdown()


async def test_relay_waits_only_for_typed_text_not_busy(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, tool_turn, screen=TYPED)
    m = make_mgr(tmp_path, tmux, status="busy")
    q = m.subscribe("relay-1")
    await m.send("relay-1", "what is the board status")
    await asyncio.sleep(4.0)  # the bounded tries to clear it come first
    # Text in the box that will not clear (Dec 15 reversal: it is cleared, never typed over): only
    # the line-kill keys, nothing typed
    assert not [x for x in tmux.log if x[0] == "text"]
    assert {x[2] for x in tmux.log if x[0] == "key"} <= {"C-u", "C-k"}
    tmux.screen = OPERATOR_BUSY  # box empty, session mid-turn: type now, CLI queues it
    evs = await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=8)
    assert [x for x in tmux.log if x[0] == "text"][0][3] == OPERATOR_BUSY
    states = [(e["type"], e.get("state"), e.get("busy")) for e in evs
              if e["type"] in ("status", "typed")]
    assert states == [("status", "waiting", None), ("typed", None, True),
                      ("status", "queued", None), ("status", "thinking", None)]
    assert [e["text"] for e in evs if e["type"] == "sentence"] == ["Let me check the board.", "The board passed.",
                                                                   "Two vias moved."]
    await m.shutdown()


async def test_relay_queues_sends_one_at_a_time(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")

    def script(prompt):
        return [_u(prompt, promptSource="typed", origin={"kind": "human"}),
                _a("m-" + prompt, [{"type": "text", "text": f"Reply to {prompt}."}], "end_turn"),
                {"type": "system", "subtype": "turn_duration"}]
    tmux = FakeTmux(jsonl, script)
    m = make_mgr(tmp_path, tmux)
    q = m.subscribe("relay-1")
    t1 = await m.send("relay-1", "one")
    t2 = await m.send("relay-1", "two")
    evs = await collect(q, lambda ev, all_: sum(e["type"] == "turn_end" for e in all_) == 2, timeout=15)
    ends = [e for e in evs if e["type"] == "turn_end"]
    assert [(e["turn_id"], e["text"]) for e in ends] == [(t1, "Reply to one."), (t2, "Reply to two.")]
    texts = [x[2] for x in tmux.log if x[0] == "text"]
    assert texts == ["one", "two"]
    await m.shutdown()


async def test_next_message_is_typed_while_a_relay_turn_runs(tmp_path):
    """HouseKit, 2026-11-11: a phone message sent while the reply to his previous one was
    still running sat in "Sending" until that turn ended (144 s, 79 s). The terminal queues a
    prompt typed mid-turn, so it is typed at once; both replies still reach the page in order
    under their own turn ids, with their own tools."""
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    long_turn = [_a("m1", [{"type": "text", "text": "Watching the stream now."}], "tool_use"),
                 _a("m1", [{"type": "tool_use", "name": "Bash", "input": {}}], "tool_use")] + \
        [_u([{"type": "tool_result", "content": "..."}]) for _ in range(12)] + \
        [_a("m2", [{"type": "text", "text": "Stream done."}], "end_turn"),
         {"type": "system", "subtype": "turn_duration"}]

    def script(prompt):
        head = [_u(prompt, promptSource="typed", origin={"kind": "human"})]
        if prompt == "watch the stream":
            return head + long_turn
        return head + [_a("m3", [{"type": "text", "text": "Got the second one."}], "end_turn"),
                       {"type": "system", "subtype": "turn_duration"}]
    tmux = FakeTmux(jsonl, script, delay=0.15)
    m = make_mgr(tmp_path, tmux, status="busy")
    q = m.subscribe("relay-1")
    t1 = await m.send("relay-1", "watch the stream")
    evs = await collect(q, lambda ev, _: ev["type"] == "tool", timeout=8)  # turn one is working
    tmux.screen = BUSY
    t2 = await m.send("relay-1", "and a second thing")
    evs += await collect(q, lambda ev, _: ev["type"] == "delivery" and ev.get("turn_id") == t2
                         and ev["state"] == "delivered", timeout=8)
    assert [x[2] for x in tmux.log if x[0] == "text"] == ["watch the stream", "and a second thing"]
    assert not any(e["type"] == "turn_end" for e in evs)  # typed and delivered mid-turn
    s = m.sessions["relay-1"]
    assert t1 in s._trails and m.busy_sessions() == ["relay-1"]
    snap = s.open_turn()  # a page connecting now sees the reply that is streaming
    assert snap["turn_id"] == t1 and snap["tools"] == ["Bash"]
    m._agents_state["status"] = "idle"
    evs += await collect(q, lambda ev, all_: sum(e["type"] == "turn_end" for e in all_) == 2, timeout=15)
    ends = [e for e in evs if e["type"] == "turn_end"]
    assert [(e["turn_id"], e["text"]) for e in ends] == [
        (t1, "Watching the stream now.\n\nStream done."), (t2, "Got the second one.")]
    assert [(e["turn_id"], e["name"]) for e in evs if e["type"] == "tool"] == [(t1, "Bash")]
    for _ in range(40):
        if not s._trails and s.turn is None:
            break
        await asyncio.sleep(0.1)
    assert not s._trails and s.turn is None and s.idle.is_set()
    assert m.busy_sessions() == []
    await m.shutdown()


async def test_next_message_folded_into_the_running_turn(tmp_path):
    """The same, when Claude Code folds the second prompt into the running turn: the first
    reply ends on the page there and the rest of the reply (tools too) is the second's."""
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    first = [_a("m1", [{"type": "text", "text": "Watching the stream now."}], "tool_use")] + \
        [_u([{"type": "tool_result", "content": "..."}]) for _ in range(10)] + \
        [_a("m1", [{"type": "tool_use", "name": "Read", "input": {}}], "tool_use"),
         _a("m2", [{"type": "text", "text": "Both done."}], "end_turn"),
         {"type": "system", "subtype": "turn_duration"}]

    def script(prompt):
        return [_u(prompt, promptSource="typed", origin={"kind": "human"})] + first
    tmux = FakeTmux(jsonl, script, delay=0.15)
    tmux.absorb = True
    m = make_mgr(tmp_path, tmux, status="busy")
    q = m.subscribe("relay-1")
    t1 = await m.send("relay-1", "watch the stream")
    evs = await collect(q, lambda ev, _: ev["type"] == "delta", timeout=8)
    tmux.screen = BUSY
    t2 = await m.send("relay-1", "and a second thing")
    m._agents_state["status"] = "idle"
    evs += await collect(q, lambda ev, all_: sum(e["type"] == "turn_end" for e in all_) == 2, timeout=15)
    ends = [e for e in evs if e["type"] == "turn_end"]
    assert [(e["turn_id"], e["text"]) for e in ends] == [(t1, "Watching the stream now."), (t2, "Both done.")]
    assert [(e["turn_id"], e["name"]) for e in evs if e["type"] == "tool"] == [(t2, "Read")]
    s = m.sessions["relay-1"]
    for _ in range(40):
        if not s._trails and s.turn is None:
            break
        await asyncio.sleep(0.1)
    assert not s._trails and s.turn is None and m.busy_sessions() == []
    await m.shutdown()


async def test_relay_times_out_then_reads_late_reply(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, lambda p: [_u(p)])  # prompt lands, no reply yet
    m = make_mgr(tmp_path, tmux, reply_timeout=0.6)
    q = m.subscribe("relay-1")
    tid = await m.send("relay-1", "slow question")
    # past the timeout nothing is spoken (no "No reply yet" turn); Casey's turn stays open
    with pytest.raises(asyncio.TimeoutError):
        await collect(q, lambda ev, _: ev["type"] in ("turn_end", "sentence"), timeout=1.5)
    with open(jsonl, "a") as fh:
        fh.write(json.dumps(_a("late", [{"type": "text", "text": "Finally done."}], "end_turn")) + "\n")
        fh.write(json.dumps({"type": "system", "subtype": "turn_duration"}) + "\n")
    late = await collect(q, lambda ev, _: ev["type"] == "turn_end")
    assert late[-1]["turn_id"] == tid  # the late reply arrives under Casey's turn
    assert [e["text"] for e in late if e["type"] == "sentence"] == ["Finally done."]
    await m.shutdown()


async def test_relay_pane_gone_reports_error(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, tool_turn)

    async def dead(pane):
        return False
    tmux.alive = dead
    m = make_mgr(tmp_path, tmux)
    q = m.subscribe("relay-1")
    await m.send("relay-1", "hello")  # attaches while the roster still has it in %9

    async def no_pane(agents_list, own):  # then the roster agrees: in no pane any more
        return {}
    m.pane_finder = no_pane
    evs = await collect(q, lambda ev, _: ev["type"] == "error")
    msg = evs[-1]["message"]
    assert evs[-1].get("plain") and msg.startswith("Scratch has stopped")
    assert "%9" not in msg and "roster" not in msg and "gone" not in msg  # plain words
    await asyncio.sleep(0.05)
    assert "relay-1" not in m.sessions and tmux.log == []


async def test_relay_pane_missed_once_is_not_gone(tmp_path):
    """TideOS, 2026-11-18: one failed pane check (an ssh timeout) read as "pane %0 is gone"
    failed the message although the session never moved. tmux not listing the pane now
    asks the roster first; the roster still has it there, so the message is typed."""
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, tool_turn)
    misses = {"n": 1}

    async def flaky(pane):
        if misses["n"]:
            misses["n"] -= 1
            return False
        return pane == "%9"
    tmux.alive = flaky
    m = make_mgr(tmp_path, tmux)
    q = m.subscribe("relay-1")
    tid = await m.send("relay-1", "hello there")
    evs = await collect(q, lambda ev, _: ev["type"] in ("turn_end", "error"))
    assert evs[-1]["type"] == "turn_end" and evs[-1]["turn_id"] == tid
    assert [e for e in evs if e["type"] == "delivery"][-1]["state"] == "delivered"
    assert tmux.log[0][:3] == ("text", "%9", "hello there")
    await m.shutdown()


async def test_relay_follows_its_session_to_a_new_pane(tmp_path):
    """The pane id changed but the roster has the same session in another pane of the same
    Mac: the relay follows it there instead of failing the message."""
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, tool_turn)
    m = make_mgr(tmp_path, tmux)
    q = m.subscribe("relay-1")
    await m.send("relay-1", "first")
    await collect(q, lambda ev, _: ev["type"] == "turn_end")

    async def alive(pane):
        return pane == "%12"
    tmux.alive = alive

    async def moved(agents_list, own):
        return {"relay-1": "%12"}
    m.pane_finder = moved
    await m.send("relay-1", "second")
    evs = await collect(q, lambda ev, _: ev["type"] in ("turn_end", "error"))
    assert evs[-1]["type"] == "turn_end"
    assert m.sessions["relay-1"].pane == "%12"
    assert ("text", "%12", "second") in [x[:3] for x in tmux.log]
    await m.shutdown()


async def test_tmux_pane_state_never_reads_a_failed_check_as_gone():
    from app.relay import ALIVE, GONE, UNKNOWN, Tmux

    class T(Tmux):
        def __init__(self, rc, out):
            super().__init__("tmux")
            self.rc, self.out = rc, out

        async def _run(self, *args, timeout=5):
            return self.rc, self.out
    assert await T(0, "%0\n%1\n").pane_state("%0") == ALIVE
    assert await T(0, "%1\n").pane_state("%0") == GONE
    assert await T(124, "ssh timeout").pane_state("%0") == UNKNOWN  # ssh timed out
    assert await T(255, "").pane_state("%0") == UNKNOWN  # ssh could not connect
    assert await T(0, "").pane_state("%0") == UNKNOWN  # no answer worth believing


def test_relay_http_attach_and_roster(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, tool_turn))
    main.app.state.mgr = m
    try:
        with TestClient(main.app) as c:
            rows = c.get("/api/sessions").json()
            assert any(r["session_id"] == "relay-1" and r["mode"] == "relay" for r in rows)
            r = c.post("/api/sessions/relay-1/attach")
            assert r.status_code == 200 and r.json()["attached"] is True
            assert c.post("/api/sessions/relay-1/interrupt").json()["interrupted"] is False
    finally:
        del main.app.state.mgr


async def test_drain_waits_for_in_flight_relay_turn(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, tool_turn, delay=0.15)
    m = make_mgr(tmp_path, tmux)
    q = m.subscribe("relay-1")
    await m.send("relay-1", "what is the board status")
    await asyncio.sleep(0.3)
    assert m.busy_sessions() == ["relay-1"]
    res = await m.drain(timeout=10)
    assert res["still_busy"] == [] and res["waited_s"] > 0
    evs = []
    while not q.empty():
        evs.append(q.get_nowait())
    types = [e["type"] for e in evs]
    assert types.index("turn_end") < types.index("restarting")  # reply finished first
    try:
        await m.send("relay-1", "another")
        assert False, "send should be refused while draining"
    except Exception as e:  # noqa: BLE001
        assert getattr(e, "status", None) == 503
    await m.shutdown()


def test_display_names_rule():
    """Claude's name when a human set it there; else, for a fleet persona, the persona's name
    as shown before; else the old default. "source" says which. Everything else is an alias."""
    from app.sessions import display_names, name_collisions
    agents = [
        {"sessionId": "g", "pid": 1, "cwd": "/h/code/SproutBot", "name": "sproutbot-b4"},
        {"sessionId": "o", "pid": 2, "cwd": "/h/.agentoperator/operator", "name": "Agent Operator"},
        {"sessionId": "f", "pid": 3, "cwd": "/h/code/ZestFX", "name": "zestfx-69"},
        {"sessionId": "k", "pid": 4, "cwd": "/h/code/Kynk", "name": "kynk-7f"},
        {"sessionId": "d", "pid": 5, "cwd": "/h/code/AgentOperator", "name": "agentoperator-2a",
         "nameSource": "derived"},
    ]
    panes = {"g": "%6", "o": "%0", "f": "%1", "d": "%2"}
    windows = {"%6": "SproutBot", "%1": "ZestFX"}  # %0 auto-renamed to "2.1.319": skipped
    plist = [{"session_id": "old-id", "name": "sproutbot", "pane": "%6", "cwd": "/h/code/SproutBot"},
             {"session_id": "o", "name": "operator", "pane": "%0", "cwd": "/h/.agentoperator/operator"},
             {"session_id": "d", "name": "OperatorLab", "pane": "%2", "cwd": "/h/code/AgentOperator"}]
    d = display_names(agents, panes, windows, plist)
    src = {k: (v["name"], v["source"]) for k, v in d.items()}
    # Personas with only Claude's auto name: the persona name, never the auto one.
    assert src["g"] == ("SproutBot", "persona") and {"sproutbot-b4", "sproutbot"} <= set(d["g"]["aliases"])
    assert src["d"] == ("OperatorLab", "persona") and "agentoperator-2a" in d["d"]["aliases"]
    # A human-set name in Claude wins, persona or not.
    assert src["o"] == ("Agent Operator", "claude") and "operator" in d["o"]["aliases"]
    # Not personas, auto names: what the app showed before (window, else the folder).
    assert src["f"] == ("ZestFX", "default") and "zestfx-69" in d["f"]["aliases"]
    assert src["k"] == ("Kynk", "default") and "kynk-7f" in d["k"]["aliases"]

    def one(name, source=None, persona="OperatorLab", cwd="/h/code/AgentOperator"):
        a = {"sessionId": "d", "pid": 5, "cwd": cwd, "name": name}
        if source:
            a["nameSource"] = source
        pl = [{"session_id": "d", "name": persona, "pane": None, "cwd": cwd}] if persona else []
        r = display_names([a], {}, {}, pl)["d"]
        return r["name"], r["source"]
    # /rename (or fleet passing --name) flips nameSource to "user": Claude's name wins at once,
    # even one that looks like an auto name or equals the persona name.
    assert one("OperatorLab", "user") == ("OperatorLab", "claude")
    assert one("Dev Two", "user") == ("Dev Two", "claude")
    assert one("agentoperator-2a", "user") == ("agentoperator-2a", "claude")
    # "derived" is never shown for a persona, whatever it looks like.
    assert one("some-odd-auto-name", "derived") == ("OperatorLab", "persona")
    assert one("", None) == ("OperatorLab", "persona")
    # nameSource not known (an older CLI, an unread file): the pattern decides. Auto =
    # folder or persona name, lowercased, plus "-" and 2 to 4 letters or digits.
    assert one("agentoperator-2a") == ("OperatorLab", "persona")
    assert one("operatorlab-9c") == ("OperatorLab", "persona")
    # Not a persona: exactly as before nicknames, even where the folder is spelled differently.
    assert one("sketchtocnc-1f", cwd="/h/code/Sketch-to-CNC", persona=None) == ("sketchtocnc-1f", "default")
    assert one("lantern-brain-86", "derived", cwd="/h/code/Lantern_Brain", persona=None) == ("lantern-brain-86", "default")
    assert one("lantern-brain-86", cwd="/h/code/Lantern_Brain", persona="Lantern") == ("Lantern", "persona")
    assert one("Dev Two") == ("Dev Two", "claude")
    assert one("release-v2") == ("release-v2", "claude")  # not the folder's stem: a human name
    # Not a persona, auto name: the old default (stem with the folder's casing).
    assert one("agentoperator-2a", "derived", persona=None) == ("AgentOperator", "default")
    assert one("fleet-0e", "derived", persona=None, cwd="/h/code/AgentOperator/fleet") == ("fleet", "default")


def test_add_name_sources(tmp_path):
    """nameSource comes from ~/.claude/sessions/<pid>.json (read only); a file for another
    session (a reused pid), a missing or a broken one changes nothing."""
    from app.sessions import add_name_sources
    (tmp_path / "11.json").write_text(json.dumps({"pid": 11, "sessionId": "a", "name": "A", "nameSource": "user"}))
    (tmp_path / "12.json").write_text(json.dumps({"pid": 12, "sessionId": "b", "nameSource": "derived"}))
    (tmp_path / "13.json").write_text(json.dumps({"pid": 13, "sessionId": "other", "nameSource": "user"}))
    (tmp_path / "14.json").write_text("{not json")
    agents = [{"sessionId": s, "pid": p} for s, p in (("a", 11), ("b", 12), ("c", 13), ("d", 14), ("e", 15))]
    got = {a["sessionId"]: a.get("nameSource") for a in add_name_sources(agents, tmp_path)}
    assert got == {"a": "user", "b": "derived", "c": None, "d": None, "e": None}


def test_display_names_fallbacks():
    from app.sessions import display_names, name_collisions
    # No name from Claude (an older CLI): the old fallbacks, auto suffix dropped, folder casing.
    d = display_names([{"sessionId": "k", "pid": 4, "cwd": "/h/code/Kynk"}], {}, {}, [])
    assert d["k"]["name"] == "Kynk"
    rows = [{"session_id": "aaaa1111", "name": "SproutBot", "live": True, "cwd": "/g"},
            {"session_id": "bbbb2222", "name": "SproutBot", "live": True, "cwd": "/g"},
            {"session_id": "cccc3333", "name": "SproutBot", "live": False, "cwd": "/g"}]
    names = [r["name"] for r in name_collisions(rows)]
    assert names == ["SproutBot aaaa", "SproutBot bbbb", "SproutBot"]


def test_roster_uses_display_names_and_keeps_two_live_sessions():
    rows = merge_roster(
        [{"pid": 1, "cwd": "/h/code/SproutBot", "sessionId": "g1", "name": "sproutbot-b4", "startedAt": 2},
         {"pid": 2, "cwd": "/h/code/SproutBot", "sessionId": "g2", "name": "sproutbot-c9", "startedAt": 1}],
        [], {}, lambda sid, cwd=None: {"voice": "af_heart", "speed": 1.0}, set(),
        alive_check=lambda p: True, relay_panes={"g1": "%6", "g2": "%9"},
        display={"g1": {"name": "SproutBot", "aliases": ["SproutBot", "sproutbot"]},
                 "g2": {"name": "SproutBot", "aliases": ["sproutbot"]}})
    assert sorted(r["name"] for r in rows) == ["SproutBot g1", "SproutBot g2"]
    assert all("SproutBot" in r["aliases"] for r in rows)


async def test_spoken_equals_displayed_for_multi_block_turn(tmp_path):
    """Bug 2026-11-08: a reply with prose before a tool call was shown in the transcript
    but only its last block was spoken. Spoken sentences must equal the displayed text."""
    from app.transcript import read_transcript
    prompt = "relay the photo note question to FitBot"
    blocks = ["Good example. Give me the answer and I will pass it to FitBot.",
              "The grant I can try now.",
              "The grant dialog timed out since you are on your phone. I will default to text."]

    def script(p):
        return [
            _u(p, promptSource="typed", origin={"kind": "human"}),
            _a("m1", [{"type": "thinking", "thinking": "hm"}], "tool_use"),
            _a("m1", [{"type": "text", "text": blocks[0] + "\n\n" + blocks[1]}], "tool_use"),
            _a("m1", [{"type": "tool_use", "name": "ToolSearch", "input": {}}], "tool_use"),
            _u([{"type": "tool_result", "content": "ok"}]),
            _a("m2", [{"type": "tool_use", "name": "mcp__fleet__request_grant", "input": {}}], "tool_use"),
            _u([{"type": "tool_result", "content": "timed out"}]),
            _a("m3", [{"type": "text", "text": blocks[2]}], "end_turn"),
            {"type": "system", "subtype": "turn_duration"},
        ]
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, script, delay=0.01))
    q = m.subscribe("relay-1")
    await m.send("relay-1", prompt)
    evs = await collect(q, lambda ev, _: ev["type"] == "turn_end")
    spoken = " ".join(e["text"] for e in evs if e["type"] == "sentence")
    norm = lambda s: " ".join(s.split())  # noqa: E731
    live = evs[-1]["text"]
    streamed = "".join(e["text"] for e in evs if e["type"] == "delta")
    history = [h["text"] for h in read_transcript(jsonl, 50) if h["role"] == "assistant"]
    assert spoken == norm(" ".join(blocks))
    assert norm(live) == spoken and norm(streamed) == spoken
    assert norm(" ".join(history)) == spoken  # what a transcript reload shows
    assert "ToolSearch" not in spoken and "timed out" != spoken
    await m.shutdown()


async def test_same_utterance_sent_twice_is_typed_once(tmp_path):
    """Bug 2026-11-08: one dictation to SproutBot reached the terminal twice."""
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, tool_turn, delay=0.01)
    m = make_mgr(tmp_path, tmux)
    q = m.subscribe("relay-1")
    t1, t2 = await asyncio.gather(m.send("relay-1", "what is the board status", "utt-1"),
                                  m.send("relay-1", "what is the board status", "utt-1"))
    assert t1 == t2
    await collect(q, lambda ev, _: ev["type"] == "turn_end")
    await asyncio.sleep(0.3)
    assert [x[2] for x in tmux.log if x[0] == "text"] == ["what is the board status"]
    t3 = await m.send("relay-1", "what is the board status", "utt-2")  # a new recording is fine
    assert t3 != t1
    await m.shutdown()


async def test_follower_streams_turns_from_other_sources(tmp_path):
    from app.relay import classify_user
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text(json.dumps(_u("old history")) + "\n")
    m = make_mgr(tmp_path, FakeTmux(jsonl, tool_turn, delay=0.01))
    q = m.subscribe("relay-1")
    await m.attach("relay-1")
    await asyncio.sleep(0.7)  # follower opened its tail at the end of the file

    def append(*recs):
        with open(jsonl, "a") as fh:
            for r in recs:
                fh.write(json.dumps(r) + "\n")
    # Casey types through Claude's remote control (a queued human prompt)
    append(_u("how is the board?", promptSource="queued", origin={"kind": "human"}),
           _a("x1", [{"type": "text", "text": "Checking now."}], "tool_use"),
           _a("x1", [{"type": "tool_use", "name": "Bash", "input": {}}], "tool_use"),
           _u([{"type": "tool_result", "content": "ok"}]),
           _a("x2", [{"type": "text", "text": "The board is fine. Nothing to do."}], "end_turn"),
           {"type": "system", "subtype": "turn_duration"})
    evs = await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=5)
    um = [e for e in evs if e["type"] == "user_message"]
    assert um == [{"type": "user_message", "text": "how is the board?", "source": "remote control", "ts": None}]
    ts = next(e for e in evs if e["type"] == "turn_start")
    assert ts["external"] and ts["source"] == "remote control" and ts["turn_id"].startswith("ext-")
    assert [e["text"] for e in evs if e["type"] == "sentence"] == ["Checking now.", "The board is fine.", "Nothing to do."]
    assert evs[-1]["text"] == "Checking now.\n\nThe board is fine. Nothing to do." and evs[-1]["external"]
    # our own relay turn is reported once, by the relay, not again by the follower
    await m.send("relay-1", "what is the board status")
    evs = await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=8)
    await asyncio.sleep(1.0)
    extra = []
    while not q.empty():
        extra.append(q.get_nowait())
    assert not any(e.get("external") for e in evs + extra)
    assert not any(e["type"] == "user_message" for e in evs + extra)
    # sources
    assert classify_user({"type": "user", "origin": {"kind": "channel", "server": "plugin:telegram:telegram"},
                          "isMeta": True, "message": {"content": '<channel source="x">hi there</channel>'}}) == ("hi there", "telegram")
    assert classify_user(_u("[fleet · from SproutBot] status?", promptSource="typed", origin={"kind": "human"}))[1] == "routed"
    assert classify_user(_u("hello", promptSource="typed", origin={"kind": "human"}))[1] == "terminal"
    assert classify_user(_u([{"type": "tool_result", "content": "x"}])) == (None, None)
    await m.shutdown()


async def test_background_reply_after_a_voice_message_is_a_followup(tmp_path):
    """Bug 2026-11-08: the operator's answer to Casey's spoken question came back as a
    background turn (a delegated job reporting in) and was never spoken."""
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, tool_turn, delay=0.01))
    q = m.subscribe("relay-1")
    await m.send("relay-1", "what is the board status")  # Casey, by voice
    await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=8)
    await asyncio.sleep(0.7)

    def append(*recs):
        with open(jsonl, "a") as fh:
            for r in recs:
                fh.write(json.dumps(r) + "\n")
    append({"type": "user", "promptSource": "system", "origin": {"kind": "task-notification"},
            "message": {"content": "<task-notification>job done</task-notification>"}},
           _a("y1", [{"type": "text", "text": "Deployed. The cause was a stale cache."}], "end_turn"),
           {"type": "system", "subtype": "turn_duration"})
    evs = await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=5)
    start = next(e for e in evs if e["type"] == "turn_start")
    assert start["external"] and start["source"] == "background" and start["followup"] is True
    # its receipt counts for the playback facts note
    tid = start["turn_id"]
    assert m.receipts.data["relay-1"][-1]["turn_id"] == tid and m.receipts.data["relay-1"][-1].get("voice")
    m.receipts.report("relay-1", tid, unheard=[0, 1], seen=False)
    assert m.receipts.note_for_next("relay-1").startswith("[Voice: Your last reply was not played to him.")
    # a second report in the same window: background (once per message of his, 2026-11-26)
    append({"type": "user", "promptSource": "system", "origin": {"kind": "task-notification"},
            "message": {"content": "<task-notification>still going</task-notification>"}},
           _a("y1b", [{"type": "text", "text": "Still waiting on the deploy."}], "end_turn"),
           {"type": "system", "subtype": "turn_duration"})
    evs = await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=5)
    assert next(e for e in evs if e["type"] == "turn_start")["followup"] is False
    assert not any(e["type"] == "sentence" for e in evs) and evs[-1].get("quiet") is True
    # after Casey talks to it through remote control, background replies are not follow-ups
    append(_u("ok thanks", promptSource="queued", origin={"kind": "human"}),
           {"type": "system", "subtype": "turn_duration"},
           {"type": "user", "promptSource": "system", "origin": {"kind": "task-notification"},
            "message": {"content": "<task-notification>another</task-notification>"}},
           _a("y2", [{"type": "text", "text": "Another job finished."}], "end_turn"),
           {"type": "system", "subtype": "turn_duration"})
    evs = await collect(q, lambda ev, _: ev["type"] == "turn_start", timeout=5)
    assert evs[-1]["followup"] is False
    await m.shutdown()


def test_prompt_absorbed_into_a_busy_turn_is_found():
    """Typed into a busy session, Claude Code can absorb the prompt into the running
    turn as a queued_command attachment; the relay must still find it."""
    p = RelayTurnParser("okay so one of the directions I am considering")
    acts = []
    for rec in [_a("b0", [{"type": "text", "text": "Working on the other thing."}], "tool_use"),
                {"type": "attachment", "attachment": {"type": "queued_command",
                                                      "prompt": "Okay, so one of the directions I am considering is X"}},
                _a("b1", [{"type": "text", "text": "That context helps."}], "end_turn"),
                {"type": "system", "subtype": "turn_duration"}]:
        acts += p.feed(rec)
    assert acts == [("start",), ("text", "That context helps."), ("end", "done")]


PICKER = """   Select model
   Switch between Claude models.

     1.  Default (recommended)  Fable 5.1
     2.  Opus 5.5               For complex work and everyday tasks
     3.  Fable 5.1              For your toughest challenges
     4.  Sonnet 5.5             Most efficient for simpler tasks
   ❯ 5.  Haiku 5.5 ✔            Fastest for quick answers
     6.  More models            Show 8 more

   ◐ Medium effort (default) ←/→ to adjust

   Enter to set as default · s to use this session only · Esc to cancel"""


def test_parse_model_picker():
    from app.relay import parse_model_picker
    p = parse_model_picker(PICKER)
    assert p["at"] == 4 and p["effort"] == "medium"
    assert [l for _, l in p["rows"]][:5] == ["Default (recommended)", "Opus 5.5", "Fable 5.1", "Sonnet 5.5", "Haiku 5.5"]
    assert parse_model_picker(EMPTY) is None


def test_control_compact_types_command(tmp_path):
    from app.relay import RelaySession

    class Mgr:
        def clock(self):
            return 0.0

    tmux = FakeTmux(tmp_path / "x.jsonl", lambda p: None)
    s = RelaySession(Mgr(), "sid", str(tmp_path), "n", "%9", tmux)

    async def go():
        assert await s.control("compact") == "compact"
        tmux.screen = TYPED
        try:
            await s.control("clear")
        except RuntimeError as e:
            return str(e)

    err = asyncio.run(go())
    assert ("text", "%9", "/compact", EMPTY) in tmux.log
    assert "unsent text" in err


def test_app_clear_marks_the_clear_start_first_and_unmarks_a_refused_one(tmp_path, _no_real_clear_start):
    """The app's Clear context (F-082): `fleet.py clear-start mark` on the session's Mac BEFORE
    /clear is typed (who pressed it, its pane), and `unmark` when the clear is refused (unsent
    text in the box), so no start message follows a clear that did not happen."""
    import types
    from app.relay import RelaySession
    from app.sessions import BridgeError

    class Mgr:
        def clock(self):
            return 0.0

    tmux = FakeTmux(tmp_path / "x.jsonl", lambda p: None)
    s = RelaySession(Mgr(), "sid", str(tmp_path), "n", "%9", tmux)
    fake = _no_real_clear_start
    typed_at_mark = []
    inner = fake.__call__

    async def exec_(target, machine, args, timeout):
        typed_at_mark.append(len(tmux.log))
        return await inner(target, machine, args, timeout)
    ns = types.SimpleNamespace(resolve=lambda x: x, sessions={}, machine="here",
                               hosts_loader=lambda: {}, _follow_tasks=set())

    async def attach(sid):
        return s

    async def follow(_s):
        return True
    ns.attach, ns._follow_clear = attach, follow
    ns._clear_start = types.MethodType(SessionManager._clear_start, ns)
    ctl = types.MethodType(SessionManager.control, ns)

    async def go(monkey):
        import app.sessions as sm
        monkey.setattr(sm, "_clear_start_exec", exec_)
        r = await ctl("sid", "clear", by="Casey's phone")
        assert r["detail"] == "clear"
        tmux.screen = TYPED
        with pytest.raises(BridgeError):
            await ctl("sid", "clear", by="Casey's phone")
        await asyncio.sleep(0)

    mp = pytest.MonkeyPatch()
    try:
        asyncio.run(go(mp))
    finally:
        mp.undo()
    calls = [c[2] for c in fake.calls]
    assert calls[0][:3] == ["clear-start", "mark", "sid"]
    assert calls[0][calls[0].index("--path") + 1] == "app"
    assert calls[0][calls[0].index("--by") + 1] == "Casey's phone"
    assert calls[0][calls[0].index("--pane") + 1] == "%9"
    assert typed_at_mark[0] == 0  # marked before anything was typed
    assert ("text", "%9", "/clear", EMPTY) in tmux.log
    assert calls[1][:2] == ["clear-start", "mark"] and calls[2][:3] == ["clear-start", "unmark", "mark2"]
    assert "unsent text" in calls[2][calls[2].index("--why") + 1]
    assert len(calls) == 3 and all(c[0] is None and c[1] == "here" for c in fake.calls)  # this Mac


def test_permission_mode_of():
    from app.relay import permission_mode_of
    assert permission_mode_of("x\n  \x1b[2m⏵⏵ accept edits on (shift+tab to cycle) · ← for agents\x1b[0m")[0] == "acceptEdits"
    assert permission_mode_of("  ⏸ manual mode on · ← for agents")[0] == "default"
    assert permission_mode_of("  ⏵⏵ bypass permissions on (shift+tab to cycle)")[0] == "bypassPermissions"
    assert permission_mode_of("  ⏸ plan mode on")[0] == "plan" and permission_mode_of("nothing here") is None


def test_harness_notifications_are_not_messages():
    from app.relay import classify_user
    from app.transcript import parse_record
    for text in ("<task-notification>\n<task-id>x</task-id>\n<status>completed</status></task-notification>",
                 "<system-reminder>be brief</system-reminder>",
                 "[SYSTEM NOTIFICATION - NOT USER INPUT] hi",
                 "<tool-use-id>toolu_1</tool-use-id> <output-file>/tmp/x</output-file> <status>completed</status>"):
        rec = {"type": "user", "message": {"content": text}, "origin": {"kind": "task-notification"}}
        assert classify_user(rec) == (None, None), text
        assert parse_record(rec) is None, text
    ok = {"type": "user", "message": {"content": "run the tests"}, "origin": {"kind": "human"}}
    assert classify_user(ok)[0] == "run the tests"


async def test_relay_follows_clear_to_new_session_in_same_pane(tmp_path):
    """/clear gives the pane a new session id: the pending send is delivered to it."""
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, tool_turn)
    m = make_mgr(tmp_path, tmux)
    q = m.subscribe("relay-1")
    await m.send("relay-1", "first")
    await collect(q, lambda ev, _: ev["type"] == "turn_end")

    async def agents():
        return [{"pid": os.getpid(), "cwd": str(tmp_path), "kind": "interactive", "startedAt": 2,
                 "sessionId": "relay-2", "name": "Scratch", "status": "idle"}]

    async def panes(agents_list, own):
        return {"relay-2": "%9"}
    m.agents_fetcher, m.pane_finder = agents, panes
    tmux.log.clear()
    await m.send("relay-1", "Are we up to date?")
    evs = await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=8)
    assert not any(e["type"] == "error" for e in evs)
    assert any(e["type"] == "rebound" and e["session_id"] == "relay-2" for e in evs)
    assert [x[2] for x in tmux.log if x[0] == "text"][0].endswith("Are we up to date?")
    assert "relay-2" in m.sessions and "relay-1" not in m.sessions
    assert m.resolve("relay-1") == "relay-2"
    await m.shutdown()


async def test_roster_follows_a_cleared_relay_without_a_send(tmp_path):
    """Sketch2CNC, 2026-11-28: /clear gave the pane a new id and no message went through the
    app after it. The relay stayed attached under the old id, so the list showed that dead
    row and not the live session. The roster read itself follows the pane to the new id:
    one live row under the new id, its voice kept, the old id resolving to it, nothing typed."""
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, tool_turn)
    m = make_mgr(tmp_path, tmux)
    m.voices.set("relay-1", "am_liam", 1.25, cwd=str(tmp_path))
    q = m.subscribe("relay-1")
    await m.attach("relay-1")
    assert m.sessions["relay-1"].attached

    async def agents():
        return [{"pid": os.getpid(), "cwd": str(tmp_path), "kind": "interactive", "startedAt": 2,
                 "sessionId": "relay-2", "name": "Scratch", "status": "busy"}]

    async def panes(agents_list, own):
        return {"relay-2": "%9"}
    m.agents_fetcher, m.pane_finder = agents, panes
    rows = await m.roster()
    mine = [r for r in rows if r.get("cwd") == str(tmp_path)]
    assert [r["session_id"] for r in mine] == ["relay-2"]
    row = mine[0]
    assert row["live"] and row["attachable"] and row["mode"] == "relay" and row["pane"] == "%9"
    assert (row["voice"], row["speed"]) == ("am_liam", 1.25)
    assert "relay-2" in m.sessions and "relay-1" not in m.sessions
    assert m.resolve("relay-1") == "relay-2"
    ev = await collect(q, lambda ev, _: ev["type"] == "rebound")
    assert ev[-1]["session_id"] == "relay-2" and ev[-1]["old_session_id"] == "relay-1"
    assert tmux.log == []  # followed by reading only: nothing typed into the pane
    await m.shutdown()


async def test_roster_never_follows_without_liveness(tmp_path):
    """No agents list (it could not be read): the relay keeps its id."""
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, tool_turn))
    await m.attach("relay-1")

    async def none():
        return []
    m.agents_fetcher = none
    await m.roster()
    assert "relay-1" in m.sessions and m.resolve("relay-1") == "relay-1"
    await m.shutdown()


async def test_relay_no_successor_still_errors(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, tool_turn)
    m = make_mgr(tmp_path, tmux)
    q = m.subscribe("relay-1")
    await m.send("relay-1", "first")
    await collect(q, lambda ev, _: ev["type"] == "turn_end")

    async def none():
        return []
    m.agents_fetcher = none
    import app.relay as relay_mod
    orig = relay_mod.RelaySession._rebind

    async def quick(self, wait=0.3):
        return await orig(self, wait)
    relay_mod.RelaySession._rebind = quick
    try:
        await m.send("relay-1", "hello")
        evs = await collect(q, lambda ev, _: ev["type"] == "error")
    finally:
        relay_mod.RelaySession._rebind = orig
    assert "no longer running" in evs[-1]["message"]
    await m.shutdown()


async def test_send_to_dead_session_id_rebinds_via_persona_pane(tmp_path):
    """No live relay, old id dead, persona says it lived in %9 and a new id runs there."""
    jsonl = tmp_path / "relay-2.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, tool_turn)
    m = make_mgr(tmp_path, tmux)
    m.persona_loader = lambda: [{"session_id": "old-sid", "name": "operator", "pane": "%9",
                                 "cwd": str(tmp_path)}]
    m.personas_path = tmp_path / "personas.json"
    m.personas_path.write_text(json.dumps({"old-sid": {"name": "operator", "pane": "%9",
                                                       "cwd": str(tmp_path)}}))

    async def agents():
        return [{"pid": os.getpid(), "cwd": str(tmp_path), "kind": "interactive", "startedAt": 2,
                 "sessionId": "relay-2", "name": "Scratch", "status": "idle"}]

    async def panes(a, own):
        return {"relay-2": "%9"}
    m.agents_fetcher, m.pane_finder = agents, panes
    q = m.subscribe("old-sid")
    await m.send("old-sid", "firmware?")
    evs = await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=8)
    reb = next(e for e in evs if e["type"] == "rebound")
    assert reb["session_id"] == "relay-2" and "restarted" in reb["message"]
    assert not any(e["type"] == "error" for e in evs)
    reg = json.loads(m.personas_path.read_text())
    assert "relay-2" in reg and "old-sid" not in reg  # persona follows the new id
    await m.shutdown()


# 2026-12-04, 6:20 PM: tmux's server restarted and numbered panes from %0 again. CoinBot's
# relay had lived in %4, PlannerBot now ran in %4, and the bridge linked CoinBot to PlannerBot by
# the pane number alone. Three of his messages for CoinBot went to PlannerBot.
def _two_agents(tmp_path):
    profit, planner = tmp_path / "CoinProjects", tmp_path / "PlannerBot"
    profit.mkdir(exist_ok=True)
    planner.mkdir(exist_ok=True)
    return str(profit), str(planner)


async def test_tmux_restart_never_links_one_agent_to_another(tmp_path):
    profit, planner = _two_agents(tmp_path)
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, tool_turn)
    m = make_mgr(tmp_path, tmux)
    m.persona_loader = lambda: [{"session_id": "profit-old", "name": "CoinBot", "pane": "%9", "cwd": profit},
                                {"session_id": "planner-new", "name": "PlannerBot", "pane": "%9", "cwd": planner}]

    async def agents():  # PlannerBot now holds %9; CoinBot came back in another pane
        return [{"pid": os.getpid(), "cwd": planner, "kind": "interactive", "startedAt": 2,
                 "sessionId": "planner-new", "name": "PlannerBot", "status": "idle"},
                {"pid": os.getpid() + 1, "cwd": profit, "kind": "interactive", "startedAt": 2,
                 "sessionId": "profit-new", "name": "CoinBot", "status": "idle"}]

    async def panes(a, own):
        return {"planner-new": "%9", "profit-new": "%12"}
    m.agents_fetcher, m.pane_finder = agents, panes
    import types as _t
    ghost = _t.SimpleNamespace(session_id="profit-old", pane="%9", cwd=profit)
    assert await m.find_successor(ghost, await agents()) is None
    assert await m.dead_sid_successor("profit-old", await agents()) is None
    # A ghost whose folder is unknown follows nothing at all, whatever the pane says.
    assert await m.find_successor(_t.SimpleNamespace(session_id="x", pane="%9", cwd=""), await agents()) is None
    # Same folder but the registry names a different persona: not followed either.
    m.persona_loader = lambda: [{"session_id": "profit-old", "name": "CoinBot", "cwd": profit},
                                {"session_id": "planner-new", "name": "PlannerBot", "cwd": profit}]

    async def same_folder():
        return [{"pid": os.getpid(), "cwd": profit, "kind": "interactive", "startedAt": 2,
                 "sessionId": "planner-new", "name": "PlannerBot", "status": "idle"}]
    assert await m.find_successor(ghost, await same_folder()) is None
    assert m.resolve("profit-old") == "profit-old" and "profit-old" not in m.aliases
    await m.shutdown()


async def test_same_agent_restarted_in_its_pane_is_still_followed(tmp_path):
    """A genuine restart: same folder, same pane, a new session id. Followed, and the quiet
    line names the agent instead of "Operator"."""
    profit, _ = _two_agents(tmp_path)
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, tool_turn)
    m = make_mgr(tmp_path, tmux)
    m.persona_loader = lambda: [{"session_id": "profit-old", "name": "CoinBot", "pane": "%9", "cwd": profit}]
    m.personas_path = tmp_path / "personas.json"

    async def agents():
        return [{"pid": os.getpid(), "cwd": profit, "kind": "interactive", "startedAt": 2,
                 "sessionId": "profit-new", "name": "CoinBot", "status": "idle"}]

    async def panes(a, own):
        return {"profit-new": "%9"}
    m.agents_fetcher, m.pane_finder = agents, panes
    q = m.subscribe("profit-old")
    s = await m.attach("profit-old")
    assert s.session_id == "profit-new" and m.resolve("profit-old") == "profit-new"
    ev = await collect(q, lambda ev, _: ev["type"] == "rebound")
    assert ev[-1]["message"] == "CoinBot restarted; reconnecting"
    await m.shutdown()


async def test_bad_saved_link_is_dropped_at_load(tmp_path, monkeypatch, caplog):
    """followed.json kept CoinBot -> PlannerBot across bridge restarts. At load, a link whose
    two ends are known to be different agents is dropped (one log line each) and the file
    rewritten; links within one agent stay. A transcript's folder counts as where it lived."""
    import logging
    import app.sessions as sessions_mod
    profit, planner = _two_agents(tmp_path)
    projects = tmp_path / "projects"
    (projects / sessions_mod.folder_key(profit)).mkdir(parents=True)
    (projects / sessions_mod.folder_key(profit) / "profit-older.jsonl").write_text("")
    monkeypatch.setattr(sessions_mod, "CLAUDE_PROJECTS", projects)
    monkeypatch.setattr(sessions_mod, "personas", lambda: [
        {"session_id": "profit-live", "name": "CoinBot", "cwd": profit},
        {"session_id": "planner-live", "name": "PlannerBot", "cwd": planner}])
    cfg = tmp_path / "cfg"
    cfg.mkdir()
    (cfg / "followed.json").write_text(json.dumps({"aliases": {
        "profit-live": "planner-live",   # the bad rebind
        "profit-older": "planner-live",  # the bad chain update (folder known by its transcript)
        "unknown-old": "profit-live"}}))  # nothing says otherwise: kept
    caplog.set_level(logging.WARNING, logger="fleetvoice.sessions")
    m = make_mgr(tmp_path, FakeTmux(tmp_path / "x.jsonl", tool_turn))
    assert m.aliases == {"unknown-old": "profit-live"}
    assert json.loads((cfg / "followed.json").read_text())["aliases"] == {"unknown-old": "profit-live"}
    assert sum("dropped saved link" in r.getMessage() for r in caplog.records) == 2
    await m.shutdown()


async def test_alias_chains_stay_within_one_agent(tmp_path):
    """_announce_rebind carries older links onto the new id only for the same agent, and
    never links two different agents itself."""
    profit, planner = _two_agents(tmp_path)
    m = make_mgr(tmp_path, FakeTmux(tmp_path / "x.jsonl", tool_turn))
    m.persona_loader = lambda: []
    m.personas_path = tmp_path / "personas.json"
    m.pane_history.update({"p1": ("%4", profit), "p2": ("%4", profit), "c1": ("%7", planner)})
    m.aliases.update({"p0": "p1", "c0": "p1"})  # c0 -> p1 is an old bad link
    m.pane_history["p0"] = ("%4", profit)
    m.pane_history["c0"] = ("%7", planner)
    m._announce_rebind("p1", "p2", "%4", profit)
    assert m.resolve("p0") == "p2" and m.aliases["p1"] == "p2"
    assert "c0" not in m.aliases  # not carried onto CoinBot
    m._announce_rebind("p2", "c1", "%4", planner)  # CoinBot -> PlannerBot: refused
    assert m.resolve("p0") == "p2" and "p2" not in m.aliases
    await m.shutdown()


async def test_stream_connecting_mid_turn_gets_the_turn_so_far(tmp_path):
    """Web W2, 2026-11-11: back in a session whose turn is still running, the page said
    "idle" and lost the reply so far. A stream that connects mid-turn opens with a
    `turn_open` snapshot: turn id, status, tools and text so far; none once it ended."""
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, tool_turn, delay=0.4)  # slow enough to look in mid-turn
    m = make_mgr(tmp_path, tmux)
    q = m.subscribe("relay-1")
    assert m.open_turn("relay-1") is None
    await m.send("relay-1", "what is the board status")
    evs = await collect(q, lambda ev, _: ev["type"] == "tool", timeout=8)
    snap = m.open_turn("relay-1")
    tid = next(e for e in evs if e["type"] == "turn_start")["turn_id"]
    assert snap["type"] == "turn_open" and snap["turn_id"] == tid
    assert snap["tools"] == ["Bash"] and snap["text"] == "Let me check the board."
    assert snap.get("status") == "thinking" and not snap.get("external") and not snap.get("follow")
    await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=8)
    assert m.open_turn("relay-1") is None  # at once, though the relay may still be tidying up
    await m.shutdown()


async def test_stream_snapshot_marks_a_reply_from_elsewhere(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, tool_turn, delay=0.01))
    q = m.subscribe("relay-1")
    await m.attach("relay-1")
    await asyncio.sleep(0.7)
    with open(jsonl, "a") as fh:
        for r in (_u("how is the board?", promptSource="queued", origin={"kind": "human"}),
                  _a("x1", [{"type": "text", "text": "Checking now."}], "tool_use")):
            fh.write(json.dumps(r) + "\n")
    await collect(q, lambda ev, _: ev["type"] == "delta", timeout=5)
    snap = m.open_turn("relay-1")
    assert snap["external"] and snap["follow"] and snap["source"] == "remote control"
    assert snap["text"] == "Checking now." and snap["turn_id"].startswith("ext-")
    await m.shutdown()
