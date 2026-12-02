"""loops: the fleet standard for open loops (OPEN_LOOPS.md in each agent's own folder).

Why this exists: every agent keeps a list of what is left waiting (on the owner,
on another agent, on an outside party, or on its own unfinished work). One shared format lets
the fleet answer "what is everyone waiting on" by reading the files, with no database.

OPEN_LOOPS.md:
    # Open loops: <agent fleet name>
    Reviewed: <date time>

    ## Open

    ### L-12 Short title of the loop
    - Waits on: <owner name>          (the owner, an agent's fleet name, self, or external: <name>)
    - Blocked by: external: Robin (reply after the spring issue goes out)  (optional)
    - Since: 2026-11-25
    - Closes when: the owner picks one of the three options
    - Deferred until: 2026-12-05 (by the owner, 2026-11-28; after the review)     (optional)
    - Due: 2026-12-10                 (optional, only for a real deadline)
    - Status: open                    (open, or closed <date> by <name>)
    - Notes:
      - 2026-11-26 operator: the owner will decide after the review

    ## Closed
    ...

Pure: parse(), add_note() and block() do no I/O. The owner's name is passed in (it lives in
the fleet's settings), never written here.
"""

from __future__ import annotations

import re
from datetime import date

FILE = "OPEN_LOOPS.md"
RULE_HEADING = "## Open loops (fleet standard)"
OWNER_WORDS = ("owner", "the owner")  # always the owner, whatever the configured name

# The block as fixed, with its amendment, plus (2026-12-02) check your own records before
# asking the owner. OWNER is replaced by the owner's name from settings ("The owner" gives
# the exact announced text).
_BLOCK_TEMPLATE = (
    "## Open loops (fleet standard)\n"
    "- Keep every open item in `OPEN_LOOPS.md` in this folder, in the fleet format: one "
    "`### L-<number> <title>` entry per loop with the lines `Waits on:` (OWNER, an agent's "
    "fleet name, self, or `external: <name>` for an outside party), optional `Blocked by:` "
    "(what the one you wait on is waiting for, same form, with a short reason), `Since:`, "
    "`Closes when:`, `Status:` (open, or closed <date> by <name>) and dated `Notes:`. Open "
    "loops go under `## Open`, closed ones under `## Closed`.\n"
    "- Add a loop the moment something is left waiting: on OWNER, on another agent, on an "
    "outside party, or on your own unfinished work. Close it yourself when it is done. Only "
    "you close your loops; others may add a dated note, never edit or close.\n"
    "- Before you set a loop to wait on OWNER or send a question for OWNER to the operator, "
    "check your own records first (memory, notes, handoffs, loops, chat history, logs) and "
    "what other agents' loops already say; if they settle it, answer it yourself and close "
    "the loop. Look up old facts OWNER is unlikely to remember instead of asking, and say in "
    "every question you send that you checked your records.\n"
    "- A loop is not a to-do unless OWNER says so. Numbers are never reused. Move loops "
    "closed more than 14 days ago to `OPEN_LOOPS_ARCHIVE.md`.\n"
    "- Your goal is zero open loops. To see what other agents are waiting on, use the fleet "
    "loops tools, not their transcripts.\n"
    "- To put a loop aside, add `Deferred until: YYYY-MM-DD (by <who>, <date>; reason)` after "
    "`Closes when:`; it must carry a real date, and you remove the line when the loop is taken "
    "up again. Add `Due: YYYY-MM-DD` only for a real deadline.\n"
)


def block(owner: str = "") -> str:
    """The CLAUDE.md block, naming the owner from settings ("the owner" when none is set)."""
    name = " ".join(str(owner or "").split()) or "the owner"
    return _BLOCK_TEMPLATE.replace("OWNER", name)


_LOOP = re.compile(r"^\s*#{2,4}\s*[*_`]*\s*L\s*-?\s*(\d+)\b[*_`]*\s*[:.\-\u2013\u2014]?\s*(.*?)"
                   r"[*_`\s]*$", re.I)
_SECTION = re.compile(r"^\s*##\s+(.*?)\s*$")
_FIELD = re.compile(r"^\s*(?:[-*+]\s*)?[*_`]*\s*(waits\s*on|waiting\s*on|blocked\s*by|since|"
                    r"closes\s*when|deferred(?:\s*(?:until|till|to))?|due(?:\s*(?:date|by|on))?|"
                    r"status|notes?)\s*[*_`]*\s*:\s*[*_`]*\s*(.*?)\s*$", re.I)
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
    out = {"state": word if word in ("open", "closed") else "", "closed_on": "", "closed_by": ""}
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


def _deferral(raw: str) -> dict:
    """{"until", "by", "on", "reason"} from a Deferred until value such as
    "2026-12-05 (by the owner, 2026-11-28; after the review)". Brackets, case and spacing are
    optional. until is "" when the value does not start with a real date."""
    v = _clean(raw)
    out = {"until": "", "by": "", "on": "", "reason": ""}
    m = re.match(r"(?i)^(?:until\s+|till\s+|to\s+)?(\d{4}-\d{2}-\d{2})\b[\s,;:.]*(.*)$", v)
    if not m:
        return out
    out["until"] = _real_date(m.group(1))
    rest = m.group(2).strip()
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


def _today(today) -> str:
    return _real_date(today) if today else date.today().isoformat()  # this Mac's local date


def parse(text: str, owner: str = "", me: str = "", agents=None, today: str = "") -> dict:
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
    "due", "due_raw", "due_invalid", "overdue" (open and due before today)}.
    today: YYYY-MM-DD, default this Mac's local date.
    A loop with no Status line takes its state from its section (Closed, else open)."""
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
                   "deferral_ended": False, "deferred_invalid": False, "due": "",
                   "due_raw": "", "due_invalid": False, "overdue": False}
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
                section = {"open": "Open", "closed": "Closed"}.get(word, "")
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
        f = _FIELD.match(line)
        nested = in_notes and _indent(line) > _indent(lines[cur["_notes_at"]])
        if f and not nested:  # a note that starts "Status:" is still a note
            key = re.sub(r"\s+", " ", f.group(1).lower())
            val = f.group(2)
            in_notes = False
            if key in ("waits on", "waiting on"):
                cur["waits_on"] = _who(val, owner, me, agents, loose=True)
            elif key == "blocked by":
                b = _who(val, owner, me, agents, loose=False)
                cur["blocked_by"] = b if b["raw"] and b["raw"].lower() not in ("none", "-", "no") \
                    else None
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
                           deferral_ended=bool(d["until"]) and d["until"] <= today)
            elif key.startswith("due"):
                m2 = _ISO.search(val)
                cur["due_raw"] = _clean(val)
                cur["due"] = _real_date(m2.group(1)) if m2 else ""
                cur["due_invalid"] = not cur["due"]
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
            lp["status"] = "closed" if lp["section"] == "Closed" else "open"
        lp["overdue"] = bool(lp["due"]) and lp["due"] < today and lp["status"] == "open"
    out["ids"] = [lp["id"] for lp in out["loops"]]
    out["unformatted"] = not out["loops"] and content
    return out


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


def _open_loop(text: str, loop_id: str, why_closed: str):
    """(loop, lines with ends, heading index, end index) for one open loop. Raises
    ValueError when the id is bad, absent, not unique, or the loop is closed."""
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
    if lp["status"] != "open":
        raise ValueError(f"{want} is closed; {why_closed}")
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
    last line. Raises ValueError when the loop is absent, not unique, or closed."""
    lp, lines, start, end = _open_loop(text, loop_id, "notes go only on open loops")
    last = start
    notes_at = None
    for j in range(start + 1, end):
        if lines[j].strip():
            last = j
        f = _FIELD.match(lines[j].rstrip("\r\n"))
        if f and notes_at is None and re.sub(r"\s+", " ", f.group(1).lower()) in ("notes", "note"):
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
            if _FIELD.match(s) and _indent(s) <= _indent(lines[notes_at]):
                break
            at = j + 1
    prev = at - 1
    if not lines[prev].endswith(("\n", "\r")):
        lines[prev] = lines[prev] + nl  # the file ended without a newline: complete that line
    return "".join(lines[:at] + add + lines[at:])


_BREAKS = re.compile(r"[\r\n\u2028\u2029\x0b\x0c\x85]")


def deferral_value(until: str, by: str, on: str, reason: str = "", today: str = "") -> str:
    """The value of a Deferred until line: "<until> (by <by>, <on>; <reason>)". Raises
    ValueError for a date that is not YYYY-MM-DD, not real, or before today, or for text with
    line breaks."""
    for v in (until, by, reason):
        if not isinstance(v, str) or _BREAKS.search(v):
            raise ValueError("one line only: no line breaks")
    u = until.strip()
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", u) or not _real_date(u):
        raise ValueError(f"until must be a real date as YYYY-MM-DD, not {until!r}")
    if u < _today(today):
        raise ValueError(f"{u} is in the past; a deferral needs a future date")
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
    if value and (not isinstance(value, str) or _BREAKS.search(value)):
        raise ValueError("one line only: no line breaks")
    lp, lines, start, end = _open_loop(text, loop_id, "only open loops are deferred")
    fields: dict = {}
    notes_indent = None
    for j in range(start + 1, end):
        s = lines[j].rstrip("\r\n")
        if not s.strip():
            continue
        f = _FIELD.match(s)
        if notes_indent is not None and (not f or _indent(s) > notes_indent):
            continue  # inside the Notes run: a note, never a field
        if not f:
            continue
        key = re.sub(r"\s+", " ", f.group(1).lower())
        key = "deferred" if key.startswith("deferred") else key
        fields.setdefault(key, []).append(j)
        notes_indent = _indent(s) if key in ("notes", "note") else None
    have = fields.get("deferred", [])
    if len(have) > 1:
        raise ValueError(f"{lp['id']} has more than one Deferred line; its owner must fix that")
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
        lines[j] = f"{prefix(j)}Deferred until: {value}{eol}"
        return "".join(lines)
    after = next((fields[k][0] for k in ("closes when", "since", "blocked by", "waits on",
                                         "waiting on") if fields.get(k)), None)
    pre = prefix(after) if after is not None else "- "
    at = (after if after is not None else start) + 1
    if not lines[at - 1].endswith(("\n", "\r")):
        lines[at - 1] = lines[at - 1] + nl  # the file ended without a newline
    return "".join(lines[:at] + [f"{pre}Deferred until: {value}{nl}"] + lines[at:])
