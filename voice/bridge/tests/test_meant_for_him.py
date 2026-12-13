"""Replies meant for him are never folded into "Background" (2026-11-30, the owner: [the owner's words, omitted]
): a reply that asks
him something or needs him (quietmode.needs_him), and a background task he started reporting
back (transcript.TaskChain, origin "result"). Examples are from three days of six busy sessions."""

import asyncio
import json

from app import quietmode as qm
from app.transcript import TaskChain, launch_ids, notification_tasks, read_transcript

from test_origin import FLEET_NUDGE, HUMAN_TYPED, _p
from test_relay import FakeTmux, _a, collect, make_mgr, tool_turn

END = {"type": "system", "subtype": "turn_duration"}


def test_needs_him_from_the_words():
    for text in ("Do you want those quotes kept, or reworded?",
                 "Which GitHub account should it live under: your personal one, or an organization?",
                 "Phone build 2611300949 is ready to install, and it was built without any dialog.",
                 "The clear wasn't approved in time. Still waiting on you for two things.",
                 "Your message to Miles is ready in the app. It only goes when you tap Send.",
                 "A fresh QR is open in Preview on redmac's screen. Scan it now.",
                 "Today is the Sunday you told Craig might work, and you haven't confirmed yet.",
                 "Requesting the clear now; you'll get a one-tap approval card.",
                 "Hi Casey, this is Sketch2CNC. Do you want to pay it, or have me re-lay the mic area?",
                 "Casey, should I go ahead?",
                 "Two choices for you when you're back: put the app work on CoinProjects or on LED PCB."):
        assert qm.needs_him(text), text
    for text in ("The swipe-cancel agent is still waiting on its regression check; nothing to report yet.",
                 "Security fix 176 is live and verified as of 7:33 PM.",
                 "You marked two items as not needing a response. Nothing needs you.",
                 "Got your yes via the operator. A read-only agent is now designing it.",
                 "The second screen now says \"Are you sure?\" with only \"sure\" underlined.",
                 "Run `git status?` and see https://example.com/a?b=1 for details.",
                 "```\nwhy?\n```",
                 "> Can you send the invoice?\nForwarded to PlannerBot.",
                 "It has one question for Casey, queued: where does the sound side live, Mandala or Teensy?",
                 "Coin Bot hit a permission prompt only Casey can tap, so it waits as his first item.",
                 "One question for him: remove his two older clips, or keep them?",
                 "[quiet] no FABCO reply yet", ""):
        assert qm.needs_him(text) is None, text
    assert qm.needs_him("One question for Ana: ok?", "Ana") is None
    assert qm.needs_him("Ana, ok?", "Ana") == "question"


def test_decide_needs_overrides_every_fold():
    for origin in ("agent", "routine", "answer", "him", None):
        for mark in (None, "quiet"):
            assert qm.decide(origin, mark, True, operator=True, needs="question") is False
    # a task he started reporting back is a reply to him; [quiet] still folds a progress note
    assert qm.decide("result", None, True) is False
    assert qm.decide("result", None, True, operator=True) is False
    assert qm.decide("result", "quiet", True) is True


def test_turn_mode_lifts_on_the_words():
    t = qm.TurnMode("agent", True)
    assert t.block("[quiet]\nBuild 12 is ready to install.") == "Build 12 is ready to install."
    assert t.quiet is False and t.fields() == {"needs": "needs you"}
    t = qm.TurnMode("routine", True)
    t.block("Checking the logs.")
    assert t.quiet is True
    t.block("Found it. Want me to deploy?")
    assert t.quiet is False and t.fields() == {"needs": "question"}
    t = qm.TurnMode("him", True)
    t.block("Do you want it?")
    assert t.fields() == {}  # already a reply to him: nothing to lift
    # a prepared live handoff opening (hand_ready first): [quiet] by design, never lifted
    t = qm.TurnMode("agent", True, handed=True)
    t.block("[quiet]\nVector here. Pay for the via fill, or re-lay the mic area?")
    assert t.quiet is True and t.fields() == {"quiet": True}


def _launch(tool_id):
    return _a(f"L-{tool_id}", [{"type": "tool_use", "id": tool_id, "name": "Agent", "input": {}}], "tool_use")


def _launched(tool_id, task_id, key="agentId"):
    return {"type": "user", "message": {"role": "user", "content": [
        {"tool_use_id": tool_id, "type": "tool_result",
         "content": [{"type": "text", "text": f"Async agent launched successfully.\n{key}: {task_id} (internal ID)"}]}]},
        "toolUseResult": {"isAsync": True, "status": "async_launched", key: task_id}}


def _note(task_id):
    return _p(f"<task-notification>\n<task-id>{task_id}</task-id>\n<status>completed</status>\n"
              "<result>done</result>\n</task-notification>", turnOrigin="task_notification",
              promptSource="system", origin={"kind": "task-notification"})


def _say(mid, text, stop="end_turn"):
    return _a(mid, [{"type": "text", "text": text}], stop)


def test_task_chain_his_turns_and_their_reports():
    assert launch_ids(_launched("toolu_A", "a1")) == {"toolu_A", "a1"}
    assert launch_ids(_p([{"type": "tool_result", "tool_use_id": "toolu_x", "content": "ok"}])) == set()
    assert notification_tasks(_note("a1")) == {"a1"} and notification_tasks(HUMAN_TYPED) == set()
    c = TaskChain()
    for r in (HUMAN_TYPED, _launch("toolu_A"), _launched("toolu_A", "a1"), END,  # he asked: a1 is his
              FLEET_NUDGE, _launch("toolu_B"), _launched("toolu_B", "b1", "backgroundTaskId"), END,  # the fleet's
              _note("a1"), _launch("toolu_C"), _launched("toolu_C", "c1"), END):  # a1's report started c1: his
        c.feed(r)
    assert c.his(_note("a1")) and c.his(_note("c1")) and not c.his(_note("b1")) and not c.his(HUMAN_TYPED)


def test_history_result_and_handoff_opening(tmp_path):
    p = tmp_path / "s.jsonl"
    recs = [HUMAN_TYPED, _launch("toolu_A"), _launched("toolu_A", "a1"), _say("h1", "An agent is on it."), END,
            FLEET_NUDGE, _launch("toolu_B"), _launched("toolu_B", "b1"), _say("f1", "Started the sync."), END,
            _note("a1"), _say("r1", "The fix is live on the bridge."), END,
            _note("a1"), _say("r2", "[quiet]\nStill running its checks."), END,
            _note("b1"), _say("r3", "The sync finished."), END,
            _note("b1"), _say("r4", "[quiet]\nBuild 7 is ready to install."), END,
            FLEET_NUDGE, _a("hr", [{"type": "tool_use", "id": "toolu_R", "name": "mcp__fleet__hand_ready",
                                    "input": {}}], "tool_use"),
            _say("o1", "[quiet]\nVector here. Pay for the fill, or re-lay?"), END]
    p.write_text("\n".join(json.dumps(r) for r in recs) + "\n")
    items = read_transcript(p, 50)
    replies = [i for i in items if i["role"] == "assistant"]
    assert [r.get("origin") for r in replies] == [None, "agent", "result", "result", "routine", "routine", "agent"]
    assert replies[-1].get("handed") is True
    out = [r for r in qm.apply_history([dict(i) for i in items], True) if r["role"] == "assistant"]
    assert [bool(r.get("quiet")) for r in out] == [False, True, False, True, True, False, True]
    assert not any("handed" in r for r in out)


async def _relay(tmp_path, jsonl):
    m = make_mgr(tmp_path, FakeTmux(jsonl, tool_turn, delay=0.01))
    q = m.subscribe("relay-1")
    await m.send("relay-1", "what is the board status")
    await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=8)
    await asyncio.sleep(0.7)
    m.sessions["relay-1"].last_voice_at = 0.0  # no voice follow-up: only the new rules lift

    async def turn(*recs):
        with open(jsonl, "a") as fh:
            for r in recs:
                fh.write(json.dumps(r) + "\n")
        return await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=5)
    return m, turn


async def test_follower_lifts_his_work_and_his_questions(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    m, turn = await _relay(tmp_path, jsonl)
    await turn(HUMAN_TYPED, _launch("toolu_A"), _launched("toolu_A", "a1"), _say("h1", "An agent is on it."), END)
    evs = await turn(_note("a1"), _say("r1", "The fix is live on the bridge."), END)
    st = next(e for e in evs if e["type"] == "turn_start")
    assert st["origin"] == "result" and not st.get("quiet") and any(e["type"] == "sentence" for e in evs)
    evs = await turn(_note("a1"), _say("r2", "[quiet]\nStill running its checks."), END)
    assert not any(e["type"] == "sentence" for e in evs) and evs[-1]["quiet"] is True
    # a fleet wake that asks him something: never folded, even marked [quiet]
    evs = await turn(FLEET_NUDGE, _say("f1", "[quiet]\nShould I order the boards now?"), END)
    assert any(e["type"] == "sentence" for e in evs) and not any(e.get("quiet") for e in evs)
    assert evs[-1]["needs"] == "question"
    # a later block that needs him lifts the rest of a quiet turn
    evs = await turn(FLEET_NUDGE, _say("f2", "Checking the order page.", "tool_use"),
                     _say("f3", "Build 9 is ready to install."), END)
    assert [e["text"] for e in evs if e["type"] == "sentence"] == ["Build 9 is ready to install."]
    assert not evs[-1].get("quiet")
    # after hand_ready, its [quiet] opening stays folded and unspoken
    evs = await turn(FLEET_NUDGE, _a("hr", [{"type": "tool_use", "id": "toolu_R", "name": "mcp__fleet__hand_ready",
                                             "input": {}}], "tool_use"),
                     _say("o1", "[quiet]\nVector here. Pay for the fill, or re-lay?"), END)
    assert not any(e["type"] == "sentence" for e in evs) and evs[-1]["quiet"] is True
    await m.shutdown()


async def test_follower_seeds_tasks_started_before_it(tmp_path):
    """A bridge restart mid-job: the launch is before the follower's start, its report after."""
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("".join(json.dumps(r) + "\n" for r in (
        HUMAN_TYPED, _launch("toolu_A"), _launched("toolu_A", "a9"), _say("h1", "An agent is on it."), END)))
    m, turn = await _relay(tmp_path, jsonl)
    evs = await turn(_note("a9"), _say("r9", "The fix is live."), END)
    assert next(e for e in evs if e["type"] == "turn_start")["origin"] == "result"
    assert any(e["type"] == "sentence" for e in evs)
    await m.shutdown()
