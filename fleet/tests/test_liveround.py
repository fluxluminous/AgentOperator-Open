"""The live Lightning round, fleet side (L-240, Dec 9, 2026; fleet/liveround.py): the prepare message
carries the whole instruction, round_ready posts the agent's opening to the bridge, and fleet.py
round-prepare sends every target through the refresh's path (_loops_tell). Fakes only: no session,
inbox, ssh or bridge is touched.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_liveround.py -q
"""
import json
import sys
import threading
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import liveround  # noqa: E402


class MCP:
    def __init__(self):
        self.tools = {}

    def tool(self):
        def deco(fn):
            self.tools[fn.__name__] = fn
            return fn
        return deco


ROWS = [{"session_id": "s-vec", "name": "Sketch to CNC", "machine": "bluemac", "voice": "am_eric", "speed": 1.5},
        {"session_id": "s-op", "name": "operator", "machine": "redmac"}]


def world(me="s-vec", ready_out=None):
    calls = []

    def http(method, path, body=None, timeout=30):
        calls.append((method, path, body))
        if path == "/api/sessions":
            return ROWS
        if path == "/api/round/ready":
            return ready_out if ready_out is not None else {"ok": True, "status": "ready", "n": 1}
        return {"ok": False}
    mcp = MCP()
    liveround.register(mcp, http, lambda sender: {"session_id": me} if me else {})
    return mcp.tools, calls


def test_prepare_text_carries_the_whole_instruction():
    t = liveround.prepare_text("Casey", "Sketch to CNC", [{"id": "L-3", "title": "Via fill"}, {"id": "L-7", "title": ""}])
    assert t.startswith("[lightning round: prepare] Casey just started Lightning round")
    assert "L-3 (Via fill); L-7" in t
    for must in ("round_ready(opening=..., loop=...)", "round_ready(nothing=true)", "[quiet]", "OPEN_LOOPS.md",
                 "within a minute", "Do not introduce yourself or say your name", "app note that quotes your opening", "later pass"):
        assert must in t, must
    assert "—" not in t  # no em dashes


def test_prepare_text_asks_for_the_next_opening_after_his_answer():
    # Dec 9, 9:05 PM (Casey)
    # the round ran dry with nine loops open because the message only said "you may call
    # round_ready again" and no agent did. Now it is part of the instruction, in that same turn.
    t = liveround.prepare_text("Casey", "DeskBot", [{"id": "L-59", "title": "Booth"}])
    assert "you may call" not in t
    assert "then in that same turn call round_ready again with your next opening" in t
    assert "he moves on to the next agent as he sends it" in t
    assert "—" not in t


def test_prepare_reply_never_repeats_the_opening():
    # Dec 9, 6:53 PM: each agent wrote "[quiet]" and its opening as its reply; the page made that reply
    # a stop of its own (in the agent's place, so the opening itself was never presented) and the
    # fleet's turn-end check read it as a new question ("DemoBot blocked: Start DemoBot app redesign
    # talk now, or pick a time?"), said to him as a line. The reply is now a fixed, question-free note.
    t = liveround.prepare_text("Casey", "DemoBot", [{"id": "L-58", "title": "App redesign"}])
    assert "[quiet] alone on the first line and Opening ready." in t
    assert "do not repeat the opening" in t
    assert "under it, your opening" not in t
    tools, _ = world()
    out = json.loads(tools["round_ready"](opening="DemoBot here. Redesign talk now?", loop="L-58"))
    assert "[quiet] alone on its line and Opening ready. under it" in out["say"] and "same opening" not in out["say"]
    assert "[quiet] alone on its line and Nothing for him. under it" in json.loads(tools["round_ready"](nothing=True))["say"]


def test_prepare_reply_puts_the_quiet_marker_alone_on_its_line():
    # Dec 9, 7:48 PM, SproutBot: told to write "the line [quiet] Opening ready.", it did, on one line;
    # a marker counts only alone on its line (web background.js parseMarker), so "[quiet] Opening
    # ready." was shown as a reply and spoken to him. Every instruction now puts [quiet] on its own line.
    t = liveround.prepare_text("Casey", "SproutBot", [{"id": "L-1", "title": "Coaching hour"}])
    assert "the line [quiet] Opening ready." not in t and "line [quiet] Nothing for him." not in t
    tools, _ = world()
    for out in (tools["round_ready"](opening="SproutBot here. Thursday at 4?", loop="L-1"), tools["round_ready"](nothing=True)):
        say = json.loads(out)["say"]
        assert "line [quiet] Opening ready." not in say and "line [quiet] Nothing for him." not in say


def test_prepare_reply_adds_nothing_after_the_line():
    # Dec 15, 10:28 AM, PostBot: his own message reached it during the prepare turn and it wrote
    # "[quiet]", "Opening ready." and then a question for him in the same reply; the page took the
    # whole turn for the prepare line and the question was never spoken. The agent now answers such
    # a message as an ordinary reply instead.
    t = liveround.prepare_text("Casey", "PostBot", [{"id": "L-78", "title": "Viewing"}])
    assert "add nothing after Opening ready." in t and "answer it instead as an ordinary reply" in t
    tools, _ = world()
    for out in (tools["round_ready"](opening="Send the decline?", loop="L-78"), tools["round_ready"](nothing=True)):
        say = json.loads(out)["say"]
        assert "nothing after it" in say and "answer it instead as an ordinary reply" in say


def test_loops_text_caps_and_cleans():
    many = [{"id": f"L-{i}", "title": "x\ny"} for i in range(15)]
    s = liveround.loops_text(many)
    assert s.count("L-") == liveround.MAX_LOOPS_LISTED and s.endswith("and 3 more") and "\n" not in s
    assert liveround.loops_text([]) == "(your loops that wait on him)"


def test_round_ready_posts_the_opening_with_the_callers_voice():
    tools, calls = world()
    out = json.loads(tools["round_ready"](opening="  Vector here.\nVia fill, or re-lay?  ", loop="L-3"))
    assert out["ok"] and out["ready"] and "[quiet]" in out["say"]
    post = [c for c in calls if c[1] == "/api/round/ready"][0][2]
    assert post == {"caller": {"session_id": "s-vec", "name": "Sketch to CNC", "machine": "bluemac"},
                    "opening": "Vector here.\nVia fill, or re-lay?", "loop": "L-3", "nothing": False,
                    "voice": "am_eric", "speed": 1.5}


# Casey, Dec 10, 2026, 11:08 AM (an agent's long opening ended in the app):
# The opening was cut to 320 characters with "..." here, before the bridge saw it.
NOTICE = ("Here's the bakery's winter notice in your words:\n```copy\nDear customers, thank you for your patience! "
         "The new oven arrived late and we have been baking around the clock to catch up on every order. The rye "
         "and the seeded loaves return on Saturday, the holiday stollen can be ordered from Monday, and the shop "
         "keeps its short hours until the end of the month.\n```\nPin that on the door?")


def test_round_ready_sends_a_long_opening_whole_with_its_copy_block():
    tools, calls = world()
    assert len(NOTICE) > 320
    assert json.loads(tools["round_ready"](opening=NOTICE, loop="gm-1"))["ok"]
    sent = [c for c in calls if c[1] == "/api/round/ready"][0][2]["opening"]
    assert sent == NOTICE and "..." not in sent and sent.count("```") == 2


def test_round_ready_refuses_a_runaway_opening_and_cuts_nothing():
    tools, calls = world()
    out = json.loads(tools["round_ready"](opening="word " * 5000, loop="L-1"))
    assert out["code"] == "too_long" and "Nothing was kept" in out["message"]
    assert not [c for c in calls if c[1] == "/api/round/ready"]
    assert json.loads(tools["round_ready"](opening="x" * liveround.MAX_OPENING))["ok"]


def test_round_ready_nothing_and_refusals():
    tools, calls = world()
    out = json.loads(tools["round_ready"](nothing=True))
    assert out["ok"] and out["nothing"]
    assert [c for c in calls if c[1] == "/api/round/ready"][0][2]["opening"] == ""
    assert json.loads(tools["round_ready"]())["code"] == "bad_args"
    tools, _ = world(ready_out={"ok": False, "code": "not_asked", "detail": "Nobody asked you."})
    assert json.loads(tools["round_ready"](opening="Hi."))["message"] == "Nobody asked you."
    tools, _ = world(ready_out={"ok": False, "code": "http_404"})
    assert json.loads(tools["round_ready"](opening="Hi."))["code"] == "bridge_needs_update"
    tools, _ = world(me="")
    assert json.loads(tools["round_ready"](opening="Hi."))["code"] == "bad_args"
    tools, _ = world(me="")
    assert json.loads(tools["round_ready"](opening="Hi.", sender="operator"))["ok"]


def test_round_prepare_sends_each_target_once_through_the_refresh_path(monkeypatch):
    import fleet
    logged = []
    monkeypatch.setattr(fleet, "_loop_gate_log", logged.append)
    monkeypatch.setattr(fleet, "_loops_cfg", lambda: {"refresh_wake": True})
    sent = []

    def tell(agent, machine, text, wake, kind):
        sent.append((agent, machine, wake, kind, text))
        if agent == "Ghost":
            return {"ok": False, "why": "no session for Ghost on redmac"}
        if machine == "bluemac":
            t = threading.Thread(target=lambda: None)
            t.start()
            return t
        return {"ok": True, "sid": "biz-1"}
    targets = [{"agent": "DeskBot", "machine": "redmac", "loops": [{"id": "L-1", "title": "Finish"}]},
               {"agent": "Vector", "machine": "bluemac", "name": "Sketch to CNC", "loops": [{"id": "L-3"}]},
               {"agent": "DeskBot", "machine": "redmac", "loops": []},
               {"agent": "Ghost", "machine": "redmac", "loops": [{"id": "L-9"}]},
               {"nope": 1}]
    res = fleet._round_prepare(targets, "r1", tell=tell, owner="Casey")
    assert res["asked"] == ["DeskBot", "Vector"] and res["failed"] == {"Ghost": "no session for Ghost on redmac"}
    assert [(a, m, w, k) for a, m, w, k, _ in sent] == [("DeskBot", "redmac", True, "round-prepare"),
                                                        ("Vector", "bluemac", True, "round-prepare"),
                                                        ("Ghost", "redmac", True, "round-prepare")]
    assert "L-1 (Finish)" in sent[0][4] and "Do not introduce yourself" in sent[1][4] and " here. " not in sent[1][4]
    assert [r["event"] for r in logged] == ["round-prepare-asked", "round-prepare-asked", "round-prepare-failed"]
    assert logged[0]["round"] == "r1" and logged[0]["ids"] == ["L-1"]


def test_round_prepare_cli_is_the_bridges_only(monkeypatch, capsys):
    import fleet
    monkeypatch.setattr(fleet, "_loop_refresh_caller_ok", lambda carried="": False)
    fleet.cmd_round_prepare(["--targets", "[]"])
    assert json.loads(capsys.readouterr().out)["ok"] is False
    monkeypatch.setattr(fleet, "_loop_refresh_caller_ok", lambda carried="": True)
    fleet.cmd_round_prepare(["--targets", "{}"])
    assert "JSON list" in json.loads(capsys.readouterr().out)["error"]
    monkeypatch.setattr(fleet, "_round_prepare", lambda t, rid: {"ok": True, "asked": [], "n": len(t), "rid": rid})
    fleet.cmd_round_prepare(["--targets", "[{\"agent\": \"A\"}]", "--round", "r9"])
    assert json.loads(capsys.readouterr().out) == {"ok": True, "asked": [], "n": 1, "rid": "r9"}


# The agents that own them are asked to prepare.
ITEMS = [{"id": "book-dentist", "title": "Book the dentist", "kind": "to-do"},
         {"id": "clara-reply", "title": "Reply to Clara", "kind": "to-do"}]


def test_prepare_text_names_the_list_items_next_to_the_loops():
    t = liveround.prepare_text("Casey", "DemoBot", [{"id": "L-58", "title": "App redesign"}], ITEMS)
    assert "These open loops of yours wait on him: L-58 (App redesign)." in t
    assert "to-do book-dentist (Book the dentist); to-do clara-reply (Reply to Clara)" in t
    assert "The app never reads these items to him itself" in t and "DemoBot here." not in t
    assert "a clear yes to that exact step" in t  # nothing is done on an unclear answer
    only = liveround.prepare_text("Casey", "DemoBot", [], ITEMS)
    assert "open loops of yours" not in only and "(your loops that wait on him)" not in only
    assert "These items of his to-do list are yours to bring him: to-do book-dentist" in only
    plain = liveround.prepare_text("Casey", "Vector", [{"id": "L-3", "title": "Via"}])
    assert "never reads these items" not in plain and "L-3 (Via)" in plain
    assert "—" not in t


def test_an_unknown_item_kind_reads_as_to_do():
    assert liveround.items_text([{"id": "x-1", "kind": "errand", "title": "Hardware"}]) == "to-do x-1 (Hardware)"


def test_round_ready_keeps_a_list_items_whole_id():
    tools, calls = world()
    json.loads(tools["round_ready"](opening="DemoBot here. Book it?", loop="td-17874226876-2026-11-23-l1"))
    post = [c for c in calls if c[1] == "/api/round/ready"][0][2]
    assert post["loop"] == "td-17874226876-2026-11-23-l1"


def test_round_prepare_passes_the_items(monkeypatch):
    import fleet
    monkeypatch.setattr(fleet, "_loop_gate_log", lambda row: None)
    monkeypatch.setattr(fleet, "_loops_cfg", lambda: {"refresh_wake": True})
    sent = []
    res = fleet._round_prepare([{"agent": "DemoBot", "machine": "redmac", "loops": [], "items": ITEMS}], "r2",
                               tell=lambda a, m, text, w, k: sent.append(text) or {"ok": True}, owner="Casey")
    assert res["asked"] == ["DemoBot"] and "to-do book-dentist (Book the dentist)" in sent[0]
    assert res["events"][0]["ids"] == ["book-dentist", "clara-reply"]


# Dec 9, 2026, late evening: an ask or a hard block is no round stop by itself since 9:45 PM (its
# headline is never said in a round), so its agent is asked to prepare, first, with its asks named by
# id and short title. Old: prepare_text took no asks, so the agent never heard of them here.
ASKS = [{"id": "A-131", "title": "Join the test board to the shop Wi-Fi", "kind": "block"},
        {"id": "A-129", "title": "The Zierick email", "kind": "ask"},
        {"id": "", "title": "Approve the booth invoice?", "kind": "waiting"}]


def test_prepare_text_names_the_asks_and_blocks_first():
    t = liveround.prepare_text("Casey", "Sketch to CNC", [{"id": "L-4", "title": "Via fill"}], None, ASKS)
    assert ("These wait on him now: hard block A-131 (Join the test board to the shop Wi-Fi); ask A-129 "
            "(The Zierick email); your last reply, which the fleet reads as waiting on him (Approve the booth "
            "invoice?).") in t
    assert t.index("These wait on him now") < t.index("These open loops of yours wait on him: L-4 (Via fill).")
    assert "A hard block comes first: if one is still open, your opening is about it." in t
    # What the agent is told about recording his answer: the fleet does it from his words in the chat;
    # never owner_answered (the operator's tool only).
    assert "the fleet records it against that ask itself" in t and "unblocked()" in t
    assert "owner_answered" not in t
    assert "such as L-3 or A-12" in t
    only = liveround.prepare_text("Casey", "Sketch to CNC", [], None, ASKS[:1])
    assert "(your loops that wait on him)" not in only and "open loops of yours" not in only
    assert "hard block A-131" in only
    plain = liveround.prepare_text("Casey", "Vector", [{"id": "L-3", "title": "Via"}])
    assert "A hard block comes first" not in plain and "These wait on him now" not in plain
    assert "—" not in t


def test_round_prepare_passes_the_asks(monkeypatch):
    import fleet
    monkeypatch.setattr(fleet, "_loop_gate_log", lambda row: None)
    monkeypatch.setattr(fleet, "_loops_cfg", lambda: {"refresh_wake": True})
    sent = []
    res = fleet._round_prepare([{"agent": "sketch2cnc", "machine": "bluemac", "loops": [], "asks": ASKS}], "r3",
                               tell=lambda a, m, text, w, k: sent.append(text) or {"ok": True}, owner="Casey")
    assert res["asked"] == ["sketch2cnc"] and "hard block A-131 (Join the test board" in sent[0]
    assert res["events"][0]["ids"] == ["A-131", "A-129", "waiting"]


HOME = {"place": "home", "line": "Where he is now: at home. He can talk, look at and tap his phone and do computer "
                                 "work at a Mac; he cannot do hands-on work at the shop (hardware, the shop Macs)."}


def test_prepare_text_says_where_he_is_and_to_fit_it():
    """Dec 10 (Casey)
    the bridge's line is said, and step 2 asks for what fits there."""
    t = liveround.prepare_text("Casey", "TeamClip", [{"id": "L-7", "title": "Finish migration"}], where=HOME)
    assert HOME["line"] in t and t.index(HOME["line"]) < t.index("Do this now")
    assert "thing you still need from him that he can settle where he is now. Never ask for anything that needs " \
           "him somewhere else" in t
    assert "round_ready(nothing=true) and keep the loop open with a bulleted Context line (such as `- Context: shop`)" in t
    assert "—" not in t


def test_prepare_text_keeps_the_macs_sentence_whole():
    """Dec 10 (Casey)
    the bridge adds which Macs are with him to the same line; it is kept whole, not cut."""
    macs = (" Macs with him: bluemac and graymac. Not with him: redmac, goldmac and greenmac (at the shop); "
            "silvermac (somewhere else); studiomac and spare-mini (where unknown).")
    w = dict(HOME, line=HOME["line"] + macs)
    assert len(w["line"]) > 300
    t = liveround.prepare_text("Casey", "TeamClip", [{"id": "L-7", "title": "Finish migration"}], where=w)
    assert w["line"] in t and "settle where he is now" in t


def test_prepare_text_unknown_or_missing_where():
    unknown = {"place": "unknown", "line": "Where he is now: unknown (the app cannot tell right now)."}
    t = liveround.prepare_text("Casey", "X", [{"id": "L-1", "title": "a"}], where=unknown)
    assert unknown["line"] in t and "settle where he is now" not in t  # nothing ruled out when unknown
    before = liveround.prepare_text("Casey", "X", [{"id": "L-1", "title": "a"}])
    assert "Where he is now" not in before and "settle where he is now" not in before
    # anything not in the bridge's shape is dropped (never a place name smuggled in another field)
    for bad in ({"place": "Elm St", "line": "Where he is now: at 12 Elm St."}, {"place": "home", "line": "at home"},
                "Where he is now: at home.", None):
        assert liveround.prepare_text("Casey", "X", [], where=bad) == liveround.prepare_text("Casey", "X", [])


def test_round_prepare_passes_where(monkeypatch):
    import fleet
    monkeypatch.setattr(fleet, "_loop_gate_log", lambda row: None)
    monkeypatch.setattr(fleet, "_loops_cfg", lambda: {"refresh_wake": True})
    sent = []
    fleet._round_prepare([{"agent": "TeamClip", "machine": "greenmac", "loops": [{"id": "L-7", "title": "x"}],
                           "where": HOME}], "r4", tell=lambda a, m, text, w, k: sent.append(text) or {"ok": True},
                         owner="Casey")
    assert HOME["line"] in sent[0]


def test_round_ready_takes_an_ask_id():
    tools, calls = world()
    json.loads(tools["round_ready"](opening="Sketch to CNC here. Wi-Fi?", loop="A-131"))
    assert [c for c in calls if c[1] == "/api/round/ready"][0][2]["loop"] == "A-131"
    assert "(A-12)" in tools["round_ready"].__doc__


# ---------- the number is true: "nothing" must be honest (Casey, Dec 10, 2026) ----------
# 12:20 PM: the bolt said 3, all three loops of The Surveyor, which had said nothing because it was
# busy, and the round had nowhere to go.

def world_still(still_rows, ready_out):
    calls = []

    def http(method, path, body=None, timeout=30):
        calls.append((method, path, body))
        if path == "/api/sessions":
            return ROWS
        if path == "/api/round/ready":
            return ready_out
        return {"ok": False}
    mcp = MCP()
    liveround.register(mcp, http, lambda sender: {"session_id": "s-vec", "name": "Sketch to CNC"},
                       user=lambda: "Casey", still=lambda me: still_rows)
    return mcp.tools, calls


def test_nothing_sends_the_loops_that_still_count_and_a_refusal_names_them():
    tools, calls = world_still([{"id": "L-3", "context": "voice"}, {"id": "L-7"}],
                               {"ok": False, "code": "unsettled", "left": [{"id": "L-3", "title": "Via fill"}],
                                "detail": "These loops still count"})
    out = json.loads(tools["round_ready"](nothing=True))
    body = [c for c in calls if c[1] == "/api/round/ready"][0][2]
    assert body["nothing"] is True and body["still"] == [{"id": "L-3", "context": "voice"}, {"id": "L-7"}]
    assert out["ok"] is False and out["code"] == "unsettled" and out["left"] == ["L-3"]
    m = out["message"]
    assert "L-3 (Via fill)" in m and "Casey" in m and "loop_defer" in m and "someday" in m and "Waits on" in m
    assert "round_ready(nothing=true) again" in m and "\u2014" not in m


def test_nothing_accepted_when_every_loop_is_settled_and_an_opening_sends_no_still():
    tools, calls = world_still([], {"ok": True, "status": "nothing", "n": 0})
    out = json.loads(tools["round_ready"](nothing=True))
    assert out["ok"] and out["nothing"]
    assert [c for c in calls if c[1] == "/api/round/ready"][0][2]["still"] == []
    tools, calls = world_still([{"id": "L-3"}], {"ok": True, "status": "ready", "n": 1})
    json.loads(tools["round_ready"](opening="Matte or gloss?", loop="L-3"))
    assert "still" not in [c for c in calls if c[1] == "/api/round/ready"][0][2]


def test_nothing_when_the_fleet_cannot_tell_is_sent_as_before():
    tools, calls = world_still(None, {"ok": True, "status": "nothing", "n": 0})
    assert json.loads(tools["round_ready"](nothing=True))["ok"]
    assert "still" not in [c for c in calls if c[1] == "/api/round/ready"][0][2]


def test_prepare_text_says_every_loop_counts_and_when_nothing_is_allowed():
    t = liveround.prepare_text("Casey", "X", [{"id": "L-3", "title": "Via fill"}])
    assert liveround.COUNTS.strip() in t and "the fleet refuses nothing while one still counts" in t
    assert "call loop_defer with that time" in t and "once none of your loops still counts" in t
    assert "If nothing needs him now" not in t
    only_items = liveround.prepare_text("Casey", "X", [], items=[{"id": "m-1", "title": "Sam", "kind": "to-do"}])
    assert "If nothing needs him now, call round_ready(nothing=true) instead." in only_items
    assert liveround.COUNTS.strip() not in only_items


def test_an_old_loop_is_named_first_and_marked(monkeypatch):
    from datetime import date as _d

    class D(_d):
        @classmethod
        def today(cls):
            return _d(2026, 12, 10)
    monkeypatch.setattr(liveround, "date", D)
    t = liveround.prepare_text("Casey", "X", [{"id": "L-9", "title": "New", "since": "2026-12-08"},
                                              {"id": "L-2", "title": "Domain", "since": "2026-11-02"}])
    assert "L-2 (Domain; old, open since Nov 2); L-9 (New)" in t
    assert "A loop marked old has waited on him 30 days or more: lead with it" in t
    t2 = liveround.prepare_text("Casey", "X", [{"id": "L-9", "title": "New", "since": "2026-12-08"}])
    assert "marked old" not in t2


def test_round_still_reads_the_callers_own_file(tmp_path, monkeypatch):
    import fleet
    f = tmp_path / "Vec"
    f.mkdir()
    (f / "OPEN_LOOPS.md").write_text(
        "# Open loops\n\n## Open\n\n"
        "### L-1 Counts\n- Waits on: Casey\n- Since: 2026-12-01\n- Closes when: he picks\n- Context: shop\n- Status: open\n\n"
        "### L-2 Put off\n- Waits on: Casey\n- Since: 2026-12-01\n- Closes when: x\n"
        "- Deferred until: 2099-01-02 (by Vec, 2026-12-10; he said later)\n- Status: open\n\n"
        "### L-3 Someday\n- Waits on: Casey\n- Since: 2026-12-01\n- Closes when: x\n- Status: someday\n\n"
        "### L-4 Re-pointed\n- Waits on: self\n- Since: 2026-12-01\n- Closes when: x\n- Status: open\n\n"
        "### L-5 Blocked\n- Waits on: Casey\n- Blocked by: DemoBot (the reply)\n- Since: 2026-12-01\n- Closes when: x\n- Status: open\n\n"
        "### L-6 To-do: buy solder\n- Waits on: Casey\n- Since: 2026-12-01\n- Closes when: x\n- Status: open\n\n"
        "### L-7 Also counts\n- Waits on: Casey\n- Since: 2026-11-01\n- Closes when: x\n- Status: open\n\n"
        "## Closed\n\n### L-8 Done\n- Waits on: Casey\n- Since: 2026-12-01\n- Closes when: x\n- Status: closed 2026-12-09 by Vec\n")
    monkeypatch.setattr(fleet, "_personas", lambda: {"s-vec": {"name": "Vec", "cwd": str(f)}})
    monkeypatch.setattr(fleet, "_owner_name_known", lambda: "Casey")
    got = fleet._round_still({"trust": "verified", "name": "Vec"})
    assert [x["id"] for x in got] == ["L-1", "L-7"]
    assert "shop" in (got[0].get("context"), got[0].get("context_raw"))
    assert fleet._round_still({"name": ""}) is None
    assert fleet._round_still({"name": "Nobody"}) is None


# The re-ask gates (Dec 12, 2026; bridge app/roundgates.py).
# The bridge refuses a repeat of an
# answered opening or of the agent's own reply; the tool passes the refusal on with his answer, takes
# new_because after two refusals, and passes on the bridge's cross-agent warning.
def test_round_ready_passes_a_repeat_refusal_with_his_answer():
    tools, _ = world(ready_out={"ok": False, "code": "repeat_answered", "answer": "Can I do it from my phone instead?",
                                "similar": 1.0, "answered_at": 1797118653.0,
                                "detail": 'Not kept: you asked this before and Casey answered it at 5:37 PM today: '
                                          '"Can I do it from my phone instead?". Use that answer instead of asking again.'})
    out = json.loads(tools["round_ready"](opening="When you are next at a Mac ...", loop="L-70"))
    assert out == {"ok": False, "code": "repeat_answered",
                   "message": 'Not kept: you asked this before and Casey answered it at 5:37 PM today: '
                              '"Can I do it from my phone instead?". Use that answer instead of asking again.',
                   "answer": "Can I do it from my phone instead?", "similar": 1.0}


def test_round_ready_sends_new_because_and_passes_a_warning():
    tools, calls = world(ready_out={"ok": True, "status": "ready", "n": 2, "warning": "Kept, but DeskBot asked "
                                    "nearly the same question and Casey answered it at 5:10 PM today."})
    out = json.loads(tools["round_ready"](opening="Chase again?", loop="L-70", new_because="  The phone app now  has Banking "))
    assert out["ok"] and out["warning"].startswith("Kept, but DeskBot")
    post = [c for c in calls if c[1] == "/api/round/ready"][0][2]
    assert post["new_because"] == "The phone app now has Banking"
    tools, calls = world()
    tools["round_ready"](opening="Hi.")
    tools["round_ready"](nothing=True, new_because="x")
    assert all("new_because" not in c[2] for c in calls if c[1] == "/api/round/ready")
    doc = tools["round_ready"].__doc__
    assert "repeat_answered" in doc and "new_because" in doc


def test_poke_sends_each_agent_once_through_the_prepare_path(monkeypatch):
    """Poke agents (Casey, Dec 17, 2026): the poke message, marked, through _loops_tell kind poke."""
    import fleet
    logged = []
    monkeypatch.setattr(fleet, "_loop_gate_log", logged.append)
    sent = []

    def tell(agent, machine, text, wake, kind):
        sent.append((agent, machine, wake, kind, text))
        if agent == "Ghost":
            return {"ok": False, "why": "no session for Ghost on redmac"}
        return {"ok": True, "sid": "s-1"}
    res = fleet._poke_agents([{"agent": "DeskBot", "machine": "redmac"}, {"agent": "deskbot", "machine": "redmac"},
                       {"agent": "Ghost", "machine": "redmac"}, {"nope": 1}], tell=tell, owner="Casey")
    assert res["asked"] == ["DeskBot"] and res["failed"] == {"Ghost": "no session for Ghost on redmac"}
    assert [(a, w, k) for a, _, w, k, _ in sent] == [("DeskBot", True, "poke"), ("Ghost", True, "poke")]
    text = sent[0][4]
    assert text.split("\n")[0] == "[poke: what do you need]"
    assert "Casey just pressed Poke agents" in text and "ask_owner" in text and "blocked_on_owner" in text
    assert "[quiet]" in text and "Nothing needed." in text and "Never restate an ask that is already open" in text
    assert "—" not in text
    assert [r["event"] for r in logged] == ["poke-asked", "poke-failed"]


def test_poke_cli_is_the_bridges_only(monkeypatch, capsys):
    import fleet
    monkeypatch.setattr(fleet, "_loop_refresh_caller_ok", lambda carried="": False)
    fleet.cmd_poke(["--targets", "[]"])
    assert "only the voice bridge" in capsys.readouterr().out


def test_poke_rule_rides_the_open_loops_block():
    import loops
    assert "`[poke: what do you need]` means OWNER pressed Poke agents" in loops._BLOCK_TEMPLATE
