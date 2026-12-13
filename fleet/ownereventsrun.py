"""ownereventsrun: the I/O side of owner events (Dec 12, 2026; the rules are in ownerevents.py).

Store: one SQLite file on the operator's Mac, ~/.agentoperator/fleet/owner-events.db (mode 600),
shaped as the first tables of a future fleet-owned loop ledger:
  events       one row per event, saved BEFORE matching; dedupe_key is UNIQUE, so the same report
               twice is one row (INSERT OR IGNORE) and the second does nothing.
  loop_events  one row per (event, loop) the event touched: loop_key "<machine>:<agent>/L-<n>"
               (the key a ledger's loops table will join on), kind hold|notice, how it matched
               (person-id, thread-id, name-fallback), the reason, and its state: needs-recheck,
               released-confirm, released-close, timed-out (holds) or told (notices). UNIQUE
               (event_key, loop_key): the same event never holds or messages the same loop twice.
  meta         small key/value rows (the last pass time).
Beside it, a human-readable append-only log, owner-events.jsonl (mode 600): every event, every
match with its reason, every hold, note, message, release and timeout, with who and why.

fleet.py hands everything outside in through io (a dict), so tests use fakes:
  rollup(waits_on) -> {"loops": rows, "unreachable": {machine: why}}; tell(agent, machine, text,
  wake, kind); note(agent, machine, loop_id, text) -> {"ok"}; names() -> names-list entries;
  owner() -> his name; now_words(t); at_words(t); dir -> Path; allow_quote() -> bool;
  gates_hit(event) -> [{"id", ...}] and gate_release(gid, how, now) (Part B).
"""

from __future__ import annotations

import fcntl
import json
import os
import re
import sqlite3
import threading
from pathlib import Path

import ownerevents as O

DB_NAME = "owner-events.db"
LOG_NAME = "owner-events.jsonl"
LATE_DAYS = 7            # an event still matches loops that appear within this many days
FEED_PASS_EVERY_S = 60   # the loop feed's own pass (releases and late matches) at most this often

_SCHEMA = """
CREATE TABLE IF NOT EXISTS events (
  eid TEXT PRIMARY KEY,               -- E-<n>
  dedupe_key TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL, person TEXT NOT NULL, person_id TEXT NOT NULL DEFAULT '',
  person_why TEXT NOT NULL DEFAULT '', channel TEXT NOT NULL, item TEXT NOT NULL DEFAULT '',
  about TEXT NOT NULL DEFAULT '', quote TEXT, quote_dropped INTEGER NOT NULL DEFAULT 0,
  reporter TEXT NOT NULL, reporter_machine TEXT NOT NULL DEFAULT '',
  happened_at REAL NOT NULL, recorded_at REAL NOT NULL, duplicates INTEGER NOT NULL DEFAULT 0,
  matched_at REAL
);
CREATE TABLE IF NOT EXISTS loop_events (
  event_key TEXT NOT NULL, loop_key TEXT NOT NULL,
  agent TEXT NOT NULL, machine TEXT NOT NULL, loop_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL, how TEXT NOT NULL, reason TEXT NOT NULL, state TEXT NOT NULL,
  conf TEXT NOT NULL DEFAULT '', created_at REAL NOT NULL, until REAL, released_at REAL,
  noted INTEGER NOT NULL DEFAULT 0, told INTEGER NOT NULL DEFAULT 0, late INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (event_key, loop_key)
);
CREATE INDEX IF NOT EXISTS loop_events_state ON loop_events(state);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
"""


def _db(io) -> sqlite3.Connection:
    d = Path(io["dir"])
    d.mkdir(parents=True, exist_ok=True)
    p = d / DB_NAME
    new = not p.exists()
    if new:
        os.close(os.open(str(p), os.O_CREAT | os.O_WRONLY, 0o600))
    con = sqlite3.connect(str(p), timeout=10, isolation_level=None)
    con.row_factory = sqlite3.Row
    con.executescript(_SCHEMA)
    cols = {r[1] for r in con.execute("PRAGMA table_info(events)")}
    for col in ("reporter_kind", "reporter_label"):   # headless reporters (Dec 12): older stores gain them
        if col not in cols:
            con.execute(f"ALTER TABLE events ADD COLUMN {col} TEXT NOT NULL DEFAULT ''")
    try:
        os.chmod(p, 0o600)
    except OSError:
        pass
    return con


def log(io, row: dict) -> None:
    """One line in owner-events.jsonl (mode 600). Never raises; never message text."""
    try:
        p = Path(io["dir"]) / LOG_NAME
        fd = os.open(str(p), os.O_CREAT | os.O_WRONLY | os.O_APPEND, 0o600)
        with os.fdopen(fd, "a") as f:
            f.write(json.dumps(dict({"ts": io["clock"]()}, **row)) + "\n")
        os.chmod(p, 0o600)
    except OSError:
        pass


class _Lock:
    """One writer at a time (the report, the passes)."""

    def __init__(self, io):
        self.p = Path(io["dir"]) / "owner-events.lock"

    def __enter__(self):
        self.p.parent.mkdir(parents=True, exist_ok=True)
        self.f = open(self.p, "w")
        fcntl.flock(self.f, fcntl.LOCK_EX)
        return self

    def __exit__(self, *a):
        self.f.close()


def _ev(row) -> dict:
    d = dict(row)
    d["id"] = d.get("eid")
    d["when"] = d.get("happened_at")
    d["at"] = d.get("recorded_at")
    return d


def _next_eid(con) -> str:
    n = con.execute("SELECT COUNT(*) FROM events").fetchone()[0] + 1
    while con.execute("SELECT 1 FROM events WHERE eid=?", (f"E-{n}",)).fetchone():
        n += 1
    return f"E-{n}"


# ---- report ----------------------------------------------------------------------------------

def report(io, reporter: str, reporter_machine: str, fields: dict, now: float,
           kind: str = "session", label: str = "") -> dict:
    """An agent reports an event. Saved first (idempotent), then matched and acted on. kind is
    "session" (a session the fleet established) or "headless" (a registered reporter of that agent,
    label its name: see reporter_check). The dedupe key is the agent's, so the same event from its
    headless reporter and later from its session is one event."""
    if not reporter:
        return {"ok": False, "refused": "no_session",
                "why": "the fleet could not establish which session you are; report from your own session"}
    try:
        ev = O.validate(fields, now, bool(io["allow_quote"]()))
    except ValueError as e:
        return {"ok": False, "refused": "bad_field", "why": str(e)}
    entries = io["names"]()
    who = O.resolve(ev["person"], entries)
    key = O.key_of(ev, reporter)
    with _Lock(io):
        con = _db(io)
        try:
            eid = _next_eid(con)
            cur = con.execute(
                "INSERT OR IGNORE INTO events (eid, dedupe_key, type, person, person_id, person_why, "
                "channel, item, about, quote, quote_dropped, reporter, reporter_machine, happened_at, "
                "recorded_at, reporter_kind, reporter_label) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (eid, key, ev["type"], ev["person"], who["id"], who["why"], ev["channel"], ev["item"],
                 ev["about"], ev.get("quote"), 1 if ev.get("quote_dropped") else 0, reporter,
                 reporter_machine or "", ev["when"], now, kind, label))
            if cur.rowcount == 0:
                old = con.execute("SELECT eid FROM events WHERE dedupe_key=?", (key,)).fetchone()[0]
                con.execute("UPDATE events SET duplicates = duplicates + 1 WHERE dedupe_key=?", (key,))
                log(io, {"event": "event-duplicate", "id": old, "reporter": reporter})
                return {"ok": True, "duplicate": True, "id": old,
                        "note": "already reported; nothing was done again"}
        finally:
            con.close()
    log(io, {"event": "event-reported", "id": eid, "type": ev["type"], "person": ev["person"],
             "person_id": who["id"], "person_why": who["why"], "channel": ev["channel"],
             "item": ev["item"], "about": ev["about"], "reporter": reporter,
             "reporter_machine": reporter_machine, "happened_at": ev["when"], "reporter_kind": kind,
             **({"reporter_label": label} if label else {}),
             **({"quote_dropped": True} if ev.get("quote_dropped") else {})})
    if not who["listed"]:
        log(io, {"event": "person-not-in-names-list", "id": eid, "person": ev["person"],
                 "person_id": who["id"], "why": who["why"]})
    ev.update(id=eid, reporter=reporter, person_id=who["id"])
    out = {"ok": True, "id": eid, "type": ev["type"], "person_id": who["id"] or None,
           "person_resolved": who["why"], "reporter_kind": kind}
    if ev.get("quote_dropped"):
        out["quote"] = ("dropped: a received event carries no text" if ev["type"] == "received"
                        else "dropped: quotes are off in this fleet (owner_events.allow_quote)")
    act = _act(io, _ev_row(io, eid), now, late=False)
    out.update(act)
    return out


def _ev_row(io, eid: str) -> dict:
    con = _db(io)
    try:
        r = con.execute("SELECT * FROM events WHERE eid=?", (eid,)).fetchone()
        return _ev(r) if r else {}
    finally:
        con.close()


def _act(io, ev: dict, now: float, late: bool, rows: dict = None) -> dict:
    """Match one stored event against the open loops and act on the new matches only.
    rows: {"owner": roll-up, "external": roll-up} already read (the passes), else read here."""
    out = {}
    entries = io["names"]()
    who = {"id": ev.get("person_id") or "", "name": ev.get("person"),
           "forms": O.resolve(ev.get("person_id") or ev.get("person"), entries)["forms"]
           or O.resolve(ev.get("person"), entries)["forms"]}
    rows = rows if rows is not None else {}
    if ev["type"] == "settled_by_owner":
        roll = rows.get("owner") or io["rollup"]("owner")
        ms = O.match_rows(roll.get("loops") or [], who, ev.get("item") or "", entries,
                          skip_agent=ev.get("reporter") or "")
        out.update(_hold(io, ev, ms, now, late))
        if roll.get("unreachable"):
            out["unreachable"] = sorted(roll["unreachable"])
            if not late:
                log(io, {"event": "unreachable", "id": ev["id"], "machines": sorted(roll["unreachable"])})
    elif ev["type"] == "received":
        roll = rows.get("external") or io["rollup"]("external")
        ms = O.match_rows(roll.get("loops") or [], who, ev.get("item") or "", entries,
                          skip_agent=ev.get("reporter") or "", external=True)
        out.update(_notice(io, ev, ms, now, late))
    if not late and io.get("gates_hit"):
        out["gates_opened"] = _open_gates(io, ev, now)
    return out


def _insert_links(io, ev: dict, ms: list, kind: str, state: str, until, now: float, late: bool) -> list:
    """Insert the (event, loop) rows that are new; returns the matches that were new."""
    new = []
    with _Lock(io):
        con = _db(io)
        try:
            for m in ms:
                lk = O.loop_key(m["machine"], m["ref"])
                cur = con.execute(
                    "INSERT OR IGNORE INTO loop_events (event_key, loop_key, agent, machine, loop_id, title, "
                    "kind, how, reason, state, conf, created_at, until, late) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (ev["dedupe_key"], lk, m["agent"], m["machine"], m["id"], m["title"], kind, m["how"],
                     m["reason"], state, m.get("confirmed") or "", now, until, 1 if late else 0))
                if cur.rowcount:
                    new.append(dict(m, loop_key=lk))
            con.execute("UPDATE events SET matched_at=? WHERE eid=?", (now, ev["id"]))
        finally:
            con.close()
    return new


def _mark(io, ev: dict, lk: str, **cols) -> None:
    con = _db(io)
    try:
        sets = ", ".join(f"{k}=?" for k in cols)
        con.execute(f"UPDATE loop_events SET {sets} WHERE event_key=? AND loop_key=?",
                    (*cols.values(), ev["dedupe_key"], lk))
    finally:
        con.close()


def _by_agent(ms: list) -> dict:
    per = {}
    for m in ms:
        per.setdefault((m["agent"], m["machine"]), []).append(m)
    return per


def _deliver(io, agent, machine, text, kind) -> bool:
    r = io["tell"](agent, machine, text, True, kind)
    if isinstance(r, threading.Thread):
        r.join(30)
        res = getattr(r, "result", None)
        return not (isinstance(res, dict) and res.get("error"))
    return not (isinstance(r, dict) and not r.get("ok"))


def _log_matches(io, ev: dict, ms: list, new: list, late: bool, kind: str) -> None:
    """Every match with the reason it matched; a pass logs only the new ones (late matches)."""
    fresh = {n["loop_key"] for n in new}
    for m in ms:
        lk = O.loop_key(m["machine"], m["ref"])
        if late and lk not in fresh:
            continue
        log(io, {"event": "match", "id": ev["id"], "loop": lk, "kind": kind, "how": m["how"],
                 "reason": m["reason"], "new": lk in fresh, **({"late": True} if late else {})})


def _hold(io, ev: dict, ms: list, now: float, late: bool) -> dict:
    until = now + O.HOLD_HOURS * 3600
    new = _insert_links(io, ev, ms, "hold", O.ACTIVE, until, now, late)
    owner = io["owner"]() or "the owner"
    ww = io["at_words"](ev["when"])
    _log_matches(io, ev, ms, new, late, "hold")
    for m in new:
        log(io, {"event": "hold", "id": ev["id"], "loop": m["loop_key"], "agent": m["agent"],
                 "until": until, "why": "settled_by_owner names the person this loop is about"})
        r = io["note"](m["agent"], m["machine"], m["id"], O.note_text(ev, owner, ww))
        ok = isinstance(r, dict) and bool(r.get("ok"))
        _mark(io, ev, m["loop_key"], noted=1 if ok else 0)
        log(io, {"event": "note", "id": ev["id"], "loop": m["loop_key"], "ok": ok,
                 **({} if ok else {"why": str((r or {}).get("error") or r)[:200]})})
    told = []
    for (agent, machine), ls in _by_agent(new).items():
        text = O.settled_text(ev, owner, io["now_words"](now), ww, io["at_words"](until), ls)
        ok = _deliver(io, agent, machine, text, "owner-event")
        for m in ls:
            _mark(io, ev, m["loop_key"], told=1 if ok else 0)
        log(io, {"event": "told", "id": ev["id"], "agent": agent, "machine": machine, "ok": ok,
                 "loops": [m["id"] for m in ls]})
        if ok:
            told.append(agent)
    return {"held": [m["loop_key"] for m in new], "told": told,
            "matched": [{"loop": O.loop_key(m["machine"], m["ref"]), "how": m["how"],
                         "reason": m["reason"]} for m in ms]}


def _notice(io, ev: dict, ms: list, now: float, late: bool) -> dict:
    new = _insert_links(io, ev, ms, "notice", "told", None, now, late)
    owner = io["owner"]() or "the owner"
    ww = io["at_words"](ev["when"])
    told = []
    _log_matches(io, ev, ms, new, late, "notice")
    for (agent, machine), ls in _by_agent(new).items():
        ok = _deliver(io, agent, machine, O.received_text(ev, owner, io["now_words"](now), ww, ls),
                      "owner-event")
        for m in ls:
            _mark(io, ev, m["loop_key"], told=1 if ok else 0)
        log(io, {"event": "told", "id": ev["id"], "agent": agent, "machine": machine, "ok": ok,
                 "loops": [m["id"] for m in ls], "kind": "notice"})
        if ok:
            told.append(agent)
    return {"noticed": [m["loop_key"] for m in new], "told": told,
            "matched": [{"loop": O.loop_key(m["machine"], m["ref"]), "how": m["how"],
                         "reason": m["reason"]} for m in ms]}


def _open_gates(io, ev: dict, now: float) -> list:
    """Part B: every closed event gate whose condition this event meets opens now."""
    opened = []
    for g in io["gates_hit"](ev) or []:
        how = {"how": "event", "event": ev["id"], "type": ev["type"], "person": ev["person"],
               "channel": ev["channel"], "when": ev["when"], "who": ev.get("reporter")}
        r = io["gate_release"](g["id"], how, now)
        ok = isinstance(r, dict) and r.get("ok")
        log(io, {"event": "gate-opened" if ok else "gate-open-failed", "id": ev["id"], "gate": g["id"],
                 "name": g.get("name"), **({} if ok else {"why": str((r or {}).get("why"))[:200]})})
        if ok:
            opened.append(g["id"])
    return opened


# ---- holds for the loop feed, releases and late matches ---------------------------------------------

def holds(io, now: float) -> list:
    """The active holds with their event's who, channel and reporter (the loop feed's input)."""
    p = Path(io["dir"]) / DB_NAME
    if not p.exists():
        return []
    con = _db(io)
    try:
        q = con.execute(
            "SELECT l.*, e.eid, e.person, e.person_id, e.channel, e.reporter, e.happened_at "
            "FROM loop_events l JOIN events e ON e.dedupe_key = l.event_key "
            "WHERE l.kind='hold' AND l.state=? AND l.until > ?", (O.ACTIVE, now))
        return [dict(r) for r in q.fetchall()]
    finally:
        con.close()


def hold_rows(rows: list, hs: list, now: float) -> list:
    """The feed's rows with each loop an owner event holds marked owner_hold (loopfeed reason
    settled-by-owner). A new Confirmed line since the hold, or its end, lets it through at once."""
    if not hs:
        return rows
    idx = {}
    for h in hs:
        idx.setdefault(h["loop_key"], []).append(h)
    out = []
    for r in rows or []:
        if isinstance(r, dict):
            lk = O.loop_key(r.get("machine"), r.get("ref"))
            for h in idx.get(lk) or []:
                if O.hold_active(h, r, now):
                    r = dict(r, owner_hold={"event": h["eid"], "person": h["person"],
                                            "person_id": h["person_id"], "channel": h["channel"],
                                            "reporter": h["reporter"], "until": h["until"],
                                            "how": h["how"]})
                    break
        out.append(r)
    return out


def _meta(con, k, v=None):
    if v is None:
        r = con.execute("SELECT v FROM meta WHERE k=?", (k,)).fetchone()
        return r[0] if r else None
    con.execute("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", (k, str(v)))


def due(io, now: float, every_s: float, which: str = "pass_at") -> bool:
    """A pass is worth running: holds are active or an event is recent, and the last pass is
    older than every_s. Marks the pass time when it is."""
    p = Path(io["dir"]) / DB_NAME
    if not p.exists():
        return False
    with _Lock(io):
        con = _db(io)
        try:
            busy = con.execute("SELECT 1 FROM loop_events WHERE kind='hold' AND state=? LIMIT 1",
                               (O.ACTIVE,)).fetchone() or \
                con.execute("SELECT 1 FROM events WHERE recorded_at > ? LIMIT 1",
                            (now - LATE_DAYS * 86400,)).fetchone()
            if not busy:
                return False
            last = float(_meta(con, which) or 0)
            if now - last < every_s:
                return False
            _meta(con, which, now)
            return True
        finally:
            con.close()


def run_pass(io, now: float, owner_roll: dict = None, external_roll: dict = None,
             read_external: bool = True) -> list:
    """Releases (confirm, close, 12 hours) and late matches (events of the last LATE_DAYS days
    against loops that appeared since). owner_roll: the owner loops already read (the feed);
    else read here. external_roll: read here only when a recent received event exists and
    read_external (the loop feed's own pass passes False: it must stay fast)."""
    events = []
    con = _db(io)
    try:
        active = [dict(r) for r in con.execute(
            "SELECT l.*, e.eid FROM loop_events l JOIN events e ON e.dedupe_key=l.event_key "
            "WHERE l.kind='hold' AND l.state=?", (O.ACTIVE,)).fetchall()]
        recent = [_ev(r) for r in con.execute(
            "SELECT * FROM events WHERE recorded_at > ? ORDER BY recorded_at",
            (now - LATE_DAYS * 86400,)).fetchall()]
    finally:
        con.close()
    need_owner = bool(active) or any(e["type"] == "settled_by_owner" for e in recent)
    if need_owner and owner_roll is None:
        owner_roll = io["rollup"]("owner")
    owner_roll = owner_roll or {"loops": []}
    down = {str(m).casefold() for m in (owner_roll.get("unreachable") or {})}
    idx = {O.loop_key(r.get("machine"), r.get("ref")): r for r in owner_roll.get("loops") or []
           if isinstance(r, dict)}
    for h in active:
        st = O.release_of(h, idx.get(h["loop_key"]), now, str(h["machine"]).casefold() in down)
        if not st:
            continue
        con = _db(io)
        try:
            con.execute("UPDATE loop_events SET state=?, released_at=? WHERE event_key=? AND loop_key=? "
                        "AND state=?", (st, now, h["event_key"], h["loop_key"], O.ACTIVE))
        finally:
            con.close()
        row = {"event": "hold-" + st, "id": h["eid"], "loop": h["loop_key"], "agent": h["agent"],
               "held_h": round((now - float(h["created_at"])) / 3600, 2)}
        if st == "timed-out":
            row["why"] = (f"unanswered by {h['agent']}: no loop_confirm and no close within "
                          f"{O.HOLD_HOURS} hours; the loop is back in his round")
        log(io, row)
        events.append(row)
    rows = {"owner": owner_roll}
    if any(e["type"] == "received" for e in recent) and (external_roll is not None or read_external):
        rows["external"] = external_roll if external_roll is not None else io["rollup"]("external")
    for e in recent:
        if e["type"] == "received" and "external" not in rows:
            continue
        r = _act(io, e, now, late=True, rows=rows)
        n = len(r.get("held") or []) + len(r.get("noticed") or [])
        if n:
            events.append({"event": "late-match", "id": e["id"], "loops": (r.get("held") or [])
                           + (r.get("noticed") or [])})
    return events


def recent_events(io, now: float) -> list:
    """The events of the last LATE_DAYS days, oldest first (late matches, new event gates)."""
    p = Path(io["dir"]) / DB_NAME
    if not p.exists():
        return []
    con = _db(io)
    try:
        return [_ev(r) for r in con.execute("SELECT * FROM events WHERE recorded_at > ? ORDER BY "
                                            "recorded_at", (now - LATE_DAYS * 86400,)).fetchall()]
    finally:
        con.close()


# ---- reading ---------------------------------------------------------------------------------

def listing(io, n: int = 20, hours: float = 72.0, now: float = 0.0, words_of=None) -> dict:
    p = Path(io["dir"]) / DB_NAME
    if not p.exists():
        return {"ok": True, "events": [], "count": 0}
    con = _db(io)
    try:
        evs = [_ev(r) for r in con.execute(
            "SELECT * FROM events WHERE recorded_at > ? ORDER BY recorded_at DESC LIMIT ?",
            (now - float(hours) * 3600, int(n))).fetchall()]
        out = []
        for e in evs:
            links = [dict(r) for r in con.execute(
                "SELECT loop_key, kind, how, reason, state, until, released_at, noted, told, late "
                "FROM loop_events WHERE event_key=? ORDER BY created_at", (e["dedupe_key"],)).fetchall()]
            v = {k: e.get(k) for k in ("id", "type", "person", "person_id", "channel", "item", "about",
                                       "reporter", "duplicates") if e.get(k)}
            if words_of:
                v["when"] = words_of(e["happened_at"])
                v["reported"] = words_of(e["recorded_at"])
                for x in links:
                    for k in ("until", "released_at"):
                        if x.get(k):
                            x[k] = words_of(x[k])
            v["touched"] = links
            out.append(v)
        return {"ok": True, "count": len(out), "events": out}
    finally:
        con.close()


# ---- Headless reporters (Dec 12, 2026). Raised by a reporting agent: the fleet takes a report only
# from a named session, and a headless pass in tmux has none. A program with no Claude session (launchd,
# cron, a tmux loop) may report the two event types only when it is registered on its own Mac:
# owner-event-reporters.json (mode 600) beside the store, one entry per reporter: the agent it belongs
# to, the local user and the folder it runs from, the event types it may report. Added only by that
# agent's own verified session on this Mac or by the operator session; every add, removal, accept and
# refusal is logged. It protects against a report from another user, another folder, another Mac or
# for another type; it does NOT tell apart two processes of the same user in that folder. That is
# accepted because an event can only hold a loop for a recheck and never closes anything.
REPORTERS_NAME = "owner-event-reporters.json"
REPORTER_TYPES = ("settled_by_owner", "received")


def _reporters_path(io) -> Path:
    return Path(io["dir"]) / REPORTERS_NAME


def reporters(io) -> dict:
    try:
        d = json.loads(_reporters_path(io).read_text())
    except (OSError, ValueError):
        return {}
    r = d.get("reporters") if isinstance(d, dict) else None
    return {k: v for k, v in r.items() if isinstance(v, dict)} if isinstance(r, dict) else {}


def _reporters_write(io, regs: dict) -> None:
    p = _reporters_path(io)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".tmp")
    fd = os.open(str(tmp), os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump({"reporters": regs}, f, indent=1, sort_keys=True)
    os.replace(tmp, p)


def _inside(path: str, folder: str) -> bool:
    try:
        return os.path.commonpath([os.path.realpath(path), os.path.realpath(folder)]) == \
            os.path.realpath(folder)
    except ValueError:
        return False


def _may_manage(caller: dict, agent: str) -> str:
    """"" when caller may add or remove a reporter of agent, else the plain reason."""
    if caller.get("trust") != "verified" or not caller.get("session_id"):
        return ("only a session the fleet established on this Mac (the owning agent's own, or the "
                "operator's) can register a headless reporter")
    if caller.get("operator") or str(caller.get("name") or "").casefold() == str(agent).casefold():
        return ""
    return f"only {agent}'s own session or the operator session can register a reporter for {agent}"


def reporter_add(io, caller: dict, name: str, agent: str, folder: str, user: str, types, now: float) -> dict:
    """Register a headless reporter on this Mac. caller: the fleet's sender record plus
    "operator": True when it is the operator session."""
    name = str(name or "").strip()
    agent = str(agent or caller.get("name") or "").strip()
    why = ""
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,39}", name):
        why = "a reporter name is 1 to 40 letters, digits, dots, dashes or underscores"
    elif not agent:
        why = "say which agent the reporter belongs to (--agent)"
    else:
        why = _may_manage(caller, agent)
    folder = os.path.realpath(os.path.expanduser(str(folder or ""))) if folder else ""
    types = [t for t in (types or REPORTER_TYPES)]
    if not why and (not folder or not os.path.isdir(folder)):
        why = "the folder must be an existing folder on this Mac"
    elif not why and folder in ("/", os.path.realpath(os.path.expanduser("~"))):
        why = "the folder is too broad: name the reporter's own working folder"
    elif not why and (not types or any(t not in REPORTER_TYPES for t in types)):
        why = "a reporter may report only settled_by_owner and received"
    who = {"name": caller.get("name") or "", "session": str(caller.get("session_id") or "")[:8],
           "operator": bool(caller.get("operator"))}
    if why:
        log(io, {"event": "reporter-add-refused", "reporter": name[:40], "agent": agent[:40], "by": who,
                 "why": why})
        return {"ok": False, "refused": "not_allowed", "why": why}
    with _Lock(io):
        regs = reporters(io)
        regs[name] = {"agent": agent, "user": user, "folder": folder, "types": sorted(set(types)),
                      "added_by": who, "added_at": now}
        _reporters_write(io, regs)
    log(io, {"event": "reporter-added", "reporter": name, "agent": agent, "user": user, "folder": folder,
             "types": sorted(set(types)), "by": who})
    return {"ok": True, "reporter": name, "agent": agent, "user": user, "folder": folder,
            "types": sorted(set(types)),
            "use": f"fleet.py owner-event report --reporter {name} ... (run as {user} from inside {folder})"}


def reporter_remove(io, caller: dict, name: str) -> dict:
    regs = reporters(io)
    e = regs.get(str(name or ""))
    if not e:
        return {"ok": False, "why": f"no reporter named {name} on this Mac"}
    why = _may_manage(caller, e.get("agent") or "")
    if why:
        log(io, {"event": "reporter-remove-refused", "reporter": name, "by": caller.get("name") or "",
                 "why": why})
        return {"ok": False, "refused": "not_allowed", "why": why}
    with _Lock(io):
        regs = reporters(io)
        regs.pop(name, None)
        _reporters_write(io, regs)
    log(io, {"event": "reporter-removed", "reporter": name, "by": caller.get("name") or ""})
    return {"ok": True, "removed": name}


def reporter_check(io, name: str, user: str, cwd: str, typ: str) -> dict:
    """Is this process the registered headless reporter `name`? {"ok": True, "agent"} or a refusal
    with the plain reason. Logged either way; never an unverified accept."""
    e = reporters(io).get(str(name or ""))
    why = ""
    if not e:
        why = f"no headless reporter named {name} is registered on this Mac"
    elif user != e.get("user"):
        why = f"reporter {name} is registered for user {e.get('user')}, not {user}"
    elif not e.get("folder") or not _inside(cwd, e["folder"]):
        why = f"reporter {name} runs only from inside {e.get('folder')}"
    elif typ not in (e.get("types") or []):
        why = f"reporter {name} may report only {', '.join(e.get('types') or []) or 'nothing'}"
    if why:
        log(io, {"event": "headless-report-refused", "reporter": str(name or "")[:40], "user": user,
                 "cwd": str(cwd)[:200], "type": str(typ or "")[:40], "why": why})
        return {"ok": False, "why": why}
    return {"ok": True, "agent": e["agent"], "reporter": name}
