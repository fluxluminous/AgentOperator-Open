"""Who started a turn (transcript.prompt_origin), on history and on the live stream.

Fixture records are scrubbed copies of the shapes measured in real transcripts on
2026-11-11 (Claude Code 2.1.3xx): only the fields that matter, invented words."""

import asyncio
import json
from pathlib import Path

from app.receipts import KEEP_TURNS, ReceiptStore
from app.transcript import prompt_origin, read_transcript

from test_relay import FakeTmux, _a, collect, make_mgr, tool_turn


def _p(text, **kw):
    return {"type": "user", "message": {"role": "user", "content": text}, **kw}


# One record per origin class, as Claude Code writes them today (turnOrigin present).
HUMAN_TYPED = _p("how is the board?", turnOrigin="human", promptSource="typed", origin={"kind": "human"})
HUMAN_QUEUED = _p("and the dowels?", turnOrigin="human", promptSource="queued", origin={"kind": "human"})
APP_SENT = _p("[voice: Casey heard the first sentence] next one", turnOrigin="human", promptSource="typed",
              origin={"kind": "human"})
SCHEDULED = _p("Watch the order page. If nothing is new, reply with one word.", turnOrigin="scheduled",
               promptSource="system", isMeta=True, wakeupSource="schedule_wakeup", scheduledTaskId="t1")
TASK_NOTE = _p("<task-notification>job done</task-notification>", turnOrigin="task_notification",
               promptSource="system", origin={"kind": "task-notification"})
PEER = _p("can you check the BOM?", turnOrigin="peer", promptSource="system", isMeta=True,
          origin={"kind": "peer", "from": "x", "name": "SproutBot"})
CHANNEL = _p('<channel source="telegram">log my walk</channel>', turnOrigin="peer", promptSource="system",
             isMeta=True, origin={"kind": "channel", "server": "plugin:telegram:telegram"})
FLEET_TYPED = _p("[fleet · from operator] status please", turnOrigin="human", promptSource="typed",
                 origin={"kind": "human"})
FLEET_NUDGE = _p("[fleet] You have 2 unread fleet inbox messages; they arrive with this prompt.",
                 turnOrigin="human", promptSource="typed", origin={"kind": "human"})
SYSTEM = _p("[Cross-session note] something", turnOrigin="system", promptSource="system")
# Records inside a turn: they never change who started it.
IMAGE_META = _p("[Image #1]", isMeta=True)
REMINDER = _p("<system-reminder>x</system-reminder>", isMeta=True)
TOOL_RESULT = _p([{"type": "tool_result", "content": "ok"}])
INTERRUPT = _p("[Request interrupted by user]")
QUEUED_HUMAN = {"type": "attachment", "attachment": {"type": "queued_command", "prompt": "stop that",
                                                      "commandMode": "prompt", "origin": {"kind": "human"}}}
QUEUED_TASK = {"type": "attachment", "attachment": {"type": "queued_command", "prompt": "<task-notification>",
                                                     "commandMode": "task-notification",
                                                     "origin": {"kind": "task-notification"}}}


def test_prompt_origin_per_class():
    assert prompt_origin(HUMAN_TYPED) == "him"
    assert prompt_origin(HUMAN_QUEUED) == "him"
    assert prompt_origin(APP_SENT) == "him"
    assert prompt_origin(CHANNEL) == "him"  # his Telegram message, as today
    assert prompt_origin(SCHEDULED) == "routine"
    assert prompt_origin(TASK_NOTE) == "routine"
    assert prompt_origin(SYSTEM) == "routine"
    assert prompt_origin(PEER) == "agent"
    assert prompt_origin(FLEET_TYPED) == "agent"
    assert prompt_origin(FLEET_NUDGE) == "agent"
    for rec in (IMAGE_META, REMINDER, TOOL_RESULT, INTERRUPT, {"type": "assistant"}, {"type": "system"}):
        assert prompt_origin(rec) is None, rec
    assert prompt_origin(QUEUED_HUMAN) == "him"
    assert prompt_origin(QUEUED_TASK) == "routine"
    assert prompt_origin({"type": "attachment", "attachment": {"type": "date"}}) is None
    assert prompt_origin({**HUMAN_TYPED, "isSidechain": True}) is None


def test_prompt_origin_older_records_without_turn_origin():
    strip = lambda r: {k: v for k, v in r.items() if k != "turnOrigin"}  # noqa: E731
    assert prompt_origin(strip(HUMAN_TYPED)) == "him"
    assert prompt_origin(strip(TASK_NOTE)) == "routine"
    assert prompt_origin(strip(SCHEDULED)) == "routine"
    assert prompt_origin(strip(PEER)) == "agent"
    assert prompt_origin(strip(CHANNEL)) == "him"
    assert prompt_origin(strip(FLEET_TYPED)) == "agent"
    assert prompt_origin(_p("hello")) == "him"  # the oldest shape: a bare prompt
    assert prompt_origin(_p("<task-notification>x</task-notification>")) == "routine"


def _write(p: Path, recs):
    p.write_text("\n".join(json.dumps(r) for r in recs) + "\n")


def test_history_tags_replies_by_who_started_the_turn(tmp_path):
    p = tmp_path / "s.jsonl"
    end = {"type": "system", "subtype": "turn_duration"}
    recs = [HUMAN_TYPED, _a("m1", [{"type": "text", "text": "The board is fine."}], "end_turn"), end]
    for i in range(7):  # seven scheduled fires answered with one word
        recs += [SCHEDULED, _a(f"s{i}", [{"type": "text", "text": "silent"}], "end_turn"), end]
    recs += [TASK_NOTE, IMAGE_META, _a("t1", [{"type": "text", "text": "A long routine report."}], "end_turn"), end]
    recs += [FLEET_TYPED, _a("f1", [{"type": "text", "text": "Status sent."}], "end_turn"), end]
    # case (d): his message absorbed into a routine turn; the reply after it is his
    recs += [SCHEDULED, _a("d1", [{"type": "text", "text": "silent"}], "tool_use"), QUEUED_HUMAN,
             _a("d2", [{"type": "text", "text": "Stopped, as you asked."}], "end_turn"), end]
    recs += [APP_SENT, REMINDER, _a("h2", [{"type": "text", "text": "Next one is ready."}], "end_turn"), end]
    _write(p, recs)
    out = read_transcript(p, 50)
    got = [(o["role"], o["text"], o.get("origin")) for o in out]
    assert got[0] == ("user", "how is the board?", None)
    assert got[1] == ("assistant", "The board is fine.", None)  # his: no origin, as before
    assert got[2:9] == [("assistant", "silent", "routine")] * 7
    assert got[9] == ("assistant", "A long routine report.", "routine")
    assert got[10][2] is None and got[10][0] == "user"  # the fleet prompt, shown as before
    assert got[11] == ("assistant", "Status sent.", "agent")
    assert got[12] == ("assistant", "silent", "routine")
    assert got[13] == ("user", "stop that", None)  # his absorbed message, where it landed
    assert got[14] == ("assistant", "Stopped, as you asked.", None)
    assert got[-1] == ("assistant", "Next one is ready.", None)
    tail = read_transcript(p, 5)
    assert [o.get("origin") for o in tail] == ["routine", None, None, None, None]
    # A short window still finds the prompt before its first reply (scans past the limit).
    _write(p, recs + [TASK_NOTE] + [_a(f"r{i}", [{"type": "text", "text": f"Part {i}."}], "tool_use")
                                    for i in range(3)] + [end])
    one = read_transcript(p, 1)
    assert one == [{"role": "assistant", "text": "Part 2.", "ts": None, "origin": "routine"}]


QUEUED_PEER = {"type": "attachment", "attachment": {"type": "queued_command", "prompt": "<agent-message>done",
                                                     "commandMode": "prompt", "isMeta": True,
                                                     "origin": {"kind": "peer"}}}


def test_history_keeps_his_reply_his_when_a_notification_lands_in_his_turn(tmp_path):
    """2026-11-11, OperatorLab: a task notification and a sub-agent's message were absorbed
    into two of his turns; history tagged his replies "routine" and "agent"."""
    p = tmp_path / "s.jsonl"
    end = {"type": "system", "subtype": "turn_duration"}
    recs = [HUMAN_TYPED, _a("a1", [{"type": "text", "text": "Looking."}], "tool_use"), QUEUED_TASK,
            _a("a2", [{"type": "text", "text": "Done. I stopped it."}], "end_turn"), end,
            HUMAN_QUEUED, QUEUED_TASK, QUEUED_PEER,
            _a("b1", [{"type": "text", "text": "Done. The button is back."}], "end_turn"), end,
            # a routine turn that absorbs another notification stays routine
            TASK_NOTE, QUEUED_PEER, _a("c1", [{"type": "text", "text": "Noted the report."}], "end_turn"), end]
    _write(p, recs)
    got = [(o["role"], o["text"], o.get("origin")) for o in read_transcript(p, 50)]
    assert got == [("user", "how is the board?", None), ("assistant", "Looking.", None),
                   ("assistant", "Done. I stopped it.", None),
                   ("user", "and the dowels?", None), ("assistant", "Done. The button is back.", None),
                   ("assistant", "Noted the report.", "routine")]


def _queued(text, ts, **kw):
    """A prompt Claude Code folded into the running turn (shape from TIDE OS, 2026-11-18)."""
    return {"type": "attachment", "timestamp": ts,
            "attachment": {"type": "queued_command", "prompt": text, "commandMode": "prompt",
                           "origin": {"kind": "human"}, "timestamp": ts, "humanTurn": True, **kw}}


def test_history_shows_his_messages_folded_into_a_running_turn_in_place(tmp_path):
    """TIDE OS on bluemac, 2026-11-18 5:13 to 5:23 PM: two of his messages were typed while the
    session worked (a task notification turn, then one of his) and Claude Code folded each into
    the running turn as a queued_command attachment, with no user record. History left both
    out, so after a reconnect the page drew them again under the history, below a 5:21 reply
    (and would have lost them ten minutes after delivery). History now has them where they
    landed, each above the reply that answers it."""
    p = tmp_path / "s.jsonl"
    end = {"type": "system", "subtype": "turn_duration"}
    note = _p("<task-notification>build done</task-notification>", turnOrigin="task_notification",
              promptSource="system", origin={"kind": "task-notification"}, timestamp="2026-11-19T01:15:29.729Z")
    recs = [
        _p("Can the V3 button go into ultra low power?", turnOrigin="human", promptSource="typed",
           origin={"kind": "human"}, timestamp="2026-11-19T01:13:09.338Z"),
        {**_a("m1", [{"type": "text", "text": "Yes, it is in the V3 firmware."}], "end_turn"), "timestamp": "2026-11-19T01:13:27.705Z"},
        end,
        note,
        {**_a("m2", [{"type": "tool_use", "name": "SendMessage", "input": {}}], "tool_use"), "timestamp": "2026-11-19T01:15:36.215Z"},
        _queued("I ask because the battery has never been connected.", "2026-11-19T01:15:35.290Z"),
        {**_a("m3", [{"type": "text", "text": "Worth telling Owen: the code has it."}], "end_turn"), "timestamp": "2026-11-19T01:15:52.098Z"},
        end,
        _p("How tight is the memory?", turnOrigin="human", promptSource="typed", origin={"kind": "human"},
           timestamp="2026-11-19T01:17:37.838Z"),
        {**_a("m4", [{"type": "tool_use", "name": "SendMessage", "input": {}}], "tool_use"), "timestamp": "2026-11-19T01:17:50.211Z"},
        _queued("Contrast the clutch with V2 hardware?", "2026-11-19T01:17:49.270Z"),
        {**_a("m5", [{"type": "text", "text": "Here's the contrast."}], "end_turn"), "timestamp": "2026-11-19T01:18:12.124Z"},
        end,
        _p("On an iPad, how do we save mode files?", turnOrigin="human", promptSource="typed",
           origin={"kind": "human"}, timestamp="2026-11-19T01:21:49.982Z"),
        {**_a("m6", [{"type": "text", "text": "You'll be the first, so tell me what trips."}], "end_turn"), "timestamp": "2026-11-19T01:21:55.625Z"},
        end,
        # Never shown, as before: a notification, another agent's message, a channel message.
        QUEUED_TASK, QUEUED_PEER,
        _queued('<channel source="telegram">x</channel>', "2026-11-19T01:22:00Z", isMeta=True),
    ]
    _write(p, recs)
    got = [(o["role"], o["text"], o.get("origin")) for o in read_transcript(p, 50)]
    assert got == [
        ("user", "Can the V3 button go into ultra low power?", None),
        ("assistant", "Yes, it is in the V3 firmware.", None),
        ("user", "I ask because the battery has never been connected.", None),
        ("assistant", "Worth telling Owen: the code has it.", None),  # his: his message joined the turn
        ("user", "How tight is the memory?", None),
        ("user", "Contrast the clutch with V2 hardware?", None),
        ("assistant", "Here's the contrast.", None),
        ("user", "On an iPad, how do we save mode files?", None),
        ("assistant", "You'll be the first, so tell me what trips.", None),
    ]
    out = read_transcript(p, 50)
    assert out[2]["ts"] == "2026-11-19T01:15:35.290Z"  # when the terminal took it in
    assert [o["text"] for o in read_transcript(p, 3)] == [
        "Here's the contrast.", "On an iPad, how do we save mode files?", "You'll be the first, so tell me what trips."]


def test_history_shows_his_words_without_the_paste_wrapper(tmp_path):
    """A long message reaches the transcript wrapped as pasted content: history shows what he
    said (the live stream already did), and it is his."""
    p = tmp_path / "s.jsonl"
    words = "[Casey has not seen or heard your last reply] " + "a long remark about the watch app " * 30
    wrapped = _p(f'\n\n<pasted_content id="5726">\n{words}\n</pasted_content>\n', turnOrigin="human",
                 promptSource="typed", origin={"kind": "human"})
    fleet = _p('<pasted_content id="7">\n[fleet · from operator] ' + "status " * 200 + "\n</pasted_content>",
               turnOrigin="human", promptSource="typed", origin={"kind": "human"})
    _write(p, [wrapped, _a("m1", [{"type": "text", "text": "That makes sense."}], "end_turn"),
               fleet, _a("m2", [{"type": "text", "text": "Status sent."}], "end_turn")])
    out = read_transcript(p, 50)
    assert out[0]["role"] == "user" and out[0]["text"] == words.strip()
    assert "pasted_content" not in "".join(o["text"] for o in out)
    assert "origin" not in out[1]
    assert prompt_origin(wrapped) == "him" and prompt_origin(fleet) == "agent"
    assert out[3]["origin"] == "agent"


def test_receipts_keep_his_turns_apart_from_routine_ones(tmp_path):
    rs = ReceiptStore(tmp_path / "r.json")
    rs.on_event("s", {"type": "turn_start", "turn_id": "mine"})
    rs.on_event("s", {"type": "sentence", "turn_id": "mine", "index": 0, "text": "Yours."})
    for i in range(KEEP_TURNS + 3):
        rs.on_event("s", {"type": "turn_start", "turn_id": f"ext-{i}", "origin": "routine", "external": True})
        rs.on_event("s", {"type": "sentence", "turn_id": f"ext-{i}", "index": 0, "text": "silent"})
        rs.on_event("s", {"type": "turn_end", "turn_id": f"ext-{i}"})
        rs.report("s", f"ext-{i}", heard=[0])  # heard: trimmed as before (unheard ones stay, test_lostmsg_pile_1206)
    rows = rs.receipts("s")
    ids = [r["turn_id"] for r in rows]
    assert "mine" in ids  # a run of routine replies never pushes his reply out
    assert sum(1 for r in rows if r.get("origin") == "routine") == KEEP_TURNS
    assert next(r for r in rows if r["turn_id"] == "ext-7")["origin"] == "routine"
    assert "origin" not in next(r for r in rows if r["turn_id"] == "mine")


async def test_follower_tags_live_turns_with_origin(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, tool_turn, delay=0.01))
    q = m.subscribe("relay-1")
    await m.send("relay-1", "what is the board status")  # Casey, by voice: arms the follow-up window
    await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=8)
    await asyncio.sleep(0.7)

    def append(*recs):
        with open(jsonl, "a") as fh:
            for r in recs:
                fh.write(json.dumps(r) + "\n")
    end = {"type": "system", "subtype": "turn_duration"}

    async def turn(*recs):
        append(*recs)
        evs = await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=5)
        return next(e for e in evs if e["type"] == "turn_start"), evs[-1]

    # a scheduled fire inside the voice window: routine, and NOT a follow-up
    st, te = await turn(SCHEDULED, _a("s1", [{"type": "text", "text": "silent"}], "end_turn"), end)
    assert st["origin"] == "routine" and st["followup"] is False and te["origin"] == "routine"
    assert m.receipts.data["relay-1"][-1].get("origin") == "routine"
    # a background task reporting back after his voice message: routine, still a follow-up
    st, _ = await turn(TASK_NOTE, _a("t1", [{"type": "text", "text": "Deployed."}], "end_turn"), end)
    assert st["origin"] == "routine" and st["followup"] is True
    # another agent's message: agent, never a follow-up
    st, _ = await turn(PEER, _a("p1", [{"type": "text", "text": "BOM checked."}], "end_turn"), end)
    assert st["origin"] == "agent" and st["followup"] is False
    st, _ = await turn(FLEET_TYPED, _a("f1", [{"type": "text", "text": "Status sent."}], "end_turn"), end)
    assert st["origin"] == "agent" and st["source"] == "routed"
    # typed at the Mac: his
    st, _ = await turn(HUMAN_TYPED, _a("h1", [{"type": "text", "text": "Fine."}], "end_turn"), end)
    assert st["origin"] == "him" and st["source"] == "terminal"
    # case (d): he types into a routine turn; the routine part stays routine, his reply is his
    append(SCHEDULED, _a("d1", [{"type": "text", "text": "silent"}], "tool_use"))
    evs = await collect(q, lambda ev, _: ev["type"] == "quiet_sentence", timeout=5)  # quiet by default (2026-11-26)
    assert next(e for e in evs if e["type"] == "turn_start")["origin"] == "routine"
    append(QUEUED_HUMAN, _a("d2", [{"type": "text", "text": "Stopped, as you asked."}], "end_turn"), end)
    evs = await collect(q, lambda ev, evs: sum(e["type"] == "turn_end" for e in evs) == 2, timeout=5)
    ends = [e for e in evs if e["type"] == "turn_end"]
    assert ends[0]["origin"] == "routine" and ends[0]["text"] == "silent"
    assert ends[1]["origin"] == "him" and ends[1]["text"] == "Stopped, as you asked."
    # the relay's own turns carry no origin (today's: his)
    await m.send("relay-1", "what is the board status")
    evs = await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=8)
    assert not any("origin" in e for e in evs if e["type"] in ("turn_start", "turn_end"))
    await m.shutdown()
