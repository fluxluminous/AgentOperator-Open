"""reviewparts: parts of the weekly review that other agents run (Dec 8, 2026). Pure: no I/O, no
clock (every function takes the time it needs); fleet.py keeps the store, the asks and the messages.

On the proposal that the review becomes a session with parts, any agent may add

Nothing here names a particular agent or subject: any agent asks for a part (weekly_review_join),
which files one ordinary quick ask through the ask ledger, so it reaches him like any other quick
ask, checked against his earlier answers. His answer decides: a clear yes accepts it, a clear no
denies it (never asked again unless the agent says what materially changed), anything else leaves it
requested. In the review, after the loops summary, each accepted part takes its turn in order: the
operator offers it and puts him through with the existing live handoff (a question handoff that
returns to the operator), preparing the next part's agent ahead.

Store (the operator's Mac, next to the ask ledger): ~/.agentoperator/fleet/weekly-review-parts.json
  {"v": 1, "next": n, "parts": {"P-n": part}, "turns": {day: {"P-n": turn}}}
  part: {"id", "agent", "machine", "session", "title", "key" (folded agent@machine|title), "what",
         "estimate_min", "order" (1 first .. 9 last), "state" (STATES), "ask_id", "asks" [A-n],
         "created", "updated", "decided" {"at", "day", "words", "by", "grade", "how"},
         "why" (why it is still requested, after an answer that did not decide it),
         "history" [{"at", "state", "by", "words"?, "how"}]}
  turn: {"state": offered | done | skipped, "at", "why"?, "briefed"?, "prepared"?}
"""

from __future__ import annotations

import re
from datetime import datetime

FILE = "weekly-review-parts.json"
STATES = ("requested", "accepted", "denied", "withdrawn", "paused")
CHANGES = {"withdraw": "withdrawn", "pause": "paused", "remove": "denied", "resume": "accepted"}
TITLE_MAX = 60
WHAT_MAX = 160
MIN_MAX = 60          # a part is at most an hour
ORDER_DEFAULT = 5
HISTORY_KEEP = 30
HARD_GRADES = ("confirmed", "found_in_transcript")   # his words, checked by the fleet

# The question filed through the ask ledger. New wording (listed for his yes in the handoff).
ASK_TEXT = "{agent} would like a part in your weekly review: {title}, about {n} minutes. {what} Include it?"
ASK_DID = "Checked the weekly review parts: {title} has no earlier answer from the owner."
ASK_PROPOSES = ("Add {title} to the weekly review after the loops review, about {n} minutes, with "
                "{agent} taking him through it live.")


def one_line(text, n: int) -> str:
    s = " ".join(str(text or "").split())
    return s if len(s) <= n else s[:n - 3].rstrip() + "..."


def fold(text) -> str:
    return " ".join(re.findall(r"[a-z0-9]+", str(text or "").lower()))


def key(agent: str, machine: str, title: str) -> str:
    return f"{fold(agent)}@{fold(machine)}|{fold(title)}"


def check_join(title, what, estimate_min, order=ORDER_DEFAULT) -> tuple:
    """(clean fields, '') or ({}, why) for a request."""
    t = one_line(title, TITLE_MAX).rstrip(".")
    w = one_line(what, WHAT_MAX)
    if not fold(t):
        return {}, "title: a few words naming the part"
    if not fold(w):
        return {}, "what: one line on what the owner gets from it"
    try:
        n = int(round(float(estimate_min)))
    except (TypeError, ValueError):
        return {}, "estimate_min: whole minutes"
    if n < 1 or n > MIN_MAX:
        return {}, f"estimate_min: 1 to {MIN_MAX} minutes"
    try:
        o = int(order)
    except (TypeError, ValueError):
        o = ORDER_DEFAULT
    o = min(9, max(1, o))
    if not w.endswith((".", "!", "?")):
        w += "."
    return {"title": t, "what": w, "estimate_min": n, "order": o}, ""


def ask_fields(agent: str, f: dict) -> dict:
    """The ask_owner arguments for a part: a quick voice ask in three lines."""
    a = {"agent": agent, "title": f["title"], "n": f["estimate_min"], "what": f["what"]}
    return {"ask": ASK_TEXT.format(**a), "did": ASK_DID.format(**a),
            "proposes": ASK_PROPOSES.format(**a), "context": "voice", "shape": "quick"}


def next_id(doc: dict) -> str:
    n = int(doc.get("next") or 1)
    while f"P-{n}" in (doc.get("parts") or {}):
        n += 1
    doc["next"] = n + 1
    return f"P-{n}"


def find_own(doc: dict, k: str):
    """The part with this key (one per agent and title), or None."""
    for p in (doc.get("parts") or {}).values():
        if isinstance(p, dict) and p.get("key") == k:
            return p
    return None


def set_state(p: dict, state: str, now: float, by: str, how: str, words: str = "",
              grade: str = "") -> None:
    p["state"] = state
    p["updated"] = now
    if state in ("accepted", "denied", "paused") and (words or how == "operator"):
        p["decided"] = {"at": now, "day": datetime.fromtimestamp(now).date().isoformat(),
                        "words": words, "by": by, "grade": grade, "how": how}
    row = {"at": now, "state": state, "by": by, "how": how}
    if words:
        row["words"] = words
    p.setdefault("history", []).append(row)
    p["history"] = p["history"][-HISTORY_KEEP:]
    if state != "requested":
        p.pop("why", None)
        p.pop("heard", None)


# ---- His answer. Conservative on purpose: never assume. A clear yes or a clear no decides; a hedge,
# a deferral, a mix of both or anything else leaves the part requested.

_YES = re.compile(r"(?i)\b(?:yes|yeah|yep|yup|sure|okay|ok|absolutely|definitely|of course|go ahead|"
                  r"sounds good|please do|do it|include it|add it|accept\w*|approved?|let'?s do it|"
                  r"why not|that works|love (?:it|that))\b")
_NO = re.compile(r"(?i)\b(?:no|nope|nah|no thanks|don'?t|do not|not interested|skip (?:it|that)|"
                 r"leave it out|deny|denied|decline\w*|reject\w*|pass on (?:it|that)|i'?ll pass|"
                 r"not needed|no need)\b")
_NEGATED = re.compile(r"(?i)\b(?:don'?t|do not|not|never)\s+(?:\w+\s+)?(?:add|include|do|accept|approve)\w*"
                      r"(?:\s+(?:it|that|this))?\b")
_HEDGE = re.compile(r"(?i)\b(?:maybe|later|not now|not yet|not sure|unsure|depends|let me think|"
                    r"ask me|next week|some ?day|perhaps|possibly|hmm+|but|if)\b")


def verdict(words: str) -> str:
    """"yes", "no" or "" (unclear) for his words."""
    w = " ".join(str(words or "").split())
    if not w or _HEDGE.search(w):
        return ""
    plain = _NEGATED.sub(" ", w)   # "don't add it" is no yes
    y, n = bool(_YES.search(plain)), bool(_NO.search(w))
    if y and not n:
        return "yes"
    if n and not y:
        return "no"
    return ""


def decide(part: dict, ask: dict) -> dict:
    """What the ask ledger's record of the part's ask says now: {"state": accepted | denied,
    "words", "grade", "by"} when it decides the part, {"why": ...} when it was answered but does
    not decide it, {} while it waits."""
    if not isinstance(ask, dict):
        return {"why": "its ask is no longer in the ask ledger"}
    st = ask.get("state")
    if st in ("open", None):
        return {}
    ans = ask.get("answer") or {}
    words = str(ans.get("words") or "").strip()
    if st in ("deferred", "someday"):
        return {"why": f"he put the question off ({st})"}
    if st in ("withdrawn", "bounced"):
        return {"why": f"its ask was {st}"}
    if not words:
        return {"why": "his answer came without his words"}
    grade = str(ans.get("grade") or "")
    if grade not in HARD_GRADES:
        return {"why": "the fleet could not confirm his words", "words": words}
    v = verdict(words)
    if not v:
        return {"why": "his answer was not a clear yes or no", "words": words}
    return {"state": "accepted" if v == "yes" else "denied", "words": words, "grade": grade,
            "by": str(ans.get("by") or "")}


def ordered(parts) -> list:
    """Accepted parts in their turn order: order hint, then the day it was accepted."""
    rows = [p for p in parts if isinstance(p, dict) and p.get("state") == "accepted"]
    return sorted(rows, key=lambda p: (int(p.get("order") or ORDER_DEFAULT),
                                       float((p.get("decided") or {}).get("at") or p.get("created") or 0),
                                       str(p.get("id"))))


def public(p: dict) -> dict:
    out = {k: p.get(k) for k in ("id", "agent", "machine", "title", "what", "estimate_min", "order",
                                 "state", "ask_id")}
    d = p.get("decided") or {}
    if d:
        out["decided"] = {k: d.get(k) for k in ("day", "words", "how", "by")}
    if p.get("why"):
        out["why"] = p["why"]
        if p.get("heard"):
            out["heard"] = p["heard"]
    return out


def topic(p: dict) -> str:
    """hand_to's topic for a part: the agent hears it in the live handoff's own brief."""
    return f"your weekly review part: {p.get('title')}, about {p.get('estimate_min')} minutes"


def match(parts, ref: str) -> tuple:
    """(part, candidates) for an id (P-n) or the words of a title or agent ("the finance part")."""
    rows = [p for p in parts if isinstance(p, dict)]
    r = str(ref or "").strip()
    if re.fullmatch(r"(?i)p-\d+", r):
        hit = [p for p in rows if str(p.get("id")).upper() == r.upper()]
        return (hit[0], []) if hit else (None, [])
    stem = lambda w: re.sub(r"(?:ies|es|s)$", "", w) if len(w) > 3 else w  # noqa: E731
    skip = {"the", "a", "an", "my", "his", "part", "parts", "weekly", "review", "that", "this", "one"}
    q = {stem(w) for w in fold(r).split() if w not in skip}
    if not q:
        return None, []
    hits = [p for p in rows
            if q <= {stem(w) for w in fold(f"{p.get('title')} {p.get('agent')}").split()}]
    live = [p for p in hits if p.get("state") not in ("withdrawn",)]
    hits = live or hits
    if len(hits) == 1:
        return hits[0], []
    return None, hits


# ---- Texts for agents and the operator (agent-only words; the operator says what it says to him in
# its own words).

def brief_text(p: dict, owner: str = "the owner") -> str:
    """The fleet note to a part's agent when its turn comes."""
    n = p.get("estimate_min")
    return (f"[weekly review part] Your part \"{p.get('title')}\" ({p.get('id')}) in {owner}'s weekly "
            f"review comes up now, about {n} minutes. The operator is lining it up: {owner} will be "
            "put through to you live by voice (a question handoff). When he arrives, take him through "
            f"it in short spoken sentences and keep to about {n} minutes. When it is done, or he says "
            "\"skip\" or \"next\", say one short closing line and call hand_back(summary=...) with one "
            "or two sentences of what was covered or decided. Start your reply to this note with [quiet].")


def held_lines(held: list) -> list:
    """The summary's lines about requested parts his answer did not settle (unconfirmed or unclear
    words). The operator settles them from the words on record, so he is not asked twice."""
    if not held:
        return []
    lines = ["Parts he already answered that the fleet could not settle (still requested):"]
    for p in held:
        w = one_line(p.get("heard") or "", 160)
        lines.append(f"- {p.get('title')} ({p.get('agent')}@{p.get('machine')}, {p.get('id')}): "
                     f"{p.get('why')}" + (f"; his words: \"{w}\"" if w else ""))
    lines.append(
        "If his words are a clear yes, call weekly_review_part_change(part=<id>, to=\"resume\", "
        "owner_words=<his words>) and run it with the others; if they are a clear no, use "
        "to=\"remove\". Only when they are neither, ask him in one short line.")
    return lines


def operator_lines(parts: list, held: list = None) -> list:
    """The summary's lines about the accepted parts, in order, and how to run them, then any part
    he answered that the fleet could not settle."""
    if not parts:
        return held_lines(held or [])
    lines = ["Parts after the loops review, in order:"]
    for i, p in enumerate(parts, 1):
        lines.append(f"{i}. {p.get('title')} ({p.get('agent')}@{p.get('machine')}, about "
                     f"{p.get('estimate_min')} minutes, {p.get('id')})")
    lines.append(
        "After the summary, run the parts one at a time: call weekly_review_next_part(); offer that "
        "part to him in one short line and end your turn; after his yes call hand_to with the agent, "
        "topic and next_agent it gives you and reason \"offered\" (a question handoff: he comes back to "
        "you when the part is done). When he is back, or he says \"skip\" or \"next\", call "
        "weekly_review_next_part(finished=<part id>, outcome=\"done\" or \"skipped\") for the next one. "
        "A part whose agent cannot be reached is skipped for you and listed: tell him in a few words.")
    return lines + held_lines(held or [])
