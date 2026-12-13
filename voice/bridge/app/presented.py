"""The item the app last put in front of him per session, for the phone's own presses (Dec 9, 2026).

The owner, Dec 9, 1:53 PM (an agent asked [the owner's words, omitted] after his words about a list item the app
had just read him): [the owner's words, omitted]


The page attaches the item to his words itself (web/presented.js, app.js presentedNote). A press the
phone sends on its own (Push to Talk from the Lock Screen or in the background: PushToTalkLink.swift
posts /api/sessions/{sid}/send with no page in between) never passes the page, so the page reports
what it presents here (POST /api/presented) and the send route wraps such a press the same way:

  todo     [todo <id>] said: <his words>            (and "[<kind> <id>] said:" for every said-wrapper
                                                    an extension registers, extensions.py wrapper)
  loop     his words, then the loop's "shown" app note (web/loopround.js loopNote, how "shown")
  ask      his words, then (App note: ... your ask <id> ... "<shown text>" ...)
  line     his words, then (App note: ... this line about you ... "<shown text>" ...)

The same strings as web/presented.js presentedText (both test files hold the same cases).

When an item stops being the presented one here: a newer report for that session; a reply of the
agent's ended after it (not a declared [ack], not a quiet reply); any message to that session after
it (the first one carries it: wrapped by the page, or here for a phone press); the page says spent;
PRESENTED_S. Kept in memory only (a restart forgets it: the page reports again at the next item).

Logged (no words): presented-shown, presented-spent, presented-attached.
"""

from __future__ import annotations

import json
import logging
import re
import time

from fastapi import APIRouter, Request
from pydantic import BaseModel, Field

from . import site

log = logging.getLogger("fleetvoice.presented")
router = APIRouter()

PRESENTED_S = 600.0  # web/presented.js PRESENTED_MS (10 minutes, the loop note's CONTEXT_MS)
BASE_KINDS = ("loop", "ask", "line")
SAID = ("todo",)  # the product's said-wrappers; extensions add theirs (extensions.py wrapper)
NOTE_PREFIX = "(App note: "
ASKED_BACK = ("He is asking you a question back about this loop, not answering it: answer him as the one "
              "who asked, and keep the loop open.")
TITLE_MAX = 120
LAST_NOTE_MAX = 240
TEXT_MAX = 600   # 400, cut mid-word with "...", until Dec 10 (note_quote)
LINE_MAX = 600   # web/loopround.js LINE_MAX (300, cut mid-word, until Dec 10)
QUOTE_CUT = " [cut here for length]"  # web/loopround.js QUOTE_CUT
MAX_SIDS = 200


def said_kinds() -> tuple:
    """Kinds whose words go as "[<kind> <id>] said: <words>": the product's and every extension's."""
    from . import extensions
    return SAID + tuple(k for k in extensions.wrappers() if k not in SAID and k not in BASE_KINDS)


def kinds() -> tuple:
    return BASE_KINDS[:1] + said_kinds() + BASE_KINDS[1:]


def is_tagged(text: str) -> bool:
    t = str(text or "")
    tags = "|".join(re.escape(k) for k in ("loop", *said_kinds(), "ask"))
    return bool(re.match(rf"^\s*\[(?:{tags}) [^\]\s]+\]", t)) or NOTE_PREFIX in t


def is_question_back(text: str) -> bool:
    """web/loopround.js isQuestionBack: ends with a question mark, trailing quotes and brackets aside,
    or (Dec 10, 2026) a request for context (fleet loopfeed.py context_ask, the one rule)."""
    t = re.sub(r"[\s\"'”’»)\]]+$", "", str(text or ""))
    if t.endswith("?") or t.endswith("？"):
        return True
    try:
        from .loopfeed import _feed
        return bool(_feed().context_ask(t))
    except Exception:  # noqa: BLE001  the fleet's module cannot be read: the question mark alone
        return False


def note_quote(v, mx: int, more: str = QUOTE_CUT) -> str:
    """web/loopround.js noteQuote: one line, whole when it fits, else cut at the last whole word that
    fits and marked (more), never mid-word and never bare dots (the owner, Dec 10, 2026, 11:08 AM: [the owner's words, omitted]
    )."""
    s = " ".join(str(v or "").split())
    if len(s) <= mx:
        return s
    head = s[: mx + 1]
    sp = head.rfind(" ")
    return re.sub(r"[\s,;:]+$", "", head[:sp] if sp > 0 else s[:mx]) + more


_one = note_quote


def _ago(ago_s: float) -> str:
    return "just before" if ago_s < 60 else f"{round(ago_s / 60)} min before"


def loop_shown_note(id_: str, line: str, name: str, ago_s: float, title: str = "", last: str = "",
                    asked: bool = False) -> str:
    """web/loopround.js loopNote with how "shown", byte for byte."""
    q = note_quote(line, LINE_MAX)
    if not id_ or not q:
        return ""
    who = str(name or "").strip() or site.owner_name()
    t, n = _one(title, TITLE_MAX), _one(last, LAST_NOTE_MAX)
    dup = bool(t) and q.lower().startswith(t.lower())
    place = (f'. Its title: "{t}"' if t and not dup else "") + (f'. Its latest note: "{n}"' if n else "")
    tail = ASKED_BACK if asked else "It may or may not be his answer to it."
    return f'{NOTE_PREFIX}the app had shown {who} your loop {id_} question {_ago(ago_s)} this message: "{q}"{place}. {tail})'


def wrap(item: dict, words: str, now: float) -> str:
    """His words as they go while item is presented (web/presented.js presentedText), or ""."""
    w = str(words or "").strip()
    if not item or not w or is_tagged(w):
        return ""
    kind, iid = item.get("kind"), str(item.get("id") or "")
    ago = max(0.0, now - float(item.get("at") or now))
    asked = is_question_back(w)
    who = str(item.get("name") or "").strip() or site.owner_name()
    if kind in said_kinds():
        return f"[{kind} {iid}] said: {w}"
    if kind == "loop":
        note = loop_shown_note(iid, item.get("text", ""), who, ago, item.get("title", ""), item.get("note", ""), asked)
        return f"{w}\n{note}" if note else ""
    q = _one(item.get("text"), TEXT_MAX)
    back = "He is asking you a question back about it: answer him about it." if asked else "It may or may not be about it."
    if kind == "ask":
        return f'{w}\n{NOTE_PREFIX}the app had shown {who} your ask {iid} {_ago(ago)} this message: "{q}". {back})'
    return f'{w}\n{NOTE_PREFIX}the app had shown {who} this line about you {_ago(ago)} this message: "{q}". {back})'


class Store:
    """sid -> the newest presented item {kind, id, text, title, note, name, at}; sid -> when a reply of
    the agent's last ended."""

    def __init__(self, clock=time.time):
        self.clock = clock
        self.items: dict = {}
        self.replied: dict = {}
        self._turns: dict = {}  # turn_id -> {"ack": bool, "quiet": bool} until its end

    def show(self, sid: str, item: dict) -> dict | None:
        kind = str(item.get("kind") or "")
        text = " ".join(str(item.get("text") or "").split())
        iid = str(item.get("id") or "").strip()
        if not sid or kind not in kinds() or not text or (kind != "line" and not iid):
            return None
        e = {"kind": kind, "id": iid, "text": text[:2000], "title": str(item.get("title") or "")[:600],
             "note": str(item.get("note") or "")[:1200], "name": str(item.get("name") or "")[:60], "at": self.clock()}
        self.items.pop(sid, None)
        self.items[sid] = e
        while len(self.items) > MAX_SIDS:
            self.items.pop(next(iter(self.items)))
        return e

    def spend(self, sid: str) -> bool:
        return self.items.pop(sid, None) is not None

    def current(self, sid: str) -> dict | None:
        """The item still presented in sid now, else None (and forgotten)."""
        e = self.items.get(sid)
        if not e:
            return None
        now = self.clock()
        if now - e["at"] >= PRESENTED_S or self.replied.get(sid, 0) > e["at"]:
            self.items.pop(sid, None)
            return None
        return e

    def on_event(self, sid: str, ev: dict) -> None:
        """mgr.taps: a reply of the agent's that ended (not an [ack], not quiet) ends the item."""
        kind = ev.get("type")
        tid = str(ev.get("turn_id") or "")
        if kind not in ("turn_start", "sentence", "turn_end") or not tid:
            return
        t = self._turns.setdefault(tid, {"ack": False, "quiet": False})
        if str(ev.get("declared") or "").lower() == "ack":
            t["ack"] = True
        if ev.get("quiet"):
            t["quiet"] = True
        while len(self._turns) > 256:
            self._turns.pop(next(iter(self._turns)))
        if kind == "turn_end":
            self._turns.pop(tid, None)
            if not t["ack"] and not t["quiet"]:
                self.replied[str(ev.get("session_id") or sid)] = self.clock()
                if sid != ev.get("session_id"):
                    self.replied[sid] = self.clock()


def store_for(app) -> Store:
    st = getattr(app.state, "presented", None)
    if st is None:
        st = app.state.presented = Store()
    return st


def tap(app):
    """A SessionManager.taps entry (sessions.py broadcast): replies end the presented item."""
    def on_event(sid: str, ev: dict) -> None:
        store_for(app).on_event(sid, ev)
    on_event.presented_tap = True
    return on_event


def attach(app, sid: str, text: str, phone_press: bool) -> str:
    """The send route, for every message to sid: a phone press (its own Push to Talk, no page in
    between) gets the item's form; any message spends the item. Returns the text to send."""
    st = store_for(app)
    e = st.current(sid)
    if not e:
        return text
    st.spend(sid)
    out = wrap(e, text, st.clock()) if phone_press else ""
    if out:
        log.info("presented-attached: %s", json.dumps({"sid": sid[:8], "kind": e["kind"], "id": e["id"] or None,
                                                       "form": "said" if e["kind"] in said_kinds() else "note",
                                                       "age_s": round(st.clock() - e["at"]), "source": "phone-press"}))
        return out
    log.info("presented-spent: %s", json.dumps({"sid": sid[:8], "kind": e["kind"], "why": "sent"}))
    return text


class PresentedReq(BaseModel):
    sid: str = Field(max_length=128)
    kind: str = Field(default="", max_length=16)
    id: str = Field(default="", max_length=200)
    text: str = Field(default="", max_length=4000)
    title: str = Field(default="", max_length=600)
    note: str = Field(default="", max_length=1200)
    name: str = Field(default="", max_length=60)
    spent: bool = False
    why: str = Field(default="", max_length=40)


@router.post("/api/presented")
async def post_presented(request: Request, body: PresentedReq):
    """The page put a stored item in front of him in session sid (or it is spent there)."""
    st = store_for(request.app)
    if body.spent:
        hit = st.spend(body.sid)
        if hit:
            log.info("presented-spent: %s", json.dumps({"sid": body.sid[:8], "why": body.why[:40] or "page"}))
        return {"ok": True, "spent": hit}
    e = st.show(body.sid, body.model_dump())
    if not e:
        return {"ok": False, "why": "not an item"}
    log.info("presented-shown: %s", json.dumps({"sid": body.sid[:8], "kind": e["kind"], "id": e["id"] or None}))
    return {"ok": True}
