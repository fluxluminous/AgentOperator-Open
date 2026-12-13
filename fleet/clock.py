"""clock: the fleet clock. One small store of timed entries per Mac and a tick that fires them
exactly once (GTD pass 3, Dec 8, 2026; the base for every timed thing in the fleet: the weekly
review, Chase after, and later deferrals with a time of day, check-backs, gates, scheduled
conversations).

Never a timer of its own and never a `claude` start: the tick is run by the process that is already
always running on every Mac (the fleet dashboard's 60 s heartbeat under launchd, `fleet.py clock
tick` by hand). The clock is injected (`now`, epoch seconds): no function here reads the wall clock
unless the caller passes none.

Store: <fleet dir>/clock.json, {"v": 1, "entries": {id: entry}, "groups": {group: last fire epoch}},
read and written under <fleet dir>/clock.lock (fcntl). Entry:
  {"id": "K-<8 hex>", "kind": str, "at": epoch (absolute), "at_local": ISO local time with its UTC
   offset, "zone": the local zone's name, "target": {"agent", "machine", "session", "loop"} (any),
   "payload": {...}, "created_by": str, "created": epoch, "key": dedupe key ("" none),
   "state": "pending" | "firing" | "fired" | "missed" | "cancelled", "fired_at", "result": {...},
   "repeat": None | {"weekly": {"weekday": 0-6, "time": "HH:MM"}} | {"every_s": seconds},
   "due", "due_local": the occurrence's own time (lateness counts from it; a wait or retry moves
   only "at"), "why": the last wait or retry reason (logged only when it changes)}
Kinds register a handler: register(kind, handler, late_s=None, group="", spacing_s=0,
on_missed=None). handler(entry, now) -> {"status": "done" | "skip" | "retry", "at": next try
(retry), "why": str, ...}. late_s (seconds, or a function of the entry; None: always fire late):
an entry found more than late_s after its time is "missed" instead (on_missed(entry, now) is
called). group/spacing_s (seconds or a function of now): at most one fire per group per spacing.
Exactly once: an entry is marked "firing" and saved before its handler runs (outside the lock, so a
handler may add entries); a crash leaves it "firing" and the next tick closes it as interrupted,
never fires it again. A recurring entry moves to its next occurrence after each fire or miss.
"""

from __future__ import annotations

import fcntl
import json
import os
import re
import tempfile
import time
import uuid
from datetime import datetime, timedelta
from pathlib import Path

FILE = "clock.json"
STATES = ("pending", "firing", "fired", "missed", "cancelled")
KEEP_S = 60 * 86400          # finished entries kept this long (their keys still deduplicate)
FIRING_STALE_S = 600         # a "firing" entry older than this was interrupted
MAX_PER_TICK = 20


class Kind:
    def __init__(self, name, handler, late_s=None, group="", spacing_s=0, on_missed=None,
                 ready=None):
        self.name, self.handler, self.late_s = name, handler, late_s
        self.group, self.spacing_s, self.on_missed, self.ready = group, spacing_s, on_missed, ready


KINDS: dict = {}


def register(kind: str, handler, late_s=None, group: str = "", spacing_s=0, on_missed=None,
             ready=None) -> Kind:
    """Register (or replace) a kind's handler. See the module docstring."""
    KINDS[kind] = Kind(kind, handler, late_s, group, spacing_s, on_missed, ready)
    return KINDS[kind]


def _local_iso(at: float) -> tuple:
    d = datetime.fromtimestamp(at).astimezone()
    return d.isoformat(timespec="seconds"), d.tzname() or ""


def _lock(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    f = open(path.with_suffix(".lock"), "w")
    fcntl.flock(f, fcntl.LOCK_EX)
    return f


def load(path: Path) -> dict:
    try:
        d = json.loads(Path(path).read_text())
    except (OSError, ValueError):
        d = {}
    d = d if isinstance(d, dict) else {}
    d.setdefault("v", 1)
    if not isinstance(d.get("entries"), dict):
        d["entries"] = {}
    if not isinstance(d.get("groups"), dict):
        d["groups"] = {}
    return d


def save(path: Path, doc: dict) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=path.name + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "w") as f:
            f.write(json.dumps(doc, indent=1) + "\n")
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def next_weekly(after: float, weekday: int, hhmm: str) -> float:
    """The first local weekday at HH:MM strictly after `after` (epoch), as epoch."""
    m = re.match(r"^(\d{1,2}):(\d{2})$", str(hhmm or "").strip())
    h, mi = (int(m.group(1)), int(m.group(2))) if m else (0, 0)
    d = datetime.fromtimestamp(after)
    cand = d.replace(hour=h, minute=mi, second=0, microsecond=0) + timedelta(days=(weekday - d.weekday()) % 7)
    if cand.timestamp() <= after:
        cand += timedelta(days=7)
    return cand.timestamp()


def next_occurrence(entry: dict, after: float) -> float:
    rep = entry.get("repeat") or {}
    if isinstance(rep.get("weekly"), dict):
        w = rep["weekly"]
        return next_weekly(after, int(w.get("weekday", 0)), str(w.get("time") or "00:00"))
    every = float(rep.get("every_s") or 0)
    if every > 0:
        nxt = float(entry.get("due") or entry.get("at") or after) + every
        return nxt if nxt > after else after + every
    return 0.0


def _stamp(entry: dict, at: float, due: bool = False) -> None:
    """Set the next try. due: also the occurrence's own time ("due"), from which lateness counts
    (a wait or retry moves only "at")."""
    entry["at"] = float(at)
    entry["at_local"], entry["zone"] = _local_iso(at)
    if due or "due" not in entry:
        entry["due"] = float(at)
        entry["due_local"] = entry["at_local"]


def _new(kind, at, target, payload, created_by, key, repeat, now) -> dict:
    e = {"id": "K-" + uuid.uuid4().hex[:8], "kind": str(kind), "target": dict(target or {}),
         "payload": dict(payload or {}), "created_by": str(created_by or ""), "created": float(now),
         "key": str(key or ""), "state": "pending", "repeat": repeat or None}
    _stamp(e, at, due=True)
    return e


def add(path: Path, kind: str, at: float, target: dict = None, payload: dict = None,
        created_by: str = "", key: str = "", repeat: dict = None, now: float = None,
        log=None) -> tuple:
    """(entry, created). With a key, an entry with the same key in any state is returned instead
    (created False): a key fires once, ever (within KEEP_S)."""
    now = time.time() if now is None else now
    with _lock(Path(path)):
        doc = load(path)
        if key:
            for e in doc["entries"].values():
                if e.get("key") == key:
                    return e, False
        e = _new(kind, at, target, payload, created_by, key, repeat, now)
        doc["entries"][e["id"]] = e
        save(path, doc)
    if log:
        log({"event": "clock-add", "id": e["id"], "kind": kind, "at": e["at_local"], "key": key,
             "by": created_by})
    return e, True


def cancel(path: Path, entry_id: str = "", key: str = "", by: str = "", now: float = None,
           log=None) -> list:
    """Cancel pending entries by id or key. Returns the ids cancelled."""
    now = time.time() if now is None else now
    out = []
    with _lock(Path(path)):
        doc = load(path)
        for e in doc["entries"].values():
            if e.get("state") != "pending":
                continue
            if (entry_id and e["id"] == entry_id) or (key and e.get("key") == key):
                e.update(state="cancelled", result={"by": by, "at": now})
                out.append(e["id"])
        if out:
            save(path, doc)
    for i in out:
        if log:
            log({"event": "clock-cancel", "id": i, "by": by})
    return out


def move_once(path: Path, entry_id: str, at: float, info: dict = None, now: float = None,
              log=None) -> dict:
    """Move a pending entry's current occurrence to at. A recurring entry keeps its repeat: the
    occurrence after this one is at its usual time again (usual_due, read by _finish). Returns
    the entry as moved, or {} when there is no such pending entry."""
    now = time.time() if now is None else now
    with _lock(Path(path)):
        doc = load(path)
        e = doc["entries"].get(entry_id)
        if not e or e.get("state") != "pending":
            return {}
        usual = float(e.get("usual_due") or e.get("due") or e["at"])
        from_local = e.get("due_local") or e.get("at_local")
        _stamp(e, at, due=True)
        if e.get("repeat"):
            e["usual_due"] = usual
        e["moved_once"] = dict(info or {}, from_local=from_local, to_local=e["at_local"], at=float(now))
        e.pop("why", None)
        save(path, doc)
    if log:
        log({"event": "clock-move-once", "id": entry_id, "from": from_local, "to": e["at_local"]})
    return dict(e)


def entries(path: Path, state: str = "", kind: str = "") -> list:
    doc = load(path)
    return sorted((e for e in doc["entries"].values() if (not state or e.get("state") == state)
                   and (not kind or e.get("kind") == kind)), key=lambda e: float(e.get("at") or 0))


def _val(v, arg):
    return v(arg) if callable(v) else v


def _finish(e: dict, state: str, now: float, result: dict) -> None:
    """Close one occurrence: a recurring entry moves on to its next one (pending again)."""
    if e.get("repeat"):
        # A moved occurrence (move_once) counts on from its usual time, so moving it earlier the
        # same day never fires it twice; the recurring time itself never changed.
        nxt = next_occurrence(e, max(now, float(e.pop("usual_due", 0) or 0)))
        e["last"] = {"state": state, "at": now, "occurrence": e.get("at_local"),
                     "result": result}
        e["state"] = "pending"
        e.pop("why", None)
        _stamp(e, nxt, due=True)
    else:
        e.update(state=state, fired_at=now, result=result)


def tick(path: Path, now: float = None, log=None, dry_run: bool = False, kinds: dict = None) -> list:
    """Fire the due entries (at most one per group per spacing, at most MAX_PER_TICK). Returns
    the decisions, one dict each (also passed to log)."""
    now = time.time() if now is None else now
    kinds = KINDS if kinds is None else kinds
    log = log or (lambda row: None)
    decisions, fire = [], []

    def note(row):
        decisions.append(row)
        log(row)
    with _lock(Path(path)):
        doc = load(path)
        changed = False
        for e in list(doc["entries"].values()):
            st = e.get("state")
            if st == "firing" and now - float(e.get("fired_at") or 0) > FIRING_STALE_S:
                if not dry_run:
                    _finish(e, "fired", now, {"status": "interrupted"})
                    changed = True
                note({"event": "clock-interrupted", "id": e["id"], "kind": e.get("kind")})
            elif st in ("fired", "missed", "cancelled") and now - float(e.get("fired_at") or e.get("created") or 0) > KEEP_S:
                if not dry_run:
                    doc["entries"].pop(e["id"], None)
                    changed = True
        used = set()
        due = sorted((e for e in doc["entries"].values() if e.get("state") == "pending"
                      and float(e.get("at") or 0) <= now), key=lambda e: float(e["at"]))
        for e in due:
            k = kinds.get(e.get("kind"))
            if k is None:
                continue  # a kind this code does not know (newer code wrote it): left for it
            late = _val(k.late_s, e)
            due_at = float(e.get("due") or e["at"])
            if late is not None and now - due_at > float(late):
                note({"event": "clock-missed", "id": e["id"], "kind": e["kind"],
                      "due": e.get("due_local") or e.get("at_local"), "late_s": round(now - due_at)})
                if not dry_run:
                    snap = dict(e)
                    _finish(e, "missed", now, {"status": "missed"})
                    changed = True
                    if k.on_missed:
                        fire.append(("missed", k, snap))
                continue
            if k.group:
                gap = float(_val(k.spacing_s, now) or 0)
                if k.group in used or now - float(doc["groups"].get(k.group) or 0) < gap:
                    continue
            why = ""
            if k.ready is not None:
                try:
                    why = str(k.ready(e, now) or "")
                except Exception as ex:  # noqa: BLE001
                    why = f"ready check failed: {ex!r}"[:200]
            if why:  # not now (its session is not running, the load is high): a minute on
                if why != e.get("why"):
                    note({"event": "clock-wait", "id": e["id"], "kind": e["kind"], "why": why})
                if not dry_run:
                    e["why"] = why
                    _stamp(e, now + 60)
                    changed = True
                continue
            if len(fire) >= MAX_PER_TICK:
                break
            note({"event": "clock-would-fire" if dry_run else "clock-fire", "id": e["id"],
                  "kind": e["kind"], "at": e.get("at_local"), "target": e.get("target")})
            if dry_run:
                if k.group:
                    used.add(k.group)
                continue
            e.update(state="firing", fired_at=now)
            changed = True
            fire.append(("fire", k, e))
            if k.group:
                used.add(k.group)
                e["group_prev"] = doc["groups"].get(k.group)
                doc["groups"][k.group] = now
        if changed:
            save(path, doc)
    results = []
    for what, k, e in fire:
        if what == "missed":
            try:
                k.on_missed(e, now)
            except Exception as ex:  # noqa: BLE001
                note({"event": "clock-missed-failed", "id": e["id"], "why": repr(ex)[:200]})
            continue
        try:
            r = k.handler(e, now) or {}
        except Exception as ex:  # noqa: BLE001  one handler never stops the clock
            r = {"status": "done", "error": repr(ex)[:200]}
        results.append((e["id"], r if isinstance(r, dict) else {"status": "done"}))
    if results:
        with _lock(Path(path)):
            doc = load(path)
            for eid, r in results:
                e = doc["entries"].get(eid)
                if e is None:
                    continue
                st = r.get("status") or "done"
                if st == "retry":
                    why = str(r.get("why") or "")
                    if why != e.get("why"):
                        note({"event": "clock-retry", "id": eid, "kind": e["kind"], "why": why})
                    e["state"], e["why"] = "pending", why
                    e.pop("fired_at", None)
                    _stamp(e, float(r.get("at") or now + 60))
                    g = kinds.get(e["kind"])
                    if g is not None and g.group and doc["groups"].get(g.group) == now:
                        if e.get("group_prev"):  # a retry did not use the group's turn
                            doc["groups"][g.group] = e["group_prev"]
                        else:
                            doc["groups"].pop(g.group, None)
                    e.pop("group_prev", None)
                else:
                    e.pop("group_prev", None)
                    res = {k2: v for k2, v in r.items() if k2 != "at"}
                    _finish(e, "fired", now, res)
                    note({"event": "clock-done", "id": eid, "kind": e["kind"], "status": st,
                          **({"why": str(r["why"])[:200]} if r.get("why") else {})})
            save(path, doc)
    return decisions
