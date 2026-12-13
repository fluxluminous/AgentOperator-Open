"""Loop timers (the owner, Dec 6): the ledger of how long his open loops really take him.

The owner: [the owner's words, omitted]


And: [the owner's words, omitted]


The page (voice/web/looptimer.js) times each visit to a loop's agent: started when he picks the
loop in the open loops list or Lightning round takes him to it, paused while the app is in the
background, stopped when the loop closes, he answers it, or he leaves. It posts one visit here:

    POST /api/loops/time {agent, machine, loop_id, ref, kind, estimate_min, title, start, end,
                          active_s, reason, source}      start and end: epoch ms

This appends one line to loop-times.jsonl in the fleet folder (mode 600): start, end (local ISO),
day, agent, machine, loop id, kind, estimate, actual minutes, active seconds, the loop's title,
reason and source. Never message text. Title, kind and estimate come from the fleet's loop feed
cached here (loopfeed.py) when it knows the loop, else from the page. fleet/looptimes.py reads the
file (`fleet.py loop-times`, the loop_times tool, the timesheet's `--day D --all --json`).

Logged (bridge.log): each visit (agent, loop id, kind, seconds, reason; no title).
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
from datetime import datetime

from fastapi import APIRouter, Request
from pydantic import BaseModel, Field

from .loopfeed import fleet_dir

log = logging.getLogger("fleetvoice.looptimes")

FILE = "loop-times.jsonl"
KINDS = ("answer", "conversation")
REASONS = ("closed", "answered", "left", "reload", "lost", "replaced", "stopped")
MIN_ACTIVE_S = 3       # a glance shorter than this is not a visit
MAX_ACTIVE_S = 6 * 3600
_LOCK = threading.Lock()


def path():
    return fleet_dir() / FILE


def _iso(ms: float) -> str:
    return datetime.fromtimestamp(ms / 1000).astimezone().isoformat(timespec="seconds")


def from_feed(feed_res: dict | None, ref: str) -> dict:
    """The fleet loop feed's row for this loop (its `all` list), or {}."""
    if not ref or not isinstance(feed_res, dict):
        return {}
    for it in (feed_res.get("all") or []) + (feed_res.get("items") or []):
        if isinstance(it, dict) and it.get("ref") == ref:
            return it
    return {}


def entry(body: dict, known: dict | None = None) -> dict | None:
    """The ledger line for one visit, or None when it is not one (too short, bad times)."""
    known = known or {}
    try:
        start, end = float(body.get("start")), float(body.get("end"))
        active = float(body.get("active_s"))
    except (TypeError, ValueError):
        return None
    if not (end >= start > 0) or active < MIN_ACTIVE_S:
        return None
    active = min(active, MAX_ACTIVE_S, (end - start) / 1000 + 1)
    kind = str(known.get("loop_kind") or body.get("kind") or "").lower()
    est = known.get("estimate_min") if known.get("estimate_min") is not None else body.get("estimate_min")
    try:
        est = int(est) if est is not None and int(est) > 0 else None
    except (TypeError, ValueError):
        est = None
    reason = str(body.get("reason") or "")
    start_iso = _iso(start)
    return {"v": 1, "start": start_iso, "end": _iso(end), "day": start_iso[:10],
            "agent": str(known.get("agent") or body.get("agent") or "")[:80],
            "machine": str(known.get("machine") or body.get("machine") or "")[:60],
            "loop_id": str(body.get("loop_id") or "")[:12], "ref": str(body.get("ref") or "")[:200],
            "kind": kind if kind in KINDS else "", "estimate_min": est,
            "actual_min": round(active / 60, 1), "active_s": int(round(active)),
            "title": " ".join(str(known.get("title") or body.get("title") or "").split())[:200],
            "reason": reason if reason in REASONS else "stopped",
            "source": "round" if body.get("source") == "round" else "list"}


def append(line: dict, p=None) -> None:
    """One line appended, the file kept at mode 600."""
    p = p or path()
    p.parent.mkdir(parents=True, exist_ok=True)
    with _LOCK:
        fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        try:
            os.fchmod(fd, 0o600)
            os.write(fd, (json.dumps(line, separators=(",", ":")) + "\n").encode())
        finally:
            os.close(fd)


router = APIRouter()


class TimeReq(BaseModel):
    agent: str = Field(max_length=80)
    machine: str = Field(default="", max_length=60)
    loop_id: str = Field(max_length=12)
    ref: str = Field(default="", max_length=200)
    kind: str = Field(default="", max_length=20)
    estimate_min: int | None = None
    title: str = Field(default="", max_length=300)
    start: float
    end: float
    active_s: float
    reason: str = Field(default="", max_length=20)
    source: str = Field(default="list", max_length=10)


@router.post("/api/loops/time")
async def post_time(request: Request, body: TimeReq):
    if not re.fullmatch(r"L-\d{1,6}", body.loop_id):
        return {"ok": False, "error": "loop_id"}
    feed = getattr(request.app.state, "loopfeed", None)
    known = from_feed(getattr(feed, "res", None), body.ref)
    line = entry(body.model_dump(), known)
    if line is None:
        log.info("loop-time skipped: %s", json.dumps({"agent": body.agent, "id": body.loop_id,
                                                       "s": round(body.active_s), "reason": body.reason}))
        return {"ok": True, "kept": False}
    append(line)
    log.info("loop-time: %s", json.dumps({"agent": line["agent"], "id": line["loop_id"],
                                           "kind": line["kind"], "s": line["active_s"],
                                           "est": line["estimate_min"], "reason": line["reason"],
                                           "source": line["source"]}))
    return {"ok": True, "kept": True, "actual_min": line["actual_min"]}
