"""Live handoff, what he hears is what he sees, and coming back to the agent (Nov 30,
8b7079015f60, CoinBot): the opening was spoken, but the only copy in CoinBot's conversation was
its [quiet] reply to the prepare message, folded into "Background"; the newest bubble he could see
was last night's "Handed back.". He scrolled, played the background run, and left. Minutes later he
came back to CoinBot by hand and talked to it; its hand_back only went quietly to the operator
and he stayed on CoinBot's screen. Times below are that morning's (UTC; he is on UTC-7)."""
import json

from app import livehandoff, quietmode
from app.livehandoff import HandoffBook

from test_sessions import client  # noqa: F401  (fixture)
from test_livehandoff import FLEX, OP, VEC, book, wired  # noqa: F401  (wired: fixture)

PB = {"session_id": "s-pb", "name": "CoinProjects", "machine": "redmac"}
OPENING = ("CoinBot here. I found one reserve payback, four hundred into Harbor Profit on "
           "August 26. Roughly when was the other one you remember, and which account did it go into?")
T_PREP = 1796051884.0  # prepare, 8:18:04 AM


def _pb_history():
    """CoinBot's history around it, as read_transcript gives it (apply_history still to run)."""
    return [
        {"role": "assistant", "text": "Agreed, I'm on it. Back to Agent Operator.", "ts": "2026-11-30T06:28:31.279Z"},
        {"role": "assistant", "text": "Handed back.", "ts": "2026-11-30T06:28:44.288Z"},
        {"role": "assistant", "text": "The four Sunday evening rows are written.", "ts": "2026-11-30T15:13:08.000Z",
         "origin": "routine"},
        {"role": "user", "text": "[fleet] You have 1 unread fleet inbox message; they arrive with this prompt.",
         "ts": "2026-11-30T15:18:05.000Z"},
        {"role": "assistant", "text": OPENING, "ts": "2026-11-30T15:18:18.000Z", "origin": "agent", "mark": "quiet"},
    ]


def test_a_heard_opening_is_the_newest_reply_in_the_agents_history(tmp_path):
    b, clock = book(tmp_path)
    clock.t = T_PREP
    b.prepare(PB, OP, "when and into which account the other reserve payback went")
    clock.t += 13
    b.ready(PB, OPENING)
    clock.t = 1796052052.67  # hand_to
    h = b.start(PB, OP, "when and into which account the other reserve payback went")[1]["handoff"]
    clock.t = 1796052065.0
    b.arrived(h["id"])
    clock.t = 1796052065.64
    assert b.heard(h["id"], "opening")
    said = b.said_for("s-pb")
    assert said == [{"sid": "s-pb", "hid": h["id"], "text": OPENING, "at": 1796052065.64}]
    merged = quietmode.apply_history(livehandoff.merge_openings(_pb_history(), said), policy=True)
    newest = merged[-1]
    assert newest["text"] == OPENING and newest["turn_id"] == f"handoff-{h['id']}" and not newest.get("quiet")
    assert newest["ts"] == "2026-11-30T15:21:05.640Z"
    visible = [i for i in merged if i["role"] == "assistant" and not i.get("quiet")]
    assert visible[-1]["text"] == OPENING  # the newest visible bubble is what he heard
    assert [i.get("quiet") for i in merged if i["text"] == "Handed back."] == [True]  # folded, no play button
    assert [i.get("quiet") for i in merged if i["text"] == OPENING] == [True, None]  # its [quiet] twin stays folded
    # kept across a restart, and never merged twice
    b2 = HandoffBook(tmp_path / "h.json", log_path=None, clock=clock)
    assert b2.said_for("s-pb") == said
    assert len(livehandoff.merge_openings(merged, said)) == len(merged)


def test_an_opening_said_by_the_bridge_is_kept_once(tmp_path):
    b, clock = book(tmp_path)
    b.prepare(PB, OP, "reserves")
    b.ready(PB, OPENING)
    h = b.start(PB, OP, "reserves", "dev-old")[1]["handoff"]  # a stale page: the bridge says it
    b.arrived(h["id"])
    assert b.bridge_turn(h["id"])["said"] == OPENING
    assert b.heard(h["id"], "reply")  # the page then played the bridge's reply turn
    assert [x["text"] for x in b.said_for("s-pb")] == [OPENING]
    assert b.bridge_turn(h["id"]) is None


def test_merge_openings_places_by_time_and_skips_outside_the_window():
    said = [{"sid": "s", "hid": "h1", "text": "One.", "at": 1796052065.0},
            {"sid": "s", "hid": "h0", "text": "Old.", "at": 1700000000.0}]
    items = [{"role": "user", "text": "hi", "ts": "2026-11-30T15:20:00.000Z"},
             {"role": "assistant", "text": "later", "ts": "2026-11-30T15:30:00.000Z"}]
    out = livehandoff.merge_openings(items, said, full=True)
    assert [i["text"] for i in out] == ["hi", "One.", "later"]  # Old. is before a cut history
    out = livehandoff.merge_openings(items, said, full=False)
    assert [i["text"] for i in out] == ["Old.", "hi", "One.", "later"]
    # another Mac's history is in its own clock: the opening is moved by the skew
    assert livehandoff.merge_openings([], said[:1], skew=2.0)[0]["ts"] == "2026-11-30T15:21:03.000Z"


def test_housekeeping_words_are_quiet_in_history():
    assert quietmode.is_housekeeping("Handed back.") and quietmode.is_housekeeping("handed over")
    assert not quietmode.is_housekeeping("Handed back to the operator, the vias are 0.3 mm.")
    items = [{"role": "user", "text": "next?", "ts": "a"}, {"role": "assistant", "text": "Handed over.", "ts": "b"}]
    assert quietmode.apply_history(items, policy=False)[1]["quiet"] is True


def test_http_transcript_carries_the_spoken_opening(wired, tmp_path, monkeypatch):  # noqa: F811
    from app import main
    c, m, sent, fleet = wired
    path = tmp_path / "pb.jsonl"
    path.write_text("".join(json.dumps(r) + "\n" for r in [
        {"type": "user", "message": {"content": "[fleet] You have 1 unread fleet inbox message."},
         "timestamp": "2026-11-30T15:18:05.000Z"},
        # hand_ready first, as told: what follows is never lifted by its question (quietmode.needs_him)
        {"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "toolu_r", "name": "mcp__fleet__hand_ready",
                                                       "input": {"opening": OPENING}}]},
         "timestamp": "2026-11-30T15:18:17.000Z"},
        {"type": "assistant", "message": {"content": [{"type": "text", "text": "[quiet]\n" + OPENING}]},
         "timestamp": "2026-11-30T15:18:18.000Z"},
        {"type": "system", "subtype": "turn_duration", "timestamp": "2026-11-30T15:18:19.000Z"},
    ]))
    monkeypatch.setattr(main, "find_session_file", lambda sid, cwd=None: path if sid == "s-pb" else None)
    m.meta["s-pb"] = {"cwd": str(tmp_path)}
    c.post("/api/handoff/prepare", json={"to": PB, "caller": OP, "topic": "the reserves"})
    c.post("/api/handoff/ready", json={"caller": PB, "opening": OPENING})
    hid = c.post("/api/handoff", json={"to": PB, "caller": OP, "topic": "the reserves"}).json()["handoff"]["id"]
    before = c.get("/api/sessions/s-pb/transcript").json()
    assert [i.get("quiet") for i in before if i["role"] == "assistant"] == [True]  # not said yet: nothing new
    c.post("/api/handoff/heard", json={"id": hid, "what": "opening"})
    items = c.get("/api/sessions/s-pb/transcript").json()
    replies = [i for i in items if i["role"] == "assistant" and not i.get("quiet")]
    assert replies[-1]["text"] == OPENING and replies[-1]["turn_id"] == f"handoff-{hid}"
    assert items[-1]["turn_id"] == f"handoff-{hid}"
    since = c.get("/api/sessions/s-pb/transcript", params={"since": items[-1]["ts"]}).json()
    assert [i.get("turn_id") for i in since] == [f"handoff-{hid}"]  # the page's kept history matches


# ----------------------------------------------------------------------------- coming back to the agent
def test_a_handoff_he_left_resumes_when_he_comes_back_and_talks(tmp_path):
    b, clock = book(tmp_path)
    h = b.start(PB, OP, "reserves", "dev-phone")[1]["handoff"]
    assert b.resumable() is None  # live: nothing to resume
    b.left("s-other", "chip")
    assert b.resumable()["id"] == h["id"]
    assert b.resume("s-other") is None  # another session: no
    clock.t += 200
    r = b.resume("s-pb")
    assert r["id"] == h["id"] and r["resumed"] == 1 and b.holder_of("s-pb")
    assert b.resumable() is None
    assert b.current()["kind"] == "visit" and b.current()["visit_why"] == "resumed"
    b.heard_talk("s-pb", "How many paybacks were there?")
    code, out = b.back(PB, "He wants a history of paybacks.")  # he came back himself: a visit (Nov 30)
    assert code == 409 and out["code"] == "ask_first" and b.holder_of("s-pb")
    b.heard_talk("s-pb", "Okay, send me back to the operator.")
    code, out = b.back(PB, "He wants a history of paybacks.")  # he asked: a real return
    assert code == 200 and out["switch"] is True and not out.get("late")
    assert b.resumable() is None  # a goodbye: never resumes
    rows = [json.loads(x)["event"] for x in (tmp_path / "log.jsonl").read_text().splitlines()]
    assert rows == ["start", "end", "resumed", "refused", "end"]


def test_resume_is_bounded():
    b, clock = book()
    b.start(PB, OP, "reserves")
    b.next("s-pb")  # he said "next": over for good
    assert b.resumable() is None
    b.start(PB, OP, "reserves")
    b.left("s-op", "tap")
    clock.t += livehandoff.RESUME_S + 1  # too long ago
    assert b.resume("s-pb") is None
    b.start(VEC, OP, "vias")
    b.left("s-op", "tap")
    b.start(FLEX, OP, "LEDs")  # a newer handoff: the old one never comes back
    assert b.resume("s-vec") is None


def test_late_hand_back_returns_him_only_when_he_is_on_its_screen(tmp_path):
    b, clock = book(tmp_path)
    b.start(PB, OP, "reserves", "dev-phone")
    b.left("s-other", "chip")
    b.page_view("dev-phone", "s-other")
    code, out = b.back(PB, "x", b.viewing)  # he is elsewhere: not moved, told why
    assert out["late"] and out["switch"] is False and out["why"] == "elsewhere"
    b.start(PB, OP, "reserves", "dev-phone")
    b.left("s-other", "chip")
    clock.t += 240
    b.page_view("dev-phone", "s-pb")  # 8b7079015f60: he came back to CoinBot by hand
    code, out = b.back(PB, "He wants a history of paybacks.", b.viewing)
    assert code == 409 and out["code"] == "ask_first"  # a visit (Nov 30): not without his ask
    assert b.resumable() is not None  # still his to resume
    b.heard_talk("s-pb", "yes")  # a yes with no offer before it: not his ask
    assert b.back(PB, "x", b.viewing)[0] == 409
    b.reply_ended("s-pb", "That is all I had. Want me to send you back to the operator?")
    b.heard_talk("s-pb", "Yes please.")
    code, out = b.back(PB, "He wants a history of paybacks.", b.viewing)
    assert code == 200 and out["switch"] is True and out["late_return"] and not out["late"]
    assert b.back(PB, "again", b.viewing)[0] == 409  # once
    rows = [json.loads(x)["event"] for x in (tmp_path / "log.jsonl").read_text().splitlines()]
    assert rows.count("late_return") == 1 and rows.count("late_summary") == 1
    b3, _ = book()
    b3.start(PB, OP, "x")
    b3.left("s-other", "row")
    assert b3.back(PB, "y", b3.viewing)[1]["why"] == "unknown"  # no page said: not moved


def test_http_resume_and_late_return(wired):  # noqa: F811
    c, m, sent, fleet = wired
    c.post("/api/handoff", json={"to": PB, "caller": OP, "topic": "reserves"})
    c.post("/api/handoff/left", json={"session_id": "s-other", "by": "chip", "device": "dev-phone"})
    j = c.get("/api/handoff").json()
    assert j["active"] is None and j["resumable"]["to"]["session_id"] == "s-pb"
    assert c.post("/api/handoff/resume", json={"session_id": "s-other"}).json()["ok"] is False
    j = c.post("/api/handoff/resume", json={"session_id": "s-pb"}).json()
    assert j["ok"] and j["handoff"]["resumed"] == 1
    assert c.get("/api/handoff").json()["active"]["to"]["session_id"] == "s-pb"
    # left again, then back on its screen: a visit (Nov 30), its hand_back waits for his ask
    c.post("/api/handoff/left", json={"session_id": "s-other", "by": "chip", "device": "dev-phone"})
    c.post("/api/handoff/view", json={"device": "dev-phone", "session_id": "s-pb"})
    r = c.post("/api/handoff/back", json={"caller": PB, "summary": "history of paybacks"})
    assert r.status_code == 409 and r.json()["code"] == "ask_first"
    livehandoff.book_for(c.app).heard_talk("s-pb", "Take me back to the operator.")
    j = c.post("/api/handoff/back", json={"caller": PB, "summary": "history of paybacks"}).json()
    assert j["ok"] and j["late_return"] and not j["late"] and j["applied"] is True
    assert [e for e in sent if e.get("type") == "switch_session"][-1]["session_id"] == "s-op"
