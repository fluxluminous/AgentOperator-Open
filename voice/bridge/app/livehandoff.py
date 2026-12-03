"""Live handoff (trial): the operator, or any agent, passes the owner to another session
like a host passing a microphone.

It should feel like a real handoff: real conversations, with each session announcing itself or
announced by the operator.

The fleet tools hand_to / hand_back (fleet/livehandoff.py) post here. One handoff is live at a
time: who holds the owner (to), who the owner goes back to (ret), the topic, the device, the chain of
sessions it passed through. The app switches through the agent switch (appswitch.py) with the
handoff id on the command, so the page waits for a gap in speech before it switches.

Return target: the session that started the chain. From the operator's queue that is the
operator; from any other agent it is that agent. A holder that hands the owner on (chained) keeps the
same return target, so a chain never loops and never strands the owner. Handing "on" to the return
session itself is refused: that is hand_back.

Ends: hand_back by the holder; "next" or "back to the operator" as the whole utterance (the page
posts /api/handoff/next; the bridge switches back, wakes the return session and asks the holder
for its summary); a deliberate switch of the owner's own in the app (quiet, no speech); a newer handoff
by someone else (replaced); 60 minutes with no end (expired). A holder whose handoff ended
without its hand_back may still send the summary for 30 minutes: it goes quietly to the inbox
of its return session.

    GET  /api/handoff?device=&proto=  {ok, on, active, prepared, proto}  (the page says its protocol)
    POST /api/handoff                 {to:{session_id,name,machine}, caller:{...}, topic, device?, by}
    POST /api/handoff/back            {caller:{...}, summary}
    POST /api/handoff/next            {session_id, device, text}  (the page's safety net)
    POST /api/handoff/left            {session_id, device, by}    (the owner switched by themselves)
    POST /api/handoff/cancel          {id, why}                   (the tool could not reach the agent)
    POST /api/handoff/prepare         {to:{...}, caller:{...}, topic}  (hand_prepare, or hand_to's next_agent)
    POST /api/handoff/unprepare       {session_id}                (the prepare message did not reach it)
    POST /api/handoff/ready           {caller:{...}, opening, voice?, speed?}  (hand_ready)
    POST /api/handoff/heard           {id, what}                  (the page: the agent's first words played)
    POST /api/handoff/noanswer        {id, session_id, device}    (the page: nothing from the agent in time)

Prepared openings (an agent's questions are queued ahead, so the user is not left waiting for
the agent to form a question after the transfer): an agent asked ahead (prepare) gives its opening (who it is plus
its question) with hand_ready; the bridge keeps it per agent and topic, has the clip made in the
agent's voice at once, and the next handoff to that agent carries it: the page speaks it the
moment the switch lands, and the agent learns by a quiet inbox note (folded in with the owner's answer)
that its opening was already said. At most MAX_PREPARED wait at a time (waking a big cold
session costs real usage); asked and never ready ones go after PREP_ASK_S, ready ones after
PREP_READY_S. A handoff that starts while its agent is still preparing (asked under PREP_LATE_S
ago) waits for the opening (spoken as soon as it comes); none within AWAIT_S, the agent is woken
to speak for itself.

Heard (after a late opening was never played: the phone ran a page build from
before prepared openings, and the agent's reply was [quiet] as told, so the owner heard only the
thinking sound for 52 s): the bridge no longer trusts that the page said an opening. The page
posts /api/handoff/heard when the agent's first words (its opening or a reply) start playing; an
opening not heard HEARD_WAIT_S after the owner arrived, the agent is woken to say it itself as an
ordinary reply (spoken by any page build), and the handoff is marked unheard so the page never
says it too. The page's own dead-air guard (livehandoff.js NUDGE_MS, GIVE_UP_MS) says a short
line, then brings the owner back with /api/handoff/noanswer (logged as an end "no_answer").

No answer (a DesignBot and a MabelBot handoff): both openings were
ready and the page said them, but the phone app was in the background with its turn handed to
the shell's background voice (BgVoice), armed for the operator's session only. Everything the
page said for the agent (the opening, the guard's lines, the agent's own reply a second after it
was woken) waited for the owner's return, so the owner heard silence, then the owner was sent back. The page now moves
the shell to the agent it switched to (app.js bgFollow). Here: an opening not heard in time is
said by the bridge itself as an ordinary reply turn of the agent's session (say_turn), never by
waking the agent (it may be blocked, or slow); a page older than PROTO (it reports its protocol
with GET /api/handoff?device=&proto=) is never handed the opening: the bridge says it the same
way the moment the switch lands (logged stale_page). An agent whose terminal shows a menu or a
permission prompt is not put through or prepared (blocked_on_prompt, with the prompt in plain
words): the owner would only hear silence.

What the owner hears is what the owner sees: the opening was spoken, but
the only copy in the agent's conversation was its [quiet] reply to the prepare message, folded
into a "Background" line, so the newest bubble the owner could see was last night's "Handed back.".
Now an opening the page played (heard "opening") or the bridge said is kept here (said) and
the agent's history (main.py transcript) carries it as a normal reply at the time it was said,
turn id "handoff-<id>", which the page also uses for the bubble it draws as the opening plays,
so a reload or a late history never shows it twice. "Handed over." / "Handed back." (words the
harness asks for after a hand tool) are never shown as a reply (relay.py, quietmode.py).

Coming back (same day: the owner left MabelBot for another session, came back by hand and talked to
it; its hand_back then only went quietly to the operator and the owner stayed where the owner was): a handoff
ended by the owner's own switch (switched_away) or by the dead-air guard (no_answer) may RESUME for
RESUME_S: the owner is back on that agent's screen and talks to it (the page posts /api/handoff/resume),
so its replies are spoken and "next" works again. And a hand_back from such a handoff's agent
while the page shows that agent (pages report what they show: /api/handoff/view) is a real
return: the owner is switched back and the return session woken with the summary. Elsewhere, the owner is not
moved, and the tool says so.

Log: one line per start and per end in ~/.agentoperator/fleet/live-handoffs.jsonl (how it
ended, duration). Setting liveHandoff (global, default on for the trial) turns it off.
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
HEARD_WAIT_S = 10.0      # an opening the page has not played this long after the owner arrived: the agent says it
MAX_OPENING = 320
PROTO = 2                # the page's handoff protocol; 2: it moves the shell's background voice to the agent
PAGE_SEEN_S = 12 * 3600  # a page's reported protocol counts this long
SCREEN_S = 6.0           # reading a target's terminal for a prompt takes at most this long
RESUME_S = 30 * 60       # a handoff the owner left by themselves resumes when the owner comes back and talks this soon
RESUMABLE = {"switched_away", "no_answer"}  # ends that were not a goodbye
VIEW_S = 6 * 3600        # what a page reported it shows counts this long
SAID_KEEP = 60           # spoken openings kept for the agents' histories (the newest)
DELIBERATE = {"tap", "row", "chip", "banner", "swipe", "pin", "create", "voice", "wake", "button", "intent"}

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
    least half the smaller one's words shared ("the logo" and "logo on card 2.3")."""
    na, nb = _norm_text(a), _norm_text(b)
    if not na or not nb or na in nb or nb in na:
        return True
    wa, wb = _words(a), _words(b)
    if not wa or not wb:
        return True
    return len(wa & wb) * 2 >= min(len(wa), len(wb))


def clean_opening(text: str) -> str:
    """One or two spoken sentences: one line, no marker, no wrapping quotes, capped."""
    s = re.sub(r"[\x00-\x1f\x7f]", " ", str(text or ""))
    s = re.sub(r"^\s*\[(?:quiet|attention)\]\s*", "", s, flags=re.I)
    s = re.sub(r"\s+", " ", s).strip().strip('"').strip("“”").strip()
    return s[:MAX_OPENING].strip()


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
                             "how") if k in h}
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
                   "chain": len(h.get("chain") or [])})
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

    def page_view(self, device: str, sid: str) -> None:
        """A page reported the session it shows now (each switch: POST /api/handoff/view)."""
        device = re.sub(r"[^A-Za-z0-9_.:-]", "", str(device or ""))[:64]
        sid = str(sid or "")[:128]
        if not device:
            return
        e = self.pages.setdefault(device, {"proto": 0, "at": 0})
        changed = e.get("sid") != sid
        e["sid"], e["sid_at"] = sid, self.clock()
        if changed:
            self._save()

    def viewing(self, device: str = "") -> str:
        """The session the app shows now: that device's page, else the page that reported last.
        "" when not known (no report lately)."""
        now = self.clock()
        fresh = {k: v for k, v in self.pages.items() if v.get("sid") and now - float(v.get("sid_at") or 0) < VIEW_S}
        if device and device in fresh:
            return fresh[device]["sid"]
        best = max(fresh.values(), key=lambda v: float(v.get("sid_at") or 0), default=None)
        return best["sid"] if best else ""

    # -- what the owner heard
    def _said(self, h: dict, text: str) -> None:
        """An opening was spoken to the owner: kept so the agent's history shows it (merge_openings)."""
        if not text or any(x.get("hid") == h["id"] for x in self.said):
            return
        self.said = (self.said + [{"sid": h["to"]["session_id"], "hid": h["id"], "text": text,
                                   "at": self.clock()}])[-SAID_KEEP:]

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

    def start(self, to, caller, topic: str = "", device: str = "") -> tuple[int, dict]:
        to, caller = _who(to), _who(caller)
        topic = re.sub(r"\s+", " ", str(topic or "")).strip()[:200]
        if not to["session_id"] or not caller["session_id"]:
            return 400, {"ok": False, "code": "bad_args", "detail": "to and caller need a session_id"}
        if _same(to, caller):
            return 409, {"ok": False, "code": "self", "detail": "That is you: the owner is already talking to you."}
        cur = self.current()
        replaced = None
        if cur and _same(caller, cur["to"]):  # the holder hands the owner on: same return target
            if _same(to, cur["ret"]):
                return 409, {"ok": False, "code": "use_hand_back",
                             "detail": f"{cur['ret'].get('name') or 'That session'} is where the owner goes back to: call hand_back(summary) instead."}
            chain = list(cur.get("chain") or []) + [to["session_id"]]
            if len(chain) > MAX_CHAIN:
                return 409, {"ok": False, "code": "chain_too_long",
                             "detail": f"The owner has been passed {MAX_CHAIN - 1} times: call hand_back(summary) so the owner goes back to {cur['ret'].get('name') or 'the start'}."}
            ret = cur["ret"]
            prior = self._end("passed")
        else:
            if cur and _same(to, cur["to"]):
                return 409, {"ok": False, "code": "already",
                             "detail": f"The owner is already with {to.get('name') or 'that session'} (a handoff from {cur['by_session'].get('name')})."}
            if cur:
                replaced = self._end("replaced")
            chain, ret, prior = [to["session_id"]], caller, None
        h = {"id": secrets.token_hex(6), "to": to, "ret": ret, "by_session": caller, "topic": topic,
             "device": str(device or "")[:64], "chain": chain, "started": self.clock()}
        prep = self._take(to, topic)
        if h["device"] and self.page_proto(h["device"]) < PROTO:
            # A page from before this protocol is never handed the opening (it may not know
            # openings, or hold it where the owner cannot hear it): the bridge says it as a reply.
            h["stale"] = True
        if prep and prep.get("opening"):
            h["bridge_says" if h.get("stale") else "opening"] = prep["opening"]
        elif prep and self.clock() - prep.get("asked", 0) < PREP_LATE_S:
            h["awaiting"] = True  # it is preparing right now: its opening is spoken when it comes
        self.active = h
        self._save()
        self._log({"event": "start", "id": h["id"], "to": to.get("name") or to["session_id"], "by": caller.get("name"),
                   "ret": ret.get("name") or ret["session_id"], "topic": topic, "chain": len(chain),
                   "to_machine": to.get("machine") or None})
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
            return 409, {"ok": False, "code": "already", "detail": f"The owner is with {to.get('name') or 'that session'} now."}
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
                                   "the owner is with one of them. Never the whole queue: a cold wake costs real usage."}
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
        cur = self.current()
        if cur and _same(caller, cur["to"]):
            if cur.get("awaiting") and not cur.get("opening") and not cur.get("bridge_says"):
                cur["bridge_says" if cur.get("stale") else "opening"], cur["awaiting"] = text, False
                self._save()
                self._log({"event": "opening_late", "id": cur["id"], "to": cur["to"].get("name")})
                return 200, {"ok": True, "live": True, "handoff": cur, "opening": text}
            return 409, {"ok": False, "code": "live_now",
                         "detail": "The owner is with you now, live: just talk with them (your reply is spoken)."}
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
        """The switch to the holder landed on the owner's page: the live handoff, now marked."""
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

    def no_answer(self, hid: str, sid: str) -> dict | None:
        """The page heard nothing from the holder in time: the owner goes back."""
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
        by the owner's own switch or the guard (RESUMABLE, under RESUME_S ago) and the app shows that
        agent now (viewing): the owner is back on the line with it, so it is a real return (late_return:
        switch, wake). why: "elsewhere" (the app shows another session) or "unknown"."""
        caller = _who(caller)
        summary = re.sub(r"\s+", " ", str(summary or "")).strip()[:600]
        cur = self.current()
        if cur and _same(caller, cur["to"]):
            done = self._end("hand_back", summary)
            return 200, {"ok": True, "switch": True, "handoff": done}
        now = self.clock()
        for r in reversed(self.recent):
            if _same(caller, r["to"]) and now - r.get("ended", 0) < LATE_S and not r.get("summary_sent"):
                r["summary_sent"] = True
                if callable(viewing):  # what the handoff's device shows (HandoffBook.viewing)
                    viewing = viewing(r.get("device") or "")
                back = r.get("how") in RESUMABLE and now - r.get("ended", 0) < RESUME_S and bool(viewing) \
                    and viewing == r["to"]["session_id"]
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
        """The handoff the owner may still count themselves on the line in: the newest ended one, ended by
        the owner's own switch or the guard (RESUMABLE) under RESUME_S ago, no summary sent since, and
        nothing live now."""
        if self.current() or not self.recent:
            return None
        r = self.recent[-1]
        if r.get("how") not in RESUMABLE or r.get("summary_sent") or self.clock() - r.get("ended", 0) >= RESUME_S:
            return None
        return r

    def resume(self, sid: str, hid: str = "") -> dict | None:
        """The owner came back to that agent and talks to it: the handoff is live again (its replies are
        spoken, "next" and hand_back work as before). The live handoff, or None."""
        r = self.resumable()
        if not r or r["to"]["session_id"] != sid or (hid and r["id"] != hid):
            return None
        self.recent.remove(r)
        h = {k: v for k, v in r.items() if k not in ("ended", "how", "summary_sent")}
        h["resumed"] = int(h.get("resumed") or 0) + 1
        h["started"] = self.clock()  # MAX_S counts from now
        self.active = h
        self._save()
        self._log({"event": "resumed", "id": h["id"], "to": h["to"].get("name") or sid, "after": r.get("how"),
                   "away_s": round(self.clock() - r.get("ended", 0))})
        return h

    def next(self, sid: str) -> dict | None:
        """The owner said "next" (or "back to ...") to the holder: the ended handoff, or None."""
        cur = self.current()
        if not cur or cur["to"]["session_id"] != sid:
            return None
        return self._end("next")

    def left(self, sid: str, by: str = "") -> dict | None:
        """The owner switched to another session themselves: the handoff ends quietly."""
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
def _book(request: Request) -> HandoffBook:
    """The book kept in the manager's config folder (made on first use)."""
    path = Path(request.app.state.mgr.config_dir) / "live_handoff.json"
    b = getattr(request.app.state, "handoffs", None)
    if b is None or b.path != path:
        b = request.app.state.handoffs = HandoffBook(path, log_path=LOG_PATH)
    return b


def _on(request: Request) -> bool:
    from .settings import SettingsStore
    try:
        return SettingsStore(Path(request.app.state.mgr.config_dir) / "settings.json").value(SETTING) is not False
    except Exception:  # noqa: BLE001  unreadable: the trial default (on)
        return True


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


def holder_note(h: dict, user: str = "The owner") -> str:
    """To a holder whose handoff ended because the owner said "next": its summary, and silence."""
    ret = h["ret"].get("name") or "the operator"
    return (f"[live handoff] {user} said \"next\" and was put back to {ret}. Do not speak to them and do not reply "
            f"to this. Call the fleet tool hand_back(summary=...) now, with one or two sentences of what was "
            f"decided or is still open, then end your turn with no other words.")


def return_note(h: dict, user: str = "The owner") -> str:
    """To the return session when the owner said "next": the owner is back, carry on."""
    to = h["to"].get("name") or "the agent"
    topic = f" about {h['topic']}" if h.get("topic") else ""
    return (f"[live handoff] {user} said \"next\" while talking with {to}{topic}, and is back with you now. "
            f"{to}'s summary will reach your inbox when it sends one. Carry on with the next item, briefly. Put "
            f"the line [attention] alone at the top of your reply so it is spoken to them.")


LIVE_RULES = ("Talk in short spoken sentences, one question at a time, and keep the conversation going as long as "
              "the owner keeps talking. When you have what you need, or the owner says \"next\" or \"back to {ret}\", say one short "
              "closing line, then call the fleet tool hand_back(summary=...) with one or two sentences of what was "
              "decided or is still open. If anything is still asked of you after that call, write only: Handed back. "
              "(it is not spoken). If the owner asks you to put another agent on, call hand_to(agent=..., topic=...).")


def spoken_note(h: dict, user: str = "The owner") -> str:
    """To the holder whose prepared opening was spoken on arrival: quiet, folded in with the owner's answer."""
    by = h["by_session"].get("name") or "Another agent"
    ret = h["ret"].get("name") or "the operator"
    topic = h.get("topic") or "your question"
    return (f"[live handoff] {user} is with you now, live by voice, about: {topic}. {by} put them through. Your "
            f"opening \"{h.get('opening') or ''}\" has already been spoken to them in your voice, so do not say it "
            f"again: their answer to it comes next. Everything you write is spoken to them. " + LIVE_RULES.format(ret=ret))


def noanswer_notes(h: dict, user: str = "The owner") -> tuple[str, str]:
    """(to the return session, to the holder) when the owner came back because the holder said nothing."""
    to = h["to"].get("name") or "the agent"
    topic = f" about {h['topic']}" if h.get("topic") else ""
    ret = (f"[live handoff] {user} was put through to {to}{topic}, but {to} said nothing for a while, so they are "
           f"back with you now (they heard that {to} did not answer). Carry on with the next item, briefly. Put the "
           f"line [attention] alone at the top of your reply so it is spoken to them.")
    hold = (f"[live handoff] {user} heard nothing from you for a while, so they were put back to "
            f"{h['ret'].get('name') or 'the operator'}. Do not speak to them. If you still need them, send what you "
            f"have with hand_back(summary) (it goes quietly), or use message_session later.")
    return ret, hold


def speak_now_note(h: dict, user: str = "The owner") -> str:
    """To a holder that was still preparing when the owner arrived and gave no opening in time."""
    by = h["by_session"].get("name") or "Another agent"
    ret = h["ret"].get("name") or "the operator"
    topic = h.get("topic") or "a question you have for them"
    return (f"[live handoff] {user} is with you now, live by voice, about: {topic} ({by} put them through), and has "
            f"not heard you yet. Do not call hand_ready. As your reply, say who you are in a few words and ask your "
            f"question. Everything you write is spoken to them. " + LIVE_RULES.format(ret=ret))


def blocked_note(h: dict, about: str, user: str = "The owner") -> str:
    """To the return session when the owner came back because the holder sits on a terminal prompt."""
    to = h["to"].get("name") or "the agent"
    return (f"[live handoff] {user} was put through to {to}, but {to} is waiting on a prompt in its terminal "
            f"({about}), so it could not answer and they are back with you now. Tell them in one short line that "
            f"{to} needs them to answer its card first (Needs you), then carry on with the next item. Put the line "
            f"[attention] alone at the top of your reply so it is spoken to them.")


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
        ("the owner was not put through", "hand them over again")
    return {"ok": False, "code": "blocked_on_prompt", "kind": b["kind"], "about": b["about"],
            "detail": f"{who} is waiting on {what}: {b['about']}. It cannot talk until that is answered, so {done}. "
                      f"Tell them to answer its card first (Needs you), then {again}."}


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


async def _late_arrival(request: Request, hid: str, cid: str) -> None:
    """The switch was not applied in time (app in the background, phone locked): when the page
    claims it later (within the switch's life), the owner is there now: the opening is seen to."""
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


async def _presynth(request: Request, sid: str, text: str, voice: str = "", speed=None) -> None:
    """Make the opening's clip now, in the agent's voice at the page's synth speed: the page's
    request on arrival is then a cache hit (proxy.synth keeps clips by text, voice, speed)."""
    from .proxy import synth
    from .spoken import spell_for_speech
    try:
        if not voice or speed is None:
            v = request.app.state.mgr.voices.get(sid)
            voice, speed = voice or v.get("voice"), v.get("speed") if speed is None else speed
        await synth(spell_for_speech(text), voice, synth_speed(speed), request)
        log.info("handoff opening for %s made ahead (%d chars)", sid[:8], len(text))
    except Exception as e:  # noqa: BLE001  the page makes it on arrival instead
        log.info("handoff opening for %s not made ahead: %r", sid[:8], e)


async def _watch_heard(request: Request, hid: str) -> None:
    """The owner is on the line and the handoff carries an opening: the page says it and posts heard.
    Not heard within HEARD_WAIT_S (a page that missed it, a frozen page), the bridge says it
    itself as an ordinary reply of the agent's session, which every page speaks. Never by
    waking the agent (it may be slow, or blocked on a prompt)."""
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
    return {"ok": True, "on": _on(request), "active": view(book.current()), "prepared": book.waiting(), "proto": PROTO,
            "resumable": view(book.resumable())}


@router.post("/api/handoff/view")
async def handoff_view(request: Request):
    """The page: the session it shows now (each switch). A late hand_back of an agent the owner is back
    with is then a real return (HandoffBook.back viewing)."""
    b = await _body(request)
    _book(request).page_view(str(b.get("device") or ""), str(b.get("session_id") or ""))
    return {"ok": True}


@router.post("/api/handoff/resume")
async def handoff_resume(request: Request):
    """The page: the owner talks to the agent of a handoff the owner left by themselves (resumable), so the owner is on
    the line with it again. Its replies are spoken; "next" and hand_back work."""
    b = await _body(request)
    book = _book(request)
    h = book.resume(str(b.get("session_id") or ""), str(b.get("id") or ""))
    if not h:
        return {"ok": False, "code": "not_resumable"}
    _announce(request, book)
    return {"ok": True, "handoff": view(h)}


HIDDEN_REFUSAL = {"ok": False, "code": "hidden",
                  "detail": "That is the operator's hidden support agent: the owner is never put through to it. "
                            "Relay its question to the owner in your own words."}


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
    if out.get("live"):  # the owner is with it already (or its switch is on the way): the page speaks it now
        h = out["handoff"]
        _announce(request, book)
        _bg(_fleet(request, h["to"], ["msg", h["to"]["session_id"], spoken_note(dict(h, opening=text), _user(request)),
                                       "live-handoff", "--priority", "1", "--no-wake"]))
        if h.get("arrived"):  # else the start sees to it when its switch lands
            _bg(_say_opening(request, h["id"]) if h.get("bridge_says") else _watch_heard(request, h["id"]))
        return {"ok": True, "live": True, "opening": text}
    sid = out["to"]["session_id"]
    _bg(_presynth(request, sid, text, str(b.get("voice") or ""), b.get("speed")))
    try:  # every page fetches the clip too, so it plays the instant the owner arrives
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
    cur = book.current()
    if to["session_id"] and not (cur and _same(to, cur["to"])):
        blocked = await blocked_on_prompt(request, to)
        if blocked:  # the owner would hear only silence: not put through
            book._log({"event": "blocked_on_prompt", "to": to.get("name"), "at": "hand_to", "about": blocked["about"]})
            return JSONResponse(status_code=409, content=blocked_refusal(blocked, to.get("name")))
    code, out = book.start(b.get("to"), b.get("caller"), b.get("topic") or "", device)
    if code != 200:
        return JSONResponse(status_code=code, content=out)
    h = out["handoff"]
    old = out.get("replaced")
    if old:  # someone else's handoff ended under its holder: tell it quietly
        _bg(_fleet(request, old["to"], ["msg", old["to"]["session_id"],
                                       f"[live handoff] {_user(request)} was put through to someone else, so your handoff ended. "
                                       "Do not speak to them. If you still need them, use message_session or waiting_on_owner.",
                                       "live-handoff", "--priority", "1", "--no-wake"]))
    _announce(request, book)  # before the switch: the page knows the handoff when it arrives
    scode, sw = await _switch(request, h["to"], device, str(b.get("by") or "agent")[:80], h["id"])
    if scode != 200:
        book.cancel(h["id"], sw.get("code") or "switch")
        _announce(request, book)
        return JSONResponse(status_code=scode, content=sw)
    arrived = book.arrived(h["id"]) if sw.get("applied") else None
    # out["opening"] is what start found: a late opening that came during the switch already
    # sent its own note from hand_ready (it was sent twice before).
    if out.get("opening") == "ready":  # said on arrival: the agent learns it with the owner's answer (inbox, no wake)
        said = dict(h, opening=h.get("opening") or h.get("bridge_says"))
        _bg(_fleet(request, h["to"], ["msg", h["to"]["session_id"], spoken_note(said, _user(request)),
                                       "live-handoff", "--priority", "1", "--no-wake"]))
    elif h.get("awaiting"):
        _bg(_await_opening(request, h["id"]))
    if arrived and arrived.get("bridge_says"):  # a stale page: the bridge says it now, as a reply
        _bg(_say_opening(request, h["id"]))
    elif arrived and arrived.get("opening"):  # the page says it: make sure it was heard
        _bg(_watch_heard(request, h["id"]))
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
    """The page's dead-air guard: nothing from the holder in time. The owner goes back (the page already
    said the agent did not answer); the return session carries on, the holder is told quietly."""
    b = await _body(request)
    book = _book(request)
    h = book.no_answer(str(b.get("id") or ""), str(b.get("session_id") or ""))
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
           "how": h.get("how"), "applied": None}
    if out.get("late"):
        res["why"] = out.get("why") or "unknown"
    if out.get("late_return"):  # the owner was back with it (its screen): a real return, as if live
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
                                       f"[live handoff] {_user(request)} switched away in the app, so your handoff ended. Do not speak to them. "
                                       "Send what you learned with hand_back(summary) (it goes quietly to "
                                       f"{h['ret'].get('name') or 'the session that passed them to you'}), or message_session later.",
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
