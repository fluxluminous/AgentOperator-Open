"""closedby: the "Closed by agents" list (GTD pass 1a, Dec 8, 2026).

Why (the GTD spec, ~/code/TempBot/.agent/handoff/gtd-spec-for-operatorlab.md, "Trust comes
first"; every decision the owner's, Dec 7): he is not yet confident in agents closing loops on their
own. "Every loop an agent closes is logged to one short 'Closed by agents' list (date, agent, loop,
one-line reason); he skims it in the weekly review and reopens any item with one word
('reopen')." An agent may close a loop that waits on him on its own only on hard evidence the
system can check, recorded in the closing note; the list carries that note so he can judge it.
The clarify filter (GTD pass 2) logs the asks it sends back to the same list (kind "bounce").

The file: ~/.agentoperator/fleet/closed-by-agents.jsonl on the voice bridge's Mac (the operator
host), append-only, one JSON object a line:

  {"v": 1, "kind": "close", "id": "C-<8 hex>", "at": epoch, "when": "Dec 8, 12:40 AM",
   "agent", "machine", "loop_id": "L-n", "ref": "agent@machine/L-n", "title", "question",
   "since", "closed_on": "YYYY-MM-DD", "closed_by", "reason": one line, "evidence": the closing
   note (its words, at most 500 characters, "" when the loop has no note), "evidence_dated":
   the note is dated on or after the close}
  {"v": 1, "kind": "bounce", "id", "at", "when", "agent", "machine", "loop_id", "ref", "title",
   "reason", "evidence", "ask_id", "bounce": incomplete|answered|vague|lookup|other, "by": "fleet"
   or the operator's name, "missing": [fields]?}           (the clarify filter, GTD pass 2)
  {"v": 1, "kind": "unclarified", ... same fields}         (an urgent ask let through incomplete)
  {"v": 1, "kind": "followup_after_quick", ... same, "of": the quick ask he answered}
  {"v": 1, "kind": "reopen", "of": "C-...", "at", "when", "by", "words", "told": true|false,
   "why"?}                                                  (his "reopen", through the operator)

Detected where the fleet already watches loops on him leave his list: the voice bridge's own
loop-feed read (fleet.py _loop_feed with --nudge), which now also gets each Mac's loops on the
owner closed within the last days (fleet.py _closed_recent_rows). A close is listed when its loop
waited on the owner, it was not closed by him (Status ... by <owner>), and nothing records an
answer from him to the question it was closed on (owner_answered, Dec 15): no ask linked to the loop with his answer in the ledger, no Lightning round
answer in the bridge's answered store, no "<owner>'s answer in Lightning round" note. Each close
is listed once (its id is the loop's ref and close date).

Pure but for read() and append(): no network, no other file.
"""

from __future__ import annotations

import datetime as _dt
import hashlib
import json
import os
import re
from pathlib import Path

FILE = "closed-by-agents.jsonl"
# bounce, unclarified and followup_after_quick: the clarify filter (GTD pass 2, Dec 8; ask rows).
KINDS = ("close", "bounce", "reopen", "unclarified", "followup_after_quick")
ASK_KINDS = ("bounce", "unclarified", "followup_after_quick")
# The bounce kinds (the row's "bounce" field): the fleet's mechanical checks (incomplete: a field
# is missing; answered: a repeat of something he answered or put off) and the operator's judgement
# (vague, lookup, answered, other).
BOUNCE_KINDS = ("incomplete", "answered", "vague", "lookup", "other")
ANSWERED_STATES = ("answered", "deferred", "someday")
LR_NOTE = re.compile(r"(?i)'s answer in Lightning round")
_NOTE_HEAD = re.compile(r"^\s*(\d{4}-\d{2}-\d{2})\b\s*([^:]{0,80}):\s*(.*)$")
REASON_MAX = 160
EVIDENCE_MAX = 500


def _one(v, n: int = 0) -> str:
    s = " ".join(str(v or "").split())
    return s if not n or len(s) <= n else s[:n - 3].rstrip() + "..."


def ampm(ts: float) -> str:
    t = _dt.datetime.fromtimestamp(float(ts))
    return f"{t.strftime('%b')} {t.day}, {t.hour % 12 or 12}:{t.minute:02d} {'AM' if t.hour < 12 else 'PM'}"


def entry_id(ref: str, closed_on: str, kind: str = "close") -> str:
    """A stable id: the same close is listed once however often the feed sees it."""
    return "C-" + hashlib.sha1(f"{kind}|{ref}|{closed_on}".encode()).hexdigest()[:8]


def _loop_id(v) -> str:
    m = re.match(r"(?i)^\s*L\s*-?\s*(\d+)\s*$", str(v or ""))
    return f"L-{int(m.group(1))}" if m else ""


def ref_of(row: dict) -> str:
    """"agent@machine/L-n" (fleet loopfeed.ref) for a roll-up row."""
    agent = str(row.get("agent") or str(row.get("ref") or "").split("/")[0])
    lid = _loop_id(row.get("id") or str(row.get("ref") or "").split("/")[-1])
    return f"{agent}@{row.get('machine') or ''}/{lid}"


def by_owner(closed_by: str, owner: str = "") -> bool:
    """The Status line says the owner closed it himself."""
    v = _one(closed_by).casefold()
    return bool(v) and (v in ("owner", "the owner") or (bool(owner) and v == _one(owner).casefold()))


# An answer is on record for a close only when it answers the question the loop was closed on
# (Dec 15, loop trust audit: ProChat L-23 had a Dec 10 answer about app slots and was closed
# Dec 12 on something else, so the close never reached his list). It does when it was given on the
# close day or the day before (FRESH_DAYS), or when it names the same question: the bridge's
# Question mark (loopfeed.qsig) or an ask whose text matches the Question line. Unknown dates or
# texts count as on record, as before.
FRESH_DAYS = 1
SAME_QUESTION = 0.6


def _day_of(ts) -> str:
    try:
        return _dt.date.fromtimestamp(float(ts)).isoformat()
    except (TypeError, ValueError, OverflowError, OSError):
        return ""


def _fresh(day: str, closed_on: str) -> bool:
    """The answer's day is on the close day or within FRESH_DAYS before it (True when unknown)."""
    try:
        c = _dt.date.fromisoformat(str(closed_on)[:10])
        d = _dt.date.fromisoformat(str(day)[:10])
    except ValueError:
        return True
    return (c - d).days <= FRESH_DAYS


def _qsig(question) -> str:
    """loopfeed.qsig: the Question line's mark the bridge stores with his answer."""
    return hashlib.sha1(_one(question).encode()).hexdigest()[:12]


def _fold(t) -> str:
    return " ".join(re.findall(r"[a-z0-9]+", str(t or "").lower()))


def same_question(a, b) -> bool:
    import difflib
    x, y = _fold(a), _fold(b)
    if not x or not y:
        return False
    return x == y or difflib.SequenceMatcher(None, x, y).ratio() >= SAME_QUESTION


def owner_answered(row: dict, asks=(), answered: dict = None) -> bool:
    """Something records his answer to the question this loop was closed on: an ask of the same
    agent and loop id with his answer in the ledger, his Lightning round answer in the bridge's
    store, or the note the bridge writes with it; each only when it is recent to the close or
    names the same question (FRESH_DAYS, SAME_QUESTION)."""
    lid = _loop_id(row.get("id") or str(row.get("ref") or "").split("/")[-1])
    agent = str(row.get("agent") or "").casefold()
    closed_on = str(row.get("closed_on") or "")
    question = _one(row.get("question"))
    for a in asks or ():
        if not isinstance(a, dict) or _loop_id(a.get("loop_id")) != lid or not lid:
            continue
        if str(a.get("agent") or "").casefold() != agent:
            continue
        if a.get("state") in ANSWERED_STATES and a.get("answer"):
            ans = a["answer"] if isinstance(a["answer"], dict) else {}
            at = ans.get("at") or a.get("closed")
            if (question and a.get("text") and same_question(a["text"], question)) or \
                    _fresh(_day_of(at) if at else "", closed_on):
                return True
    got = (answered or {}).get(ref_of(row)) if isinstance(answered, dict) else None
    if got is not None:
        g = got if isinstance(got, dict) else {}
        if (question and g.get("q") and g["q"] == _qsig(question)) or \
                _fresh(_day_of(g["at"]) if g.get("at") else "", closed_on):
            return True
    for n in row.get("notes") or []:
        if LR_NOTE.search(str(n or "")):
            m = _NOTE_HEAD.match(str(n))
            if _fresh(m.group(1) if m else "", closed_on):
                return True
    return False


def closing_note(row: dict) -> tuple:
    """(the closing note, dated on or after the close): the last note dated on or after
    closed_on, else the last note ("", False with none)."""
    notes = [str(n) for n in row.get("notes") or [] if str(n or "").strip()]
    day = str(row.get("closed_on") or "")
    for n in reversed(notes):
        m = _NOTE_HEAD.match(n)
        if m and day and m.group(1) >= day:
            return n, True
    return (notes[-1], False) if notes else ("", False)


def reason_of(note: str, status_raw: str = "") -> str:
    """One line: the closing note's first sentence without its date and author, else the
    Status line."""
    m = _NOTE_HEAD.match(note or "")
    body = _one(m.group(3) if m else note)
    if body:
        first = re.split(r"(?<=[.!?])\s+", body, maxsplit=1)[0]
        return _one(first, REASON_MAX)
    return _one(f"Status: {status_raw}" if status_raw else "no closing note", REASON_MAX)


def close_entry(row: dict, now: float) -> dict:
    note, dated = closing_note(row)
    ref = ref_of(row)
    return {"v": 1, "kind": "close", "id": entry_id(ref, str(row.get("closed_on") or "")),
            "at": float(now), "when": ampm(now), "agent": str(row.get("agent") or ""),
            "machine": str(row.get("machine") or ""), "loop_id": ref.split("/")[-1], "ref": ref,
            "title": _one(row.get("title"), 200), "question": _one(row.get("question"), 300),
            "since": _one(row.get("since"), 40), "closed_on": str(row.get("closed_on") or ""),
            "closed_by": _one(row.get("closed_by"), 80),
            "reason": reason_of(note, str(row.get("status_raw") or "")),
            "evidence": _one(note, EVIDENCE_MAX), "evidence_dated": bool(dated)}


def bounce_entry(agent: str, machine: str, loop_id: str, title: str, reason: str,
                 evidence: str, now: float, ask_id: str = "", bounce: str = "", by: str = "",
                 kind: str = "bounce", **extra) -> dict:
    """A clarify-filter row (GTD pass 2): kind "bounce" (the ask went back to its agent instead
    of him; bounce says why), "unclarified" (an urgent ask let through incomplete) or
    "followup_after_quick". title: the ask's text. evidence: what was missing or the reason."""
    ref = f"{agent}@{machine}/{_loop_id(loop_id)}"
    row = {"v": 1, "kind": kind if kind in ASK_KINDS else "bounce",
           "id": entry_id(f"{ref}|{ask_id}", f"{float(now):.3f}", kind),
           "at": float(now), "when": ampm(now), "agent": agent, "machine": machine,
           "loop_id": _loop_id(loop_id), "ref": ref, "title": _one(title, 200),
           "reason": _one(reason, REASON_MAX), "evidence": _one(evidence, EVIDENCE_MAX)}
    if ask_id:
        row["ask_id"] = str(ask_id)
    if bounce:
        row["bounce"] = str(bounce)
    if by:
        row["by"] = _one(by, 80)
    row.update({k: v for k, v in extra.items() if v not in (None, "", [], {})})
    return row


def detect(rows: list, asks=(), answered: dict = None, owner: str = "", known=(),
           now: float = 0.0) -> list:
    """New close entries for these closed_recent rows (loops on the owner closed lately): those
    closed by an agent with no answer from him recorded, whose id is not in known."""
    seen = set(known or ())
    out = []
    for row in rows or []:
        if not isinstance(row, dict) or not row.get("closed_on"):
            continue
        if by_owner(row.get("closed_by"), owner) or owner_answered(row, asks, answered):
            continue
        e = close_entry(row, now)
        if e["id"] in seen:
            continue
        seen.add(e["id"])
        out.append(e)
    return out


def read(path) -> list:
    """Every well-formed line, oldest first. Never raises."""
    out = []
    try:
        text = Path(path).read_text(errors="replace")
    except OSError:
        return out
    for line in text.splitlines():
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if isinstance(d, dict) and d.get("kind") in KINDS:
            out.append(d)
    return out


def append(path, rows: list) -> None:
    """Append rows (mode 600 for a new file). Raises OSError."""
    if not rows:
        return
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(p), os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
    with os.fdopen(fd, "a") as f:
        for r in rows:
            f.write(json.dumps(r) + "\n")


def fold(rows: list) -> list:
    """The list: close and bounce entries, newest first, each with "reopened" ({at, when, by,
    words, told}) when a reopen row names it."""
    reopen = {}
    for r in rows or []:
        if r.get("kind") == "reopen" and r.get("of"):
            reopen[r["of"]] = {k: r.get(k) for k in ("at", "when", "by", "words", "told")}
    out = [dict(r, **({"reopened": reopen[r["id"]]} if r.get("id") in reopen else {}))
           for r in rows or [] if r.get("kind") in ("close",) + ASK_KINDS]
    return sorted(out, key=lambda r: -float(r.get("at") or 0))


def recent(rows: list, now: float, days: float = 7.0) -> list:
    return [r for r in fold(rows) if now - float(r.get("at") or 0) <= days * 86400]


def known_ids(rows: list) -> set:
    return {r.get("id") for r in rows or [] if r.get("kind") in ("close",) + ASK_KINDS}


def reopen_row(entry_id_: str, by: str, words: str, told: bool, now: float, why: str = "") -> dict:
    r = {"v": 1, "kind": "reopen", "of": entry_id_, "at": float(now), "when": ampm(now),
         "by": _one(by, 80), "words": _one(words, 500), "told": bool(told)}
    if why:
        r["why"] = _one(why, 200)
    return r


def reopen_text(entry: dict, owner: str = "the owner", words: str = "") -> str:
    """The fleet message to the agent that closed the loop."""
    said = f' ("{_one(words, 300)}")' if _one(words) else ""
    return (f"{owner} reopened your loop {entry.get('loop_id')} ({_one(entry.get('title'), 120)}), "
            f"which you closed on {entry.get('closed_on') or 'a recent day'} without his answer{said}. "
            f"Reopen it in your OPEN_LOOPS.md: move it back under ## Open with Status: open and a "
            f"dated note saying he reopened it, then carry on with it. Closing a loop that waits "
            f"on {owner} needs hard evidence the system can check, written in the closing note, "
            f"or his clear yes.")


def split(entries: list) -> dict:
    """The list as the readers show it, closes apart from the clarify filter's rows:
    {"closes", "bounces", "unclarified", "followups", "counts": {"closes", "bounces",
    "bounces_by_kind": {kind: n}, "unclarified", "followup_after_quick", "reopened"}}."""
    out = {"closes": [], "bounces": [], "unclarified": [], "followups": []}
    for e in entries or []:
        k = e.get("kind")
        out[{"close": "closes", "bounce": "bounces", "unclarified": "unclarified",
             "followup_after_quick": "followups"}.get(k, "closes")].append(e)
    by = {}
    for e in out["bounces"]:
        b = str(e.get("bounce") or "other")
        by[b] = by.get(b, 0) + 1
    out["counts"] = {"closes": len(out["closes"]), "bounces": len(out["bounces"]),
                     "bounces_by_kind": by, "unclarified": len(out["unclarified"]),
                     "followup_after_quick": len(out["followups"]),
                     "reopened": sum(1 for e in out["closes"] if e.get("reopened"))}
    return out


def report_text(entries: list) -> str:
    parts = split(entries)
    lines = []
    if parts["closes"]:
        lines.append(f"Closed by agents ({len(parts['closes'])}):")
        for e in parts["closes"]:
            mark = " [reopened]" if e.get("reopened") else ""
            lines.append(f"  {e.get('id')} {e.get('agent')} {e.get('loop_id')} "
                         f"{('closed ' + str(e.get('closed_on') or '')).strip()}{mark}: "
                         f"{e.get('title') or ''}. Reason: {e.get('reason') or '-'}")
            if e.get("evidence"):
                lines.append(f"      evidence: {e['evidence']}")
    else:
        lines.append("Nothing closed by agents in this window.")
    for key, head in (("bounces", "Sent back to their agents (clarify filter)"),
                      ("unclarified", "Let through unclarified (urgent)"),
                      ("followups", "Follow-ups after a quick answer")):
        if parts[key]:
            lines.append(f"{head} ({len(parts[key])}):")
            for e in parts[key]:
                tag = f" [{e.get('bounce')}]" if e.get("bounce") else ""
                lines.append(f"  {e.get('id')} {e.get('agent')} {e.get('ask_id') or ''} "
                             f"{e.get('loop_id') or ''}{tag}: {e.get('title') or ''}. "
                             f"Reason: {e.get('reason') or '-'}")
    return "\n".join(lines)
