"""estimates: every time estimate an agent gives, caught in code, followed to its real finish, and
kept as a record of estimated against actual time (Dec 10, 2026).

The owner, 2026-12-10 about 2:20 PM: [the owner's words, omitted]
Then: [the owner's words, omitted]




So agents are trusted to remember nothing. Plain code only (patterns and parsing, never a model):

  detect()        reads one agent reply (or fleet message) and returns its estimates of future
                  work: durations ("about fifteen minutes", "10 to 15 min", "an hour or two", "two
                  to three weeks of helper work") and deadlines ("by 3 PM", "ready tomorrow"), each
                  with low and high minutes (or the absolute due time), a confidence, the sentence,
                  what it is about (subject) and the reply's first sentence (context). Past
                  durations, settings, facts, the owner's own time, instructions to him and quoted
                  text are left out (see _score for the rules and tests/test_estimates.py for the
                  table of examples).
  match_done()    a later reply of the same agent that reports the thing done ("is live",
                  "merged", "finished") closes the estimate: the actual finish.
  plan_check()    which open estimates are past their high end with no finish: the fleet asks the
                  agent (one message per agent, batched, at most one an hour), at 1x, 2x and 3x of
                  its estimate; an ask left unanswered is recorded "no answer", and after three
                  unanswered asks the fleet stops asking ("given up").
  record()        per agent and kind of work: count, median ratio (actual over said), spread,
                  on-time share, worst misses; calibration() and note_line() feed it back.
  summary_words() one short spoken paragraph for the owner; status_line() one line for the app.

Ledger: <fleet dir>/estimates.jsonl on the voice bridge's Mac (the operator's Mac), append only,
mode 600. Every row has "type":
  estimate    {id "E-n", ts, at (local ISO), agent, machine, session, turn, source reply|
               fleet-message|backfill, to ("owner" or the agent told), quiet, text, phrase,
               low_min, high_min, due_ts (deadlines), start_ts (a later start: "tomorrow"),
               subject, context, kind, confidence, why, effort (helper-days and the like),
               calibrated {ratio, n, scope, low_min, high_min} when the agent has a record}
  done        {id, ts, finished_ts, how reply|reply-weak|agent, evidence, turn}
  not-done    {id, ts, new_low_min, new_high_min, new_due_ts, why}   the agent re-estimated
  wrong       {id, ts, why}       the agent says it was not an estimate of work (left out)
  ask         {id, ts, try, agent}       the fleet asked the agent about it
  no-answer   {id, ts, try}
  given-up    {id, ts}
  note        {agent, ts, line}   a calibration line waiting for the agent's next prepare/start
  note-sent   {agent, ts, via}
Pure except read() and add() (the file, under an fcntl lock). The clock is always passed in.
"""

from __future__ import annotations

import json
import os
import re
import time
from datetime import datetime, timedelta
from pathlib import Path
from statistics import median

FILE = "estimates.jsonl"
LOCK_FILE = "estimates.lock"
STORE_MIN = 0.65       # a candidate below this confidence is not kept
ASK_MIN = 0.7          # the fleet asks the agent only about estimates this sure
CAL_MIN_N = 5          # finished estimates an agent needs before its record is fed back
ON_TARGET = (0.8, 1.25)  # a median ratio inside this is "on time": no calibration line
TEXT_MAX = 300
SUBJECT_MAX_WORDS = 14

# The check (fleet.py estimates-check on the clock, every CHECK_EVERY_S on the operator's Mac).
CHECK_EVERY_S = 300
ASK_TRIES = 3            # asks at 1x, 2x and 3x of the estimate; then given up when unanswered
ASK_TOTAL_MAX = 6        # every ask about one estimate, re-estimates included
ANSWER_WAIT_S = 1800     # an ask with no answer after this is recorded "no answer"
AGENT_SPACING_S = 3600   # at most one ask message per agent per hour
PER_MESSAGE_MAX = 5      # estimates in one message (the rest wait for the next one)
MESSAGES_PER_CHECK = 10  # agents asked in one check
GRACE_MIN_S = 600        # past the high end by at least this (or a tenth of the estimate)
LATER_START_S = 24 * 3600  # an estimate for work that starts later with no readable time
WEAK_WINDOW_MIN_S = 1800   # a bare "Done." closes the one open estimate only this soon (or 3x it)

KINDS = ("build", "deploy", "research", "document", "migration", "waiting", "other")
KIND_WORDS = {
    "build": "builds and fixes", "deploy": "updates reaching the phone", "research":
    "checks and research", "document": "write-ups", "migration": "moves", "waiting":
    "things waiting on the owner", "other": "other work"}

# ---------------------------------------------------------------------------------------------
# numbers and units

_ONES = {"zero": 0, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7,
         "eight": 8, "nine": 9, "ten": 10, "eleven": 11, "twelve": 12, "thirteen": 13,
         "fourteen": 14, "fifteen": 15, "sixteen": 16, "seventeen": 17, "eighteen": 18,
         "nineteen": 19, "a": 1, "an": 1, "another": 1, "half": 0.5}
_TENS = {"twenty": 20, "thirty": 30, "forty": 40, "fifty": 50, "sixty": 60, "seventy": 70,
         "eighty": 80, "ninety": 90}
_UNIT_MIN = {"second": 1 / 60, "minute": 1, "hour": 60, "day": 1440, "week": 10080,
             "month": 43200}


def word_num(s) -> float | None:
    """'15', '1.5', 'fifteen', 'twenty-five', 'twenty five', 'a', 'an' -> a number, else None."""
    s = str(s or "").strip().lower().replace("\u2011", "-")
    if not s:
        return None
    try:
        return float(s)
    except ValueError:
        pass
    parts = re.split(r"[-\s]+", s)
    if len(parts) == 1:
        if parts[0] in _ONES:
            return float(_ONES[parts[0]])
        if parts[0] in _TENS:
            return float(_TENS[parts[0]])
        if parts[0] == "hundred":
            return 100.0
        return None
    if len(parts) == 2 and parts[0] in _TENS and parts[1] in _ONES and 0 < _ONES[parts[1]] < 10:
        return float(_TENS[parts[0]] + _ONES[parts[1]])
    return None


def _unit(u: str) -> str:
    u = u.lower()
    if u in ("ms", "millisecond", "milliseconds"):
        return "ms"
    if u in ("s", "sec", "secs", "second", "seconds"):
        return "second"
    if u in ("m", "min", "mins", "minute", "minutes"):
        return "minute"
    if u in ("h", "hr", "hrs", "hour", "hours"):
        return "hour"
    if u in ("d", "day", "days"):
        return "day"
    if u in ("w", "wk", "wks", "week", "weeks"):
        return "week"
    if u in ("month", "months"):
        return "month"
    return ""


_NUM = (r"\d+(?:\.\d+)?|another|(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)"
        r"(?:[-\s](?:one|two|three|four|five|six|seven|eight|nine)\b)?|eleven|twelve|thirteen|"
        r"fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|ten|one|two|three|four|five|six|"
        r"seven|eight|nine|an|a")
_UNITW = (r"milliseconds?|seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|wks?|months?")
_QUAL = r"(?:helper|agent|working|work|business|calendar|dev|developer|engineering)[-\s]"
_DUR = re.compile(
    # half an hour, a half hour, half a day, half-day
    r"\b(?:half\s+an?\s+(?P<hu1>hour|day|minute|week)|an?\s+half[-\s](?P<hu2>hour|day)|"
    r"half[-\s](?P<hu3>hour|day))\b"
    # a few minutes, a couple of hours, several days (more / helper- optional)
    r"|\b(?P<f>a\s+couple\s+(?:of\s+)?|a\s+few\s+|several\s+|a\s+handful\s+of\s+)"
    r"(?P<fm>more\s+|extra\s+)?(?P<fq>" + _QUAL + r")?(?P<fu>" + _UNITW + r")\b"
    # 10 to 15 minutes, two to two and a half hours, an hour or two, 20-ish minutes, 3 more days
    r"|\b(?P<a>" + _NUM + r")(?P<ah>\s+and\s+a\s+half)?"
    r"(?:\s*(?:-|\u2013|\u2014|to|or)\s*(?P<b>" + _NUM + r")(?P<bh>\s+and\s+a\s+half)?)?"
    r"(?:\s*-?\s*(?:ish|odd))?(?:\s*|-)(?P<m>more\s+|extra\s+|additional\s+|further\s+)?"
    r"(?P<q>" + _QUAL + r")?(?P<u>" + _UNITW + r")\b(?P<uh>\s+and\s+a\s+half)?"
    r"(?:\s+(?:or|to)\s+(?P<c>two|three|four|so)\b(?!\s*(?:" + _UNITW + r")))?"
    # 20m, 2h, 1.5h, 2-3h, ~20 min (min is covered above)
    r"|(?<![\w.:])(?P<ca>\d+(?:\.\d+)?)(?:\s*[-\u2013]\s*(?P<cb>\d+(?:\.\d+)?))?(?P<cu>ms|h|m)\b(?!-)",
    re.I)

_TIMEW = (r"\d{1,2}(?::\d{2})?\s*(?:a\.?\s?m\.?|p\.?\s?m\.?)(?![a-z])|noon|midnight|tonight|"
          r"tomorrow(?:\s+(?:morning|afternoon|evening|night))?|"
          r"(?:the\s+)?end\s+of\s+(?:the\s+)?(?:day|today|tomorrow|week)|eod|"
          r"this\s+(?:afternoon|evening)|later\s+today|"
          r"(?:mon|tues|wednes|thurs|fri|satur|sun)day(?:\s+(?:morning|afternoon|evening|"
          r"\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)))?")
_DEADLINE = re.compile(
    r"\b(?P<prep>by|before|no\s+later\s+than|around|at|in\s+time\s+for)\s+(?:about\s+|around\s+)?"
    r"(?P<when>" + _TIMEW + r")"
    r"|\b(?P<verb>done|ready|finished|live|landed|shipped|deployed|merged|be\s+back|in\s+place|"
    r"have\s+(?:it|this|that|them)(?:\s+\w+)?)\s+(?P<when2>tomorrow(?:\s+(?:morning|afternoon|"
    r"evening|night))?|tonight|this\s+(?:afternoon|evening)|later\s+today)\b",
    re.I)

# ---------------------------------------------------------------------------------------------
# the context rules (see _score)

_MARKER_LINE = re.compile(r"^\s*\[(?:quiet|news|needs you|ack|attention)\]\s*$", re.I | re.M)
_FENCE = re.compile(r"```.*?(?:```|$)", re.S)
_INLINE = re.compile(r"`[^`\n]*`")
_URL = re.compile(r"https?://\S+")
_QUOTE = re.compile(r"\"[^\"\n]{1,400}\"|\u201c[^\u201d\n]{1,400}\u201d")
_SPLIT = re.compile(r"(?<=[.!?])\s+(?=[\"'(\[A-Z0-9\u201c])|\n+|(?<=\.)\s*$")

# Past: the duration already happened.
_PAST = re.compile(
    r"\b(?:took|taken|spent|lasted|was|were|had|did|ran|sat|waited|went|came|been|elapsed|"
    r"already|yesterday|ago|said|asked|told|reported|measured|showed|logged|finished|averaged|"
    r"used\s+to|last\s+night|earlier\s+today|never|says|noted|in\s+a\s+row)\b", re.I)
# Words right after the duration that make it a fact, past, or a setting.
_AFTER_NEG = re.compile(
    r"^\s*(?:ago|earlier|before\s+that|back\b|old\b|long\b|late\b|early\b|later\b|apart\b|"
    r"window|timeout|time-?out|cap\b|limit|interval|cooldown|delay|of\s+(?:silence|idle|"
    r"inactivity|quiet|no\b|history|logs?|data|transcripts?|chatter|normal\s+costs?|costs?|"
    r"expenses|spending|runway|cash|savings|pay)|in\s+a\s+row|straight\b|"
    r"each\b|every\b|per\b|a\s+(?:day|week|month)\b|of\s+the\s+(?:day|week)|"
    r"(?:video|clip|recording|call|meeting|session|trial|retention|ttl|token|lease|backoff))",
    re.I)
# Words right before (in the same comma part) that make it a setting or a fact.
_NEAR_NEG = re.compile(
    r"\b(?:every|each|per|once\s+a|twice\s+a|after|since|for\s+the\s+(?:last|past|first)|"
    r"(?:in|over|during|within|of)\s+the\s+(?:last|past|previous|first)|the\s+(?:last|past|"
    r"previous)|last|past|older\s+than|newer\s+than|younger\s+than|expires?|expiring|expiry|"
    r"valid\s+for|kept|keeps|kept\s+for|keep\s+for|retain\w*|timeout|time-?out|interval|"
    r"cooldown|debounce|poll\w*|heartbeat|cap\w*|limit\w*|throttl\w*|lease|ttl|stale|idle|"
    r"untouched|silence|silent|sleep\w*|retry|retries|backoff|window|held\s+for|hold\s+for|"
    r"holds?|delay\w*|wait(?:s|ed)?\s+for|stays?|stayed|lasts?|survives?|runs?\s+for)\b\W*"
    r"(?:\w+\W+){0,2}$", re.I)
# The owner's own time, or an instruction to him.
_OWNER_TIME = re.compile(
    r"\b(?:of\s+(?:your|his|her)\s+(?:own\s+)?(?:time|hands|attention)|(?:your|his|her)\s+"
    r"(?:own\s+)?(?:hands(?:-on)?|time|attention|part|end)\b|hands-on\s+time|from\s+you\b|"
    r"from\s+him\b|for\s+you\s+to\b|for\s+him\s+to\b|take\s+you\b|takes\s+you\b|cost\s+you\b|"
    r"at\s+your\s+(?:computer|desk|screen|mac|keyboard)|you\s+(?:to\s+)?(?:spend|sit)|"
    r"reply\s+session|on\s+your\s+end|yourself|himself)", re.I)
_OWNER_SUBJECT = r"(?:you|he|she|OWNER)(?:'ll|'d|\s+will|\s+would|\s+can|\s+could|\s+might|" \
                 r"\s+should|\s+may|\s+just)?\s+(?:need|needs|spend|spends|take|takes|have|has|want|wants|" \
                 r"wanted|asked|said|settle|settles|answer|answers|decide|decides|" \
                 r"get|gets|block|set\s+aside)\b"
_IMPERATIVE = re.compile(
    r"^\s*(?:please\s+)?(?:open|run|tap|press|hold|leave|click|go|say|tell|try|wait|plug|take|"
    r"sign|type|keep|let|put|bring|set|turn|restart|reboot|call|text|send|use|pick|answer|"
    r"come|stay|don't|do\s+not|make\s+sure)\b", re.I)
_COND = re.compile(r"\b(?:if|unless|whenever|in\s+case|even\s+if|suppose|once\s+(?:it|it's|its|the|"
                   r"this|that|you|we|i|they|he|she|a|an))\b", re.I)
_NEGATED = re.compile(r"\b(?:not|never|no\s+longer)\b|n't\b", re.I)
# A fleet message to another agent (audience "agent"): a clause that tells the receiver what to do
# ("(3) When the fleet sends you a QUOTED message, always answer it within a minute.", E-2, Dec 10)
# is the receiver's work, not the sender's estimate. The clause holding the time, or the sentence,
# opens with an order (list number, "always", "please" and the like skipped), or has "you" doing it.
_ORDER_VERBS = (r"open|run|tap|press|hold|leave|click|go|say|tell|try|wait|plug|take|sign|type|keep|"
                r"let|put|bring|set|turn|restart|reboot|call|text|send|use|pick|answer|come|stay|"
                r"reply|respond|check|fix|finish|ship|deploy|push|merge|report|write|update|close|add|"
                r"remove|read|look|review|confirm|post|publish|ping|message|ask|mark|move|stop|start|"
                r"give|get|do|make|act|handle|treat|follow|return|re-?run|re-?check|clear|prepare|"
                r"don't|do\s+not")
_ORDER = re.compile(
    r"^\W*(?:\(?\d{1,2}[.)]\s*|[a-z][.)]\s+)?(?:(?:please|kindly|always|never|just|also|now|"
    r"first|next|still|again|then\s+please)\s+)*(?:" + _ORDER_VERBS + r")\b"
    r"(?!\s+(?:should|will|would|could|might|may|can|must|is|are|was|were|takes?|took|needs?|"
    r"has|had|runs?|ran|went|goes)\b)(?!'s|'ll)", re.I)
_YOU_DO = re.compile(
    r"(?:^|[,;:(]\s*|\b(?:and|so|that|when|once|then|after|before)\s+)\W*you(?:'ll|'d|'re|\s+(?:should|"
    r"must|will|would|can|could|need\s+to|needs\s+to|have\s+to|has\s+to|may|might|shall|are\s+to|"
    r"always|never|just|then)\b)|\b(?:can|could|would|will)\s+you\b|\byour\s+(?:job|task|turn|"
    r"reply|answer)\b", re.I)


def _order_to_receiver(s: str, before: str) -> bool:
    """True when, in a message to another agent, the time sits in an order to that agent."""
    clause = re.split(r"[,;:]", before)[-1]
    return bool(_ORDER.search(s) or _ORDER.search(clause) or _YOU_DO.search(_segment_before(before)))
# "thirty-five hundred a month", "forty hours a week": a rate, not a duration
_RATE_BEFORE = re.compile(r"(?:\d|\b(?:hundred|thousand|million|k|dollars?|bucks|times|tokens|"
                          r"seconds?|minutes?|hours?|hrs?|days?|weeks?|calls?|runs?|messages?))\s*$",
                          re.I)

_HEDGES = (r"(?:about|around|roughly|approximately|approx\.?|maybe|probably|likely|some|only|"
           r"just|another|at\s+least|at\s+most|under|less\s+than|up\s+to|a\s+good|perhaps|"
           r"~|nearly|almost|close\s+to)")
_STRONG_AT = re.compile(
    r"\b(?:take|takes|taking|need|needs|needing|eta|estimate[sd]?|expect(?:ing)?|plan\s+on|"
    r"plan\s+for|allow|budget|give\s+it|give\s+me|back\s+in|ready\s+in|done\s+in|finished\s+in|due\s+in|"
    r"live\s+in|lands?\s+in|landing\s+in|there\s+in|up\s+in|out\s+in|arrive\s+in|arrives\s+in|"
    r"offer\s+(?:itself|an\s+update|the\s+update)\s+(?:in|within)|in\s+under|another)"
    r"(?:\s+" + _HEDGES + r")*\s*~?$", re.I)
_STRONG_NEAR = re.compile(
    r"\b(?:will\s+take|'ll\s+take|should\s+take|would\s+take|takes?|taking|need|needs|eta|"
    r"estimate[sd]?|expect|plan\s+on|i'd\s+budget|budget)\b", re.I)
_PREP_AT = re.compile(
    r"\b(?:in|within|inside(?:\s+of)?|for\s+another|over\s+the\s+next|in\s+the\s+next|"
    r"within\s+the\s+next)(?:\s+" + _HEDGES + r")*\s*~?$", re.I)
_HEDGE_AT = re.compile(r"(?:\b" + _HEDGES + r"|~)\s*$", re.I)
_STRONG_AFTER = re.compile(
    r"^\s*(?:more\b|left\b|to\s+go\b|remaining\b|away\b|from\s+now\b|tops\b|out\b|"
    r"of\s+(?:\w+\s+){0,2}(?:work|preparation|prep|building|coding|testing|helper|agent|"
    r"engineering|effort)\b)", re.I)
_FUTURE = re.compile(
    r"\b(?:will|'ll|shall|should|going\s+to|gonna|about\s+to|next|then|first|plan|expect|"
    r"need|needs|would|'d|eta|soon|now)\b", re.I)
_AGENT_SUBJ = re.compile(
    r"\b(?:i|i'm|i'll|i've|i'd|we|we'll|we're|it|it'll|it's|that'll|this|the\s+(?:build|fix|"
    r"deploy|update|helper|sub-?agent|agent|tests?|move|migration|release|change|work|job|run|"
    r"check|review|scan|copy|upload|download|install|rebuild|index|import|export|sync|backup))\b",
    re.I)
_LATER = re.compile(
    r"\b(?P<w>tomorrow(?:\s+(?:morning|afternoon|evening))?|tonight|next\s+week|later\s+today|"
    r"this\s+(?:afternoon|evening)|on\s+(?:mon|tues|wednes|thurs|fri|satur|sun)day|"
    r"after\s+the\s+\w+)\b", re.I)
_COMPLETION = re.compile(
    r"\b(?:done|ready|finish\w*|complete\w*|live|land\w*|ship\w*|deploy\w*|merg\w*|push\w*|"
    r"deliver\w*|wrap\w*|have\s+(?:it|this|that|them|the)|back|out|publish\w*|send|sent|"
    r"report\w*|reach\w*|arriv\w*|in\s+place|up)\b", re.I)


def clean_text(text) -> str:
    """The reply as prose: marker lines, code, links and double-quoted text taken out (quotes are
    someone else's words, mostly his)."""
    t = str(text or "")
    t = _MARKER_LINE.sub("", t)
    t = _FENCE.sub(" ", t)
    t = _INLINE.sub(" ", t)
    t = _URL.sub(" ", t)
    t = _QUOTE.sub(" QUOTED ", t)
    t = re.sub(r"[*_#>|]+", " ", t)
    t = t.replace("\u2019", "'").replace("\u2011", "-")
    return t


def sentences(text) -> list:
    out = []
    for part in _SPLIT.split(clean_text(text)):
        s = " ".join(str(part or "").split()).strip(" -")
        if len(s) >= 3:
            out.append(s)
    return out


def _words_tail(s: str, n: int) -> str:
    w = s.split()
    return " ".join(w[-n:]) if w else ""


def _segment_before(before: str) -> str:
    """The part of the sentence before the match back to the last ; : or ' but ' (a clause)."""
    cut = max(before.rfind(";"), before.rfind(":"), before.rfind(" but "), before.rfind(" - "),
              before.rfind("("))
    return before[cut + 1:] if cut >= 0 else before


def _comma_part(before: str) -> str:
    cut = before.rfind(",")
    return before[cut + 1:] if cut >= 0 else before


def _owner_subject(owner: str):
    name = re.escape(owner.strip()) if owner and owner.strip() else "the owner"
    return re.compile(r"\b" + _OWNER_SUBJECT.replace("OWNER", name) + r"(?:\s+\w+){0,3}\W*"
                      r"(?:\w+\W+){0,3}$", re.I)


def _owner_time(seg: str, owner: str) -> bool:
    if _OWNER_TIME.search(seg):
        return True
    if owner and re.search(r"\b" + re.escape(owner.strip()) + r"(?:'s)?\s+(?:own\s+)?"
                           r"(?:time|hands|attention)\b", seg, re.I):
        return True
    return False


_CONTENT = re.compile(r"\b(?:time\s*sheet|timesheet|billable|tallied|tally|hours\s+logged|"
                      r"logged\s+hours)\b", re.I)


def _score(s: str, start: int, end: int, owner: str = "", audience: str = "owner") -> tuple:
    """(confidence 0..1, why) that the duration at s[start:end] is an estimate of future work by
    the agent or the system. Hard rules first (each returns 0 with its reason), then cues.
    audience "agent": a fleet message to another agent, where an order to it is not an estimate."""
    before, after = s[:start], s[end:]
    seg = _segment_before(before)
    near = _comma_part(_words_tail(seg, 6))
    after_words = " ".join(re.split(r"[,.;:!?]", after, 1)[0].split()[:6])
    if _IMPERATIVE.search(s) or _IMPERATIVE.search(re.split(r"[:;]", seg)[-1]) and ":" in s[:start]:
        return 0.0, "instruction to the owner"
    if audience == "agent" and _order_to_receiver(s, before):
        return 0.0, "instruction to the receiving agent"
    if _CONTENT.search(s):
        return 0.0, "time-sheet content"
    if _PAST.search(seg):
        return 0.0, "past"
    if _AFTER_NEG.search(after):
        return 0.0, "fact or past (after)"
    if _NEAR_NEG.search(near) or re.search(r"\b(?:expir\w*|valid|retention|ttl)\b", seg, re.I):
        return 0.0, "setting or fact"
    if _owner_time(seg + " " + after_words, owner) or _owner_subject(owner).search(seg) or \
            re.match(r"(?i)\s*of\s+(?:your|his|her)\s+(?:own\s+)?\w+", after):  # "of your clicks"
        return 0.0, "owner's time"
    if _COND.search(seg):
        return 0.0, "conditional"
    if _NEGATED.search(_words_tail(seg, 2)):
        return 0.0, "negated (not an hour)"
    if re.match(r"(?i)an?\s", s[start:end]) and _RATE_BEFORE.search(before) or \
            re.match(r"(?i)\s*(?:a|per|each)\s+(?:day|week|month|year)\b", after):
        return 0.0, "a rate"
    tail = _words_tail(seg, 4)
    if _STRONG_AT.search(tail):
        conf, why = 0.9, "estimate verb"
    elif _STRONG_AFTER.search(after):
        conf, why = 0.85, "more/left/of work"
    elif _STRONG_NEAR.search(_words_tail(seg, 9)):
        conf, why = 0.8, "estimate verb nearby"
    elif _PREP_AT.search(tail):
        fut = _FUTURE.search(s) or _AGENT_SUBJ.search(seg)
        conf, why = (0.75, "in/within, future") if fut else (0.6, "in/within")
    elif _HEDGE_AT.search(tail):
        conf, why = (0.65, "hedged, future") if _FUTURE.search(s) else (0.45, "hedged")
    else:
        conf, why = (0.4, "bare, future") if _FUTURE.search(s) else (0.3, "bare")
    if s.rstrip().endswith("?"):
        conf, why = conf - 0.3, why + ", question"
    return round(max(0.0, min(1.0, conf)), 2), why


def _minutes(m) -> tuple:
    """(low, high, effort, hedge, unit) in minutes for one _DUR match, or None."""
    g = m.groupdict()
    for k in ("hu1", "hu2", "hu3"):
        if g.get(k):
            v = 0.5 * _UNIT_MIN[_unit(g[k])]
            return v, v, False, False, _unit(g[k])
    if g.get("fu"):
        u = _unit(g["fu"])
        if u not in _UNIT_MIN:
            return None
        f = g["f"].strip().lower()
        lo, hi = (2, 3) if "couple" in f else (3, 6) if ("several" in f or "handful" in f) else \
            ((2, 5) if u == "minute" else (2, 4))
        return lo * _UNIT_MIN[u], hi * _UNIT_MIN[u], bool(g.get("fq")), True, u
    if g.get("u"):
        u = _unit(g["u"])
        if u not in _UNIT_MIN:
            return None
        a = word_num(g["a"])
        if a is None:
            return None
        if g.get("ah") or g.get("uh"):
            a += 0.5
        b = word_num(g["b"]) if g.get("b") else None
        if b is not None and g.get("bh"):
            b += 0.5
        hedge = False
        c = (g.get("c") or "").lower()
        if c == "so":
            hedge = True
        elif c:
            b = word_num(c)
        lo, hi = (a, b) if b is not None else (a, a)
        if lo > hi:
            lo, hi = hi, lo
        return lo * _UNIT_MIN[u], hi * _UNIT_MIN[u], bool(g.get("q")), hedge, u
    if g.get("cu"):
        u = _unit(g["cu"])
        if u not in _UNIT_MIN:
            return None
        a = float(g["ca"])
        b = float(g["cb"]) if g.get("cb") else a
        lo, hi = min(a, b), max(a, b)
        return lo * _UNIT_MIN[u], hi * _UNIT_MIN[u], False, False, u
    return None


def _is_ms(m) -> bool:
    g = m.groupdict()
    return any(_unit(g.get(k) or "") == "ms" for k in ("u", "cu", "fu"))


def _when():
    try:
        import whenparse  # fleet/ on sys.path (fleet.py, tests)
        return whenparse
    except ImportError:  # loaded by file from the voice bridge
        import importlib.util
        import sys
        key = "ao_fleet_whenparse"
        if key not in sys.modules:
            spec = importlib.util.spec_from_file_location(
                key, Path(__file__).resolve().parent / "whenparse.py")
            mod = importlib.util.module_from_spec(spec)
            sys.modules[key] = mod
            spec.loader.exec_module(mod)
        return sys.modules[key]


_PART_OF_DAY = {"morning": (12, 0), "afternoon": (17, 0), "evening": (21, 0), "night": (22, 0)}
DEADLINE_DAY_END = (18, 0)   # "by tomorrow", "Friday" with no time: the end of that working day


def resolve_deadline(words: str, now: float) -> float | None:
    """'3 PM', 'tonight', 'tomorrow', 'tomorrow morning', 'end of day', 'Friday' -> epoch (in
    the future), else None."""
    w = " ".join(str(words or "").lower().split())
    base = datetime.fromtimestamp(now)
    if w in ("eod", "end of day", "end of the day", "end of today", "the end of the day",
             "the end of today"):
        at = base.replace(hour=DEADLINE_DAY_END[0], minute=0, second=0, microsecond=0)
        return at.timestamp() if at.timestamp() > now else None
    if w in ("end of tomorrow", "the end of tomorrow"):
        w = "tomorrow"
    if w in ("end of week", "end of the week", "the end of the week"):
        w = "friday"
    if w in ("this afternoon", "this evening", "later today"):
        hh, mm = _PART_OF_DAY["afternoon" if "afternoon" in w else "evening"]
        at = base.replace(hour=hh, minute=mm, second=0, microsecond=0)
        return at.timestamp() if at.timestamp() > now else None
    m = re.match(r"^(tomorrow|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\s+"
                 r"(morning|afternoon|evening|night)$", w)
    if m:
        hh, mm = _PART_OF_DAY[m.group(2)]
        r = _when().resolve(f"{m.group(1)} {hh % 12 or 12}:{mm:02d} {'PM' if hh >= 12 else 'AM'}",
                            now, None, DEADLINE_DAY_END)
        return float(r["at"]) if r.get("ok") else None
    try:
        r = _when().resolve(w, now, None, DEADLINE_DAY_END)
    except Exception:  # noqa: BLE001  unreadable words are simply not a deadline
        return None
    if not r.get("ok"):
        return None
    return float(r["at"])


def _later_start(s: str, now: float) -> tuple:
    """(start epoch or None, words) when the sentence puts the work later ("tomorrow")."""
    m = _LATER.search(s)
    if not m:
        return None, ""
    w = m.group("w").lower()
    if w.startswith("after "):
        return None, w
    w2 = re.sub(r"^on\s+", "", w)
    if w2 == "tonight":
        at = resolve_deadline("tonight", now)
    elif w2 == "next week":
        r = _when().resolve("next week", now, None, (9, 0))
        at = float(r["at"]) if r.get("ok") else None
    else:
        r = None
        try:
            r = _when().resolve(w2 if " " in w2 else w2, now, None, (9, 0))
        except Exception:  # noqa: BLE001
            r = None
        at = float(r["at"]) if r and r.get("ok") else resolve_deadline(w2, now)
    return at, w


def candidates(text, now: float = None, owner: str = "", audience: str = "owner") -> list:
    """Every duration and deadline found, with its score (kept or not): for tests and the
    backfill's precision report. Each {sentence, phrase, span, low_min, high_min, due_ts,
    confidence, why, effort, hedge, start_ts, later}."""
    now = time.time() if now is None else float(now)
    out = []
    for s in sentences(text):
        taken = []
        for m in _DEADLINE.finditer(s):
            words = m.group("when") or m.group("when2") or ""
            prep = (m.group("prep") or "").lower()
            due = resolve_deadline(words, now)
            seg = _segment_before(s[:m.start()])
            conf, why = 0.0, "deadline"
            if due is None:
                why = "deadline not readable or past"
            elif _PAST.search(seg) or _IMPERATIVE.search(s) or _owner_time(seg, owner) or \
                    _COND.search(seg) or _owner_subject(owner).search(seg):
                why = "deadline in a past, owner or conditional clause"
            elif audience == "agent" and _order_to_receiver(s, s[:m.start()]):
                why = "deadline in an instruction to the receiving agent"
            elif _NEGATED.search(_words_tail(seg, 5)):
                why = "deadline negated"
            elif m.group("verb"):
                conf, why = 0.8, "done/ready + day"
            elif prep in ("by", "before", "no later than", "in time for"):
                if _COMPLETION.search(seg) or _FUTURE.search(seg) or _AGENT_SUBJ.search(seg):
                    conf, why = 0.8, "by + time"
                else:
                    conf, why = 0.5, "by + time, no work named"
            elif prep in ("at", "around"):
                tail = _words_tail(seg, 3)
                if re.search(r"\b(?:done|ready|finished|live|(?:be|is|are)\s+back|landed|in\s+place)\s*"
                             r"(?:at|around)?\s*$", tail + " " + prep, re.I):
                    conf, why = 0.75, "done/ready at + time"
                else:
                    why = "a time, not a deadline"
            if s.rstrip().endswith("?"):
                conf -= 0.3
            mins = max(1.0, round((due - now) / 60.0, 1)) if due else None
            out.append({"sentence": s, "phrase": m.group(0), "span": m.span(), "low_min": mins,
                        "high_min": mins, "due_ts": due, "confidence": round(max(0.0, conf), 2),
                        "why": why, "effort": False, "hedge": False, "start_ts": None,
                        "later": ""})
            taken.append(m.span())
        for m in _DUR.finditer(s):
            if any(a <= m.start() < b for a, b in taken):
                continue
            if _is_ms(m):
                out.append({"sentence": s, "phrase": m.group(0), "span": m.span(),
                            "low_min": None, "high_min": None, "due_ts": None, "confidence": 0.0,
                            "why": "milliseconds", "effort": False, "hedge": False,
                            "start_ts": None, "later": ""})
                continue
            v = _minutes(m)
            if not v:
                continue
            lo, hi, effort, hedge, unit = v
            conf, why = _score(s, m.start(), m.end(), owner, audience)
            if (m.group("fm") or m.group("m")) and conf >= 0.3:
                conf, why = max(conf, 0.85), "more (" + why + ")"  # "a few more minutes"
            if unit == "second":
                conf, why = min(conf, 0.3), why + ", seconds"
            if effort and conf >= 0.3:
                conf, why = max(conf, 0.85), "effort (" + why + ")"
            start_ts, later = (None, "")
            if conf >= STORE_MIN:
                start_ts, later = _later_start(s, now)
            out.append({"sentence": s, "phrase": m.group(0).strip(), "span": m.span(),
                        "low_min": round(lo, 2), "high_min": round(hi, 2), "due_ts": None,
                        "confidence": conf, "why": why, "effort": effort,
                        "hedge": hedge or bool(_HEDGE_AT.search(_words_tail(s[:m.start()], 3))),
                        "start_ts": start_ts, "later": later})
    return out


# ---------------------------------------------------------------------------------------------
# subject and kind

_STOP = set("""a an the and or but so then that this these those it its it's i i'll i'm i've i'd
we we'll we're you your yours he him his she her they them their there here of in on at by for to
from with within about around roughly approximately maybe probably likely just only also too
should would will shall could can may might must take takes taking need needs is are be been was
were do does did have has had get gets got more less than another next first now new up down out
over under into onto one two three four five six seven eight nine ten minutes minute hours hour
days day weeks week months month seconds second few couple several half ish or so as if when once
all any some each every other same own very really quite well good still yet already before
after again done ready live owner sam""".split())


_TRAIL = re.compile(
    r"(?:\s|^)(?:" + _HEDGES + r"|~|in|within|by|for|at|before|until|should|will|would|could|"
    r"might|may|can|take|takes|taking|need|needs|plan\s+on|plan\s+for|expect|eta|is|are|was|be|"
    r"that's|it's|it'll|that'll|only|just|so|and|then|with|of)\s*$", re.I)
_LEAD = re.compile(r"^\s*(?:and|then|so|plus|also|which|while|that|after\s+that|first|next)\b\s*",
                   re.I)


def _trim(part: str) -> str:
    t = _DUR.sub(" ", part)
    t = re.sub(r"(?:\b(?:about|around|roughly|approximately|approx|maybe|probably)\b|~)", " ", t,
               flags=re.I)
    t = " ".join(t.split()).strip(" ,.;:-")
    for _ in range(6):
        t2 = _TRAIL.sub("", t).strip(" ,.;:-")
        t2 = _LEAD.sub("", t2).strip(" ,.;:-")
        if t2 == t:
            break
        t = t2
    return t


def subject_of(sentence: str, span: tuple) -> str:
    """What the estimate is about: the words before it in its clause (back to the comma part
    that names something), else the words after it, with time words taken out. "" when the
    clause names nothing ("Should take a day.")."""
    s = sentence
    a, b = span
    pieces = _segment_before(s[:a]).split(",")
    left = ""
    while pieces:
        t = _trim(pieces.pop())
        if len(t.split()) >= 2 or (t and not pieces):
            left = t
            break
    if len(left.split()) >= 2:
        return " ".join(left.split()[:SUBJECT_MAX_WORDS])
    right = _trim(re.split(r"[,;:]|\s-\s|\bbut\b", s[b:], 1)[0])
    right = re.sub(r"^(?:more|left|to\s+go|remaining|from\s+now|or\s+so)\b\s*", "", right,
                   flags=re.I).strip(" ,.;:-")
    words = (left + " " + right).split()
    return " ".join(words[:SUBJECT_MAX_WORDS]) if len(words) >= 2 else ""


_KIND_RES = (
    ("waiting", re.compile(r"\b(?:wait\w*\s+(?:on|for)\s+(?:you|him|OWNER)|your\s+(?:answer|yes|"
                           r"reply|go-ahead|ok|decision)|when\s+you(?:'re|\s+are)\s+back|once\s+you"
                           r"\b|after\s+you\b)", re.I)),
    ("deploy", re.compile(r"\b(?:deploy\w*|release\w*|ship\w*|go(?:es)?\s+live|live\b|updates?\b|"
                          r"reach(?:es)?\s+(?:your|the|his)\s+(?:phone|iphone)|phone\s+build|"
                          r"testflight|ota|roll(?:s|ed|ing)?\s+out|rollout|publish\w*|"
                          r"restart\w*|install\w*|offer\s+(?:itself|an\s+update))\b", re.I)),
    ("migration", re.compile(r"\b(?:mov(?:e|es|ing)\b|migrat\w*|transfer\w*|copy(?:ing)?\s+over|"
                             r"new\s+mac|switch(?:ing)?\s+over|port(?:ing)?\s+(?:to|over))", re.I)),
    ("research", re.compile(r"\b(?:research\w*|check\w*|look(?:ing)?\s+into|investigat\w*|"
                            r"find\s+out|audit\w*|review\w*|survey\w*|compar\w*|measur\w*|"
                            r"diagnos\w*|trac(?:e|ing)|analy\w*|inventory|map(?:ping)?\b|"
                            r"scan\w*|read(?:ing)?\s+(?:the|its|their))", re.I)),
    ("document", re.compile(r"\b(?:docs?\b|document\w*|write[- ]?up|writ(?:e|ing)\s+up|handoff|"
                            r"draft\w*|summary|summar\w*|report\b|wiki|readme|notes\b|spec\b|"
                            r"plan\b|list\b|table\b)", re.I)),
    ("build", re.compile(r"\b(?:build\w*|built|fix\w*|implement\w*|code|coding|patch\w*|wir(?:e|"
                         r"ing)|feature|refactor\w*|merg\w*|tests?\b|testing|bug|rewrit\w*|"
                         r"mirror|kit\b|app\b|tool\b|script|parser|module|endpoint|function|"
                         r"page\b|screen\b|button|setting|helper\s+work|agent\s+work)", re.I)),
)


def kind_of(text: str, owner: str = "") -> str:
    t = str(text or "")
    name = re.escape(owner.strip()) if owner and owner.strip() else "the owner"
    for k, rx in _KIND_RES:
        if k == "waiting":
            rx = re.compile(rx.pattern.replace("OWNER", name), re.I)
        if rx.search(t):
            return k
    return "other"


def _kind2(subject: str, sentence: str, owner: str = "") -> str:
    """The subject decides; the whole sentence only when the subject names no kind."""
    k = kind_of(subject, owner)
    return k if k != "other" else kind_of(sentence, owner)


def words_of(text: str) -> set:
    """Significant word stems (first 5 letters) of a text, for matching a finish to an estimate.
    Ids like L-12, V-164, E-3 are kept whole."""
    t = str(text or "").lower()
    ids = set(re.findall(r"\b[a-z]{1,3}-\d+\b", t))
    out = set()
    for w in re.findall(r"[a-z][a-z'-]{2,}", t):
        w = w.strip("'-")
        if w in _STOP or len(w) < 4:
            continue
        out.add(w[:5])
    return out | ids


def quoted_words(text) -> list:
    """The double-quoted passages of a reply or fleet message, lower case, one space apart."""
    return [" ".join(q.strip("\"\u201c\u201d").casefold().split())
            for q in _QUOTE.findall(str(text or ""))]


def _echoes_quote(phrase: str, quoted: list) -> bool:
    """A duration the message also quotes is someone else's words said again, mostly the owner's
    ("any ask he could settle in under two minutes" after quoting his "under two minutes"): never
    the sender's estimate. The operator's fleet messages on Dec 10 (E-8 to E-31) and Dec 12."""
    p = " ".join(str(phrase or "").casefold().split()).strip(" .,;:")
    return bool(p) and any(re.search(r"(?<!\w)" + re.escape(p) + r"(?!\w)", q) for q in quoted)


def detect(text, now: float = None, owner: str = "", audience: str = "owner") -> list:
    """The estimates kept from one reply: [{text, phrase, low_min, high_min, due_ts, start_ts,
    later, subject, context, kind, confidence, why, effort, hedge}], in reading order. The same
    sentence and phrase twice counts once."""
    now = time.time() if now is None else float(now)
    sents = sentences(text)
    context = sents[0][:200] if sents else ""
    out, seen = [], set()
    quoted = quoted_words(text)
    for c in candidates(text, now, owner, audience):
        if c["confidence"] < STORE_MIN or c["high_min"] is None:
            continue
        if _echoes_quote(c["phrase"], quoted):
            continue
        key = (c["sentence"], c["phrase"].lower())
        if key in seen:
            continue
        seen.add(key)
        subject = subject_of(c["sentence"], c["span"])
        if not subject or re.match(r"(?i)of\b", subject):  # "Should take a day.": the
            # sentence before says what
            i = sents.index(c["sentence"]) if c["sentence"] in sents else 0
            prev = sents[i - 1] if i > 0 else ""
            subject = " ".join(_trim(prev).split()[:SUBJECT_MAX_WORDS]) if prev else ""
        out.append({"text": c["sentence"][:TEXT_MAX], "phrase": c["phrase"].strip(" .,;:")[:80],
                    "low_min": c["low_min"], "high_min": c["high_min"], "due_ts": c["due_ts"],
                    "start_ts": c["start_ts"], "later": c["later"], "subject": subject,
                    "context": context, "kind": _kind2(subject, c["sentence"], owner),
                    "confidence": c["confidence"], "why": c["why"], "effort": c["effort"],
                    "hedge": c["hedge"]})
    return out


# ---------------------------------------------------------------------------------------------
# the ledger

def ledger_path(fleet_dir) -> Path:
    return Path(fleet_dir) / FILE


def read(path) -> list:
    """Every well-formed row, oldest first. Never raises."""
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
        if isinstance(d, dict) and d.get("type"):
            out.append(d)
    return out


def _max_id(rows: list) -> int:
    n = 0
    for r in rows:
        m = re.fullmatch(r"E-(\d+)", str(r.get("id") or ""))
        if m and r.get("type") == "estimate":
            n = max(n, int(m.group(1)))
    return n


def add(path, rows: list) -> list:
    """Append rows (estimate rows without an id get the next E-n) under the ledger's lock; the
    file is kept at mode 600. Returns the rows as written."""
    import fcntl
    if not rows:
        return []
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    lock = p.parent / LOCK_FILE
    with open(lock, "a") as lf:
        fcntl.flock(lf, fcntl.LOCK_EX)
        try:
            n = _max_id(read(p))
            out = []
            for r in rows:
                r = dict(r)
                if r.get("type") == "estimate" and not r.get("id"):
                    n += 1
                    r["id"] = f"E-{n}"
                out.append(r)
            fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
            try:
                os.fchmod(fd, 0o600)
                os.write(fd, "".join(json.dumps(r, ensure_ascii=False, separators=(",", ":"))
                                     + "\n" for r in out).encode())
            finally:
                os.close(fd)
            return out
        finally:
            fcntl.flock(lf, fcntl.LOCK_UN)


def local_iso(ts: float) -> str:
    return datetime.fromtimestamp(float(ts)).astimezone().isoformat(timespec="seconds")


def _same(a, b) -> bool:
    return str(a or "").casefold() == str(b or "").casefold()


def fold(rows: list) -> dict:
    """{id: estimate} with its current state: status open|done|wrong|given-up, finished_ts, how,
    evidence, asks [{ts, try}], answered_ts (last answer of the agent), no_answers, tries (asks
    since the last answer), span_start and span_s (the estimate's clock: re-estimates move it),
    reestimates."""
    est = {}
    for r in rows or []:
        t, i = r.get("type"), r.get("id")
        if t == "estimate" and i:
            e = dict(r)
            start = float(e.get("start_ts") or e.get("ts") or 0)
            span = _span_s(e, start)
            e.update(status="open", finished_ts=None, how="", evidence="", asks=[],
                     answered_ts=None, no_answers=[], tries=0, span_start=start, span_s=span,
                     reestimates=[])
            est[i] = e
            continue
        e = est.get(i)
        if not e:
            continue
        ts = float(r.get("ts") or 0)
        if t == "done" and e["status"] in ("open", "given-up"):
            e.update(status="done", finished_ts=float(r.get("finished_ts") or ts),
                     how=r.get("how") or "", evidence=r.get("evidence") or "")
            if r.get("how") == "agent":
                e["answered_ts"] = ts
        elif t == "not-done" and e["status"] == "open":
            e["answered_ts"] = ts
            e["reestimates"].append({k: r.get(k) for k in ("ts", "new_low_min", "new_high_min",
                                                           "new_due_ts", "why")})
            if r.get("new_due_ts"):
                e["span_start"], e["span_s"] = ts, max(60.0, float(r["new_due_ts"]) - ts)
            elif r.get("new_high_min"):
                e["span_start"], e["span_s"] = ts, max(60.0, float(r["new_high_min"]) * 60)
            e["tries"] = 0
        elif t == "wrong":
            e.update(status="wrong", evidence=r.get("why") or "")
            e["answered_ts"] = ts
        elif t == "ask":
            e["asks"].append({"ts": ts, "try": r.get("try")})
            e["tries"] += 1
        elif t == "no-answer":
            e["no_answers"].append(r.get("try"))
        elif t == "given-up" and e["status"] == "open":
            e["status"] = "given-up"
    return est


def _span_s(e: dict, start: float) -> float:
    if e.get("due_ts"):
        return max(60.0, float(e["due_ts"]) - start)
    return max(60.0, float(e.get("high_min") or 0) * 60)


def point_min(e: dict) -> float:
    """The estimate as one number: the middle of its range (a deadline: its time from the start)."""
    start = float(e.get("start_ts") or e.get("ts") or 0)
    if e.get("due_ts"):
        return max(1.0, (float(e["due_ts"]) - start) / 60)
    lo, hi = float(e.get("low_min") or 0), float(e.get("high_min") or 0)
    return max(0.5, (lo + hi) / 2 if lo else hi)


def results(state: dict) -> list:
    """The finished estimates: [{id, agent, kind, said_min, low_min, high_min, actual_min, ratio,
    late, how, ts, subject}], oldest first."""
    out = []
    for e in sorted(state.values(), key=lambda x: float(x.get("ts") or 0)):
        if e.get("status") != "done" or not e.get("finished_ts"):
            continue
        if e.get("revises") and (state.get(e["revises"]) or {}).get("status") == "done":
            continue  # a new time for work already counted: its first estimate carries the record
        start = float(e.get("start_ts") or e.get("ts") or 0)
        actual = (float(e["finished_ts"]) - start) / 60
        if actual <= 0:
            continue
        p = point_min(e)
        hi = (float(e["due_ts"]) - start) / 60 if e.get("due_ts") else float(e.get("high_min") or p)
        out.append({"id": e["id"], "agent": e.get("agent"), "kind": e.get("kind") or "other",
                    "said_min": round(p, 1), "low_min": e.get("low_min"), "high_min": round(hi, 1),
                    "actual_min": round(actual, 1), "ratio": round(actual / p, 2),
                    "late": actual > hi * 1.1, "how": e.get("how"), "ts": e.get("ts"),
                    "subject": e.get("subject") or ""})
    return out


def _q(vals: list, q: float) -> float:
    v = sorted(vals)
    if not v:
        return 0.0
    k = (len(v) - 1) * q
    f = int(k)
    c = min(f + 1, len(v) - 1)
    return v[f] + (v[c] - v[f]) * (k - f)


def _stats(rs: list) -> dict:
    ratios = [r["ratio"] for r in rs]
    return {"n": len(rs), "median_ratio": round(median(ratios), 2) if ratios else None,
            "spread": [round(_q(ratios, 0.25), 2), round(_q(ratios, 0.75), 2)] if ratios else None,
            "on_time": round(sum(1 for r in rs if not r["late"]) / len(rs), 2) if rs else None,
            "worst": [{k: r[k] for k in ("id", "agent", "kind", "said_min", "actual_min", "ratio",
                                         "subject")}
                      for r in sorted(rs, key=lambda r: -r["ratio"])[:3]]}


def record(state: dict, agent: str = "") -> dict:
    """{"all": stats, "by_agent": {agent: {"all": stats, "by_kind": {kind: stats}}}, "by_kind":
    {kind: stats}} over finished estimates (one agent's only with agent)."""
    rs = [r for r in results(state) if not agent or _same(r["agent"], agent)]
    by_agent = {}
    for r in rs:
        by_agent.setdefault(r["agent"], []).append(r)
    by_kind = {}
    for r in rs:
        by_kind.setdefault(r["kind"], []).append(r)
    return {"all": _stats(rs),
            "by_kind": {k: _stats(v) for k, v in sorted(by_kind.items())},
            "by_agent": {a: {"all": _stats(v),
                             "by_kind": {k: _stats([r for r in v if r["kind"] == k])
                                         for k in sorted({r["kind"] for r in v})}}
                         for a, v in sorted(by_agent.items(), key=lambda kv: str(kv[0]).lower())}}


def calibration(state: dict, agent: str, kind: str, min_n: int = CAL_MIN_N) -> dict | None:
    """The agent's usual ratio for this kind of work (or for all its work when the kind has too
    few): {ratio, n, scope}, or None with fewer than min_n finished estimates."""
    mine = [r for r in results(state) if _same(r["agent"], agent)]
    k = [r for r in mine if r["kind"] == kind]
    use, scope = (k, kind) if len(k) >= min_n else (mine, "all") if len(mine) >= min_n else (None, "")
    if not use:
        return None
    return {"ratio": round(median(r["ratio"] for r in use), 2), "n": len(use), "scope": scope}


def calibrated(est: dict, cal: dict | None) -> dict | None:
    if not cal:
        return None
    r = float(cal["ratio"])
    out = dict(cal)
    if est.get("low_min") is not None:
        out["low_min"] = round(float(est["low_min"]) * r, 1)
    if est.get("high_min") is not None:
        out["high_min"] = round(float(est["high_min"]) * r, 1)
    return out


def _times(r: float) -> str:
    return f"{r:.1f}".rstrip("0").rstrip(".")


def note_line(cal: dict | None) -> str:
    """The one line fed back to an agent whose estimates miss ("" when on target or unknown)."""
    if not cal:
        return ""
    r = float(cal["ratio"])
    if ON_TARGET[0] <= r <= ON_TARGET[1]:
        return ""
    work = "your work" if cal.get("scope") in ("all", "", None) else \
        KIND_WORDS.get(cal["scope"], cal["scope"])
    if r > 1:
        how = f"run about {_times(r)} times longer than you say"
    else:
        how = f"finish in about {_times(r)} of the time you say"
    return (f"[estimates] Your time estimates for {work} {how} ({cal['n']} finished, tracked by "
            f"the fleet). When you give a time, say the corrected one; read estimate_times first.")


def pending_note(rows: list, agent: str) -> str:
    """The calibration line waiting for this agent's next prepare or start message ("" none)."""
    last_note = None
    for r in rows or []:  # ledger order: a note-sent after the note consumes it
        if not _same(r.get("agent"), agent):
            continue
        if r.get("type") == "note":
            last_note = r
        elif r.get("type") == "note-sent":
            last_note = None
    return str(last_note.get("line") or "") if last_note else ""


# ---------------------------------------------------------------------------------------------
# finishes

_DONE = re.compile(
    r"\b(?:done|finished|complete(?:d)?|merged|live|deployed|shipped|pushed|landed|in\s+place|"
    r"ready|built|fixed|published|installed|committed|wrapped\s+up|is\s+in|are\s+in|went\s+in|"
    r"passed|up\s+and\s+running|rolled\s+out|out\s+now)\b", re.I)
_NOT_DONE = re.compile(
    r"\b(?:not|n't|never|yet|will|'ll|once|when|until|after|before|if|unless|should|would|could|"
    r"going\s+to|soon|almost|nearly|still|about\s+to|waits?|waiting|queued|pending|tomorrow|"
    r"tonight|next|later|is\s+it|are\s+they|whether|half|partly|partially)\b", re.I)


_PREPARE_ACK = re.compile(r"^\s*(?:\[quiet\]\s*)?(?:opening ready|nothing for him|opening not "
                          r"kept)\s*[.!]?\s*$", re.I | re.M)
_STRONG_DONE = re.compile(r"\b(?:done|finished|complete(?:d)?|merged|live|deployed|shipped|landed|"
                          r"published|installed|fixed|rolled\s+out|wrapped\s+up)\b", re.I)


_DEPLOYED = re.compile(r"\b(?:live|deployed|shipped|published|installed|rolled\s+out|out\s+now|"
                       r"on\s+(?:your|the|his)\s+(?:phone|iphone))\b", re.I)


def _clause_at(s: str, a: int, b: int) -> str:
    """The clause around s[a:b]: back to the last , ; : or ' but ', on to the next."""
    left = s[:a]
    cut = max(left.rfind(","), left.rfind(";"), left.rfind(":"), left.rfind(" but "))
    m = re.search(r"[,;:]|\sbut\s", s[b:])
    return s[cut + 1 if cut >= 0 else 0: b + (m.start() if m else len(s) - b)]


def done_sentences(text, owner: str = "") -> list:
    """(index, sentence, clause) for each sentence of a reply that reports something finished: a
    finish word not after a future or negating word, not a question, not itself an estimate, and
    never the round's prepare acknowledgement ("Opening ready.")."""
    out = []
    now = time.time()
    for i, s in enumerate(sentences(_PREPARE_ACK.sub(" ", str(text or "")))):
        m = _DONE.search(s)
        if not m:
            continue
        head = _words_tail(s[:m.start()], 7)
        if _NOT_DONE.search(head) or s.rstrip().endswith("?"):
            continue
        if any(c["confidence"] >= STORE_MIN for c in candidates(s, now, owner)):
            continue
        clause = _clause_at(s, m.start(), m.end())
        if _NOT_DONE.search(clause[clause.lower().find(m.group(0).lower()):]):
            continue  # "merged, and reaches the phone with the next update": not there yet
        out.append((i, s, clause))
    return out


def match_done(state: dict, agent: str, session: str, text, now: float, turn: str = "",
               owner: str = "") -> list:
    """Done rows for the agent's open estimates that this reply reports finished. A finish names
    the work: two words of the estimate's subject in the clause that says it finished (an id like
    L-12 counts as two). Weaker ("reply-weak"): the agent's only open estimate in this session,
    and the reply opens with a short sentence that says it finished ("Done.", "It's merged.")."""
    opens = [e for e in state.values() if e.get("status") == "open" and _same(e.get("agent"), agent)
             and float(e.get("ts") or 0) < now - 30]
    if not opens:
        return []
    dones = done_sentences(text, owner)
    if not dones:
        return []
    out, closed = [], set()
    for idx, s, clause in dones:
        dw = words_of(clause)
        scored = []
        for e in opens:
            if e["id"] in closed:
                continue
            if e.get("kind") == "deploy" and not _DEPLOYED.search(clause):
                continue  # merged is not on the phone yet
            shared = words_of(e.get("subject") or "") & dw
            ov = len(shared) + sum(1 for w in shared if "-" in w and w[-1].isdigit())
            if ov >= 2:
                scored.append((ov, e))
        if scored:
            best = max(o for o, _ in scored)
            for o, e in scored:
                if o == best:
                    closed.add(e["id"])
                    out.append({"type": "done", "id": e["id"], "ts": now, "finished_ts": now,
                                "how": "reply", "evidence": s[:TEXT_MAX], "turn": turn,
                                "overlap": o})
    if not out:
        mine = [e for e in opens if _same(e.get("session"), session)] if session else []
        first = dones[0]
        e = mine[0] if len(mine) == 1 else {}
        soon = e and now - float(e.get("span_start") or e.get("ts") or 0) <= \
            max(WEAK_WINDOW_MIN_S, 3 * float(e.get("span_s") or 0))
        if soon and first[0] == 0 and len(first[1].split()) <= 12 and \
                _STRONG_DONE.search(first[1]):
            e = mine[0]
            out.append({"type": "done", "id": e["id"], "ts": now, "finished_ts": now,
                        "how": "reply-weak", "evidence": first[1][:TEXT_MAX], "turn": turn,
                        "overlap": 0})
    return out


def scan(rows: list, text, now: float, agent: str, machine: str = "", session: str = "",
         turn: str = "", owner: str = "", source: str = "reply", to: str = "owner",
         quiet: bool = False, min_n: int = CAL_MIN_N) -> list:
    """The new ledger rows for one reply (or fleet message) of one agent: done rows for its open
    estimates this reply reports finished, then one estimate row per estimate in it (with the
    agent's calibrated range when it has a record), and a note row when that record is off and no
    note is waiting. A reply already scanned (same turn, sentence and phrase) adds nothing."""
    if not agent or not str(text or "").strip():
        return []
    state = fold(rows)
    new = match_done(state, agent, session, text, now, turn, owner)
    seen = {(e.get("turn") or "", e.get("text"), e.get("phrase")) for e in state.values()
            if _same(e.get("agent"), agent) and (turn or float(e.get("ts") or 0) > now - 600)}
    note = ""
    for f in detect(text, now, owner):
        if (turn or "", f["text"], f["phrase"]) in seen:
            continue
        row = {"type": "estimate", "ts": round(now, 3), "at": local_iso(now), "agent": agent,
               "machine": machine, "session": session, "turn": turn, "source": source, "to": to,
               "quiet": bool(quiet)}
        row.update({k: v for k, v in f.items() if v not in (None, "", False) or k in
                    ("low_min", "high_min")})
        sw = words_of(f["subject"])
        for e in state.values():  # a new time for something it estimated before
            if e.get("status") == "open" and _same(e.get("agent"), agent) and \
                    len(words_of(e.get("subject") or "") & sw) >= 2:
                row["revises"] = e["id"]
                break
        cal = calibration(state, agent, f["kind"], min_n)
        c = calibrated(f, cal)
        if c:
            row["calibrated"] = c
            line = note_line(cal)
            if line and not note and not pending_note(rows, agent):
                note = line
        new.append(row)
    if note:
        new.append({"type": "note", "agent": agent, "ts": round(now, 3), "line": note})
    return new


# ---------------------------------------------------------------------------------------------
# the check: what the fleet asks the agents

def overdue(state: dict, now: float) -> list:
    """Open estimates past their high end (plus the grace), oldest first."""
    out = []
    for e in sorted(state.values(), key=lambda x: float(x.get("ts") or 0)):
        if e.get("status") != "open":
            continue
        if now > _ask_due(e, 1):
            out.append(e)
    return out


def _grace(span: float) -> float:
    return max(GRACE_MIN_S, 0.1 * span)


def _ask_due(e: dict, k: int) -> float:
    start = float(e.get("span_start") or e.get("ts") or 0)
    if e.get("later") and not e.get("start_ts") and not e.get("reestimates"):
        start += LATER_START_S
    span = float(e.get("span_s") or 60)
    return start + k * span + _grace(span)


def plan_check(state: dict, rows: list, now: float, cfg: dict = None) -> dict:
    """What one check does (pure): {"ask": {agent: [estimate]}, "machines": {agent: machine},
    "no_answer": [{id, try}], "give_up": [id], "held": {agent: why}}."""
    cfg = dict(cfg or {})
    spacing = float(cfg.get("agent_spacing_s", AGENT_SPACING_S))
    per_msg = int(cfg.get("per_message", PER_MESSAGE_MAX))
    max_msgs = int(cfg.get("messages_per_check", MESSAGES_PER_CHECK))
    ask_min = float(cfg.get("ask_min", ASK_MIN))
    last_msg = {}
    for r in rows or []:
        if r.get("type") == "ask":
            a = str(r.get("agent") or "").casefold()
            last_msg[a] = max(last_msg.get(a, 0.0), float(r.get("ts") or 0))
    no_answer, give_up, due = [], [], {}
    machines = {}
    for e in sorted(state.values(), key=lambda x: float(x.get("ts") or 0)):
        if e.get("status") != "open":
            continue
        asks = e.get("asks") or []
        last = asks[-1] if asks else None
        answered = e.get("answered_ts") and last and float(e["answered_ts"]) >= float(last["ts"])
        if last and not answered and now - float(last["ts"]) >= ANSWER_WAIT_S \
                and last.get("try") not in (e.get("no_answers") or []):
            no_answer.append({"id": e["id"], "try": last.get("try")})
            e = dict(e, no_answers=list(e.get("no_answers") or []) + [last.get("try")])
            if int(e.get("tries") or 0) >= ASK_TRIES:
                give_up.append(e["id"])
                continue
        if int(e.get("tries") or 0) >= ASK_TRIES or len(asks) >= ASK_TOTAL_MAX:
            continue
        if last and not answered and now - float(last["ts"]) < ANSWER_WAIT_S:
            continue  # waiting for its answer
        if float(e.get("confidence") or 0) < ask_min:
            continue
        k = int(e.get("tries") or 0) + 1
        if now < _ask_due(e, k):
            continue
        a = str(e.get("agent") or "")
        if not a:
            continue
        due.setdefault(a, []).append(dict(e, ask_try=k))
        machines.setdefault(a, e.get("machine") or "")
    ask, held = {}, {}
    for a, items in due.items():
        if len(ask) >= max_msgs:
            held[a] = "too many agents this check"
            continue
        if now - last_msg.get(a.casefold(), 0.0) < spacing:
            held[a] = "asked within the hour"
            continue
        ask[a] = items[:per_msg]
    return {"ask": ask, "machines": machines, "no_answer": no_answer, "give_up": give_up,
            "held": held}


def clock_words(ts: float, now: float) -> str:
    d = datetime.fromtimestamp(float(ts))
    t = d.strftime("%I:%M %p").lstrip("0")
    day = d.date()
    today = datetime.fromtimestamp(now).date()
    if day == today:
        return t
    if day == today - timedelta(days=1):
        return f"yesterday {t}"
    return d.strftime("%a %b ") + str(d.day) + " " + t


def span_words(minutes: float) -> str:
    m = float(minutes)
    if m < 90:
        return f"{int(round(m))} min"
    if m < 48 * 60:
        h = m / 60
        return f"{h:.1f}".rstrip("0").rstrip(".") + " hours"
    d = m / 1440
    return f"{d:.1f}".rstrip("0").rstrip(".") + " days"


def est_words(e: dict) -> str:
    """How the estimate was said: its own phrase ("about fifteen minutes", "by 3 PM")."""
    return str(e.get("phrase") or span_words(float(e.get("high_min") or 0)))


def ask_text(agent: str, items: list, now: float, owner: str = "", note: str = "") -> str:
    """The one fleet message that asks an agent about its estimates past their time."""
    who = owner or "the owner"
    lines = [f"[estimates] The fleet tracks your time estimates in code. "
             f"{'These are' if len(items) > 1 else 'This one is'} past the time you gave:"]
    for e in items:
        told = who if (e.get("to") or "owner") == "owner" else str(e.get("to"))
        ago = span_words((now - float(e.get("ts") or now)) / 60)
        subj = (e.get("subject") or e.get("text") or "it")[:120]
        lines.append(f"- {e['id']}: you told {told} \"{subj}\" would take {est_words(e)} "
                     f"(said {clock_words(float(e['ts']), now)}, {ago} ago). Is it done?")
    first = items[0]["id"] if items else "E-1"
    lines.append(f"Answer each with one tool call: estimate_result(id=\"{first}\", done=true, "
                 f"finished_at=\"2:40 PM\", note=\"...\") when it finished (finished_at may be "
                 f"\"now\" or \"20 minutes ago\"), or estimate_result(id=\"{first}\", done=false, "
                 f"new_estimate=\"30 minutes\", why=\"...\") when it is not, or "
                 f"estimate_result(id=\"{first}\", wrong=true, why=\"...\") when it was not a "
                 f"time for your own work. That call is all that is asked; no reply to {who} "
                 f"is needed (end with [quiet]).")
    if note:
        lines.append(note)
    return "\n".join(lines)


# ---------------------------------------------------------------------------------------------
# answers from the agent

def parse_finished(s, now: float) -> float | None:
    """When it finished: "", "now", "20 minutes ago", "an hour ago", "2:40 PM" (today, or
    yesterday when that is still ahead), an ISO time, or epoch seconds. None: unreadable."""
    w = " ".join(str(s or "").strip().lower().split())
    if w in ("", "now", "just now", "right now"):
        return now
    m = re.fullmatch(r"(?:about\s+|around\s+)?(" + _NUM + r")\s*(" + _UNITW + r"|h|m)\s+ago", w)
    if m:
        n, u = word_num(m.group(1)), _unit(m.group(2))
        if n is not None and u in _UNIT_MIN:
            return now - n * _UNIT_MIN[u] * 60
        return None
    m = re.fullmatch(r"(?:at\s+|about\s+|around\s+)?(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)", w)
    if m:
        hh, mm = int(m.group(1)) % 12, int(m.group(2) or 0)
        if m.group(3).startswith("p"):
            hh += 12
        d = datetime.fromtimestamp(now).replace(hour=hh, minute=mm, second=0, microsecond=0)
        if d.timestamp() > now + 60:
            d -= timedelta(days=1)
        return d.timestamp()
    try:
        return float(w) if re.fullmatch(r"\d{9,11}(?:\.\d+)?", w) else \
            datetime.fromisoformat(str(s).strip().replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def parse_new_estimate(s, now: float) -> dict | None:
    """"30 minutes", "another hour or two", "by 5 PM", "tomorrow" -> {low_min, high_min, due_ts}."""
    w = str(s or "").strip()
    if not w:
        return None
    for m in _DUR.finditer(w):
        if _is_ms(m):
            continue
        v = _minutes(m)
        if v:
            return {"low_min": round(v[0], 2), "high_min": round(v[1], 2), "due_ts": None}
    due = resolve_deadline(re.sub(r"^(?:by|before|at|around)\s+", "", w.lower()), now)
    if due:
        mins = round((due - now) / 60, 1)
        return {"low_min": mins, "high_min": mins, "due_ts": due}
    return None


# ---------------------------------------------------------------------------------------------
# for the owner

def _ratio_words(r: float) -> str:
    if ON_TARGET[0] <= r <= ON_TARGET[1]:
        return "were about on time"
    if r > 1:
        return f"took {_times(r)} times longer than said"
    return f"finished in {_times(r)} of the time said"


def summary_words(rows: list, now: float, days: float = 7, owner: str = "") -> str:
    """A short spoken paragraph: estimates given in the window, how each kind of work went (kinds
    with at least 2 finished), and how many are past their time."""
    state = fold(rows)
    since = now - days * 86400
    given = [e for e in state.values() if float(e.get("ts") or 0) >= since
             and e.get("status") != "wrong"]
    when = "This week" if days == 7 else "Today" if days <= 1 else f"In the last {int(days)} days"
    if not given:
        return f"{when} no agent gave a time estimate the fleet caught."
    fin = [r for r in results(state) if float(r.get("ts") or 0) >= since]
    parts = [f"{when} agents gave {len(given)} time estimate{'s' if len(given) != 1 else ''}"
             f", {len(fin)} finished with a time."]
    by_kind = {}
    for r in fin:
        by_kind.setdefault(r["kind"], []).append(r["ratio"])
    kinds = [(k, median(v), len(v)) for k, v in by_kind.items() if len(v) >= 2]
    kinds.sort(key=lambda x: -x[2])
    if kinds:
        bits = [f"{KIND_WORDS.get(k, k).replace('the owner', owner or 'you')} {_ratio_words(r)}"
                for k, r, _ in kinds[:3]]
        parts.append("; ".join(bits).capitalize() + ".")
    late = overdue(state, now)
    if late:
        parts.append(f"{len(late)} {'is' if len(late) == 1 else 'are'} past {'its' if len(late) == 1 else 'their'} "
                     f"time and not reported done.")
    return " ".join(parts)


def status_line(rows: list, now: float) -> str:
    """One line for the app: open, overdue, and the fleet's overall ratio."""
    state = fold(rows)
    opens = [e for e in state.values() if e.get("status") == "open"]
    late = overdue(state, now)
    rec = record(state)["all"]
    line = f"Estimates: {len(opens)} open, {len(late)} overdue"
    if rec["n"]:
        line += f"; finished ones took {_times(rec['median_ratio'])} times what was said ({rec['n']})"
    return line + "."
