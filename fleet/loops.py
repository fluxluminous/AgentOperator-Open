"""loops: the fleet standard for open loops (OPEN_LOOPS.md in each agent's own folder).

Why this exists (2026-11-28): every agent keeps a list of what is left waiting (on the owner,
on another agent, on an outside party, or on its own unfinished work). One shared format lets
the fleet answer "what is everyone waiting on" by reading the files, with no database.

OPEN_LOOPS.md:
    # Open loops: <agent fleet name>
    Reviewed: <date time>

    ## Open

    ### L-12 Short title of the loop
    - Waits on: <owner name>          (the owner, an agent's fleet name, self, or external: <name>)
    - Blocked by: external: Wade (reply on sanding day)      (optional)
    - Since: 2026-11-25
    - Closes when: he picks one of the three options
    - Deferred until: 2026-12-05 (by the owner, 2026-11-28; after the trip)     (optional; a time of
                                       day may follow the date: 2026-12-05 3:00 PM, Dec 8 clock)
    - Due: 2026-12-10                 (optional, only for a real deadline)
    - Question: Ship the 40 boards now or wait for the new stencil?   (when it waits on the owner)
    - Kind: to-do                     (optional: to-do, or a kind an extension adds, which skip
                                       Lightning round; or answer (one reply settles it) or
                                       conversation (a back-and-forth))
    - Estimate: 10                    (optional: minutes of the owner's own time to answer or do it)
    - Next: CoinBot sends the Dec invoice draft   (optional GTD lines, Dec 8; see GTD below)
    - Context: voice                  (voice, screen, desk, shop, errands; agenda: <person>)
    - Where: hardware store           (optional, Dec 12: an errands loop's stop, a saved place or a kind)
    - Chase after: 2026-12-10
    - Reviewed: 2026-12-06
    - Shape: quick                    (quick or conversation; Kind answer/conversation map to it)
    - Important: high                 (high, normal or low)
    - Gate: boards arrived            (optional, Dec 8 clock: held until that fleet gate opens)
    - Person: Clara Hale           (optional, Dec 12: who it is about; owner events match it)
    - Thread: wa-1123-2026-12-07-l1   (optional, Dec 12: the item or thread id an event names)
    - Tracks: coinbot L-88          (optional, Dec 10: only follows that agent's loop; with no
                                       Question line it never counts on the owner, loopfeed.py)
    - Status: open                    (open, someday, or closed <date> by <name>)
    - Notes:
      - 2026-11-26 operator: the owner said he will decide after the trip

    ## Closed
    ...

Pure: parse(), add_note() and block() do no I/O. The owner's name is passed in (it lives in
the fleet's settings), never written here.
"""

from __future__ import annotations

import importlib.util
import re
import sys
import time
from datetime import date
from pathlib import Path

FILE = "OPEN_LOOPS.md"
RULE_HEADING = "## Open loops (fleet standard)"
OWNER_WORDS = ("owner", "the owner")  # always the owner, whatever the configured name

# The block as fixed 2026-11-28 with the owner's amendment, plus (2026-12-02) check your own
# records before asking the owner, and (2026-12-02) mark a hard block with
# blocked_on_owner when the work is fully stopped, and (2026-12-02, the ask ledger) a question
# for the owner goes through ask_owner, and (2026-12-06, Lightning round loops) the optional
# Question: and Kind: lines, and (2026-12-06, loop timers) Kind: answer or conversation and
# reading your measured history before an Estimate:, and (2026-12-06) an unanswered
# question stays open and is asked again, and the fleet's Unanswered: loops are kept, and
# (2026-12-06, F-051 loop freshness) held loops, loop_confirm and "No longer relevant", and
# (2026-12-09, L-240) the live Lightning round's prepare message, and (2026-12-10) age never hides
# a loop (stale is a recheck, not a hold) and an honest "nothing" at the round, and (Dec 10, pm) a
# Blocked by line hides a loop only while the block is real, rechecked daily, and (Dec 10, about
# 4:30 PM) the optional Tracks line of a loop that only follows another agent's loop. OWNER is
# replaced by the owner's name from settings ("The owner" gives the exact announced text).
_BLOCK_TEMPLATE = (
    "## Open loops (fleet standard)\n"
    "- Keep every open item in `OPEN_LOOPS.md` in this folder, in the fleet format: one "
    "`### L-<number> <title>` entry per loop with the lines `Waits on:` (OWNER, an agent's "
    "fleet name, self, or `external: <name>` for an outside party), optional `Blocked by:` "
    "(what the one you wait on is waiting for, same form, with a short reason), `Since:`, "
    "`Closes when:`, `Status:` (open, or closed <date> by <name>) and dated `Notes:`, plus an "
    "optional `Tracks: <agent> L-<n>` on a loop that only follows another agent's loop on the "
    "same subject (see Working with other agents), and an optional `List item: <slug>` on a loop "
    "about one of OWNER's to-do list items (his to-do agent writes the same slug on its own to-do "
    "loop; then only your loop reaches him). When he answers a loop that carries `List item:` or that "
    "another agent's loop `Tracks:`, the fleet sends each tracking agent his exact words by fleet "
    "message: take them as his answer. Open loops go under `## Open`, closed ones "
    "under `## Closed`.\n"
    "- Add a loop the moment something is left waiting: on OWNER, on another agent, on an "
    "outside party, or on your own unfinished work. Close it yourself when it is done. Only "
    "you close your loops; others may add a dated note, never edit or close.\n"
    "- Before you set a loop to wait on OWNER or ask OWNER a question, "
    "check your own records first (memory, notes, handoffs, loops, chat history, logs) and "
    "what other agents' loops already say; if they settle it, answer it yourself and close "
    "the loop. Look up old facts OWNER is unlikely to remember instead of asking, and say in "
    "every question you send that you checked your records.\n"
    "- A question for OWNER goes through `ask_owner` with what you checked, never only in a "
    "reply or a message to the operator; when it is refused, the refusal carries OWNER's "
    "earlier answer, so use it. You ask OWNER yourself, in your own words: the operator never "
    "carries your question or need to him, and when it learns you need him it asks you to put it "
    "to him. Tell the operator only when something is stuck (a dialog waiting on a Mac, a tool or "
    "session that will not work, an ask long unanswered).\n"
    "- When you asked OWNER a question and his reply did not answer it (he skipped it, "
    "answered only part, or talked about something else), it is still open: keep it as a loop "
    "that waits on OWNER, with its `Question:` line. Never drop it and never assume an answer.\n"
    "- Ask it again at the next natural moment, one question at a time, and say it is a re-ask. "
    "Before you re-ask, check your records and the ask ledger (`ask_owner` shows what he "
    "already answered) in case he answered elsewhere.\n"
    "- The fleet turns an ask left unanswered for two hours into an `Unanswered:` loop in your "
    "`OPEN_LOOPS.md`. Keep that loop, never delete it, and close it when he answers.\n"
    "- When your work is fully stopped until OWNER does something nobody else can do, call "
    "`blocked_on_owner` at once instead of only writing it in a reply or a loop; never use it "
    "for a question you can work around.\n"
    "- A loop is not a to-do unless OWNER says so. Numbers are never reused. Move loops "
    "closed more than 14 days ago to `OPEN_LOOPS_ARCHIVE.md`.\n"
    "- Your goal is zero open loops. To see what other agents are waiting on, use the fleet "
    "loops tools, not their transcripts.\n"
    "- To put a loop aside, add `Deferred until: YYYY-MM-DD (by <who>, <date>; reason)` after "
    "`Closes when:`; it must carry a real date, and you remove the line when the loop is taken "
    "up again. Add `Due: YYYY-MM-DD` only for a real deadline.\n"
    "- Each open loop that waits on OWNER carries a `Question:` line: one sentence he can "
    "answer cold by voice, with no other context (Lightning round reads it to him). If you "
    "cannot phrase such a question, the loop probably does not wait on OWNER: fix `Waits on:` "
    "or close it. A message from OWNER that starts `[loop L-<n>]` is his answer to that loop. "
    "When such a message arrives (or one whose app note names one of your loops), reread that "
    "loop before you reply and answer as the one who asked, since the app read him your stored "
    "`Question:` line in your name; never reply that you did not ask it, and if his words end in "
    "a question mark, answer his question and keep the loop open. "
    "The same for any item the app showed him in your name: a message that starts "
    "`[todo <id>] said:`, or whose app note names your ask or a line "
    "about you, is about that item; look it up by its id and answer about it, never ask him "
    "which one he means. "
    "One of OWNER's own to-dos gets `Kind: to-do` "
    "(or a title starting `To-do:`); it goes to its own "
    "round, not Lightning round, unless a to-do also has `Shape: quick` (2 minutes or less: one "
    "answer or a short talk settles it): then it counts in Lightning round like any loop on OWNER, "
    "at most 5 of yours a pass, and once he has answered it there it comes back only when its "
    "`Deferred until:` or `Due:` date arrives, or after 14 days. Optional: `Estimate: <minutes>`, your guess of OWNER's own "
    "time to answer or do it (his open loops list sorts by it); never ask him for one. "
    "Optional: `Kind: answer` (one reply settles it) or `Kind: conversation` (a back-and-forth "
    "with OWNER); the app measures his real time on each loop, so read your own history with "
    "`loop_times` before you write an `Estimate:`.\n"
    "- A loop that waits on OWNER stays in his count and his round however old it is: age never "
    "hides it, and nothing is closed for its age. When it has no dated note, `Confirmed:` line or "
    "`Since:` within the last 3 days, the fleet asks you, not him, at most once a day, to recheck "
    "it: recheck your records, then call `loop_confirm` if it still waits on OWNER (it writes "
    "`- Confirmed: YYYY-MM-DD (by <your name>; checked: <what you checked>)` just before "
    "`Status:`; the same line written by hand counts too), close it if it is done, delegated "
    "or answered, or give it a `Deferred until:` date if he put it off. A loop with a parking "
    "note but no `Deferred until:` date, or an older loop of yours on the same subject as a newer "
    "one, is held out of his round until you fix it: give it a date, or merge or close one of "
    "the two (a wrong same-subject pairing: confirm it, and it is not held for that again within "
    "the 3 days). A message from OWNER "
    "`[loop L-<n>] No longer relevant` means close that loop or correct who it waits on, then "
    "recheck every other loop of yours that waits on him.\n"
    "- A `Blocked by:` line keeps a loop out of OWNER's round and count only while the block is real. "
    "Never write `Blocked by: OWNER`: a loop blocked by him waits on him, and it counts; a blocker only "
    "OWNER can report on (has the delivery come?) is no block either. When a blocked loop has no "
    "dated note or `Confirmed:` line within the last 3 days, the fleet asks you once a day to check "
    "the blocker: call `loop_confirm` with what you checked if it still stands, or remove the line; "
    "unchecked, the loop comes back to him 12 hours after the first ask. When its `Deferred until:` "
    "date passes it comes back too, unless you confirmed the block since. A loop (`Blocked by: "
    "L-<n>`) or a fleet gate (`Blocked by: gate: <name>`) it names is lifted by the fleet once that "
    "loop closes or the gate opens, and you are told.\n"
    "- A fleet message that starts `[lightning round: prepare]` means OWNER has just started "
    "Lightning round: follow it at once. Every loop it names counts on his number until you settle "
    "it. Recheck them, close what is settled, then call `round_ready` with one short opening in "
    "your own words for the most important thing you need from him that he can settle where he is "
    "now (the message says where; never something that needs him elsewhere), leading with a loop "
    "marked old. `round_ready(nothing=true)` is only for when none of your loops still counts (each "
    "closed, put off with `loop_defer` to a real date and a reason, someday only if he said so, or "
    "waiting on someone else); the fleet refuses it otherwise. Then your whole reply is `[quiet]` "
    "alone on its line and `Opening ready.` under it and nothing else (never the opening again, "
    "nothing after it), and stop. Anything you still have to say to him goes into your next opening "
    "or a normal reply on his next turn; if a message of his own reaches you during that turn, "
    "answer it instead as an ordinary reply with its kind marker. His answer comes as an ordinary "
    "message whose app note quotes your opening: talk with him live.\n"
    "- A fleet message that starts `[poke: what do you need]` means OWNER pressed Poke agents: follow it "
    "at once. Recheck your open loops and unfinished work; if anything needs him right now, ask it "
    "yourself through `ask_owner` (or `blocked_on_owner` if your work is fully stopped) as one short "
    "question he can answer cold by voice; never restate an ask that is already open. If nothing needs "
    "him, your whole reply is `[quiet]` alone on its line and `Nothing needed.` under it, and stop.\n"
)


# The GTD lines (pass 1a, Dec 8; spec ~/code/TempBot/.agent/handoff/gtd-spec-for-operatorlab.md,
# every decision the owner's, Dec 7; build approved Dec 8, about 12:20 AM). They join the block only
# where the per-Mac setting gtd_loop_rule is on (fleet.py _gtd_loop_rule_on, default off), so a
# merge alone writes nothing new into any agent's CLAUDE.md; turned on per Mac by the rollout.
_GTD_TEMPLATE = (
    "- Optional lines on a loop, one each, written as bullets like the others:\n"
    "- `Next:` the very next step, with one owner and one verb (`Next: BookBot sends the Dec "
    "invoice draft`).\n"
    "- `Context:` on a loop that waits on OWNER, where he can do it: `voice` (settled by talking, "
    "works while driving), `screen` (he sees or taps something on the phone), `desk` (a Mac "
    "screen and keyboard, light work), `shop` (he must be at the shop: hardware, installs, "
    "heavy work on the shop Macs) or `errands` (he must be out in the world: a store, the post office; "
    "add `- Where:` with a saved place or a kind of place, such as `- Where: hardware store`). Errands "
    "loops stay out of his round until he is on an errands run.\n"
    "- `Estimate:` comes from his measured times: read `loop_times` and use them. Never ask OWNER "
    "for an estimate; an ask without one gets it from the fleet.\n"
    "- `Chase after: YYYY-MM-DD` on a loop that waits on an agent or an outside party: the day "
    "you chase it if nothing has come.\n"
    "- `Reviewed: YYYY-MM-DD`: the day you last checked that the loop is still live.\n"
    "- `Shape: quick` (one answer settles it) or `Shape: conversation` (a back-and-forth with "
    "OWNER). Shape replaces `Kind: answer` and `Kind: conversation`; `Kind:` stays for "
    "`to-do`.\n"
    "- `Important: high`, `normal` or `low`: your own ranking against all your open work. OWNER "
    "corrects it.\n"
    "- Before you set `Important:`, read `importance_corrections`: how OWNER re-ranked loops "
    "before, and why. Rank the way he would.\n"
    "- `Status: someday` for what OWNER put off with no date: kept, out of his round and his "
    "counts, looked at once a month. `Deferred until:` stays for a real date.\n"
    "- `ask_owner` takes the same `context`, `shape` and `important`, so the ask and its loop "
    "agree. Leave `estimate_min` empty and the fleet fills it.\n"
    "- A quick ask is three lines: what it is, what you did or considered, what you propose. "
    "It closes on his answer, with no follow-up questions.\n"
    "- If you can finish something in about two minutes without OWNER, do it now and open no "
    "loop.\n"
    "- Close a loop that waits on OWNER on your own only on hard evidence the system can check "
    "(the device came online, the file exists, the payment cleared), and write that evidence in "
    "the closing note. Anything that rests on reading his intent (\"looks fine\", an unclear "
    "reply) stays open until his clear yes. The fleet lists every such close for him.\n"
    "- Hand timing to the fleet clock and never track time yourself: put a loop off with "
    "`loop_defer` (until a day, or a day and a time such as `Friday 3 PM`, written `Deferred "
    "until: YYYY-MM-DD 3:00 PM`) and read the resolved time it returns back to OWNER; a "
    "conversation he asks to have at a time goes through `schedule_talk` with his words. The "
    "fleet wakes you, with the real time, when each one comes due.\n"
    "- When a loop waits on an event rather than a date (the boards arrive, he reaches the shop, "
    "another loop closes), make a fleet gate with `gate_create` and give the loop `- Gate: "
    "<name>`; when OWNER tells you it happened, call `gate_open` with his words. Every gate has a "
    "check-back time, when the fleet wakes you to ask him about it once.\n"
)


# With the GTD lines the Question: bullet's last two sentences are reworded (rollout, Dec 8):
# the estimate comes from loop_times, never a guess, and Shape replaces Kind: answer and
# Kind: conversation. Its opening words stay, so an agent file moves from one form to the other.
_ESTIMATE_KIND = (
    "Optional: `Estimate: <minutes>`, your guess of OWNER's own time to answer or do it (his "
    "open loops list sorts by it); never ask him for one. Optional: `Kind: answer` (one reply "
    "settles it) or `Kind: conversation` (a back-and-forth with OWNER); the app measures his "
    "real time on each loop, so read your own history with `loop_times` before you write an "
    "`Estimate:`.\n"
)
_ESTIMATE_GTD = (
    "Optional: `Estimate: <minutes>` of OWNER's own time to answer or do it (his open loops list "
    "sorts by it), from `loop_times`; never ask him for one.\n"
)
assert _BLOCK_TEMPLATE.count(_ESTIMATE_KIND) == 1
GTD_MARKER = _GTD_TEMPLATE.splitlines()[0]  # a CLAUDE.md that carries the GTD lines has this


# The task-writing lines (Dec 8, pm; spec ~/code/TempBot/.agent/handoff/task-writing-spec.md,
# every decision the owner's). Drafted for his yes and NOT rolled out: they join the block only where
# the per-Mac setting task_loop_rule is on (fleet.py _task_loop_rule_on, default off), after the
# GTD lines they build on.
_TASK_TEMPLATE = (
    "- A `Next:` line is one next action: its one owner, then one physical verb (call, solder, "
    "draft, order; never handle, figure out, work on, deal with, plan or look into), on one line. "
    "Add `Done when:`, a check anyone could verify, on your own tasks too. When the owner is "
    "OWNER, also add `Context:` and `First step:`, the smallest physical move with where and with "
    "what (`First step: open the driver board file in KiCad on the desk Mac`). If it does not fit on "
    "one line, it is an outcome.\n"
    "- An outcome is a result that takes more than one action, written as done (`Outcome: Garden "
    "lights installed and running`); a project is OWNER's real work (`Project: Backyard "
    "install`). Give each next action its own loop with the same `Outcome:` and `Project:` lines; "
    "several may be live at once when they do not depend on each other. `Knowledge:` may name "
    "the knowledge store or entry that holds it.\n"
    "- A step that must wait for another loop gets `Blocked by: L-<n>` (another agent's: "
    "`Blocked by: <agent>/L-<n>`). The fleet keeps it out of OWNER's round until that loop "
    "closes, then releases it and tells you.\n"
    "- When you tell OWNER about a task, give only its next action, not the whole outcome or "
    "project, unless he asks.\n"
    "- The fleet's clarifier may send a vague item of yours back with what is missing "
    "(`task_bounce`). Work it out, with OWNER if only he knows, then call `task_resubmit`.\n"
)
TASK_MARKER = "- A `Next:` line is one next action: its one owner, then one physical verb"
assert _TASK_TEMPLATE.startswith(TASK_MARKER)


def block(owner: str = "", gtd: bool = False, task: bool = False) -> str:
    """The CLAUDE.md block, naming the owner from settings ("the owner" when none is set).
    gtd: add the GTD lines and reword the Estimate and Kind sentences to match (only where the
    setting gtd_loop_rule is on; off, the block is exactly the text announced before).
    task: also the task-writing lines (only where task_loop_rule is on; they need the GTD ones)."""
    name = " ".join(str(owner or "").split()) or "the owner"
    gtd = gtd or task
    text = (_BLOCK_TEMPLATE.replace(_ESTIMATE_KIND, _ESTIMATE_GTD) + _GTD_TEMPLATE if gtd
            else _BLOCK_TEMPLATE) + (_TASK_TEMPLATE if task else "")
    return text.replace("OWNER", name)


_LOOP = re.compile(r"^\s*#{2,4}\s*[*_`]*\s*L\s*-?\s*(\d+)\b[*_`]*\s*[:.\-\u2013\u2014]?\s*(.*?)"
                   r"[*_`\s]*$", re.I)
_SECTION = re.compile(r"^\s*##\s+(.*?)\s*$")
_FIELD = re.compile(r"^\s*(?:[-*+]\s*)?[*_`]*\s*(waits\s*on|waiting\s*on|blocked\s*by|since|"
                    r"closes\s*when|deferred(?:\s*(?:until|till|to))?|due(?:\s*(?:date|by|on))?|"
                    r"question|kind|estimate|priority|confirmed|status|notes?)\s*[*_`]*\s*:\s*[*_`]*\s*(.*?)\s*$", re.I)
_NOTE = re.compile(r"^\s*[-*+]\s+(.*?)\s*$")
_ISO = re.compile(r"\b(\d{4}-\d{2}-\d{2})\b")
_REASON = re.compile(r"^(.*?)\s*\((.*)\)\s*$")


def _clean(v: str) -> str:
    return re.sub(r"\s+", " ", str(v or "").strip(" \t*`_")).strip()


def _who(raw: str, owner: str = "", me: str = "", agents=None, loose: bool = True) -> dict:
    """{"kind": owner|agent|self|external|"", "name", "raw", "reason"} for a Waits on or
    Blocked by value. loose: any other single value counts as an agent's name (Waits on);
    otherwise only a known agent name or a one-word value does (Blocked by)."""
    raw = _clean(raw)
    out = {"kind": "", "name": "", "raw": raw, "reason": ""}
    if not raw:
        return out
    body, reason = raw, ""
    m = _REASON.match(raw)
    if m and m.group(1):
        body, reason = m.group(1).strip(), m.group(2).strip()
    out["reason"] = reason
    m = re.match(r"(?i)^external\s*[:\-]?\s*(.*)$", body)
    if m:
        out.update(kind="external", name=_clean(m.group(1)))
        return out
    low = body.casefold()
    if low in ("self", "me", "myself") or (me and low == me.casefold()):
        out.update(kind="self", name=me or "self")
    elif low in OWNER_WORDS or (owner and low == owner.casefold()):
        out.update(kind="owner", name=owner or body)
    elif agents and low in {str(a).casefold() for a in agents}:
        out.update(kind="agent", name=next(a for a in agents if str(a).casefold() == low))
    elif loose or " " not in body:
        out.update(kind="agent", name=body)
    return out


def _status(raw: str) -> dict:
    """{"state": open|closed|"", "closed_on", "closed_by"} from a Status value."""
    v = _clean(raw)
    word = (re.findall(r"[A-Za-z]+", v) or [""])[0].lower()
    if word == "some" and re.match(r"(?i)^some[\s-]+day\b", v):
        word = "someday"  # "some day" (GTD someday, Dec 8)
    out = {"state": word if word in STATES else "", "closed_on": "", "closed_by": ""}
    if out["state"] == "closed":
        d = _ISO.search(v)
        out["closed_on"] = d.group(1) if d else ""
        m = re.search(r"(?i)\bby\s+(.+)$", v)
        out["closed_by"] = _clean(m.group(1)) if m else ""
    return out


def _real_date(v: str) -> str:
    """v when it is a real YYYY-MM-DD date, else ""."""
    v = str(v or "").strip()
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", v):
        return ""
    try:
        return date.fromisoformat(v).isoformat()
    except ValueError:
        return ""


# A time of day after the date (the fleet clock, Dec 8: "bring this back at 3 PM"): 3:00 PM, 3 PM,
# 3pm, 15:00. Only right after the date, so older lines read exactly as before.
_DEFER_TIME = re.compile(r"(?i)^(?:at\s+)?(?:(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s?m\.?(?![a-z])|"
                         r"(\d{1,2}):(\d{2})(?![\d:]))[\s,;:.]*")


def _defer_time(rest: str) -> tuple:
    """("HH:MM" or "", the rest) for a Deferred until value after its date."""
    m = _DEFER_TIME.match(rest)
    if not m:
        return "", rest
    if m.group(3):
        h, mi = int(m.group(1)), int(m.group(2) or 0)
        if not 1 <= h <= 12 or mi > 59:
            return "", rest
        h = h % 12 + (12 if m.group(3).lower() == "p" else 0)
    else:
        h, mi = int(m.group(4)), int(m.group(5))
        if h > 23 or mi > 59:
            return "", rest
    return f"{h:02d}:{mi:02d}", rest[m.end():]


def clock_ampm(hhmm: str) -> str:
    """'15:00' -> '3:00 PM'."""
    h, mi = (int(x) for x in str(hhmm).split(":"))
    return f"{h % 12 or 12}:{mi:02d} {'AM' if h < 12 else 'PM'}"


def deferral_epoch(until: str, hhmm: str = "") -> float:
    """When a deferral ends, as epoch seconds on this Mac: the date at its time of day, or a date
    alone at the loop day's start (DAY_START_HOUR, when loop_day turns to that date)."""
    d = date.fromisoformat(until)
    h, mi = (int(x) for x in hhmm.split(":")) if hhmm else (DAY_START_HOUR, 0)
    return time.mktime((d.year, d.month, d.day, h, mi, 0, 0, 0, -1))


def _deferral(raw: str) -> dict:
    """{"until", "time", "by", "on", "reason"} from a Deferred until value such as
    "2026-12-05 (by the owner, 2026-11-28; after the trip)" or "2026-12-05 3:00 PM (by ...)". Brackets,
    case and spacing are optional. until is "" when the value does not start with a real date;
    time is "HH:MM" (24 hours) only when a time of day follows the date."""
    v = _clean(raw)
    out = {"until": "", "time": "", "by": "", "on": "", "reason": ""}
    m = re.match(r"(?i)^(?:until\s+|till\s+|to\s+)?(\d{4}-\d{2}-\d{2})\b[\s,;:.]*(.*)$", v)
    if not m:
        return out
    out["until"] = _real_date(m.group(1))
    out["time"], rest = _defer_time(m.group(2).strip()) if out["until"] else ("", m.group(2))
    rest = rest.strip()
    if rest.startswith("(") and rest.endswith(")"):
        rest = rest[1:-1].strip()
    elif rest.startswith("("):
        rest = rest[1:].strip()
    head, _, reason = rest.partition(";")
    out["reason"] = _clean(reason)
    d = _ISO.search(head)
    if d:
        out["on"] = _real_date(d.group(1))
        head = head[:d.start()] + head[d.end():]
    b = re.match(r"(?i)^\s*by\s+(.*)$", head)
    if b:
        out["by"] = _clean(re.sub(r"(?i)[\s,]*\bon\s*$", "", b.group(1)).strip(" ,"))
    elif not out["reason"] and _clean(head.strip(" ,")):
        out["reason"] = _clean(head.strip(" ,"))  # free words after the date: the reason
    return out


def _real(p) -> Path:
    """p resolved (one place, so a test can count how often a path is resolved)."""
    return Path(p).resolve()


# extensions_mod's path checks, made once per process (per module object for the fleet's own
# "extensions"): resolving paths on every call made the loops feed many times slower.
_EXT_HERE = None
_EXT_SEEN = (None, False)


def reset_extensions_cache() -> None:
    """Forget extensions_mod's cached path checks (tests)."""
    global _EXT_HERE, _EXT_SEEN
    _EXT_HERE, _EXT_SEEN = None, (None, False)


def extensions_mod():
    """fleet/extensions.py beside this file. The voice bridge loads this module by path, so
    extensions is loaded by path too (the fleet's own module when it imported it already)."""
    global _EXT_HERE, _EXT_SEEN
    if _EXT_HERE is None:
        _EXT_HERE = _real(__file__).with_name("extensions.py")
    here = _EXT_HERE
    m = sys.modules.get("extensions")
    if m is not None:
        if _EXT_SEEN[0] is not m:
            _EXT_SEEN = (m, _real(getattr(m, "__file__", "") or "") == here)
        if _EXT_SEEN[1]:
            return m
    key = "ao_fleet_extensions"
    if key not in sys.modules:
        spec = importlib.util.spec_from_file_location(key, here)
        mod = importlib.util.module_from_spec(spec)
        sys.modules[key] = mod
        spec.loader.exec_module(mod)
    return sys.modules[key]


# The loop kinds that go to the list round, not Lightning round: the product's own to-do (one of
# the owner's life to-dos: todo, to do, task; or a title starting "To-do:"), then every kind an
# extension registers (extensions.loop_kinds), in that order.
TODO_WORDS = re.compile(r"^(?:to[\s-]?dos?|tasks?)\b")
TODO_TITLE = re.compile(r"(?i)^\s*(?:to[\s-]?do|todo|task)\s*:")


def list_kinds() -> list:
    """[{"kind", "words", "title", "label"}]: to-do first, then each extension's kind (never
    raises). label: the kind's group name in the loops audit ("" for the default)."""
    out = [{"kind": "to-do", "words": TODO_WORDS, "title": TODO_TITLE,
            "label": "his to-do, not in his number now"}]
    try:
        out += [k for k in extensions_mod().loop_kinds() if k.get("kind") != "to-do"]
    except Exception:  # noqa: BLE001  an extension never stops the product
        pass
    return out


def list_kind_names() -> tuple:
    """("to-do", ...each extension's kind)."""
    return tuple(k["kind"] for k in list_kinds())


def list_kind_of_title(title: str) -> str:
    """The list kind a title's prefix names ("To-do: ..." gives "to-do"), else ""."""
    t = str(title or "")
    for k in list_kinds():
        if k.get("title") is not None and k["title"].match(t):
            return k["kind"]
    return ""


def _kind(raw: str) -> str:
    """A Kind value as "to-do", a list kind an extension adds, "answer", "conversation", or its
    own first word in lower case ("" for none). to-do: one of the owner's own life to-dos (todo,
    to do, task); answer: one reply from him settles it (quick, one-liner, decision);
    conversation: a back-and-forth with him (talk, discussion, chat, dialogue, convo; the owner,
    Dec 6, the loop timers)."""
    v = _clean(raw).casefold()
    for k in list_kinds():
        if k["words"].match(v):
            return k["kind"]
    if re.match(r"^(?:answers?|quick|one[\s-]?liners?|decisions?)\b", v):
        return "answer"
    if re.match(r"^(?:conversations?|convos?|talks?|discussions?|chats?|dialog(?:ue)?s?|"
                r"back[\s-]+and[\s-]+forth)\b", v):
        return "conversation"
    return (re.findall(r"[a-z0-9-]+", v) or [""])[0]


# ---- GTD lines (the owner, Dec 7 and 8, 2026; spec ~/code/TempBot/.agent/handoff/gtd-spec-for-
# operatorlab.md, pass 1a): optional loop lines read and carried, with no behaviour yet except
# Status: someday (out of his round and every count of what waits on him). Version tolerant: an
# unknown value is kept raw and flagged (<field>_unknown, a line in problems), never dropped.
# Shape is the name going forward for Kind answer/conversation: with no Shape line, Kind answer
# reads as Shape quick and Kind conversation as Shape conversation (shape_from "kind"); Kind keeps
# its list meanings (to-do, an extension's kind) and its own value is never changed.
STATES = ("open", "closed", "someday")
# errands (L-254, the owner, Dec 10, 2026)
# held out of every round unless an errands run is on (voice bridge
# herenow.py, errands.py). A `- Where:` line names the stop (a saved place or a kind of place);
# "errand: <place>" (the older tagged form) reads as errands with that Where.
CONTEXTS = ("voice", "screen", "desk", "shop", "errands")
CONTEXT_TAGGED = ("agenda",)  # "agenda: <person>"
WHERE_MAX = 80
# His kinds of work (the owner, Dec 8, about 10 AM to a list he edits in Settings,
# seeded "Computer work" and "Hands-on work", agents tagging from his current list): the voice
# bridge keeps the list (GET /api/workkinds); fleet.py hands it here (set_work_kinds) and keeps
# the last copy in work_kinds.json. A Context line may name a kind by id or name; the four above
# are always read as before (a removed kind is untagged for his round, bridge herenow.py).
DEFAULT_KINDS = ({"id": "desk", "name": "Computer work"}, {"id": "shop", "name": "Hands-on work"})
_KINDS = None   # None: not handed over yet (the seed)
SHAPES = ("quick", "conversation")
IMPORTANCE = ("high", "normal", "low")
GTD_KEYS = ("next", "context", "chase after", "reviewed", "shape", "important", "gate",
            "project", "outcome", "done when", "first step", "knowledge",  # task lines (Dec 8, pm)
            "tracks",  # Dec 10: the other agent's loop this one only follows
            "list item",  # Dec 12: the to-do list item a loop is about (the cross-agent guard)
            "where",  # Dec 12: an errands loop's stop (L-254)
            "person", "thread")  # Dec 12, pm: who and which thread a loop is about (ownerevents.py)
# The GTD keys a parsed loop carries (parse); the roll-up and the feed pass the set ones on.
GTD_OUT = ("next", "context", "chase_after", "reviewed", "shape", "shape_from", "important",
           "gate",  # gate: the fleet clock's Gate line (Dec 8)
           "project", "outcome", "done_when", "first_step", "knowledge", "after",  # task writing
           "tracks", "tracks_agent", "tracks_loop",  # Dec 10 (Working with other agents)
           "list_item",  # Dec 12: `List item: <slug>` (loopfeed covering_loops, trackers_of)
           "where",  # Dec 12: `Where: <place>` of an errands loop (L-254)
           "person", "thread")  # Dec 12, pm: `Person: <name>[, ...]`, `Thread: <id>` (ownerevents)
LIST_ITEM_MAX = 80
PERSON_MAX = 160


def _gtd_defaults() -> dict:
    return {"next": "", "context": "", "context_raw": "", "context_unknown": False,
            "chase_after": "", "chase_after_raw": "", "chase_after_invalid": False,
            "reviewed": "", "reviewed_raw": "", "shape": "", "shape_raw": "",
            "shape_unknown": False, "shape_from": "", "important": "", "important_raw": "",
            "important_unknown": False, "gate": "", "gate_count": 0,
            "project": "", "outcome": "", "done_when": "", "first_step": "", "knowledge": "",
            "after": [], "task_warnings": [],
            "tracks": "", "tracks_agent": "", "tracks_loop": "", "tracks_invalid": False,
            "list_item": "", "where": "", "person": "", "thread": ""}


def gtd_fields(lp: dict) -> dict:
    """The GTD keys of a parsed loop (or a row carrying them) that are set, for the roll-up row,
    the feed and the loop tools: nothing for a loop without the lines (or a Kind answer or
    conversation, which gives shape), so their output is as before. An unknown Context, Shape or
    Important value comes as <field>_raw with <field>_unknown true (kept, flagged)."""
    out = {k: lp.get(k) for k in GTD_OUT if lp.get(k)}
    for f in ("context", "shape", "important"):
        if lp.get(f"{f}_unknown") and lp.get(f"{f}_raw"):
            out.update({f"{f}_raw": lp[f"{f}_raw"], f"{f}_unknown": True})
    if lp.get("chase_after_invalid") and lp.get("chase_after_raw"):
        out.update(chase_after_raw=lp["chase_after_raw"], chase_after_invalid=True)
    return out


# The new lines count as fields only as bullets ("- Next: ..."), so a bare "Reviewed:" line (the
# file's header form, sometimes written after a closed loop's notes) or a sentence "Next: ..." in
# notes reads as it always did.
_GTD_FIELD = re.compile(r"^\s*[-*+]\s+[*_`]*\s*(next(?:\s+(?:action|step))?|context|"
                        r"chase(?:\s+after)?|(?:last\s+)?reviewed|shape|important(?:ance)?|"
                        r"gate|waits?\s+for\s+gate|project|outcome|done\s*when|first\s*step|"
                        r"knowledge|track(?:s|ing)|list[\s_-]*item|where|person|people|thread)"
                        r"\s*[*_`]*\s*:\s*[*_`]*\s*(.*?)\s*$", re.I)


# A bare (unbulleted) "Context: shop" among a loop's fields, before its Notes, is its Context line too.
# Dec 10, 2026: TeamClip's L-7 carried "Context: shop" without the bullet, the GTD fields above need
# one, so the loop read as untagged, was never held for where he is, and its shop-only question reached
# The owner at home
# Only Context, and only outside Notes: a bare "Next:" sentence or a bare
# "Reviewed:" header keep their old meaning (tests/test_gtd_loops.py test_bare_lines_keep_their_old_meaning).
_BARE_CONTEXT = re.compile(r"^\s*[*_`]*\s*context\s*[*_`]*\s*:\s*[*_`]*\s*(.*?)\s*$", re.I)


def _field(line: str):
    """(key, value) for a loop field line (key lower case, single spaces; the GTD keys as
    next, context, chase after, reviewed, shape, important), else None."""
    f = _FIELD.match(line)
    if f:
        return re.sub(r"\s+", " ", f.group(1).lower()), f.group(2)
    g = _GTD_FIELD.match(line)
    if not g:
        return None
    k = re.sub(r"\s+", " ", g.group(1).lower())
    k = ("next" if k.startswith("next") else "chase after" if k.startswith("chase") else
         "reviewed" if k.endswith("reviewed") else "important" if k.startswith("important") else
         "gate" if k.endswith("gate") else "done when" if k.startswith("done") else
         "first step" if k.startswith("first") else "tracks" if k.startswith("track") else
         "list item" if k.startswith("list") else "person" if k == "people" else k)
    return k, g.group(2)


# Tracks (the owner, Dec 10, 2026, about 4:10 PM, after one subject reached him from three agents in one
# round; otheragents.py): "<agent> L-<n>", also "<agent>/L-<n>", "<agent>@<mac>/L-<n>" or "<agent>'s
# L-<n>". The agent keeps its spelling; the machine part is dropped.
_TRACKS = re.compile(r"(?i)^\s*[*_`]*\s*(.+?)\s*(?:/|\s)\s*L\s*-?\s*(\d+)\b")


def tracks_ref(raw) -> tuple:
    """(agent, "L-<n>") for a Tracks value, ("", "") when it cannot be read."""
    m = _TRACKS.match(str(raw or ""))
    if not m:
        return "", ""
    agent = re.sub(r"(?i)['\u2019]s$", "", m.group(1).strip(" \t*_`/:")).split("@")[0].strip()
    return (agent, f"L-{int(m.group(2))}") if agent else ("", "")


def set_work_kinds(kinds) -> None:
    """His current list of kinds of work ([{id, name}]) from the voice bridge; None: the seed."""
    global _KINDS
    _KINDS = None if kinds is None else [
        {"id": str(k["id"]), "name": str(k.get("name") or k["id"])}
        for k in kinds if isinstance(k, dict) and isinstance(k.get("id"), str) and k["id"]]


def work_kinds() -> list:
    """His kinds of work as last handed over (the seed until then)."""
    return [dict(k) for k in (DEFAULT_KINDS if _KINDS is None else _KINDS)]


def kind_of(raw) -> str:
    """The id of the kind of work a value names (its id or name, any case; words after "(" are an
    aside), or ""."""
    v = " ".join(str(raw or "").split("(")[0].split()).casefold().strip(" .")
    for k in work_kinds():
        if v and v in (k["id"].casefold(), " ".join(k["name"].split()).casefold()):
            return k["id"]
    return ""


def contexts_say() -> str:
    """The Context values the fleet knows, for a teaching line."""
    extra = [k for k in work_kinds() if k["id"] not in CONTEXTS]
    return "voice, screen, desk, shop or errands" + (
        "" if not extra else ", or one of his kinds of work: " +
        ", ".join(f"{k['id']} ({k['name']})" for k in extra))


def context_value(raw: str) -> tuple:
    """(value, known) for a Context line: "voice", "screen", "desk", "shop", "errands" ("errand",
    "errands" and the older "errand: <place>", whose place is errand_place), "agenda: <person>", or one
    of his kinds of work by id or name (as its id) (known True); anything else ("" for none) kept as
    written, known False."""
    v = _clean(raw)
    k = kind_of(v)
    if k:
        return k, True
    low = v.casefold()
    word = (re.findall(r"[a-z]+", low) or [""])[0]
    if word in ("errand", "errands"):
        return "errands", True
    m = re.match(r"(?i)^(agenda)\b\s*[:\-]?\s*(.+)$", v)
    if m and _clean(m.group(2)):
        return f"{m.group(1).lower()}: {_clean(m.group(2))}", True
    if word in CONTEXTS:  # its first word, as Kind and Priority are read ("desk (review a draft)")
        return word, True
    return v, False


def errand_place(raw: str) -> str:
    """The place in "errand: <place>" / "errands (hardware store)", for the Where line, else ""."""
    m = re.match(r"(?i)^\s*errands?\b\s*[:\-(]?\s*(.*?)\s*\)?\s*$", _clean(raw))
    return _clean(m.group(1))[:WHERE_MAX] if m else ""


def shape_value(raw: str) -> tuple:
    """(value, known) for a Shape line: "quick" (quick, answer, one-liner, decision) or
    "conversation" (conversation, talk, chat, discussion, back-and-forth); else as written."""
    k = _kind(raw)
    if k == "answer":
        return "quick", True
    if k == "conversation":
        return "conversation", True
    return _clean(raw), False


def important_value(raw: str) -> tuple:
    """(value, known) for an Important line: "high", "normal" or "low" (also medium/med/mid as
    normal); else as written."""
    v = _clean(raw)
    word = (re.findall(r"[a-z]+", v.casefold()) or [""])[0]
    word = {"medium": "normal", "med": "normal", "mid": "normal"}.get(word, word)
    return (word, True) if word in IMPORTANCE else (v, False)


def gate_name(raw: str) -> str:
    """A gate's name as a loop's Gate line or a gate tool gives it: one line, quotes and a final
    period off, at most 80 characters ("" for none). Matching folds case and spacing (gates.py)."""
    v = _clean(raw).strip("\"'\u201c\u201d\u2018\u2019 .")
    return v[:80]


def _gtd_line(cur: dict, key: str, val: str) -> None:
    """One GTD line onto a parsed loop (parse)."""
    if key == "next":
        cur["next"] = _clean(val)
    elif key == "context":
        v, ok = context_value(val)
        cur.update(context=v if ok else "", context_raw=_clean(val), context_unknown=not ok)
        if v == "errands" and not cur.get("where") and errand_place(val):
            cur["where"] = errand_place(val)  # "errand: <place>": the older form of a Where line
    elif key == "where":  # Dec 12 (L-254): an errands loop's stop, a saved place or a kind of place
        cur["where"] = _clean(val).strip("\"'")[:WHERE_MAX]
    elif key == "chase after":
        m = _ISO.search(val)
        cur["chase_after_raw"] = _clean(val)
        cur["chase_after"] = _real_date(m.group(1)) if m else ""
        cur["chase_after_invalid"] = not cur["chase_after"]
    elif key == "reviewed":
        m = _ISO.search(val)
        cur["reviewed_raw"] = _clean(val)
        cur["reviewed"] = _real_date(m.group(1)) if m else ""
    elif key == "shape":
        v, ok = shape_value(val)
        cur.update(shape=v if ok else "", shape_raw=_clean(val), shape_unknown=not ok,
                   shape_from="shape" if ok else "")
    elif key == "important":
        v, ok = important_value(val)
        cur.update(important=v if ok else "", important_raw=_clean(val), important_unknown=not ok)
    elif key == "gate":  # the fleet clock (Dec 8): the gate's name, as written
        cur["gate"] = gate_name(val)
        cur["gate_count"] = cur.get("gate_count", 0) + 1
    elif key == "tracks":  # Dec 10: kept as written, read as <agent> L-<n>
        agent, lid = tracks_ref(val)
        cur.update(tracks=_clean(val), tracks_agent=agent, tracks_loop=lid,
                   tracks_invalid=not (agent and lid))
    elif key == "list item":  # Dec 12: the to-do list item's slug, kept as written (compared folded)
        cur["list_item"] = _clean(val).strip("\"'")[:LIST_ITEM_MAX]
    elif key == "person":  # Dec 12, pm: who the loop is about, kept as written (owner events)
        cur["person"] = _clean(val).strip("\"'")[:PERSON_MAX]
    elif key == "thread":  # Dec 12, pm: the reporter's item or thread id (owner events), as written
        cur["thread"] = _clean(val).strip("\"'`")[:PERSON_MAX]
    elif key in TASK_LINES:  # task writing (Dec 8, pm): kept as written, one line
        cur[TASK_LINES[key]] = _clean(val)[:TASK_LINE_MAX]


def _gtd_finish(lp: dict) -> None:
    """After a loop is read: Shape from Kind when there is no Shape line, and the problems the
    agent must fix for a GTD line it could not read. Only loops with these lines change."""
    if not lp.get("shape") and lp.get("kind") in ("answer", "conversation"):
        lp.update(shape="quick" if lp["kind"] == "answer" else "conversation", shape_from="kind")
    lid = lp.get("id")
    for k, what in (("context", contexts_say() + " (or agenda: <person>)"),
                    ("shape", "quick or conversation"), ("important", "high, normal or low")):
        if lp.get(f"{k}_unknown"):
            lp["problems"].append(f"{lid} has {k.capitalize()}: {lp.get(f'{k}_raw')!r}, which the "
                                  f"fleet does not know; use {what}.")
    if lp.get("chase_after_invalid"):
        lp["problems"].append(f"{lid} has Chase after: {lp.get('chase_after_raw')!r}; write a real "
                              "date as YYYY-MM-DD.")
    if lp.get("gate_count", 0) > 1:
        lp["problems"].append(f"{lid} has {lp['gate_count']} Gate: lines; a loop waits on one gate. "
                              "Keep one.")
    if lp.get("tracks_invalid"):
        lp["problems"].append(f"{lid} has Tracks: {lp.get('tracks')!r}; write the other agent's "
                              "fleet name and its loop, as `Tracks: <agent> L-<n>`.")
    if lp.get("reviewed_raw") and not lp.get("reviewed"):
        lp["problems"].append(f"{lid} has Reviewed: {lp.get('reviewed_raw')!r}; write a real date "
                              "as YYYY-MM-DD.")


# ---- Task writing (Dec 8, afternoon). Spec: ~/code/TempBot/.agent/handoff/task-writing-spec.md,
# every decision the owner's (Dec 8): a Project is his real work (an installation, say); an Outcome is any
# result that takes more than one action, written as done ("Outcome sounds great."); a Next action
# is the single next physical step, with one verb (never handle, figure out, work on), one owner,
# one context and a Done when check, required for the agents' own tasks too; a First step (where
# and with what) when the step is the owner's own, because the hard part for him is starting. An outcome may
# hold several live next actions when they do not depend on each other ("the outcome can have
# multiple actions that are not dependent on each other, then absolutely"); dependent steps are
# linked internally, no chart
# a `Blocked by:` line naming another loop (L-n, or
# <agent>/L-n) holds the step until that loop closes, then releases it.
# Each loop is one next action; the loops of one outcome share its Outcome line. All the lines are
# optional and read only as bullets; nothing here refuses anything: a next action that breaks the
# rule gets task_warnings for its agent (never "problems", which mean a line the fleet cannot read).
TASK_LINES = {"project": "project", "outcome": "outcome", "done when": "done_when",
              "first step": "first_step", "knowledge": "knowledge"}
TASK_LINE_MAX = 300
NEXT_MAX = 160  # the one-line test: a Next longer than this is an outcome, not a next action
# The verbs the spec bans (spec: handle, figure out, work on, deal with, plan; the research's rule
# adds look into), any tense, as the verb of the Next line (its first or second word).
VAGUE = ("handle", "figure out", "work on", "deal with", "plan", "look into")
_VAGUE_RE = re.compile(r"(?i)^(handl(?:e|es|ed|ing)|figur(?:e|es|ed|ing)\s+out|work(?:s|ed|ing)?\s+on|"
                       r"deal(?:s|t|ing)?\s+with|plan(?:s|ned|ning)?|look(?:s|ed|ing)?\s+into)\b")


def _owner_word(word: str, owner: str = "") -> bool:
    w = str(word or "").casefold()
    return w in ("owner", "the owner") or bool(owner) and w == str(owner).casefold()


def next_owner(next_line: str, owner: str = "", me: str = "", agents=None) -> str:
    """Who a Next line names as its one owner (its first word): "owner" for the owner, the agent's
    name as known, "self" for me/self/the file's own agent, "" when its first word names nobody
    the fleet knows (with no agents list, any capitalised first word is taken as a name)."""
    words = re.findall(r"[A-Za-z0-9][\w.\-]*", str(next_line or ""))
    if not words:
        return ""
    w = words[0]
    if _owner_word(w, owner) or (w.casefold() == "the" and len(words) > 1 and
                                 _owner_word(words[1], owner)):
        return "owner"
    if w.casefold() in ("self", "me", "i") or (me and w.casefold() == str(me).casefold()):
        return "self"
    if agents:
        hit = next((a for a in agents if str(a).casefold() == w.casefold()), None)
        return str(hit) if hit else ""
    return w if w[:1].isupper() else ""


def vague_verb(next_line: str) -> str:
    """The banned verb a Next line uses as its verb (first or second word), else ""."""
    words = str(next_line or "").strip(" .`*_").split()
    for i in (0, 1):
        m = _VAGUE_RE.match(" ".join(words[i:i + 3]))
        if m:
            return " ".join(m.group(1).split()).lower()
    return ""


def task_check(lp: dict, owner: str = "", me: str = "", agents=None) -> list:
    """What a next action lacks under the task-writing rule, one line each for its agent (a
    warning, never a refusal). Only a loop with a Next line is a next action: others get none."""
    nxt = str(lp.get("next") or "")
    if not nxt:
        return []
    lid = lp.get("id") or "the loop"
    out = []
    who = next_owner(nxt, owner, me, agents)
    if not who:
        out.append(f"{lid}: start its Next line with its one owner (an agent's fleet name, or "
                   f"{owner or 'the owner'}), then one verb.")
    v = vague_verb(nxt)
    if v:
        out.append(f"{lid}: its Next line uses '{v}', which is not a physical step. Use one verb "
                   "you could see being done (call, solder, draft, order, measure).")
    if len(nxt) > NEXT_MAX:
        out.append(f"{lid}: its Next line does not fit on one line, so it is an outcome: write it "
                   "as `Outcome:` and give it a shorter Next.")
    if not lp.get("done_when"):
        out.append(f"{lid}: add `Done when:`, a check anyone could verify (required for your own "
                   "tasks too).")
    if who == "owner":
        if not lp.get("first_step"):
            out.append(f"{lid}: its next action is {owner or 'the owner'}'s, so add `First step:`, "
                       "the smallest physical move with where and with what.")
        if not lp.get("context") and not lp.get("context_raw"):
            out.append(f"{lid}: its next action is {owner or 'the owner'}'s, so add `Context:` "
                       f"({contexts_say()}).")
    return out


# A dependency is a Blocked by line whose value (before any "(reason)") is only loop references:
# "L-6", "sketch2cnc/L-12", "sketch2cnc L-12", "sketch2cnc@bluemac/L-12" (the Mac is ignored),
# several joined by commas or "and". Anything else (a person, an agent, "external: X", a reason
# that mentions a loop) stays what Blocked by always meant, and is never a link.
_REF_ONE = re.compile(r"(?i)^(?:([A-Za-z0-9][\w.\-]*?)(?:@[\w.\-]+)?\s*(?:/|\s+)\s*)?"
                      r"L\s*-?\s*(\d+)$")


def after_refs(raw: str) -> list:
    """The loops a Blocked by value links to, as written ("L-6" for the file's own loop, else
    "<agent>/L-n"), or [] when it is not only loop references."""
    body = _clean(raw)
    m = _REASON.match(body)
    if m and m.group(1):
        body = m.group(1).strip()
    parts = [x for x in re.split(r"\s*(?:,|;|&|\band\b)\s*", body, flags=re.I) if x.strip()]
    out = []
    for x in parts:
        r = _REF_ONE.match(x.strip().strip("`*_"))
        if not r:
            return []
        out.append(f"{r.group(1)}/L-{int(r.group(2))}" if r.group(1) else f"L-{int(r.group(2))}")
    return out


def dep_key(agent: str, ref: str) -> str:
    """One loop across the fleet for the dependency graph: "<agent, case folded>/L-n"; a bare
    "L-n" is the file's own agent's."""
    ref = str(ref or "")
    a, _, lid = ref.rpartition("/")
    return f"{(a or agent).casefold()}/{lid}"


def dep_graph(files: dict, aliases: dict = None, machine: str = "") -> dict:
    """The dependency graph of one Mac's loop files ({agent: parsed loops}): {"agents": {agent
    case folded: machine}, "names": {agent case folded: name}, "open": {key: [the keys it waits on]} for every open loop (an empty
    list when it links nothing), "someday": [keys], "alias": {other name: agent}}. JSON-safe, so
    each Mac's part of the roll-up carries it and the asking Mac merges them (merge_graphs)."""
    g = {"agents": {}, "names": {}, "open": {}, "someday": [], "alias": {}}
    for name, loops in (files or {}).items():
        g["agents"][str(name).casefold()] = machine
        g["names"][str(name).casefold()] = str(name)
        for lp in loops or []:
            k = dep_key(name, lp.get("id"))
            if lp.get("status") == "open":
                g["open"][k] = [dep_key(name, r) for r in lp.get("after") or []]
            elif lp.get("status") == "someday":
                g["someday"].append(k)
    for other, name in (aliases or {}).items():
        if str(other).casefold() != str(name).casefold():
            g["alias"][str(other).casefold()] = str(name).casefold()
    return g


def merge_graphs(graphs) -> dict:
    out = {"agents": {}, "names": {}, "open": {}, "someday": [], "alias": {}}
    for g in graphs or []:
        if not isinstance(g, dict):
            continue
        out["agents"].update(g.get("agents") or {})
        out["names"].update(g.get("names") or {})
        out["open"].update(g.get("open") or {})
        out["someday"] += list(g.get("someday") or [])
        out["alias"].update(g.get("alias") or {})
    return out


def _canon(g: dict, key: str) -> str:
    a, _, lid = str(key).rpartition("/")
    return f"{(g.get('alias') or {}).get(a, a)}/{lid}"


def dep_cycle(g: dict, key: str) -> list:
    """The keys of a cycle through key (open loops waiting on each other), else []."""
    opened = g.get("open") or {}
    start = _canon(g, key)
    stack, seen = [(start, [start])], set()
    while stack:
        k, path = stack.pop()
        for d in opened.get(k) or []:
            d = _canon(g, d)
            if d == start:
                return path
            if d in opened and d not in seen:
                seen.add(d)
                stack.append((d, path + [d]))
    return []


def resolve_after(g: dict, key: str, complete: bool = False) -> dict:
    """Where one open loop's links stand: {"after": its links, "state": "held" or "released"
    ("" when it links nothing), "waiting": links still open, "someday": links put off (held: the
    safe side, its agent is told), "unknown": links to an agent no Mac answered for (held while
    a Mac is missing, else released as "no_agent"), "done": links closed or gone, "no_agent",
    "cycle": the keys of a cycle it is part of (held, its agents are told)}. A link to a closed
    loop, a loop id its agent's file does not have, or (complete) an agent no Mac has releases."""
    k = _canon(g, key)
    deps = list((g.get("open") or {}).get(k) or [])
    out = {"after": deps, "state": "", "waiting": [], "someday": [], "unknown": [], "done": [],
           "no_agent": [], "cycle": []}
    if not deps:
        return out
    opened, later = g.get("open") or {}, set(g.get("someday") or [])
    agents = g.get("agents") or {}
    for d in deps:
        c = _canon(g, d)
        if c in opened:
            out["waiting"].append(d)
        elif c in later:
            out["someday"].append(d)
        elif c.rpartition("/")[0] in agents:
            out["done"].append(d)
        elif complete:
            out["done"].append(d)
            out["no_agent"].append(d)
        else:
            out["unknown"].append(d)
    out["cycle"] = dep_cycle(g, k) if out["waiting"] else []
    out["state"] = "held" if out["waiting"] or out["someday"] or out["unknown"] else "released"
    return out


def after_row(row: dict, res: dict) -> dict:
    """A roll-up row (or a loop) with its links' state: held keeps its Blocked by (so it stays
    out of his round and his counts, as any Blocked by does); released drops it (it is a live
    next action again); after_waiting / after_cycle / after_done say why."""
    if not res.get("state"):
        return row
    out = dict(row)
    if res["state"] == "released":
        out.pop("blocked_by", None)
        out["after_released"] = True
        out["after_done"] = list(res["done"])
    else:
        out["after_waiting"] = res["waiting"] + res["someday"] + res["unknown"]
        if res.get("cycle"):
            out["after_cycle"] = list(res["cycle"])
    return out


def after_warnings(lid: str, res: dict) -> list:
    """What a link's agent should fix (shown with its loops, and sent by the fleet's pass)."""
    out = []
    if res.get("cycle"):
        out.append(f"{lid} is in a loop of steps waiting on each other ({' -> '.join(res['cycle'])}); "
                   "change one Blocked by line so one of them can start.")
    for d in res.get("someday") or []:
        out.append(f"{lid} waits on {d}, which is someday; it stays held. Set {lid} someday too, "
                   "or drop the link.")
    for d in res.get("no_agent") or []:
        out.append(f"{lid} waits on {d}, but no Mac has that agent; the link was released. Fix "
                   "the name or drop it.")
    return out


def outcomes(loops: list) -> list:
    """One agent's outcomes from its open loops (the loops sharing an Outcome line, case and
    spacing folded): [{"outcome", "project", "live": ids of open, undeferred, unheld next
    actions, "held": ids held by a link or a deferral, "no_next": open loops of it with no Next
    line, "no_live_next": True when none is live}]. The weekly review's check (spec: flag any outcome with no live next action)."""
    by = {}
    for lp in loops or []:
        o = _clean(lp.get("outcome"))
        if not o or lp.get("status") != "open":
            continue
        e = by.setdefault(" ".join(o.casefold().split()),
                          {"outcome": o, "project": "", "live": [], "held": [], "no_next": []})
        if lp.get("project") and not e["project"]:
            e["project"] = _clean(lp["project"])
        held = lp.get("deferred") or (lp.get("blocked_by") and not lp.get("after_released"))
        (e["held"] if held else e["live"] if lp.get("next") else e["no_next"]).append(lp.get("id"))
    out = list(by.values())
    for e in out:
        if not e["live"]:
            e["no_live_next"] = True
    return out


# The loop day starts at 4 AM local (Dec 7): a loop deferred "until tomorrow" late at night comes
# back in the morning, not at midnight (sketch2cnc L-47 came due at 12:00 AM and was read to him at
# 12:08 AM; ZestFX's shop items deferred at 11:16 PM were due 44 minutes later). The one helper for
# "today" in loops (deferrals, overdue, freshness) and the Lightning round feed (loopfeed.today_of).
DAY_START_HOUR = 4


def loop_day(now: float = 0.0) -> date:
    """The loop day at now (epoch seconds; 0: now): this Mac's local calendar day, starting at
    DAY_START_HOUR (1 AM on Dec 8 is still Dec 7)."""
    return date.fromtimestamp((now or time.time()) - DAY_START_HOUR * 3600)


def _today(today) -> str:
    return _real_date(today) if today else loop_day().isoformat()  # this Mac's loop day


def parse(text: str, owner: str = "", me: str = "", agents=None, today: str = "",
          now: float = 0.0) -> dict:
    """Read an OPEN_LOOPS.md. Never raises.
    {"agent": name in the "# Open loops:" title, "reviewed": raw, "loops": [...],
     "unformatted": True when the file has content but no loop entries (an old free-form
     list), "ids": every loop id seen}.
    Each loop: {"id": "L-12", "num", "title", "section": "Open"|"Closed"|"", "waits_on",
    "blocked_by" (None or as waits_on), "since", "since_date", "closes_when", "status":
    "open"|"closed", "closed_on", "closed_by", "notes": [str], "line": index of its heading,
    "deferred_until", "deferred_by", "deferred_on", "deferred_reason", "deferred_raw",
    "deferred" (the date is after today), "deferral_ended" (a Deferred line whose day has
    come), "deferred_invalid" (a Deferred line with no real date: kept raw, not deferred),
    "due", "due_raw", "due_invalid", "overdue" (open and due before today), "question" (the
    optional Question line), "kind" (the optional Kind line: "to-do", a list kind an
    extension adds, "answer", "conversation", other),
    "estimate_min" (the optional Estimate line: minutes of his own time, int, else None),
    "priority" (the optional Priority line as written: "1", "P2", "high"; orders loops with no
    due date in Lightning round and the open loops list), "confirmed" (the date of the
    `Confirmed:` line loop_confirm writes, else ""), "confirmed_raw", "question_count" (how many
    Question lines it has; the last one is read), "problems" (what its owner must fix, for the
    agent: a second Question line, Dec 7; a GTD line it could not read, Dec 8)}.
    GTD lines (Dec 8, all optional, "" when absent): "next", "context" (voice, screen, desk,
    shop, "agenda: <person>", "errand: <place>"; "" when unknown), "context_raw",
    "context_unknown", "chase_after" (YYYY-MM-DD), "chase_after_raw", "chase_after_invalid",
    "reviewed" (the loop's own Reviewed date; the file header stays out["reviewed"]),
    "reviewed_raw", "shape" (quick or conversation, from Kind answer/conversation when there is no
    Shape line), "shape_raw", "shape_unknown", "shape_from" (shape, kind or ""), "important"
    (high, normal, low), "important_raw", "important_unknown". "status" may be "someday".
    today: YYYY-MM-DD, default this Mac's local date.
    Fleet clock (Dec 8): "deferred_time" ("HH:MM", "" for a date alone) when a time of day follows
    the Deferred until date; such a loop is deferred until that moment on the real clock (now,
    epoch seconds; default the wall clock), while a date alone keeps the loop day rule above.
    "gate": the name on its `- Gate:` line ("" when none).
    A loop with no Status line takes its state from its section (Closed, Someday, else open)."""
    today = _today(today)
    lines = str(text or "").splitlines()
    out = {"agent": "", "reviewed": "", "loops": [], "unformatted": False, "ids": []}
    section, cur, in_notes, content = "", None, False, False
    for i, line in enumerate(lines):
        s = line.strip()
        m = _LOOP.match(line)
        if m:
            num = int(m.group(1))
            cur = {"id": f"L-{num}", "num": num, "title": _clean(m.group(2)),
                   "section": section, "waits_on": _who(""), "blocked_by": None, "since": "",
                   "since_date": "", "closes_when": "", "status": "", "status_raw": "",
                   "closed_on": "", "closed_by": "", "notes": [], "line": i,
                   "deferred_until": "", "deferred_by": "", "deferred_on": "",
                   "deferred_reason": "", "deferred_raw": "", "deferred": False,
                   "deferral_ended": False, "deferred_invalid": False, "deferred_time": "",
                   "due": "",
                   "due_raw": "", "due_invalid": False, "overdue": False,
                   "question": "", "kind": "", "estimate_min": None, "priority": "",
                   "confirmed": "", "confirmed_raw": "", "question_count": 0, "problems": [],
                   **_gtd_defaults()}
            out["loops"].append(cur)
            in_notes = False
            continue
        if s.startswith("#"):
            t = re.match(r"^#\s+open\s+loops\s*[:\-\u2013\u2014(]?\s*(.*?)[)\s]*$", s, re.I)
            if t and not out["agent"]:
                out["agent"] = _clean(t.group(1))
            sm = _SECTION.match(line)
            if sm and not s.startswith("###"):
                word = (re.findall(r"[A-Za-z]+", sm.group(1)) or [""])[0].lower()
                section = {"open": "Open", "closed": "Closed", "someday": "Someday"}.get(word, "")
                if word == "some" and re.match(r"(?i)^some[\s-]+day\b", sm.group(1)):
                    section = "Someday"
                cur, in_notes = None, False
            elif s.startswith("###"):
                cur, in_notes = None, False  # some other sub-heading: not a loop
            continue
        if not s:
            continue
        rv = re.match(r"(?i)^(?:last\s+)?reviewed\s*:\s*(.*)$", s)
        if rv and cur is None:
            out["reviewed"] = _clean(rv.group(1))
            continue
        if cur is None:
            content = True
            continue
        f = _field(line)
        if not f and not in_notes:  # a bare Context line among the fields (Dec 10, below)
            bc = _BARE_CONTEXT.match(line)
            f = ("context", bc.group(1)) if bc else None
        nested = in_notes and _indent(line) > _indent(lines[cur["_notes_at"]])
        if f and not nested:  # a note that starts "Status:" is still a note
            key, val = f
            in_notes = False
            if key in GTD_KEYS:
                _gtd_line(cur, key, val)
            elif key in ("waits on", "waiting on"):
                cur["waits_on"] = _who(val, owner, me, agents, loose=True)
            elif key == "blocked by":
                b = _who(val, owner, me, agents, loose=False)
                cur["blocked_by"] = b if b["raw"] and b["raw"].lower() not in ("none", "-", "no") \
                    else None
                cur["after"] = after_refs(val) if cur["blocked_by"] else []  # a link (Dec 8, pm)
            elif key == "since":
                cur["since"] = _clean(val)
                d = _ISO.search(val)
                cur["since_date"] = d.group(1) if d else ""
            elif key == "closes when":
                cur["closes_when"] = _clean(val)
            elif key.startswith("deferred"):
                d = _deferral(val)
                cur.update(deferred_raw=_clean(val), deferred_until=d["until"],
                           deferred_by=d["by"], deferred_on=d["on"],
                           deferred_reason=d["reason"], deferred_invalid=not d["until"],
                           deferred=bool(d["until"]) and d["until"] > today,
                           deferral_ended=bool(d["until"]) and d["until"] <= today,
                           deferred_time=d["time"])
                if d["until"] and d["time"]:  # a time of day: the real clock decides (Dec 8)
                    ends = deferral_epoch(d["until"], d["time"]) > (now or time.time())
                    cur.update(deferred=ends, deferral_ended=not ends)
            elif key.startswith("due"):
                m2 = _ISO.search(val)
                cur["due_raw"] = _clean(val)
                cur["due"] = _real_date(m2.group(1)) if m2 else ""
                cur["due_invalid"] = not cur["due"]
            elif key == "question":
                cur["question"] = _clean(val)
                cur["question_count"] += 1
            elif key == "kind":
                cur["kind"] = _kind(val)
            elif key == "priority":  # optional (Dec 6): orders loops with no due date
                cur["priority"] = _clean(val)
            elif key == "confirmed":  # written by loop_confirm (Dec 6): the agent rechecked it
                cur["confirmed_raw"] = _clean(val)
                m4 = _ISO.search(val)
                cur["confirmed"] = _real_date(m4.group(1)) if m4 else ""
            elif key == "estimate":
                m3 = re.match(r"^\s*~?\s*(\d{1,4})\b", val)
                cur["estimate_min"] = int(m3.group(1)) if m3 else None
            elif key == "status":
                st = _status(val)
                cur["status_raw"] = _clean(val)
                cur["status"] = st["state"]
                cur["closed_on"], cur["closed_by"] = st["closed_on"], st["closed_by"]
            else:  # notes
                in_notes = True
                cur["_notes_at"] = i
                if _clean(val):
                    cur["notes"].append(_clean(val))
            continue
        if in_notes:
            n = _NOTE.match(line)
            cur["notes"].append(_clean(n.group(1) if n else s))
    for lp in out["loops"]:
        lp.pop("_notes_at", None)
        if not lp["status"]:
            lp["status"] = {"Closed": "closed", "Someday": "someday"}.get(lp["section"], "open")
        lp["overdue"] = bool(lp["due"]) and lp["due"] < today and lp["status"] == "open"
        if lp["question_count"] > 1:
            lp["problems"].append(two_questions(lp["id"], lp["question_count"]))
        _gtd_finish(lp)
        lp["task_warnings"] = task_check(lp, owner, me, agents)
    out["ids"] = [lp["id"] for lp in out["loops"]]
    out["unformatted"] = not out["loops"] and content
    return out


def two_questions(lid: str, n: int) -> str:
    """The fix for a loop with more than one Question line (Dec 7: FitBot L-22 carried two, and
    which one was read to him is not known)."""
    return (f"{lid} has {n} Question: lines; keep one, the one sentence he can answer cold, and "
            "delete the others.")


def _indent(line: str) -> int:
    return len(line) - len(line.lstrip(" \t"))


def matches(loop: dict, waits_on: str = "", blocked: str = "", deferred: str = "all") -> bool:
    """The roll-up filter. waits_on: "" (any), owner, self, external, external:<name>, or an
    agent's name (or the owner's name). blocked: "" (any), "yes", "no". deferred: "all"/""
    (any), "no" (not deferred to a future day), "yes" (only those)."""
    d = (deferred or "all").strip().lower()
    if d in ("no", "false", "0") and loop.get("deferred"):
        return False
    if d in ("yes", "true", "1") and not loop.get("deferred"):
        return False
    w = (waits_on or "").strip()
    who = loop.get("waits_on") or {}
    if w:
        wl = w.casefold()
        m = re.match(r"(?i)^external\s*:\s*(.+)$", w)
        if wl in ("owner", "self", "external", "agent"):
            if who.get("kind") != wl:
                return False
        elif m:
            if who.get("kind") != "external" or \
                    str(who.get("name") or "").casefold() != m.group(1).strip().casefold():
                return False
        elif str(who.get("name") or "").casefold() != wl:
            return False
    b = (blocked or "").strip().lower()
    if b in ("yes", "true", "1") and not loop.get("blocked_by"):
        return False
    if b in ("no", "false", "0") and loop.get("blocked_by"):
        return False
    return True


def note_line(date: str, sender: str, text: str) -> str:
    """One Notes line: "  - <date> <sender>: <text>". Raises ValueError on a bad note."""
    if not isinstance(text, str) or re.search(r"[\r\n  \x0b\x0c\x85]", text):
        raise ValueError("a note is one line: no line breaks")
    t = " ".join(text.split())
    if not t:
        raise ValueError("empty note")
    if len(t) > 500:
        raise ValueError("a note is at most 500 characters")
    who = " ".join(str(sender or "unknown").split()).replace(":", " ")[:80] or "unknown"
    return f"  - {date} {who}: {t}"


def _open_loop(text: str, loop_id: str, why_closed: str, allow: tuple = ("open",)):
    """(loop, lines with ends, heading index, end index) for one open loop (or one whose status
    is in allow). Raises ValueError when the id is bad, absent, not unique, or the loop is
    closed (or someday, unless allowed)."""
    m = re.match(r"(?i)^\s*L\s*-?\s*(\d+)\s*$", str(loop_id or ""))
    if not m:
        raise ValueError(f"not a loop id: {loop_id!r} (use L-<number>)")
    want = f"L-{int(m.group(1))}"
    parsed = parse(text)
    hits = [lp for lp in parsed["loops"] if lp["id"] == want]
    if not hits:
        raise ValueError(f"no loop {want} in {FILE}")
    if len(hits) > 1:
        raise ValueError(f"{want} appears more than once in {FILE}; its owner must fix that")
    lp = hits[0]
    if lp["status"] not in allow:
        raise ValueError(f"{want} is {lp['status'] if lp['status'] == 'someday' else 'closed'}; "
                         f"{why_closed}")
    lines = str(text).splitlines(keepends=True)
    start = lp["line"]
    end = len(lines)
    for j in range(start + 1, len(lines)):
        if lines[j].lstrip().startswith("#"):
            end = j
            break
    return lp, lines, start, end


def add_note(text: str, loop_id: str, line: str) -> str:
    """text with `line` inserted as the last note of open loop `loop_id`. Only inserts: no
    existing line changes. A loop with no Notes line gets "- Notes:" then the note, after its
    last line. A someday loop takes notes too (Dec 8: its monthly review). Raises ValueError
    when the loop is absent, not unique, or closed."""
    lp, lines, start, end = _open_loop(text, loop_id, "notes go only on open loops",
                                       ("open", "someday"))
    last = start
    notes_at = None
    for j in range(start + 1, end):
        if lines[j].strip():
            last = j
        f = _field(lines[j].rstrip("\r\n"))
        if f and notes_at is None and f[0] in ("notes", "note"):
            notes_at = j
    nl = "\r\n" if lines and lines[0].endswith("\r\n") else "\n"
    if notes_at is None:
        add, at = [f"- Notes:{nl}", line + nl], last + 1
    else:  # after the last line of the Notes run (Notes need not be the last field)
        add, at = [line + nl], notes_at + 1
        for j in range(notes_at + 1, end):
            s = lines[j].rstrip("\r\n")
            if not s.strip():
                continue
            if _field(s) and _indent(s) <= _indent(lines[notes_at]):
                break
            at = j + 1
    prev = at - 1
    if not lines[prev].endswith(("\n", "\r")):
        lines[prev] = lines[prev] + nl  # the file ended without a newline: complete that line
    return "".join(lines[:at] + add + lines[at:])


def next_loop_id(text: str, also=()) -> str:
    """The next free L-<n> in this file (and any ids in also, such as the archive's): one past
    the highest ever used, so numbers are never reused."""
    nums = [int(m.group(1)) for m in re.finditer(r"(?m)^###\s+L-(\d+)\b", str(text or ""))]
    nums += [int(m.group(1)) for x in also for m in re.finditer(r"\bL-(\d+)\b", str(x or ""))]
    return f"L-{max(nums, default=0) + 1}"


def add_loop(text: str, loop_id: str, fields: list, title: str) -> str:
    """text with a new open loop `### <loop_id> <title>` and its `- Key: value` fields appended
    at the end of the `## Open` section (before the next `## ` heading). Only inserts.
    fields: [(key, value)], a value that is a list becomes indented note lines. Raises
    ValueError when the file has no `## Open` section or the id is taken."""
    lines = str(text or "").splitlines(keepends=True)
    if re.search(rf"(?m)^###\s+{re.escape(loop_id)}\b", str(text or "")):
        raise ValueError(f"{loop_id} is already in the file")
    start = next((i for i, ln in enumerate(lines)
                  if _SECTION.match(ln) and not ln.lstrip().startswith("###")
                  and (re.findall(r"[A-Za-z]+", _SECTION.match(ln).group(1)) or [""])[0].lower() == "open"),
                 None)
    if start is None:
        raise ValueError("the file has no '## Open' section")
    end = next((j for j in range(start + 1, len(lines))
                if lines[j].startswith("## ") or lines[j].startswith("# ")), len(lines))
    at = end
    while at > start + 1 and not lines[at - 1].strip():
        at -= 1  # after the section's last non-blank line
    nl = "\r\n" if lines and lines[0].endswith("\r\n") else "\n"
    clean = lambda v: " ".join(_BREAKS.sub(" ", str(v)).split())  # noqa: E731
    block = [nl, f"### {loop_id} {clean(title)}{nl}"]
    for key, val in fields:
        if isinstance(val, (list, tuple)):
            block.append(f"- {key}:{nl}")
            block += [f"  - {clean(v)}{nl}" for v in val]
        else:
            block.append(f"- {key}: {clean(val)}{nl}")
    if at > 0 and not lines[at - 1].endswith(("\n", "\r")):
        lines[at - 1] = lines[at - 1] + nl
    tail = [nl] if at == end and end < len(lines) else []  # a heading right after: keep a gap
    return "".join(lines[:at] + block + tail + lines[at:])


_BREAKS = re.compile(r"[\r\n\u2028\u2029\x0b\x0c\x85]")


def deferral_value(until: str, by: str, on: str, reason: str = "", today: str = "",
                   now: float = 0.0) -> str:
    """The value of a Deferred until line: "<until> (by <by>, <on>; <reason>)", until being
    YYYY-MM-DD or (the fleet clock, Dec 8) YYYY-MM-DD followed by a time of day such as 3:00 PM or
    15:00, written back as "YYYY-MM-DD 3:00 PM". Raises ValueError for a date that is not
    YYYY-MM-DD, not real, or before today, a time of day already past (now: epoch seconds, default
    the wall clock), or for text with line breaks."""
    for v in (until, by, reason):
        if not isinstance(v, str) or _BREAKS.search(v):
            raise ValueError("one line only: no line breaks")
    u = until.strip()
    hhmm = ""
    m = re.match(r"^(\d{4}-\d{2}-\d{2})\s+(\S.*)$", u)
    if m and _real_date(m.group(1)):
        hhmm, left = _defer_time(m.group(2).strip())
        if not hhmm or left.strip():
            raise ValueError(f"until must be a real date as YYYY-MM-DD, optionally with a time "
                             f"such as 3:00 PM, not {until!r}")
        u = m.group(1)
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", u) or not _real_date(u):
        raise ValueError(f"until must be a real date as YYYY-MM-DD, not {until!r}")
    if u < _today(today):
        raise ValueError(f"{u} is in the past; a deferral needs a future date")
    if hhmm:
        if deferral_epoch(u, hhmm) <= (now or time.time()):
            raise ValueError(f"{u} {clock_ampm(hhmm)} is in the past; a deferral needs a future time")
        u = f"{u} {clock_ampm(hhmm)}"
    who = re.sub(r"[(),;:]", " ", " ".join(by.split()))
    who = " ".join(who.split())[:80] or "unknown"
    r = " ".join(reason.split())
    if len(r) > 200:
        raise ValueError("a reason is at most 200 characters")
    return f"{u} (by {who}, {_real_date(on) or _today(today)}" + (f"; {r})" if r else ")")


def set_deferral(text: str, loop_id: str, value) -> str:
    """text with open loop `loop_id`'s Deferred until line set to `value` (replacing the one
    there, or added right after Closes when), or removed when value is None/"". No other
    line changes. Unchanged text when there is nothing to remove. Raises ValueError for a
    bad, missing, duplicated or closed loop, a loop with two Deferred lines, or a value with
    a line break."""
    return _set_line(text, loop_id, "deferred", "Deferred until", value,
                     ("closes when", "since", "blocked by", "waits on", "waiting on"),
                     "only open loops are deferred")


def confirm_value(by: str, on: str, checked: str) -> str:
    """The value of a Confirmed line: "<on> (by <by>; checked: <checked>)". Raises ValueError
    for a bad date, text with line breaks, or an empty or overlong checked."""
    for v in (by, checked):
        if not isinstance(v, str) or _BREAKS.search(v):
            raise ValueError("one line only: no line breaks")
    if not _real_date(on):
        raise ValueError(f"not a real date: {on!r}")
    c = " ".join(checked.split())
    if len(c) < 3:
        raise ValueError("say what you checked (your records, notes, the ask ledger)")
    if len(c) > 300:
        raise ValueError("checked is at most 300 characters")
    who = " ".join(re.sub(r"[(),;:]", " ", " ".join(by.split())).split())[:80] or "unknown"
    return f"{on} (by {who}; checked: {c})"


def set_confirmed(text: str, loop_id: str, value: str) -> str:
    """text with open loop `loop_id`'s Confirmed line set to `value` (replacing the one there, or
    added just before its Status line, the place the fleet standard names (Dec 7: an agent wrote
    its own there by hand); a loop with no Status line: after Deferred until, Closes when, Since
    or Waits on). No other line changes. Raises ValueError as set_deferral does."""
    if not value:
        raise ValueError("a confirmation needs a value")
    lp = _open_loop(text, loop_id, "only open loops are confirmed")[0]
    if lp["question_count"] > 1:
        raise ValueError(two_questions(lp["id"], lp["question_count"]) + " Then call loop_confirm again.")
    return _set_line(text, loop_id, "confirmed", "Confirmed", value,
                     ("deferred", "closes when", "since", "blocked by", "waits on", "waiting on"),
                     "only open loops are confirmed", before_keys=("status",))


def _set_line(text: str, loop_id: str, field: str, label: str, value, after_keys: tuple,
              why_closed: str, before_keys: tuple = ()) -> str:
    """Set, replace or (value None/"") remove the one `<label>: <value>` line of an open loop
    (field: its _FIELD key, "deferred" for any Deferred form). A new line goes just before the
    first of before_keys the loop has, else after the first of after_keys it has."""
    if value and (not isinstance(value, str) or _BREAKS.search(value)):
        raise ValueError("one line only: no line breaks")
    lp, lines, start, end = _open_loop(text, loop_id, why_closed)
    fields: dict = {}
    notes_indent = None
    for j in range(start + 1, end):
        s = lines[j].rstrip("\r\n")
        if not s.strip():
            continue
        f = _field(s)
        if notes_indent is not None and (not f or _indent(s) > notes_indent):
            continue  # inside the Notes run: a note, never a field
        if not f:
            continue
        key = f[0]
        key = "deferred" if key.startswith("deferred") else key
        fields.setdefault(key, []).append(j)
        notes_indent = _indent(s) if key in ("notes", "note") else None
    have = fields.get(field, [])
    if len(have) > 1:
        raise ValueError(f"{lp['id']} has more than one {label.split()[0]} line; its owner must fix that")
    nl = "\r\n" if lines and lines[0].endswith("\r\n") else "\n"

    def prefix(j: int) -> str:
        m = re.match(r"^\s*(?:[-*+]\s*)?", lines[j])
        return m.group(0) if m and m.group(0).strip() else (m.group(0) if m else "") + "- "
    if not value:
        if not have:
            return text
        return "".join(lines[:have[0]] + lines[have[0] + 1:])
    if have:
        j = have[0]
        eol = lines[j][len(lines[j].rstrip("\r\n")):]
        lines[j] = f"{prefix(j)}{label}: {value}{eol}"
        return "".join(lines)
    before = next((fields[k][0] for k in before_keys if fields.get(k)), None)
    if before is not None:
        return "".join(lines[:before] + [f"{prefix(before)}{label}: {value}{nl}"] + lines[before:])
    after = next((fields[k][0] for k in after_keys if fields.get(k)), None)
    pre = prefix(after) if after is not None else "- "
    at = (after if after is not None else start) + 1
    if not lines[at - 1].endswith(("\n", "\r")):
        lines[at - 1] = lines[at - 1] + nl  # the file ended without a newline
    return "".join(lines[:at] + [f"{pre}{label}: {value}{nl}"] + lines[at:])


# ---- loop freshness (F-051, the owner, Dec 6, 10:30 PM)
# The real failure: TideOS L-10 (the iPad, waits on him since Nov 19, no notes) was read to him while
# the same agent's L-20 got five dated notes that day about the same iPad, ending in an Asana task for
# someone else. These are the facts the gate needs, read on the Mac that holds the file; the gate
# itself (which facts hold a loop out of his round, and the window) is fleet/loopfeed.py.
FRESH_DAYS = 3            # the default window: a dated note, a confirmation or its Since within it
COVER_CLOSED_DAYS = 7     # a loop closed this recently can still cover another one's subject
_NOTE_DATE = re.compile(r"^\s*(\d{4}-\d{2}-\d{2})\b")
# Parked or deferred by him in a note, with no Deferred until date ("parked", "deferred", "wait
# until", "after ..."). Words only: no model call.
def _owner_first_name() -> str:
    """The first word of the owner's name from settings (ownername.py), '' when none is set."""
    try:
        import ownername
        return (ownername.name().split() or [""])[0]
    except Exception:  # noqa: BLE001
        return ""


def _parked_re(owner: str = ""):
    """_PARKED, with the owner's first name (from settings) among the words for him."""
    who = (re.escape(owner.casefold()) + "|") if owner else ""
    return re.compile(
        r"(?i)\b(?:park(?:ed|ing)?|defer(?:red|ring|s)?|on\s+hold|hold(?:ing)?\s+off|"
        r"put\s+(?:it\s+|this\s+)?(?:aside|off)|until\s+after|"
        r"(?:wait|waiting|revisit|come\s+back(?:\s+to\s+it)?|decide|look\s+at\s+it)\s+(?:until|till|after)\b|"
        r"(?:" + who + r"he|the\s+owner|owner)\s+(?:said|says|wants|asked)\b[^.;]*\b(?:after|later|until)\b)")


_PARKED = _parked_re(_owner_first_name())
_RESUMED = re.compile(r"(?i)\b(?:un-?parked|resum(?:ed|es|ing)|taken\s+up\s+again|"
                      r"picked\s+(?:it\s+|this\s+)?(?:back\s+)?up(?:\s+again)?|back\s+on\s+(?:it|the\s+list))\b")
_STOP = frozenset((
    "the and for with then from into about what when which this that these those your his her its "
    "our their new set get make made need needs wait waits waiting loop loops question owner answer "
    "decide decision pick choose approve approval review check send ask asks reply update plan next "
    "first one two yes not now today tomorrow week day days time all any can will should would could "
    "him he she they them it is are was were be been has have had do does did done how why who "
    "before after until still more less than also just only some "
    # Dec 9, false pairs in the fleet's real loops ("Take over ...", "went ... overnight")
    "over out per like went go goes going gone take takes taking confirm confirmed side").split())
# Generic work words (Dec 7, ZestFX's false pairs: "Mosaic budget" held behind "Flower budget" on
# "budget"): they name a kind of task, never its subject. Transports and media (wifi, ble, usb)
# likewise: "WiFi control" and "the bridge: BLE only, or WiFi too?" are two subjects.
_GENERIC = frozenset((
    "budget test tests testing check checks order orders question questions update updates plan "
    "plans setup set install installs installed app apps loop loops unanswered open close closed "
    "use using fix fixes build builds task tasks issue issues work run runs ship call email "
    "message note notes list item items thing things part parts step steps draft drafts copy "
    "page pages file files option options idea ideas price prices cost costs status sign "
    "wifi ble bluetooth usb api ota firmware code version versions release releases "
    "fail fails failed failing broken").split())
# Days, months and times of day (Dec 9, OKRbot's false pairs on "Friday"): they say when, never
# what. Folded the way subject_marks folds a word (_stem: "Fridays" -> "friday").
_CALENDAR = frozenset((
    "monday tuesday wednesday thursday friday saturday sunday mon tue tues wed thu thur thurs fri "
    "sat sun weekend weekday january february march april may june july august september october "
    "november december jan feb mar apr jun jul aug sep sept oct nov dec noon midnight morning "
    "afternoon evening tonight midday daily weekly monthly quarterly yearly").split())
# A list item's own id on a list loop (a to-do, or a kind an extension adds; Dec 9): "Closes
# when: list item book-a-session is done", "[todo <slug>]", "[<kind> <id>]", "to-do item <id>".
# Two list loops with ids are the same subject exactly when they name the same item.
_ITEM_IDS: dict = {}


def _item_id_re(names: tuple):
    """The item id pattern for these list kinds (to-do written to-do or todo), compiled once."""
    if names not in _ITEM_IDS:
        alt = "|".join(["to-?do"] + [re.escape(n) for n in names if n != "to-do"])
        _ITEM_IDS[names] = re.compile(
            r"(?i)\blist\s+item\s+([a-z0-9][\w.-]{1,80})|\[(?:" + alt + r")\s+([^\]\s]{2,80})\]"
            r"|\b(?:" + alt + r")\s+(?:item|id)\s+([a-z0-9][\w.-]{1,80})")
    return _ITEM_IDS[names]
# A title-initial word ("Wren's iPad", "Unanswered: Should ...") is capitalised by grammar,
# not because it is a name.
_SENTENCE_START = re.compile(r"(?:^|[:.!?;(\[\u2013\u2014]\s*|\s-\s)$")
_TOKEN = re.compile(r"#\d{2,}|[A-Za-z][A-Za-z0-9]*(?:-\d+)?")


def _note_date(note: str) -> str:
    m = _NOTE_DATE.match(str(note or ""))
    return _real_date(m.group(1)) if m else ""


def _stem(w: str) -> str:
    """Lower case, a plain plural folded ("installs" -> "install", "Mosaics" -> "mosaic")."""
    w = w.lower()
    if len(w) > 4 and w.endswith("s") and not w.endswith(("ss", "us", "is")):
        w = w[:-1]
    return w


def subject_marks(title: str, ignore=()) -> dict:
    """{word: is_name} for the words of a title that can name its subject: lower case, plurals
    folded, 3 characters or more, no common, loop or generic work words, nothing in ignore (the
    owner's and the agent's own names). is_name: a product, device or other proper name (a
    capital inside the word, iPad, ZestFX; or a capital word that does not start the title or a
    sentence, Trust, Apple) or an identifier (letters with digits, B10, f71697e1, PR-482, #482)."""
    skip = {str(x).casefold() for x in ignore or () if x} | set(OWNER_WORDS)
    out: dict = {}
    t = str(title or "")
    for m in _TOKEN.finditer(t):
        raw = m.group(0)
        ident = raw.startswith("#") or (bool(re.search(r"\d", raw)) and bool(re.search(r"[A-Za-z]", raw)))
        w = raw.lower() if ident else _stem(raw)
        if len(w) < 3 or w in _STOP or w in _GENERIC or w in _CALENDAR or w in skip \
                or raw.casefold() in skip or raw.lower() in _STOP or raw.lower() in _GENERIC:
            continue  # the raw word too: "fixes" folds to "fixe", which no list holds
        inner_cap = any(c.isupper() for c in raw[1:]) and not raw.isupper() or (raw.isupper() and len(raw) >= 3)
        cap_mid = raw[:1].isupper() and not _SENTENCE_START.search(t[:m.start()])
        out[w] = out.get(w, False) or bool(ident or inner_cap or cap_mid)
    return out


def subject_capitals(title: str, ignore=()) -> set:
    """The subject words of a title written with a capital anywhere, its first word included
    ("Nora credit details" gives nora): the named things it is about (same_subject)."""
    marks = subject_marks(title, ignore)
    out = set()
    for m in _TOKEN.finditer(str(title or "")):
        raw = m.group(0)
        if not any(c.isupper() for c in raw):
            continue
        ident = raw.startswith("#") or (bool(re.search(r"\d", raw)) and bool(re.search(r"[A-Za-z]", raw)))
        w = raw.lower() if ident else _stem(raw)
        if w in marks:
            out.add(w)
    return out


def subject_words(title: str, ignore=()) -> set:
    """The words of a title that can name its subject ("Wren's iPad: unlock and tap Trust" gives
    flow, ipad, unlock, tap, trust)."""
    return set(subject_marks(title, ignore))


def _touched(lp: dict) -> str:
    """The loop's latest date: Since, a dated note, Confirmed, Reviewed (GTD pass 3, Dec 8), a
    deferral's date, closed on."""
    return max((d for d in (_content_on(lp), lp.get("confirmed"), lp.get("reviewed")) if d), default="")


def _content_on(lp: dict) -> str:
    """The date of the loop's latest news: Since, a dated note, a deferral's date, closed on; not
    a Confirmed or Reviewed stamp. Only news makes a loop the newer of two on one subject (Dec 9,
    OKRbot: confirming a held loop made it the newer one, so its partner was held next)."""
    ds = [lp.get("since_date"), lp.get("deferred_on"), lp.get("closed_on")]
    ds += [_note_date(n) for n in lp.get("notes") or []]
    return max((d for d in ds if d), default="")


def list_item_ids(lp: dict) -> set:
    """The list item ids a list loop names (its Kind, or a list title such as To-do:), from its
    Closes when, title and Question lines; empty for any other loop."""
    names = list_kind_names()
    if str(lp.get("kind") or "").lower() not in names \
            and not list_kind_of_title(lp.get("title")):
        return set()
    text = " ".join(str(lp.get(k) or "") for k in ("closes_when", "title", "question"))
    return {next(g for g in m.groups() if g).lower().rstrip(".")
            for m in _item_id_re(names).finditer(text)}


def same_subject(a: dict, b: dict, ids_a=(), ids_b=(), distinctive=lambda w: True,
                 caps_a=(), caps_b=()) -> list:
    """The shared words (or item ids) when two loops would ask about the same thing, else [].
    Dec 9 (OKRbot: twelve distinct to-dos held in pairs on one shared name: Owen, Nora, Friday,
    OTTERS): two list loops that both name list items are the same subject exactly when they
    name the same item. Otherwise one shared word never is: the titles (a and b: subject_marks)
    must share at least two distinctive plain words (names of people, products and agents, and
    identifiers, never count; days and months are no subject words at all), the shared words
    must be at least half of the shorter title's distinctive words, and when only two plain words
    are shared, the titles must not each name a thing the other does not (caps_a, caps_b:
    subject_capitals; "Nora credit details" and "Theo credit details" are two subjects)."""
    if ids_a and ids_b:
        return sorted(set(ids_a) & set(ids_b))
    mine = {w for w in a if distinctive(w)}
    theirs = {w for w in b if distinctive(w)}
    shared = mine & theirs
    plain = {w for w in shared if not (a.get(w) or b.get(w))}
    if len(plain) < 2 or len(shared) * 2 < min(len(mine), len(theirs)):
        return []
    if len(plain) == 2 and set(caps_a) - shared and set(caps_b) - shared:
        return []
    return sorted(shared)


def _parked(lp: dict) -> tuple:
    """(parked, the date of the parking note or "") for a loop whose notes say it was parked or
    deferred, with no real Deferred until date and nothing after it that took it up again."""
    if lp.get("deferred") or lp.get("deferral_ended"):
        return False, ""  # a real date: deferred properly (or its day has come)
    if lp.get("deferred_invalid"):
        return True, lp.get("deferred_on") or ""  # a Deferred line with no date
    park, on, resumed = -1, "", -1
    for i, n in enumerate(lp.get("notes") or []):
        if _RESUMED.search(n):
            resumed = i
        elif _PARKED.search(n):
            park, on = i, _note_date(n)
    if park < 0 or resumed > park:
        return False, ""
    return True, on


def freshness_facts(loops: list, today: str = "", recent_days: int = COVER_CLOSED_DAYS,
                    ignore=()) -> dict:
    """{loop id: facts} for every open loop of one agent's parsed file (parse()["loops"], open
    and closed). Pure. facts: {"touched": its latest date, "confirmed": the Confirmed date,
    "parked": its notes park it with no Deferred until date (a confirmation on or after the
    parking note's day clears it), "parked_on", "covered_by": None or {"id", "on", "status",
    "title", "words"}: another loop of the same agent, open or closed within recent_days, with
    news (_content_on: not a Confirmed or Reviewed stamp) later than this one's last touch (its
    confirmation included), on the same subject (same_subject; Dec 9, after OKRbot's false pairs
    on one shared name: list loops by their item ids, other loops by a real overlap of two or more
    words, never one). Distinctive: in at most three of the agent's titles, and in at most half
    when it has four or more. ignore: the owner's and the agent's own names, which are in many
    titles and name no subject}."""
    today = _today(today)
    try:
        cut = date.fromordinal(date.fromisoformat(today).toordinal() - recent_days).isoformat()
    except ValueError:
        cut = ""
    pool = [lp for lp in loops or [] if lp.get("status") == "open"
            or (lp.get("status") == "closed" and (lp.get("closed_on") or "") >= cut)]
    marks = {id(lp): subject_marks(lp.get("title"), ignore) for lp in pool}
    items = {id(lp): list_item_ids(lp) for lp in pool}
    caps = {id(lp): subject_capitals(lp.get("title"), ignore) for lp in pool}
    df: dict = {}
    for ws in marks.values():
        for w in ws:
            df[w] = df.get(w, 0) + 1
    n = len(pool)

    def distinctive(w):
        return df.get(w, 0) <= 3 and (n < 4 or df[w] * 2 <= n)
    out = {}
    for lp in loops or []:
        if lp.get("status") != "open":
            continue
        touched = _touched(lp)
        parked, parked_on = _parked(lp)
        conf = lp.get("confirmed") or ""
        recheck = max(conf, lp.get("reviewed") or "")  # a Reviewed stamp is a recheck too (Dec 8)
        if parked and recheck and recheck >= (parked_on or ""):
            parked = False  # the agent rechecked it after the parking note
        own = marks.get(id(lp)) or subject_marks(lp.get("title"), ignore)
        own_ids = items.get(id(lp)) or list_item_ids(lp)
        best = None
        for other in pool:
            if other is lp or other.get("id") == lp.get("id"):
                continue
            shared = same_subject(own, marks[id(other)], own_ids, items[id(other)], distinctive,
                                  caps.get(id(lp), ()), caps[id(other)])
            if not shared:
                continue
            # The other loop covers this one only with news after this one's last touch (its own
            # confirmation included). The other's Confirmed or Reviewed stamp is no news: a pair
            # an agent confirmed as two subjects never holds the partner it was paired with.
            ot = _content_on(other)
            if ot and ot > touched and (best is None or ot > best["on"]):
                best = {"id": other.get("id"), "on": ot, "status": other.get("status"),
                        "title": str(other.get("title") or "")[:120], "words": sorted(shared)[:4]}
        out[lp["id"]] = {"touched": touched, "confirmed": conf, "parked": parked,
                         "parked_on": parked_on if parked else "", "covered_by": best}
        if lp.get("reviewed"):  # its Reviewed line (the 7-day review gate, loopfeed.review_hold)
            out[lp["id"]]["reviewed"] = lp["reviewed"]
    return out
