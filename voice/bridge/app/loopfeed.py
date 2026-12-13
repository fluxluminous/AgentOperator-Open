"""Lightning round loops (2026-12-06): the fleet's open loops that wait on him, for the page.

The owner: [the owner's words, omitted]
Every
loop waiting on him, from any agent on any Mac, becomes a Lightning round item stated as one
line he can answer cold; never his life to-dos or messages ("Lightning Round is meant for things
that can be actioned immediately"). The synced setting rapidLoops: off, due (only loops with a
Due date: the default from his [the owner's words, omitted] of Dec 6, 2:08 AM until 9:47 AM) or all (the
default since: [the owner's words, omitted]).

Source: the fleet's own collection, `fleet.py loop-feed --json` (the roll-up of every Mac's
OPEN_LOOPS.md, waiting on the owner, classified by fleet/loopfeed.py against the ask ledger and
the answered store). Never a file of another repo read from here or the page. Cached: run in
the background at most once per REFRESH_S, only when the page asks; the page asks every 20 s
with Lightning round on and every 2 minutes with it off (the bolt counts the agents with loops on
him either way), only while rapidLoops is not off. With the setting off nothing runs. A request never waits for the fleet: it gets the last answer (stale-while-
revalidate); with nothing read yet one waits up to FIRST_WAIT_S for the read in flight. The
first read begins when the bridge starts (boot); the last good read is kept on disk (LAST_NAME) and
served, marked stale: true, until it is done; with no copy and no read done the answer is pending:
true (not loaded, never "no loops"; the page keeps what it showed: Dec 12, 2026).

Here: each item is put with that agent's session (the roster rows this bridge already has:
persona or name, and Mac; the main persona session first, then a live one, then the newest),
and the answered store is applied again so an answer counts at once.

    GET  /api/loops/owner              {on, items: [...], excluded: {reason: n}, by_agent, at, age_s,
                                       here?}: with contextFilter on (GTD pass 1b, herenow.py) an
                                       item tagged for a context he is not in carries ctx_held (out
                                       of the round, still in every count) and here {contexts, why};
                                       an item of an agent he has just talked to (talk_sids,
                                       Dec 8) carries talk_held until a read after that talk,
                                       at most TALK_HOLD_S (60 s since Dec 9; talk_hold_s)
    POST /api/loops/answered {ref, sig, sid, text}   he answered the item: not offered again for
                                               24 h whatever its text, until the agent stamps a
                                               new Confirmed line (loop_confirm) on a new
                                               Question line (Dec 8); text, his words,
                                               goes into the loop as a dated note on its own Mac
                                               (fleet.py loop-answer; Dec 7)
    GET  /api/loops/all                {items: [...], at, age_s, pending?}: EVERY open loop that
                                       waits on him (the open loops list, the bolt held; the owner,
                                       Dec 6 3:00 AM), whatever the setting, each with the session
                                       of its agent; loops of a list's kind (to-do, and any an
                                       extension adds) are left to the list round's sections
                                       (listround.py); held loops carry
                                       held {reason, ...} (F-051); dismissed: the undo list
    POST /api/loops/dismiss {ref, sig, id, agent, machine, sid, how, line, text, deliver}
                                       "No longer relevant" (Dec 6, 10:30 PM): out of the round and
                                       the list at once; the agent gets text (see post_dismiss)
    POST /api/loops/undismiss {key}    bring one back
    POST /api/loops/refresh {refs, why}  he turned Lightning round on (H-039, Dec 7): the agents of
                                       these round stops are asked to refresh them (fleet.py
                                       loop-refresh, in the background); the fleet is read faster
                                       for FAST_FOR_S so their new questions reach the round
    POST /api/loops/later {..., until} his Later (swipe right, the picker): out of the round and
                                       the list until then; the agent writes its Deferred until

The fleet is read with --nudge: fleet.py's freshness gate pass (held loops' agents asked at most
once a loop a day, dismissals followed up 30 minutes on); its events are logged here too.

Logged (bridge.log): each refresh (counts per agent and per reason, no text), each answer (ref
only), loop-dismissed, loop-dismiss-delivered / -undelivered, loop-undismissed, and the gate pass's
events (loop-nudge, loop-nudge-confirmed, loop-nudge-closed, loop-dismiss-honored, -ignored,
loop-gate counters). The same go to the fleet folder's loop-gate.jsonl for the daily audit.
"""

from __future__ import annotations

import asyncio
import fcntl
import importlib.util
import json
import logging
import os
import sys
import threading
import time
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from . import procs

log = logging.getLogger("fleetvoice.loopfeed")

FLEET_SRC = Path(__file__).resolve().parents[3] / "fleet"
SETTING = "rapidLoops"
SOON_SETTING = "dueSoonDays"  # a due date means urgency only as it approaches (the owner, Dec 6, ~10:20 AM)
REFRESH_S = 60.0       # the fleet is read again at most this often (and only when asked)
FIRST_WAIT_S = 8.0     # the first request waits this long for the first read
RUN_TIMEOUT_S = 60.0   # the whole fleet.py run (its ssh to each Mac has 20 s)
REFRESH_FAST_S = 20.0  # after a round's refresh request the fleet is read this often ...
FAST_FOR_S = 300.0     # ... for this long, so the agents' new questions reach the round soon
REFRESH_REFS_MAX = 60  # a request names at most this many stops
# Left out of the open loops list (every()): his to-dos and every list kind (_list_kinds) have their
# own sections; a quick to-do out of the round for now (answered, over the cap: L-252) is still one of
# his to-dos.
TODO_LIST_OUT = ("to-do", "dismissed", "to-do-answered", "to-do-cap", "covered-by")
_LOCK = threading.Lock()


def _feed():
    """fleet/loopfeed.py (pure), loaded once."""
    key = "ao_fleet_loopfeed"
    if key not in sys.modules:
        spec = importlib.util.spec_from_file_location(key, FLEET_SRC / "loopfeed.py")
        mod = importlib.util.module_from_spec(spec)
        sys.modules[key] = mod
        spec.loader.exec_module(mod)
    return sys.modules[key]


def _list_kinds() -> tuple:
    """The loop kinds the list round's sections hold (listround.py kinds): never in this list."""
    try:
        from . import listround
        return listround.kinds()
    except Exception:  # noqa: BLE001  the built-in list's kind at least
        return ("to-do",)


def fleet_dir() -> Path:
    return Path(os.environ.get("FLEETVOICE_FLEET_DIR") or Path.home() / ".agentoperator" / "fleet")


def _json(path: Path) -> dict:
    try:
        d = json.loads(path.read_text())
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


class AnswerStore:
    """loop-answers.json in the fleet folder (fleet.py loop-feed reads it too), under a lock."""

    NAME = "loop-answers.json"

    def __init__(self, path: Path | None = None):
        self.path = path

    def _path(self) -> Path:
        return self.path or fleet_dir() / self.NAME

    def read(self) -> dict:
        return _json(self._path())

    def _edit(self, change) -> dict:
        p = self._path()
        p.parent.mkdir(parents=True, exist_ok=True)
        with _LOCK, open(p.with_suffix(".lock"), "w") as lf:
            fcntl.flock(lf, fcntl.LOCK_EX)
            d = change(_json(p))
            tmp = p.with_suffix(".tmp")
            tmp.write_text(json.dumps(d, indent=1) + "\n")
            os.replace(tmp, p)
            return d

    def record(self, ref: str, sig: str, now: float, conf=None, q=None) -> None:
        self._edit(lambda d: _feed().record_answer(d, ref, sig, now, conf, q))

    def release(self, agent: str, machine: str, loop: str) -> list:
        """The agent prepared a new opening for this loop (round_ready with loop, Dec 10, 2026): his
        answer to the loop's earlier question no longer holds it. Drops the rows of that agent's
        loop (any Mac when machine is unknown); returns the refs dropped."""
        F = _feed()
        lid = F.loop_id(loop)
        if not lid or not agent:
            return []
        gone = []

        def change(d):
            keep = {}
            for k, v in (d or {}).items():
                a, _, rest = str(k).partition("@")
                m, _, kid = rest.partition("/")
                if a.casefold() == str(agent).casefold() and F.loop_id(kid) == lid and \
                        (not machine or m.casefold() == str(machine).casefold()):
                    gone.append(k)
                    continue
                keep[k] = v
            return keep
        if any(str(k).casefold().startswith(f"{agent}@".casefold()) for k in self.read()):
            self._edit(change)
        return gone


class DismissStore(AnswerStore):
    """loop-dismissed.json in the fleet folder: his "No longer relevant" (the owner, Dec 6, 10:30 PM),
    keyed by loop and text (fleet loopfeed.py dismiss_key: "<agent>@<machine>/L-n#<sig>"), so the same
    question never comes back and a rewritten one does. fleet.py loop-feed reads it (the gate) and
    follows each one up (honored or ignored, loop-gate.jsonl)."""

    NAME = "loop-dismissed.json"

    def add(self, entry: dict, now: float) -> dict:
        return self._edit(lambda d: _feed().record_dismiss(d, entry, now))

    def drop(self, key: str) -> bool:
        hit = []

        def change(d):
            hit.append(key in d)
            return _feed().drop_dismiss(d, key)
        self._edit(change)
        return bool(hit and hit[0])

    def mark(self, key: str, **fields) -> None:
        self._edit(lambda d: {**d, key: {**d[key], **fields}} if isinstance(d.get(key), dict) else d)


class TodoSeenStore(AnswerStore):
    """todo-seen.json in the fleet folder (L-252, Dec 12): the to-do loops he answered in a round, so a
    quick to-do comes back only when its date arrives or after the return days (fleet loopfeed.py
    todo_hold; fleet.py loop-feed reads it). {ref: {"at"}}."""

    NAME = "todo-seen.json"

    def seen(self, ref: str, now: float) -> None:
        self._edit(lambda d: _feed().record_todo_seen(d, ref, now))


def find_row(res: dict | None, ref: str = "", agent: str = "", machine: str = "", lid: str = "") -> dict | None:
    """The loop's row in a loop-feed result (its "all" rows, then its items): by ref, or by agent, loop
    id and (when both say) Mac. None when it is not there."""
    F = _feed()
    lid = F.loop_id(lid) if lid else ""
    for it in list((res or {}).get("all") or []) + list((res or {}).get("items") or []):
        if not isinstance(it, dict):
            continue
        if ref and it.get("ref") == ref:
            return it
        if lid and agent and str(it.get("agent") or "").casefold() == str(agent).casefold() \
                and F.loop_id(it.get("id")) == lid \
                and (not machine or not it.get("machine") or str(it["machine"]).casefold() == str(machine).casefold()):
            return it
    return None


def todo_loops(res: dict | None, agent: str, machine: str = "", dismissed: dict | None = None) -> list:
    """Every to-do loop of one agent in the last read (todo True; L-252, the one-agent round's purge),
    in the round's order: [{id, title, since?}]. Dismissed ones are left out."""
    F = _feed()
    out, seen = [], set()
    for it in list((res or {}).get("items") or []) + list((res or {}).get("all") or []):
        if not isinstance(it, dict) or not it.get("todo") or it.get("why") in ("dismissed", "covered-by"):
            continue
        if str(it.get("agent") or "").casefold() != str(agent or "").casefold():
            continue
        if machine and it.get("machine") and str(it["machine"]).casefold() != str(machine).casefold():
            continue
        if F.is_dismissed(dismissed, it.get("ref"), it.get("sig")):
            continue
        lid = F.loop_id(it.get("id"))
        if not lid or lid in seen:
            continue
        seen.add(lid)
        out.append({"id": lid, "title": str(it.get("title") or "")[:120],
                    **({"since": it["since"]} if it.get("since") else {})})
    return out


def _spawn_tracked(agent: str, machine: str, lid: str, words: str, via: str) -> bool:
    """His answer on a loop goes to the agents that track it (Dec 12; fleet.py loop-tracked, detached at
    low priority: it reads the fleet's loops and sends each tracker one fleet message with his words).
    Logged loop-tracked-asked (ids only). Never raises."""
    import subprocess
    lid = _feed().loop_id(lid)
    if not agent or not lid or not _feed().holds_as_answer(words):
        return False
    try:
        subprocess.Popen(["nice", "-n", "10", sys.executable, str(FLEET_SRC / "fleet.py"), "loop-tracked", agent, lid,
                          str(words)[:4000], "--machine", machine or "", "--via", via],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         start_new_session=True)
    except OSError as e:
        log.info("loop-tracked not started: %r", e)
        return False
    log.info("loop-tracked-asked: %s", json.dumps({"agent": agent, "machine": machine, "loop": lid, "via": via}))
    return True


tell_trackers = _spawn_tracked  # tests replace it (conftest): never a real fleet read or message there


def own_words(text: str) -> str:
    """His words in a round answer, without the app note the page appends ("\\n(App note: ...")."""
    return str(text or "").split("\n(App note: ")[0].strip()


def gate_log(row: dict) -> None:
    """One line in the fleet folder's loop-gate.jsonl (the daily audit's source). Never raises."""
    try:
        p = fleet_dir() / "loop-gate.jsonl"
        p.parent.mkdir(parents=True, exist_ok=True)
        with p.open("a") as f:
            f.write(json.dumps({"ts": time.time(), "src": "bridge", **row}) + "\n")
    except OSError:
        pass


def session_for(rows: list, agent: str, machine: str) -> str | None:
    """The session he is put in for an agent's loop: a roster row of that persona (or name) on
    that Mac; the persona's main session first, then a live one, then the newest. None: none."""
    a = str(agent or "").casefold()
    if not a:
        return None
    hits = [r for r in rows or [] if isinstance(r, dict) and r.get("session_id")
            and a in (str(r.get("persona") or "").casefold(), str(r.get("name") or "").casefold())
            and (not machine or str(r.get("machine") or "").casefold() == machine.casefold())
            and r.get("state") != "closed" and not r.get("archived")]
    if not hits:
        return None
    hits.sort(key=lambda r: (not r.get("persona_main"), not r.get("live"), -(r.get("last_active") or 0)))
    return hits[0]["session_id"]


# His plain message to an agent holds its loop stops at most this long (talk_sids), and only while
# the agent may still be on it. Dec 9, 2026: 60 s (was 600). The owner, about 12:36 PM: [the owner's words, omitted]
# OperatorLab's turns run for
# minutes, so the old 10 minutes kept its loops out of the round almost all the time. 0: no hold at
# all. The page takes this value from the answer (talk_hold_s) for its own mark after a send.
TALK_HOLD_S = 60.0
CONTINUE_S = 300.0   # his message this soon after one addressed to that agent's loop continues it


FEEDBACK_PREFIX = "fb-"  # feedback.py: every note from the app's feedback box has an id fb-<time>-<hex>


def _feedback_note(e: dict) -> bool:
    """A ledger entry of his note from the feedback box (feedback.py _send types it with its id
    fb-... and no kind; the remote path, Ledger.record_note, sets kind "feedback"). Its words are
    about the app, not an answer to the agent, so it never holds that agent's loops (L-217, Dec 9,
    6:26 AM: a note to OperatorLab hid all its loops from the round)."""
    return any(str(e.get(k) or "").startswith(FEEDBACK_PREFIX) for k in ("key", "id"))


def talk_sids(entries, rows: list, read_at: float, now: float, hold_s: float = TALK_HOLD_S) -> set:
    """talk_holds' sessions, as a set."""
    return set(talk_holds(entries, rows, read_at, now, hold_s))


def talk_holds(entries, rows: list, read_at: float, now: float, hold_s: float = TALK_HOLD_S) -> dict:
    """The sessions whose loops the fleet's last read may show from before his talk with them
    (Dec 8, 1:59 AM, AntiChat L-21: he answered its question in plain chat at 1:58:36, the agent
    rewrote the loop at 1:59:18, and the round read him the old question at 1:59:48 from a read
    begun before that). A session is in it when his latest message to it through this bridge (the
    delivery ledger; not one addressed to a loop, `loop`, which the answered store and the follow-on
    handle, nor one within CONTINUE_S after such a message to the same session: his more words at
    a loop stop, where the follow-on stays) and either (a) the agent is still on it (the message is
    queued or typing, the session is working, or it shows no activity since the message) and the
    message is less than hold_s old, or (b) its turn ended less than hold_s after the message, and
    less than hold_s ago, after the read in hand began (read_at). Since Dec 9 nothing is held past
    those limits (until then: anything up to 600 s after the message).
    Pure: entries are the ledger's entries, rows the roster's (last_active in ms). Returns
    {sid: until}, until the epoch second the hold ends at the latest (the message's time plus
    hold_s: Dec 9, the page ends the hold there even between reads)."""
    latest: dict = {}
    looped: dict = {}  # sid -> the creation times of its messages addressed to a loop
    for e in entries or []:
        if isinstance(e, dict) and e.get("loop") and e.get("sid"):
            looped.setdefault(e["sid"], []).append(float(e.get("created") or 0))
    for e in entries or []:
        if not isinstance(e, dict) or e.get("loop") or e.get("kind") or not e.get("sid"):
            continue
        if _feedback_note(e):  # a note from the feedback box is not talk (L-217, Dec 9)
            continue
        c = float(e.get("created") or 0)
        if any(0 <= c - t <= CONTINUE_S for t in looped.get(e["sid"], ())):
            continue
        if now - c < 2 * hold_s and c >= float((latest.get(e["sid"]) or {}).get("created") or 0):
            latest[e["sid"]] = e
    by_sid = {r.get("session_id"): r for r in rows or [] if isinstance(r, dict)}
    out: dict = {}
    for sid, e in latest.items():
        r = by_sid.get(sid) or {}
        last = float(r.get("last_active") or 0) / 1000.0
        c = float(e.get("created") or 0)
        if e.get("state") in ("queued", "typing") or r.get("state") == "working" or last < c:
            # Still on his message (Dec 9): its thinking time, at most hold_s from the message.
            if now - c < hold_s:
                out[sid] = round(c + hold_s, 3)
        elif last > read_at and last - c < hold_s and now - last < hold_s:
            # Its turn on his message ended, but the fleet read in hand began before that end, so a
            # loop it rewrote may still show its old question (the Dec 8 incident: turn ended 47 s
            # after his message, the stale question came 72 s after it): held until a read begun
            # after the end, at most hold_s after the end. Only a turn that ended within hold_s of
            # his message (a longer one was already let go at the limit).
            out[sid] = round(last + hold_s, 3)
    return out


def shape(res: dict, rows: list, answered: dict, now: float, mode: str = "all",
          soon_days: int | None = None, dismissed: dict | None = None,
          later: dict | None = None, contexts: list | None = None,
          talking: set | None = None, todo_seen: dict | None = None) -> dict:
    """The page's answer from a loop-feed result: ordered again as of now (local day, the window
    dueSoonDays: fleet loopfeed.py sort_items), the mode applied (due: only loops due within the
    window), sessions put on, answers and his "No longer relevant" applied again (at once: the fleet
    is read at most once a minute). contexts: where he is now (herenow.py, None: the filter is
    off): an item whose Context tag is outside it carries ctx_held (GTD pass 1b): the page leaves
    it out of the round, never out of a count; nothing else changes. talking: the sessions of
    talk_sids, whose items carry talk_held (out of the round and, since Dec 9, out of the bolt's
    count until a read after his talk with the agent, at most TALK_HOLD_S)."""
    from . import herenow
    F = _feed()
    soon = F.DUE_SOON_DAYS if soon_days is None else soon_days
    res = F.apply_mode(res, mode, soon, now)
    items, excluded = [], dict(res.get("excluded") or {})
    for it in F.sort_items(res.get("items") or [], now, soon):
        if F.is_dismissed(dismissed, it.get("ref"), it.get("sig")):
            excluded["dismissed"] = excluded.get("dismissed", 0) + 1
            continue
        if later_hides(later, it.get("ref"), now):
            excluded["later"] = excluded.get("later", 0) + 1
            continue
        if F.answered_pending(answered, it.get("ref"), it.get("sig"), now, it.get("confirmed"),
                              it.get("qsig")):
            excluded["answered-pending"] = excluded.get("answered-pending", 0) + 1
            continue
        if it.get("quick") and F.todo_hold(todo_seen, it.get("ref"), it, now):
            # a quick to-do he just answered in a round (L-252): at once, not at the next fleet read
            excluded["to-do-answered"] = excluded.get("to-do-answered", 0) + 1
            continue
        sid = session_for(rows, it.get("agent"), it.get("machine"))
        items.append(dict(it, sid=sid,
                          **({"ctx_held": True} if herenow.held(it, contexts) else {}),
                          **({"talk_held": True} if talking and sid in talking else {}),
                          **({"talk_until": talking[sid]} if isinstance(talking, dict) and sid in talking else {})))
    by_agent = {k: {"waiting": v.get("waiting", 0), "items": v.get("items", 0)}
                for k, v in (res.get("by_agent") or {}).items()}
    return {"items": items, "excluded": excluded, "by_agent": by_agent,
            "no_question": res.get("no_question", 0), "at": res.get("at") or 0, "mode": res.get("mode"),
            "unreachable": res.get("unreachable") or {}, "talk_hold_s": TALK_HOLD_S}


class Feed:
    """The cached loop-feed result and its one background refresh."""

    def __init__(self, runner=None, store: AnswerStore | None = None,
                 dismissed: DismissStore | None = None, noter=None, cache: Path | None = None):
        self.runner = runner or run_fleet
        # cache: the last good read on disk (LAST_NAME), so a restarted bridge answers at once with it,
        # marked stale, until its own first read is done (Dec 12, 2026: the bolt fell from 21 to 1 after
        # each restart). None (tests): no copy.
        self.cache = cache
        self.noter = noter or run_note
        self.notes: set = set()  # the note tasks in flight (kept so they are not collected)
        self.store = store or AnswerStore()
        self.dismissed = dismissed or DismissStore(
            store.path.with_name(DismissStore.NAME) if store is not None and store.path else None)
        self.later = LaterStore(store.path.with_name(LaterStore.NAME)
                                if store is not None and store.path else None)
        self.seen = TodoSeenStore(store.path.with_name(TodoSeenStore.NAME)
                                  if store is not None and store.path else None)
        self.res: dict | None = None
        self.read_at = 0.0
        self.res_read_at = 0.0  # when the read behind res began (talk_sids: a talk after it)
        self.fast_until = 0.0  # a round's refresh was asked: read faster until then (H-039)
        self.refresher = None  # fleet.py loop-refresh (run_refresh; a stub in tests)
        self.refreshes: set = set()  # the refresh tasks in flight
        self.task: asyncio.Task | None = None
        self.logged = ""
        self.unparsed: set = set()  # loops whose Due line could not be read, logged once each
        self.stale = False  # res is the copy kept before this bridge started, not a read of its own
        if cache is not None:
            kept = _json(cache)
            if isinstance(kept.get("items"), list) or isinstance(kept.get("all"), list):
                self.res, self.stale = kept, True

    def log_unparsed(self, res: dict) -> None:
        """loop-due-unparsed, once per loop (agent, Mac, loop id): its Due line counts as no date."""
        for it in res.get("all") or []:
            if not it.get("due_invalid"):
                continue
            k = (str(it.get("agent") or ""), str(it.get("machine") or ""), str(it.get("id") or ""))
            if k in self.unparsed:
                continue
            self.unparsed.add(k)
            log.info("loop-due-unparsed: %s", json.dumps({"agent": k[0], "machine": k[1], "id": k[2]}))

    def confirmed_of(self, ref: str):
        """The loop's confirmation mark in the last read (fleet loopfeed confirmed_mark), None
        when the loop is not in it (the answer is then held by its text, as before Dec 7)."""
        for it in list((self.res or {}).get("all") or []) + list((self.res or {}).get("items") or []):
            if isinstance(it, dict) and it.get("ref") == ref and "confirmed" in it:
                return it.get("confirmed") or ""
        return None

    def qsig_of(self, ref: str):
        """The loop's Question line mark in the last read (fleet loopfeed qsig), None when the
        loop is not in it or the read has none (the confirmation decides, as before Dec 8)."""
        for it in list((self.res or {}).get("all") or []) + list((self.res or {}).get("items") or []):
            if isinstance(it, dict) and it.get("ref") == ref and it.get("qsig"):
                return it.get("qsig")
        return None

    async def note(self, ref: str, text: str, at: float) -> dict:
        """His words into the loop as a dated note, on the loop's own Mac. Never raises. Logged:
        loop-answer-noted or loop-answer-unnoted (ref only, never his words)."""
        F = _feed()
        agent = F.agent_of({"ref": ref}).split("@")[0]
        machine = ref.split("@", 1)[1].split("/")[0] if "@" in ref else ""
        lid = F.loop_id(ref.split("/")[-1])
        row = {"ref": ref, "agent": agent, "machine": machine, "id": lid}
        try:
            r = await self.noter(agent, lid, machine, text, at)
        except Exception as e:  # noqa: BLE001
            r = {"ok": False, "error": f"{type(e).__name__}: {str(e)[:120]}"}
        ok = isinstance(r, dict) and bool(r.get("ok"))
        out = dict(row, **({} if ok else {"why": str((r or {}).get("error") if isinstance(r, dict)
                                                     else r)[:200]}))
        log.info("%s: %s", "loop-answer-noted" if ok else "loop-answer-unnoted", json.dumps(out))
        gate_log({"event": "loop-answer-noted" if ok else "loop-answer-unnoted", **out})
        return r if isinstance(r, dict) else {"ok": False}

    def answered_todo(self, row: dict | None, now: float) -> bool:
        """He answered a to-do loop in a round (L-252): kept in todo-seen.json, so a quick one comes back
        only when its date arrives or after the return days. Logged todo-seen (ref only). Never raises."""
        if not isinstance(row, dict) or not row.get("todo") or not row.get("ref"):
            return False
        try:
            self.seen.seen(row["ref"], now)
        except OSError as e:
            log.warning("todo-seen not kept: %r", e)
            return False
        log.info("todo-seen: %s", json.dumps({"ref": row["ref"], "quick": bool(row.get("quick"))}))
        gate_log({"event": "todo-seen", "ref": row["ref"], "quick": bool(row.get("quick"))})
        return True

    def due(self, now: float) -> bool:
        every = REFRESH_FAST_S if now < self.fast_until else REFRESH_S
        return now - self.read_at >= every and not (self.task and not self.task.done())

    async def _refresh(self) -> None:
        self.read_at = started = time.time()
        try:
            res = await self.runner()
        except Exception as e:  # noqa: BLE001  a failed read keeps the last answer
            log.warning("loop-feed read failed: %r", e)
            return
        if not isinstance(res, dict) or res.get("error"):
            log.warning("loop-feed read failed: %s", str((res or {}).get("error"))[:200])
            return
        self.res = res
        self.stale = False
        self.res_read_at = started
        self.keep(res)
        self.log_unparsed(res)
        for e in res.get("gate_events") or []:  # the fleet's gate pass (also in loop-gate.jsonl)
            if isinstance(e, dict) and e.get("event"):
                log.info("%s: %s", str(e["event"])[:40], json.dumps({k: v for k, v in e.items()
                                                                     if k != "event"})[:600])
        sig = json.dumps([res.get("excluded"), {k: v.get("items") for k, v in
                                                (res.get("by_agent") or {}).items()}], sort_keys=True)
        if sig != self.logged:
            self.logged = sig
            log.info("loop-items: %s", json.dumps({
                "items": len(res.get("items") or []), "excluded": res.get("excluded") or {},
                "per_agent": {k: v.get("items", 0) for k, v in (res.get("by_agent") or {}).items()
                              if v.get("items")},
                "no_question": res.get("no_question", 0),
                "unreachable": sorted((res.get("unreachable") or {}).keys())}))

    def keep(self, res: dict) -> None:
        """The good read on disk (cache), for the next start. Never raises."""
        if self.cache is None:
            return
        try:
            self.cache.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.cache.with_suffix(".tmp")
            tmp.write_text(json.dumps(res))
            os.replace(tmp, self.cache)
        except (OSError, TypeError, ValueError) as e:
            log.warning("loop-feed copy not kept: %r", e)

    def start(self) -> None:
        """The first read, at once (the bridge's start): not waiting for the page to ask."""
        if self.due(time.time()):
            self.task = asyncio.create_task(self._refresh())

    async def ensure(self) -> None:
        """Start a refresh when due. With nothing read yet, a request waits up to FIRST_WAIT_S for
        the read in flight, whoever started it (until Dec 12 only the request that started it
        waited; one asking at the same moment got pending and the page showed no loops)."""
        self.start()
        if self.res is None and self.task and not self.task.done():
            try:
                await asyncio.wait_for(asyncio.shield(self.task), FIRST_WAIT_S)
            except asyncio.TimeoutError:
                pass

    def marks(self) -> dict:
        """stale: the copy from before this start (the page keeps it as known, and asks again soon)."""
        return {"stale": True} if self.stale else {}

    async def every(self, rows: list, soon_days: int | None = None) -> dict:
        """The open loops list: every open loop waiting on him (fleet loopfeed `all`) but his
        lists (the list round has those), each put with its agent's session,
        ordered as of now (the page sorts again by his choice)."""
        await self.ensure()
        if self.res is None:
            return {"items": [], "at": 0, "pending": True}
        now = time.time()
        F = _feed()
        gone = self.dismissed.read()
        later = self.later.read()
        rest = [it for it in self.res.get("all") or [] if it.get("why") not in (*TODO_LIST_OUT, *_list_kinds())
                and not F.is_dismissed(gone, it.get("ref"), it.get("sig"))
                and not later_hides(later, it.get("ref"), now)]
        items = [dict(it, sid=session_for(rows, it.get("agent"), it.get("machine")))
                 for it in F.sort_items(rest, now, F.DUE_SOON_DAYS if soon_days is None else soon_days)]
        return {"items": items, "at": self.res.get("at") or 0,
                "age_s": round(now - (self.res.get("at") or now)),
                "unreachable": sorted((self.res.get("unreachable") or {}).keys()),
                "dismissed": dismissed_rows(gone), **self.marks()}

    def log_held(self, items: list, contexts: list | None) -> None:
        """loop-context-held, on change only: the stops held for where he is (refs only)."""
        refs = sorted(str(it.get("ref")) for it in items or [] if it.get("ctx_held"))
        sig = json.dumps([refs, contexts])
        if sig == getattr(self, "held_logged", None):
            return
        first = not hasattr(self, "held_logged")
        self.held_logged = sig
        if first and not refs:
            return
        log.info("loop-context-held: %s", json.dumps({"n": len(refs), "refs": refs[:60], "contexts": contexts}))

    def log_talk(self, items: list) -> None:
        """loop-talk-held, on change only: the stops held because he just talked to their agent."""
        refs = sorted(str(it.get("ref")) for it in items or [] if it.get("talk_held"))
        if refs == getattr(self, "talk_logged", []):
            return
        self.talk_logged = refs
        log.info("loop-talk-held: %s", json.dumps({"n": len(refs), "refs": refs[:60]}))

    async def get(self, rows: list, mode: str = "all", soon_days: int | None = None,
                  contexts: list | None = None, ledger=None) -> dict:
        """ledger: the delivery ledger's entries (talk_sids): an agent he has just talked to has
        its stops held until a read begun after it was done with his message."""
        await self.ensure()
        now = time.time()
        if self.res is None:
            return {"items": [], "excluded": {}, "by_agent": {}, "at": 0, "pending": True}
        talking = talk_holds(ledger, rows, self.res_read_at, now, TALK_HOLD_S) if ledger is not None else None
        out = shape(self.res, rows, self.store.read(), now, mode, soon_days, self.dismissed.read(),
                    self.later.read(), contexts, talking, self.seen.read())
        self.log_talk(out["items"])
        out["age_s"] = round(now - (self.res.get("at") or now))
        out.update(self.marks())
        if contexts is not None:
            self.log_held(out["items"], contexts)
        return out


DISMISSED_SHOWN = 30  # the loops view lists at most this many (newest first), each with Bring back


def dismissed_rows(store: dict) -> list:
    """The loops he said are no longer relevant, newest first, for the loops view's undo."""
    rows = [dict(key=k, **{f: v.get(f) for f in ("ref", "sig", "id", "agent", "machine", "line",
                                                 "at", "how")})
            for k, v in (store or {}).items() if isinstance(v, dict)]
    rows.sort(key=lambda r: -float(r.get("at") or 0))
    return rows[:DISMISSED_SHOWN]


async def run_fleet() -> dict:
    """fleet.py loop-feed --json on this Mac, at low priority (the Mac hosts the voice bridge)."""
    proc = await asyncio.create_subprocess_exec(
        "nice", "-n", "10", sys.executable, str(FLEET_SRC / "fleet.py"), "loop-feed", "--json", "--nudge",
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, start_new_session=True)
    out, _ = await procs.communicate(proc, RUN_TIMEOUT_S)
    return json.loads((out or b"").decode(errors="replace").strip().splitlines()[-1])


async def run_note(agent: str, lid: str, machine: str, text: str, at: float) -> dict:
    """fleet.py loop-answer on this Mac (it goes on over ssh to the loop's own Mac)."""
    proc = await asyncio.create_subprocess_exec(
        "nice", "-n", "10", sys.executable, str(FLEET_SRC / "fleet.py"), "loop-answer", agent, lid,
        text, "--machine", machine, "--at", str(at),
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, start_new_session=True)
    out, _ = await procs.communicate(proc, RUN_TIMEOUT_S)
    return json.loads((out or b"").decode(errors="replace").strip().splitlines()[-1])


def mode(request: Request | None) -> str:
    """off, due or all (a stored true or false: all or off; none stored: the default, due)."""
    try:
        from . import settings as settings_mod
        v = settings_mod._store(request).value(SETTING) if request is not None else None
    except Exception:  # noqa: BLE001  no settings store: the default
        v = None
    return _feed().mode_of(v)


def soon_days(request: Request | None) -> int:
    """The setting dueSoonDays: a due date this many days out or closer is urgent (default 7)."""
    try:
        from . import settings as settings_mod
        v = settings_mod._store(request).value(SOON_SETTING) if request is not None else None
    except Exception:  # noqa: BLE001  no settings store: the default
        v = None
    return _feed().soon_days_of(v)


router = APIRouter()


LAST_NAME = "loop-feed-last.json"  # the last good read (Feed.keep), in the fleet folder


def _state(request: Request) -> Feed:
    f = getattr(request.app.state, "loopfeed", None)
    if f is None:
        f = request.app.state.loopfeed = Feed(cache=fleet_dir() / LAST_NAME)
    return f


def boot(app) -> None:
    """The bridge started: the feed with its kept copy, and its first read begun at once (unless
    rapidLoops is off), so the page's first ask finds it done or nearly. Never raises."""
    try:
        class _R:  # mode() reads the settings through a request
            pass
        r = _R()
        r.app = app
        f = _state(r)
        if mode(r) != "off":
            f.start()
    except Exception as e:  # noqa: BLE001
        log.warning("loop-feed boot: %r", e)


def shown_names(out: dict) -> dict:
    """The page's answer with each item's agent as he knows it ("shown": The Planner for
    PlanBot; "agent" stays its identity for answers and dismissals) and its words without an
    agent's former name (shownnames.py, Dec 12). Never raises."""
    from . import shownnames
    for it in (out or {}).get("items") or []:
        if not isinstance(it, dict):
            continue
        try:
            if it.get("agent"):
                it["shown"] = shownnames.display(str(it["agent"]).split("@")[0])
            for k in ("title", "question", "line", "text"):
                if isinstance(it.get(k), str):
                    it[k] = shownnames.shown(it[k], "loop")
        except Exception:  # noqa: BLE001 - names never cost him the list
            continue
    return out


@router.get("/api/loops/owner")
async def get_loops(request: Request):
    m = mode(request)
    if m == "off":
        return {"on": False, "mode": m, "items": [], "excluded": {}, "by_agent": {}}
    rows = getattr(getattr(request.app.state, "mgr", None), "_last_rows", None) or []
    from . import herenow
    v = herenow.view(request)
    ctx = v["contexts"] if v and v.get("filter") else None
    d = getattr(getattr(request.app.state, "mgr", None), "delivery", None)
    ledger = list(d.items.values()) if d is not None and isinstance(getattr(d, "items", None), dict) else None
    out = dict(await _state(request).get(rows, m, soon_days(request), ctx, ledger), on=True)
    if ctx is not None:  # the filter is on: where he is, for the page's round-entry log (GTD pass 1b)
        out["here"] = {"contexts": list(ctx), "why": v["why"]}
        # In words, for the app note on his answer in the live round (Dec 10, web liveround.js liveNote):
        # the coarse label and what he can do there, never a place name or coordinate.
        age = herenow.watch_age(request)
        out["where"] = herenow.where(v, age, macs=herenow.macs_now(request, v, age))["line"]
    return shown_names(out)


@router.get("/api/loops/all")
async def get_all_loops(request: Request):
    rows = getattr(getattr(request.app.state, "mgr", None), "_last_rows", None) or []
    out = await _state(request).every(rows, soon_days(request))
    log.info("loops-list: %s", json.dumps({"items": len(out.get("items") or []),
                                            "pending": bool(out.get("pending"))}))
    return shown_names(out)


class AnsweredReq(BaseModel):
    ref: str = Field(max_length=200)
    sig: str = Field(max_length=40)
    sid: str = Field(default="", max_length=80)
    text: str = Field(default="", max_length=4000)  # his words (Dec 7): noted in the loop
    note: bool = True  # False (the one-agent round, Dec 10): hold it, but do not note his words


@router.post("/api/loops/answered")
async def post_answered(request: Request, body: AnsweredReq):
    """He answered the loop: held out of his round (the store) for 24 hours while its Question line
    is the one he answered (Dec 10: a new Question line ends the hold), and his words go into the
    loop as a dated note (in the background). Only an answer holds it (Dec 10, 2026, fleet loopfeed
    holds_as_answer): an empty one, a question back or a request for context never does."""
    st = _state(request)
    now = time.time()
    if body.text.strip() and _feed().asked_back(body.text):
        # A question back (Dec 9, CoinBot L-14): never his answer. Not held, not noted (a page that
        # still posts it; the page itself no longer does).
        log.info("loop asked back: %s", json.dumps({"ref": body.ref, "sid": body.sid[:8]}))
        return {"ok": True, "asked_back": True}
    if not body.text.strip():  # an empty answer never holds a loop (Dec 10, 2026)
        log.info("loop answer empty: %s", json.dumps({"ref": body.ref, "sid": body.sid[:8]}))
        return {"ok": True, "held": False, "empty": True}
    st.store.record(body.ref, body.sig, now, st.confirmed_of(body.ref), st.qsig_of(body.ref))
    log.info("loop answered: %s", json.dumps({"ref": body.ref, "sid": body.sid[:8]}))
    st.answered_todo(find_row(st.res, ref=body.ref), now)
    F = _feed()
    teller = getattr(request.app.state, "tell_trackers", None) or tell_trackers
    teller(F.agent_of({"ref": body.ref}).split("@")[0],
           body.ref.split("@", 1)[1].split("/")[0] if "@" in body.ref else "",
           body.ref.split("/")[-1], own_words(body.text), "loop-stop")
    if body.note and body.text.strip() and _feed().loop_id(body.ref.split("/")[-1]):
        t = asyncio.create_task(st.note(body.ref, body.text, now))
        st.notes.add(t)
        t.add_done_callback(st.notes.discard)
    return {"ok": True}


class DismissReq(BaseModel):
    ref: str = Field(max_length=200)
    sig: str = Field(max_length=40)
    id: str = Field(default="", max_length=20)
    agent: str = Field(default="", max_length=80)
    machine: str = Field(default="", max_length=80)
    sid: str = Field(default="", max_length=80)
    how: str = Field(default="press", max_length=12)   # press (a loop stop), list, voice
    line: str = Field(default="", max_length=300)      # what he was asked (for the undo list)
    text: str = Field(default="", max_length=1500)     # the message to the agent (loopdismiss.js)
    deliver: bool = True  # False: the page sent it itself, as his answer (the voice path)


def _msg_id(key: str) -> str:
    import hashlib
    return "loop-dismiss-" + hashlib.sha1(key.encode()).hexdigest()[:16]


@router.post("/api/loops/dismiss")
async def post_dismiss(request: Request, body: DismissReq):
    """His "No longer relevant" on a loop (the owner, Dec 6, 10:30 PM): out of his round and his list at
    once on every device (the store, applied on every read), and the agent gets the message through
    the same path his answers take (the session's send, a repeat never typed twice). No session: the
    fleet's gate pass sends it (delivered false in the store). Logged: loop-dismissed,
    loop-dismiss-delivered or loop-dismiss-undelivered."""
    F = _feed()
    lid = F.loop_id(body.id) or F.loop_id(body.ref.split("/")[-1])
    if not lid or not body.ref.strip() or not body.sig.strip():
        return JSONResponse({"ok": False, "error": "ref, sig and a loop id are needed"}, status_code=400)
    text = " ".join(body.text.split())
    if text and not text.startswith(f"[loop {lid}] "):
        return JSONResponse({"ok": False, "error": f"the message starts with [loop {lid}]"}, status_code=400)
    how = body.how if body.how in ("press", "list", "voice", "typed") else "press"
    st = _state(request)
    rows = getattr(getattr(request.app.state, "mgr", None), "_last_rows", None) or []
    agent = body.agent or F.agent_of({"ref": body.ref}).split("@")[0]
    machine = body.machine or (body.ref.split("@", 1)[1].split("/")[0] if "@" in body.ref else "")
    entry = {"ref": body.ref, "sig": body.sig, "id": lid, "agent": agent, "machine": machine,
             "how": how, "line": " ".join(body.line.split())[:300], "sid": body.sid[:80]}
    key = F.dismiss_key(body.ref, body.sig)
    st.dismissed.add(entry, time.time())
    row = {"agent": agent, "machine": machine, "id": lid, "ref": body.ref, "how": how,
           "sid": body.sid[:8]}
    log.info("loop-dismissed: %s", json.dumps(row))
    gate_log({"event": "loop-dismissed", **row})
    if not body.deliver:  # the page sent the message itself as his answer (loop-dismiss-delivered there)
        st.dismissed.mark(key, delivered="page")
        return {"ok": True, "key": key, "delivered": "page"}
    ok, why = await _deliver(request, body.sid or session_for(rows, agent, machine), text, key, row,
                             "loop-dismiss")
    st.dismissed.mark(key, delivered=ok)  # False: the fleet's gate pass sends it
    return {"ok": True, "key": key, "delivered": ok, **({"why": why} if why else {})}


async def _deliver(request: Request, sid: str | None, text: str, key: str, row: dict, ev: str) -> tuple:
    """text to the agent's session through the bridge's send (the path his answers take; a repeat of
    the same key is never typed twice). (delivered, why). Logs <ev>-delivered or -undelivered."""
    m = getattr(request.app.state, "mgr", None)
    why = "no session" if not sid else "no message" if not text else "" if m is not None else "no bridge"
    if not why:
        try:
            tid = await m.send(sid, text, None, message_id=_msg_id(f"{ev}:{key}"))
            e = m.delivery.by_turn(tid) if getattr(m, "delivery", None) else None
            state = m.delivery.view(e)["state"] if e else ""
            out = dict(row, via="bridge", sid=str(sid)[:8], turn=str(tid)[:24], state=state)
            log.info("%s-delivered: %s", ev, json.dumps(out))
            gate_log({"event": f"{ev}-delivered", **out})
            return True, ""
        except Exception as e:  # noqa: BLE001
            why = f"{type(e).__name__}: {str(e)[:120]}"
    log.info("%s-undelivered: %s", ev, json.dumps(dict(row, why=why)))
    gate_log({"event": f"{ev}-undelivered", **row, "why": why})
    return False, why


class LaterStore(AnswerStore):
    """loop-later.json in the fleet folder: his Later (a swipe right and the picker, Dec 6, about
    10:50 PM): {ref: {"sig", "id", "agent", "machine", "until" (epoch s), "at", "how", "line"}}. The
    loop is out of his round and his list until then, whatever its text; the agent is asked to write
    its own Deferred until line."""

    NAME = "loop-later.json"

    def add(self, entry: dict, now: float) -> dict:
        return self._edit(lambda d: {**{k: v for k, v in d.items() if isinstance(v, dict)
                                        and float(v.get("until") or 0) > now},
                                     entry["ref"]: dict(entry, at=now)})


def later_hides(store: dict, ref: str, now: float) -> bool:
    e = (store or {}).get(ref)
    return isinstance(e, dict) and float(e.get("until") or 0) > now


class LaterReq(DismissReq):
    until: float = Field(gt=0)  # epoch seconds, the time he picked


@router.post("/api/loops/later")
async def post_later(request: Request, body: LaterReq):
    """His Later: out of the round and the list at once until `until` (at most a year out), and the
    agent gets text (loopdismiss.js laterText) through the same path his answers take."""
    F = _feed()
    now = time.time()
    lid = F.loop_id(body.id) or F.loop_id(body.ref.split("/")[-1])
    if not lid or not body.ref.strip():
        return JSONResponse({"ok": False, "error": "ref and a loop id are needed"}, status_code=400)
    if not now < body.until < now + 366 * 86400:
        return JSONResponse({"ok": False, "error": "until must be in the coming year"}, status_code=400)
    text = " ".join(body.text.split())
    if text and not text.startswith(f"[loop {lid}] "):
        return JSONResponse({"ok": False, "error": f"the message starts with [loop {lid}]"}, status_code=400)
    agent = body.agent or F.agent_of({"ref": body.ref}).split("@")[0]
    machine = body.machine or (body.ref.split("@", 1)[1].split("/")[0] if "@" in body.ref else "")
    st = _state(request)
    st.later.add({"ref": body.ref, "sig": body.sig, "id": lid, "agent": agent, "machine": machine,
                  "until": float(body.until), "how": body.how[:12],
                  "line": " ".join(body.line.split())[:300]}, now)
    row = {"agent": agent, "machine": machine, "id": lid, "ref": body.ref, "how": body.how[:12],
           "until": round(body.until), "sid": body.sid[:8]}
    log.info("loop-later: %s", json.dumps(row))
    gate_log({"event": "loop-later", **row})
    rows = getattr(getattr(request.app.state, "mgr", None), "_last_rows", None) or []
    ok, why = await _deliver(request, body.sid or session_for(rows, agent, machine), text,
                             f"{body.ref}@{round(body.until)}", row, "loop-later")
    return {"ok": True, "delivered": ok, **({"why": why} if why else {})}


def refresh_targets(items: list, refs: list) -> tuple:
    """The round's refresh (H-039): the page's stops (refs, in the round's order) as one target per
    agent for fleet.py loop-refresh, [{"agent", "machine", "sid", "ids", "snap": {ref: {"sig",
    "conf"}}}], and what was left out {why: n}: gone (not among the loops offered now: answered,
    dismissed, closed) or no-session (no session he can be put in: archived, closed or none)."""
    by_ref = {it.get("ref"): it for it in items or [] if isinstance(it, dict) and it.get("ref")}
    out: dict = {}
    skipped: dict = {}
    for r in refs or []:
        it = by_ref.get(r)
        why = "gone" if it is None else "no-session" if not it.get("sid") else ""
        if why:
            skipped[why] = skipped.get(why, 0) + 1
            continue
        k = (str(it.get("agent") or ""), str(it.get("machine") or ""))
        t = out.setdefault(k, {"agent": k[0], "machine": k[1], "sid": it["sid"], "ids": [], "snap": {}})
        if r not in t["snap"]:
            t["ids"].append(str(it.get("id") or r.split("/")[-1]))
            t["snap"][r] = {"sig": str(it.get("sig") or ""), "conf": str(it.get("confirmed") or "")}
    return list(out.values()), skipped


def list_loops(st: "Feed", rows: list) -> list:
    """The fleet loops the list stops may read now (listround.py loop_items, every section), as
    refresh_targets items {ref, agent, machine, id, sig, confirmed, sid}. Never raises."""
    try:
        from . import listround
        out = []
        for feed in listround.names():
            for it in listround.loop_items(st.res, feed, "", answered=st.store.read(), dismissed=st.dismissed.read(),
                                             later=st.later.read(), rows=rows, now=time.time()):
                lp = it.get("loop") or {}
                if lp.get("ref"):
                    out.append({k: lp.get(k, "") for k in ("ref", "agent", "machine", "id", "sig", "confirmed", "sid")})
        return out
    except Exception as e:  # noqa: BLE001 - the Lightning loops are still asked
        log.info("loop-refresh-lists-failed: %s", json.dumps({"why": f"{type(e).__name__}: {str(e)[:120]}"}))
        return []


async def run_refresh(targets: list, why: str, contexts: list | None = None) -> dict:
    """fleet.py loop-refresh on this Mac, at low priority (it goes on over ssh to other Macs).
    contexts: where he is now (the filter on), so each agent's refreshed question fits it."""
    proc = await asyncio.create_subprocess_exec(
        "nice", "-n", "10", sys.executable, str(FLEET_SRC / "fleet.py"), "loop-refresh",
        "--targets", json.dumps(targets), "--why", why,
        *(["--contexts", ",".join(contexts)] if contexts else []),
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, start_new_session=True)
    out, _ = await procs.communicate(proc, RUN_TIMEOUT_S)
    return json.loads((out or b"").decode(errors="replace").strip().splitlines()[-1])


class RefreshReq(BaseModel):
    refs: list = Field(default_factory=list)
    why: str = Field(default="round-start", max_length=40)


async def _refresh_run(st: "Feed", targets: list, why: str, contexts: list | None = None) -> None:
    """The fleet's run, logged (each request and skip, by agent; never loop text). Never raises."""
    try:
        r = await ((st.refresher or run_refresh)(targets, why, contexts) if contexts is not None
                   else (st.refresher or run_refresh)(targets, why))
    except Exception as e:  # noqa: BLE001
        r = {"ok": False, "error": f"{type(e).__name__}: {str(e)[:120]}"}
    if not isinstance(r, dict) or not r.get("ok"):
        log.info("loop-refresh-failed: %s", json.dumps({"why": str((r or {}).get("error") if
                                                                 isinstance(r, dict) else r)[:200]}))
        return
    for e in r.get("events") or []:
        if isinstance(e, dict) and e.get("event"):
            log.info("%s: %s", str(e["event"])[:40],
                     json.dumps({k: v for k, v in e.items() if k != "event"})[:600])
    log.info("loop-refresh-run: %s", json.dumps({"asked": r.get("asked"), "skipped": r.get("skipped")}))


@router.post("/api/loops/refresh")
async def post_refresh(request: Request, body: RefreshReq):
    """He turned Lightning round on (H-039, the owner, Dec 7, 2026: [the owner's words, omitted]
    ): the agents of the page's stops are asked to
    refresh them, in the background (the round never waits); the fleet's own rules decide who is
    asked (once per agent per window). Answers at once: {ok, agents, skipped}."""
    st = _state(request)
    if mode(request) == "off":
        return {"ok": True, "agents": 0, "skipped": {"off": len(body.refs)}}
    await st.ensure()
    rows = getattr(getattr(request.app.state, "mgr", None), "_last_rows", None) or []
    refs = [str(r)[:200] for r in body.refs if isinstance(r, str)][:REFRESH_REFS_MAX]
    items = st.res and shape(st.res, rows, st.store.read(), time.time(), "all", None,
                             st.dismissed.read(), st.later.read()).get("items") or []
    # The loops of a list's kind a list stop may read (listround.py loop_items) are asked too:
    # a list stop is a stop of this round (Dec 9, CoinBot L-14 was read without its agent ever
    # being asked to refresh it). Not held (F-051), not answered, dismissed or put off.
    extra = list_loops(st, rows)
    have = set(refs)
    refs = refs + [x["ref"] for x in extra if x["ref"] not in have]
    targets, skipped = refresh_targets(items + extra, refs)
    why = "".join(ch for ch in body.why if ch.isalnum() or ch in "-_")[:40] or "round-start"
    log.info("loop-refresh-request: %s", json.dumps({
        "why": why, "refs": len(refs), "agents": [f"{t['agent']}@{t['machine']}" for t in targets],
        "skipped": skipped}))
    if targets:
        st.fast_until = time.time() + FAST_FOR_S
        from . import herenow
        ctx = herenow.current(request)
        # Every context (location unknown) says nothing an agent can use: the request stays as before.
        ctx = ctx if ctx is not None and len(ctx) < len(herenow.all_contexts()) else None
        t = asyncio.create_task(_refresh_run(st, targets, why, ctx))
        st.refreshes.add(t)
        t.add_done_callback(st.refreshes.discard)
    return {"ok": True, "agents": len(targets), "skipped": skipped}


class UndismissReq(BaseModel):
    key: str = Field(max_length=260)


@router.post("/api/loops/undismiss")
async def post_undismiss(request: Request, body: UndismissReq):
    """Bring back a loop he said was no longer relevant (the loops view's undo)."""
    hit = _state(request).dismissed.drop(body.key)
    row = {"ref": body.key.rsplit("#", 1)[0], "found": hit}
    log.info("loop-undismissed: %s", json.dumps(row))
    gate_log({"event": "loop-undismissed", **row})
    return {"ok": True, "found": hit}
