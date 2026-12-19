"""asks: the fleet's ledger of every ask on its way to the owner (pure decisions, no I/O).

Rules in memory failed, so the fleet itself keeps the record and
code acts on it. Plan: .agent/handoff/enforced-loops-plan-2026-12-02.md (Job 1 built here).

Flow (fleet.py glue; this file holds the record shape and every decision):
  1. Capture. The UserPromptSubmit hook keeps the owner's own words per session
     (owner-said/<sid>.jsonl on that Mac); the local dump carries the newest as owner_said.
  2. Ledger. One file on the operator host, ~/.agentoperator/fleet/asks.json
     ({"next": n, "asks": {"A-<n>": record}}), plus the append-only asks.jsonl audit log.
     The heartbeat (_asks_pass) imports every ask a session is waiting on the owner with,
     closes an ask when the owner next prompts that session (the same last_human_ts signal
     that clears waiting_on_owner), keeping his words, applies a deferral recognized in his
     words, and turns a repeat of an ask he already answered into a message to the agent
     (with his words) instead of a notice to the operator.
  3. Delivery. Held operator messages that carry ask ids (or a self-clear ref) are checked
     just before they are printed; an answered, deferred or withdrawn one is replaced by one
     "(fleet: dropped ...)" line. Priority 3 and hard blocks are never touched.
  4. The front door (Job 2). ask_owner records an ask an agent checked first (checked,
     verified_at) after gate() finds no answer, deferral or open twin for it, and delivers it
     to the operator; queue() is owner_asks(), the operator's only list of what to raise;
     owner_answered stores his words (by "voice": hard, a reason does not reopen it) and
     tells the agent; hook_text() is the operator's per-turn line (fleet.py operator-next).
     Open hard blocks are mirrored in (source hard_block) so they lead the queue.

Record (see new_record):
  {"id": "A-41", "sid", "agent", "machine", "kind": question|approval|reminder|hard_block,
   "text" (<= TEXT_MAX), "norm", "loop_id", "priority", "source": detected|self_clear|...,
   "checked": [], "evidence": {}, "created", "verified_at", "state": open|answered|deferred|
   someday|withdrawn, "answer": {"words", "at", "by": prompt|relay|app|voice|agent, "grade",
   "where"} | None, "deferred_until", "ref": {}, "told_operator", "reverify_sent", ...}

An answer by prompt is soft: the agent may ask again with a reason (reask_reason), and that
ask goes through. Every close and every drop is logged with its reason, so a wrong one is
visible and reversible.
"""

from __future__ import annotations

import datetime as _dt
import re

TEXT_MAX = 300
# "bounced" (GTD pass 2, Dec 8): the clarify filter or the operator sent it back to its agent
# before it reached the owner. Kept in the ledger so the question is never lost; never queued.
STATES = ("open", "answered", "deferred", "someday", "withdrawn", "bounced")
CLOSED = ("answered", "deferred", "someday", "withdrawn")
SOFT_BY = ("prompt", "relay")  # answers an agent may re-open by asking again with a reason
DEFAULTS = {
    "mode": "on",          # on | log (record and log, never drop or hold back) | off
    "fresh_min": 30.0,     # an ask is fresh this long after it was verified
    "keep_days": 14.0,     # closed asks are matched for duplicates this long, then archived
    "defer_cap_days": 3.0,  # a deferral read from his words, without an explicit date
    "min_words": 4,        # both asks need this many distinctive words to count as duplicates
    "overlap": 0.6,        # same session: word overlap that makes two asks the same
    "cross_overlap": 0.8,  # other sessions: only noted as similar, never refused
    "said_keep_h": 48.0,   # owner-said rows kept this long
    "said_max": 200,       # and at most this many per session
    "withdraw_after_s": 120.0,  # a detected ask no longer waited on this long is withdrawn
    "auto_loops": "off",    # on | log | off: an unanswered ask becomes a loop in its agent's file.
                            # Off until the owner says yes: "on" writes into other agents' OPEN_LOOPS.md
                            # (the fleet standard says only an agent adds its own loops); "log" only
                            # logs would_add_loop rows (2026-12-06 merge safety review)
    "stop_gate": "log",     # on | log | off: the turn-end gate (fleet.py _stop_gate, A22); log
                            # first for 48 hours, as the approved plan says, then "on"
    "marker_gate": "log",   # on | log | off (log until a live phone check, Dec 7): a reply in a turn he started with no first-line kind
                            # marker is refused once (fleet.py _marker_gate, replymark.py, Dec 7)
    "loop_after_min": 120.0,  # unanswered this long (the seen-heard design's two hours)
    "loop_retry_h": 6.0,    # a failed loop write is tried again after this
}
MODES = ("on", "log", "off")

STOP = frozenset("""a an the and or but if then so to of in on at by for with from into onto
about as is are was were be been being am do does did done doing have has had having i me my
we us our you your he him his she her it its they them their this that these those there here
what which who whom whose when where why how can could should would will shall may might must
not no yes ok okay please just also too very really now still yet want wants like need needs
let lets get got go going make made some any all one ones up out over again more most than
via per each only own same other such both few""".split())

_REASK = re.compile(r"(?i)\bre-?ask(?:ing|ed)?\b|\basking (?:this |it |you )?again\b|"
                    r"\bre-?open(?:ing)?\b")

# Deferral words in his reply (plan, section b.4). A decision word in the same message wins.
_DEFER = re.compile(r"(?i)\b(?:later|not now|not yet|tomorrow|tonight|next week|"
                    r"after (?:the|my) \w+|hold (?:off|on)|park (?:it|that|this)|defer\w*|"
                    r"remind me|let'?s (?:save|wait))\b")
_SOMEDAY = re.compile(r"(?i)\b(?:someday|some day|no rush|whenever)\b")
_DECIDE = re.compile(r"(?i)\b(?:yes|no|go ahead|do it|send it|approve\w*|don'?t)\b")
_ISO = re.compile(r"\b(20\d\d)-(\d\d)-(\d\d)\b")
_DAYS = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")


def cfg(raw) -> dict:
    """fleet/config.json "asks" over DEFAULTS; garbage keeps the default."""
    raw = raw if isinstance(raw, dict) else {}
    out = dict(DEFAULTS)
    for k, d in DEFAULTS.items():
        v = raw.get(k, d)
        if isinstance(d, str):
            out[k] = v if v in MODES else d
        else:
            try:
                out[k] = type(d)(v) if float(v) > 0 else d
            except (TypeError, ValueError):
                out[k] = d
    return out


def one_line(text, n: int = TEXT_MAX) -> str:
    s = " ".join(str(text or "").split())
    return s if len(s) <= n else s[:n - 3].rstrip() + "..."


def norm(text: str) -> str:
    """The ask as lowercase words, minus what churns without changing the ask: an age
    ("(5m)", "3 hours"), a truncation "...", punctuation and spacing. Must equal
    fleet._ask_norm (pinned by a test)."""
    t = re.sub(r"\(\s*\d+\s*[a-z]{0,7}\s*\)", " ", str(text or "").lower())
    t = re.sub(r"\b\d+\s*(?:s|m|h|mins?|minutes?|hrs?|hours?)\b", " ", t)
    return " ".join(re.findall(r"[a-z0-9$]+", t.replace("...", " ")))


def words(text: str) -> set:
    """Distinctive words: stop words out, and words under 3 letters unless they hold a digit."""
    return {w for w in norm(text).split()
            if w not in STOP and (len(w) >= 3 or re.search(r"[0-9$]", w))}


def overlap(a: set, b: set) -> float:
    """Overlap coefficient: shared words over the smaller set (0 when either is empty)."""
    if not a or not b:
        return 0.0
    return len(a & b) / min(len(a), len(b))


def same(a: str, b: str, threshold: float = 0.6) -> bool:
    """The same ask reworded or re-truncated (identity, never a refusal): one normalized
    text a prefix of the other, or a word overlap of at least threshold (the rule
    _same_ask / _new_ask run in production)."""
    na, nb = norm(a), norm(b)
    if not na or not nb:
        return False
    if na.startswith(nb) or nb.startswith(na):
        return True
    return overlap(set(na.split()), set(nb.split())) >= threshold


def match(a: dict, b: dict, c: dict = None) -> str:
    """"duplicate" when b repeats a (same session or same loop, both with at least min_words
    distinctive words, prefix or overlap >= overlap), "similar" across sessions at
    cross_overlap (a note only, never a refusal), else ""."""
    c = c or DEFAULTS
    wa, wb = words(a.get("text")), words(b.get("text"))
    if len(wa) < c["min_words"] or len(wb) < c["min_words"]:
        return ""
    same_place = ((a.get("sid") and a.get("sid") == b.get("sid"))
                  or (a.get("loop_id") and a.get("loop_id") == b.get("loop_id")
                      and a.get("agent") == b.get("agent"))
                  or same_persona(a, b))
    na, nb = norm(a.get("text")), norm(b.get("text"))
    ov = overlap(wa, wb)
    if same_place and (na.startswith(nb) or nb.startswith(na) or ov >= c["overlap"]):
        return "duplicate"
    if not same_place and ov >= c["cross_overlap"]:
        return "similar"
    return ""


def same_persona(a: dict, b: dict) -> bool:
    """Both asks come from the same fleet persona on the same Mac (persona: true on both), so
    a session id changed by /clear still counts as the same place."""
    return bool(a.get("persona") and b.get("persona") and a.get("agent")
                and str(a.get("agent")).casefold() == str(b.get("agent") or "").casefold()
                and str(a.get("machine") or "").casefold() == str(b.get("machine") or "").casefold())


# Claude Code's own status notices arrive as a Notification, which leaves the session
# needs_attention with the notice as its summary, so they read as "needs you". Not asks
# (live 2026-12-02: "Claude Code login successful" was recorded as A-4).
_STATUS_NOTICE = re.compile(
    r"(?i)^(?:claude(?:\s+code)?\s+)?(?:log\s*-?\s*in|sign\s*-?\s*in|auth(?:entication)?)\s+"
    r"(?:was\s+|is\s+)?(?:successful(?:ly)?|succeeded|complete(?:d)?|ok)[.!]?$")


def status_notice(text) -> bool:
    """True for a status notice that is no question at all (login successful)."""
    t = one_line(text, 400)
    return bool(t) and "?" not in t and bool(_STATUS_NOTICE.match(t))


# Only real questions become asks (2026-12-07). Of the 13 asks the fleet detected in the night's
# Lightning round, 5 were statements
# each turned into an "Unanswered" loop read to him.
# So a
# DETECTED ask must hold a sentence of the agent's own that ends in a question mark: words in
# quotes are someone else's and do not count. A text cut short ("...", or no closing stop) may have
# lost its question mark: it counts when the sentence it was cut in opens like a question ("Do you want
# ...", "Which ...") or asks "do you", "should I" and the like. Asks sent with ask_owner are never
# judged by this (the agent checked and meant them). Cases: tests/test_asks.py, the night's 13.
_QUOTED = re.compile(r"\"[^\"\n]*\"|“[^”\n]*”")
_QMARK = re.compile(r"\?(?!\w)")
_LEAD_MARK = re.compile(r"^\s*\[[^\]\n]{1,30}\]\s*")  # a reply-kind marker ("[needs you]")
_CUT = ("...", "…")
_OPENS_ASKING = re.compile(
    r"(?i)^\W*(?:who|whom|whose|what|which|when|where|why|how|do|does|did|can|could|should|"
    r"shall|may|might|will|would|is|are|was|were|am|have|has|had|want)\b")
_ASKS_INSIDE = re.compile(
    r"(?i)\b(?:do|does|did|can|could|should|shall|may|will|would|have|had)\s+(?:you|i|we)\b|"
    r"\bwant me to\b")


def a_question(text) -> bool:
    """True when text holds a question of its own to the owner (see above)."""
    t = _LEAD_MARK.sub("", one_line(text, 1000))
    if _QMARK.search(_QUOTED.sub(" ", t)):
        return True
    if t.endswith(_CUT) or t.rstrip("\"'”’)]")[-1:] not in (".", "!", "?"):  # cut short
        cut_in = re.split(r"[.!?:;]\s+", t.rstrip(".… "))[-1]
        return bool(_OPENS_ASKING.search(cut_in) or _ASKS_INSIDE.search(cut_in))
    return False


def not_an_ask(text) -> bool:
    """True when a DETECTED ask is no question to the owner: a status notice (login
    successful), or no sentence of its own that asks him something (a_question). Empty text is
    unknown (False). Never applied to an ask sent with ask_owner (status_notice only)."""
    t = one_line(text, 400)
    return bool(t) and (status_notice(t) or not a_question(t))


_NOTHING = {"", "-", "none", "nothing", "n/a", "na", "no", "nope", "not yet", "nothing yet"}


def checked_list(checked) -> list:
    """What an agent says it checked, as a list of short entries: a list as given, a text
    split on ';' and line breaks. Entries that say nothing ("none", "n/a") are dropped, so
    an empty result means nothing was checked. At most 12 entries of 200 characters."""
    if isinstance(checked, (list, tuple)):
        items = [str(x) for x in checked]
    else:
        items = re.split(r"[;\n]+", str(checked or ""))
    out = []
    for x in items:
        s = one_line(x, 200).strip(" .,")
        if s and s.casefold() not in _NOTHING:
            out.append(s)
    return out[:12]


FLEET_VERIFIED = ("hard_block", "self_clear")  # sources whose ask the fleet itself verified


def is_hard(rec: dict) -> bool:
    """A hard block, or an ask sent at priority 3: listed first, never refused."""
    try:
        pri = int(rec.get("priority") or 1)
    except (TypeError, ValueError):
        pri = 1
    return rec.get("kind") == "hard_block" or pri >= 3


def queue(ledger: dict, now: float, c: dict = None) -> list:
    """What may be raised with the owner now (owner_asks): open asks that are checked (by the
    asking agent, or verified by the fleet itself), fresh, not deferred, not of a muted session
    ("muted": its project leader has it, or it stays quietly on its row; F-178, mute.py), and not a duplicate
    of another such ask (the older one stays). Hard blocks and priority 3 first, then higher
    priority, then oldest."""
    c = c or DEFAULTS
    rows = [r for r in ((ledger or {}).get("asks") or {}).values()
            if isinstance(r, dict) and ready(r, now, c) and not r.get("muted")
            and (r.get("checked") or r.get("source") in FLEET_VERIFIED)]
    rows.sort(key=lambda r: float(r.get("created") or 0))
    kept = []
    for r in rows:
        if any((k.get("sid") == r.get("sid") and same(k.get("text"), r.get("text"), c["overlap"]))
               or match(k, r, c) == "duplicate" for k in kept):
            continue
        kept.append(r)

    def pri(r):
        try:
            return int(r.get("priority") or 1)
        except (TypeError, ValueError):
            return 1
    kept.sort(key=lambda r: (not is_hard(r), -pri(r), float(r.get("created") or 0)))
    return kept


def age(seconds: float) -> str:
    m = max(0, int(seconds // 60))
    if m < 1:
        return "just now"
    if m < 60:
        return f"{m} minute{'s' if m != 1 else ''} ago"
    h = m // 60
    return f"{h} hour{'s' if h != 1 else ''} ago"


def verified_text(rec: dict, now: float) -> str:
    """How the fleet knows this ask is current, in plain words."""
    src = rec.get("source")
    at = float(rec.get("verified_at") or 0)
    if src == "hard_block":
        return f"the fleet: the hard block is still open (seen {age(now - at)})"
    if src == "self_clear":
        return "the fleet: the clear request is still waiting in the app"
    return f"checked by {rec.get('agent') or 'the asking agent'} {age(now - at)}"


def public(rec: dict, now: float) -> dict:
    """One owner_asks() row."""
    out = {"id": rec.get("id"), "agent": rec.get("agent") or "", "machine": rec.get("machine") or "",
           "kind": rec.get("kind") or "question", "ask": rec.get("text") or "",
           "checked": list(rec.get("checked") or []),
           "since": ampm(float(rec.get("created") or now)),
           "waiting": age(now - float(rec.get("created") or now)).replace(" ago", ""),
           "verified": verified_text(rec, now), "priority": rec.get("priority") or 1}
    if is_hard(rec):
        out["hard_block"] = rec.get("kind") == "hard_block"
        out["urgent"] = True
    for k in ("loop_id", "reopened_from", "similar", "context", "shape", "did", "proposes",
              "unclarified"):
        if rec.get(k):
            out[k] = rec[k]
    return out


def hook_text(rows: list, now: float) -> str:
    """The operator's per-turn line (operator-next) for the queue; '' when nothing waits. Since
    Dec 17 (L-299) the operator never carries another agent's ask to him: each ask reaches him
    from its own agent in his line, so the line only says what waits and what to chase."""
    if not rows:
        return ""
    n = len(rows)
    who = []
    for r in rows:
        a = str(r.get("agent") or "an agent")
        if a not in who:
            who.append(a)
    names = ", ".join(who[:6]) + (f" and {len(who) - 6} more" if len(who) > 6 else "")
    return (f"[operator queue] {n} ask{'s' if n != 1 else ''} wait{'s' if n == 1 else ''} on the "
            f"owner, from {names}. " + RELAY_RULE_LINE)


# The operator's role (the owner, Dec 17, 6:10 PM, L-299): it never carries another agent's
# question or need to him; the agent asks him itself, so it is in his line under its own name.
RELAY_RULE_LINE = ("Each reaches him from its own agent in his line: never raise, repeat or "
                   "summarise another agent's ask to him, and never end your reply with one. If he "
                   "asks what waits, name who. Chase only what is stuck (a dead or deaf session, an "
                   "ask long unanswered, a dialog waiting on a Mac).")
POKE_SENDER = "operator"


def relay_of(text: str, ledger: dict, op_sid: str = "", c: dict = None):
    """The open ask of another session that text repeats (the operator about to ask the owner
    what another agent already asks him), or None. Matched like a cross-session repeat
    (same(): prefix, or word overlap of at least cross_overlap). op_sid: the operator's own
    session, whose own asks never count as a relay."""
    c = c or DEFAULTS
    for r in sorted(((ledger or {}).get("asks") or {}).values(),
                    key=lambda r: -float(r.get("created") or 0)):
        if not isinstance(r, dict) or r.get("state") != "open":
            continue
        if op_sid and r.get("sid") == op_sid:
            continue
        if same(r.get("text"), text, c.get("cross_overlap", 0.8)):
            return r
    return None


def relay_refusal(r: dict) -> dict:
    """ask_owner's refusal of the operator's relay of r (another agent's open ask)."""
    a = r.get("agent") or "its agent"
    return {"ok": False, "refused": "relay",
            "why": (f"{a} already asks him this ({r.get('id')}): it reaches him from {a} in his "
                    f"line, so you do not carry it. If {a} is stuck (dead or deaf session, long "
                    "unanswered), chase it; the operator's own asks are for its own content only."),
            "earlier": {"id": r.get("id"), "agent": a, "ask": r.get("text") or ""}}


def poke_text(about: str) -> str:
    """The operator's poke to an agent that needs the owner: ask him yourself (L-299)."""
    about = one_line(about, 300)
    return ("[operator: ask the owner yourself] The owner needs to hear this from you, not from "
            f"the operator: {about} Check your records first; if it still needs him, put it to "
            "him yourself with ask_owner (blocked_on_owner when your work is fully stopped), in "
            "your own words, so it reaches him in his line under your name. The operator no "
            "longer carries it to him. If it is settled already, close it and reply in one line.")


def prior(rec: dict) -> dict:
    """The earlier ask a refusal points to, with the owner's stored words and when."""
    ans = rec.get("answer") or {}
    out = {"id": rec.get("id"), "ask": rec.get("text") or "", "state": rec.get("state")}
    if ans:
        out.update(his_words=ans.get("words") or "", at=ampm(ans["at"]) if ans.get("at") else "",
                   where=ans.get("where") or "",
                   recorded="from his own words" if ans.get("by") == "voice"
                   else "from his reply in that session" if ans.get("by") == "prompt"
                   else "by the app" if ans.get("by") == "app" else "without his exact words")
    if rec.get("deferred_until"):
        out["until"] = ampm(rec["deferred_until"])
    cond = (rec.get("deferral") or {}).get("condition")
    if cond:
        out["until"] = cond
    return out


def reask_reason(text: str) -> str:
    """The ask itself when it says it asks again ("Re-asking because ..."), else ''."""
    return one_line(text) if _REASK.search(str(text or "")) else ""


def next_id(ledger: dict) -> str:
    """The next A-<n> id; ids are never reused (the counter outlives archived records)."""
    n = 1
    try:
        n = max(1, int(ledger.get("next") or 1))
    except (TypeError, ValueError):
        pass
    taken = ledger.get("asks") or {}
    while f"A-{n}" in taken:
        n += 1
    ledger["next"] = n + 1
    return f"A-{n}"


def new_record(rid: str, sid: str, text: str, now: float, **kw) -> dict:
    """One ledger record in the plan's shape; unknown keyword fields are kept."""
    t = one_line(text)
    rec = {"id": rid, "sid": str(sid or ""), "agent": "", "machine": "", "kind": "question",
           "text": t, "norm": norm(t), "loop_id": "", "priority": 1, "source": "detected",
           "checked": [], "evidence": {}, "created": float(now), "verified_at": None,
           "state": "open", "answer": None, "deferred_until": None, "ref": {},
           "told_operator": None, "reverify_sent": None}
    rec.update(kw)
    return rec


def _at(day: _dt.date, hour: int) -> float:
    return _dt.datetime(day.year, day.month, day.day, hour).timestamp()


def when(said: str, now: float) -> tuple:
    """(until, iso) for the time words in said: an ISO date wins (9 AM that day, iso True);
    then a weekday (the next one, 9 AM); tonight 8 PM; next week next Monday 9 AM; else
    tomorrow 9 AM. Always a time; one already past becomes an hour from now."""
    t = " ".join(str(said or "").split())
    low = t.lower()
    here = _dt.datetime.fromtimestamp(now)
    today = here.date()
    iso = _ISO.search(t)
    until, explicit = None, False
    if iso:
        try:
            until, explicit = _at(_dt.date(*map(int, iso.groups())), 9), True
        except ValueError:
            until = None
    if until is None:
        day = next((i for i, n in enumerate(_DAYS) if re.search(rf"\b{n}\b", low)), None)
        if day is not None:
            ahead = (day - today.weekday()) % 7 or 7
            until = _at(today + _dt.timedelta(days=ahead), 9)
        elif "tonight" in low:
            until = _at(today, 20) if here.hour < 20 else now + 2 * 3600
        elif "next week" in low:
            until = _at(today + _dt.timedelta(days=7 - today.weekday()), 9)
        else:
            until = _at(today + _dt.timedelta(days=1), 9)
    return (until if until > now else now + 3600), explicit


def deferral(said: str, now: float, c: dict = None) -> dict:
    """A deferral read from the owner's words, or {} when they decide or say nothing of time.
    {"state": "deferred"|"someday", "until": ts|None, "explicit": bool, "why": the words that
    matched}. until: see when(). Without an ISO date it is capped at defer_cap_days, so a
    misread cannot bury an ask for long."""
    c = c or DEFAULTS
    t = " ".join(str(said or "").split())
    if not t:
        return {}
    some = _SOMEDAY.search(t)
    d = _DEFER.search(t)
    if not (some or d):
        return {}
    if _DECIDE.search(re.sub(r"(?i)\bno rush\b", " ", t)):
        return {}
    if some and not d:
        return {"state": "someday", "until": None, "explicit": False, "why": some.group(0)}
    exact = _explicit(t, now)
    if exact:  # a weekday, a date or a clock time he named: honoured as given (fleet clock, Dec 8)
        return {"state": "deferred", "until": exact["at"], "explicit": True, "why": d.group(0)}
    until, explicit = when(t, now)
    if not explicit:
        until = min(until, now + c["defer_cap_days"] * 86400)
    return {"state": "deferred", "until": until, "explicit": explicit, "why": d.group(0)}


def _whenparse():
    import os
    import sys
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    import whenparse
    return whenparse


def _explicit(said: str, now: float):
    """The one explicit time in his words (whenparse.explicit_in: a weekday, a date or a clock
    time), else None. The cap of defer_cap_days stays for vague words ("later", "next week")."""
    try:
        return _whenparse().explicit_in(said, now)
    except Exception:  # noqa: BLE001  the old reading stays
        return None


# Concrete time words in an until the operator gives: when the fleet cannot read them it refuses
# (never a guess); words with none of these are a condition ("after the board arrives") or vague.
_CONCRETE = re.compile(r"(?i)\d|\b(?:today|tonight|tomorrow|noon|midnight|next week|monday|tuesday|"
                       r"wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|"
                       r"fri|sat|sun|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|june?|july?|"
                       r"aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b")


class UntilRefused(ValueError):
    """An until with time words the fleet cannot read without a guess: .why and .examples."""

    def __init__(self, why: str, examples=()):
        super().__init__(why)
        self.why, self.examples = why, list(examples)


_TIME_WORDS = re.compile(r"(?i)\b(?:tonight|tomorrow|next week|later|monday|tuesday|wednesday|"
                         r"thursday|friday|saturday|sunday)\b")


def defer_until(until: str, words: str, now: float, c: dict = None) -> tuple:
    """(ts | None, condition, explicit) for a deferral the operator records (owner_answered).
    until (the fleet clock, Dec 8): read by whenparse.resolve, the one reader every tool uses
    ("tomorrow 3 PM", "Friday", "Dec 12 9:30 AM", "in 2 hours"; a date alone is 9 AM), that exact
    time, explicit. Concrete time words it cannot read without a guess raise UntilRefused (the
    operator asks him). Vague words only ("later"): read as before (when()), capped at
    defer_cap_days. No time words at all (a condition, "after the board arrives"): no date, the
    condition kept. No until: an explicit time in his words is honoured as given
    (whenparse.explicit_in); otherwise read from them (when()), capped at defer_cap_days."""
    c = c or DEFAULTS
    u = one_line(until, 200)
    if u:
        try:
            r = _whenparse().resolve(u, now)
        except Exception:  # noqa: BLE001  the old reading stays
            r = None
        if r and r.get("ok"):
            return r["at"], "", True
        if _CONCRETE.search(u):
            if r is not None:
                raise UntilRefused(r.get("why") or "the time could not be read", r.get("examples") or ())
            return when(u, now)[0], "", True
        if _TIME_WORDS.search(u):  # "later" and such: vague, so capped like his words
            return min(when(u, now)[0], now + c["defer_cap_days"] * 86400), "", False
        return None, u, True
    exact = _explicit(words, now)
    if exact:
        return exact["at"], "", True
    ts, iso = when(words, now)
    return (ts if iso else min(ts, now + c["defer_cap_days"] * 86400)), "", iso


def since_of(rec: dict) -> float:
    """From when an owner prompt counts as answering this ask: its creation, or when it was
    re-opened (a deferral that ended, a re-ask)."""
    return max(float(rec.get("created") or 0), float(rec.get("reopened") or 0))


# Only his answer closes an ask (Dec 10, 2026, 2:45 PM). The Surveyor's A-387 ("should the older
# one still play?") was closed as answered by his next message in that session,
# a question back about something else; the
# agent's repeat of the question was then refused as "already answered". The same standard as
# the loops' answered hold (loopfeed.holds_as_answer, the same day): a message answers an open ask
# only when it has words, is not a question back (it ends in a question mark, or it asks for
# context, with or without the mark: loopfeed.asked_back, the same list), and plausibly addresses
# the ask: a short reply (DIRECT_WORDS words or fewer: "yes", "skip it", "keep both") does; a
# longer one does when it opens with a decision or a deferral, or shares a distinctive word with
# the ask; a longer one that does neither (a new topic, a feedback note) does not. A message that
# does not answer leaves the ask open (on his number); his next one is judged the same way.
DIRECT_WORDS = 12
_QBACK_TAIL = re.compile("[\\s\"'”’»)\\]]+$")
CONTEXT_ASK_WORDS = 14  # as loopfeed.CONTEXT_ASK_WORDS
_CONTEXT_ASK = re.compile(  # as loopfeed._CONTEXT_ASK (and voice/web/loopround.js)
    r"(?i)(\bmore context\b|\bwhat (?:are|were) you (?:referring|talking) (?:to|about)\b|"
    r"\bwhat do you mean\b|\bwhat is this about\b|\bwhat's this about\b|"
    r"\bi don'?t (?:know|understand) what you(?:'re| are) (?:asking|talking about|referring to)\b|"
    r"\bremind me what\b|\bwhich one do you mean\b)")
_OPENS_ANSWER = re.compile(
    r"(?i)^\W*(?:yes|yeah|yep|yup|no|nope|nah|sure|ok(?:ay)?|go ahead|do it|send it|skip|keep|drop|"
    r"approve\w*|don'?t|definitely|absolutely|agreed|correct|right|fine|sounds good|"
    r"i'?d (?:say|go|rather|prefer)|i prefer|both|neither|either|option \w+|the first|the second)\b")


def asked_back(text) -> bool:
    """His words are a question back, never his answer (loopfeed.asked_back, the one rule): they
    end with a question mark (quotes, brackets and spaces aside), or they ask for context."""
    t = _QBACK_TAIL.sub("", str(text or ""))
    if t.endswith("?") or t.endswith("？"):
        return True
    t1 = " ".join(t.split())
    return bool(t1) and len(t1.split()) <= CONTEXT_ASK_WORDS and bool(_CONTEXT_ASK.search(t1))


def answers_ask(ask_text, said) -> bool:
    """True when his message `said` can be his answer to the ask `ask_text` (see above)."""
    t = " ".join(str(said or "").split())
    if not t or asked_back(t):
        return False
    if len(t.split()) <= DIRECT_WORDS:
        return True
    head = " ".join(t.split()[:8])  # "not now", "later": a deferral opens the message
    if _OPENS_ANSWER.search(t) or _DEFER.search(head) or _SOMEDAY.search(head):
        return True
    return bool(words(ask_text) & words(t))


def _rows_after(said: list, start: float) -> list:
    return sorted((r for r in (said or []) if isinstance(r, dict)
                   and float(r.get("ts") or 0) > start and str(r.get("text") or "").strip()),
                  key=lambda r: float(r.get("ts") or 0))


def not_answered_by(rec: dict, said: list) -> dict | None:
    """His newest message after the ask when none of his messages since it answers it (the
    caller logs it once, "not_an_answer"); None when one answers, or he wrote nothing."""
    rows = _rows_after(said, since_of(rec))
    if not rows or any(answers_ask(rec.get("text"), r.get("text")) for r in rows):
        return None
    return rows[-1]


def close_by_prompt(rec: dict, last_human_ts, said: list, where: str, now: float,
                    c: dict = None) -> dict:
    """The update that closes an open ask because the owner prompted its session after it
    was asked (last_human_ts, the signal that clears waiting_on_owner), or {}. His words are
    the first owner-said row at or after the ask that answers it (answers_ask, by "prompt");
    when he wrote since but none of it answers (a question back, a new topic), it stays open;
    with no words at all (his words came as a relayed message, or text another agent typed)
    the answer is kept without words (by "relay"). Words that defer it make it deferred or
    someday instead of answered."""
    if rec.get("state") != "open":
        return {}
    try:
        human = float(last_human_ts or 0)
    except (TypeError, ValueError):
        return {}
    start = since_of(rec)
    if human <= start:
        return {}
    rows = _rows_after(said, start)
    if rows:
        rows = [r for r in rows if answers_ask(rec.get("text"), r.get("text"))]
        if not rows:
            return {}  # he wrote since, and none of it answers: still open
    first = rows[0] if rows else None
    at = float(first["ts"]) if first else human
    text = str(first["text"]) if first else ""
    answer = {"words": text[:1000], "at": at, "by": "prompt" if first else "relay",
              "grade": "found_in_transcript" if first else "", "where": where or ""}
    d = deferral(text, now, c) if text else {}
    if d:
        return {"state": d["state"], "answer": answer, "deferred_until": d["until"],
                "deferral": {"why": d["why"], "explicit": d["explicit"]}, "closed": now}
    return {"state": "answered", "answer": answer, "closed": now}


def expire(rec: dict, now: float) -> bool:
    """True when a deferred ask's time has come: the caller re-opens it, unverified."""
    return rec.get("state") == "deferred" and bool(rec.get("deferred_until")) \
        and float(rec["deferred_until"]) <= now


def ready(ask: dict, now: float, c: dict = None) -> bool:
    """Open, verified within fresh_min, and not deferred: an ask that may reach the owner now
    (Job 2's owner_asks() queue; Job 1 records verified_at only for asks an agent registers)."""
    c = c or DEFAULTS
    if ask.get("state") != "open" or not ask.get("verified_at"):
        return False
    if ask.get("deferred_until") and float(ask["deferred_until"]) > now:
        return False
    return now - float(ask["verified_at"]) <= c["fresh_min"] * 60


def gate(new: dict, ledger: dict, now: float, c: dict = None) -> tuple:
    """(verdict, reason, match) for an ask about to enter the ledger:
      "open"      it is an ask already open in the same session (match: that record);
      "answered" / "deferred" / "someday"
                  it repeats an ask of the same session or loop that the owner answered or
                  put off within keep_days (reason quotes his words, time and where);
      "reopen"    such a repeat, but it says why it asks again and the earlier answer is soft;
      "new"       none of these.
    Cross-session matches only add a note to the reason, never a refusal."""
    c = c or DEFAULTS
    asks = (ledger or {}).get("asks") or {}
    created = float(new.get("created") or now)
    for r in sorted(asks.values(), key=lambda r: -float(r.get("created") or 0)):
        if r.get("state") == "open" and r.get("sid") == new.get("sid") \
                and same(r.get("text"), new.get("text"), c["overlap"]):
            return "open", "", r
    best, note = None, ""
    for r in sorted(asks.values(), key=lambda r: -float(r.get("closed") or r.get("created") or 0)):
        if r.get("state") not in ("answered", "deferred", "someday") or not r.get("answer"):
            continue
        at = float((r.get("answer") or {}).get("at") or 0)
        if at > created or now - at > c["keep_days"] * 86400:
            continue  # answered after this ask was made, or too long ago to count
        m = match(r, new, c)
        if m == "duplicate":
            best = r
            break
        if m == "similar" and not note:
            note = f" ({r.get('agent') or 'another session'} asked something similar, {r.get('id')})"
    if not best:
        return "new", note.strip(), None
    soft = (best.get("answer") or {}).get("by") in SOFT_BY
    if soft and new.get("reopen_reason"):
        return "reopen", f"re-asked with a reason: {one_line(new['reopen_reason'], 200)}", best
    return best["state"], answered_text(best), best


def ampm(ts: float) -> str:
    """Local time, 12-hour with AM/PM: "Dec 2, 3:12 PM"."""
    t = _dt.datetime.fromtimestamp(float(ts))
    return f"{t.strftime('%b')} {t.day}, {t.hour % 12 or 12}:{t.minute:02d} {'AM' if t.hour < 12 else 'PM'}"


def _words_quote(ans: dict) -> str:
    w = one_line((ans or {}).get("words") or "", 240)
    return f": '{w}'" if w else " (his words came through a relayed message, not captured)"


def answered_text(rec: dict) -> str:
    """'already answered by the owner at Dec 2, 3:12 PM in sketch2cnc: '<words>'' and the
    deferral, for refusals and dropped notes."""
    ans = rec.get("answer") or {}
    where = f" in {ans['where']}" if ans.get("where") else ""
    when = ampm(ans["at"]) if ans.get("at") else "an earlier time"
    st = rec.get("state")
    if st == "deferred":
        until = (ampm(rec["deferred_until"]) if rec.get("deferred_until")
                 else (rec.get("deferral") or {}).get("condition") or "later")
        return f"put off by the owner until {until} (at {when}{where}{_words_quote(ans)})"
    if st == "someday":
        return f"put off by the owner with no date (at {when}{where}{_words_quote(ans)})"
    return f"already answered by the owner at {when}{where}{_words_quote(ans)}"


def dead_reason(rec: dict) -> str:
    """Why a held message about this ask should not reach the operator now, or '' when the
    ask is still open (or unknown)."""
    st = rec.get("state") if isinstance(rec, dict) else None
    if st in ("answered", "deferred", "someday"):
        return answered_text(rec)
    if st == "withdrawn":
        return f"no longer asked ({one_line(rec.get('why') or 'withdrawn', 200)})"
    if st == "bounced":
        b = rec.get("bounced") or {}
        return (f"sent back to {rec.get('agent') or 'its agent'} before it reached the owner "
                f"({b.get('kind') or 'not ready'}: {one_line(b.get('reason') or '', 160)})")
    return ""


def dropped_note(rid: str, reason: str) -> str:
    """The one line a dropped held message becomes."""
    return f"(fleet: dropped {rid}, {reason})"


# Unanswered asks become needs-him loops (A19, 2026-12-06).
# An ask he has not answered
# (still open, or withdrawn only because its agent stopped waiting) for loop_after_min, with no
# loop of its own, is written into its agent's OPEN_LOOPS.md (Waits on: the owner, Question:
# the ask), so it lives where every loop tool and the Lightning round already look.
def unanswered(rec: dict) -> bool:
    """He never answered it: open, or withdrawn only because its agent stopped waiting (not a
    repeat, not answered, not put off)."""
    if rec.get("answer"):
        return False
    st = rec.get("state")
    return st == "open" or (st == "withdrawn" and bool(rec.get("wait_ended"))
                            and not rec.get("dup_of"))


def needs_loop(rec: dict, now: float, c: dict = None) -> bool:
    """This ask should become a loop now (see above): a question or approval from an agent
    (detected at its turn end or sent with ask_owner), unanswered loop_after_min, with no loop
    yet, at least min_words distinctive words (a bare is not a loop), and
    not tried in the last loop_retry_h."""
    c = c or DEFAULTS
    if c.get("auto_loops", "off") == "off" or not isinstance(rec, dict):
        return False
    if rec.get("loop_id") or rec.get("auto_loop") or rec.get("kind") == "hard_block" \
            or (rec.get("ref") or {}).get("self_clear") \
            or rec.get("source") not in ("detected", "ask_owner"):
        return False
    text = rec.get("text")
    if not unanswered(rec) or len(words(text)) < c["min_words"] \
            or (not_an_ask(text) if rec.get("source") == "detected" else status_notice(text)):
        return False  # a detected statement never becomes a loop; ask_owner asks are its own
    if now - float(rec.get("created") or now) < c["loop_after_min"] * 60:
        return False
    return now - float(rec.get("auto_loop_tried") or 0) >= c["loop_retry_h"] * 3600


def loop_title(text: str) -> str:
    """'Unanswered: <the ask, at most 70 characters>'."""
    return "Unanswered: " + one_line(text, 70)


# The GTD fields an ask may carry (pass 1a, Dec 8; spec: "ask_owner gains matching context,
# estimate_min and shape fields so an ask and its loop agree"; important too). All optional: no
# ask is refused for lacking one (that is the clarify filter, a later pass). Stored on the record
# as these keys, plus estimate_source ("agent", "loop_times: <scope>" or "none").
ASK_GTD = ("context", "estimate_min", "shape", "important")


def gtd_values(context="", estimate_min=None, shape="", important="") -> tuple:
    """({key: value} of the GTD fields given, cleaned; unknown words kept as written, as the
    loop parser keeps them), [notes: one per value the fleet does not know])."""
    import loops as _L  # fleet/loops.py: the one reading of each value
    out, notes = {}, []
    for k, v, fn, what in (("context", context, _L.context_value,
                            _L.contexts_say() + " (or agenda: <person>)"),
                           ("shape", shape, _L.shape_value, "quick or conversation"),
                           ("important", important, _L.important_value, "high, normal or low")):
        raw = one_line(v, 80)
        if not raw:
            continue
        val, ok = fn(raw)
        out[k] = val if ok else raw
        if not ok:
            notes.append(f"{k} '{raw}' is not one the fleet knows ({what}); kept as written")
    if estimate_min not in (None, "", 0, "0"):
        try:
            n = int(round(float(estimate_min)))
        except (TypeError, ValueError):
            n = 0
        if 0 < n <= 10000:
            out["estimate_min"] = n
        else:
            notes.append(f"estimate_min '{one_line(str(estimate_min), 20)}' is not a number of "
                         "minutes; the fleet's own estimate is used")
    return out, notes


# The task-writing fields an ask may carry (Dec 8, pm; spec ~/code/TempBot/.agent/handoff/
# task-writing-spec.md): the project and outcome it belongs to, its done-when check and the first
# physical step. Optional, never a reason to refuse; kept on the record and written onto the loop
# the fleet makes for it as the loop file's own lines (loops.py TASK_LINES).
ASK_TASK = ("project", "outcome", "done_when", "first_step")
ASK_TASK_LABELS = {"project": "Project", "outcome": "Outcome", "done_when": "Done when",
                   "first_step": "First step"}


def task_values(project="", outcome="", done_when="", first_step="") -> dict:
    """{key: one-line value} of the task fields given (at most PART_MAX characters each)."""
    vals = {"project": project, "outcome": outcome, "done_when": done_when,
            "first_step": first_step}
    return {k: one_line(v, PART_MAX) for k, v in vals.items() if one_line(v, PART_MAX)}


def loop_fields(rec: dict, owner: str, note_day: str) -> list:
    """The new loop's lines, in the fleet format (loops.py), for loops.add_loop. The ask's GTD
    fields, when it has them, become its Context, Estimate, Shape and Important lines (Dec 8)."""
    asked = _dt.datetime.fromtimestamp(float(rec.get("created") or 0)).date().isoformat()
    gtd = [(label, rec.get(k)) for label, k in (("Context", "context"), ("Estimate", "estimate_min"),
                                                ("Shape", "shape"), ("Important", "important"))
           if rec.get(k) not in (None, "")]
    gtd += [(ASK_TASK_LABELS[k], rec[k]) for k in ASK_TASK if rec.get(k)]  # task writing (Dec 8)
    return [("Waits on", owner or "the owner"), ("Since", asked),
            ("Closes when", f"he answers it (fleet ask {rec.get('id')})"),
            ("Question", one_line(rec.get("text"), TEXT_MAX))] + gtd + [("Status", "open"),
            ("Notes", [f"{note_day} fleet: added by the fleet, because he has not answered "
                       f"this since {ampm(float(rec.get('created') or 0))} ({rec.get('id')}). "
                       "Close it when he answers, or with a reason if it no longer matters."])]


def prune(ledger: dict, now: float, c: dict = None) -> list:
    """Remove and return records to archive: closed ones whose last change is older than
    keep_days, and open ones that old (withdrawn first, as stale)."""
    c = c or DEFAULTS
    asks = ledger.get("asks") or {}
    out = []
    for rid in list(asks):
        r = asks[rid]
        last = max(float(r.get(k) or 0) for k in ("created", "closed", "reopened", "updated"))
        if now - last > c["keep_days"] * 86400:
            if r.get("state") == "open":
                r.update(state="withdrawn", why="stale: open with no change for "
                         f"{c['keep_days']:g} days", closed=now)
            out.append(asks.pop(rid))
    return out


# ---- The clarify filter (GTD pass 2, Dec 8, 2026). Spec items 7 and 9, every decision the owner's
# (~/code/TempBot/.agent/handoff/gtd-spec-for-operatorlab.md); his words at the Beth meeting,
# Dec 7: the filter is "super helpful", ON from the start, and
# Approved Dec 8, about 12:10 AM: "Yes, go ahead and
# build it all, please." GTD's clarify step: nothing reaches him unclarified.
#
# Mechanical checks, in the fleet, no model (fleet.py _ask_owner_local): an ask_owner ask goes back
# to its agent, not to the operator, when it has no context, no shape, or is a quick ask missing
# one of its three parts (the ask itself, did, proposes), or a conversation ask with no line on why
# it needs a back-and-forth (did). A repeat of something he already answered was refused before
# and still is; it is now logged as a bounce too. Never for priority 3, an urgent ask or a hard
# block: those go through and are logged as unclarified. Judgement checks (vague, something the
# agent could look up) are the operator's: ask_bounce. Every bounce goes on the Closed by agents
# list (closedby.py), so he sees them in the weekly review. The refusal teaches: it names the
# missing field, gives an example, and says the ask was not shown to him and can be sent again
# complete, so an agent that has not re-read its CLAUDE.md can fix it from the refusal alone.
CLARIFY_MODES = ("on", "log", "off")
CLARIFY_DEFAULT = "on"
FOLLOWUP_WINDOW_S = 30 * 60   # a new ask on the same loop this soon after a quick answer is logged
BOUNCE_KINDS = ("vague", "lookup", "answered", "other")   # the operator's ask_bounce
PART_MAX = 300

CLARIFY_OPERATOR_LINE = ("Before you raise it, check it is clear, complete, not already answered "
                         "and not something its agent could look up; if it is not, send it back "
                         "with ask_bounce(\"{id}\", reason, kind) instead of raising it (never a "
                         "hard block or an urgent ask).")

_CONTEXTS_SAY = ("voice (settled by talking, works while driving), screen (he looks at or taps "
                 "something on the phone), desk (a Mac screen and keyboard, light work), shop "
                 "(he must be at the shop: hardware, installs, heavy work on the shop Macs) or errands "
                 "(he must be out in the world: a store, the post office; held until he is on an errands run)")
_THREE = ("A quick ask has three parts: the question itself (ask), what you did or considered "
          "(did) and what you propose (proposes).")


def clarify_mode(v) -> str:
    """on | log | off from a config or env value; True/False read as on/off; else the default."""
    if v is True:
        return "on"
    if v is False:
        return "off"
    s = str(v if v is not None else "").strip().casefold()
    s = {"1": "on", "true": "on", "yes": "on", "0": "off", "false": "off", "no": "off",
         "log only": "log", "log-only": "log", "log_only": "log"}.get(s, s)
    return s if s in CLARIFY_MODES else CLARIFY_DEFAULT


def _contexts_say(L) -> str:
    """_CONTEXTS_SAY, plus his own kinds of work beyond desk and shop (loops.work_kinds)."""
    extra = [k for k in L.work_kinds() if k["id"] not in L.CONTEXTS]
    return _CONTEXTS_SAY + ("" if not extra else ", or one of his own kinds of work: " +
                            ", ".join(f"{k['id']} ({k['name']})" for k in extra))


def clarify_missing(context="", shape="", did="", proposes="") -> list:
    """[(field, line)] for each part an ask_owner ask lacks (empty when complete). field: the
    parameter to fill (context, shape, did, proposes); line: what to write, with an example.
    context may also name one of his kinds of work (loops.work_kinds, by id or name)."""
    import loops as _L
    out = []
    c = one_line(context, 80)
    if not c:
        out.append(("context", "context is missing: where the owner can answer it. Use "
                    f"{_contexts_say(_L)}. Example: context=\"voice\"."))
    elif not _L.context_value(c)[1]:
        out.append(("context", f"context '{c}' is not one the fleet knows. Use {_contexts_say(_L)}. "
                    "Example: context=\"desk\"."))
    s = one_line(shape, 80)
    sv, sok = _L.shape_value(s) if s else ("", False)
    if not s:
        out.append(("shape", "shape is missing: quick (one answer settles it) or conversation "
                    "(it needs a back-and-forth with him). Example: shape=\"quick\"."))
    elif not sok:
        out.append(("shape", f"shape '{s}' is not one the fleet knows. Use quick or "
                    "conversation. Example: shape=\"conversation\"."))
    d, p = one_line(did, PART_MAX), one_line(proposes, PART_MAX)
    if sv == "quick":
        if not d:
            out.append(("did", f"did is missing. {_THREE} Example: did=\"Checked the December "
                        "invoices; two clients have not paid\"."))
        if not p:
            out.append(("proposes", f"proposes is missing.{'' if not d else ' ' + _THREE} "
                        "Example: proposes=\"Send both a reminder today\"."))
    elif sv == "conversation" and not d:
        out.append(("did", "did is missing. A conversation ask needs one line on why it needs a "
                    "back-and-forth with him; put it in did. Example: did=\"Three pricing options, "
                    "each with trade-offs to weigh together\"."))
    return out


def clarify_refusal(missing: list, rid: str, text: str) -> dict:
    """The ask_owner result for an ask the filter sent back (agent-facing; see above)."""
    fields = [f for f, _ in missing]
    lines = " ".join(line for _, line in missing)
    why = (f"Not passed to the owner yet: this ask is missing {', '.join(fields)}. {lines} "
           f"It was not shown to him and nothing is lost: the fleet keeps it as {rid} (bounced). "
           "Call ask_owner again with the same ask and the missing fields filled in; a complete "
           "ask goes straight through. Priority 3 or an urgent reason is never held back for this.")
    return {"ok": False, "refused": "not_ready", "bounced": True, "id": rid, "missing": fields,
            "ask": text, "why": why}


def bounce_hint(kind: str) -> str:
    """What would make an ask the operator sent back ready (agent-facing)."""
    return {
        "vague": "Make it one clear sentence he can answer cold: name the thing and the choice "
                 "you need from him.",
        "lookup": "Look it up yourself first (your records, other agents' loops, the machine, "
                  "logs). Ask only what no check can show, and say in checked what you looked at.",
        "answered": "Use his earlier answer. Ask again only with reason saying what changed "
                    "since.",
    }.get(kind, "Fix what the reason says, then ask again.")


def bounce_text(rec: dict, kind: str, reason: str) -> str:
    """The fleet message to the agent whose ask the operator sent back (ask_bounce)."""
    return (f"The operator sent your ask {rec.get('id')} ('{one_line(rec.get('text'), 200)}') back "
            f"without raising it with the owner ({kind}): {one_line(reason, 300)}. "
            f"{bounce_hint(kind)} It was not shown to him. When it is ready, call ask_owner again "
            "with context, shape, and for a quick ask did and proposes.")


QUICK_DONE = ("This was a quick ask, so his answer settles it: close its loop now if it has one, "
              "and send him no follow-up question about it.")


def quick(rec: dict) -> bool:
    return str((rec or {}).get("shape") or "").casefold() == "quick"


def followup_of(new: dict, ledger: dict, now: float) -> dict:
    """The quick ask he answered within FOLLOWUP_WINDOW_S that this new ask follows up, or None:
    same agent and same loop id, or the same session when neither has a loop id. Logged, never
    refused (a follow-up may be legitimate)."""
    best = None
    for r in ((ledger or {}).get("asks") or {}).values():
        if not isinstance(r, dict) or r.get("state") != "answered" or not quick(r):
            continue
        at = float((r.get("answer") or {}).get("at") or 0)
        if not at or now - at > FOLLOWUP_WINDOW_S or now < at:
            continue
        same_agent = str(r.get("agent") or "").casefold() == str(new.get("agent") or "").casefold()
        lid, nlid = str(r.get("loop_id") or ""), str(new.get("loop_id") or "")
        if lid and nlid:
            hit = same_agent and lid.upper() == nlid.upper()
        else:
            hit = not lid and not nlid and bool(r.get("sid")) and r.get("sid") == new.get("sid")
        if hit and (best is None or at > float(best["answer"]["at"])):
            best = r
    return best

