"""Live Lightning round (L-240, 2026-12-09): every agent prepares its own opening, and he is brought
only to agents that are ready.

To building it and retiring the canned lines: "Yes, please."

The stored loops stay as they are (files, fleet tools, the freshness gate, the round's order):
they become a reminder to the agent, not a script for the app. When he turns the round on, the
page posts the agents its loop stops belong to (each with its loop ids and titles); this bridge
asks them all at once to prepare (`fleet.py round-prepare`, which sends fleet/liveround.py's
PREPARE through the same path the round's refresh used, so a stopped or archived session is
woken exactly as before). Each agent rechecks, closes what is settled, and calls the fleet tool
round_ready with one opening in its own words (or nothing=true). The page brings him to the agents
that are ready (the first ready first, then the round's own order among ready ones), says the
opening as the agent's reply in its voice, and his answer goes to the agent as an ordinary
message with an app note quoting it.

    GET  /api/round                    {ok, on, round, ready_s, agents: [...]}: the round now
    POST /api/round/start {stops, fresh, device, why}  stops: [{session_id, name, agent, machine,
                                       loops: [{id, title}], items: [{id, title, kind}]}]; items: his
                                       list items the agent owns (Dec 9, 7:55 PM:
                                       the app never reads them, the agent is asked about them);
                                       asks: [{id, title, kind: block|ask|waiting}]: its open asks
                                       and hard blocks, and a last reply waiting on him (Dec 9, late
                                       evening: none is a round stop by itself, so it is asked);
                                       fresh: his own switch on (a new round).
                                       Agents asked are sent the prepare message in the background,
                                       with where he is now in words (herenow.py where_now, Dec 10).
    POST /api/round/ready {caller, opening, loop, nothing, voice?, speed?}   round_ready
    POST /api/round/landed {session_id, n, device}   the page presented that opening (it is used)
    POST /api/round/answered {session_id, n}         his answer to it went to the agent
    POST /api/round/end {why}          he turned the round off

Per agent: asked -> ready | nothing | timeout (no answer READY_S after it was asked; a later
round_ready still makes it ready, and it joins the round then) | unreached (the send failed) |
unwoken (in its inbox, but its Mac could not wake it: not preparing, Dec 10);
ready -> used (landed) -> asked again by his answer itself (answered: the page's app note on his
answer asks the agent for its next opening, web liveround.js NEXT_ASK; Dec 9, 9:05 PM, the round ran
dry with nine loops open because nothing asked an agent for its next opening after its first was
answered, and the 10-minute rule below kept every start from asking it). A start (his switch on, a
new agent, or the page's refill when fewer than three stops are ready ahead of him) asks again: an
unreached agent at once; one whose answer-ask timed out once NEXT_GRACE_S passed since his answer and
its session is not busy (a real prepare message then, never queued behind its turn on his answer);
one that said nothing, never answered a prepare message, or whose opening he skipped (used, no
answer) only after ASK_AGAIN_S, or when a loop id it was not asked about appears (no loop of
re-asking, nothing he passed on read again at once). An entry is kept KEEP_S across round
restarts; since Dec 12 (the re-ask gates, roundgates.py gate 1) a ready opening is presented only in the
round whose prepare cycle it was given in and only when it is newer than his last message to that agent;
otherwise it is stale and the agent is asked again (until Dec 12 a ready opening was kept across rounds,
so turning the round off and on woke nobody twice).
L-290 (Dec 13, 2026): while the round is on, a ready opening of this round he has not heard is kept past
KEEP_S. He left the round on overnight (one tap at 11:39 PM), the page kept topping it up, and each
top-up found an agent pruned 30 minutes after it went ready, so it was asked to prepare again: 19
prepare rounds, 32 wakes, the same opening every time. A kept opening still goes stale (gate 1) when
the round ends or a new one starts, when he messages or answers that agent, and when the loop it names
(one the round named for it) no longer waits on him in a loop feed read after the opening was given
(open_loops, the bridge's loop feed: loop closed, put off or settled). The round itself is never
ended for being idle.

The opening, once presented, joins the agent's history as a normal reply (the live handoff's
said store, livehandoff.py opening_item, turn id "handoff-round-..."), so what he heard is what he
sees after a reload. Every step is logged (bridge.log, and one JSON line each in
~/.agentoperator/fleet/live-rounds.jsonl): round-start, round-ask (who, ids), round-asked or
round-unreached per agent, round-ready / round-nothing with the seconds taken, round-timeout,
round-landed (seconds since ready), round-answered, round-end (counts by status).
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import secrets
import sys
import time
from pathlib import Path
from typing import Callable

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from . import procs
from . import roundgates
from .livehandoff import TOO_LONG, _norm_text, _who, clean_opening, too_long

log = logging.getLogger("fleetvoice.liveround")
router = APIRouter()

FLEET_SRC = Path(__file__).resolve().parents[3] / "fleet"
LOG_PATH = Path.home() / ".agentoperator" / "fleet" / "live-rounds.jsonl"
READY_S = 75.0           # an agent that has not answered the prepare message this long is left out of this pass


def _clock_from(e: dict, now: float) -> float:
    """When an asked agent's READY_S runs from: its ask, or its last refused nothing (Dec 17, 9:09 PM,
    ZestFX: told him it dropped the trial, called nothing twice while L-84 still counted, each refused,
    and timed out at 78 s while closing it; its nothing came 3 s later). A refusal shows it is working."""
    return max(float(e.get("asked") or now), float(e.get("alive") or 0))
ASK_AGAIN_S = 10 * 60    # an agent that said nothing, or whose opening he skipped, is not asked again sooner
# A prepare that timed out does not drop the agent from the round while it still has counted items
# (the owner, Dec 10, 2026, about 12:30 PM)
# a start asks it again this long after it was asked, unless its
# session is in a turn (the message waits in its inbox then). Until Dec 10: ASK_AGAIN_S (10 minutes).
TIMEOUT_AGAIN_S = 150.0
SETTLED_KEEP_S = 180.0   # a "nothing" names the loops it settled this long (the page keeps them off the count until the feed catches up)
NEXT_GRACE_S = 180.0     # his answer's note asked for the next opening; one not given by then is asked by a real prepare message
KEEP_S = 30 * 60         # an entry is kept this long after its last change (a ready opening of the round on now: kept, L-290)
MAX_STOPS = 60           # agents one start may name
MAX_LOOPS = 20           # loops listed per agent
PURGE_LOOPS = 60         # in the to-do purge (the round for one agent, L-252): all its to-dos, this many at most
MAX_ITEMS = 20           # list items (his to-dos and other lists) listed per agent
ITEM_ID = 60             # a list item's id (some lists' ids run past 20 characters)
MAX_ASKS = 10            # open asks and hard blocks listed per agent
ASK_KINDS = ("block", "ask", "waiting")  # waiting: its last reply waits on him (no id)
RUN_TIMEOUT_S = 90.0     # the whole fleet.py round-prepare run (its ssh sends have 20 s)
# stale (Dec 12, roundgates.py gate 1): its ready opening was given before his last message to it or in an
# earlier round: never presented, never a wait stop; the next start asks it to prepare again.
STATUSES = ("asked", "ready", "stale", "nothing", "timeout", "unreached", "unwoken", "used")
TURN_RE = re.compile(r"^round-[A-Za-z0-9]{1,16}-[A-Za-z0-9_-]{1,12}-\d{1,4}$")


def _clip(v, n: int) -> str:
    """An id or a short title for the agent's prepare message and the log (never an opening)."""
    return re.sub(r"\s+", " ", re.sub(r"[\x00-\x1f\x7f]", " ", str(v or ""))).strip()[:n]


def speech_of(text: str) -> list:
    """An opening as it is spoken: the sentences a reply of the agent's with these words is said in
    (chunker.py SentenceChunker: a copy block's words read and its fences not, other code said as a
    marker, links and paths short, numbers spelled). The whole opening, never cut (the owner, Dec 10,
    [] when nothing is sayable."""
    from .chunker import SentenceChunker
    c = SentenceChunker()
    return [str(x) for x in c.feed(str(text or "") + "\n") + c.flush() if str(x).strip()]


def _loops(raw, cap: int = MAX_LOOPS) -> list:
    out, seen = [], set()
    for x in (raw or [])[:cap] if isinstance(raw, list) else []:
        if not isinstance(x, dict):
            continue
        lid = _clip(x.get("id"), 20)
        if not lid or lid in seen:
            continue
        seen.add(lid)
        since = _clip(x.get("since"), 10)  # its Since date: an old loop is marked in the prepare message (Dec 10)
        out.append({"id": lid, "title": _clip(x.get("title"), 120),
                    **({"since": since} if re.match(r"^\d{4}-\d{2}-\d{2}$", since) else {})})
    return out


def _items(raw) -> list:
    """His list items the agent owns: [{id, title, kind}], capped. kind: one of the list round's
    loop kinds (listround.py kinds), else to-do."""
    from . import listround
    item_kinds = listround.kinds()
    out, seen = [], set()
    for x in (raw or [])[:MAX_ITEMS] if isinstance(raw, list) else []:
        if not isinstance(x, dict):
            continue
        iid = _clip(x.get("id"), ITEM_ID)
        if not iid or iid in seen:
            continue
        seen.add(iid)
        kind = _clip(x.get("kind"), 10).lower()
        out.append({"id": iid, "title": _clip(x.get("title"), 120), "kind": kind if kind in item_kinds else "to-do"})
    return out


def _asks(raw) -> list:
    """Its open asks and hard blocks (the ask ledger, A-n) and whether its last reply waits on him
    (kind waiting, no id): [{id, title, kind}], capped, blocks first. Dec 9, 2026, late evening: an ask
    or a hard block is no round stop by itself since 9:45 PM, so its agent is asked to prepare."""
    out, seen = [], set()
    for x in (raw or [])[:MAX_ASKS] if isinstance(raw, list) else []:
        if not isinstance(x, dict):
            continue
        kind = _clip(x.get("kind"), 10).lower()
        if kind not in ASK_KINDS:
            continue
        aid = "" if kind == "waiting" else _clip(x.get("id"), 20)
        if (kind != "waiting" and not aid) or (kind, aid) in seen:
            continue
        seen.add((kind, aid))
        out.append({"id": aid, "title": _clip(x.get("title"), 120), "kind": kind})
    return sorted(out, key=lambda a: ASK_KINDS.index(a["kind"]))


def _stop(raw) -> dict | None:
    """One stop from the page: the session, its agent's fleet name and Mac, its loops, its list items
    and its open asks and hard blocks. A stop with none is still an agent to ask (the round for one
    agent)."""
    if not isinstance(raw, dict):
        return None
    to = _who(raw)
    agent = _clip(raw.get("agent"), 80) or to.get("name")
    if not to["session_id"] or not agent:
        return None
    to["name"] = to.get("name") or agent
    purge = raw.get("purge") is True  # the round for this agent alone: all its to-do loops (L-252)
    return {"to": to, "agent": agent, "loops": _loops(raw.get("loops"), PURGE_LOOPS if purge else MAX_LOOPS),
            "items": _items(raw.get("items")), "asks": _asks(raw.get("asks")), **({"purge": True} if purge else {})}


def purge_fill(stops: list, res: dict | None, dismissed: dict | None = None) -> list:
    """The to-do purge (L-252, Dec 10, 2026, agreed with his to-do agent): a stop the page marks purge
    (the round for one agent, web agentRoundAsk) gets ALL that agent's to-do loops from the last loop
    feed read added to its loops (loopfeed.todo_loops), up to PURGE_LOOPS. A purge stop with nothing at
    all (no loops, list items or asks) is dropped: nobody is asked for nothing."""
    from .loopfeed import todo_loops
    out = []
    for raw in stops or []:
        if not isinstance(raw, dict) or raw.get("purge") is not True:
            out.append(raw)
            continue
        have = [x for x in raw.get("loops") or [] if isinstance(x, dict)]
        ids = {str(x.get("id") or "") for x in have}
        extra = [x for x in todo_loops(res, str(raw.get("agent") or ""), str(raw.get("machine") or ""), dismissed)
                 if x["id"] not in ids]
        loops = (have + extra)[:PURGE_LOOPS]
        if not (loops or raw.get("items") or raw.get("asks")):
            continue
        out.append(dict(raw, loops=loops))
    return out


def matches(e: dict, caller: dict) -> bool:
    """The caller is this entry's agent: its session, or its name (session or fleet name) on its Mac."""
    if not e or not caller:
        return False
    to = e.get("to") or {}
    if caller.get("session_id") and caller["session_id"] == to.get("session_id"):
        return True
    cn = _norm_text(caller.get("name"))
    if not cn:
        return False
    same_mac = not caller.get("machine") or not to.get("machine") or caller["machine"] == to["machine"]
    return same_mac and cn in {_norm_text(to.get("name")), _norm_text(e.get("agent"))}


class RoundBook:
    """The live round and its agents. Kept in path (a bridge restart keeps it)."""

    def __init__(self, path: Path | None = None, log_path: Path | None = LOG_PATH, clock: Callable[[], float] = time.time,
                 gates: "roundgates.GateMemory | None" = None):
        self.path, self.log_path, self.clock = path, log_path, clock
        self.round: dict | None = None
        self.agents: dict[str, dict] = {}  # session id -> entry
        # The loop feed's last read (L-290): () -> (read began, its counted items) or None (no read in hand).
        # Set by book_for from app.state.loopfeed; None in a bare book (no loop is then taken as closed).
        self.open_loops: Callable[[], tuple | None] | None = None
        # The re-ask gates' memory (roundgates.py, Dec 12): beside the book's file, its log beside the round's.
        self.gates = gates or roundgates.GateMemory(
            Path(path).with_name("round_gates.json") if path else None,
            log_path=Path(log_path).with_name("round-gates.jsonl") if log_path else None, clock=clock)
        self._load()

    # -- storage and log
    def _load(self) -> None:
        if not self.path:
            return
        try:
            d = json.loads(Path(self.path).read_text())
        except (OSError, ValueError):
            return
        if isinstance(d, dict):
            self.round = d.get("round") if isinstance(d.get("round"), dict) else None
            a = d.get("agents")
            self.agents = {k: v for k, v in a.items() if isinstance(v, dict) and isinstance(v.get("to"), dict)} \
                if isinstance(a, dict) else {}

    def _save(self) -> None:
        if not self.path:
            return
        try:
            Path(self.path).write_text(json.dumps({"round": self.round, "agents": self.agents}))
        except OSError as e:
            log.warning("live round: not saved: %r", e)

    def _log(self, row: dict) -> None:
        row = {"ts": round(self.clock(), 3), **row}
        log.info("live-round %s", json.dumps(row))
        if not self.log_path:
            return
        try:
            Path(self.log_path).parent.mkdir(parents=True, exist_ok=True)
            with Path(self.log_path).open("a") as f:
                f.write(json.dumps(row) + "\n")
        except OSError:
            pass

    # -- opening numbers
    def _next_n(self, sid: str, e: dict) -> int:
        """The number of an agent's next opening in this round, never one given before in it. The page's
        bubble and the agent's history key the opening by round, session and number (turn id
        "handoff-round-<rid>-<sid8>-<n>"), so a number given twice in one round is drawn into the older
        bubble and dropped from the history. Until Dec 12, 2026 an entry pruned after KEEP_S (or a round
        that outlived it) began again at 1: at 8:35 PM The Planner's opening n 4 was spoken into the
        bubble of the 7:35 PM opening n 4, so nothing new showed. The round keeps each agent's highest
        number ("hi"); a round saved before this is seeded from the round log."""
        if not self.round:
            return int(e.get("n") or 0) + 1
        hi = self.round.get("hi")
        if not isinstance(hi, dict):
            hi = self.round["hi"] = self._hi_from_log(str(self.round.get("id") or ""))
        n = max(int(e.get("n") or 0), int(hi.get(sid) or 0)) + 1
        hi[sid] = n
        return n

    def _hi_from_log(self, rid: str) -> dict:
        """Each agent's highest opening number of round rid, from the round log (round-ready rows)."""
        hi: dict[str, int] = {}
        if not rid or not self.log_path:
            return hi
        try:
            with Path(self.log_path).open() as f:
                for line in f:
                    if rid not in line or '"round-ready"' not in line:
                        continue
                    try:
                        r = json.loads(line)
                    except ValueError:
                        continue
                    if r.get("round") != rid or r.get("event") != "round-ready":
                        continue
                    full = next((k for k in self.agents if k[:8] == str(r.get("sid") or "")), str(r.get("sid") or ""))
                    hi[full] = max(hi.get(full, 0), int(r.get("n") or 0))
        except OSError:
            pass
        return hi

    # -- state
    def on(self) -> bool:
        return bool(self.round and self.round.get("on"))

    def _prune(self) -> None:
        """Timeouts (logged once, with the seconds) and entries past KEEP_S."""
        now = self.clock()
        changed = False
        for sid, e in list(self.agents.items()):
            if e.get("status") == "asked" and now - _clock_from(e, now) >= READY_S:
                e["status"], e["changed"] = "timeout", now
                changed = True
                self._log({"event": "round-timeout", "round": e.get("round"), "agent": e.get("agent"),
                           "sid": sid[:8], "after_s": round(now - float(e.get("asked") or now), 1)})
            if now - float(e.get("changed") or e.get("asked") or 0) > KEEP_S and not self._keep_ready(e):
                self.agents.pop(sid)
                changed = True
        if changed:
            self._save()

    def _keep_ready(self, e: dict) -> bool:
        """A ready opening of the round on now (L-290): kept past KEEP_S, so the page's top-ups never ask
        the agent to prepare the same opening again. Stale ones (stale_why) are marked by _freshen first."""
        return (self.on() and e.get("status") == "ready"
                and e.get("ready_round", e.get("round")) == (self.round or {}).get("id"))

    def _loop_gone(self, sid: str, e: dict) -> bool:
        """The loop this opening names, one the round named for this agent, no longer waits on him in a loop
        feed read that began after the opening was given (closed, put off, settled). No read: False."""
        lid = str(e.get("loop") or "")
        named = {str(lp.get("id")) for lp in e.get("loops") or [] if isinstance(lp, dict) and lp.get("id")}
        if not lid or lid not in named or not self.open_loops:
            return False
        try:
            got = self.open_loops()
        except Exception:  # noqa: BLE001  no feed: nothing taken as closed
            return False
        if not got:
            return False
        read_at, items = got
        if float(read_at or 0) <= float(e.get("ready_at") or 0):
            return False
        who = {_norm_text(e.get("agent")), _norm_text((e.get("to") or {}).get("name"))} - {""}
        for it in items or []:
            if not isinstance(it, dict) or str(it.get("id") or "") != lid:
                continue
            names = {_norm_text(str(it.get(k) or "").split("/")[0].split("@")[0]) for k in ("agent", "ref")}
            if it.get("sid") == sid or names & who:
                return False
        return True

    # -- gate 1, freshness (roundgates.py; Dec 12, 2026, ZestStuff's 2:39 PM opening said at 3:19 PM after he
    # had settled it with that agent live by 2:53 PM)
    def stale_why(self, sid: str, e: dict) -> str:
        """Why this ready opening may not be presented, or "": given before his last message to that agent,
        or in an earlier round's prepare cycle (one kept from before this gate has no ready_round: its round)."""
        if not e or e.get("status") != "ready":
            return ""
        ready_at = float(e.get("ready_at") or 0)
        his = self.gates.his_at(sid)
        if his and ready_at < his:
            return "older than his message"
        rr = e.get("ready_round", e.get("round"))
        if self.round and rr and rr != self.round.get("id"):
            return "earlier round"
        if self._loop_gone(sid, e):
            return "loop no longer waits on him"
        return ""

    def _freshen(self) -> None:
        """Every stale ready opening marked stale (logged with who and why, in both logs)."""
        changed = False
        for sid, e in self.agents.items():
            why = self.stale_why(sid, e)
            if why:
                changed = True
                self._hold(sid, e, why)
        if changed:
            self._save()

    def _hold(self, sid: str, e: dict, why: str) -> None:
        now = self.clock()
        e.update(status="stale", changed=now, stale_why=why)
        row = {"agent": e.get("agent"), "sid": sid[:8], "n": e.get("n"), "loop": e.get("loop") or None, "why": why,
               "ready_at": e.get("ready_at"), "his_at": self.gates.his_at(sid) or None}
        self._log({"event": "round-stale", "round": (self.round or {}).get("id"), **row})
        self.gates.log({"event": "held-stale", "opening": (e.get("opening") or "")[:300], **row})

    def heard(self, sid: str, at: float | None = None, text: str = "") -> None:
        """His message went to sid (main.py send, feedback.py): a ready opening of its older than that is
        stale at once (never presented; the next start asks it again)."""
        sid = str(sid or "")
        if not sid:
            return
        self.gates.heard(sid, at, text)
        e = self.agents.get(sid)
        why = self.stale_why(sid, e) if e else ""
        if why:
            self._hold(sid, e, why)
            self._save()

    def _entry(self, caller: dict) -> tuple:
        for sid, e in self.agents.items():
            if matches(e, caller):
                return sid, e
        return None, None

    def view(self) -> dict:
        self._prune()
        self._freshen()
        now = self.clock()
        agents = []
        for sid, e in self.agents.items():
            a = {"session_id": sid, "name": e["to"].get("name") or "", "agent": e.get("agent") or "",
                 "machine": e["to"].get("machine") or "", "status": e.get("status") or "asked",
                 "n": int(e.get("n") or 0), "loop": e.get("loop") or "", "round": e.get("round") or "",
                 "asked_s": round(now - _clock_from(e, now), 1),
                 "loops": [lp.get("id") for lp in e.get("loops") or [] if isinstance(lp, dict)]}
            if e.get("status") in ("unwoken", "unreached") and e.get("why"):
                a["why"] = e["why"]  # why it was not reached or not woken (the page logs it)
            if e.get("status") == "nothing" and e.get("settled") and now - float(e.get("changed") or 0) < SETTLED_KEEP_S:
                # The loops its honest "nothing" settled (Dec 10): off the count until the feed shows it.
                a["settled"], a["settled_at"] = list(e["settled"]), e.get("changed")
            if e.get("status") == "ready":
                a["opening"] = e.get("opening") or ""
                a["say"] = list(e.get("say") or [])  # its sentences as spoken (speech_of)
                a["ready_at"] = e.get("ready_at")
            elif e.get("status") == "used":
                # The page keeps the agent's own prepare reply (and the fleet's verdict on it) from
                # coming back as a stop after a reload (web liveround.js ownPrepare).
                a["opening"] = e.get("opening") or ""
                a["landed_at"] = e.get("landed_at")
            agents.append(a)
        return {"ok": True, "on": self.on(), "round": self.round, "ready_s": READY_S, "agents": agents}

    def start(self, stops: list, fresh: bool = False, device: str = "", why: str = "", again: bool = False,
              busy: Callable[[str], bool] | None = None, place: str | None = None) -> list:
        """A round start (fresh: his own switch on) or more stops for the round on now. Returns the
        stops to send the prepare message to (each marked asked). Others keep their state: ready
        ones stay ready, recent ones are not woken again. again: the round for one agent (web
        agentround): a used, nothing or timed-out agent is asked again at once (ASK_AGAIN_S does not
        hold it); one asked or ready keeps its state. busy(sid): its session is in a turn now (the
        bridge's own view); an agent whose answer-ask timed out is not sent a prepare message then.
        place: where he is now, the coarse label (herenow.where_now), for _carry; None: unknown."""
        self._prune()
        now = self.clock()
        if fresh or not self.on():
            self.round = {"id": secrets.token_hex(4), "started": now, "on": True, "device": _clip(device, 80),
                          "why": _clip(why, 40)}
            self._log({"event": "round-start", "round": self.round["id"], "why": self.round["why"],
                       "device": self.round["device"][:8], "stops": len(stops or [])})
        rid = self.round["id"]
        self._carry(stops, rid, place)  # a ready opening that still fits stays ready in the new round (Dec 14)
        self._freshen()  # a ready opening of an earlier round, or older than his last message: stale (gate 1)
        ask, kept = [], {}
        for raw in (stops or [])[:MAX_STOPS]:
            st = _stop(raw)
            if not st:
                continue
            sid = st["to"]["session_id"]
            old_sid, e = self._entry({**st["to"], "name": st["agent"]})
            if e and old_sid != sid:  # a /clear gave the agent a new session id
                self.agents.pop(old_sid)
                self.agents[sid] = e
                e["to"] = st["to"]
            # An ask's or a hard block's id counts like a loop's: a new one asks again (a blocked agent
            # surfaces at once); a waiting reply has no id, so its own prepare turn's end (read by the
            # fleet as waiting on him, Dec 9, 6:58 PM) never makes it ask again.
            ids = [lp["id"] for lp in st["loops"]] + [it["id"] for it in st["items"]] + [a["id"] for a in st["asks"] if a["id"]]
            status = (e or {}).get("status")
            new_ids = bool(e) and bool(set(ids) - set(e.get("ids") or []))
            # His answer asked for the next opening (answered) and none came: once NEXT_GRACE_S passed
            # and its session is not in a turn, a real prepare message asks it (never twice: the new
            # ask clears "via").
            next_due = (bool(e) and status == "timeout" and e.get("via") == "answer"
                        and now - float(e.get("asked") or 0) >= NEXT_GRACE_S and not (busy and _safe_busy(busy, sid)))
            # A prepare that timed out with items still counted (Dec 10): asked again after
            # TIMEOUT_AGAIN_S unless its session is in a turn; never sooner than the 10 minutes before.
            # unwoken (Dec 10, 3:34 PM): its Mac put the message in its inbox but could not wake it; the
            # same pace (it reads the message at its next turn anyway).
            timed_out = (bool(e) and status in ("timeout", "unwoken") and e.get("via") != "answer" and bool(ids)
                         and now - float(e.get("asked") or 0) >= TIMEOUT_AGAIN_S and not (busy and _safe_busy(busy, sid)))
            # (ask_now: until Dec 10 this reused the parameter's name "again", so one agent asked in a
            # start made every later nothing, timeout or used agent of the same start asked too.)
            # Stale (gate 1, Dec 12): asked again at once, unless its session is in a turn (his message to it
            # is being answered; the message would wait behind it): it stays stale, never presented.
            stale_due = bool(e) and status == "stale" and not (busy and _safe_busy(busy, sid))
            # A used opening (Dec 14, 2026): the page brought him to it, so its pace counts from his landing,
            # not from the ask before it (at 2:23 PM OperatorLab was asked again 1 s after he landed on it,
            # its 14:10 ask being 13 minutes old); a new loop asks it only once he had NEXT_GRACE_S there (his
            # answer's note asks for the next opening anyway; a prepare then only makes his answer wait).
            since = float(e.get("asked") or 0) if e else 0.0
            if status == "used":
                landed = float(e.get("landed_at") or 0)
                since = max(since, landed)
                new_ids = new_ids and now - landed >= NEXT_GRACE_S
            ask_now = (not e or status == "unreached" or next_due or timed_out or stale_due
                       or (status in ("nothing", "timeout", "unwoken", "used")
                           and (again or now - since >= ASK_AGAIN_S or new_ids)))
            if not ask_now:
                kept[status or "asked"] = kept.get(status or "asked", 0) + 1
                if e:
                    e["round"], e["loops"], e["items"], e["asks"] = rid, st["loops"], st["items"], st["asks"]
                continue
            n = int((e or {}).get("n") or 0)
            self.agents[sid] = {"to": st["to"], "agent": st["agent"], "loops": st["loops"], "items": st["items"],
                                "asks": st["asks"], "ids": ids, "status": "asked", "asked": now, "changed": now, "round": rid, "n": n}
            ask.append(st)
        self._save()
        self._log({"event": "round-ask", "round": rid, "asked": [s["agent"] for s in ask],
                   "ids": {s["agent"]: [lp["id"] for lp in s["loops"]] + [it["id"] for it in s["items"]]
                           + [a["id"] or a["kind"] for a in s["asks"]] for s in ask},
                   "kept": kept})
        return ask

    def _carry(self, stops: list, rid: str, place: str | None) -> None:
        """A new round start alone is no reason to ask again (Dec 14, 2026: five prepares in half an hour to
        OperatorLab, each new round marking its unheard opening "earlier round"). A ready opening of an earlier
        round moves into round rid when it still fits: it names a loop this start names for the agent (open,
        on him, not held for where he is: the page leaves held loops out of its stops), it is not stale on any
        other ground (his message, the loop feed), and he is at the same coarse place as when it was given.
        Anything in doubt (no loop, place unknown or changed) is left to gate 1: stale, asked again."""
        for raw in (stops or [])[:MAX_STOPS]:
            st = _stop(raw)
            if not st:
                continue
            sid, e = self._entry({**st["to"], "name": st["agent"]})
            if not e or e.get("status") != "ready" or e.get("ready_round", e.get("round")) == rid:
                continue
            lid = str(e.get("loop") or "")
            if (not lid or lid not in {lp["id"] for lp in st["loops"]} or place is None
                    or e.get("ready_place") is None or e.get("ready_place") != place):
                continue
            old = e.get("ready_round", e.get("round"))
            e["ready_round"] = rid
            if self.stale_why(sid, e):
                e["ready_round"] = old
                continue
            self._log({"event": "round-carried", "round": rid, "from": old, "agent": e.get("agent"),
                       "sid": str(sid)[:8], "n": e.get("n"), "loop": lid, "place": place})

    def sent(self, results: dict, ask: list) -> None:
        """The fleet's answer for the stops just asked: failed ones are unreached (asked again by the next
        start). unwoken (Dec 10, 2026): the message is in its inbox but its Mac could not wake it (the
        automatic-wake limits, no pane, a held wake, unsent text in its prompt), so it is not preparing
        and the round does not wait for it (web liveround.js canWait); asked again like a timeout. Its
        round_ready, if it comes later, is still taken."""
        failed = (results or {}).get("failed") or {}
        unwoken = (results or {}).get("unwoken") or {}
        err = (results or {}).get("error")
        for st in ask:
            sid = st["to"]["session_id"]
            e = self.agents.get(sid)
            if not e or e.get("status") != "asked":
                continue
            why = err or failed.get(st["agent"])
            uw = unwoken.get(st["agent"]) if isinstance(unwoken, dict) else None
            if why:
                e["status"], e["changed"], e["why"] = "unreached", self.clock(), _clip(why, 200)
                self._log({"event": "round-unreached", "round": e.get("round"), "agent": st["agent"],
                           "sid": sid[:8], "why": e["why"]})
            elif isinstance(uw, dict) and uw.get("status"):
                e["status"], e["changed"] = "unwoken", self.clock()
                e["why"] = _clip(f"{uw.get('status')}: {uw.get('why') or ''}", 200)
                self._log({"event": "round-asked", "round": e.get("round"), "agent": st["agent"], "sid": sid[:8]})
                self._log({"event": "round-unwoken", "round": e.get("round"), "agent": st["agent"],
                           "sid": sid[:8], "wake": _clip(uw.get("status"), 40), "why": _clip(uw.get("why"), 200)})
            else:
                self._log({"event": "round-asked", "round": e.get("round"), "agent": st["agent"], "sid": sid[:8]})
        self._save()

    def ready(self, caller, opening: str = "", loop: str = "", nothing: bool = False, still=None,
              held: Callable[[dict], bool] | None = None, new_because: str = "", user: str = "",
              place: str | None = None) -> tuple[int, dict]:
        """round_ready: the agent's opening (status ready, n + 1) or nothing. still (the fleet, Dec 10):
        the caller's own loops that still count, read from its file just now ([{id, context?}]); None
        from an older fleet (then nothing is taken as before). held(loop): its Context does not fit where
        he is now (herenow.held), so it is off his number. A nothing that leaves a loop the round named
        for this agent counted is refused (409, code unsettled, left: those loops): "nothing" must be
        honest (the owner, Dec 10)

        The re-ask gates (roundgates.py, Dec 12): an opening the same as, or nearly, one of this agent's he
        answered (409 repeat_answered, quoting his answer and when), or one that repeats its own recent reply
        (409 repeat_reply), is refused and the agent stays not ready. After NEW_BECAUSE_AFTER refusals in
        one prepare, new_because (what is new since his answer) lets it through, logged; said in front when
        short. Another agent's answered opening nearly the same: kept, with a warning. user: his name.
        place: where he is as it is given (the coarse label), kept as ready_place for _carry; None: unknown."""
        caller = _who(caller)
        text = "" if nothing else clean_opening(opening, lines=True)
        if not nothing and not text:
            return 400, {"ok": False, "code": "bad_args", "detail": "opening is empty: one or two short spoken sentences."}
        if not nothing and too_long(text):
            return 400, {"ok": False, "code": "too_long", "detail": TOO_LONG}
        self._prune()
        sid, e = self._entry(caller)
        if not e:
            return 409, {"ok": False, "code": "not_asked",
                         "detail": "Nobody asked you for a Lightning round opening, or it was too long ago."}
        # The opening belongs to the session that wrote it. Dec 9, 7:53 PM: the round asked an agent by
        # name for a helper session started in its folder (no history), so he would have
        # landed there; the agent he talks to is the one that calls round_ready.
        csid = str(caller.get("session_id") or "")
        if not nothing and csid and csid != sid and csid not in self.agents:
            self.agents[csid] = self.agents.pop(sid)
            e["to"] = {**(e.get("to") or {}), "session_id": csid,
                       **({"machine": caller["machine"]} if caller.get("machine") else {})}
            self._log({"event": "round-rekey", "round": e.get("round"), "agent": e.get("agent"),
                       "from": sid[:8], "to": csid[:8]})
            sid = csid
        now = self.clock()
        after = round(now - float(e.get("asked") or now), 1)
        late = e.get("status") in ("timeout", "unwoken")
        named = [lp for lp in e.get("loops") or [] if isinstance(lp, dict) and lp.get("id")]
        if nothing and isinstance(still, list):
            counts = {str(x.get("id")): x for x in still if isinstance(x, dict) and x.get("id")}
            left = [lp for lp in named if lp["id"] in counts and not _safe_held(held, counts[lp["id"]])]
            if left:
                if e.get("status") == "asked":
                    e["alive"] = now  # it is working on its loops: its READY_S starts again (_clock_from)
                    self._save()
                self._log({"event": "round-nothing-refused", "round": e.get("round"), "agent": e.get("agent"),
                           "sid": sid[:8], "left": [lp["id"] for lp in left]})
                return 409, {"ok": False, "code": "unsettled", "left": [{"id": lp["id"], "title": lp.get("title") or ""}
                                                                        for lp in left],
                             "detail": "These loops still count on his number: " + ", ".join(lp["id"] for lp in left)
                             + ". Bring one as your opening, or settle each (close, loop_defer, someday, Waits on)."}
        warning = None
        if not nothing:
            code, out = self._gate(sid, e, text, new_because, user or "he")
            if code:
                return code, out
            text, warning = out["text"], out.get("warning")
        if nothing:
            e.update(status="nothing", changed=now, opening="", loop="", say=[],
                     settled=[lp["id"] for lp in named] if isinstance(still, list) else [])
        else:
            e.update(status="ready", changed=now, opening=text, say=self._say(sid, e, text), loop=_clip(loop, ITEM_ID),
                     ready_at=now, ready_round=(self.round or {}).get("id") or "", n=self._next_n(sid, e),
                     ready_place=place)
            e.pop("stale_why", None)
        self._save()
        self._log({"event": "round-nothing" if nothing else "round-ready", "round": e.get("round"),
                   "agent": e.get("agent"), "sid": sid[:8], "after_s": after, "loop": e.get("loop") or None,
                   "n": e.get("n"), **({"late": True} if late else {}), **({"chars": len(text)} if text else {})})
        return 200, {"ok": True, "session_id": sid, "status": e["status"], "n": e.get("n"), "opening": text,
                     "say": list(e.get("say") or []), "loop": e.get("loop") or "",
                     **({"warning": warning} if warning else {})}

    def _say(self, sid: str, e: dict, text: str) -> list:
        """What is spoken of an opening (Dec 12, 6:55 PM, The Taskmaster re-asked his KAT reply and the same
        draft was read to him again: "An example of a repeat in lightning round"): a draft (```copy block)
        that is exactly one he heard to its end, or said himself to this agent, in the last 30 minutes is
        shown but not spoken (roundgates.py GateMemory.draft_heard); his replay press still plays it. A
        draft changed at all is spoken in full: he must hear what he approves."""
        gone = []
        for d in roundgates.drafts(text):
            why = self.gates.draft_heard(sid, d)
            if why:
                gone.append(d)
                self.gates.log({"event": "draft-not-respoken", "agent": e.get("agent"), "sid": sid[:8],
                                "why": why, "chars": len(d), "opening": text[:300]})
                self._log({"event": "round-draft-not-respoken", "agent": e.get("agent"), "sid": sid[:8], "why": why})
        say = speech_of(roundgates.without(text, gone)) if gone else []
        return say or speech_of(text)

    def _gate(self, sid: str, e: dict, text: str, new_because: str, user: str) -> tuple:
        """Gates 2 to 4 on an opening (roundgates.py). (0, {text, warning?}) when it may be kept, else
        (409, refusal). Every refusal, pass and warning is logged in the gates' log with who and why."""
        g = self.gates
        agent = e.get("agent") or (e.get("to") or {}).get("name") or ""
        row = {"agent": agent, "sid": sid[:8], "round": (self.round or {}).get("id"), "opening": text[:300]}
        hit = g.check(agent, sid, text, user)
        if hit:
            refusals = int(e.get("refusals") or 0)
            because = re.sub(r"\s+", " ", str(new_because or "")).strip()
            if because and refusals >= roundgates.NEW_BECAUSE_AFTER:
                said, added = roundgates.with_new_because(text, because)
                if too_long(said):
                    said, added = text, False
                g.log({"event": "new-because", "code": hit["code"], "similar": hit.get("similar"),
                       "new_because": because[:400], "added": added, "refusals": refusals, **row})
                self._log({"event": "round-gate-pass", "agent": agent, "sid": sid[:8], "code": hit["code"]})
                text = said
            else:
                e["refusals"] = refusals + 1
                self._save()
                more = ""
                if e["refusals"] >= roundgates.NEW_BECAUSE_AFTER:
                    more = (" If this refusal is wrong (his answer did not cover what you need now), call round_ready "
                            "again with new_because: one sentence saying what is new since his answer.")
                g.log({"event": "refused", "code": hit["code"], "similar": hit.get("similar"),
                       "refusals": e["refusals"], **({"answer": hit["answer"]} if hit.get("answer") else {}),
                       **({"earlier": hit["earlier"]} if hit.get("earlier") else {}),
                       **({"reply": hit["reply"][:200]} if hit.get("reply") else {}),
                       **({"ignored_new_because": True} if because else {}), **row})
                self._log({"event": "round-gate-refused", "agent": agent, "sid": sid[:8], "code": hit["code"],
                           "refusals": e["refusals"]})
                return 409, {"ok": False, "code": hit["code"], "detail": hit["detail"] + more,
                             **{k: hit[k] for k in ("answer", "answered_at", "reply_at", "similar") if k in hit}}
        warn = g.cross(agent, text, user)
        if warn:
            g.log({"event": "cross-warning", "other": warn["agent"], "similar": warn["similar"],
                   "answer": warn["answer"], **row})
        return 0, {"text": text, **({"warning": warn["detail"]} if warn else {})}

    def landed(self, sid: str, n: int) -> dict | None:
        """The page presented that opening: used (never offered again). The entry, or None."""
        self._prune()
        e = self.agents.get(str(sid or ""))
        if not e or e.get("status") != "ready" or int(e.get("n") or 0) != int(n or 0):
            return None
        now = self.clock()
        e.update(status="used", changed=now, landed_at=now)
        self._save()
        self._log({"event": "round-landed", "round": e.get("round"), "agent": e.get("agent"), "sid": sid[:8],
                   "n": e.get("n"), "loop": e.get("loop") or None,
                   "waited_s": round(now - float(e.get("ready_at") or now), 1)})
        return e

    def answered(self, sid: str, n: int, text: str | None = "") -> bool:
        """His answer to that opening went to the agent. Its app note asks for the agent's next opening
        (web liveround.js NEXT_ASK), so the agent is asked from now: status asked, via answer (the
        round waits for it calmly; round_ready gives n + 1; no answer in READY_S is a timeout, asked
        again by a real prepare message after NEXT_GRACE_S, start)."""
        self._prune()
        e = self.agents.get(str(sid or ""))
        if not e:
            return False
        now = self.clock()
        e["answered_at"] = now
        if text is not None and e.get("opening") and int(e.get("n") or 0) == int(n or 0):
            # Gate 2's memory: this opening was answered, with his words (roundgates.py).
            self.gates.answered(e.get("agent") or "", str(sid), e["opening"], text or "", e.get("loop") or "", now)
        self._log({"event": "round-answered", "round": e.get("round"), "agent": e.get("agent"),
                   "sid": str(sid)[:8], "n": int(n or 0), "loop": e.get("loop") or None,
                   "after_s": round(now - float(e.get("landed_at") or now), 1)})
        if self.on() and e.get("status") == "used" and int(e.get("n") or 0) == int(n or 0):
            e.update(status="asked", asked=now, changed=now, via="answer", round=self.round["id"], refusals=0)
            self._log({"event": "round-ask-next", "round": e.get("round"), "agent": e.get("agent"),
                       "sid": str(sid)[:8], "n": int(n or 0)})
        self._save()
        return True

    def end(self, why: str = "") -> bool:
        self._prune()
        if not self.on():
            return False
        counts: dict = {}
        for e in self.agents.values():
            if e.get("round") == self.round["id"]:
                counts[e.get("status") or "asked"] = counts.get(e.get("status") or "asked", 0) + 1
        self.round = dict(self.round, on=False, ended=self.clock())
        self._save()
        self._log({"event": "round-end", "round": self.round["id"], "why": _clip(why, 40), "counts": counts,
                   "secs": round(self.round["ended"] - float(self.round.get("started") or self.round["ended"]))})
        return True


def _safe_held(held, item: dict) -> bool:
    """Its Context does not fit where he is now (off his number). Unknown: it counts."""
    try:
        return bool(held and held(item))
    except Exception:  # noqa: BLE001
        return False


def _safe_busy(busy: Callable[[str], bool], sid: str) -> bool:
    try:
        return bool(busy(sid))
    except Exception:  # noqa: BLE001  unknown: not busy (the grace has passed)
        return False


# THE PREPARE TURN'S OWN REPLY IS NEVER A REPLY TO HIM (Dec 9, 2026). The prepare message starts a turn
# he did not start; whatever the agent writes in it (the [quiet] acknowledgement, or, in the 6:53 PM
# round's old wording, its opening repeated under the marker) is quiet. The relay folds new ones
# (relay.py round_called); the replies stored before that fix kept a question and stayed replies that
# need him, so each could come back once as an ordinary reply stop of that agent. The window of each
# prepare (from just before the agent was asked to a little after its round_ready, or its timeout) is
# read from the round's own log (live-rounds.jsonl: round-asked, round-ready, round-nothing,
# round-timeout), and the receipts mark a reply of that session in it quiet (receipts.py quiet_prepared)
# unless he started its turn or the agent declared it [needs you].
PREP_BEFORE_S = 90.0     # the turn can start before round-asked is logged (the send returns first)
PREP_AFTER_S = 180.0     # the text written after round_ready (SproutBot, Dec 9: 17 s after it)
PREP_KEEP_S = 2 * 86400  # windows this old are no longer read


def prepare_windows(log_path: Path | None = LOG_PATH, now: float | None = None, keep_s: float = PREP_KEEP_S) -> list:
    """[(sid8, start, end)]: each prepare of the round's log, newest kept_s only. A prepare with no
    answer logged ends READY_S after it was asked."""
    now = time.time() if now is None else now
    try:
        lines = Path(log_path).read_text().splitlines() if log_path else []
    except OSError:
        return []
    asked: dict = {}
    out = []
    for line in lines:
        try:
            r = json.loads(line)
        except ValueError:
            continue
        if not isinstance(r, dict):
            continue
        ts, sid, ev = float(r.get("ts") or 0), str(r.get("sid") or "")[:8], r.get("event")
        if not sid or now - ts > keep_s + READY_S + PREP_AFTER_S:
            continue
        if ev == "round-asked":
            if sid in asked:
                out.append((sid, asked[sid] - PREP_BEFORE_S, asked[sid] + READY_S + PREP_AFTER_S))
            asked[sid] = ts
        elif ev in ("round-ready", "round-nothing", "round-timeout") and sid in asked:
            out.append((sid, asked.pop(sid) - PREP_BEFORE_S, ts + PREP_AFTER_S))
    for sid, ts in asked.items():
        out.append((sid, ts - PREP_BEFORE_S, ts + READY_S + PREP_AFTER_S))
    return out


def quiet_prepared(app, log_path: Path | None = None, now: float | None = None) -> int:
    """The receipts' replies written in a prepare turn marked quiet (receipts.py quiet_prepared). At the
    bridge's start (the replies stored before Dec 9's fix) and after each round_ready. Never raises."""
    try:
        store = app.state.mgr.receipts
        n = store.quiet_prepared(prepare_windows(log_path or LOG_PATH, now=now))
        if n:
            log.info("live-round prepare replies made quiet: %d", n)
        return n
    except Exception as e:  # noqa: BLE001
        log.warning("live round: prepare replies not checked: %r", e)
        return 0


async def _quiet_later(request: Request, sid: str) -> None:
    """After an agent's round_ready: its prepare reply (written after the tool call) quiet once it ended."""
    for _ in range(2):
        await asyncio.sleep(PREP_AFTER_S / 2)
        quiet_prepared(request.app)


STOP_OPEN_S = 120.0      # a live stop counts as open this long after its opening was presented
TALK_OPEN_S = 60.0       # and this long after his last answer to it


def stop_open(path: Path | None, now: float | None = None) -> bool:
    """Is he at a live round stop now (an opening presented less than STOP_OPEN_S ago, or answered
    less than TALK_OPEN_S ago, with the round on)? A deploy's round gap waits for it to pass
    (sessions.py wait_round_gap), so the bridge never restarts in the middle of a live stop. Reads
    the book's file (cheap, no lock); a missing or broken file: no."""
    if not path:
        return False
    try:
        d = json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return False
    if not isinstance(d, dict) or not (isinstance(d.get("round"), dict) and d["round"].get("on")):
        return False
    now = time.time() if now is None else now
    for e in (d.get("agents") or {}).values() if isinstance(d.get("agents"), dict) else []:
        if not isinstance(e, dict):
            continue
        try:
            landed, answered = float(e.get("landed_at") or 0), float(e.get("answered_at") or 0)
        except (TypeError, ValueError):
            continue
        if (landed and now - landed < STOP_OPEN_S) or (answered and now - answered < TALK_OPEN_S):
            return True
    return False


# ----------------------------------------------------------------------------- wiring
def book_for(app) -> RoundBook:
    path = Path(app.state.mgr.config_dir) / "live_round.json"
    b = getattr(app.state, "liveround", None)
    if b is None or b.path != path:
        b = app.state.liveround = RoundBook(path, log_path=LOG_PATH)
    if b.open_loops is None:
        b.open_loops = lambda: _feed_read(app)
    return b


def _feed_read(app) -> tuple | None:
    """The bridge's loop feed's last read of its own (loopfeed.py): (when it began, its counted items)."""
    f = getattr(app.state, "loopfeed", None)
    res = getattr(f, "res", None) if f is not None else None
    if not isinstance(res, dict) or getattr(f, "stale", False):
        return None
    return float(getattr(f, "res_read_at", 0) or 0), list(res.get("items") or [])


def _book(request: Request) -> RoundBook:
    return book_for(request.app)


async def _body(request: Request) -> dict:
    try:
        b = await request.json()
    except ValueError:
        b = {}
    return b if isinstance(b, dict) else {}


def _place_of(here) -> str | None:
    """The coarse place of herenow.where_now's answer ("" with the context filter off), None when unknown."""
    if not isinstance(here, dict) or here.get("place") == "unknown":
        return None
    return str(here.get("place") or "")


async def run_prepare(targets: list, rid: str) -> dict:
    """fleet.py round-prepare on this Mac, at low priority (it goes on over ssh to other Macs)."""
    proc = await asyncio.create_subprocess_exec(
        "nice", "-n", "10", sys.executable, str(FLEET_SRC / "fleet.py"), "round-prepare",
        "--targets", json.dumps(targets), "--round", rid,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, start_new_session=True)
    out, _ = await procs.communicate(proc, RUN_TIMEOUT_S)
    return json.loads((out or b"").decode(errors="replace").strip().splitlines()[-1])


_tasks: set = set()


def _bg(coro) -> None:
    t = asyncio.get_running_loop().create_task(coro)
    _tasks.add(t)
    t.add_done_callback(_tasks.discard)


async def _prepare(request: Request, book: RoundBook, ask: list, here: dict | None = None) -> None:
    """Send the prepare message to the stops asked. Never raises. here: where he is now in words
    (herenow.py where_now, Dec 10)
    {place, line}; each target carries it as "where" (fleet liveround.py)."""
    runner = getattr(request.app.state, "round_preparer", None) or run_prepare
    w = {"place": here["place"], "line": here["line"]} if isinstance(here, dict) and here.get("line") else None
    targets = [{"agent": s["agent"], "machine": s["to"].get("machine") or "", "name": s["to"].get("name") or s["agent"],
                "loops": s["loops"], **({"items": s["items"]} if s.get("items") else {}),
                **({"asks": s["asks"]} if s.get("asks") else {}), **({"where": w} if w else {}),
                **({"purge": True} if s.get("purge") else {})} for s in ask]
    if w:  # the coarse label only, never a place name or coordinate
        book._log({"event": "round-where", "round": (book.round or {}).get("id"), "place": w["place"],
                   "agents": len(targets)})
    try:
        res = await runner(targets, (book.round or {}).get("id") or "")
    except Exception as e:  # noqa: BLE001  every one of them is unreached; the next start asks again
        res = {"ok": False, "error": f"{type(e).__name__}: {str(e)[:120]}"}
    book.sent(res if isinstance(res, dict) else {"error": "no answer"}, ask)


PRESYNTH_PIECES = 3  # an opening's first sentences made ahead (the rest are made while those play)


async def _presynth_say(request: Request, sid: str, say: list, voice: str = "", speed=None) -> None:
    """Its first sentences' clips made now, in the agent's voice: on arrival they are cache hits."""
    from .livehandoff import _presynth
    for piece in list(say or [])[:PRESYNTH_PIECES]:
        await _presynth(request, sid, piece, voice, speed)


def _announce(request: Request, row: dict) -> None:
    try:
        request.app.state.mgr.broadcast_all({"type": "round_ready", **row})
    except Exception:  # noqa: BLE001
        pass


def _busy_of(request: Request) -> Callable[[str], bool]:
    """The sessions in a turn now (sessions.py busy_sessions), read once per start."""
    try:
        busy = set(request.app.state.mgr.busy_sessions())
    except Exception:  # noqa: BLE001
        busy = set()
    return lambda sid: sid in busy


@router.get("/api/round")
async def round_get(request: Request):
    return _book(request).view()


@router.post("/api/round/start")
async def round_start(request: Request):
    b = await _body(request)
    stops = b.get("stops") if isinstance(b.get("stops"), list) else []
    if any(isinstance(x, dict) and x.get("purge") is True for x in stops):
        try:  # the to-do purge (L-252): all the agent's to-do loops from the loop feed's last read
            from .loopfeed import _state as feed_state
            fs = feed_state(request)
            stops = purge_fill(stops, fs.res, fs.dismissed.read())
        except Exception as e:  # noqa: BLE001  no feed: the stop as the page sent it
            log.info("live round: purge not filled: %r", e)
    # An agent that cannot work now (out of usage, signed out: outofusage.py) is never asked to prepare:
    # each ask only wakes it into the same limit line (Dec 12, TeamClip asked every 2.5 minutes all day).
    from .outofusage import out_sids
    out = out_sids(getattr(getattr(request.app.state, "mgr", None), "_last_rows", None))
    if out:
        stops = [x for x in stops if not (isinstance(x, dict) and _who(x).get("session_id") in out)]
    book = _book(request)
    from . import herenow
    here = herenow.where_now(request)
    ask = book.start(stops, fresh=bool(b.get("fresh")), device=str(b.get("device") or ""), why=str(b.get("why") or ""),
                     again=bool(b.get("again")), busy=_busy_of(request), place=_place_of(here))
    if ask:
        _bg(_prepare(request, book, ask, here))
    v = book.view()
    v["asked"] = [s["to"]["session_id"] for s in ask]
    return v


@router.post("/api/round/ready")
async def round_ready(request: Request):
    b = await _body(request)
    book = _book(request)
    still = b.get("still") if isinstance(b.get("still"), list) else None
    held = None
    if still is not None:
        from . import herenow
        try:
            ctx = herenow.current(request)
        except Exception:  # noqa: BLE001  where he is unknown: every loop counts
            ctx = None
        held = (lambda item: herenow.held(item, ctx)) if ctx is not None else None
    place = None
    if not b.get("nothing"):
        from . import herenow
        place = _place_of(herenow.where_now(request))
    code, out = book.ready(b.get("caller"), str(b.get("opening") or ""), str(b.get("loop") or ""), bool(b.get("nothing")),
                           still=still, held=held, new_because=str(b.get("new_because") or "")[:600],
                           user=_user_name(request), place=place)
    if code != 200:
        return JSONResponse(status_code=code, content=out)
    if out.get("status") == "nothing" and still is not None:
        # Its loops were just settled (closed, put off, re-pointed): the loop feed is read again at the
        # page's next ask, so the bolt's number follows within seconds, not a minute (Dec 10).
        f = getattr(request.app.state, "loopfeed", None)
        if f is not None:
            try:
                from .loopfeed import FAST_FOR_S
                f.read_at = 0.0
                f.fast_until = max(float(getattr(f, "fast_until", 0) or 0), time.time() + FAST_FOR_S)
            except Exception:  # noqa: BLE001
                pass
    if out.get("opening"):
        _bg(_presynth_say(request, out["session_id"], out.get("say") or [out["opening"]], str(b.get("voice") or ""),
                          b.get("speed")))
    e = book.agents.get(out["session_id"]) or {}
    f = getattr(request.app.state, "loopfeed", None)
    if out.get("opening") and out.get("loop") and f is not None:
        # A new opening for a loop ends the hold his earlier answer put on it (Dec 10, 2026): the hold is
        # for the question he answered, and this is the agent's new one. (No loop feed read yet in this
        # bridge: nothing of this bridge holds it.)
        try:
            gone = f.store.release(e.get("agent") or "", (e.get("to") or {}).get("machine") or "", out["loop"])
            if gone:
                log.info("loop-answer-released: %s", json.dumps({"refs": gone, "why": "new opening"}))
                f.read_at = 0.0
        except Exception as err:  # noqa: BLE001  the hold then ends on its own after 24 hours
            log.info("loop-answer-release failed: %r", err)
    _announce(request, {"session_id": out["session_id"], "status": out["status"], "n": out.get("n"),
                        "opening": out.get("opening") or "", "say": out.get("say") or [], "loop": out.get("loop") or "",
                        "agent": e.get("agent") or "", "machine": (e.get("to") or {}).get("machine") or "",
                        **({"settled": list(e["settled"])} if out["status"] == "nothing" and e.get("settled") else {})})
    if getattr(getattr(request.app.state, "mgr", None), "receipts", None) is not None:
        _bg(_quiet_later(request, out["session_id"]))  # its prepare reply, written after the tool call: quiet
    return out


@router.post("/api/round/landed")
async def round_landed(request: Request):
    b = await _body(request)
    book = _book(request)
    sid = str(b.get("session_id") or "")
    try:
        n = int(b.get("n") or 0)
    except (TypeError, ValueError):
        n = 0
    e = book.landed(sid, n)
    if not e:
        return {"ok": True, "landed": False}
    # The page's bubble has this turn id (web liveround.js openingTurn): the history then holds it once.
    turn = str(b.get("turn") or "")
    if not TURN_RE.match(turn):
        turn = f"round-{(e.get('round') or 'r')}-{sid[:8]}-{n}"
    try:  # the agent's history shows it as a normal reply from now on (livehandoff.py merge_openings)
        from .livehandoff import book_for as handoffs
        handoffs(request.app).said_extra(sid, turn, e.get("opening") or "", tag="round")
    except Exception as err:  # noqa: BLE001  the page's bubble still shows it until a reload
        log.info("live round: opening not kept for history: %r", err)
    try:  # its drafts: was each played to its end? (the spoken log, read at its next opening)
        book.gates.presented(sid, f"handoff-{turn}", e.get("opening") or "", list(e.get("say") or []))
    except Exception as err:  # noqa: BLE001
        log.info("live round: presented drafts not kept: %r", err)
    return {"ok": True, "landed": True, "turn_id": f"handoff-{turn}"}


@router.post("/api/round/answered")
async def round_answered(request: Request):
    b = await _body(request)
    try:
        n = int(b.get("n") or 0)
    except (TypeError, ValueError):
        n = 0
    book = _book(request)
    sid = str(b.get("session_id") or "")
    words = str(b.get("text") or "")[:4000]
    out = {"ok": True, "logged": book.answered(sid, n, _his_words(words))}
    e = book.agents.get(sid) or {}
    if words.strip() and e.get("loop"):
        _answered_loop(request, e, words)
    return out


def _answered_loop(request: Request, e: dict, text: str) -> None:
    """His answer at a live stop named a loop (round_ready's loop): a to-do loop is kept as seen (L-252,
    the return rule), and the agents that track the loop get his words (Dec 12, loopfeed.tell_trackers).
    Only an answer counts (words, not a question back). Never raises."""
    try:
        from .loopfeed import _feed, _state as feed_state, find_row, own_words, tell_trackers
        words = own_words(text)
        if not _feed().holds_as_answer(words):
            return
        fs = feed_state(request)
        agent, machine = str(e.get("agent") or ""), str((e.get("to") or {}).get("machine") or "")
        row = find_row(fs.res, agent=agent, machine=machine, lid=str(e.get("loop") or ""))
        fs.answered_todo(row, time.time())
        teller = getattr(request.app.state, "tell_trackers", None) or tell_trackers
        teller(str((row or {}).get("agent") or agent), str((row or {}).get("machine") or machine),
               str(e.get("loop") or ""), words, "round")
    except Exception as err:  # noqa: BLE001
        log.info("live round: answered loop not kept: %r", err)


@router.get("/api/round/gates")
async def round_gates(request: Request, day: str = ""):
    """The re-ask gates' rows of one day (roundgates.py): refusals, holds, passes and warnings, with why."""
    rows = roundgates.read_log(day if re.match(r"^\d{4}-\d{2}-\d{2}$", day or "") else "",
                               _book(request).gates.log_path)
    return {"ok": True, "rows": rows[-500:], "text": roundgates.report(rows)}


def _user_name(request: Request) -> str:
    try:
        from . import quietmode
        return str(quietmode.user_name(request.app.state.mgr.config_dir) or "").strip()[:40] or "he"
    except Exception:  # noqa: BLE001
        return "he"


def _his_words(text: str) -> str:
    """His answer without the app note (loopfeed own_words), for the gates' quote of it."""
    try:
        from .loopfeed import own_words
        return own_words(text)
    except Exception:  # noqa: BLE001
        return text


def heard(app, sid: str, at: float | None = None, text: str = "") -> None:
    """main.py send and feedback.py: his message went to sid (gate 1; his own words, the app note
    stripped, for a draft he said himself). Never fails a send."""
    try:
        book_for(app).heard(sid, at, _his_words(text) if text else "")
    except Exception as e:  # noqa: BLE001
        log.warning("live round: his message to %s not noted: %r", str(sid)[:8], e)


def tap(app):
    """A SessionManager.taps entry: each finished reply of an agent is kept for gate 3 (its own reply)."""
    def on_event(sid: str, ev: dict) -> None:
        if ev.get("type") == "turn_end" and ev.get("turn_id") and not str(ev["turn_id"]).startswith("handoff-"):
            book_for(app).gates.reply(sid, ev.get("text") or "")
    on_event.round_gates_tap = True
    return on_event


@router.post("/api/round/end")
async def round_end(request: Request):
    b = await _body(request)
    return {"ok": True, "ended": _book(request).end(str(b.get("why") or ""))}
