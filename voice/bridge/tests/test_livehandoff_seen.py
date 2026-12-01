"""Live handoff: what the person hears is what they see, and coming back to the agent.
Scenario: the opening was spoken, but the only copy in MabelBot's conversation was its [quiet] reply
to the prepare message, folded into "Background"; the newest visible bubble was the previous night's
"Handed back.". The person scrolled, played the background run, and left. Minutes later they came
back to MabelBot by hand and talked to it; its hand_back only went quietly to the operator and the
page stayed on MabelBot's screen. Times below are invented (UTC)."""
import json

from app import livehandoff, quietmode
from app.livehandoff import HandoffBook

from test_sessions import client  # noqa: F401  (fixture)
from test_livehandoff import BAKE, OP, DES, book, wired  # noqa: F401  (wired: fixture)

MP = {"session_id": "s-mp", "name": "MabelPantry", "machine": "studiomac"}
OPENING = ("MabelBot here. I found one of the two flour delivery notes, the one for the rye batch. Roughly when "
           "was the other one you remember, and which mill sent it?")
T_PREP = 1772378284.0  # prepare, 3:18:04 PM UTC


def _fp_history():
    """MabelBot's history around it, as read_transcript gives it (apply_history still to run)."""
    return [
        {"role": "assistant", "text": "Agreed, I'm on it. Back to Agent Operator.", "ts": "2026-03-01T06:28:31.279Z"},
        {"role": "assistant", "text": "Handed back.", "ts": "2026-03-01T06:28:44.288Z"},
        {"role": "assistant", "text": "The weekly summary is written.", "ts": "2026-03-01T15:13:08.000Z",
         "origin": "routine"},
        {"role": "user", "text": "[fleet] You have 1 unread fleet inbox message; they arrive with this prompt.",
         "ts": "2026-03-01T15:18:05.000Z"},
        {"role": "assistant", "text": OPENING, "ts": "2026-03-01T15:18:18.000Z", "origin": "agent", "mark": "quiet"},
    ]


def test_a_heard_opening_is_the_newest_reply_in_the_agents_history(tmp_path):
    b, clock = book(tmp_path)
    clock.t = T_PREP
    b.prepare(MP, OP, "when the other flour delivery note came and who sent it")
    clock.t += 13
    b.ready(MP, OPENING)
    clock.t = 1772378452.67  # hand_to
    h = b.start(MP, OP, "when the other flour delivery note came and who sent it")[1]["handoff"]
    clock.t = 1772378465.0
    b.arrived(h["id"])
    clock.t = 1772378465.64
    assert b.heard(h["id"], "opening")
    said = b.said_for("s-mp")
    assert said == [{"sid": "s-mp", "hid": h["id"], "text": OPENING, "at": 1772378465.64}]
    merged = quietmode.apply_history(livehandoff.merge_openings(_fp_history(), said), policy=True)
    newest = merged[-1]
    assert newest["text"] == OPENING and newest["turn_id"] == f"handoff-{h['id']}" and not newest.get("quiet")
    assert newest["ts"] == "2026-03-01T15:21:05.640Z"
    visible = [i for i in merged if i["role"] == "assistant" and not i.get("quiet")]
    assert visible[-1]["text"] == OPENING  # the newest visible bubble is what the owner heard
    assert [i.get("quiet") for i in merged if i["text"] == "Handed back."] == [True]  # folded, no play button
    assert [i.get("quiet") for i in merged if i["text"] == OPENING] == [True, None]  # its [quiet] twin stays folded
    # kept across a restart, and never merged twice
    b2 = HandoffBook(tmp_path / "h.json", log_path=None, clock=clock)
    assert b2.said_for("s-mp") == said
    assert len(livehandoff.merge_openings(merged, said)) == len(merged)


def test_an_opening_said_by_the_bridge_is_kept_once(tmp_path):
    b, clock = book(tmp_path)
    b.prepare(MP, OP, "delivery notes")
    b.ready(MP, OPENING)
    h = b.start(MP, OP, "delivery notes", "dev-old")[1]["handoff"]  # a stale page: the bridge says it
    b.arrived(h["id"])
    assert b.bridge_turn(h["id"])["said"] == OPENING
    assert b.heard(h["id"], "reply")  # the page then played the bridge's reply turn
    assert [x["text"] for x in b.said_for("s-mp")] == [OPENING]
    assert b.bridge_turn(h["id"]) is None


def test_merge_openings_places_by_time_and_skips_outside_the_window():
    said = [{"sid": "s", "hid": "h1", "text": "One.", "at": 1772378465.0},
            {"sid": "s", "hid": "h0", "text": "Old.", "at": 1700000000.0}]
    items = [{"role": "user", "text": "hi", "ts": "2026-03-01T15:20:00.000Z"},
             {"role": "assistant", "text": "later", "ts": "2026-03-01T15:30:00.000Z"}]
    out = livehandoff.merge_openings(items, said, full=True)
    assert [i["text"] for i in out] == ["hi", "One.", "later"]  # Old. is before a cut history
    out = livehandoff.merge_openings(items, said, full=False)
    assert [i["text"] for i in out] == ["Old.", "hi", "One.", "later"]
    # another Mac's history is in its own clock: the opening is moved by the skew
    assert livehandoff.merge_openings([], said[:1], skew=2.0)[0]["ts"] == "2026-03-01T15:21:03.000Z"


def test_housekeeping_words_are_quiet_in_history():
    assert quietmode.is_housekeeping("Handed back.") and quietmode.is_housekeeping("handed over")
    assert not quietmode.is_housekeeping("Handed back to the operator, the logo is teal.")
    items = [{"role": "user", "text": "next?", "ts": "a"}, {"role": "assistant", "text": "Handed over.", "ts": "b"}]
    assert quietmode.apply_history(items, policy=False)[1]["quiet"] is True


def test_http_transcript_carries_the_spoken_opening(wired, tmp_path, monkeypatch):  # noqa: F811
    from app import main
    c, m, sent, fleet = wired
    path = tmp_path / "fp.jsonl"
    path.write_text("".join(json.dumps(r) + "\n" for r in [
        {"type": "user", "message": {"content": "[fleet] You have 1 unread fleet inbox message."},
         "timestamp": "2026-03-01T15:18:05.000Z"},
        {"type": "assistant", "message": {"content": [{"type": "text", "text": "[quiet]\n" + OPENING}]},
         "timestamp": "2026-03-01T15:18:18.000Z"},
        {"type": "system", "subtype": "turn_duration", "timestamp": "2026-03-01T15:18:19.000Z"},
    ]))
    monkeypatch.setattr(main, "find_session_file", lambda sid, cwd=None: path if sid == "s-mp" else None)
    m.meta["s-mp"] = {"cwd": str(tmp_path)}
    c.post("/api/handoff/prepare", json={"to": MP, "caller": OP, "topic": "the delivery notes"})
    c.post("/api/handoff/ready", json={"caller": MP, "opening": OPENING})
    hid = c.post("/api/handoff", json={"to": MP, "caller": OP, "topic": "the delivery notes"}).json()["handoff"]["id"]
    before = c.get("/api/sessions/s-mp/transcript").json()
    assert [i.get("quiet") for i in before if i["role"] == "assistant"] == [True]  # not said yet: nothing new
    c.post("/api/handoff/heard", json={"id": hid, "what": "opening"})
    items = c.get("/api/sessions/s-mp/transcript").json()
    replies = [i for i in items if i["role"] == "assistant" and not i.get("quiet")]
    assert replies[-1]["text"] == OPENING and replies[-1]["turn_id"] == f"handoff-{hid}"
    assert items[-1]["turn_id"] == f"handoff-{hid}"
    since = c.get("/api/sessions/s-mp/transcript", params={"since": items[-1]["ts"]}).json()
    assert [i.get("turn_id") for i in since] == [f"handoff-{hid}"]  # the page's kept history matches


# ----------------------------------------------------------------------------- coming back to the agent
def test_a_handoff_he_left_resumes_when_he_comes_back_and_talks(tmp_path):
    b, clock = book(tmp_path)
    h = b.start(MP, OP, "delivery notes", "dev-phone")[1]["handoff"]
    assert b.resumable() is None  # live: nothing to resume
    b.left("s-other", "chip")
    assert b.resumable()["id"] == h["id"]
    assert b.resume("s-other") is None  # another session: no
    clock.t += 200
    r = b.resume("s-mp")
    assert r["id"] == h["id"] and r["resumed"] == 1 and b.holder_of("s-mp")
    assert b.resumable() is None
    code, out = b.back(MP, "They want a list of the delivery notes.")  # its hand_back is a real one now
    assert code == 200 and out["switch"] is True and not out.get("late")
    assert b.resumable() is None  # a goodbye: never resumes
    rows = [json.loads(x)["event"] for x in (tmp_path / "log.jsonl").read_text().splitlines()]
    assert rows == ["start", "end", "resumed", "end"]


def test_resume_is_bounded():
    b, clock = book()
    b.start(MP, OP, "delivery notes")
    b.next("s-mp")  # the owner said "next": over for good
    assert b.resumable() is None
    b.start(MP, OP, "delivery notes")
    b.left("s-op", "tap")
    clock.t += livehandoff.RESUME_S + 1  # too long ago
    assert b.resume("s-mp") is None
    b.start(DES, OP, "logo")
    b.left("s-op", "tap")
    b.start(BAKE, OP, "rye loaves")  # a newer handoff: the old one never comes back
    assert b.resume("s-des") is None


def test_late_hand_back_returns_him_only_when_he_is_on_its_screen(tmp_path):
    b, clock = book(tmp_path)
    b.start(MP, OP, "delivery notes", "dev-phone")
    b.left("s-other", "chip")
    b.page_view("dev-phone", "s-other")
    code, out = b.back(MP, "x", b.viewing)  # the owner is elsewhere: not moved, told why
    assert out["late"] and out["switch"] is False and out["why"] == "elsewhere"
    b.start(MP, OP, "delivery notes", "dev-phone")
    b.left("s-other", "chip")
    clock.t += 240
    b.page_view("dev-phone", "s-mp")  # they came back to MabelBot by hand
    code, out = b.back(MP, "They want a list of the delivery notes.", b.viewing)
    assert code == 200 and out["switch"] is True and out["late_return"] and not out["late"]
    assert b.back(MP, "again", b.viewing)[0] == 409  # once
    rows = [json.loads(x)["event"] for x in (tmp_path / "log.jsonl").read_text().splitlines()]
    assert rows.count("late_return") == 1 and rows.count("late_summary") == 1
    b3, _ = book()
    b3.start(MP, OP, "x")
    b3.left("s-other", "row")
    assert b3.back(MP, "y", b3.viewing)[1]["why"] == "unknown"  # no page said: not moved


def test_http_resume_and_late_return(wired):  # noqa: F811
    c, m, sent, fleet = wired
    c.post("/api/handoff", json={"to": MP, "caller": OP, "topic": "delivery notes"})
    c.post("/api/handoff/left", json={"session_id": "s-other", "by": "chip", "device": "dev-phone"})
    j = c.get("/api/handoff").json()
    assert j["active"] is None and j["resumable"]["to"]["session_id"] == "s-mp"
    assert c.post("/api/handoff/resume", json={"session_id": "s-other"}).json()["ok"] is False
    j = c.post("/api/handoff/resume", json={"session_id": "s-mp"}).json()
    assert j["ok"] and j["handoff"]["resumed"] == 1
    assert c.get("/api/handoff").json()["active"]["to"]["session_id"] == "s-mp"
    # left again, then back on its screen without a word: its hand_back still brings the owner back
    c.post("/api/handoff/left", json={"session_id": "s-other", "by": "chip", "device": "dev-phone"})
    c.post("/api/handoff/view", json={"device": "dev-phone", "session_id": "s-mp"})
    j = c.post("/api/handoff/back", json={"caller": MP, "summary": "list of the delivery notes"}).json()
    assert j["ok"] and j["late_return"] and not j["late"] and j["applied"] is True
    assert [e for e in sent if e.get("type") == "switch_session"][-1]["session_id"] == "s-op"
