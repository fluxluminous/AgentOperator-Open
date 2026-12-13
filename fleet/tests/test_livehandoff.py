"""Live handoff tools (fleet/livehandoff.py, trial 2026-11-29): hand_to and hand_back resolve
names, call the bridge, wake the agent with its brief and carry the summary back. A fake bridge
and fake wake / message tools; no session, pane or bridge is touched."""

import json

import pytest

import livehandoff

ROWS = [
    {"session_id": "s-op", "name": "operator", "persona": "operator", "machine": "redmac", "live": True, "pane": "%1"},
    {"session_id": "s-vec", "name": "Sketch to CNC", "machine": "bluemac", "live": True, "pane": "%0",
     "voice": "am_eric", "speed": 1.5},
    {"session_id": "s-flex", "name": "Lamp Works", "machine": "redmac", "live": True, "pane": "%4"},
    {"session_id": "s-off", "name": "Old One", "machine": "redmac", "attachable": False},
    {"session_id": "s-cold", "name": "Cold One", "machine": "redmac", "live": False},
]


class MCP:
    def __init__(self):
        self.tools = {}

    def tool(self):
        def deco(fn):
            self.tools[fn.__name__] = fn
            return fn
        return deco


class World:
    def __init__(self, me="s-op", wake_out=None, opening=None):
        self.me, self.calls, self.wakes, self.msgs = me, [], [], []
        self.opening = opening  # what the bridge says of a prepared opening at the start
        self.prepare_out = {"ok": True, "status": "asked"}
        self.ready_out = {"ok": True, "ready": True}
        self.msg_status = "woken"
        self.wake_out = wake_out or {"mode": "tmux", "pane": "%1", "delivered": True}
        self.back = {"ok": True, "ret": {"session_id": "s-op", "name": "operator", "machine": "redmac"},
                     "to": {"session_id": "s-vec", "name": "Sketch to CNC"}, "topic": "the vias", "late": False,
                     "applied": True}

    def http(self, method, path, body=None, timeout=30):
        self.calls.append((method, path, body))
        if path == "/api/sessions":
            return ROWS
        if path == "/api/settings":
            return {"scopes": {"global": {"userName": {"value": "Casey"}}}, "schema": {}}
        if path == "/api/handoff" and method == "POST":
            ret = body["caller"] if body["caller"]["session_id"] != "s-vec" else ROWS[0]
            return {"ok": True, "applied": True, "passed": body["caller"]["session_id"] == "s-vec",
                    "handoff": {"id": "h1", "to": body["to"], "ret": ret, "topic": body["topic"]},
                    "opening": self.opening}
        if path == "/api/handoff/back":
            return self.back
        if path == "/api/handoff/prepare":
            return self.prepare_out
        if path == "/api/handoff/ready":
            return self.ready_out
        if path == "/api/handoff/unprepare":
            return {"ok": True, "removed": True}
        if path == "/api/handoff/cancel":
            return {"ok": True, "cancelled": True}
        return {"ok": False, "code": "http_404", "message": "Not Found"}

    def caller(self, sender=""):
        row = next(r for r in ROWS if r["session_id"] == self.me)
        return {"trust": "verified", "session_id": self.me, "name": row["name"], "machine": "redmac"}

    def wake(self, session_id, message, sender="", machine=""):
        self.wakes.append({"to": session_id, "machine": machine, "text": message})
        return json.dumps(self.wake_out)

    def message(self, session_id, message, sender="", machine="", wake=True, **kw):
        self.msgs.append({"to": session_id, "machine": machine, "text": message, "wake": wake})
        return json.dumps({"delivered": "on next turn", "wake": {"status": self.msg_status if wake else "not_requested"}})


def tools(w):
    m = MCP()
    livehandoff.register(m, w.http, w.caller, w.wake, w.message, lambda: "redmac")
    return m.tools


def run(t, name, **kw):
    return json.loads(t[name](**kw))


def test_hand_to_posts_switches_then_wakes_with_the_brief():
    w = World()
    out = run(tools(w), "hand_to", agent="sketch to cnc", topic="the vias")
    assert out["ok"] and out["with"] == "Sketch to CNC" and out["returns_to"] == "operator" and out["applied"]
    post = next(b for m, p, b in w.calls if p == "/api/handoff")
    assert post["to"] == {"session_id": "s-vec", "name": "Sketch to CNC", "machine": "bluemac"}
    assert post["caller"]["session_id"] == "s-op" and post["topic"] == "the vias"
    # the switch is posted before the wake: its reply never lands on a page still elsewhere
    order = [p for _m, p, _b in w.calls]
    assert order.index("/api/handoff") >= 0 and len(w.wakes) == 1
    wk = w.wakes[0]
    assert wk["to"] == "s-vec" and wk["machine"] == "bluemac"
    assert "Casey is being put through to you now" in wk["text"] and "about: the vias" in wk["text"]
    assert "hand_back(summary=...)" in wk["text"] and "back to operator" in wk["text"]
    assert "—" not in wk["text"]


def test_not_reached_cancels_and_says_so():
    w = World(wake_out={"delivered": "on next turn", "mode": "inbox", "wake": {"status": "queued_cannot_wake"}})
    out = run(tools(w), "hand_to", agent="Lamp Works", topic="LEDs")
    assert out["ok"] is False and out["code"] == "not_reached"
    assert ("POST", "/api/handoff/cancel", {"id": "h1", "why": "agent not reached"}) in w.calls


def test_refusals():
    w = World()
    t = tools(w)
    assert run(t, "hand_to", agent="Old One", topic="x")["code"] == "not_reachable"
    assert run(t, "hand_to", agent="nobody here", topic="x")["code"] == "unknown_session"
    assert not any(p == "/api/handoff" for _m, p, _b in w.calls)


def test_chained_hand_to_sends_the_summary_quietly_to_the_return_target():
    w = World(me="s-vec")
    out = run(tools(w), "hand_to", agent="Lamp Works", topic="the LED strip", summary="Vias are 0.3 mm.")
    assert out["ok"] and out["returns_to"] == "operator"
    q = [m for m in w.msgs if not m["wake"]]
    assert q and q[0]["to"] == "s-op" and "Vias are 0.3 mm." in q[0]["text"]


def test_next_agent_prepares_only_the_next_one():
    w = World()
    out = run(tools(w), "hand_to", agent="Sketch to CNC", topic="vias", next_agent="Lamp Works", next_topic="LEDs")
    assert out["next"] == {"ok": True, "prepared": "Lamp Works", "status": "asked"}
    post = next(b for m, p, b in w.calls if p == "/api/handoff/prepare")
    assert post["to"]["session_id"] == "s-flex" and post["caller"]["session_id"] == "s-op" and post["topic"] == "LEDs"
    assert [m["to"] for m in w.msgs if m["wake"]] == ["s-flex"]
    text = w.msgs[0]["text"]
    assert text.startswith("[live handoff: prepare]") and "hand_ready(opening=...)" in text and "[quiet]" in text
    assert "Lamp Works here." in text and "about: LEDs" in text and "—" not in text


def test_hand_prepare_never_starts_a_session_and_unprepares_when_not_reached():
    w = World()
    t = tools(w)
    out = run(t, "hand_prepare", agent="Cold One", topic="x")
    assert out["code"] == "not_live" and not w.msgs and not any(p == "/api/handoff/prepare" for _m, p, _b in w.calls)
    w.msg_status = "queued_unsent_text"
    out = run(t, "hand_prepare", agent="Lamp Works", topic="LEDs")
    assert out["code"] == "not_reached"
    assert ("POST", "/api/handoff/unprepare", {"session_id": "s-flex"}) in w.calls
    w.prepare_out = {"ok": True, "status": "already", "ready": True}
    w.msgs.clear()
    out = run(t, "hand_prepare", agent="Lamp Works", topic="LEDs")
    assert out == {"ok": True, "prepared": "Lamp Works", "status": "ready"} and not w.msgs  # asked once
    w.prepare_out = {"ok": False, "code": "too_many_prepared", "detail": "2 agents are prepared already"}
    assert run(t, "hand_prepare", agent="Lamp Works", topic="x")["message"] == "2 agents are prepared already"


def test_hand_ready_passes_the_opening_and_its_voice():
    w = World(me="s-vec")
    out = run(tools(w), "hand_ready", opening="Sketch to CNC here. Vias?")
    assert out["ok"] and out["ready"] and "[quiet]" in out["say"]
    post = next(b for m, p, b in w.calls if p == "/api/handoff/ready")
    assert post == {"caller": {"session_id": "s-vec", "name": "Sketch to CNC", "machine": "bluemac"},
                    "opening": "Sketch to CNC here. Vias?", "voice": "am_eric", "speed": 1.5}
    w.ready_out = {"ok": True, "live": True}
    assert run(tools(w), "hand_ready", opening="x")["live"] is True


@pytest.mark.parametrize("opening", ["ready", "awaiting"])
def test_a_prepared_handoff_sends_no_brief(opening):
    w = World(opening=opening)
    out = run(tools(w), "hand_to", agent="Sketch to CNC", topic="the vias")
    assert out["ok"] and "opening" in out and not w.wakes  # the bridge tells the agent, the page says it


def test_say_matches_what_the_harness_does():
    w = World()
    out = run(tools(w), "hand_to", agent="Sketch to CNC", topic="the vias")
    assert "Handed over." in out["say"] and "never spoken" in out["say"]
    assert "Handed back." in w.wakes[0]["text"]
    w = World(me="s-vec")
    assert "Handed back." in run(tools(w), "hand_back", summary="x")["say"]


def test_a_shared_name_resolves_to_the_personas_own_session():
    rows = [{"session_id": "c755", "name": "DemoBot c755", "persona": "DemoBot", "live": True, "machine": "redmac"},
            {"session_id": "2219", "name": "DemoBot 2219", "persona": "DemoBot", "live": True, "machine": "redmac",
             "pane": "%3"}]
    row, err = livehandoff.resolve(rows, "DemoBot")  # only one in a pane
    assert not err and row["session_id"] == "2219"
    both = [dict(r, pane="%51") for r in rows]
    assert livehandoff.resolve(both, "DemoBot")[1]["code"] == "ambiguous"
    assert livehandoff.resolve(both, "DemoBot", mains={"2219"})[0]["session_id"] == "2219"  # the registry
    marked = [dict(both[0], persona_main=False), dict(both[1], persona_main=True)]
    assert livehandoff.resolve(marked, "demobot")[0]["session_id"] == "2219"  # the bridge's mark wins
    assert livehandoff.resolve(marked, "c755")[0]["session_id"] == "c755"  # an id still picks exactly
    assert livehandoff.resolve(rows, "nobody")[1]["code"] == "unknown_session"


def test_hand_to_by_a_shared_name_goes_to_the_persona():
    w = World()
    ROWS.append({"session_id": "job-1", "name": "Lamp Works 1a2b", "persona": "Lamp Works", "live": True,
                 "machine": "redmac", "persona_main": False})
    try:
        ROWS[2]["persona"], ROWS[2]["persona_main"] = "Lamp Works", True
        out = run(tools(w), "hand_to", agent="lamp works", topic="LEDs")
        assert out["ok"] and out["with"] == "Lamp Works"
    finally:
        ROWS.pop()
        ROWS[2].pop("persona"), ROWS[2].pop("persona_main")


def test_hand_back_switches_back_and_wakes_the_return_session():
    w = World(me="s-vec")
    out = run(tools(w), "hand_back", summary="Use 0.3 mm vias, tented.")
    assert out["ok"] and out["back_to"] == "operator" and out["woken"]
    post = next(b for m, p, b in w.calls if p == "/api/handoff/back")
    assert post["caller"]["session_id"] == "s-vec" and post["summary"] == "Use 0.3 mm vias, tented."
    wk = w.wakes[0]
    assert wk["to"] == "s-op" and wk["machine"] == "" and "Use 0.3 mm vias, tented." in wk["text"]


def test_hand_back_late_goes_quietly():
    w = World(me="s-vec")
    w.back = dict(w.back, late=True)
    out = run(tools(w), "hand_back", summary="0.3 mm")
    assert out["ok"] and out["late"] and not w.wakes
    assert w.msgs[0]["wake"] is False and w.msgs[0]["to"] == "s-op"


def test_hand_back_late_tells_the_agent_he_was_not_moved():
    # Nov 30, 8b7079015f60: CoinBot was told "Nothing: he already moved on" while he sat on its screen.
    w = World(me="s-vec")
    w.back = dict(w.back, late=True, why="elsewhere", how="switched_away")
    out = run(tools(w), "hand_back", summary="0.3 mm")
    assert out["returned"] is False and "NOT switched back" in out["detail"] and "another session" in out["detail"]
    assert "not on the line" in out["say"]


def test_hand_back_late_return_wakes_the_return_session_like_a_live_one():
    # He was back on the agent's screen: the bridge switched him back (late_return), so the
    # return session is woken with the summary and the agent learns he went back.
    w = World(me="s-vec")
    w.back = dict(w.back, late=False, late_return=True, how="switched_away")
    out = run(tools(w), "hand_back", summary="0.3 mm")
    assert out["returned"] is True and out["late_return"] and out["back_to"] == "operator"
    assert w.wakes and w.wakes[0]["to"] == "s-op" and "0.3 mm" in w.wakes[0]["text"] and not w.msgs


BLOCKED = {"ok": False, "code": "blocked_on_prompt", "kind": "permission",
           "about": "CoinBot wants to run a command to query a database",
           "detail": "CoinBot is waiting on a permission prompt: CoinBot wants to run a command to query a database. "
                     "It cannot talk until that is answered, so he was not put through. Tell him to answer its card "
                     "first (Needs you), then hand him over again."}


def test_a_blocked_agent_is_not_put_through_and_the_caller_learns_what_it_asks():
    # Nov 29 night: the bridge reads the target's terminal first; blocked, it refuses before any switch
    w = World()
    real = w.http
    w.http = lambda m, p, b=None, t=30: BLOCKED if p in ("/api/handoff", "/api/handoff/prepare") and m == "POST" else real(m, p, b, t)
    t = tools(w)
    out = run(t, "hand_to", agent="Sketch to CNC", topic="the boards")
    assert out["ok"] is False and out["code"] == "blocked_on_prompt" and out["about"].startswith("CoinBot wants to")
    assert "answer its card first" in out["message"] and not w.wakes
    out = run(t, "hand_prepare", agent="Lamp Works", topic="LEDs")
    assert out["code"] == "blocked_on_prompt" and not w.msgs  # never asked to prepare


def test_hand_back_refused_passes_the_bridge_words():
    w = World(me="s-flex")
    w.back = {"ok": False, "code": "no_handoff", "detail": "You are not holding a live handoff."}
    out = run(tools(w), "hand_back", summary="x")
    assert out["code"] == "no_handoff" and out["message"] == "You are not holding a live handoff."


@pytest.mark.parametrize("out,ok", [
    ({"mode": "tmux", "delivered": True}, True), ({"mode": "tmux", "delivered": False, "stuck": True}, False),
    ({"mode": "resume"}, True), ({"mode": "inbox"}, False), ({"error": "x"}, False),
    ({"delivered": "on next turn", "wake": {"status": "woken"}}, True),
    ({"delivered": "on next turn", "wake": {"status": "queued_busy"}}, True),
    ({"delivered": "on next turn", "wake": {"status": "queued_unsent_text"}}, False)])
def test_landed(out, ok):
    assert livehandoff.landed(out) is ok


def test_the_fleet_server_registers_them(monkeypatch):
    pytest.importorskip("mcp.server.fastmcp")
    import fleet
    monkeypatch.delenv("FLEET_MCP_ONLY", raising=False)
    names = {t.name for t in fleet.build_mcp()._tool_manager.list_tools()}
    assert {"hand_to", "hand_back", "hand_prepare", "hand_ready", "switch_app_session", "message_session"} <= names


# ----------------------------------------------------------------------------- two return rules (Nov 30)
def test_hand_to_passes_the_reason_and_briefs_by_kind():
    w = World()
    out = run(tools(w), "hand_to", agent="Sketch to CNC", topic="the vias", reason="offered")
    post = next(b for m, p, b in w.calls if p == "/api/handoff")
    assert post["reason"] == "offered" and out["kind"] == "question"
    q = w.wakes[0]["text"]
    assert "once it is settled" in q and "same breath" in q and "never call hand_back on your own" not in q
    w = World()
    out = run(tools(w), "hand_to", agent="Sketch to CNC", topic="", reason="asked")
    assert out["kind"] == "visit"
    v = w.wakes[0]["text"]
    assert "asked to talk with you" in v and "never call hand_back on your own" in v
    assert "Want me to send you back to operator?" in v and "reason=\"asked\"" in v and "—" not in v
    assert next(b for m, p, b in w.calls if p == "/api/handoff")["reason"] == "asked"


def test_hand_to_default_reason_is_question_and_a_bad_one_is_refused():
    w = World()
    run(tools(w), "hand_to", agent="Sketch to CNC", topic="the vias")
    assert next(b for m, p, b in w.calls if p == "/api/handoff")["reason"] == "question"
    w = World()
    out = run(tools(w), "hand_to", agent="Sketch to CNC", topic="x", reason="because")
    assert out["code"] == "bad_args" and not any(p == "/api/handoff" for _m, p, _b in w.calls)


def test_ask_first_from_the_bridge_reaches_the_caller():
    w = World()
    base = w.http

    def http(method, path, body=None, timeout=30):
        if path == "/api/handoff" and method == "POST":
            return {"ok": False, "code": "ask_first", "detail": "Offer it, then reason=\"offered\"."}
        return base(method, path, body, timeout)
    w.http = http
    out = run(tools(w), "hand_to", agent="Sketch to CNC", topic="the vias")
    assert out["code"] == "ask_first" and "offered" in out["message"] and not w.wakes


def test_the_tool_texts_state_the_rules():
    t = tools(World())
    to, back, prep = t["hand_to"].__doc__, t["hand_back"].__doc__, t["hand_prepare"].__doc__
    assert "Never move" in to and "handoffAuto" in to and '"asked"' in to and '"offered"' in to
    assert "visit" in back and "same breath" not in back and "Want me to send you back" in back
    assert "handoffAuto" in prep
    for s in (to, back, prep):
        assert "—" not in s
