"""The item the app last put in front of him reaches the agent with a press the phone sends itself.

The owner, Dec 9, 2026, 1:53 PM (an agent answered [the owner's words, omitted] to his [the owner's words, omitted]
about a list item the app had just read him): [the owner's words, omitted]

The page wraps its own sends (web/presented.js; web/tests/presented_1209.test.mjs). A Push to Talk
press from the Lock Screen or the background never passes the page (PushToTalkLink.swift posts
/api/sessions/{sid}/send itself): the page reports the item (POST /api/presented) and the send route
wraps such a press (presented.py). These drive the real routes with a fake session (its sends kept).
    cd voice/bridge && python -m pytest tests/test_presented_1209.py -q
"""
import re

import pytest

from app import presented, proxy

from test_press_wake import native_ptt, roster  # noqa: F401  (fixture)
from test_wake import client  # noqa: F401  (fixture)

SAID_RX = re.compile(r"^\[todo ([^\]\s]+)\] said: ?(.*)$", re.S)  # how the list's agent reads it
MSG_ID = "errand-17209337883-2026-12-08-l1"
WALK = "Read me the whole note once more."
Q14 = "Next time you're at redmac, could you plug in your iPhone?"


@pytest.fixture
def br(client, roster, monkeypatch):  # noqa: F811
    monkeypatch.setattr(proxy, "_ptt_uids", {}, raising=False)
    t = {"now": 1000.0}
    client.app.state.presented = presented.Store(clock=lambda: t["now"])
    client.clock = t
    return client


def show(c, **item):
    r = c.post("/api/presented", json={"sid": "s1", "name": "Casey", **item})
    assert r.status_code == 200 and r.json()["ok"] is True
    return r


def last(c):
    return c.sends[-1][:2]


def test_list_item_then_a_locked_press_reaches_the_owner_in_its_said_form(br):
    show(br, kind="todo", id=MSG_ID, text="Pick up the parcel, about ten minutes.")
    br.clock["now"] += 30
    native_ptt(br, WALK, "u-m1")
    sid, text = last(br)
    assert sid == "s1" and text == f"[todo {MSG_ID}] said: {WALK}"
    m = SAID_RX.match(text)
    assert m.group(1) == MSG_ID and m.group(2) == WALK
    native_ptt(br, "and when did he write?", "u-m2")
    assert last(br) == ("s1", "and when did he write?"), "only the first message after it"


@pytest.mark.parametrize("item, words, want", [
    ({"kind": "todo", "id": "colorado-sales-tax-license", "text": "Colorado sales tax license?"}, "what is this about?",
     "[todo colorado-sales-tax-license] said: what is this about?"),
    ({"kind": "loop", "id": "L-14", "text": Q14, "title": "Timer location", "note": "re-vet: not a question"},
     "Which iPhone? The test iPhone?",
     "Which iPhone? The test iPhone?\n(App note: the app had shown Casey your loop L-14 question just before this "
     f'message: "{Q14}". Its title: "Timer location". Its latest note: "re-vet: not a question". {presented.ASKED_BACK})'),
    ({"kind": "ask", "id": "A-296", "text": "CoinBot needs to know which iPhone to use."}, "what is this about?",
     'what is this about?\n(App note: the app had shown Casey your ask A-296 just before this message: "CoinBot '
     'needs to know which iPhone to use.". He is asking you a question back about it: answer him about it.)'),
    ({"kind": "line", "text": "DeskBot needs your pick of the two logos."}, "the second one",
     'the second one\n(App note: the app had shown Casey this line about you just before this message: "DeskBot needs '
     'your pick of the two logos.". It may or may not be about it.)'),
])
def test_every_kind_on_a_phone_press(br, item, words, want):
    show(br, **item)
    native_ptt(br, words, "u-k-" + item["kind"])
    assert last(br) == ("s1", want)


def test_the_same_strings_as_the_page():
    """web/tests/presented_1209.test.mjs holds the same two strings for the page's presentedText."""
    ask = {"kind": "ask", "id": "A-296", "text": "CoinBot needs to know which iPhone to use.", "at": 1}
    assert presented.wrap(ask, "what is this about?", 6) == (
        'what is this about?\n(App note: the app had shown Casey your ask A-296 just before this message: "CoinBot '
        'needs to know which iPhone to use.". He is asking you a question back about it: answer him about it.)')
    line = {"kind": "line", "text": "DeskBot needs your pick of the two logos.", "at": 1}
    assert presented.wrap(line, "the second one", 121) == (
        'the second one\n(App note: the app had shown Casey this line about you 2 min before this message: "DeskBot needs '
        'your pick of the two logos.". It may or may not be about it.)')


def test_page_sends_are_never_wrapped_here_and_spend_it(br):
    show(br, kind="todo", id=MSG_ID, text="line")
    # the page's own send (it wrapped, or chose not to): as it comes
    br.post("/api/sessions/s1/send", json={"text": "typed words", "message_id": "m-page"})
    assert last(br) == ("s1", "typed words")
    native_ptt(br, WALK, "u-p2")
    assert last(br) == ("s1", WALK), "spent by the page's send"


def test_already_tagged_words_are_left_alone(br):
    show(br, kind="todo", id=MSG_ID, text="line")
    native_ptt(br, f"[todo {MSG_ID}] said: hi", "u-t1")
    assert last(br) == ("s1", f"[todo {MSG_ID}] said: hi")


def test_when_it_stops_being_presented(br):
    # a reply of the agent's after it
    show(br, kind="todo", id=MSG_ID, text="line")
    br.clock["now"] += 5
    st = br.app.state.presented
    for ev in ({"type": "turn_start", "turn_id": "r1"}, {"type": "turn_end", "turn_id": "r1", "session_id": "s1"}):
        st.on_event("s1", ev)
    native_ptt(br, WALK, "u-w1")
    assert last(br) == ("s1", WALK)
    # an [ack] or a quiet reply does not end it
    show(br, kind="todo", id=MSG_ID, text="line")
    br.clock["now"] += 5
    st.on_event("s1", {"type": "sentence", "turn_id": "r2", "declared": "ack", "index": 0, "text": "Got it."})
    st.on_event("s1", {"type": "turn_end", "turn_id": "r2", "session_id": "s1"})
    st.on_event("s1", {"type": "turn_end", "turn_id": "r3", "session_id": "s1", "quiet": True})
    native_ptt(br, WALK, "u-w2")
    assert last(br)[1].startswith(f"[todo {MSG_ID}] said:")
    # the time limit
    show(br, kind="todo", id=MSG_ID, text="line")
    br.clock["now"] += presented.PRESENTED_S
    native_ptt(br, WALK, "u-w3")
    assert last(br) == ("s1", WALK)
    # spent by the page, or replaced by a newer item
    show(br, kind="todo", id=MSG_ID, text="line")
    assert br.post("/api/presented", json={"sid": "s1", "spent": True, "why": "answered"}).json()["spent"] is True
    native_ptt(br, WALK, "u-w4")
    assert last(br) == ("s1", WALK)
    show(br, kind="todo", id=MSG_ID, text="line")
    show(br, kind="todo", id="t-2", text="newer")
    native_ptt(br, "what?", "u-w5")
    assert last(br) == ("s1", "[todo t-2] said: what?")


def test_a_report_that_is_not_an_item_is_refused(br):
    assert br.post("/api/presented", json={"sid": "s1", "kind": "todo", "text": "no id"}).json()["ok"] is False
    assert br.post("/api/presented", json={"sid": "s1", "kind": "nope", "id": "x", "text": "t"}).json()["ok"] is False


def test_the_tap_is_wired(br):
    assert any(getattr(t, "presented_tap", False) for t in br.app.state.mgr.taps)


# The owner, Dec 10, 2026, 11:08 AM: [the owner's words, omitted]
# A quote in an app note is whole when it fits, else cut at a whole word and marked, never
# mid-word with bare dots: the same as web/loopround.js noteQuote (tests/fullmessages_1210.test.mjs).
@pytest.mark.parametrize("text,mx,more,want", [
    ("  a  b\nc ", 10, None, "a b c"),
    ("one two three", 9, None, "one two" + presented.QUOTE_CUT),
    ("one two three", 7, None, "one two" + presented.QUOTE_CUT),
    ("one, two three", 6, None, "one" + presented.QUOTE_CUT),
    ("x" * 20, 5, None, "xxxxx" + presented.QUOTE_CUT),
    ("one two", 3, " [more]", "one [more]"),
    ("", 5, None, ""),
])
def test_note_quote_matches_the_page(text, mx, more, want):
    assert (presented.note_quote(text, mx) if more is None else presented.note_quote(text, mx, more)) == want


def test_a_loop_line_and_a_presented_ask_are_quoted_to_a_word():
    line = "word " * 100 + "tail"
    assert "word tail" in presented.loop_shown_note("L-1", line, "Casey", 5)
    out = presented.wrap({"kind": "ask", "id": "A-7", "text": "long words here " * 60 + "end", "at": 1}, "Yes.", 2)
    assert presented.QUOTE_CUT in out and "..." not in out
