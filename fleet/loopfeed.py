"""loopfeed: which open loops that wait on the owner become Lightning round items (pure, no I/O).

Why this exists (the owner, 2026-12-06): [the owner's words, omitted]

He asked why loops did not show in Lightning round, and agreed that every
loop waiting on him, from any agent, becomes an item stated as one question he can answer cold,
his answer closes or advances it. Limits he set: his life to-dos must not flood it ([the owner's words, omitted]
; "Lightning
Round is meant for things that can be actioned immediately"). Those, and the items of any list
kind an extension adds, belong to a separate round, the list round (L-154).

Input: the fleet's own roll-up rows (fleet.py `_loops_rollup` with waits_on owner, deferred
all, every Mac, uncapped), the ask ledger (asks.json), and the answered store the voice bridge
keeps (loop-answers.json: {ref: {"sig", "at", "conf"}}, written when he answers an item; conf:
the loop's Confirmed line then).

Tracking loops come first and out of everything (Dec 10, 2026, Working with other agents,
otheragents.py): a loop with a `Tracks: <agent> L-<n>` line and no Question line only follows that
agent's loop, which is the one that asks him. It never counts on him (no item, no count, not in the
open loops list), like Status: someday; its ref comes back under "tracking". With a Question line it
is read as any other loop. The owner: [the owner's words, omitted].

Rules (classify), in this order, each loop counted under its first reason:
  closed         its status is not open (the roll-up sends only open ones; kept for safety)
  dismissed      he said "No longer relevant" to this loop with this text (sig); the bridge
                 keeps the set (loop-dismissed.json). A rewritten question is offered again.
  deferred       a Deferred until line with a future date
  to-do-answered a quick to-do (Kind to-do and Shape quick) he answered in a round: back only when its
                 Deferred until or Due date arrives, or TODO_RETURN_DAYS after his answer (L-252)
  to-do          one of his life to-dos: `Kind: to-do`, or a title starting "To-do:"/"Todo:", unless
                 it is quick (Shape: quick, L-252, Dec 12): then it is read like any loop, at most
                 TODO_CAP of one agent per read (the rest "to-do-cap")
  <list kind>    a list kind an extension adds (extensions.loop_kinds): its Kind value, or a
                 title starting with its prefix
  blocked-by     a Blocked by line while the block is real (Dec 10, 2026; blocked_state): confirmed
                 or dated within fresh_days, else held with a daily recheck to its agent and bounded
                 at HOLD_MAX_HOURS. A line naming him, an ended deferral not confirmed since, or a
                 lifted gate or loop link is no block: the loop is an item, its agent told.
  ask            an ask_owner ask for the same agent and loop is in the ask queue: the round
                 already brings it as an ask (one item per loop)
  ask-answered   that ask was answered in the last 24 hours with words that are not a question
                 back, to the loop's current question (ask_answer_hold, Dec 10, 2026)
  answered-pending  he answered this item in the round less than 24 hours ago, whatever the
                 agent rewrote since, unless it stamped a new `Confirmed:` line after his answer
                 (loop_confirm: the agent hands the loop back). Dec 7, the owner: [the owner's words, omitted]
                 (A row stored before
                 Dec 7 has no confirmation mark: its text (sig) still decides.)
  The freshness gate (F-051, Dec 6; facts from loops.freshness_facts on the loop's own Mac; a row
  from a Mac on older code carries none and is not gated). Held, its agent is asked, not him:
  parked         its notes say he parked or deferred it, with no Deferred until date
  covered        a loop of the same agent (open, or closed this week) with newer news is on the
                 same subject (loops.same_subject, Dec 9: list loops by their item ids, others by
                 two or more plain title words, never one word or name): merge or close. A loop
                 confirmed within fresh_days is never held for this, and a Confirmed line is no
                 news, so confirming one of a pair never holds the other (Dec 7; Dec 9, OKRbot)
  A hold is bounded (Dec 8): once its agent was first asked HOLD_MAX_HOURS ago and has not fixed
  or closed the loop (fleet.py's gate state, released_keys), it is offered with its stored line.
  Age never hides a loop (the owner, Dec 10, 2026, about 12:30 PM: [the owner's words, omitted]

  ):
  stale (no dated note, Confirmed line, Since or linked ask within fresh_days, or the 7-day review
  gate) is no longer a hold. The loop stays an item, in his count, his round and his list, with
  recheck {reason "stale", ...}; its agent is still asked once a day to recheck it (it is listed
  in "held" with shown True, for the gate's pass). From Dec 6 to Dec 10 a stale loop was held out
  of his round and his count until its agent rechecked it (at most HOLD_MAX_HOURS from Dec 8).
  Nothing is ever closed or deleted for its age.
Every other loop is an item. The page adds two more (it alone knows them): no-session (no
session of that agent he can be put in) and in-round (the agent is already in the round for a
prompt, an ask or a reply: one item per agent at a time).

The line he hears (item_line), first that applies: the linked ask's text (an open ask no longer
in the queue), the loop's `Question:` line, else "<title>. Closes when <closes when>." Notes
are never used. `source` says which.
"""

from __future__ import annotations

import hashlib
import importlib.util
import re
import sys
from datetime import date
from pathlib import Path

# The setting rapidLoops. all (the default since Dec 6, 9:47 AM, the owner: [the owner's words, omitted]
#
# ): every loop on
# him; due (the default from his [the owner's words, omitted] at 2:08 AM until then): only loops with a
# real Due date; off.
MODES = ("off", "due", "all")
DEFAULT_MODE = "all"
ANSWER_HOLD_S = 24 * 3600     # an answered item is not offered again this long (until a new Confirmed)
ANSWER_KEEP_S = 7 * 24 * 3600  # answered-store rows are kept this long
REASONS = ("closed", "dismissed", "deferred", "covered-by", "to-do", "to-do-answered", "to-do-cap",
           "blocked-by", "ask", "ask-answered", "answered-pending", "parked", "covered",
           "stale", "no-due", "settled-by-owner", "task-unclear")
# Quick to-dos in Lightning round (L-252; the owner, Dec 10, 2026, relayed by his to-do agent: [the owner's words, omitted]
#
# ). A `Kind: to-do` loop that also has `Shape: quick` is read like any loop on him:
# it is an item, counted and asked in the normal round. At most TODO_CAP of one agent's quick to-dos are
# items in one read (the rest wait, why "to-do-cap", and come on later reads); once he has answered one
# in a round (the bridge's todo-seen.json) it comes back only when its Deferred until or Due date arrives
# after that day, or TODO_RETURN_DAYS after his answer (why "to-do-answered"). Every other to-do keeps
# its own round, and the one-agent round brings all of an agent's to-dos (the purge, the bridge).
# fleet/config.json "loops": {"todo_cap": 5, "todo_return_days": 14}.
TODO_CAP = 5
TODO_RETURN_DAYS = 14
TODO_SEEN_KEEP_S = 60 * 24 * 3600  # todo-seen.json rows are kept this long
# Held (F-051, Dec 6): kept out of his round until its own agent rechecks it; the fleet asks the
# agent, never him. Shown in the open loops list as held, never counted on the bolt. Since Dec 10,
# 2026 only what is not about age: "stale" left HELD (age never hides a loop; see the header) and is
# a recheck mark instead (RECHECK).
HELD = ("parked", "covered", "settled-by-owner", "task-unclear")
# Held by an owner event (Dec 12, pm; ownerevents.py): he settled it himself with the person the loop
# names. Its agent got one fleet message when the event came; the daily nudge never repeats it, and the
# hold ends on loop_confirm, on close, or after ownerevents.HOLD_HOURS (fleet.py _owner_hold_rows).
# Held by the task gate (Dec 12, taskgate.py): a task for him that fails the task-writing rule. Its agent
# and the clarifier were told once when it was held; it ends when the loop passes, or after the gate's
# own bound (taskgate.HOLD_HOURS, then flagged task_gate_released), never through released_keys.
SELF_TOLD = ("settled-by-owner", "task-unclear")
RECHECK = ("stale",)
FRESH_DAYS = 3                 # the setting fleet/config.json "loops": {"fresh_days": 3}
# Old things get wrapped up (the owner, Dec 10, 2026, about 12:30 PM: [the owner's words, omitted]
# ): within one due tier a loop open longer than BOOST_DAYS ranks
# one importance step higher (importance_step), and one open OLD_DAYS or more is marked old in the
# open loops list and in the round's prepare message, so its agent leads with it.
BOOST_DAYS = 14
OLD_DAYS = 30
# The hold's bound (Dec 8, 2:15 AM: his round was empty while housekit's two loops had been held as
# stale since Dec 4 and 6, its agent asked every day and never answering): once its agent was first
# asked this many hours ago and has not fixed or closed the loop, the stored question is offered
# anyway ("loops": {"hold_max_hours": 12}). A held loop is never held for good.
HOLD_MAX_HOURS = 12
REVIEW_DAYS = 7                # the 7-day review gate: "loops": {"review_days": 7, "review_gate": "on"}
REVIEW_MODES = ("on", "log", "off")
DISMISS_KEEP_S = 60 * 24 * 3600  # a "No longer relevant" is kept this long (the same text never returns)
TODO_TITLE = re.compile(r"(?i)^\s*(?:to[\s-]?do|todo|task)\s*:")
LINE_MAX = 300


def _one(v) -> str:
    return " ".join(str(v or "").split())


# The owner, Dec 9, 2026, about 1:15 PM (CoinBot L-14, read at a list stop; CoinBot answered his
# "Which iPhone? The test iPhone?" with [the owner's words, omitted]): [the owner's words, omitted]
#
# His words at a loop stop now carry the loop's title and latest note (the page's app note,
# voice/web/loopround.js loopNote), and a question back is never taken as his answer.
NOTE_MAX = 240
_NOTE_DATE = re.compile(r"^\s*(\d{4}-\d{2}-\d{2})")


def last_note(notes) -> str:
    """The loop's latest dated note (the newest date; on a tie, the later one in the file; undated
    notes count as oldest), one line, at most NOTE_MAX characters; "" when it has none."""
    best, key = "", None
    for i, n in enumerate(notes or []):
        t = _one(n).lstrip("- ").strip()
        if not t:
            continue
        m = _NOTE_DATE.match(t)
        k = (m.group(1) if m else "", i)
        if key is None or k >= key:
            best, key = t, k
    return best if len(best) <= NOTE_MAX else best[:NOTE_MAX - 3].rstrip() + "..."


_QBACK_TAIL = re.compile("[\\s\"'\u201d\u2019\u00bb)\\]]+$")
# A request for context is a question back too, with or without its question mark (Dec 10, 2026: the
# report on seven loops missing from his round; dictation often drops the mark). Only a short
# utterance (CONTEXT_ASK_WORDS words or fewer) that is mostly the request counts, so an answer that
# mentions context is still an answer. The page has the same list (voice/web/loopround.js).
CONTEXT_ASK_WORDS = 14
_CONTEXT_ASK = re.compile(
    r"(?i)(\bmore context\b|\bwhat (?:are|were) you (?:referring|talking) (?:to|about)\b|"
    r"\bwhat do you mean\b|\bwhat is this about\b|\bwhat's this about\b|"
    r"\bi don'?t (?:know|understand) what you(?:'re| are) (?:asking|talking about|referring to)\b|"
    r"\bremind me what\b|\bwhich one do you mean\b)")


def context_ask(text) -> bool:
    """His words are a request for context ([the owner's words, omitted], "what are you referring to"),
    question mark or not: a question back, never his answer."""
    t = _one(text)
    return bool(t) and len(t.split()) <= CONTEXT_ASK_WORDS and bool(_CONTEXT_ASK.search(t))


def asked_back(text) -> bool:
    """A question back (the one rule, the same as voice/web/loopround.js isQuestionBack): his words,
    trailing spaces, quotes and brackets aside, end with a question mark, or (Dec 10) they ask for
    context (context_ask). Never his answer: the loop is not recorded as answered and his words are
    not noted in it."""
    t = _QBACK_TAIL.sub("", str(text or ""))
    return t.endswith("?") or t.endswith("\uff1f") or context_ask(t)


def holds_as_answer(words) -> bool:
    """His reply can hold a loop as answered (the 24-hour answered hold, Dec 10, 2026): it has words
    and is not a question back (asked_back). An empty answer never holds a loop."""
    return bool(_one(words)) and not asked_back(words)


_QWORD = re.compile(r"[a-z0-9]+")
_QSTOP = frozenset("a an and are as at be by can do does for from he his i if in is it me my of on "
                   "or our should so that the this to was we what when where which who will with "
                   "would you your".split())


def _qwords(t) -> set:
    return {w for w in _QWORD.findall(_one(t).casefold()) if w not in _QSTOP}


def same_question(asked, question) -> bool:
    """The ask he answered is the loop's current question (Dec 10, 2026): the loop has no Question
    line (the ask was its question), or the two texts are the same once spacing, case and punctuation
    are folded, or one holds the other, or they share most of their words (at least 60 percent of
    the shorter one's, three words or more). A question the agent has since rewritten is a new one."""
    q = _one(question)
    if not q:
        return True
    a = _one(asked)
    if not a:
        return False
    fa, fq = " ".join(_QWORD.findall(a.casefold())), " ".join(_QWORD.findall(q.casefold()))
    if fa == fq or (fa and fq and (fa in fq or fq in fa)):
        return True
    wa, wq = _qwords(a), _qwords(q)
    small = min(len(wa), len(wq))
    return small >= 3 and len(wa & wq) >= 0.6 * small


def ask_answer_hold(row: dict, linked: list, now: float) -> dict:
    """The ask whose answer holds this loop out of his round (ask-answered), else {}: answered less
    than ANSWER_HOLD_S ago, with words that are not a question back (holds_as_answer), to the loop's
    current question (same_question). Dec 10, 2026 (ZestStuff L-9 was held by an answer with no
    words to a different question; ProChat L-24 by his [the owner's words, omitted]): an
    empty answer, a question back or an answer to another question never holds a loop.
    {"ask_id", "at", "until"}."""
    best = {}
    for x in linked or []:
        if not isinstance(x, dict) or x.get("state") != "answered":
            continue
        ans = x.get("answer") if isinstance(x.get("answer"), dict) else {}
        at = float(ans.get("at") or 0)
        if now - at >= ANSWER_HOLD_S or not holds_as_answer(ans.get("words")):
            continue
        if not same_question(x.get("text"), row.get("question")):
            continue
        if not best or at > best["at"]:
            best = {"ask_id": str(x.get("id") or ""), "at": at, "until": at + ANSWER_HOLD_S}
    return best


def loop_id(v) -> str:
    """"L-12" for "L-12", "l12", "L 12"; "" otherwise."""
    m = re.match(r"(?i)^\s*L\s*-?\s*(\d+)\s*$", str(v or ""))
    return f"L-{int(m.group(1))}" if m else ""


def agent_of(row: dict) -> str:
    return str(row.get("agent") or str(row.get("ref") or "").split("/")[0])


def ref(row: dict) -> str:
    """One loop across the fleet: "<agent>@<machine>/L-n" (agent as its file names it)."""
    rid = loop_id(row.get("id") or str(row.get("ref") or "").split("/")[-1])
    return f"{agent_of(row)}@{row.get('machine') or ''}/{rid}"


def list_kinds() -> tuple:
    """The loop kinds that go to the list round: ("to-do", ...each extension's kind)."""
    return _loops().list_kind_names()


def reasons() -> tuple:
    """REASONS with every extension's list kind after the to-do reasons (report_text's order)."""
    i = REASONS.index("to-do-cap") + 1
    return REASONS[:i] + tuple(k for k in list_kinds() if k not in REASONS) + REASONS[i:]


def round_kind(row: dict) -> str:
    """"to-do", an extension's list kind, or "" (a loop for Lightning round)."""
    k = str(row.get("kind") or "").lower()
    if k in list_kinds():
        return k
    return _loops().list_kind_of_title(row.get("title"))


def is_quick_todo(row: dict) -> bool:
    """A to-do (round_kind) that also has Shape: quick: two minutes or less, one answer or a short talk
    settles it, so it is read in Lightning round like any loop on him (L-252, Dec 10, 2026)."""
    return round_kind(row) == "to-do" and _one(row.get("shape")).lower() == "quick"


def record_todo_seen(store: dict, r: str, now: float) -> dict:
    """todo-seen.json with his answer to to-do loop r in a round now, rows older than TODO_SEEN_KEEP_S
    dropped. {ref: {"at": epoch}}."""
    store = {k: v for k, v in (store or {}).items()
             if isinstance(v, dict) and now - float(v.get("at") or 0) < TODO_SEEN_KEEP_S}
    store[r] = {"at": now}
    return store


def todo_hold(seen: dict, r: str, row: dict, now: float, return_days: int = TODO_RETURN_DAYS) -> dict:
    """The return rule for a quick to-do he answered in a round (L-252): {} when it may come now, else
    {"at", "until"}. It comes back when its Deferred until or Due date (a date after the day he answered)
    has arrived, or return_days after his answer, whichever is first."""
    rec = (seen or {}).get(r)
    if not isinstance(rec, dict):
        return {}
    at = float(rec.get("at") or 0)
    if at <= 0 or now - at >= max(1, int(return_days or 0)) * 86400:
        return {}
    answered_on, today = today_of(at), today_of(now)
    for v in (row.get("deferred_until"), row.get("due")):
        d = _day(v)
        if d and answered_on < d <= today:
            return {}
    return {"at": at, "until": at + max(1, int(return_days or 0)) * 86400}


def list_item_of(row: dict) -> str:
    """The loop's `List item:` slug, folded (spaces, case, backticks), or ""."""
    return " ".join(str((row or {}).get("list_item") or "").strip(" `*_").split()).casefold()


def _open_follower(row: dict) -> bool:
    """A loop that only follows another (Tracks, no Question) or is not open: it covers nothing."""
    return str(row.get("status") or "open") != "open" or (
        bool(_one(row.get("tracks"))) and not _one(row.get("question")))


def covering_loops(rows: list) -> dict:
    """{slug: [{"agent", "machine", "id", "ref"}]}: the open loops that name one of his to-do list items
    with a `List item:` line and are not to-do loops themselves, so their agent owns the subject (Dec 12,
    2026; his to-do agent's ask after the owner, Dec 10: [the owner's words, omitted]
    )."""
    out: dict = {}
    for row in rows or []:
        if not isinstance(row, dict) or round_kind(row) == "to-do" or _open_follower(row):
            continue
        slug = list_item_of(row)
        if slug:
            out.setdefault(slug, []).append({
                "agent": agent_of(row), "machine": str(row.get("machine") or ""),
                "id": loop_id(row.get("id") or str(row.get("ref") or "").split("/")[-1]), "ref": ref(row)})
    return out


def covered_by(row: dict, covering: dict) -> dict:
    """For a to-do loop with a `List item:` slug: another agent's loop on the same item ({"agent",
    "machine", "id", "ref", "slug"}), else {}. Only that loop reaches him; the to-do waits."""
    if round_kind(row) != "to-do":
        return {}
    slug = list_item_of(row)
    for c in (covering or {}).get(slug, []) if slug else []:
        if not _same_agent(c["agent"], agent_of(row)):
            return dict(c, slug=slug)
    return {}


def trackers_of(rows: list, agent: str, lid: str, list_owner: str = "") -> dict:
    """Who must hear his answer to <agent> L-<n> (Dec 12, 2026; Working with other agents: "send each of
    them his answer ... so they close or update their copy instead of asking him again"). rows: every
    open loop of the fleet (any Waits on). A tracker is another agent with an open loop whose `Tracks:`
    names that loop, or whose `List item:` is the answered loop's slug; with a slug, also the list's owner
    (list_owner, the fleet's todo_agent), once. {"loop": the answered loop's row or None, "slug",
    "trackers": [{"agent", "machine", "ids": [L-n], "why": tracks|list item|list owner}]}."""
    lid = loop_id(lid)
    target = next((r for r in rows or [] if isinstance(r, dict) and _same_agent(agent_of(r), agent)
                   and loop_id(r.get("id") or str(r.get("ref") or "").split("/")[-1]) == lid), None)
    slug = list_item_of(target) if target else ""
    by: dict = {}
    for r in rows or []:
        if not isinstance(r, dict) or _same_agent(agent_of(r), agent) or str(r.get("status") or "open") != "open":
            continue
        why = ""
        if _same_agent(str(r.get("tracks_agent") or ""), agent) and loop_id(r.get("tracks_loop")) == lid and lid:
            why = "tracks"
        elif slug and list_item_of(r) == slug:
            why = "list item"
        if not why:
            continue
        k = agent_of(r).casefold()
        t = by.setdefault(k, {"agent": agent_of(r), "machine": str(r.get("machine") or ""), "ids": [], "why": why})
        rid = loop_id(r.get("id") or str(r.get("ref") or "").split("/")[-1])
        if rid and rid not in t["ids"]:
            t["ids"].append(rid)
    if slug and list_owner and not _same_agent(list_owner, agent) and list_owner.casefold() not in by:
        by[list_owner.casefold()] = {"agent": list_owner, "machine": "", "ids": [], "why": "list owner"}
    return {"loop": target, "slug": slug, "trackers": list(by.values())}


def tracked_text(owner: str, agent: str, lid: str, words: str, tracker: dict, title: str = "",
                 slug: str = "", when: str = "") -> str:
    """The one fleet message a tracking agent gets with his exact words (an instruction to the agent)."""
    t = f" ({_one(title)[:80]})" if _one(title) else ""
    yours = (f"Your {', '.join(tracker.get('ids') or [])} "
             + ("track" + ("s" if len(tracker.get("ids") or []) == 1 else "") + " it." if tracker.get("why") == "tracks"
                else f"carr{'ies' if len(tracker.get('ids') or []) == 1 else 'y'} the same list item ({slug}).")
             if tracker.get("ids") else f"It is about your list item {slug}.")
    return (f"[tracked loop answered] {owner} answered {agent} {lid}{t}{' at ' + when if when else ''}: "
            f"\"{_one(words)[:1500]}\" {yours} Take it as his answer: update or close your copy, and do not ask "
            "him again. Quoted words settle your question; by themselves they never approve a send, a spend "
            "or a publish. Reply [quiet].")


def loop_kind(row: dict) -> str:
    """"answer", "conversation" or "" (the optional Kind line; the loop timers and the open loops
    list's Time sort, the owner, Dec 6). A Shape line (GTD, Dec 8: the name going forward) gives the
    same: quick is answer, conversation is conversation; Kind wins when both are set."""
    k = str(row.get("kind") or "").lower()
    if k in ("answer", "conversation"):
        return k
    return {"quick": "answer", "conversation": "conversation"}.get(
        str(row.get("shape") or "").lower(), "")


# The GTD lines a roll-up row may carry (loops.gtd_fields, Dec 8). Carried onto the round's items
# and the open loops list silently, only when set, for the later passes (context filter, clarify
# filter, weekly review); nothing reads them here yet.
GTD_KEYS = ("next", "context", "context_raw", "context_unknown", "chase_after", "chase_after_raw",
            "chase_after_invalid", "reviewed", "shape", "shape_from", "shape_raw", "shape_unknown",
            "important", "important_raw", "important_unknown",
            "gate", "gate_state", "gate_id", "gate_check_back",  # the fleet clock's gates (Dec 8)
            "list_item",  # Dec 12: the to-do list item a loop is about
            "where")  # Dec 12: an errands loop's stop (L-254)


def gtd_of(row: dict) -> dict:
    return {k: row[k] for k in GTD_KEYS if row.get(k)}


def sig(row: dict) -> str:
    """The loop's text as it matters to him (not its notes): changes when the agent rewrites
    the title, what closes it, its question, its due date or who it waits on."""
    parts = [_one(row.get(k)) for k in ("title", "closes_when", "question", "due", "waits_on",
                                         "blocked_by")]
    return hashlib.sha1("\x1f".join(parts).encode()).hexdigest()[:12]


def qsig(row: dict) -> str:
    """The loop's Question line alone (an answered loop comes back only with a new one; Dec 8)."""
    return hashlib.sha1(_one(row.get("question")).encode()).hexdigest()[:12]


def _same_agent(a: str, b: str) -> bool:
    return bool(a) and bool(b) and a.casefold() == b.casefold()


def asks_for(row: dict, asks: list) -> list:
    """The ledger's asks for this loop: same agent (and Mac, when both say), same loop id."""
    rid = loop_id(row.get("id") or str(row.get("ref") or "").split("/")[-1])
    out = []
    for a in asks or []:
        if not isinstance(a, dict) or loop_id(a.get("loop_id")) != rid or not rid:
            continue
        if not _same_agent(str(a.get("agent") or ""), agent_of(row)):
            continue
        m1, m2 = str(a.get("machine") or ""), str(row.get("machine") or "")
        if m1 and m2 and m1.casefold() != m2.casefold():
            continue
        out.append(a)
    return out


def someday_by_ask(linked: list) -> bool:
    """True when the newest live ask linked to a loop (open, answered, deferred or someday; a
    withdrawn or bounced one does not count) is someday: the owner put it off with no date
    (owner_answered state someday), so the loop is someday until its agent writes the Status line
    it was told to write (GTD pass 2, Dec 8). A newer ask on the loop (a re-ask, or his answer
    recorded on the same ask) makes it open again."""
    live = [a for a in linked or [] if isinstance(a, dict)
            and a.get("state") in ("open", "answered", "deferred", "someday")]
    if not live:
        return False

    def last(a):
        return max(float(a.get(k) or 0) for k in ("created", "closed", "updated", "reopened"))
    return max(live, key=last).get("state") == "someday"


def _sentence(t: str) -> str:
    t = _one(t).rstrip(" .;:,")
    return f"{t}." if t and not t.endswith(("?", "!")) else t


def item_line(row: dict, ask_text: str = "", fresh: bool = False) -> tuple:
    """(line, source): the ask's text, the Question line, or title plus Closes when. fresh: the
    agent rewrote the loop since the round's refresh asked it (H-039): its Question line is the
    question it asks now, ahead of an older ask's text."""
    if fresh and _one(row.get("question")):
        return _one(row.get("question"))[:LINE_MAX], "question"
    if _one(ask_text):
        return _one(ask_text)[:LINE_MAX], "ask"
    if _one(row.get("question")):
        return _one(row.get("question"))[:LINE_MAX], "question"
    title = _sentence(row.get("title"))
    cw = _one(row.get("closes_when")).rstrip(" .")
    line = f"{title} Closes when {cw}." if cw else title
    return line[:LINE_MAX], "title"


def _minutes(v):
    """An Estimate in whole minutes (int > 0), else None: never invented."""
    try:
        n = int(v)
    except (TypeError, ValueError):
        return None
    return n if n > 0 else None


def list_line(row: dict) -> str:
    """One line for the open loops list: the loop's Question line, else its title."""
    return (_one(row.get("question")) or _one(row.get("title")))[:LINE_MAX]


def confirmed_mark(row: dict) -> str:
    """The loop's confirmation as it stands: its whole `Confirmed:` line (the roll-up's
    confirmed_raw), else the date the freshness facts carry (a Mac on older code), else ""."""
    return _one(row.get("confirmed_raw")) or _one((row.get("fresh") or {}).get("confirmed")
                                                  if isinstance(row.get("fresh"), dict) else "")


def answered_pending(store: dict, r: str, s: str, now: float, conf=None, q=None) -> bool:
    """He answered loop r in the round less than ANSWER_HOLD_S ago and the agent has not handed
    it back with a new question. Dec 8 (AntiChat L-21; the owner: [the owner's words, omitted]
    ; canned questions make him "nervous", Dec 7):
    a row stored with the question's mark (q, qsig) is held while the loop's Question line is the
    one he answered, a new Confirmed line (loop_confirm) or not. Otherwise (a new question, or a
    row stored before Dec 8, or no q given) as Dec 7: held while its confirmation mark (conf,
    confirmed_mark) is the one it had when he answered, whatever else the agent rewrote; a row
    with no mark, or no conf given: the text (sig) decides. Since Dec 10, 2026 a row with the
    question's mark is held only while the Question line is the one he answered: a new one ends the
    hold by itself (until then it also needed a new confirmation)."""
    rec = (store or {}).get(r)
    if not isinstance(rec, dict) or now - float(rec.get("at") or 0) >= ANSWER_HOLD_S:
        return False
    if "q" in rec and q is not None:
        # Dec 10, 2026: the hold is for the question he answered. A new Question line ends it, with
        # or without a new Confirmed line (until Dec 10 it also needed a new confirmation).
        return _one(rec.get("q")) == _one(q)
    if "conf" in rec and conf is not None:
        return _one(rec.get("conf")) == _one(conf)
    return rec.get("sig") == s


def record_answer(store: dict, r: str, s: str, now: float, conf=None, q=None) -> dict:
    """The answered store with this answer, old rows dropped. conf: the loop's confirmation
    mark when he answered (confirmed_mark; None: unknown, the text decides). q: its Question
    line's mark then (qsig; None: unknown, conf decides). Returns the store."""
    store = {k: v for k, v in (store or {}).items()
             if isinstance(v, dict) and now - float(v.get("at") or 0) < ANSWER_KEEP_S}
    store[r] = {"sig": s, "at": now, **({"conf": _one(conf)} if conf is not None else {}),
                **({"q": _one(q)} if q is not None else {})}
    return store


# ---- "No longer relevant" (the owner, Dec 6, 10:30 PM, at a loop stop: [the owner's words, omitted]). The
# store is the bridge's loop-dismissed.json: {key: {"ref", "sig", "id", "agent", "machine", "at",
# "how", "line", "sid", "delivered"}}, key "<ref>#<sig>". The same text never returns; a rewritten
# question (another sig) does.

def dismiss_key(r: str, s: str) -> str:
    return f"{r}#{s}"


def is_dismissed(store: dict, r: str, s: str) -> bool:
    return isinstance((store or {}).get(dismiss_key(r, s)), dict)


def record_dismiss(store: dict, entry: dict, now: float) -> dict:
    """The store with this dismissal (entry has ref and sig), entries older than DISMISS_KEEP_S
    dropped. Returns the store."""
    store = {k: v for k, v in (store or {}).items()
             if isinstance(v, dict) and now - float(v.get("at") or 0) < DISMISS_KEEP_S}
    store[dismiss_key(entry["ref"], entry["sig"])] = dict(entry, at=now)
    return store


def drop_dismiss(store: dict, key: str) -> dict:
    """The store without key (he brought the loop back)."""
    return {k: v for k, v in (store or {}).items() if k != key and isinstance(v, dict)}


def _day_minus(today: str, days: int) -> str:
    try:
        return date.fromordinal(date.fromisoformat(today).toordinal() - int(days)).isoformat()
    except (ValueError, TypeError):
        return ""


def _asked_on(linked: list) -> str:
    return max((date.fromtimestamp(float(a.get("created") or 0)).isoformat() for a in linked or []
                if float(a.get("created") or 0) > 0), default="")


def review_hold(row: dict, linked: list, today: str, review_days: int = REVIEW_DAYS) -> dict:
    """The 7-day review gate (GTD pass 3, Dec 8; spec item 1: "the operator never raises a loop
    with the owner whose `Reviewed:` is older than 7 days; it sends it back to its agent first"),
    unified with F-051 so it only tightens it: a loop with no `Reviewed:` line is judged by F-051's
    own facts alone (its stale rule at fresh_days already asks more than 7 days), so this never
    holds it. A loop with a `Reviewed:` line counts its latest review of any kind: Reviewed, a
    Confirmed line (loop_confirm, also the round's refresh), or a linked ask; held when that is
    older than review_days. Returns the hold's detail (reason stale, gate review) or {}."""
    f = row.get("fresh")
    if not isinstance(f, dict) or not review_days or not f.get("reviewed"):
        return {}
    cut = _day_minus(today, review_days)
    last = max(str(f.get("reviewed") or ""), str(f.get("confirmed") or ""), _asked_on(linked))
    if cut and last < cut:
        return {"touched": last, "fresh_days": int(review_days), "gate": "review"}
    return {}


def held_reason(row: dict, linked: list, today: str, fresh_days: int = FRESH_DAYS,
                review_days: int = 0) -> tuple:
    """(reason, detail) when the freshness gate holds this loop (parked, covered, stale), else
    ("", {}). row["fresh"] holds loops.freshness_facts for it; none (a Mac on older code): never
    held. A linked ask made within the window counts as the agent's confirmation. review_days
    (0: off): also the 7-day review gate (review_hold), held as stale with gate "review"."""
    f = row.get("fresh")
    if not isinstance(f, dict):
        return "", {}
    asked = _asked_on(linked)
    if f.get("parked") and not (asked and asked >= (f.get("parked_on") or "")):
        return "parked", {"parked_on": f.get("parked_on") or ""}
    cov = f.get("covered_by")
    cut = _day_minus(today, fresh_days)
    conf = max(str(f.get("confirmed") or ""), str(f.get("reviewed") or ""))  # a review: a recheck
    if isinstance(cov, dict) and cov.get("id") and not (asked and asked >= str(cov.get("on") or "")) \
            and not (conf and cut and conf >= cut):  # confirmed in the window: the pairing is released
        return "covered", {"covered_by": {k: cov.get(k) for k in ("id", "on", "status", "title", "words")}}
    touched = max(str(f.get("touched") or ""), asked)
    if cut and touched < cut:
        return "stale", {"touched": str(f.get("touched") or ""), "fresh_days": int(fresh_days)}
    rv = review_hold(row, linked, today, review_days)
    if rv:
        return "stale", rv
    return "", {}


# ---- Blocked by (Dec 10, 2026). The owner must see every truly open loop, and the number counts
# what still needs doing. Until Dec 10 any Blocked by
# line kept a loop out of his round and count for good, never rechecked (CoinBot L-11 behind a
# delivery only he could report on, 2DBot L-17 behind a dome order that had shipped, PromoBot
# L-33 "blocked by the owner"). Now a Blocked by line hides a loop only while the block is real:
#   owner   it names him (his name, "owner", "the owner"): it waits on him, so it is an item; its
#           agent is told the line is wrong (blocked-owner).
#   gate    it names a fleet gate (`gate: <name>` or a gate id `G-n`): fleet.py holds it like a Gate
#           line while the gate is closed and lifts it (blocked_lifted) once it opened or was
#           cancelled; a loop id it names is a link (loops.after_refs), lifted the same way when that
#           loop closes (fleet.py _loops_after, which also tells the agent).
#   ended   its Deferred until date has passed and the block was not confirmed on or after that
#           date: it comes back (blocked-ended), its agent asked to confirm or drop the line.
#   fresh   confirmed (a Confirmed or Reviewed line), or touched (a dated note, Since, a linked ask)
#           within fresh_days: hidden (blocked-by), with that date.
#   stale   neither: still hidden, but its agent gets the daily recheck (held reason "blocked"), and
#           the hold is bounded like parked and covered (HOLD_MAX_HOURS after the first ask, then it
#           is offered with its stored line).
#   unknown a row with no freshness facts (a Mac on older code): hidden as before; the audit lists it
#           as an error (no date).
BLOCKED_SHOWN = ("blocked-owner", "blocked-ended", "blocked-lifted")  # items, agent told
_GATE_BLOCK = re.compile(r"(?i)^\s*(?:(?:fleet\s+)?gate\s*[:\-]?\s*(.+?)|(G-\d+))\s*$")


def _blocked_body(raw) -> str:
    """The Blocked by value without its "(reason)"."""
    t = _one(raw)
    m = re.match(r"^(.*?)\s*\((.*)\)\s*$", t)
    return (m.group(1).strip() if m and m.group(1) else t).strip(" `*_")


def blocker_gate(raw) -> str:
    """The gate a Blocked by value names ("gate: boards arrive", "gate boards arrive", "G-4"), or ""."""
    m = _GATE_BLOCK.match(_blocked_body(raw))
    if not m:
        return ""
    return _one(m.group(2) or m.group(1))


def blocker_kind(row: dict, owner: str = "") -> str:
    """owner, gate, loop, external or agent: who a loop's Blocked by line names. The roll-up's
    blocked_kind (the parser's own reading, fleet loops._who) wins for owner; else the value itself."""
    raw = row.get("blocked_by")
    body = _blocked_body(raw).casefold()
    words = {"owner", "the owner"} | ({owner.casefold()} if owner else set())
    if str(row.get("blocked_kind") or "") == "owner" or body in words:
        return "owner"
    if blocker_gate(raw):
        return "gate"
    if re.match(r"(?i)^(?:[A-Za-z0-9][\w.\-]*\s*/\s*)?L\s*-?\s*\d+$", body):
        return "loop"
    if body.startswith("external"):
        return "external"
    return "agent"


def blocked_state(row: dict, linked: list, today: str, fresh_days: int = FRESH_DAYS,
                  owner: str = "") -> tuple:
    """(state, detail) for a loop with a Blocked by line (see above): owner, ended, fresh, stale or
    unknown. detail: {"blocked_by", "kind", and "confirmed" or "touched" (the dated reason), "until"
    (an ended deferral)}."""
    raw = _one(row.get("blocked_by"))
    kind = blocker_kind(row, owner)
    d = {"blocked_by": raw, "kind": kind}
    if kind == "owner":
        return "owner", d
    f = row.get("fresh")
    if not isinstance(f, dict):
        return "unknown", d
    conf = max(str(f.get("confirmed") or ""), str(f.get("reviewed") or ""))
    until = _one(row.get("deferred_until"))[:10] if row.get("deferral_ended") else ""
    if until and re.match(r"^\d{4}-\d{2}-\d{2}$", until):
        if conf and conf >= until:
            return "fresh", dict(d, confirmed=conf)
        return "ended", dict(d, until=until, **({"confirmed": conf} if conf else {}))
    cut = _day_minus(today, fresh_days)
    if conf and cut and conf >= cut:
        return "fresh", dict(d, confirmed=conf)
    touched = max(str(f.get("touched") or ""), _asked_on(linked))
    if touched and cut and touched >= cut:
        return "fresh", dict(d, touched=touched)
    return "stale", dict(d, touched=str(f.get("touched") or ""), fresh_days=int(fresh_days))


def released_keys(nudged: dict, now: float, hold_max_hours: float = HOLD_MAX_HOURS) -> set:
    """The holds that have run their course ("<ref>|<reason>", the gate state's nudged keys): its
    agent was first asked at least hold_max_hours ago (first, else at: a row written before Dec 8)
    and the loop was not fixed or closed since (no outcome, or already released). 0: never."""
    if not isinstance(nudged, dict) or not hold_max_hours or hold_max_hours <= 0:
        return set()
    cut = float(now) - float(hold_max_hours) * 3600
    out = set()
    for k, n in nudged.items():
        if not isinstance(n, dict) or n.get("outcome") not in (None, "", "released"):
            continue
        first = float(n.get("first") or n.get("at") or 0)
        if 0 < first <= cut:
            out.add(str(k))
    return out


_PRIO_WORDS = {"urgent": 0, "critical": 0, "high": 1, "medium": 2, "normal": 2, "low": 3}


def priority_rank(p) -> int:
    """A loop's Priority line as a number, 1 first ("1", "P2", "high"); 99 when it has none."""
    t = _one(p).lower()
    m = re.search(r"\d+", t)
    if m:
        return int(m.group(0))
    return next((v for k, v in _PRIO_WORDS.items() if t.startswith(k)), 99)


# A due date means urgency only as it approaches (the owner, Dec 6, about 10:20 AM: [the owner's words, omitted]
#
# ). The synced setting
# dueSoonDays (bridge settings.py); the page has the same rule in voice/web/loopslist.js dueTier.
DUE_SOON_DAYS = 7
# The tiers, most urgent first. later: no due date, one that cannot be read, or one farther out than
# the window: those are equals (a far date does not lift a loop above an old loop with none).
DUE_TIERS = ("overdue", "today", "tomorrow", "soon", "later")
LATER = len(DUE_TIERS) - 1


def soon_days_of(v) -> int:
    """The setting dueSoonDays as whole days (0 or more); anything else: DUE_SOON_DAYS."""
    try:
        n = int(float(v))
    except (TypeError, ValueError):
        return DUE_SOON_DAYS
    return n if n >= 0 else DUE_SOON_DAYS


def _real(p) -> Path:
    """p resolved (one place, so a test can count how often a path is resolved)."""
    return Path(p).resolve()


# _loops's path checks, made once per process (per module object for the fleet's own "loops"):
# resolving paths on every call made the loops feed many times slower.
_LOOPS_HERE = None
_LOOPS_SEEN = (None, False)


def reset_loops_cache() -> None:
    """Forget _loops's cached path checks (tests)."""
    global _LOOPS_HERE, _LOOPS_SEEN
    _LOOPS_HERE, _LOOPS_SEEN = None, (None, False)


def _loops():
    """fleet/loops.py beside this file. The voice bridge loads this module by path, so loops is
    loaded by path too (under its own name when the fleet has not imported it already)."""
    global _LOOPS_HERE, _LOOPS_SEEN
    if _LOOPS_HERE is None:
        _LOOPS_HERE = _real(__file__).with_name("loops.py")
    here = _LOOPS_HERE
    m = sys.modules.get("loops")
    if m is not None:
        if _LOOPS_SEEN[0] is not m:
            _LOOPS_SEEN = (m, _real(getattr(m, "__file__", "") or "") == here)
        if _LOOPS_SEEN[1]:
            return m
    key = "ao_fleet_loops"
    if key not in sys.modules:
        spec = importlib.util.spec_from_file_location(key, here)
        mod = importlib.util.module_from_spec(spec)
        sys.modules[key] = mod
        spec.loader.exec_module(mod)
    return sys.modules[key]


def today_of(now: float = 0.0) -> date:
    """The loop day at now (epoch seconds; now when 0): the local calendar day, starting at 4 AM
    (loops.loop_day, Dec 7: "tomorrow" starts in the morning, not at midnight)."""
    return _loops().loop_day(now)


def _day(v):
    m = re.match(r"^\s*(\d{4})-(\d{2})-(\d{2})", str(v or ""))
    if not m:
        return None
    try:
        return date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    except ValueError:
        return None


def due_tier(due, today: date, soon_days: int = DUE_SOON_DAYS) -> tuple:
    """(tier, days until due or None): 0 overdue, 1 today, 2 tomorrow, 3 within soon_days,
    4 (LATER) no readable date or farther out. Local calendar days."""
    d = _day(due)
    if d is None:
        return LATER, None
    n = (d - today).days
    if n < 0:
        return 0, n
    if n <= 1:
        return 1 + n, n
    return (3, n) if n <= soon_days else (LATER, n)


def due_near(due, today: date, soon_days: int = DUE_SOON_DAYS) -> bool:
    """Overdue, today, tomorrow or within the window: "due" for Lightning round."""
    return due_tier(due, today, soon_days)[0] < LATER


def age_days(since, today: date):
    """Whole days since the loop's Since date as of today (0 or more), or None without a real date."""
    d = _day(since)
    if d is None:
        return None
    return max(0, (today - d).days)


IMPORTANT_STEPS = {"high": 1, "normal": 2, "low": 3}


def importance_step(it: dict, today: date) -> int:
    """The loop's importance as a step, 0 most important (Dec 10, 2026): its Important line (high 1,
    normal 2, low 3), else its Priority line (urgent 0, high or 1 is 1, medium or 2 is 2, low or 3 and
    beyond is 3), else normal (2). A loop open longer than BOOST_DAYS ranks one step higher, never
    above high (1): urgent (0) stays for an explicit urgent line and what needs him now, such as an
    unheard reply to his message (the owner: [the owner's words, omitted]).
    Until Dec 10 only the Priority line counted and a loop without one came after every loop with one
    (low included)."""
    imp = str(it.get("important") or "").strip().lower()
    if imp in IMPORTANT_STEPS:
        step = IMPORTANT_STEPS[imp]
    else:
        p = priority_rank(it.get("priority"))
        step = 2 if p == 99 else min(p, 3)
    a = age_days(it.get("since"), today)
    if a is not None and a > BOOST_DAYS and step > 1:
        step -= 1
    return step


def order_key(it: dict, today: date, soon_days: int = DUE_SOON_DAYS):
    """The one order (the round and the list's Priority sort, voice/web/loopslist.js byPriority):
    overdue (most overdue first), today, tomorrow, within the window (soonest first); then the rest
    as one pool by importance (importance_step: the Important or Priority line, one step up for a
    loop open over BOOST_DAYS), then the oldest first."""
    tier, n = due_tier(it.get("due"), today, soon_days)
    since = it.get("since") if re.match(r"^\d{4}-\d{2}-\d{2}", str(it.get("since") or "")) \
        else "9999"
    iid = str(it.get("id") or "")
    return (tier, n if tier < LATER else 0, importance_step(it, today), str(since)[:10],
            str(it.get("agent") or "").casefold(), int(iid[2:]) if iid[2:].isdigit() else 0)


def sort_items(items: list, now: float = 0.0, soon_days: int = DUE_SOON_DAYS) -> list:
    """items in the one order at now, each with overdue as of today (local)."""
    today = today_of(now)
    out = [dict(i, overdue=due_tier(i.get("due"), today, soon_days)[0] == 0) for i in items or []]
    return sorted(out, key=lambda i: order_key(i, today, soon_days))


# ---- The round's refresh (H-039, the owner, Dec 7, 2026, about 4:30 PM: [the owner's words, omitted]
# ). When he
# turns Lightning round on, the page names its loop stops, the bridge groups them by agent, and
# fleet.py loop-refresh asks each agent (at most once per refresh_window_min) to recheck those
# loops: close or re-point a stale one, else rewrite its Question line as what it would ask him
# now and loop_confirm it. The request's snapshot of each loop (sig and confirmation mark) is kept
# in loop-refresh-state.json: {"agents": {"<agent>@<machine>" casefolded: {"agent", "machine",
# "at", "why", "ids", "snap": {ref: {"sig", "conf"}}, "results": {ref: outcome}}}}. A loop whose
# text or confirmation changed since the request is fresh (refreshed: the request's time).
REFRESH_WINDOW_MIN = 30          # fleet/config.json "loops": {"refresh_window_min": 30}
REFRESH_KEEP_S = 24 * 3600       # a request's snapshot is kept this long
REFRESH_OUT = ("deferred", "to-do", "blocked-by", "dismissed",  # no longer a round stop (and any
               "to-do-answered", "to-do-cap", "covered-by")              # list kind)


def refresh_key(agent: str, machine: str) -> str:
    return f"{agent}@{machine}".casefold()


def refresh_index(state: dict, now: float = 0.0) -> dict:
    """{ref: {"asked": epoch, "sig", "conf"}} from loop-refresh-state.json, requests older than
    REFRESH_KEEP_S left out (now 0: none left out)."""
    out = {}
    for e in ((state or {}).get("agents") or {}).values():
        if not isinstance(e, dict) or (now and now - float(e.get("at") or 0) > REFRESH_KEEP_S):
            continue
        for r, s in (e.get("snap") or {}).items():
            if isinstance(s, dict):
                out[r] = {"asked": float(e.get("at") or 0), "sig": str(s.get("sig") or ""),
                          "conf": _one(s.get("conf"))}
    return out


def refresh_mark(index: dict, r: str, s: str, conf: str) -> dict:
    """The freshness fields of loop r for the feed: refresh_asked (the request's time) when the
    round's refresh asked about it, and refreshed (the same time) once its text or confirmation
    changed since. {} when never asked."""
    e = (index or {}).get(r)
    if not isinstance(e, dict) or not e.get("asked"):
        return {}
    out = {"refresh_asked": e["asked"]}
    if (e.get("sig") and s != e["sig"]) or _one(conf) != _one(e.get("conf")):
        out["refreshed"] = e["asked"]
    return out


def refresh_outcome(snap: dict, row) -> str:
    """What the agent did to a loop the refresh asked about, from the latest read's row of the
    open loops on him (classify "all"; None: not there): closed (closed, or no longer on him),
    out (deferred, made a list loop, blocked by someone else, dismissed), rewritten (its
    text changed), confirmed (only its Confirmed line changed), or "" (nothing yet)."""
    if not isinstance(row, dict):
        return "closed"
    if row.get("why") in REFRESH_OUT or row.get("why") in list_kinds():
        return "out"
    if snap.get("sig") and row.get("sig") and row["sig"] != snap["sig"]:
        return "rewritten"
    if _one(row.get("confirmed")) != _one(snap.get("conf")):
        return "confirmed"
    return ""


REFRESH_CONTEXTS = ("voice", "screen", "desk", "shop")


def refresh_where(contexts) -> str:
    """The sentence the request gains when the voice bridge knows where he is (GTD pass 1b,
    bridge herenow.py, setting contextFilter): which Context tags fit now. "" when none is given
    or every one fits (then the request is word for word as before)."""
    given = list(dict.fromkeys(str(x).strip().casefold() for x in contexts or () if str(x).strip()))
    # his own kinds of work (Dec 8) come after the four, in the bridge's order
    cs = [c for c in REFRESH_CONTEXTS if c in given] + [c for c in given if c not in REFRESH_CONTEXTS]
    if not cs or (len(cs) == len(REFRESH_CONTEXTS) and set(cs) == set(REFRESH_CONTEXTS)):
        return ""
    return (f" Where he is now he can only deal with {' and '.join(cs)}: word each question so he "
            "can settle it that way, or if one truly needs more, give that loop a Context: line "
            "(voice, screen, desk or shop) and it waits until he is there.")


def refresh_text(ids: list, owner: str = "the owner", contexts=None) -> str:
    """The round's request to one agent (an instruction to the agent, never shown to him).
    contexts: where he is now (refresh_where), when the voice bridge sent it."""
    return (f"[Lightning round refresh] {owner} just started Lightning round, and these loops of "
            f"yours that wait on him are in it: {', '.join(ids)}. Before he reaches them, check "
            "your records for each one (notes, memory, the ask ledger, recent messages), then "
            "either close it or fix its Waits on, if it is done, answered, delegated or no longer "
            "waits on him; or rewrite its one Question line as the question you would ask him "
            "right now, in your own words, standing alone and answerable cold by voice (for a "
            "Kind: conversation loop, how you would open that talk), then call loop_confirm for "
            "it with what you checked. If its notes already hold his answer, it is answered: "
            f"never ask him again. Edit only your own OPEN_LOOPS.md. Do not message {owner} or "
            "anyone, do not use ask_owner, and start no other work. Be quick: he may reach your "
            f"loop within a minute.{refresh_where(contexts)} Start your reply with [quiet] and keep it "
            "to one line.")


def classify(rows: list, asks: list = (), queued_ids=(), answered: dict = None,
             now: float = 0.0, soon_days: int = DUE_SOON_DAYS, dismissed: dict = None,
             fresh_days: int = FRESH_DAYS, refresh: dict = None, review_days: int = REVIEW_DAYS,
             review_gate: str = "on", released=None, owner: str = "", todo_seen: dict = None,
             todo_cap: int = TODO_CAP, todo_return_days: int = TODO_RETURN_DAYS) -> dict:
    """rows: roll-up rows (waiting on the owner). asks: every ask record of the ledger.
    queued_ids: ids of the asks in the ask queue now (asks.queue). answered: the store.
    Returns {"items": [...] ordered (sort_items: overdue, today, tomorrow, within soon_days, then
    the rest by Priority, then oldest), "excluded": {reason: n},
    "by_agent": {"agent@machine": {"waiting", "items", "no_question", reason: n}},
    "no_question": n of items with no Question line and no ask,
    "all": every open loop waiting on him, same order, for the open loops list: {ref, agent,
    machine, id, line (list_line), due, overdue, since, deferred, why (its exclusion or ""),
    estimate_min, priority, title, loop_kind (answer, conversation or ""), due_invalid (a Due
    line that could not be read, treated as no date; the bridge logs loop-due-unparsed once),
    sig, confirmed (confirmed_mark), held ({"reason", ...detail} for a held loop); a to-do or
    list loop (to-do or an extension's kind) also say and source (item_line: what the list
    round reads)},
    "held": the held loops {ref, agent, machine, id, title, reason, ...detail}, for the nudges, and
    (Dec 10) the stale ones with shown True: those stay items too, with recheck {reason, ...detail};
    items and rows carry age_days (from Since) and old (OLD_DAYS or more)}.
    dismissed: the bridge's "No longer relevant" store. fresh_days: the freshness window.
    refresh: refresh_index (H-039): items and rows the round's refresh asked about carry
    refresh_asked, and refreshed once the agent changed them since (refresh_mark).
    review_days, review_gate (GTD pass 3): the 7-day review gate (review_hold): "on" holds (as
    stale, gate review), "log" only lists the loops it would hold under review_would_hold (refs),
    "off" skips it.
    released: released_keys (the hold's bound): a loop the gate would hold whose "<ref>|<reason>"
    is in it is offered anyway with its stored question (item hold_released: the reason), listed
    under "released".
    owner: the owner's name, so a Blocked by line naming him is read as his (Dec 10, 2026; a row's
    blocked_kind from the roll-up says the same). Someday loops are left out of every count; their
    refs come back under "someday" (for the audit). So are tracking loops (a Tracks line and no
    Question line, Dec 10), under "tracking".
    todo_seen: the bridge's todo-seen.json (L-252): a quick to-do (is_quick_todo) is an item like any
    loop unless he answered it in a round and its return rule holds it (todo_hold: why
    "to-do-answered"); at most todo_cap quick to-dos of one agent are items (the rest: "to-do-cap").
    Rows and items of a to-do loop carry todo True (the bridge's one-agent round brings them all)."""
    queued = set(queued_ids or ())
    someday = []
    tracking = []
    rel_keys = set(released or ())
    rel = []
    gate = review_gate if review_gate in REVIEW_MODES else "on"
    rdays = int(review_days or 0) if gate == "on" else 0
    would = []
    items, excluded, by_agent, everything, held = [], {}, {}, [], []
    covering = covering_loops([r for r in rows or [] if isinstance(r, dict) and str(r.get("status") or "") != "someday"])
    someday_asked = []
    no_q = 0
    today_d = today_of(now)
    today = today_d.isoformat()
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        if str(row.get("status") or "") == "someday":
            someday.append({"ref": ref(row), "agent": agent_of(row), "machine": str(row.get("machine") or ""),
                            "id": loop_id(row.get("id") or str(row.get("ref") or "").split("/")[-1]),
                            "title": _one(row.get("title"))})
            continue  # GTD someday (Dec 8): not waiting on him now; out of every count here
        if someday_by_ask(asks_for(row, asks)):
            someday_asked.append(ref(row))  # he said someday to its ask; the agent sets Status
            continue
        if _one(row.get("tracks")) and not _one(row.get("question")):
            tracking.append({"ref": ref(row), "agent": agent_of(row),
                             "machine": str(row.get("machine") or ""),
                             "id": loop_id(row.get("id") or str(row.get("ref") or "").split("/")[-1]),
                             "title": _one(row.get("title")), "tracks": _one(row.get("tracks"))})
            continue  # only follows another agent's loop (Dec 10): never on his number
        r = ref(row)
        agent, machine = agent_of(row), str(row.get("machine") or "")
        key = f"{agent}@{machine}"
        a = by_agent.setdefault(key, {"waiting": 0, "items": 0, "no_question": 0})
        a["waiting"] += 1
        s = sig(row)
        conf = confirmed_mark(row)
        mark = refresh_mark(refresh, r, s, conf)
        linked = asks_for(row, asks)
        why, detail = "", {}
        recheck = {}  # age never hides a loop (Dec 10): a stale one stays, marked, its agent asked
        days = age_days(row.get("since"), today_d)
        aged = {"age_days": days, **({"old": True} if days >= OLD_DAYS else {})} if days is not None else {}
        # Blocked by (Dec 10, 2026; see blocked_state): hidden only while the block is real.
        bstate, bdetail, bheld, bnote = "", {}, False, {}
        if row.get("blocked_by") and not row.get("blocked_lifted"):
            bstate, bdetail = blocked_state(row, linked, today, fresh_days, owner)
        if bstate == "owner":
            bnote = {"reason": "blocked-owner", **bdetail}
        elif bstate == "ended":
            bnote = {"reason": "blocked-ended", **bdetail}
        elif isinstance(row.get("blocked_lifted"), dict):
            bnote = {"reason": "blocked-lifted", **row["blocked_lifted"]}
        if bstate == "stale" and f"{r}|blocked" in rel_keys and not row.get("deferred") \
                and not round_kind(row):
            rel.append({"ref": r, "reason": "blocked"})  # asked past the bound: offered as stored
        ahold = ask_answer_hold(row, linked, now)
        qtodo = is_quick_todo(row)
        thold = todo_hold(todo_seen, r, row, now, todo_return_days) if qtodo else {}
        cov = covered_by(row, covering)  # Dec 12: another agent's loop names the same list item
        if str(row.get("status") or "open") != "open":
            why = "closed"
        elif is_dismissed(dismissed, r, s):
            why = "dismissed"
        elif row.get("deferred"):
            why = "deferred"
        elif isinstance(row.get("owner_hold"), dict):
            why, detail = "settled-by-owner", {"owner_event": row["owner_hold"]}
        elif isinstance(row.get("task_hold"), dict):
            why, detail = "task-unclear", {"task_gate": row["task_hold"]}  # taskgate.py (Dec 12)
        elif cov:
            why, detail = "covered-by", {"covered_other": cov}  # only the other agent's loop reaches him
        elif thold:
            why, detail = "to-do-answered", {"todo_hold": thold}  # he answered it in a round (L-252)
        elif round_kind(row) and not qtodo:
            why = round_kind(row)
            # A list loop is read at a list stop (listround.py loop_items), so it passes the
            # same freshness gate (F-051) as a Lightning round loop: held, its agent asked to recheck it,
            # released at the same bound (Dec 9, CoinBot L-14 was read from a Dec 2 note, never refreshed).
            # Not his Lightning round number: a stale one is still held from its list stop, whose
            # list round reads stored lines (Dec 10: age-never-hides covers his number and the open
            # loops list; these have their own round and sections).
            hr, hd = held_reason(row, linked, today, fresh_days, rdays)
            if hr in HELD + RECHECK and f"{r}|{hr}" in rel_keys:
                rel.append({"ref": r, "reason": hr})
            elif hr in HELD + RECHECK:
                detail = {"held_reason": hr, **hd}
        elif bstate in ("fresh", "unknown"):
            why, detail = "blocked-by", {"blocked": bdetail}  # the block is real (or cannot be told)
        elif bstate == "stale" and f"{r}|blocked" not in rel_keys:
            why, detail = "blocked-by", {"blocked": bdetail}  # its agent is asked; bounded
            bheld = True
        elif any(x.get("id") in queued for x in linked):
            why = "ask"
        elif ahold:
            why, detail = "ask-answered", {"answer_hold": ahold}
        elif answered_pending(answered, r, s, now, conf, qsig(row)):
            why = "answered-pending"
            rec = (answered or {}).get(r) or {}
            detail = {"answer_hold": {"at": float(rec.get("at") or 0),
                                      "until": float(rec.get("at") or 0) + ANSWER_HOLD_S}}
        else:
            why, detail = held_reason(row, linked, today, fresh_days, rdays)
            if why in RECHECK:
                # Age never hides a loop (Dec 10): it is an item like any other, marked recheck; its
                # agent is still asked to recheck it (the held list below, shown True).
                recheck, why, detail = {"reason": why, **detail}, "", {}
            elif why in HELD and f"{r}|{why}" in rel_keys:
                rel.append({"ref": r, "reason": why})  # held long enough: offered as stored
                why, detail = "", {}
            elif not why and gate == "log" and review_hold(row, linked, today, review_days):
                would.append(r)  # log-only: brought as before, listed
        list_hold = detail.pop("held_reason", "") if why in list_kinds() else ""
        if why in HELD or list_hold or recheck:
            held.append({"ref": r, "agent": agent, "machine": machine,
                         "id": loop_id(row.get("id") or r.split("/")[-1]),
                         "title": _one(row.get("title")), "sig": s,
                         "reason": list_hold or (why if why in HELD else "") or recheck.get("reason"),
                         **(detail if (why in HELD or list_hold) else
                            {k: v for k, v in recheck.items() if k != "reason"}),
                         **({"shown": True} if recheck and not (why in HELD or list_hold) else {})})
        if bnote and (why in ("deferred", "closed", "dismissed") or why in list_kinds()):
            bnote = {}  # out for another reason: nothing to tell about the line now
        if bheld or bnote:
            # The Blocked by recheck (Dec 10): a stale block is held and its agent asked (bounded);
            # an owner, ended or lifted block is an item and its agent is told to fix the line.
            held.append({"ref": r, "agent": agent, "machine": machine,
                         "id": loop_id(row.get("id") or r.split("/")[-1]),
                         "title": _one(row.get("title")), "sig": s,
                         **({"reason": "blocked", **bdetail} if bheld else
                            {**bnote, "shown": True})})
        if why != "closed":
            # The open loops list (the bolt held, the owner, Dec 6 3:00 AM): every open loop that waits
            # on him, whatever keeps it out of the round, with its Question line or else its title.
            everything.append({"ref": r, "agent": agent, "machine": machine,
                               "id": loop_id(row.get("id") or r.split("/")[-1]),
                               "line": list_line(row), "due": row.get("due") or "",
                               "overdue": bool(row.get("overdue")), "since": _one(row.get("since")),
                               "deferred": _one(row.get("deferred_until")) if row.get("deferred") else "",
                               "estimate_min": _minutes(row.get("estimate_min")),
                               "priority": _one(row.get("priority")), "why": why,
                               "title": _one(row.get("title")), "loop_kind": loop_kind(row),
                               **({"note": _one(row["last_note"])} if row.get("last_note") else {}),
                               "sig": s, "confirmed": conf, "qsig": qsig(row), **mark,
                               **({"held": {"reason": why, **detail}} if why in HELD else {}),
                               **({"held": {"reason": list_hold, **detail}} if list_hold else {}),
                               **({"recheck": recheck} if recheck else {}), **aged,
                               **{k: detail[k] for k in ("blocked", "answer_hold") if k in detail},
                               **({"blocked_note": bnote} if bnote else {}),
                               **({"blocked_held": True} if bheld else {}),
                               **({"due_invalid": True} if row.get("due_invalid") else {}),
                               **({"todo": True, **({"quick": True} if qtodo else {})}
                                  if round_kind(row) == "to-do" else {}),
                               **({"todo_hold": detail["todo_hold"]} if "todo_hold" in detail else {}),
                               **({"covered_other": detail["covered_other"]} if "covered_other" in detail else {}),
                               **({"task_gate_released": row["task_released"]}
                                  if isinstance(row.get("task_released"), dict) else {}),
                               **gtd_of(row)})
            if why in list_kinds() or why == "to-do-answered":
                # The list round reads it (voice bridge listround.py loop_items, Dec 7): the line
                # Lightning round would say (the open ask's words, Question line, else title plus
                # Closes when), so a list loop is asked the same way there.
                oa = next((x for x in sorted(linked, key=lambda x: -float(x.get("created") or 0))
                           if x.get("state") == "open" and _one(x.get("text"))), None)
                everything[-1]["say"], everything[-1]["source"] = item_line(
                    row, oa.get("text") if oa else "")
        if why:
            excluded[why] = excluded.get(why, 0) + 1
            a[why] = a.get(why, 0) + 1
            continue
        open_ask = next((x for x in sorted(linked, key=lambda x: -float(x.get("created") or 0))
                         if x.get("state") == "open" and _one(x.get("text"))), None)
        line, source = item_line(row, open_ask.get("text") if open_ask else "",
                                 fresh=bool(mark.get("refreshed")) and s != (refresh or {}).get(r, {}).get("sig"))
        if source == "title":
            no_q += 1
            a["no_question"] += 1
        a["items"] += 1
        items.append({"ref": r, "agent": agent, "machine": machine,
                      "id": loop_id(row.get("id") or r.split("/")[-1]),
                      "title": _one(row.get("title")), "line": line, "source": source,
                      **({"note": _one(row["last_note"])} if row.get("last_note") else {}),
                      "due": row.get("due") or "", "overdue": bool(row.get("overdue")),
                      "since": _one(row.get("since")), "sig": s, "confirmed": conf,
                      "qsig": qsig(row), **mark,
                      "loop_kind": loop_kind(row), "estimate_min": _minutes(row.get("estimate_min")),
                      "priority": _one(row.get("priority")),
                      "ask_id": open_ask.get("id") if open_ask else "", **gtd_of(row),
                      **({"recheck": recheck} if recheck else {}), **aged,
                      **({"blocked_note": bnote} if bnote else {}),
                      **({"todo": True, "quick": True} if qtodo else {}),
                      **({"hold_released": rel[-1]["reason"]} if rel and rel[-1]["ref"] == r else {}),
                      **({"task_gate_released": row["task_released"]}
                         if isinstance(row.get("task_released"), dict) else {})})
    items = sort_items(items, now, soon_days)
    items = _todo_cap(items, everything, excluded, by_agent, todo_cap)
    everything = sort_items(everything, now, soon_days)
    out = {"items": items, "excluded": excluded, "by_agent": by_agent, "no_question": no_q,
           "all": everything, "held": held, "fresh_days": int(fresh_days)}
    if someday_asked:
        out["someday_by_ask"] = someday_asked  # out of every count, like Status: someday
    if someday:
        out["someday"] = someday
    if tracking:
        out["tracking"] = tracking  # Tracks line, no Question (Dec 10): out of every count
    if would:
        out["review_would_hold"] = would
    if rel:
        out["released"] = rel
    return out


def _todo_cap(items: list, everything: list, excluded: dict, by_agent: dict, cap: int) -> list:
    """At most cap quick to-dos of one agent stay items, in the round's order (L-252: "about five
    such to-do loops of one agent per round pass"); the rest are counted under "to-do-cap" and come
    on a later read. cap 0 or less: no limit."""
    if not cap or cap <= 0:
        return items
    seen: dict = {}
    keep, over = [], set()
    for it in items:
        if it.get("todo"):
            k = f"{it.get('agent')}@{it.get('machine')}"
            seen[k] = seen.get(k, 0) + 1
            if seen[k] > cap:
                over.add(it["ref"])
                excluded["to-do-cap"] = excluded.get("to-do-cap", 0) + 1
                a = by_agent.get(k)
                if a is not None:
                    a["items"] = max(0, a.get("items", 0) - 1)
                    a["to-do-cap"] = a.get("to-do-cap", 0) + 1
                    if it.get("source") == "title":
                        a["no_question"] = max(0, a.get("no_question", 0) - 1)
                continue
        keep.append(it)
    for row in everything:
        if row.get("ref") in over:
            row["why"] = "to-do-cap"
    return keep


def gate_counts(res: dict) -> dict:
    """The freshness gate's numbers for the log and the daily audit: offered (items), held by
    reason, dismissed."""
    ex = res.get("excluded") or {}
    out = {"offered": len(res.get("items") or []),
           "held": {k: int(ex.get(k) or 0) for k in HELD if ex.get(k)},
           "dismissed": int(ex.get("dismissed") or 0)}
    shown = sum(1 for h in res.get("held") or [] if h.get("shown") and h.get("reason") == "stale")
    if shown:  # stale, its agent asked to recheck, but still in his round and count (Dec 10)
        out["recheck"] = shown
    blk = {}  # the Blocked by recheck (Dec 10, pm): held stale blocks, and items whose line is wrong
    for h in res.get("held") or []:
        if str(h.get("reason") or "").startswith("blocked"):
            blk[h["reason"]] = blk.get(h["reason"], 0) + 1
    if blk:
        out["blocked"] = blk
    review = sum(1 for h in res.get("held") or [] if h.get("gate") == "review")
    if review:  # of the stale ones, held by the 7-day review gate (GTD pass 3)
        out["review_held"] = review
    if res.get("review_would_hold"):
        out["review_would_hold"] = len(res["review_would_hold"])
    if res.get("released"):  # held past the bound (HOLD_MAX_HOURS): offered as stored
        out["released"] = len(res["released"])
    return out


def held_line(h: dict, owner: str = "the owner") -> str:
    """One loop's part of the agent's recheck note: its id, why it is held, what to do."""
    lid = h.get("id") or "?"
    if h.get("reason") == "parked":
        return (f"{lid} ({_one(h.get('title'))[:80]}): its notes say {owner} parked or deferred it, but "
                "it has no Deferred until date. Set one (loop_defer, or a `Deferred until: "
                "YYYY-MM-DD (by ...; reason)` line), or close it.")
    if h.get("reason") == "covered":
        c = h.get("covered_by") or {}
        other = f" \"{_one(c.get('title'))[:80]}\"" if c.get("title") else ""
        return (f"{lid} ({_one(h.get('title'))[:80]}): your {c.get('id')}{other} "
                f"({c.get('status') or 'open'}, updated {c.get('on')}) looks like the same subject "
                f"(shared words: {', '.join(c.get('words') or [])}). Merge them or close the one that "
                f"is done; if they are different subjects, or both still wait on {owner}, call "
                f"loop_confirm for {lid} and it is not held for this again within "
                f"{h.get('fresh_days') or FRESH_DAYS} days.")
    t = f"{lid} ({_one(h.get('title'))[:80]})"
    if h.get("reason") == "settled-by-owner":
        e = h.get("owner_event") or {}
        return (f"{t}: {owner} settled something himself with {e.get('person') or 'the person it names'} "
                f"(owner event {e.get('event') or '?'}). Close it if that settled it; otherwise call "
                "loop_confirm with what you checked.")
    b = _one(h.get("blocked_by"))[:120]
    if h.get("reason") == "blocked":
        return (f"{t}: its Blocked by line ({b}) keeps it out of {owner}'s round, and nothing on it was "
                f"dated or confirmed in {h.get('fresh_days') or FRESH_DAYS} days (last "
                f"{h.get('touched') or 'never'}). Is the blocker still real? Check it (the other agent's "
                "loop or notes, the outside party's reply, the gate), then either call loop_confirm with "
                "what you checked (it stays out of his round while the block is confirmed) or remove the "
                f"Blocked by line. If only {owner} can tell whether it happened, the line is wrong: remove "
                f"it, the loop waits on him. Unchecked, it comes back into his round and count after "
                f"{HOLD_MAX_HOURS} hours.")
    if h.get("reason") == "blocked-owner":
        return (f"{t}: its Blocked by line names {owner} ({b}). A loop blocked by him waits on him, so it "
                f"is in his round and count now. Remove the Blocked by line (Waits on already says "
                f"{owner}) and make its Question the one thing you need from him; if it no longer needs "
                "him, close it or fix Waits on.")
    if h.get("reason") == "blocked-ended":
        return (f"{t}: its Deferred until date ({h.get('until')}) has passed and its Blocked by line "
                f"({b}) was not confirmed since, so it is back in {owner}'s round and count. If the "
                "block still stands, call loop_confirm with what you checked (or loop_defer to a new "
                "date); if it does not, remove the Blocked by line.")
    if h.get("reason") == "blocked-lifted":
        what = h.get("gate") or h.get("loop") or b
        return (f"{t}: the {h.get('by') or 'blocker'} its Blocked by line names ({what}) is "
                f"{h.get('state') or 'done'}, so the fleet lifted the block and it is in {owner}'s round "
                "and count now. Remove the Blocked by line when you next edit it.")
    # Stale (Dec 10): no longer held; it stays in his round and his count until you deal with it.
    still = f" It stays in {owner}'s round and count meanwhile (age never hides a loop)."
    if h.get("gate") == "review":
        return (f"{lid} ({_one(h.get('title'))[:80]}): its last review is older than "
                f"{h.get('fresh_days') or REVIEW_DAYS} days (last {h.get('touched') or 'never'}). "
                f"Review it: if it still waits on {owner}, call loop_confirm with what you checked "
                "(that counts as a review) or stamp a new `Reviewed:` date; if it is done, "
                "delegated or answered, close it." + still)
    return (f"{lid} ({_one(h.get('title'))[:80]}): no dated note or confirmation in "
            f"{h.get('fresh_days') or FRESH_DAYS} days (last {h.get('touched') or 'never'}). Recheck "
            f"your records: if it still waits on {owner}, call loop_confirm with what you checked; "
            "if it is done, delegated or answered, close it; if it waits on someone else, fix "
            "Waits on; if he put it off, give it a Deferred until date (loop_defer)." + still)


def nudge_text(held_rows: list, owner: str = "the owner") -> str:
    """The one note to an agent for its held and stale loops (at most once a loop a day)."""
    if all(h.get("shown") for h in held_rows or []):
        head = (f"Your open loops below wait on {owner} and need a recheck (the fleet asks you, not "
                "him); they stay in his round and count meanwhile:")
    else:
        head = (f"Your open loops below wait on {owner} and need a recheck (the fleet asks you, not "
                "him); a held one is kept out of his round until you recheck it:")
    lines = [head]
    lines += [f"- {held_line(h, owner)}" for h in held_rows]
    lines.append("Only you edit your OPEN_LOOPS.md.")
    return "\n".join(lines)


def dismiss_text(lid: str, owner: str = "the owner", at: str = "") -> str:
    """The message he sends with "No longer relevant" (the page writes the same words,
    voice/web/loopdismiss.js dismissText; kept here for the fleet's own reminder)."""
    when = f", {at}" if at else ""
    return (f"[loop {lid}] No longer relevant ({owner}{when}). Close this loop, or correct who it "
            f"waits on. Then recheck every other loop of yours that waits on {owner}: close what is "
            "done, delegated or answered, and put a Deferred until date on what is parked.")


def dismiss_reminder_text(entry: dict, owner: str = "the owner", at: str = "") -> str:
    """The one reminder 30 minutes after a dismissal the agent's file still does not show."""
    return (f"Reminder: {owner} said your loop {entry.get('id')} is no longer relevant"
            f"{' at ' + at if at else ''}, and it is still open and waiting on him in your "
            "OPEN_LOOPS.md. Close it, or correct who it waits on. It stays out of his round "
            "meanwhile.")


def mode_of(v) -> str:
    """The setting's value as a mode: off, due or all. A stored true or false (the first,
    on/off form) means all or off; anything else unknown is the default."""
    if v is True:
        return "all"
    if v is False:
        return "off"
    v = str(v or "").strip().lower()
    return v if v in MODES else DEFAULT_MODE


def apply_mode(res: dict, mode: str, soon_days: int = DUE_SOON_DAYS, now: float = 0.0) -> dict:
    """res with only the items the mode admits: due keeps loops that are due (overdue, today,
    tomorrow or within soon_days; the others, a far date included, are counted under no-due),
    all keeps every item, off none."""
    mode = mode_of(mode)
    items = list(res.get("items") or [])
    ex = dict(res.get("excluded") or {})
    if mode == "due":
        today = today_of(now)
        keep = [i for i in items if due_near(i.get("due"), today, soon_days)]
        if len(keep) < len(items):
            ex["no-due"] = ex.get("no-due", 0) + len(items) - len(keep)
        items = keep
    elif mode == "off":
        items = []
    return dict(res, items=items, excluded=ex, mode=mode,
                no_question=sum(1 for i in items if i.get("source") == "title"))


def report_text(res: dict, owner: str = "the owner") -> str:
    """The numbers in plain lines, for whoever decides whether to turn it on."""
    items, ex, by = res.get("items") or [], res.get("excluded") or {}, res.get("by_agent") or {}
    total = sum(v["waiting"] for v in by.values())
    out = [f"Loops waiting on {owner}: {total} (open, every Mac reached)",
           f"Would enter Lightning round (mode {res.get('mode') or 'all'}): {len(items)}",
           f"Excluded: {sum(ex.values())}" + (" (" + ", ".join(
               f"{k} {ex[k]}" for k in reasons() if ex.get(k)) + ")" if ex else ""),
           f"Items with no Question: line (title plus Closes when is read): "
           f"{res.get('no_question', 0)}", "", "Per agent (waiting / would enter / no question"
           " / excluded):"]
    for k in sorted(by, key=lambda k: (-by[k]["waiting"], k.casefold())):
        v = by[k]
        exs = ", ".join(f"{r} {v[r]}" for r in reasons() if v.get(r))
        out.append(f"  {k}: {v['waiting']} / {v['items']} / {v['no_question']}"
                   + (f" / {exs}" if exs else ""))
    if res.get("mode") == "due" and items:  # the exact list, to check before it goes live
        out += ["", "These would enter (agent, loop, title, due, Question: line):"]
        for i in items:
            out.append(f"  {i['agent']}@{i['machine']} {i['id']}: {i['title']} | due {i['due']}"
                       f"{' (overdue)' if i.get('overdue') else ''} | "
                       f"{'has Question' if i.get('source') == 'question' else 'asked: ' + str(i.get('ask_id')) if i.get('source') == 'ask' else 'no Question'}")
    if res.get("unreachable"):
        out.append("")
        out.append("Not reached: " + ", ".join(f"{m} ({e})" for m, e in
                                               res["unreachable"].items()))
    if res.get("missing") or res.get("unformatted"):
        out.append("No loop file: " + ", ".join(res.get("missing") or []) +
                   ("; unformatted: " + ", ".join(res["unformatted"])
                    if res.get("unformatted") else ""))
    return "\n".join(out)


# ---- The audit (Dec 10, 2026). The owner: [the owner's words, omitted]
# , and "the issue of not actually seeing all of the truly open rounds is
# definitely important". Every open loop that waits on him, grouped by why it is not in his number
# right now, so a hidden loop always has a named, dated reason; one with no valid reason is an error.
# The operator stays out of the round ([the owner's words, omitted]
# ), so its own loops on him are listed as needing a home with the agent that owns the subject.
# fleet.py loops audit runs it read only; the fleet's gate pass logs its counts once a day.
AUDIT_GROUPS = (
    ("counted", "in his number"),
    ("ask", "in his number as a queued ask"),
    ("deferred", "deferred to a future date"),
    ("gate", "waiting on a closed fleet gate"),
    ("someday", "someday"),
    ("to-do", "his to-do, not in his number now"),
    ("context", "context does not fit where he is"),
    ("later", "his Later"),
    ("blocked", "blocked by someone else"),
    ("answered", "answered-hold"),
    ("held", "held for its agent (parked or covered)"),
    ("dismissed", "he said no longer relevant"),
    ("operator", "operator's own: needs a home"),
    ("error", "hidden with no valid reason"),
)
AUDIT_IN_NUMBER = ("counted", "ask")


def audit_groups() -> tuple:
    """AUDIT_GROUPS with every list kind an extension adds right after to-do (its label, else
    "his <kind> (its own round)")."""
    i = [g for g, _ in AUDIT_GROUPS].index("to-do") + 1
    extra = tuple((k["kind"], k.get("label") or f"his {k['kind']} (its own round)")
                  for k in _loops().list_kinds() if k["kind"] not in dict(AUDIT_GROUPS))
    return AUDIT_GROUPS[:i] + extra + AUDIT_GROUPS[i:]


def _clock(ts) -> str:
    try:
        t = float(ts or 0)
    except (TypeError, ValueError):
        return ""
    if t <= 0:
        return ""
    import time as _t
    return _t.strftime("%b %-d %-I:%M %p", _t.localtime(t))


def _fits(it: dict, contexts) -> bool:
    tag = _one(it.get("context") or "").casefold()
    if tag == "errands":  # L-254: only while an errands run is on, never by default
        return contexts is not None and "errands" in {str(c).casefold() for c in contexts}
    if contexts is None:
        return True
    return not tag or tag in {str(c).casefold() for c in contexts}


def audit_reason(it: dict, *, now: float = 0.0, later: dict = None, contexts=None,
                 operator: str = "operator", dismissed: dict = None) -> tuple:
    """(group, why) for one row of classify's "all" (see AUDIT_GROUPS); why names the reason with its
    date or time, or what is missing when the group is error."""
    agent = str(it.get("agent") or "")
    why = str(it.get("why") or "")
    if operator and agent.casefold() == str(operator).casefold():
        return "operator", ("waits on the owner in the operator's own file; hand it to the agent that "
                            f"owns the subject ({why or 'otherwise in his number'})")
    if why == "deferred":
        if it.get("gate_state") == "closed":
            g = it.get("gate") or it.get("gate_id") or "?"
            return "gate", f"gate {g}" + (f", check back {it['gate_check_back']}"
                                          if it.get("gate_check_back") else "")
        if re.match(r"^\d{4}-\d{2}-\d{2}", _one(it.get("deferred"))):
            return "deferred", f"until {_one(it.get('deferred'))}"
        return "error", "deferred with no real date"
    if why == "to-do":  # L-252: only a quick one is read in Lightning round
        return why, "not quick (no Shape: quick): its own round, or the one-agent round's purge"
    if why == "to-do-answered":
        h = it.get("todo_hold") or {}
        return "to-do", (f"quick, answered in a round {_clock(h.get('at'))}; back {_clock(h.get('until'))} "
                         "or when its Deferred until or Due date arrives")
    if why == "covered-by":
        c = it.get("covered_other") or {}
        return "to-do", f"covered by {c.get('agent') or '?'} {c.get('id') or '?'}"
    if why == "to-do-cap":
        return "to-do", "quick, over the per-agent cap of quick to-dos this pass; comes on a later pass"
    if why in list_kinds():
        return why, "kind " + why
    if why == "blocked-by":
        b = it.get("blocked") or {}
        who = _one(b.get("blocked_by"))[:80] or "?"
        if b.get("confirmed"):
            return "blocked", f"blocked by {who}, confirmed {b['confirmed']}"
        if it.get("blocked_held"):
            return "blocked", (f"blocked by {who}, unconfirmed since {b.get('touched') or 'never'}: "
                               f"its agent is asked, back in his round {HOLD_MAX_HOURS} h after the first ask")
        if b.get("touched"):
            return "blocked", f"blocked by {who}, last dated {b['touched']}"
        return "error", f"blocked by {who} with no date (its Mac sends no freshness facts)"
    if why == "ask":
        return "ask", "an ask of this loop is in the ask queue"
    if why in ("ask-answered", "answered-pending"):
        h = it.get("answer_hold") or {}
        if h.get("until"):
            src = f"ask {h['ask_id']}" if h.get("ask_id") else "his answer in the round"
            return "answered", f"{src} at {_clock(h.get('at'))}, held until {_clock(h['until'])}"
        return "error", "answered-hold with no time"
    if why == "settled-by-owner":
        e = (it.get("held") or {}).get("owner_event") or {}
        return "held", (f"settled by {e.get('person') or '?'} (owner event {e.get('event') or '?'}, "
                        f"{e.get('channel') or '?'}); its agent was told, back by {_clock(e.get('until'))} "
                        "unless it confirms or closes it")
    if why == "task-unclear":
        g = (it.get("held") or {}).get("task_gate") or {}
        return "held", (f"task unclear ({', '.join(g.get('missing') or []) or '?'}) since "
                        f"{_clock(g.get('first'))}; its agent and the clarifier were told")
    if why in HELD:
        h = it.get("held") or {}
        on = h.get("parked_on") or (h.get("covered_by") or {}).get("on") or ""
        return "held", f"{why}{' since ' + on if on else ''}; its agent is asked, bounded at {HOLD_MAX_HOURS} h"
    if why == "dismissed":
        d = next((v for v in (dismissed or {}).values() if isinstance(v, dict)
                  and v.get("ref") == it.get("ref")), {})
        return "dismissed", f"no longer relevant{' at ' + _clock(d.get('at')) if d.get('at') else ''}"
    if why:
        return "error", f"left out as {why}, which the audit does not know"
    e = (later or {}).get(it.get("ref"))
    if isinstance(e, dict) and float(e.get("until") or 0) > now:
        return "later", f"his Later until {_clock(e.get('until'))}"
    if not _fits(it, contexts):
        return "context", f"Context {it.get('context')}, he is at {', '.join(contexts or [])}"
    return "counted", ("quick to-do" if it.get("todo") else
                       "recheck asked" if it.get("recheck") else
                       "its Blocked by line is wrong; agent told" if it.get("blocked_note") else
                       f"hold released ({it['hold_released']})" if it.get("hold_released") else "")


def audit(res: dict, *, now: float = 0.0, later: dict = None, contexts=None, operator: str = "operator",
          dismissed: dict = None, someday_rows=()) -> dict:
    """The audit of one classified read (classify's result, its "all" rows). contexts: where he is
    now (None: unknown, every context fits). someday_rows: the someday loops on him (the roll-up's
    someday read; the feed's own read leaves them out). {"number": loops in his number (the bolt's
    loop part, operator's own left out), "agents": agents in it, "counts": {group: n},
    "groups": {group: [{ref, agent, machine, id, title, why}]}, "errors": n}."""
    groups: dict = {}
    byref = {i.get("ref"): i for i in res.get("items") or []}
    for it in res.get("all") or []:
        extra = byref.get(it.get("ref")) or {}
        row = dict(it, **({"hold_released": extra["hold_released"]} if extra.get("hold_released") else {}))
        g, why = audit_reason(row, now=now, later=later, contexts=contexts, operator=operator,
                              dismissed=dismissed)
        groups.setdefault(g, []).append({"ref": it.get("ref"), "agent": it.get("agent"),
                                         "machine": it.get("machine"), "id": it.get("id"),
                                         "title": _one(it.get("title"))[:80], "why": why})
    for s in list(someday_rows or []) + list(res.get("someday") or []):
        if not isinstance(s, dict) or any(x.get("ref") == s.get("ref") for x in groups.get("someday") or []):
            continue
        groups.setdefault("someday", []).append({"ref": s.get("ref"), "agent": s.get("agent"),
                                                 "machine": s.get("machine"), "id": s.get("id"),
                                                 "title": _one(s.get("title"))[:80], "why": "Status someday"})
    counts = {g: len(groups[g]) for g, _ in audit_groups() if groups.get(g)}
    num = [x for g in AUDIT_IN_NUMBER for x in groups.get(g) or []]
    return {"number": len(num), "agents": len({f"{x['agent']}@{x['machine']}".casefold() for x in num}),
            "counts": counts, "groups": groups, "errors": counts.get("error", 0),
            "contexts": list(contexts) if contexts is not None else None}


def audit_text(a: dict, owner: str = "the owner") -> str:
    """The audit in plain lines (deferred, someday and to-do loops are only counted: long lists that
    carry their own dates or rounds)."""
    out = [f"Loops in {owner}'s number now: {a.get('number', 0)} (from {a.get('agents', 0)} agents)"
           + (f"; where he is: {', '.join(a['contexts'])}" if a.get("contexts") else ""),
           "By reason: " + (", ".join(f"{g} {a['counts'][g]}" for g, _ in audit_groups()
                                      if (a.get("counts") or {}).get(g)) or "none")]
    for g, label in audit_groups():
        rows = (a.get("groups") or {}).get(g) or []
        if g == "to-do" and rows:
            # L-252: the to-dos by reason (not quick, answered, over the cap, covered by another agent);
            # the long "not quick" list is only counted.
            by: dict = {}
            for x in rows:
                w = x["why"]
                k = ("not quick" if w.startswith("not quick") else "answered" if w.startswith("quick, answered")
                     else "over the cap" if w.startswith("quick, over") else "covered" if w.startswith("covered")
                     else w[:40])
                by[k] = by.get(k, 0) + 1
            out += ["", f"{label} ({len(rows)}): " + ", ".join(f"{k} {n}" for k, n in by.items())]
            out += [f"  {x['agent']}@{x['machine']} {x['id']} {x['title']}: {x['why']}" for x in rows
                    if not x["why"].startswith("not quick")]
            continue
        if not rows or g in ("deferred", "someday"):
            continue
        out += ["", f"{label} ({len(rows)}):"]
        out += [f"  {x['agent']}@{x['machine']} {x['id']} {x['title']}: {x['why']}" for x in rows]
    if a.get("errors"):
        out += ["", f"ERRORS: {a['errors']} hidden loop(s) with no valid reason (listed above)."]
    return "\n".join(out)
