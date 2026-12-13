"""Time estimates, caught as agents' replies end (the owner, Dec 10, 2026).

The owner: [the owner's words, omitted]



Every finished reply the bridge sees (SessionManager.taps, the turn_end event: the text that reaches
him, quiet or not) is read by fleet/estimates.py (plain code: patterns and parsing, no model): its
time estimates of future work go into estimates.jsonl in this Mac's fleet folder (mode 600), and a
reply of the same agent that reports something finished closes the matching open estimate (the
actual finish). The reply he hears is never changed. The fleet's clock (fleet.py, estimates-check)
does the rest: asks the agent about estimates past their time, keeps the record, feeds it back.

The work runs on one worker thread, never on the event loop; a full queue drops the reply (logged).
Off with env FLEETVOICE_ESTIMATES=off or "estimates_detect": "off" in fleet/config.json.

GET /api/estimates/summary: {"line", "spoken", "open", "overdue"} for the app (read only).

Logged (bridge.log, "estimates-scan"): per reply, the session, agent, characters, what was found
and closed (ids, confidence, kind), or why it was skipped; never the words.
"""

from __future__ import annotations

import importlib.util
import json
import logging
import os
import queue
import sys
import threading
import time
from pathlib import Path

from fastapi import APIRouter

from .loopfeed import fleet_dir

log = logging.getLogger("fleetvoice.estimates")

FLEET_SRC = Path(__file__).resolve().parents[3] / "fleet"
QUEUE_MAX = 500
SEEN_MAX = 400


def mod():
    """fleet/estimates.py (pure but for its ledger file), loaded once."""
    key = "ao_fleet_estimates"
    if key not in sys.modules:
        spec = importlib.util.spec_from_file_location(key, FLEET_SRC / "estimates.py")
        m = importlib.util.module_from_spec(spec)
        sys.modules[key] = m
        spec.loader.exec_module(m)
    return sys.modules[key]


def path() -> Path:
    return fleet_dir() / "estimates.jsonl"


def enabled() -> bool:
    if str(os.environ.get("FLEETVOICE_ESTIMATES", "")).strip().lower() in ("off", "0", "false", "no"):
        return False
    try:
        cfg = json.loads((FLEET_SRC / "config.json").read_text())
    except (OSError, ValueError):
        cfg = {}
    v = cfg.get("estimates_detect", "on") if isinstance(cfg, dict) else "on"
    return str(v).strip().lower() not in ("off", "0", "false", "no")


class Tracker:
    """A SessionManager.taps entry. who(sid) -> (agent name, machine); owner() -> his name."""

    estimates_tap = True

    def __init__(self, who, owner=lambda: "", clock=time.time, ledger=None, sync: bool = False):
        self.who, self.owner, self.clock = who, owner, clock
        self.ledger = ledger
        self.sync = sync  # tests: handle in the caller's thread
        self.q: queue.Queue = queue.Queue(maxsize=QUEUE_MAX)
        self.seen: list = []
        self._thread = None
        self._lock = threading.Lock()

    def __call__(self, sid: str, ev: dict) -> None:
        if ev.get("type") != "turn_end":
            return
        text = str(ev.get("text") or "")
        if not text.strip():
            return
        key = (sid, str(ev.get("turn_id") or ""), hash(text))
        with self._lock:
            if key in self.seen:  # the same reply ended twice (a second follower)
                return
            self.seen.append(key)
            del self.seen[:-SEEN_MAX]
        job = (sid, str(ev.get("turn_id") or ""), text, bool(ev.get("quiet")), self.clock())
        if self.sync:
            self.handle(*job)
            return
        try:
            self.q.put_nowait(job)
        except queue.Full:
            log.warning("estimates-scan: %s", json.dumps({"sid": sid[:8], "skipped": "queue full"}))
            return
        self._start()

    def _start(self) -> None:
        if self._thread is None or not self._thread.is_alive():
            self._thread = threading.Thread(target=self._run, name="estimates", daemon=True)
            self._thread.start()

    def _run(self) -> None:
        while True:
            try:
                job = self.q.get(timeout=60)
            except queue.Empty:
                return  # idle: the next reply starts it again
            try:
                self.handle(*job)
            except Exception as e:  # noqa: BLE001  a bad reply never stops the tracker
                log.warning("estimates-scan failed: %r", e)

    def handle(self, sid: str, turn: str, text: str, quiet: bool, now: float) -> list:
        info = {"sid": sid[:8], "turn": turn[:12], "chars": len(text)}
        if not enabled():
            log.info("estimates-scan: %s", json.dumps(dict(info, skipped="off")))
            return []
        try:
            agent, machine = self.who(sid)
        except Exception:  # noqa: BLE001
            agent, machine = "", ""
        if not agent:
            log.info("estimates-scan: %s", json.dumps(dict(info, skipped="no agent name")))
            return []
        E = mod()
        p = self.ledger or path()
        try:
            owner = self.owner() or ""
        except Exception:  # noqa: BLE001
            owner = ""
        new = E.scan(E.read(p), text, now, agent, machine or "", sid, turn, owner, "reply",
                     "owner", quiet)
        written = E.add(p, new) if new else []
        found = [{"id": r["id"], "conf": r.get("confidence"), "kind": r.get("kind"),
                  "cal": bool(r.get("calibrated"))} for r in written if r.get("type") == "estimate"]
        closed = [{"id": r["id"], "how": r.get("how")} for r in written if r.get("type") == "done"]
        log.info("estimates-scan: %s", json.dumps(dict(info, agent=agent, found=found, closed=closed,
                                                       note=any(r.get("type") == "note" for r in written))))
        return written


def tap(mgr, owner=lambda: ""):
    """The tracker for this manager: agent and machine from its roster rows."""
    def who(sid: str):
        row = next((r for r in getattr(mgr, "_last_rows", None) or [] if r.get("session_id") == sid), None)
        meta = (getattr(mgr, "meta", None) or {}).get(sid) or {}
        name = (row or {}).get("name") or meta.get("name") or ""
        machine = (row or {}).get("machine") or getattr(mgr, "machine", "") or ""
        return str(name), str(machine)
    return Tracker(who, owner)


router = APIRouter()


@router.get("/api/estimates/summary")
async def summary(days: float = 7):
    E = mod()
    rows = E.read(path())
    now = time.time()
    state = E.fold(rows)
    out = {"line": E.status_line(rows, now), "spoken": E.summary_words(rows, now, max(1.0, min(days, 60))),
           "open": sum(1 for e in state.values() if e.get("status") == "open"),
           "overdue": len(E.overdue(state, now))}
    log.info("estimates-summary: %s", json.dumps({"open": out["open"], "overdue": out["overdue"]}))
    return out
