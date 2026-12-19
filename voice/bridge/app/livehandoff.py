"""Live handoff (trial, 2026-11-29): the operator, or any agent, passes the owner to another session
like a host passing a microphone.

The owner, by voice: "As long as it feels like handing off. Real conversations, and as long as the
sessions announce themselves or are announced by the operator."

The fleet tools hand_to / hand_back (fleet/livehandoff.py) post here. One handoff is live at a
time: who holds him (to), who he goes back to (ret), the topic, the device, the chain of
sessions it passed through. The app switches through the agent switch (appswitch.py) with the
handoff id on the command, so the page waits for a gap in speech before it switches.

Return target: the session that started the chain. From the operator's queue that is the
operator; from any other agent it is that agent. A holder that hands him on (chained) keeps the
same return target, so a chain never loops and never strands him. Handing "on" to the return
session itself is refused: that is hand_back.

Ends: hand_back by the holder; "next" or "back to the operator" as the whole utterance (the page
posts /api/handoff/next; the bridge switches back, wakes the return session and asks the holder
for its summary); a deliberate switch of his own in the app (quiet, no speech); a newer handoff
by someone else (replaced); 60 minutes with no end (expired). A holder whose handoff ended
without its hand_back may still send the summary for 30 minutes: it goes quietly to the inbox
of its return session.

    GET  /api/handoff?device=&proto=  {ok, on, active, prepared, proto}  (the page says its protocol)
    POST /api/handoff                 {to:{session_id,name,machine}, caller:{...}, topic, device?, by, reason?}
    POST /api/handoff/back            {caller:{...}, summary}
    POST /api/handoff/next            {session_id, device, text}  (the page's safety net)
    POST /api/handoff/left            {session_id, device, by}    (he switched by himself)
    POST /api/handoff/cancel          {id, why}                   (the tool could not reach the agent)
    POST /api/handoff/prepare         {to:{...}, caller:{...}, topic}  (hand_prepare, or hand_to's next_agent)
    POST /api/handoff/unprepare       {session_id}                (the prepare message did not reach it)
    POST /api/handoff/ready           {caller:{...}, opening, voice?, speed?}  (hand_ready)
    POST /api/handoff/heard           {id, what}                  (the page: the agent's first words played)
    POST /api/handoff/noanswer        {id, session_id, device, check?}  (the page: nothing from the agent in time;
                                      409 engaged/working while he talked to it or its turn runs; check: ask only)

Prepared openings (2026-11-29, the owner after the first real use)
an agent asked ahead (prepare) gives its opening (who it is plus
its question) with hand_ready; the bridge keeps it per agent and topic, has the clip made in the
agent's voice at once, and the next handoff to that agent carries it: the page speaks it the
moment the switch lands, and the agent learns by a quiet inbox note (folded in with his answer)
that its opening was already said. At most MAX_PREPARED wait at a time (waking a big cold
session costs real usage); asked and never ready ones go after PREP_ASK_S, ready ones after
PREP_READY_S. A handoff that starts while its agent is still preparing (asked under PREP_LATE_S
ago) waits for the opening (spoken as soon as it comes); none within AWAIT_S, the agent is woken
to speak for itself.

Heard (2026-11-29, after a late opening was never played: the phone ran a page build from
before prepared openings, and the agent's reply was [quiet] as told, so he heard only the
thinking sound for 52 s): the bridge no longer trusts that the page said an opening. The page
posts /api/handoff/heard when the agent's first words (its opening or a reply) start playing; an
opening not heard HEARD_WAIT_S after he arrived, the agent is woken to say it itself as an
ordinary reply (spoken by any page build), and the handoff is marked unheard so the page never
says it too. The page's own dead-air guard (livehandoff.js NUDGE_MS, GIVE_UP_MS) says a short
line, then brings him back with /api/handoff/noanswer (logged as an end "no_answer").

No answer, Nov 29 night (a2b57e10e8c0 Sketch2CNC, 9b2db3b100cb CoinBot): both openings were
ready and the page said them, but the phone app was in the background with its turn handed to
the shell's background voice (BgVoice), armed for the operator's session only. Everything the
page said for the agent (the opening, the guard's lines, the agent's own reply a second after it
was woken) waited for his return, so he heard silence, then he was sent back. The page now moves
the shell to the agent it switched to (app.js bgFollow). Here: an opening not heard in time is
said by the bridge itself as an ordinary reply turn of the agent's session (say_turn), never by
waking the agent (it may be blocked, or slow); a page older than PROTO (it reports its protocol
with GET /api/handoff?device=&proto=) is never handed the opening: the bridge says it the same
way the moment the switch lands (logged stale_page). An agent whose terminal shows a menu or a
permission prompt is not put through or prepared (blocked_on_prompt, with the prompt in plain
words): he would only hear silence.

What he hears is what he sees (Nov 30, 8b7079015f60, CoinBot): the opening was spoken, but
the only copy in the agent's conversation was its [quiet] reply to the prepare message, folded
into a "Background" line, so the newest bubble he could see was last night's "Handed back.".
Now an opening the page played (heard "opening") or the bridge said is kept here (said) and
the agent's history (main.py transcript) carries it as a normal reply at the time it was said,
turn id "handoff-<id>", which the page also uses for the bubble it draws as the opening plays,
so a reload or a late history never shows it twice. "Handed over." / "Handed back." (words the
harness asks for after a hand tool) are never shown as a reply (relay.py, quietmode.py).

Coming back (same day: he left CoinBot for another session, came back by hand and talked to
it; its hand_back then only went quietly to the operator and he stayed where he was): a handoff
ended by his own switch (switched_away) or by the dead-air guard (no_answer) may RESUME for
RESUME_S: he is back on that agent's screen and talks to it (the page posts /api/handoff/resume),
so its replies are spoken and "next" works again. And a hand_back from such a handoff's agent
while the page shows that agent (pages report what they show: /api/handoff/view) is a real
return: he is switched back and the return session woken with the summary. Elsewhere, he is not
moved, and the tool says so.

Two return rules (Nov 30, after OKRbot answered his direct question and handed him straight
Each handoff has a kind:
  question  an agent put him through for a question (hand_to reason "question" or "offered").
            Its hand_back is allowed, except once right after he asked something of his own
            (his last words, not his first in the handoff, read as a question, and no reply of
            the holder's ended since): refused ("stay") and it becomes a visit.
  visit     he chose that agent: he asked for it (reason "asked"), or he came back to it himself
            (resume, or a late hand_back while he is on its screen), or it became one. hand_back
            only when his last words to it consent (consents): a back request (is_back_request:
            "next", "send me back", "back to the operator", "I'm done", ...) or a yes (is_yes)
            right after a reply of its that offered it (offers_return). Else refused ("ask_first").
The bridge reads his words from its own send path (main.py send -> heard_talk) and the agents'
finished replies from its event stream (SessionManager.taps -> reply_ended). The page's catch of
"next" (never sent to the agent) stays the main way back. Refusals are logged ("refused",
"kind_changed").

Only on his ask (Nov 30, setting handoffAuto, off by default: "a settings check mark that
enables agents to pass off to other agents automatically otherwise they can only transfer on
direct ask"): off, hand_to needs reason "asked" or "offered", and the bridge must have seen words
of his to the calling session in the last CONSENT_S; an "offered" whose last words start with a
no is refused (ask_refusal). On: as the trial worked before. hand_prepare moves nobody: always allowed.

Log: one line per start and per end in ~/.agentoperator/fleet/live-handoffs.jsonl (how it
ended, duration, kind). Setting liveHandoff (global, default on for the trial) turns it off.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import secrets
import time
from pathlib import Path
from typing import Callable

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from . import site

log = logging.getLogger("fleetvoice.livehandoff")
router = APIRouter()

SETTING = "liveHandoff"
MAX_S = 60 * 60          # a handoff nobody ended is over after this
LATE_S = 30 * 60         # a holder may still send its summary this long after the end
MAX_CHAIN = 6            # sessions one chain may pass through
SWITCH_WAIT_S = 15.0     # the start and the return wait this long for the page to switch
LOG_PATH = Path.home() / ".agentoperator" / "fleet" / "live-handoffs.jsonl"
PREP_ASK_S = 10 * 60     # an asked opening that never came is dropped after this
PREP_READY_S = 30 * 60   # a ready opening is kept this long (asked again: from then)
PREP_LATE_S = 3 * 60     # a handoff waits for an opening asked this recently
MAX_PREPARED = 2         # openings waiting at a time: the next one or two, never the queue
AWAIT_S = 25.0           # a late opening may take this long after the switch, then the agent speaks itself
HEARD_WAIT_S = 10.0      # an opening the page has not played this long after he arrived: the agent says it
# A runaway guard only: an opening longer than this is refused (too_long), never cut. Until Dec 10,
# 2026 it was 320 and cut long openings mid-word (the owner, 11:08 AM)
MAX_OPENING = 20000
PROTO = 2                # the page's handoff protocol; 2: it moves the shell's background voice to the agent
PAGE_SEEN_S = 12 * 3600  # a page's reported protocol counts this long
SCREEN_S = 6.0           # reading a target's terminal for a prompt takes at most this long
RESUME_S = 30 * 60       # a handoff he left by himself resumes when he comes back and talks this soon
RESUMABLE = {"switched_away", "no_answer"}  # ends that were not a goodbye
VIEW_S = 6 * 3600        # what a page reported it shows counts this long
SAID_KEEP = 60           # spoken openings kept for the agents' histories (the newest)
# His own switches away: the same set as the page's (web livehandoff.js LEFT_BY). "skip" (his skip press in
# Lightning round) since Dec 15, 2026: the page ended the handoff on it from Dec 8 but this book refused it,
# so the handoff stayed live here, every reload or return of the page took it up again, and the round held
# his sends ("stay handoff") at four stops on Dec 14, 11:24 to 11:41 PM.
DELIBERATE = {"tap", "row", "chip", "banner", "swipe", "pin", "create", "voice", "wake", "button", "intent", "skip"}
AUTO_SETTING = "handoffAuto"  # on: agents may hand him over on their own; off (default): only on his ask
REASONS = ("question", "offered", "asked")
# Cold handoff (Dec 16, 10:09 PM, 2DBot)
# no prepared opening, so the agent is woken with the brief and needs seconds to answer
# (2DBot: 6.5 s). The page's name line was swallowed (the app was in the background, so the
# shell's voice held the turn) and he heard only the thinking sound, then repeated himself. Now the
# bridge says one plain line the moment he arrives, as an ordinary turn of the agent's session
# (every page build and the shell's background voice speak it), and the agent's own opening
# follows when it comes. Its turn id ends in COMING_SUFFIX: never taken as the agent's first words.
COMING_LINE = "{name} is coming on the line."
COMING_SUFFIX = "-coming"
CONSENT_S = 5 * 60       # his words to the caller this recent can be his ask (handoffAuto off)
TALK_KEEP = 6            # his utterances kept per handoff
SEEN_KEEP = 60           # sessions whose last words / last reply are kept (memory only)

# Whole utterances that end a handoff, said to the holder. {ret} is the return session's name.
_LEAD = r"(?:(?:ok(?:ay)?|alright|all right|thanks|thank you|great|got it|cool|perfect)\s+)*"
_TAIL = r"(?:\s+please)?"
_FIXED = [
    r"next", r"next one", r"next item", r"next question", r"next please", r"go next", r"on to the next(?: one)?",
    r"(?:go |take me |put me |send me )?back to (?:the )?operator",
    r"(?:that'?s all|that is all|i'?m done|we'?re done|done)(?:\s+(?:next|for now))?",
]


def _norm_text(s: str) -> str:
    s = re.sub(r"[^a-z0-9' ]+", " ", str(s or "").lower().replace("’", "'"))
    return re.sub(r"\s+", " ", s).strip()


def is_return_phrase(text: str, ret_name: str = "") -> bool:
    """True when the whole utterance asks to go back: "next", "back to the operator", "okay,
    next", "back to <return name>". Anything longer is a message for the agent."""
    t = _norm_text(text)
    if not t or len(t) > 60:
        return False
    alts = list(_FIXED)
    n = _norm_text(ret_name)
    if n and n != "operator":
        alts.append(rf"(?:go |take me |put me |send me )?back to (?:the )?{re.escape(n)}")
    return re.fullmatch(rf"{_LEAD}(?:{'|'.join(alts)}){_TAIL}", t) is not None


# -- the two return rules (Nov 30) and his ask (handoffAuto off): plain word checks, no model call
_BACK_ANY = [
    r"\b(?:send|take|put|hand|bring|get|pass)\s+me\s+back\b", r"\bgo(?:ing)?\s+back\s+to\b", r"\breturn\s+me\b",
    r"\bback\s+to\s+(?:the\s+)?(?:agent\s+)?operator\b",
    r"\b(?:that'?s all|that is all|i'?m done|we'?re done|that'?s it for now|done for now)\b",
    r"\b(?:bye|goodbye|good bye)\b",
]
_YES = (r"(?:yes|yeah|yep|yup|ya|sure|ok|okay|alright|all right|please|go ahead|do it|do that|sounds good|"
        r"that works|absolutely|definitely|of course|thanks|thank you|great|perfect|cool|let'?s do it|let'?s go|"
        r"please do|go for it|send me|put me through|put him on|put her on|put them on|yes please)")
_NO = r"^(?:no|nope|nah|not now|not yet|later|don'?t|do not|wait|hold on|never mind|nevermind)\b"
_OFFER = [r"\b(?:send|take|put|hand|bring|pass)\s+you\s+back\b", r"\breturn\s+you\b", r"\bgo\s+back\b",
          r"\bback\s+to\s+(?:the\s+)?(?:agent\s+)?operator\b"]
_ASKS = (r"^(?:(?:what|whats|what's|why|how|when|where|who|which|tell me|explain|remind me|any idea)|"
         r"(?:do|does|did)\s+(?:you|i|we|he|she|they)|"  # not "do it", "do the fill": answers
         r"(?:can|could|would|will|is|are|was|were|should|shall|have|has)\s+"
         r"(?:you|i|we|it|he|she|they|there|that|this|the|my|our|your))\b")


def is_back_request(text: str, ret_name: str = "") -> bool:
    """His words ask to go back: a return phrase (is_return_phrase), or a sentence that says it
    ("send me back", "back to the operator", "I'm done", "bye"), or a short one with "next"."""
    if is_return_phrase(text, ret_name):
        return True
    t = _norm_text(text)
    if not t:
        return False
    alts = list(_BACK_ANY)
    n = _norm_text(ret_name)
    if n and n != "operator":
        alts.append(rf"\bback\s+to\s+(?:the\s+)?{re.escape(n)}\b")
    if any(re.search(a, t) for a in alts):
        return True
    return len(t.split()) <= 5 and re.search(r"\bnext\b", t) is not None


def is_yes(text: str) -> bool:
    """The whole utterance is a yes ("yes", "sure, go ahead", "okay thanks", "yes please")."""
    t = _norm_text(text)
    return bool(t) and len(t.split()) <= 8 and re.fullmatch(rf"(?:{_YES}\s*)+", t) is not None


def is_no(text: str) -> bool:
    return re.match(_NO, _norm_text(text)) is not None


def offers_return(reply: str, ret_name: str = "") -> bool:
    """The agent's reply offered to send him back ("Want me to send you back to the operator?")."""
    t = _norm_text(reply)
    if not t:
        return False
    alts = list(_OFFER)
    n = _norm_text(ret_name)
    if n and n != "operator":
        alts.append(rf"\bback\s+to\s+(?:the\s+)?{re.escape(n)}\b")
    return any(re.search(a, t) for a in alts)


def is_own_question(text: str) -> bool:
    """His words ask something (a question mark, or a question opening: "what", "can you", "tell me")."""
    s = str(text or "").strip()
    return bool(s) and ("?" in s or re.match(_ASKS, _norm_text(s)) is not None)


def consents(talk: dict | None, ret_name: str = "") -> bool:
    """His last words to the holder let it hand him back: he asked to go back, or said yes right
    after its offer (talk["prior"]: the reply of the agent's that came just before his words)."""
    if not talk:
        return False
    if is_back_request(talk.get("text") or "", ret_name):
        return True
    return is_yes(talk.get("text") or "") and offers_return(talk.get("prior") or "", ret_name)


def kind_of(reason: str) -> str:
    """hand_to's reason -> the handoff's kind: "asked" (he asked for that agent) is a visit;
    "question" (the caller's or the agent's question) and "offered" (he said yes to that) are
    question handoffs."""
    return "visit" if reason == "asked" else "question"


def _who(d) -> dict:
    d = d if isinstance(d, dict) else {}
    clip = lambda v, n: re.sub(r"[\x00-\x1f\x7f]", "", str(v or ""))[:n].strip()  # noqa: E731
    return {"session_id": clip(d.get("session_id"), 128), "name": clip(d.get("name"), 80),
            "machine": clip(d.get("machine"), 40)}


def _same(a: dict, b: dict) -> bool:
    """The same session: by id, or by name on the same Mac (a /clear gives a persona a new id)."""
    if not a or not b:
        return False
    if a.get("session_id") and a.get("session_id") == b.get("session_id"):
        return True
    na, nb = _norm_text(a.get("name")), _norm_text(b.get("name"))
    return bool(na and na == nb and (a.get("machine") or "") == (b.get("machine") or ""))


_STOP = {"the", "a", "an", "and", "or", "of", "to", "on", "for", "about", "with", "in", "his", "her", "its", "is", "it"}


def _words(s: str) -> set:
    return {w for w in _norm_text(s).split() if w not in _STOP}


def same_topic(a: str, b: str) -> bool:
    """A prepared opening fits the handoff: either topic empty, one inside the other, or at
    least half the smaller one's words shared ("the vias" and "vias on card 2.3")."""
    na, nb = _norm_text(a), _norm_text(b)
    if not na or not nb or na in nb or nb in na:
        return True
    wa, wb = _words(a), _words(b)
    if not wa or not wb:
        return True
    return len(wa & wb) * 2 >= min(len(wa), len(wb))


def clean_opening(text: str, lines: bool = False) -> str:
    """An opening as the agent gave it: no marker, no wrapping quotes, never cut (too_long refuses one
    past MAX_OPENING). lines: its line breaks kept (a Lightning round opening may carry text in a
    copy block, Dec 10); else one line (a live handoff's opening)."""
    s = str(text or "")
    if lines:
        s = re.sub(r"[\x00-\x08\x0b-\x1f\x7f]", " ", s.replace("\r\n", "\n").replace("\r", "\n"))
        s = re.sub(r"^\s*\[(?:quiet|attention)\]\s*", "", s, flags=re.I)
        s = re.sub(r"\n{3,}", "\n\n", re.sub(r"[ \t]+\n", "\n", s)).strip()
    else:
        s = re.sub(r"[\x00-\x1f\x7f]", " ", s)
        s = re.sub(r"^\s*\[(?:quiet|attention)\]\s*", "", s, flags=re.I)
        s = re.sub(r"\s+", " ", s).strip()
    # Wrapping quotes only when they wrap it: until Dec 10 a closing quote of a quoted text
    # ('Shall I pin this: "Hey team, ..."') was stripped by itself.
    for a, b in (('"', '"'), ("“", "”")):
        if len(s) > 1 and s.startswith(a) and s.endswith(b) and a not in s[1:-1] and b not in s[1:-1]:
            s = s[1:-1].strip()
    from . import shownnames  # an agent's former name never reaches him in an opening (Dec 12)
    return shownnames.shown(s, "opening")


def too_long(text: str) -> bool:
    """An opening past the runaway guard: refused with a plain reason, never cut."""
    return len(str(text or "")) > MAX_OPENING


TOO_LONG = (f"Your opening is longer than {MAX_OPENING} characters. Nothing was kept: give a shorter one "
            "(the long text can go in your chat, and the opening can point to it).")


def synth_speed(speed) -> float:
    """The speed the page makes a clip at for a saved speed (web/voicespeed.js synthSpeed): the
    key the page asks /api/tts with, so a clip made ahead is a cache hit."""
    try:
        s = float(speed)
    except (TypeError, ValueError):
        s = 1.0
    s = round(min(4.0, max(0.5, s)), 3)
    return round(min(2.0, s, max(1.25, s / 3.2)), 3)


def view(h: dict | None, now: float | None = None) -> dict | None:
    if not h:
        return None
    out = {k: h[k] for k in ("id", "to", "ret", "by_session", "topic", "device", "chain", "started",
                             "opening", "awaiting", "arrived", "heard", "unheard", "stale", "resumed", "ended",
                             "how", "kind", "reason", "visit_why", "talk_n", "coming") if k in h}
    out["age_s"] = round((now or time.time()) - h["started"])
    return out


def _iso(at: float) -> str:
    """A transcript-style time ("2026-11-30T16:21:05.641Z") for a time in seconds."""
    from datetime import datetime, timezone
    ms = int(round(at * 1000))
    return datetime.fromtimestamp(ms // 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + f"{ms % 1000:03d}Z"


def _ts_s(ts) -> float | None:
    from datetime import datetime
    try:
        return datetime.fromisoformat(str(ts).replace("Z", "+00:00")).timestamp()
    except (TypeError, ValueError):
        return None


def opening_item(e: dict, skew: float = 0.0) -> dict:
    """A spoken opening as a history item of the agent's session: a normal reply (never quiet),
    turn id "handoff-<id>" (the page's bubble of it has the same, so it is drawn once).
    skew: the agent's Mac's clock minus this one (its history is in its own time)."""
    if e.get("tag") == "round":  # a live Lightning round opening (liveround.py): its own small tag
        return {"role": "assistant", "text": e["text"], "ts": _iso(float(e["at"]) - float(skew or 0)),
                "turn_id": f"handoff-{e['hid']}", "round_opening": True}
    return {"role": "assistant", "text": e["text"], "ts": _iso(float(e["at"]) - float(skew or 0)),
            "turn_id": f"handoff-{e['hid']}", "handoff_opening": True}


def merge_openings(items: list[dict], said: list[dict], skew: float = 0.0, full: bool = False) -> list[dict]:
    """The history with the openings said to this session in place by time (oldest first). One
    from before the window (full: the history was cut at its limit) is left out."""
    if not said:
        return items
    out = list(items)
    first = next((t for t in (_ts_s(i.get("ts")) for i in out) if t is not None), None)
    for e in sorted(said, key=lambda x: x["at"]):
        it = opening_item(e, skew)
        at = _ts_s(it["ts"])
        if any(i.get("turn_id") == it["turn_id"] for i in out):
            continue
        if full and first is not None and at < first:
            continue
        k = len(out)
        while k > 0:
            t = _ts_s(out[k - 1].get("ts"))
            if t is None or t <= at:
                break
            k -= 1
        out.insert(k, it)
    return out


class HandoffBook:
    """The live handoff and the recently ended ones. Kept in path (a bridge restart keeps it)."""

    def __init__(self, path: Path | None = None, log_path: Path | None = LOG_PATH, clock: Callable[[], float] = time.time):
        self.path, self.log_path, self.clock = path, log_path, clock
        self.active: dict | None = None
        self.recent: list[dict] = []
        self.prepared: dict[str, dict] = {}  # session id -> {to, by, topic, asked, opening, ready_at}
        self.pages: dict[str, dict] = {}  # device id -> {proto, at, sid, sid_at}: what its page reported
        self.said: list[dict] = []  # openings spoken: {sid, hid, text, at}, for the agents' histories
        self.talks: dict[str, dict] = {}    # session id -> his last words to it {text, at, prior} (memory)
        self.replies: dict[str, dict] = {}  # session id -> its last finished reply {text, at} (memory)
        self._load()

    # -- storage
    def _load(self) -> None:
        if not self.path:
            return
        try:
            d = json.loads(Path(self.path).read_text())
        except (OSError, ValueError):
            return
        if isinstance(d, dict):
            self.active = d.get("active") if isinstance(d.get("active"), dict) else None
            self.recent = [r for r in d.get("recent") or [] if isinstance(r, dict)][-20:]
            p = d.get("prepared")
            self.prepared = {k: v for k, v in p.items() if isinstance(v, dict) and isinstance(v.get("to"), dict)} \
                if isinstance(p, dict) else {}
            g = d.get("pages")
            self.pages = {k: v for k, v in g.items() if isinstance(v, dict)} if isinstance(g, dict) else {}
            self.said = [x for x in d.get("said") or [] if isinstance(x, dict) and x.get("sid") and x.get("text")
                         and x.get("hid") and isinstance(x.get("at"), (int, float))][-SAID_KEEP:]

    def _save(self) -> None:
        if not self.path:
            return
        try:
            Path(self.path).write_text(json.dumps({"active": self.active, "recent": self.recent[-20:], "prepared": self.prepared,
                                                   "pages": self.pages, "said": self.said[-SAID_KEEP:]}))
        except OSError:
            pass

    def _log(self, row: dict) -> None:
        if not self.log_path:
            return
        try:
            Path(self.log_path).parent.mkdir(parents=True, exist_ok=True)
            with Path(self.log_path).open("a") as f:
                f.write(json.dumps({"ts": self.clock(), **row}) + "\n")
        except OSError:
            pass

    # -- state
    def current(self) -> dict | None:
        h = self.active
        if h and self.clock() - h["started"] >= MAX_S:
            self._end("expired")
        return self.active

    def _end(self, how: str, summary: str = "") -> dict | None:
        h = self.active
        if not h:
            return None
        now = self.clock()
        done = dict(h, ended=now, how=how, summary_sent=bool(summary))
        self.active = None
        self.recent = (self.recent + [done])[-20:]
        self._save()
        self._log({"event": "end", "id": h["id"], "to": h["to"].get("name") or h["to"]["session_id"],
                   "ret": h["ret"].get("name") or h["ret"]["session_id"], "topic": h.get("topic"),
                   "how": how, "duration_s": round(now - h["started"]), "summary": summary[:300] or None,
                   "chain": len(h.get("chain") or []), "kind": h.get("kind") or "question",
                   "visit_why": h.get("visit_why")})
        log.info("handoff %s to %s ended: %s after %ds", h["id"], h["to"].get("name"), how, round(now - h["started"]))
        return done

    # -- pages
    def page_seen(self, device: str, proto) -> None:
        """A page reported the handoff protocol it speaks (GET /api/handoff?device=&proto=)."""
        device = re.sub(r"[^A-Za-z0-9_.:-]", "", str(device or ""))[:64]
        if not device:
            return
        try:
            p = int(proto)
        except (TypeError, ValueError):
            p = 0
        old = self.pages.get(device) or {}
        self.pages[device] = {**old, "proto": p, "at": self.clock()}
        if old.get("proto") != p or self.clock() - float(old.get("at") or 0) > 600:
            self._save()

    def page_view(self, device: str, sid: str, kind: str = "") -> bool:
        """A page reported the session it shows now (each switch: POST /api/handoff/view). kind:
        what the page runs on ("phone", "mac", "desktop"; web/mirror.js deviceKind), kept so a
        mirroring computer can follow the phone (V-132). True when the session changed."""
        device = re.sub(r"[^A-Za-z0-9_.:-]", "", str(device or ""))[:64]
        sid = str(sid or "")[:128]
        if not device:
            return False
        e = self.pages.setdefault(device, {"proto": 0, "at": 0})
        changed = e.get("sid") != sid
        e["sid"], e["sid_at"] = sid, self.clock()
        k = re.sub(r"[^a-z]", "", str(kind or ""))[:12]
        if k and e.get("kind") != k:
            e["kind"] = k
            changed = True
        if changed:
            self._save()
        return changed

    def phone_view(self, active_id: str = "") -> dict | None:
        """The session "the phone" shows (V-132): the active device's page when it is a phone,
        else the phone page that reported last. {device, session_id, at} or None."""
        phones = {k: v for k, v in self.pages.items() if v.get("kind") == "phone" and v.get("sid")}
        if not phones:
            return None
        dev = active_id if active_id in phones else max(phones, key=lambda k: float(phones[k].get("sid_at") or 0))
        e = phones[dev]
        return {"device": dev, "session_id": e["sid"], "at": float(e.get("sid_at") or 0)}

    def viewing(self, device: str = "") -> str:
        """The session the app shows now: that device's page, else the page that reported last.
        "" when not known (no report lately)."""
        now = self.clock()
        fresh = {k: v for k, v in self.pages.items() if v.get("sid") and now - float(v.get("sid_at") or 0) < VIEW_S}
        if device and device in fresh:
            return fresh[device]["sid"]
        best = max(fresh.values(), key=lambda v: float(v.get("sid_at") or 0), default=None)
        return best["sid"] if best else ""

    # -- what he heard
    def _said(self, h: dict, text: str) -> None:
        """An opening was spoken to him: kept so the agent's history shows it (merge_openings)."""
        if not text or any(x.get("hid") == h["id"] for x in self.said):
            return
        self.said = (self.said + [{"sid": h["to"]["session_id"], "hid": h["id"], "text": text,
                                   "at": self.clock()}])[-SAID_KEEP:]

    def said_extra(self, sid: str, key: str, text: str, tag: str = "") -> bool:
        """An opening spoken to him outside a handoff (the live Lightning round, liveround.py): kept
        for the agent's history the same way, under turn id "handoff-<key>"; tag marks its kind."""
        text = clean_opening(text, lines=True)
        if not sid or not key or not text or any(x.get("hid") == key for x in self.said):
            return False
        self.said = (self.said + [{"sid": sid, "hid": key, "text": text, "at": self.clock(),
                                   **({"tag": tag} if tag else {})}])[-SAID_KEEP:]
        self._save()
        return True

    def said_for(self, sid: str) -> list[dict]:
        return [x for x in self.said if x.get("sid") == sid]

    def page_proto(self, device: str) -> int:
        """The handoff protocol of the device's page; 0 when it never said (a page from before PROTO 2)."""
        e = self.pages.get(str(device or "")) or {}
        if not e or self.clock() - float(e.get("at") or 0) > PAGE_SEEN_S:
            return 0
        try:
            return int(e.get("proto") or 0)
        except (TypeError, ValueError):
            return 0

    # -- his words and the agents' replies (the return rules, his ask)
    def _trim_seen(self, d: dict) -> None:
        while len(d) > SEEN_KEEP:
            d.pop(next(iter(d)))

    def heard_talk(self, sid: str, text: str) -> dict | None:
        """He sent words to a session (the bridge's send path: typed, said, Push to Talk). Kept as
        its last words from him (his ask for hand_to), and, to the holder of the live handoff, in
        the handoff (the return rules). The live handoff when it is the holder's, else None."""
        sid, text = str(sid or ""), re.sub(r"\s+", " ", str(text or "")).strip()[:300]
        if not sid or not text:
            return None
        now = self.clock()
        prior = (self.replies.get(sid) or {}).get("text") or ""
        self.talks.pop(sid, None)
        self.talks[sid] = {"text": text, "at": now, "prior": prior[-400:]}
        self._trim_seen(self.talks)
        cur = self.current()
        if not cur or cur["to"]["session_id"] != sid:
            return None
        cur["talk"] = (list(cur.get("talk") or []) + [{"text": text, "at": now, "prior": prior[-400:]}])[-TALK_KEEP:]
        cur["talk_n"] = int(cur.get("talk_n") or 0) + 1
        self._save()
        return cur

    def reply_ended(self, sid: str, text: str) -> None:
        """A session's reply ended (turn_end): its last words, for "did it offer to send him back"."""
        sid = str(sid or "")
        if not sid:
            return
        self.replies.pop(sid, None)
        self.replies[sid] = {"text": str(text or "")[-600:], "at": self.clock()}
        self._trim_seen(self.replies)
        cur = self.active
        if cur and cur["to"]["session_id"] == sid:
            cur["reply_at"] = self.clock()

    def ask_refusal(self, caller, reason: str = "question", auto: bool = False) -> dict | None:
        """handoffAuto off (the default): a hand_to moves him only on his ask. Checked: reason is
        "asked" (he asked for that agent) or "offered" (the caller offered and he said yes), and
        the bridge saw words of his to the caller in the last CONSENT_S; "offered" whose last
        words start with a no ("no", "not now", "later") is refused. Nothing else is judged (no
        model call). None: allowed."""
        if auto:
            return None
        caller = _who(caller)
        if reason not in ("asked", "offered"):
            return {"ok": False, "code": "ask_first",
                    "detail": "Agents may not hand him over on their own (setting handoffAuto is off): he moves only "
                              "when he asks. Offer it in one short line, for example \"Sketch to CNC has a question "
                              "about the dowels, shall I put you through?\", end your turn, and after he says yes call "
                              "hand_to again with reason=\"offered\". When he asked for that agent himself, pass "
                              "reason=\"asked\"."}
        t = self.talks.get(caller["session_id"])
        if not t or self.clock() - float(t.get("at") or 0) > CONSENT_S:
            return {"ok": False, "code": "no_ask_seen",
                    "detail": f"The app has no words of his to you in the last {CONSENT_S // 60} minutes, so this "
                              "cannot be his ask (setting handoffAuto is off). Offer it in one short line, end your "
                              "turn, and call hand_to after he says yes."}
        if reason == "offered" and is_no(t.get("text") or ""):
            return {"ok": False, "code": "he_said_no",
                    "detail": f"His last words to you were \"{t['text'][:80]}\": that is not a yes. Do not put him "
                              "through."}
        return None

    def return_refusal(self, cur: dict) -> dict | None:
        """The two return rules (Nov 30), for the holder's hand_back. None: allowed.
        visit (he asked for this agent, or came back to it himself, or it became one): only when
        his last words to it consent (consents: a back request, or a yes right after its offer).
        question: allowed, except once right after he asked something of his own: his last words
        (not his first in this handoff) are a question and no reply of the holder's has ended
        since, so this is the turn that answers it; it then becomes a visit."""
        talk = (cur.get("talk") or [None])[-1]
        ret = cur["ret"].get("name") or "the operator"
        if consents(talk, ret):
            return None
        if (cur.get("kind") or "question") == "visit":
            why = {"asked": "he asked to talk with you", "resumed": "he came back to you himself",
                   "own_question": "he asked you something of his own"}.get(cur.get("visit_why") or "asked",
                                                                             "he chose to be with you")
            return {"ok": False, "code": "ask_first", "kind": "visit",
                    "detail": f"He was not moved: {why}, so he stays with you until he asks to go back. Do not hand "
                              f"him back on your own: answer him and stay on the line. You may ask once, \"Want me "
                              f"to send you back to {ret}?\", and call hand_back only after he says yes, or says "
                              f"\"next\" or \"back to {ret}\". For now, just carry on talking with him."}
        if talk and int(cur.get("talk_n") or 0) >= 2 and is_own_question(talk.get("text") or "") \
                and not talk.get("refused") and float(cur.get("reply_at") or 0) < float(talk.get("at") or 0):
            talk["refused"] = True
            cur["kind"], cur["visit_why"] = "visit", "own_question"
            self._save()
            self._log({"event": "kind_changed", "id": cur["id"], "to": cur["to"].get("name"), "kind": "visit",
                       "why": "own_question"})
            return {"ok": False, "code": "stay", "kind": "visit",
                    "detail": f"He was not moved: he just asked you something of his own, so this is now a visit. "
                              f"Answer it and stay on the line until he is done; never answer and hand back in the "
                              f"same breath. When he seems done you may ask \"Want me to send you back to {ret}?\" "
                              f"and call hand_back after he says yes."}
        return None

    def refused(self, at: str, out: dict, cur: dict | None = None, who: dict | None = None) -> None:
        """A refused hand_to (at "hand_to") or hand_back (at "hand_back"), in the log."""
        row = {"event": "refused", "at": at, "code": out.get("code"), "by": (who or {}).get("name") or None}
        if cur:
            row.update(id=cur["id"], to=cur["to"].get("name"), kind=cur.get("kind") or "question")
        self._log(row)

    def start(self, to, caller, topic: str = "", device: str = "", reason: str = "question") -> tuple[int, dict]:
        to, caller = _who(to), _who(caller)
        topic = re.sub(r"\s+", " ", str(topic or "")).strip()[:200]
        reason = reason if reason in REASONS else "question"
        if not to["session_id"] or not caller["session_id"]:
            return 400, {"ok": False, "code": "bad_args", "detail": "to and caller need a session_id"}
        if _same(to, caller):
            return 409, {"ok": False, "code": "self", "detail": "That is you: he is already talking to you."}
        cur = self.current()
        replaced = None
        if cur and _same(caller, cur["to"]):  # the holder hands him on: same return target
            if _same(to, cur["ret"]):
                return 409, {"ok": False, "code": "use_hand_back",
                             "detail": f"{cur['ret'].get('name') or 'That session'} is where he goes back to: call hand_back(summary) instead."}
            chain = list(cur.get("chain") or []) + [to["session_id"]]
            if len(chain) > MAX_CHAIN:
                return 409, {"ok": False, "code": "chain_too_long",
                             "detail": f"He has been passed {MAX_CHAIN - 1} times: call hand_back(summary) so he goes back to {cur['ret'].get('name') or 'the start'}."}
            ret = cur["ret"]
            prior = self._end("passed")
        else:
            if cur and _same(to, cur["to"]):
                return 409, {"ok": False, "code": "already",
                             "detail": f"He is already with {to.get('name') or 'that session'} (a handoff from {cur['by_session'].get('name')})."}
            if cur:
                replaced = self._end("replaced")
            chain, ret, prior = [to["session_id"]], caller, None
        h = {"id": secrets.token_hex(6), "to": to, "ret": ret, "by_session": caller, "topic": topic,
             "device": str(device or "")[:64], "chain": chain, "started": self.clock(),
             "kind": kind_of(reason), "reason": reason}
        if h["kind"] == "visit":
            h["visit_why"] = "asked"
        prep = self._take(to, topic)
        if h["device"] and self.page_proto(h["device"]) < PROTO:
            # A page from before this protocol is never handed the opening (it may not know
            # openings, or hold it where he cannot hear it): the bridge says it as a reply.
            h["stale"] = True
        if prep and prep.get("opening"):
            h["bridge_says" if h.get("stale") else "opening"] = prep["opening"]
        elif prep and self.clock() - prep.get("asked", 0) < PREP_LATE_S:
            h["awaiting"] = True  # it is preparing right now: its opening is spoken when it comes
        else:
            h["coming"] = True  # cold: woken with the brief, the bridge says COMING_LINE on arrival
        self.active = h
        self._save()
        self._log({"event": "start", "id": h["id"], "to": to.get("name") or to["session_id"], "by": caller.get("name"),
                   "ret": ret.get("name") or ret["session_id"], "topic": topic, "chain": len(chain),
                   "to_machine": to.get("machine") or None, "kind": h["kind"], "reason": reason})
        if h.get("stale") and (h.get("bridge_says") or h.get("awaiting")):  # an opening is involved
            self._log({"event": "stale_page", "id": h["id"], "device": h["device"] or None,
                       "proto": self.page_proto(h["device"]), "want": PROTO})
        log.info("handoff %s: %s -> %s (%s), back to %s", h["id"], caller.get("name"), to.get("name"), topic, ret.get("name"))
        opening = "ready" if h.get("opening") or h.get("bridge_says") else "awaiting" if h.get("awaiting") else None
        return 200, {"ok": True, "handoff": h, "passed": prior, "replaced": replaced, "opening": opening}

    # -- prepared openings
    def _prune(self) -> None:
        now, gone = self.clock(), []
        for sid, e in self.prepared.items():
            if (e.get("opening") and now - e.get("ready_at", 0) >= PREP_READY_S) or \
                    (not e.get("opening") and now - e.get("asked", 0) >= PREP_ASK_S):
                gone.append(sid)
        for sid in gone:
            e = self.prepared.pop(sid)
            self._log({"event": "prepare_expired", "to": e["to"].get("name") or sid, "ready": bool(e.get("opening"))})
        if gone:
            self._save()

    def _entry_for(self, who: dict) -> tuple:
        """(key, entry) prepared for this session: by id, or by name on its Mac (a /clear)."""
        for sid, e in self.prepared.items():
            if _same(who, e["to"]):
                return sid, e
        return None, None

    def waiting(self) -> list[dict]:
        self._prune()
        return [{"to": e["to"], "topic": e.get("topic") or "", "ready": bool(e.get("opening"))}
                for e in self.prepared.values()]

    def prepare(self, to, caller, topic: str = "") -> tuple[int, dict]:
        """Ask ahead for an agent's opening. status "asked" (send the prepare message now) or
        "already" (asked or ready for this topic: nothing to send)."""
        to, caller = _who(to), _who(caller)
        topic = re.sub(r"\s+", " ", str(topic or "")).strip()[:200]
        if not to["session_id"]:
            return 400, {"ok": False, "code": "bad_args", "detail": "to needs a session_id"}
        if caller["session_id"] and _same(to, caller):
            return 409, {"ok": False, "code": "self", "detail": "That is you."}
        cur = self.current()
        if cur and _same(to, cur["to"]):
            return 409, {"ok": False, "code": "already", "detail": f"He is with {to.get('name') or 'that session'} now."}
        self._prune()
        key, e = self._entry_for(to)
        if e and same_topic(e.get("topic") or "", topic):
            if e.get("opening"):  # asked again: still wanted, so it is kept from now
                e["ready_at"] = self.clock()
                self._save()
                self._log({"event": "prepare_refreshed", "to": to.get("name") or to["session_id"]})
            return 200, {"ok": True, "status": "already", "ready": bool(e.get("opening")), "prepared": self.waiting()}
        others = [x for k, x in self.prepared.items() if k != key]
        if len(others) >= MAX_PREPARED:
            names = ", ".join(x["to"].get("name") or "an agent" for x in others)
            return 409, {"ok": False, "code": "too_many_prepared",
                         "detail": f"{len(others)} agents are prepared already ({names}): prepare the next one once "
                                   "he is with one of them. Never the whole queue: a cold wake costs real usage."}
        if key:
            self.prepared.pop(key)
        self.prepared[to["session_id"]] = {"to": to, "by": caller, "topic": topic, "asked": self.clock()}
        self._save()
        self._log({"event": "prepare", "to": to.get("name") or to["session_id"], "by": caller.get("name"), "topic": topic})
        return 200, {"ok": True, "status": "asked", "prepared": self.waiting()}

    def unprepare(self, sid: str) -> bool:
        if self.prepared.pop(str(sid or ""), None) is None:
            return False
        self._save()
        return True

    def ready(self, caller, opening: str) -> tuple[int, dict]:
        """hand_ready: the agent's opening. Kept for its next handoff ("ready"), or, when that
        handoff already started while it prepared, spoken now ("live")."""
        caller = _who(caller)
        text = clean_opening(opening)
        if not text:
            return 400, {"ok": False, "code": "bad_args", "detail": "opening is empty: one or two short spoken sentences."}
        if too_long(text):
            return 400, {"ok": False, "code": "too_long", "detail": TOO_LONG}
        cur = self.current()
        if cur and _same(caller, cur["to"]):
            if cur.get("awaiting") and not cur.get("opening") and not cur.get("bridge_says"):
                cur["bridge_says" if cur.get("stale") else "opening"], cur["awaiting"] = text, False
                self._save()
                self._log({"event": "opening_late", "id": cur["id"], "to": cur["to"].get("name")})
                return 200, {"ok": True, "live": True, "handoff": cur, "opening": text}
            return 409, {"ok": False, "code": "live_now",
                         "detail": "He is with you now, live: just talk with him (your reply is spoken)."}
        self._prune()
        key, e = self._entry_for(caller)
        if not e:
            return 409, {"ok": False, "code": "not_asked",
                         "detail": "Nobody asked you to prepare an opening (or it expired)."}
        e["opening"], e["ready_at"] = text, self.clock()
        self._save()
        self._log({"event": "ready", "to": e["to"].get("name") or key, "topic": e.get("topic"),
                   "after_s": round(self.clock() - e.get("asked", self.clock()))})
        return 200, {"ok": True, "ready": True, "to": e["to"], "topic": e.get("topic") or "", "opening": text}

    def _take(self, to: dict, topic: str) -> dict | None:
        """The prepared entry this handoff uses (removed), if its topic fits; a misfit is dropped."""
        self._prune()
        key, e = self._entry_for(to)
        if not e:
            return None
        self.prepared.pop(key)
        if not same_topic(e.get("topic") or "", topic):
            self._log({"event": "prepare_unused", "to": to.get("name") or key, "why": "other topic"})
            return None
        return e

    def arrived(self, hid: str) -> dict | None:
        """The switch to the holder landed on his page: the live handoff, now marked."""
        cur = self.current()
        if not cur or cur["id"] != hid:
            return None
        cur.setdefault("arrived", self.clock())
        self._save()
        return cur

    def heard(self, hid: str, what: str = "") -> bool:
        """The page played the holder's first words (its opening, or a reply). True the first time."""
        cur = self.current()
        if not cur or cur["id"] != hid or cur.get("heard"):
            return False
        cur["heard"] = str(what or "reply")[:20]
        if cur["heard"] == "opening":
            self._said(cur, cur.get("opening") or cur.get("bridge_says") or "")
        self._save()
        self._log({"event": "heard", "id": hid, "to": cur["to"].get("name"), "what": cur["heard"],
                   "after_s": round(self.clock() - cur.get("arrived", cur["started"]), 1)})
        return True

    def unheard(self, hid: str) -> dict | None:
        """An opening the page never played: the bridge says it as a reply (and the page must not)."""
        cur = self.current()
        if not cur or cur["id"] != hid or cur.get("heard") or not cur.get("opening") or cur.get("unheard"):
            return None
        cur["unheard"] = True
        self._save()
        self._log({"event": "opening_unheard", "id": hid, "to": cur["to"].get("name")})
        return cur

    def bridge_turn(self, hid: str) -> dict | None:
        """The opening the bridge says itself for this handoff, once: (a stale page's, or one the
        page never played) the live handoff plus "said", the text; else None."""
        cur = self.current()
        if not cur or cur["id"] != hid or cur.get("bridge_said") or cur.get("heard"):
            return None
        text = cur.get("bridge_says") or (cur.get("opening") if cur.get("unheard") else "")
        if not text:
            return None
        cur["bridge_said"] = True
        self._said(cur, text)
        self._save()
        self._log({"event": "opening_said_by_bridge", "id": hid, "to": cur["to"].get("name"),
                   "why": "stale_page" if cur.get("bridge_says") else "unheard"})
        return dict(cur, said=text)

    def coming_turn(self, hid: str) -> dict | None:
        """A cold handoff's plain line (COMING_LINE), once, when he arrives: the live handoff plus
        "said", the text; None once the agent has replied, he has talked, or it was said."""
        cur = self.current()
        if not cur or cur["id"] != hid or not cur.get("coming") or cur.get("coming_said") or \
                cur.get("heard") or cur.get("reply_at") or int(cur.get("talk_n") or 0):
            return None
        cur["coming_said"] = True
        self._save()
        text = clean_opening(COMING_LINE.format(name=cur["to"].get("name") or "Your agent"))
        self._log({"event": "coming_said", "id": hid, "to": cur["to"].get("name")})
        return dict(cur, said=text)

    def no_answer_refusal(self, hid: str, sid: str, working: bool = False) -> dict | None:
        """Why the dead-air return may not happen now, else None (2026-12-04, 5:49 PM: the guard
        gave up the instant he let go of a 24 s talk to CoinBot, whose turn was running; his
        words reached it, but he was moved away and its answer waited 22 minutes). He has talked
        to the holder since he arrived, or its turn is running: he stays, whatever page asks."""
        cur = self.current()
        if not cur or cur["id"] != hid or cur["to"]["session_id"] != sid:
            return None
        why = "engaged" if int(cur.get("talk_n") or 0) > 0 else "working" if working else ""
        if not why:
            return None
        self._log({"event": "no_answer_refused", "id": hid, "to": cur["to"].get("name"), "why": why})
        return {"ok": False, "code": why, "detail": "He talked to it since he arrived: he stays." if why == "engaged"
                else "Its turn is running: he stays until it answers."}

    def no_answer(self, hid: str, sid: str) -> dict | None:
        """The page heard nothing from the holder in time: he goes back."""
        cur = self.current()
        if not cur or cur["id"] != hid or cur["to"]["session_id"] != sid or cur.get("heard"):
            return None
        return self._end("no_answer")

    def holder_of(self, sid: str) -> bool:
        cur = self.current()
        return bool(cur and sid and cur["to"]["session_id"] == sid)

    def back(self, caller, summary: str = "", viewing="") -> tuple[int, dict]:
        """The holder is done. Live: end it, switch back. Ended lately without its summary: the
        summary still goes to the return session, quietly, with no switch; except when it ended
        by his own switch or the guard (RESUMABLE, under RESUME_S ago) and the app shows that
        agent now (viewing): he is back on the line with it, so it is a real return (late_return:
        switch, wake). why: "elsewhere" (the app shows another session) or "unknown"."""
        caller = _who(caller)
        summary = re.sub(r"\s+", " ", str(summary or "")).strip()[:600]
        cur = self.current()
        if cur and _same(caller, cur["to"]):
            no = self.return_refusal(cur)
            if no:  # the return rules (Nov 30): he stays
                self.refused("hand_back", no, cur, caller)
                return 409, no
            done = self._end("hand_back", summary)
            return 200, {"ok": True, "switch": True, "handoff": done}
        now = self.clock()
        for r in reversed(self.recent):
            if _same(caller, r["to"]) and now - r.get("ended", 0) < LATE_S and not r.get("summary_sent"):
                if callable(viewing):  # what the handoff's device shows (HandoffBook.viewing)
                    viewing = viewing(r.get("device") or "")
                back = r.get("how") in RESUMABLE and now - r.get("ended", 0) < RESUME_S and bool(viewing) \
                    and viewing == r["to"]["session_id"]
                if back:
                    # He came back to it himself (Nov 30): a visit. He goes back only when his last
                    # words to it, since he came back, ask for it.
                    t = self.talks.get(r["to"]["session_id"])
                    if not (t and t.get("at", 0) >= r.get("ended", 0) and consents(t, r["ret"].get("name") or "")):
                        no = {"ok": False, "code": "ask_first", "kind": "visit",
                              "detail": "He was not moved: he came back to you himself, so he stays with you until he "
                                        "asks to go back. Answer him and stay on the line. You may ask once, \"Want me "
                                        f"to send you back to {r['ret'].get('name') or 'the operator'}?\", and call "
                                        "hand_back only after he says yes."}
                        self.refused("hand_back", no, r, caller)
                        return 409, no
                r["summary_sent"] = True
                self._save()
                self._log({"event": "late_return" if back else "late_summary", "id": r["id"], "how": r.get("how"),
                           "summary": summary[:300] or None})
                if back:
                    return 200, {"ok": True, "switch": True, "late": False, "late_return": True, "handoff": r}
                return 200, {"ok": True, "switch": False, "late": True, "why": "elsewhere" if viewing else "unknown",
                             "handoff": r}
        return 409, {"ok": False, "code": "no_handoff",
                     "detail": "You are not holding a live handoff: nobody was put through to you by one."}

    def resumable(self) -> dict | None:
        """The handoff he may still count himself on the line in: the newest ended one, ended by
        his own switch or the guard (RESUMABLE) under RESUME_S ago, no summary sent since, and
        nothing live now."""
        if self.current() or not self.recent:
            return None
        r = self.recent[-1]
        if r.get("how") not in RESUMABLE or r.get("summary_sent") or self.clock() - r.get("ended", 0) >= RESUME_S:
            return None
        return r

    def resume(self, sid: str, hid: str = "") -> dict | None:
        """He came back to that agent and talks to it: the handoff is live again (its replies are
        spoken, "next" and hand_back work as before). The live handoff, or None."""
        r = self.resumable()
        if not r or r["to"]["session_id"] != sid or (hid and r["id"] != hid):
            return None
        self.recent.remove(r)
        h = {k: v for k, v in r.items() if k not in ("ended", "how", "summary_sent")}
        h["resumed"] = int(h.get("resumed") or 0) + 1
        h["started"] = self.clock()  # MAX_S counts from now
        h["kind"], h["visit_why"] = "visit", "resumed"  # he came back himself: he stays until he asks
        h["talk"], h["talk_n"] = [], 0  # his words from now (the send right after this is the first)
        self.active = h
        self._save()
        self._log({"event": "resumed", "id": h["id"], "to": h["to"].get("name") or sid, "after": r.get("how"),
                   "away_s": round(self.clock() - r.get("ended", 0)), "kind": "visit"})
        return h

    def next(self, sid: str) -> dict | None:
        """He said "next" (or "back to ...") to the holder: the ended handoff, or None."""
        cur = self.current()
        if not cur or cur["to"]["session_id"] != sid:
            return None
        return self._end("next")

    def left(self, sid: str, by: str = "") -> dict | None:
        """He switched to another session himself: the handoff ends quietly."""
        cur = self.current()
        if not cur or by not in DELIBERATE or not sid or cur["to"]["session_id"] == sid:
            return None
        return self._end("switched_away")

    def cancel(self, hid: str, why: str = "") -> dict | None:
        cur = self.current()
        if not cur or cur["id"] != hid:
            return None
        return self._end("cancelled" + (f": {why[:80]}" if why else ""))


# ----------------------------------------------------------------------------- wiring
def book_for(app) -> HandoffBook:
    """The book kept in the manager's config folder (made on first use)."""
    path = Path(app.state.mgr.config_dir) / "live_handoff.json"
    b = getattr(app.state, "handoffs", None)
    if b is None or b.path != path:
        b = app.state.handoffs = HandoffBook(path, log_path=LOG_PATH)
    return b


def _book(request: Request) -> HandoffBook:
    return book_for(request.app)


def heard_talk(app, sid: str, text: str) -> None:
    """main.py send: he sent words to sid (the return rules and his ask read them). Never fails a send."""
    try:
        book_for(app).heard_talk(sid, text)
    except Exception as e:  # noqa: BLE001
        log.warning("handoff: his words to %s not noted: %r", str(sid)[:8], e)


def holder_working(app, sid: str) -> bool:
    """Is a turn of sid running now: one this bridge relays, or the roster says "working"."""
    m = app.state.mgr
    try:
        if m.open_turn(sid):
            return True
    except Exception:  # noqa: BLE001 - unknown is not working
        pass
    return any(r.get("session_id") == sid and r.get("state") == "working" for r in getattr(m, "_last_rows", None) or [])


def tap(app):
    """A SessionManager.taps entry: every finished reply (turn_end) is noted, so the book knows
    whether the holder offered to send him back before his "yes"."""
    def on_event(sid: str, ev: dict) -> None:
        if ev.get("type") == "turn_end" and ev.get("turn_id") and not str(ev["turn_id"]).startswith("handoff-"):
            book_for(app).reply_ended(sid, ev.get("text") or "")
    on_event.handoff_tap = True
    return on_event


def _on(request: Request) -> bool:
    from .settings import SettingsStore
    try:
        return SettingsStore(Path(request.app.state.mgr.config_dir) / "settings.json").value(SETTING) is not False
    except Exception:  # noqa: BLE001  unreadable: the trial default (on)
        return True


def _auto(request: Request) -> bool:
    """Setting handoffAuto: agents may hand him over on their own. Off (the default): only on his ask."""
    from .settings import SettingsStore
    try:
        return SettingsStore(Path(request.app.state.mgr.config_dir) / "settings.json").value(AUTO_SETTING) is True
    except Exception:  # noqa: BLE001  unreadable: the default (off)
        return False


def _user(request: Request) -> str:
    """The owner's name for the agents' notes (setting userName)."""
    from .settings import SCHEMA, SettingsStore
    try:
        v = SettingsStore(Path(request.app.state.mgr.config_dir) / "settings.json").value("userName")
    except Exception:  # noqa: BLE001
        v = None
    return str(v or SCHEMA["userName"]["default"])


async def _body(request: Request) -> dict:
    try:
        b = await request.json()
    except ValueError:
        b = {}
    return b if isinstance(b, dict) else {}


def _announce(request: Request, book: HandoffBook) -> None:
    """Every page learns the live handoff (or none): the page's "next" and own-switch checks."""
    try:
        request.app.state.mgr.broadcast_all({"type": "handoff", "active": view(book.current()),
                                             "resumable": view(book.resumable())})
    except Exception:  # noqa: BLE001
        pass


async def _fleet(request: Request, who: dict, args: list[str]) -> bool:
    """fleet.py <args> on the session's own Mac (as places.py does). True when it went."""
    from . import newagent
    m = request.app.state.mgr
    run = getattr(request.app.state, "fleet_exec", None) or newagent.fleet_exec
    machine = who.get("machine") or ""
    target = None
    if machine and machine != m.machine:
        target = m.hosts_loader().get(machine)
        if not target:
            log.info("handoff: unknown Mac %s for %s", machine, who.get("name"))
            return False
    try:
        rc, out = await run(target, machine or m.machine, args, 90)
    except Exception as e:  # noqa: BLE001
        rc, out = 1, type(e).__name__
    ok = rc == 0 and '"error"' not in (out or "")
    log.info("handoff fleet %s -> %s: %s", args[0], who.get("name"), "sent" if ok else (out or "")[-200:])
    return ok


_tasks: set = set()


def _bg(coro) -> None:
    """Fleet deliveries run after the answer: an ssh to another Mac can take seconds."""
    import asyncio
    t = asyncio.get_running_loop().create_task(coro)
    _tasks.add(t)
    t.add_done_callback(_tasks.discard)


async def _switch(request: Request, who: dict, device: str, by: str, hid: str) -> tuple[int, dict]:
    book = request.app.state.switches
    code, out = book.post(sid=who["session_id"], device=device, by=by, name=who.get("name") or "",
                          machine=who.get("machine") or "", handoff=hid)
    if code != 200:
        return code, out
    import asyncio
    fut = asyncio.get_running_loop().create_future()
    book.waiting[out["id"]] = fut
    try:
        if out["pages"]:
            await asyncio.wait_for(fut, SWITCH_WAIT_S)
    except asyncio.TimeoutError:
        pass
    finally:
        book.waiting.pop(out["id"], None)
    out["applied"] = fut.done() and not fut.cancelled()  # wait_for cancels it on a timeout: not applied
    return code, out


def holder_note(h: dict, user: str | None = None) -> str:
    """To a holder whose handoff ended because he said "next": its summary, and silence."""
    user = user or site.owner_name()
    ret = h["ret"].get("name") or "the operator"
    return (f"[live handoff] {user} said \"next\" and was put back to {ret}. Do not speak to him and do not reply "
            f"to this. Call the fleet tool hand_back(summary=...) now, with one or two sentences of what was "
            f"decided or is still open, then end your turn with no other words.")


def return_note(h: dict, user: str | None = None) -> str:
    """To the return session when he said "next": he is back, carry on."""
    user = user or site.owner_name()
    to = h["to"].get("name") or "the agent"
    topic = f" about {h['topic']}" if h.get("topic") else ""
    return (f"[live handoff] {user} said \"next\" while talking with {to}{topic}, and he is back with you now. "
            f"{to}'s summary will reach your inbox when it sends one. Carry on with the next item, briefly. Put "
            f"the line [attention] alone at the top of your reply so it is spoken to him.")


# The return rules (Nov 30), one per kind; the same words as fleet/livehandoff.py QUESTION_RULE etc.
QUESTION_RULE = ("This handoff is for your question: once it is settled, or he says \"next\" or \"back to {ret}\", say "
                 "one short closing line, then call the fleet tool hand_back(summary=...) with one or two sentences of "
                 "what was decided or is still open. If he then asks you something of his own, answer it and stay on "
                 "the line until he is done (it has become a visit): never answer and hand back in the same breath.")
VISIT_RULE = ("He chose to talk with you (a visit), so he stays with you until he asks to go back: answer him, stay on "
              "the line, and never call hand_back on your own. When he seems done you may ask once, \"Want me to send "
              "you back to {ret}?\", and call the fleet tool hand_back(summary=...) only after he says yes, or says "
              "\"next\" or \"back to {ret}\".")
RULES_TAIL = ("If anything is still asked of you after hand_back, write only: Handed back. (it is never spoken). If he "
              "asks you to put another agent on, call hand_to(agent=..., topic=..., reason=\"asked\"); never move him "
              "to another agent unless he asks. Do not use switch_app_session for this.")


def live_rules(kind: str, ret: str) -> str:
    """The rules a holder gets, by the handoff's kind ("question" or "visit")."""
    rule = VISIT_RULE if kind == "visit" else QUESTION_RULE
    return "Talk in short spoken sentences, one question at a time. " + rule.format(ret=ret) + " " + RULES_TAIL


def resume_note(h: dict, user: str | None = None) -> str:
    """To the holder when he came back to it himself and talks to it: now a visit (quiet, with his words)."""
    user = user or site.owner_name()
    ret = h["ret"].get("name") or "the operator"
    return (f"[live handoff] {user} came back to you himself and is talking with you again, live by voice, so this "
            f"is now a visit. Everything you write is spoken to him. " + live_rules("visit", ret))


def spoken_note(h: dict, user: str | None = None) -> str:
    """To the holder whose prepared opening was spoken on arrival: quiet, folded in with his answer."""
    user = user or site.owner_name()
    by = h["by_session"].get("name") or "Another agent"
    ret = h["ret"].get("name") or "the operator"
    topic = h.get("topic") or "your question"
    return (f"[live handoff] {user} is with you now, live by voice, about: {topic}. {by} put him through. Your "
            f"opening \"{h.get('opening') or ''}\" has already been spoken to him in your voice, so do not say it "
            f"again: his answer to it comes next. Everything you write is spoken to him. " + live_rules(h.get("kind") or "question", ret))


def noanswer_notes(h: dict, user: str | None = None) -> tuple[str, str]:
    """(to the return session, to the holder) when he came back because the holder said nothing."""
    user = user or site.owner_name()
    to = h["to"].get("name") or "the agent"
    topic = f" about {h['topic']}" if h.get("topic") else ""
    ret = (f"[live handoff] {user} was put through to {to}{topic}, but {to} said nothing for a while, so he is "
           f"back with you now (he heard that {to} did not answer). Carry on with the next item, briefly. Put the "
           f"line [attention] alone at the top of your reply so it is spoken to him.")
    hold = (f"[live handoff] {user} heard nothing from you for a while, so he was put back to "
            f"{h['ret'].get('name') or 'the operator'}. Do not speak to him. If you still need him, send what you "
            f"have with hand_back(summary) (it goes quietly), or use message_session later.")
    return ret, hold


def speak_now_note(h: dict, user: str | None = None) -> str:
    """To a holder that was still preparing when he arrived and gave no opening in time."""
    user = user or site.owner_name()
    by = h["by_session"].get("name") or "Another agent"
    ret = h["ret"].get("name") or "the operator"
    topic = h.get("topic") or "a question you have for him"
    return (f"[live handoff] {user} is with you now, live by voice, about: {topic} ({by} put him through), and has "
            f"not heard you yet. Do not call hand_ready. As your reply, say who you are in a few words and ask your "
            f"question. Everything you write is spoken to him. " + live_rules(h.get("kind") or "question", ret))


def blocked_note(h: dict, about: str, user: str | None = None) -> str:
    """To the return session when he came back because the holder sits on a terminal prompt."""
    user = user or site.owner_name()
    to = h["to"].get("name") or "the agent"
    return (f"[live handoff] {user} was put through to {to}, but {to} is waiting on a prompt in its terminal "
            f"({about}), so it could not answer and he is back with you now. Tell him in one short line that "
            f"{to} needs him to answer its card first (Needs you), then carry on with the next item. Put the line "
            f"[attention] alone at the top of your reply so it is spoken to him.")


def blocked_view(v, name: str = "") -> dict | None:
    """A terminal screen (paneprompts.read_screen) with a menu or a permission prompt up: the agent
    cannot take a turn until it is answered. {kind: permission | question, about, question}, about
    being the plain first line of what it asks (paneprompt.describe, the Needs you card's title)."""
    if not isinstance(v, dict) or v.get("state") != "none":
        return None
    who = str(name or v.get("name") or "That agent").strip()
    what = str((v.get("about") or {}).get("what") or "").strip()
    q = re.sub(r"\s+", " ", str(v.get("question") or "")).strip()
    kind = "permission" if v.get("gate") else "question"
    if what:
        about = f"{who} {what}"
    elif q:
        about = f"{who} asks: {q}"
    else:
        about = f"{who} is waiting on a {'permission prompt' if kind == 'permission' else 'question in its terminal'}"
    return {"kind": kind, "about": about[:200].rstrip(" ."), "question": q[:200]}


def blocked_refusal(b: dict, name: str, act: str = "hand") -> dict:
    who = name or "That agent"
    what = "a permission prompt" if b["kind"] == "permission" else "a question in its terminal"
    done, again = ("it was not prepared", "prepare it again") if act == "prepare" else \
        ("he was not put through", "hand him over again")
    return {"ok": False, "code": "blocked_on_prompt", "kind": b["kind"], "about": b["about"],
            "detail": f"{who} is waiting on {what}: {b['about']}. It cannot talk until that is answered, so {done}. "
                      f"Tell him to answer its card first (Needs you), then {again}."}


async def _screen(request: Request, sid: str):
    """The session's terminal as the Needs you card reads it (paneprompts.read_screen)."""
    from . import paneprompts
    m = request.app.state.mgr
    return await paneprompts.read_screen(m, await paneprompts.locate(m, sid))


async def blocked_on_prompt(request: Request, who: dict) -> dict | None:
    """The target's terminal shows a menu or a permission prompt (blocked_view), or None: not
    blocked, or its terminal could not be read in SCREEN_S (then nothing is assumed)."""
    try:
        v = await asyncio.wait_for(_screen(request, who.get("session_id") or ""), SCREEN_S)
    except Exception as e:  # noqa: BLE001  no pane, another Mac slow: not known to be blocked
        log.info("handoff: screen of %s not read: %r", who.get("name"), e)
        return None
    return blocked_view(v, who.get("name") or "")


def say_events(sid: str, turn_id: str, text: str) -> list[dict]:
    """The opening as an ordinary reply turn of the agent's session, said by the bridge with no
    turn of the agent's: every page build (a follow-up, so spoken whatever its read-aloud
    setting) and the shell's background voice armed for that session speak it in its voice."""
    return [{"type": "turn_start", "turn_id": turn_id, "external": True, "source": "live-handoff", "followup": True},
            {"type": "delta", "turn_id": turn_id, "text": text, "external": True},
            {"type": "sentence", "turn_id": turn_id, "index": 0, "text": text, "external": True},
            {"type": "turn_end", "turn_id": turn_id, "text": text, "session_id": sid, "external": True, "priority": 1}]


async def _say_opening(request: Request, hid: str) -> None:
    """The bridge says the handoff's opening itself (a stale page's, or one never heard)."""
    book = _book(request)
    cur = book.bridge_turn(hid)
    if not cur:
        return
    _announce(request, book)  # unheard: a page that knows openings must not say it as well
    sid = cur["to"]["session_id"]
    for ev in say_events(sid, f"handoff-{hid}", cur["said"]):
        request.app.state.mgr.broadcast(sid, ev)
    log.info("handoff %s: the bridge said %s's opening", hid, cur["to"].get("name"))


async def _say_coming(request: Request, hid: str) -> None:
    """A cold handoff: the bridge says COMING_LINE at once in the agent's voice (Dec 16 fault)."""
    cur = _book(request).coming_turn(hid)
    if not cur:
        return
    sid = cur["to"]["session_id"]
    for ev in say_events(sid, f"handoff-{hid}{COMING_SUFFIX}", cur["said"]):
        request.app.state.mgr.broadcast(sid, ev)
    log.info("handoff %s: the bridge said %s is coming", hid, cur["to"].get("name"))


async def _late_arrival(request: Request, hid: str, cid: str) -> None:
    """The switch was not applied in time (app in the background, phone locked): when the page
    claims it later (within the switch's life), he is there now: the opening is seen to."""
    sw = request.app.state.switches
    for _ in range(int(70 / 0.5)):
        await asyncio.sleep(0.5)
        if cid in getattr(sw, "claimed", {}):
            break
    else:
        return
    book = _book(request)
    cur = book.arrived(hid)
    if not cur:
        return
    if cur.get("bridge_says"):
        await _say_opening(request, hid)
    elif cur.get("opening"):
        await _watch_heard(request, hid)
    elif cur.get("coming"):
        await _say_coming(request, hid)


async def _presynth(request: Request, sid: str, text: str, voice: str = "", speed=None) -> None:
    """Make the opening's clip now, in the agent's voice at the page's synth speed: the page's
    request on arrival is then a cache hit (proxy.synth keeps clips by text, voice, speed)."""
    from .proxy import synth
    from .spoken import spell_for_speech
    try:
        if not voice or speed is None:
            v = request.app.state.mgr.voices.get(sid)
            voice, speed = voice or v.get("voice"), v.get("speed") if speed is None else speed
        await synth(spell_for_speech(text), voice, synth_speed(speed), request, path="presynth-opening", asked=text)
        log.info("handoff opening for %s made ahead (%d chars)", sid[:8], len(text))
    except Exception as e:  # noqa: BLE001  the page makes it on arrival instead
        log.info("handoff opening for %s not made ahead: %r", sid[:8], e)


async def _watch_heard(request: Request, hid: str) -> None:
    """He is on the line and the handoff carries an opening: the page says it and posts heard.
    Not heard within HEARD_WAIT_S (a page that missed it, a frozen page), the bridge says it
    itself as an ordinary reply of the agent's session, which every page speaks. Never by
    waking the agent (Nov 29 night: it may be slow, or blocked on a prompt)."""
    await asyncio.sleep(HEARD_WAIT_S)
    book = _book(request)
    if not book.unheard(hid):
        return
    await _say_opening(request, hid)


async def _await_opening(request: Request, hid: str) -> None:
    """A handoff that started while its agent prepared: no opening within AWAIT_S, the agent
    is woken to speak for itself (its reply is spoken: it holds the handoff)."""
    await asyncio.sleep(AWAIT_S)
    book = _book(request)
    cur = book.current()
    if not cur or cur["id"] != hid or cur.get("opening") or cur.get("bridge_says") or not cur.get("awaiting"):
        return
    cur["awaiting"] = False
    book._save()
    book._log({"event": "opening_missed", "id": hid, "to": cur["to"].get("name")})
    _announce(request, book)
    await _fleet(request, cur["to"], ["wake", cur["to"]["session_id"], speak_now_note(cur, _user(request)), "live-handoff"])


@router.get("/api/handoff")
async def handoff_get(request: Request, device: str = "", proto: str = ""):
    """device and proto: the page says which handoff protocol it speaks (PROTO), so a page from
    before it is never handed an opening it might not play."""
    book = _book(request)
    if device:
        book.page_seen(device, proto)
    return {"ok": True, "on": _on(request), "auto": _auto(request), "active": view(book.current()),
            "prepared": book.waiting(), "proto": PROTO, "resumable": view(book.resumable())}


@router.post("/api/handoff/view")
async def handoff_view(request: Request):
    """The page: the session it shows now (each switch). A late hand_back of an agent he is back
    with is then a real return (HandoffBook.back viewing)."""
    b = await _body(request)
    book = _book(request)
    device = str(b.get("device") or "")
    try:
        # A phone wake switch still waiting for this page ends once it shows another agent
        # (appswitch.SwitchBook.viewed): caught up, or his own switch by hand, which wins.
        request.app.state.switches.viewed(device, str(b.get("session_id") or ""))
    except Exception:  # noqa: BLE001 - a view report never fails on it
        log.debug("switch viewed failed", exc_info=True)
    if book.page_view(device, str(b.get("session_id") or ""), str(b.get("kind") or "")):
        # The phone opened another session: a computer mirroring it (web/mirror.js, V-132) follows
        # now, over the stream it holds (the 4 s active-device read is the fallback).
        pv = phone_view_for(request.app)
        if pv and pv["device"] == device:
            try:
                request.app.state.mgr.broadcast_all({"type": "phone_view", **pv})
            except Exception:  # noqa: BLE001 - a view report never fails on the broadcast
                log.debug("phone_view broadcast failed", exc_info=True)
    return {"ok": True}


def phone_view_for(app) -> dict | None:
    """The phone's session for a mirroring computer (V-132): see HandoffBook.phone_view. The
    active device is the one the owner touched last (main.py /api/device/active)."""
    rec = getattr(app.state, "active_device", None)
    if rec is None:
        try:
            rec = json.loads((Path(app.state.mgr.config_dir) / "active_device.json").read_text())
        except (OSError, ValueError, AttributeError):
            rec = {}
    active_id = str((rec or {}).get("id") or "") if isinstance(rec, dict) else ""
    return book_for(app).phone_view(active_id)


@router.post("/api/handoff/resume")
async def handoff_resume(request: Request):
    """The page: he talks to the agent of a handoff he left by himself (resumable), so he is on
    the line with it again. Its replies are spoken; "next" and hand_back work."""
    b = await _body(request)
    book = _book(request)
    h = book.resume(str(b.get("session_id") or ""), str(b.get("id") or ""))
    if not h:
        return {"ok": False, "code": "not_resumable"}
    _announce(request, book)
    # Now a visit: the agent learns it with his words (inbox, no wake: his message wakes it).
    _bg(_fleet(request, h["to"], ["msg", h["to"]["session_id"], resume_note(h, _user(request)),
                                   "live-handoff", "--priority", "1", "--no-wake"]))
    return {"ok": True, "handoff": view(h)}


HIDDEN_REFUSAL = {"ok": False, "code": "hidden",
                  "detail": "That is the operator's hidden support agent: nobody is put through to it. "
                            "Relay its question in your own words."}


def _hidden_target(request: Request, to: dict) -> bool:
    """True when `to` is one of the fleet's hidden agents (the roster marks it hidden_agent):
    never the target of a live handoff."""
    sid = to.get("session_id")
    rows = getattr(getattr(request.app.state, "mgr", None), "_last_rows", None) or []
    return bool(sid) and any(r.get("session_id") == sid and r.get("hidden_agent") for r in rows)


@router.post("/api/handoff/prepare")
async def handoff_prepare(request: Request):
    b = await _body(request)
    if not _on(request):
        return JSONResponse(status_code=409, content={"ok": False, "code": "off", "detail": "The live handoff trial is switched off."})
    to = _who(b.get("to"))
    if _hidden_target(request, to):
        return JSONResponse(status_code=409, content=HIDDEN_REFUSAL)
    blocked = await blocked_on_prompt(request, to) if to["session_id"] else None
    if blocked:
        _book(request)._log({"event": "blocked_on_prompt", "to": to.get("name"), "at": "prepare", "about": blocked["about"]})
        return JSONResponse(status_code=409, content=blocked_refusal(blocked, to.get("name"), "prepare"))
    code, out = _book(request).prepare(b.get("to"), b.get("caller"), b.get("topic") or "")
    return out if code == 200 else JSONResponse(status_code=code, content=out)


@router.post("/api/handoff/unprepare")
async def handoff_unprepare(request: Request):
    b = await _body(request)
    return {"ok": True, "removed": _book(request).unprepare(str(b.get("session_id") or ""))}


@router.post("/api/handoff/ready")
async def handoff_ready(request: Request):
    b = await _body(request)
    book = _book(request)
    code, out = book.ready(b.get("caller"), b.get("opening") or "")
    if code != 200:
        return JSONResponse(status_code=code, content=out)
    text = out["opening"]
    if out.get("live"):  # he is with it already (or its switch is on the way): the page speaks it now
        h = out["handoff"]
        _announce(request, book)
        _bg(_fleet(request, h["to"], ["msg", h["to"]["session_id"], spoken_note(dict(h, opening=text), _user(request)),
                                       "live-handoff", "--priority", "1", "--no-wake"]))
        if h.get("arrived"):  # else the start sees to it when its switch lands
            _bg(_say_opening(request, h["id"]) if h.get("bridge_says") else _watch_heard(request, h["id"]))
        return {"ok": True, "live": True, "opening": text}
    sid = out["to"]["session_id"]
    _bg(_presynth(request, sid, text, str(b.get("voice") or ""), b.get("speed")))
    try:  # every page fetches the clip too, so it plays the instant he arrives
        request.app.state.mgr.broadcast_all({"type": "handoff_ready", "session_id": sid, "opening": text})
    except Exception:  # noqa: BLE001
        pass
    return {"ok": True, "ready": True, "opening": text, "topic": out.get("topic") or ""}


@router.post("/api/handoff")
async def handoff_start(request: Request):
    b = await _body(request)
    if not _on(request):
        return JSONResponse(status_code=409, content={"ok": False, "code": "off", "detail":
                            "The live handoff trial is switched off (setting liveHandoff). Use switch_app_session, or relay as before."})
    book = _book(request)
    device = str(b.get("device") or "")
    if not device:
        device = str((request.app.state.switches.active_device() or {}).get("id") or "")
    to = _who(b.get("to"))
    if _hidden_target(request, to):
        return JSONResponse(status_code=409, content=HIDDEN_REFUSAL)
    reason = str(b.get("reason") or "question").strip().lower()
    if reason not in REASONS:
        return JSONResponse(status_code=400, content={"ok": False, "code": "bad_args",
                                                      "detail": "reason is \"question\", \"offered\" or \"asked\"."})
    no = book.ask_refusal(b.get("caller"), reason, _auto(request))
    if no:  # handoffAuto off: only on his ask (Nov 30)
        book.refused("hand_to", no, None, _who(b.get("caller")))
        return JSONResponse(status_code=409, content=no)
    cur = book.current()
    if to["session_id"] and not (cur and _same(to, cur["to"])):
        blocked = await blocked_on_prompt(request, to)
        if blocked:  # he would hear only silence: not put through (Nov 29 night)
            book._log({"event": "blocked_on_prompt", "to": to.get("name"), "at": "hand_to", "about": blocked["about"]})
            return JSONResponse(status_code=409, content=blocked_refusal(blocked, to.get("name")))
    code, out = book.start(b.get("to"), b.get("caller"), b.get("topic") or "", device, reason)
    if code != 200:
        return JSONResponse(status_code=code, content=out)
    h = out["handoff"]
    old = out.get("replaced")
    if old:  # someone else's handoff ended under its holder: tell it quietly
        _bg(_fleet(request, old["to"], ["msg", old["to"]["session_id"],
                                       f"[live handoff] {_user(request)} was put through to someone else, so your handoff ended. "
                                       "Do not speak to him. If you still need him, use message_session or waiting_on_owner.",
                                       "live-handoff", "--priority", "1", "--no-wake"]))
    _announce(request, book)  # before the switch: the page knows the handoff when it arrives
    scode, sw = await _switch(request, h["to"], device, str(b.get("by") or "agent")[:80], h["id"])
    if scode != 200:
        book.cancel(h["id"], sw.get("code") or "switch")
        _announce(request, book)
        return JSONResponse(status_code=scode, content=sw)
    arrived = book.arrived(h["id"]) if sw.get("applied") else None
    # out["opening"] is what start found: a late opening that came during the switch already
    # sent its own note from hand_ready (it was sent twice before, 2026-11-29).
    if out.get("opening") == "ready":  # said on arrival: the agent learns it with his answer (inbox, no wake)
        said = dict(h, opening=h.get("opening") or h.get("bridge_says"))
        _bg(_fleet(request, h["to"], ["msg", h["to"]["session_id"], spoken_note(said, _user(request)),
                                       "live-handoff", "--priority", "1", "--no-wake"]))
    elif h.get("awaiting"):
        _bg(_await_opening(request, h["id"]))
    if arrived and arrived.get("bridge_says"):  # a stale page: the bridge says it now, as a reply
        _bg(_say_opening(request, h["id"]))
    elif arrived and arrived.get("opening"):  # the page says it: make sure it was heard
        _bg(_watch_heard(request, h["id"]))
    elif arrived and arrived.get("coming"):  # cold: he hears at once who he is with
        _bg(_say_coming(request, h["id"]))
    elif not arrived and sw.get("id"):  # the page claims it later (app in the background)
        _bg(_late_arrival(request, h["id"], sw["id"]))
    return {"ok": True, "handoff": view(h), "applied": sw.get("applied"), "pages": sw.get("pages", 0),
            "device": sw.get("device"), "passed": bool(out.get("passed")), "replaced": view(out.get("replaced")),
            "opening": out.get("opening")}


@router.post("/api/handoff/heard")
async def handoff_heard(request: Request):
    """The page: the holder's first words (its opening, or a reply) started playing."""
    b = await _body(request)
    return {"ok": True, "first": _book(request).heard(str(b.get("id") or ""), str(b.get("what") or ""))}


@router.post("/api/handoff/noanswer")
async def handoff_noanswer(request: Request):
    """The page's dead-air guard: nothing from the holder in time. He goes back (the page already
    said the agent did not answer); the return session carries on, the holder is told quietly."""
    b = await _body(request)
    book = _book(request)
    hid, sid = str(b.get("id") or ""), str(b.get("session_id") or "")
    cur = book.current()
    working = holder_working(request.app, sid)
    if working and cur and await blocked_on_prompt(request, cur["to"]):
        working = False  # its turn waits on a prompt he must answer: the guard may still bring him back
    no = book.no_answer_refusal(hid, sid, working)
    if no:
        return JSONResponse(status_code=409, content=no)
    if b.get("check"):  # the page asks first, before it says the agent did not answer
        return {"ok": True, "check": True}
    h = book.no_answer(hid, sid)
    if not h:
        return {"ok": False, "code": "no_handoff"}
    _announce(request, book)
    device = str(b.get("device") or "") or h.get("device") or ""
    scode, sw = await _switch(request, h["ret"], device, "agent:live-handoff", h["id"])
    ret_note, hold_note = noanswer_notes(h, _user(request))
    blocked = await blocked_on_prompt(request, h["to"])
    if blocked:  # it became blocked mid-handoff: the return session says so
        book._log({"event": "blocked_on_prompt", "id": h["id"], "to": h["to"].get("name"), "at": "no_answer",
                   "about": blocked["about"]})
        ret_note = blocked_note(h, blocked["about"], _user(request))

    async def tell():
        await _fleet(request, h["ret"], ["wake", h["ret"]["session_id"], ret_note, "live-handoff"])
        await _fleet(request, h["to"], ["msg", h["to"]["session_id"], hold_note, "live-handoff",
                                        "--priority", "1", "--no-wake"])
    _bg(tell())
    return {"ok": True, "returned_to": h["ret"], "applied": sw.get("applied") if scode == 200 else False,
            **({"blocked": blocked} if blocked else {})}


@router.post("/api/handoff/back")
async def handoff_back(request: Request):
    b = await _body(request)
    book = _book(request)
    code, out = book.back(b.get("caller"), b.get("summary") or "", book.viewing)
    if code != 200:
        return JSONResponse(status_code=code, content=out)
    h = out["handoff"]
    res = {"ok": True, "ret": h["ret"], "to": h["to"], "topic": h.get("topic"), "late": bool(out.get("late")),
           "how": h.get("how"), "applied": None, "kind": h.get("kind") or "question"}
    if out.get("late"):
        res["why"] = out.get("why") or "unknown"
    if out.get("late_return"):  # he was back with it (its screen): a real return, as if live
        res["late_return"] = True
    if out.get("switch"):
        _announce(request, book)
        scode, sw = await _switch(request, h["ret"], h.get("device") or "", str(b.get("by") or "agent")[:80], h["id"])
        res["applied"] = sw.get("applied") if scode == 200 else False
        if scode != 200:
            res["switch_error"] = sw.get("detail") or sw.get("code")
    return res


@router.post("/api/handoff/next")
async def handoff_next(request: Request):
    """The page heard "next" (or "back to ...") as the whole utterance to the holder."""
    b = await _body(request)
    book = _book(request)
    sid = str(b.get("session_id") or "")
    cur = book.current()
    if not cur or cur["to"]["session_id"] != sid or not is_return_phrase(b.get("text") or "", cur["ret"].get("name") or ""):
        return {"ok": False, "code": "no_handoff"}
    h = book.next(sid)
    _announce(request, book)
    device = str(b.get("device") or "") or h.get("device") or ""
    scode, sw = await _switch(request, h["ret"], device, "agent:live-handoff", h["id"])
    # The return session carries on now; the holder sends its summary and keeps quiet.
    user = _user(request)

    async def tell():
        await _fleet(request, h["ret"], ["wake", h["ret"]["session_id"], return_note(h, user), "live-handoff"])
        await _fleet(request, h["to"], ["wake", h["to"]["session_id"], holder_note(h, user), "live-handoff"])
    _bg(tell())
    return {"ok": True, "returned_to": h["ret"], "applied": sw.get("applied") if scode == 200 else False}


@router.post("/api/handoff/left")
async def handoff_left(request: Request):
    b = await _body(request)
    book = _book(request)
    h = book.left(str(b.get("session_id") or ""), str(b.get("by") or ""))
    if h:
        _announce(request, book)
        _bg(_fleet(request, h["to"], ["msg", h["to"]["session_id"],
                                       f"[live handoff] {_user(request)} switched away in the app, so your handoff ended. Do not speak to him. "
                                       "Send what you learned with hand_back(summary) (it goes quietly to "
                                       f"{h['ret'].get('name') or 'the session that passed him to you'}), or message_session later.",
                                       "live-handoff", "--priority", "1", "--no-wake"]))
    return {"ok": True, "ended": bool(h)}


@router.post("/api/handoff/cancel")
async def handoff_cancel(request: Request):
    b = await _body(request)
    book = _book(request)
    h = book.cancel(str(b.get("id") or ""), str(b.get("why") or ""))
    if h:
        _announce(request, book)
        await _switch(request, h["ret"], h.get("device") or "", "agent:live-handoff", h["id"])
    return {"ok": True, "cancelled": bool(h)}
