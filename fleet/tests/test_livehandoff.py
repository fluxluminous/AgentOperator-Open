"""Live handoff tools (fleet/livehandoff.py): hand_to and hand_back resolve
names, call the bridge, wake the agent with its brief and carry the summary back. A fake bridge
and fake wake / message tools; no session, pane or bridge is touched."""

import json

import pytest

import livehandoff

ROWS = [
    {"session_id": "s-op", "name": "operator", "persona": "operator", "machine": "studiomac", "live": True, "pane": "%1"},
    {"session_id": "s-des", "name": "Design Bot", "machine": "workmac", "live": True, "pane": "%0",
     "voice": "am_eric", "speed": 1.5},
    {"session_id": "s-trail", "name": "Trail Bot", "machine": "studiomac", "live": True, "pane": "%4"},
    {"session_id": "s-off", "name": "Old One", "machine": "studiomac", "attachable": False},
    {"session_id": "s-cold", "name": "Cold One", "machine": "studiomac", "live": False},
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
        self.back = {"ok": True, "ret": {"session_id": "s-op", "name": "operator", "machine": "studiomac"},
                     "to": {"session_id": "s-des", "name": "Design Bot"}, "topic": "the logo", "late": False,
                     "applied": True}

    def http(self, method, path, body=None, timeout=30):
        self.calls.append((method, path, body))
        if path == "/api/sessions":
            return ROWS
        if path == "/api/settings":
            return {"scopes": {"global": {"userName": {"value": "The owner"}}}, "schema": {}}
        if path == "/api/handoff" and method == "POST":
            ret = body["caller"] if body["caller"]["session_id"] != "s-des" else ROWS[0]
            return {"ok": True, "applied": True, "passed": body["caller"]["session_id"] == "s-des",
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
        return {"trust": "verified", "session_id": self.me, "name": row["name"], "machine": "studiomac"}

    def wake(self, session_id, message, sender="", machine=""):
        self.wakes.append({"to": session_id, "machine": machine, "text": message})
        return json.dumps(self.wake_out)

    def message(self, session_id, message, sender="", machine="", wake=True, **kw):
        self.msgs.append({"to": session_id, "machine": machine, "text": message, "wake": wake})
        return json.dumps({"delivered": "on next turn", "wake": {"status": self.msg_status if wake else "not_requested"}})


def tools(w):
    m = MCP()
    livehandoff.register(m, w.http, w.caller, w.wake, w.message, lambda: "studiomac")
    return m.tools


def run(t, name, **kw):
    return json.loads(t[name](**kw))


def test_hand_to_posts_switches_then_wakes_with_the_brief():
    w = World()
    out = run(tools(w), "hand_to", agent="design bot", topic="the logo")
    assert out["ok"] and out["with"] == "Design Bot" and out["returns_to"] == "operator" and out["applied"]
    post = next(b for m, p, b in w.calls if p == "/api/handoff")
    assert post["to"] == {"session_id": "s-des", "name": "Design Bot", "machine": "workmac"}
    assert post["caller"]["session_id"] == "s-op" and post["topic"] == "the logo"
    # the switch is posted before the wake: its reply never lands on a page still elsewhere
    order = [p for _m, p, _b in w.calls]
    assert order.index("/api/handoff") >= 0 and len(w.wakes) == 1
    wk = w.wakes[0]
    assert wk["to"] == "s-des" and wk["machine"] == "workmac"
    assert "The owner is being put through to you now" in wk["text"] and "about: the logo" in wk["text"]
    assert "hand_back(summary=...)" in wk["text"] and "back to operator" in wk["text"]
    assert "—" not in wk["text"]


def test_not_reached_cancels_and_says_so():
    w = World(wake_out={"delivered": "on next turn", "mode": "inbox", "wake": {"status": "queued_cannot_wake"}})
    out = run(tools(w), "hand_to", agent="Trail Bot", topic="the trail report")
    assert out["ok"] is False and out["code"] == "not_reached"
    assert ("POST", "/api/handoff/cancel", {"id": "h1", "why": "agent not reached"}) in w.calls


def test_refusals():
    w = World()
    t = tools(w)
    assert run(t, "hand_to", agent="Old One", topic="x")["code"] == "not_reachable"
    assert run(t, "hand_to", agent="nobody here", topic="x")["code"] == "unknown_session"
    assert not any(p == "/api/handoff" for _m, p, _b in w.calls)


def test_chained_hand_to_sends_the_summary_quietly_to_the_return_target():
    w = World(me="s-des")
    out = run(tools(w), "hand_to", agent="Trail Bot", topic="the spring issue", summary="The logo is teal.")
    assert out["ok"] and out["returns_to"] == "operator"
    q = [m for m in w.msgs if not m["wake"]]
    assert q and q[0]["to"] == "s-op" and "The logo is teal." in q[0]["text"]


def test_next_agent_prepares_only_the_next_one():
    w = World()
    out = run(tools(w), "hand_to", agent="Design Bot", topic="logo", next_agent="Trail Bot", next_topic="the trail report")
    assert out["next"] == {"ok": True, "prepared": "Trail Bot", "status": "asked"}
    post = next(b for m, p, b in w.calls if p == "/api/handoff/prepare")
    assert post["to"]["session_id"] == "s-trail" and post["caller"]["session_id"] == "s-op" and post["topic"] == "the trail report"
    assert [m["to"] for m in w.msgs if m["wake"]] == ["s-trail"]
    text = w.msgs[0]["text"]
    assert text.startswith("[live handoff: prepare]") and "hand_ready(opening=...)" in text and "[quiet]" in text
    assert "Trail Bot here." in text and "about: the trail report" in text and "\u2014" not in text


def test_hand_prepare_never_starts_a_session_and_unprepares_when_not_reached():
    w = World()
    t = tools(w)
    out = run(t, "hand_prepare", agent="Cold One", topic="x")
    assert out["code"] == "not_live" and not w.msgs and not any(p == "/api/handoff/prepare" for _m, p, _b in w.calls)
    w.msg_status = "queued_unsent_text"
    out = run(t, "hand_prepare", agent="Trail Bot", topic="the trail report")
    assert out["code"] == "not_reached"
    assert ("POST", "/api/handoff/unprepare", {"session_id": "s-trail"}) in w.calls
    w.prepare_out = {"ok": True, "status": "already", "ready": True}
    w.msgs.clear()
    out = run(t, "hand_prepare", agent="Trail Bot", topic="the trail report")
    assert out == {"ok": True, "prepared": "Trail Bot", "status": "ready"} and not w.msgs  # asked once
    w.prepare_out = {"ok": False, "code": "too_many_prepared", "detail": "2 agents are prepared already"}
    assert run(t, "hand_prepare", agent="Trail Bot", topic="x")["message"] == "2 agents are prepared already"


def test_hand_ready_passes_the_opening_and_its_voice():
    w = World(me="s-des")
    out = run(tools(w), "hand_ready", opening="Design Bot here. Logo?")
    assert out["ok"] and out["ready"] and "[quiet]" in out["say"]
    post = next(b for m, p, b in w.calls if p == "/api/handoff/ready")
    assert post == {"caller": {"session_id": "s-des", "name": "Design Bot", "machine": "workmac"},
                    "opening": "Design Bot here. Logo?", "voice": "am_eric", "speed": 1.5}
    w.ready_out = {"ok": True, "live": True}
    assert run(tools(w), "hand_ready", opening="x")["live"] is True


@pytest.mark.parametrize("opening", ["ready", "awaiting"])
def test_a_prepared_handoff_sends_no_brief(opening):
    w = World(opening=opening)
    out = run(tools(w), "hand_to", agent="Design Bot", topic="the logo")
    assert out["ok"] and "opening" in out and not w.wakes  # the bridge tells the agent, the page says it


def test_say_matches_what_the_harness_does():
    w = World()
    out = run(tools(w), "hand_to", agent="Design Bot", topic="the logo")
    assert "Handed over." in out["say"] and "never spoken" in out["say"]
    assert "Handed back." in w.wakes[0]["text"]
    w = World(me="s-des")
    assert "Handed back." in run(tools(w), "hand_back", summary="x")["say"]


def test_a_shared_name_resolves_to_the_personas_own_session():
    rows = [{"session_id": "c755", "name": "MailBot c755", "persona": "MailBot", "live": True, "machine": "studiomac"},
            {"session_id": "2219", "name": "MailBot 2219", "persona": "MailBot", "live": True, "machine": "studiomac",
             "pane": "%3"}]
    row, err = livehandoff.resolve(rows, "MailBot")  # only one in a pane
    assert not err and row["session_id"] == "2219"
    both = [dict(r, pane="%51") for r in rows]
    assert livehandoff.resolve(both, "MailBot")[1]["code"] == "ambiguous"
    assert livehandoff.resolve(both, "MailBot", mains={"2219"})[0]["session_id"] == "2219"  # the registry
    marked = [dict(both[0], persona_main=False), dict(both[1], persona_main=True)]
    assert livehandoff.resolve(marked, "mailbot")[0]["session_id"] == "2219"  # the bridge's mark wins
    assert livehandoff.resolve(marked, "c755")[0]["session_id"] == "c755"  # an id still picks exactly
    assert livehandoff.resolve(rows, "nobody")[1]["code"] == "unknown_session"


def test_hand_to_by_a_shared_name_goes_to_the_persona():
    w = World()
    ROWS.append({"session_id": "job-1", "name": "Trail Bot 1a2b", "persona": "Trail Bot", "live": True,
                 "machine": "studiomac", "persona_main": False})
    try:
        ROWS[2]["persona"], ROWS[2]["persona_main"] = "Trail Bot", True
        out = run(tools(w), "hand_to", agent="trail bot", topic="the trail report")
        assert out["ok"] and out["with"] == "Trail Bot"
    finally:
        ROWS.pop()
        ROWS[2].pop("persona"), ROWS[2].pop("persona_main")


def test_hand_back_switches_back_and_wakes_the_return_session():
    w = World(me="s-des")
    out = run(tools(w), "hand_back", summary="Use the teal logo, rounded.")
    assert out["ok"] and out["back_to"] == "operator" and out["woken"]
    post = next(b for m, p, b in w.calls if p == "/api/handoff/back")
    assert post["caller"]["session_id"] == "s-des" and post["summary"] == "Use the teal logo, rounded."
    wk = w.wakes[0]
    assert wk["to"] == "s-op" and wk["machine"] == "" and "Use the teal logo, rounded." in wk["text"]


def test_hand_back_late_goes_quietly():
    w = World(me="s-des")
    w.back = dict(w.back, late=True)
    out = run(tools(w), "hand_back", summary="two columns")
    assert out["ok"] and out["late"] and not w.wakes
    assert w.msgs[0]["wake"] is False and w.msgs[0]["to"] == "s-op"


def test_hand_back_late_tells_the_agent_he_was_not_moved():
    # Seen once: an agent was told the user had already moved on while the user sat on its screen.
    w = World(me="s-des")
    w.back = dict(w.back, late=True, why="elsewhere", how="switched_away")
    out = run(tools(w), "hand_back", summary="two columns")
    assert out["returned"] is False and "NOT switched back" in out["detail"] and "another session" in out["detail"]
    assert "not on the line" in out["say"]


def test_hand_back_late_return_wakes_the_return_session_like_a_live_one():
    # The user was back on the agent's screen: the bridge switched back (late_return), so the
    # return session is woken with the summary and the agent learns the user went back.
    w = World(me="s-des")
    w.back = dict(w.back, late=False, late_return=True, how="switched_away")
    out = run(tools(w), "hand_back", summary="two columns")
    assert out["returned"] is True and out["late_return"] and out["back_to"] == "operator"
    assert w.wakes and w.wakes[0]["to"] == "s-op" and "two columns" in w.wakes[0]["text"] and not w.msgs


BLOCKED = {"ok": False, "code": "blocked_on_prompt", "kind": "permission",
           "about": "MabelBot wants to run a command to query a database",
           "detail": "MabelBot is waiting on a permission prompt: MabelBot wants to run a command to query a database. "
                     "It cannot talk until that is answered, so he was not put through. Tell him to answer its card "
                     "first (Needs you), then hand him over again."}


def test_a_blocked_agent_is_not_put_through_and_the_caller_learns_what_it_asks():
    # The bridge reads the target's terminal first; blocked, it refuses before any switch
    w = World()
    real = w.http
    w.http = lambda m, p, b=None, t=30: BLOCKED if p in ("/api/handoff", "/api/handoff/prepare") and m == "POST" else real(m, p, b, t)
    t = tools(w)
    out = run(t, "hand_to", agent="Design Bot", topic="the posters")
    assert out["ok"] is False and out["code"] == "blocked_on_prompt" and out["about"].startswith("MabelBot wants to")
    assert "answer its card first" in out["message"] and not w.wakes
    out = run(t, "hand_prepare", agent="Trail Bot", topic="the trail report")
    assert out["code"] == "blocked_on_prompt" and not w.msgs  # never asked to prepare


def test_hand_back_refused_passes_the_bridge_words():
    w = World(me="s-trail")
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
