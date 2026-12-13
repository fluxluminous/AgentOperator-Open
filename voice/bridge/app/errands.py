"""Errands runs (L-254, Dec 12, 2026): while one is on, his errands loops fit where he is.

The owner, Dec 10, 2026, about 3:00 PM: [the owner's words, omitted]

About 3:20 PM: [the owner's words, omitted]


And: [the owner's words, omitted] He did not ask for a prompt on leaving: none here.

A run is one record in errands.json (the bridge's config folder): {on, started, by, how, ended, end_why}.
  - started by his voice command ("Hey Command, errands", commands.js), or by an agent's fleet tool
    errands_start when he tells it he is heading out (fleet/errandstools.py), POST /api/errands {on: true}.
  - ended by errands_end or "Hey Command, errands off" (POST /api/errands {on: false}), by his phone's
    arrival at a saved place named shop or home (places.py post_event, arrived() below), or MAX_S after it
    started (checked whenever where he is is read: is_on()).
While it is on, herenow.py puts errands in his contexts (voice, screen and errands; driving: voice and
errands), so loops tagged `Context: errands` are no longer held out of his round and number, and the
round's prepare message says he is out running errands.
On every start and end the to-do agent (the fleet's todo_agent) gets one fleet message with where he is
and the time (`fleet.py errands-note`, detached), so it can read him the run or do the wrap-up.
Logged: errands-start, errands-end (bridge.log), with who and why, never a place's coordinates.
"""

from __future__ import annotations

import json
import logging
import subprocess
import sys
import threading
import time
from pathlib import Path

log = logging.getLogger("fleetvoice.errands")

FILE = "errands.json"
MAX_S = 6 * 3600            # a run left on ends by itself after this long (his phone may never report home)
END_PLACES = ("shop", "home")  # arriving at a saved place with one of these names ends the run
FLEET_SRC = Path(__file__).resolve().parents[3] / "fleet"
_LOCK = threading.Lock()


def _fold(v) -> str:
    return " ".join(str(v or "").split()).casefold()


class ErrandsStore:
    """errands.json: the run now. clock: time.time (tests pass their own)."""

    def __init__(self, path: Path | None, clock=time.time):
        self.path, self.clock = path, clock

    def read(self) -> dict:
        try:
            d = json.loads(Path(self.path).read_text()) if self.path else {}
        except (OSError, ValueError):
            d = {}
        return d if isinstance(d, dict) else {}

    def _write(self, d: dict) -> None:
        if not self.path:
            return
        p = Path(self.path)
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_suffix(".tmp")
        tmp.write_text(json.dumps(d))
        tmp.replace(p)

    def state(self) -> tuple[dict, dict | None]:
        """(the run now, the end it just reached by its cap or None)."""
        with _LOCK:
            d = self.read()
            if d.get("on") and self.clock() - float(d.get("started") or 0) >= MAX_S:
                d = dict(d, on=False, ended=float(d.get("started") or 0) + MAX_S, end_why="cap", end_by="fleet")
                self._write(d)
                return d, d
            return d, None

    def start(self, by: str, how: str) -> tuple[bool, dict]:
        """(started now, the run). A run already on is kept as it is (started once)."""
        with _LOCK:
            d = self.read()
            if d.get("on") and self.clock() - float(d.get("started") or 0) < MAX_S:
                return False, d
            d = {"on": True, "started": self.clock(), "by": str(by or "")[:80], "how": str(how or "")[:20]}
            self._write(d)
            return True, d

    def end(self, by: str, why: str) -> tuple[bool, dict]:
        """(ended now, the run). Nothing on: nothing changes."""
        with _LOCK:
            d = self.read()
            if not d.get("on"):
                return False, d
            d = dict(d, on=False, ended=self.clock(), end_by=str(by or "")[:80], end_why=str(why or "")[:80])
            self._write(d)
            return True, d


def store_for(app) -> ErrandsStore:
    s = getattr(app.state, "errands", None)
    if s is None:
        s = app.state.errands = ErrandsStore(Path(app.state.mgr.config_dir) / FILE)
    return s


def view(d: dict, now: float | None = None) -> dict:
    """What a page or an agent gets: on, since (epoch), by, how; or the last end."""
    now = time.time() if now is None else now
    if d.get("on"):
        return {"ok": True, "on": True, "started": d.get("started"), "by": d.get("by") or "", "how": d.get("how") or "",
                "ends_at": float(d.get("started") or now) + MAX_S, "max_hours": MAX_S / 3600}
    return {"ok": True, "on": False, **({"ended": d.get("ended"), "end_why": d.get("end_why") or "",
                                         "end_by": d.get("end_by") or ""} if d.get("ended") else {})}


def notify_owner(event: str, d: dict) -> bool:
    """`fleet.py errands-note start|end` detached at low priority: the to-do agent hears where he is and
    the time. Never raises; tests replace it (conftest)."""
    who = (d.get("end_by") if event == "end" else d.get("by")) or ""
    args = ["nice", "-n", "10", sys.executable, str(FLEET_SRC / "fleet.py"), "errands-note", event,
            "--by", str(who)[:80],
            "--how", str(d.get("how") or "")[:20], "--started", str(d.get("started") or "")]
    if event == "end":
        args += ["--why", str(d.get("end_why") or "")[:80], "--at", str(d.get("ended") or "")]
    try:
        subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         start_new_session=True)
    except OSError as e:
        log.info("errands-note not started: %r", e)
        return False
    return True


def _changed(event: str, d: dict) -> None:
    row = {k: d.get(k) for k in (("by", "how", "started") if event == "start" else ("end_by", "end_why", "ended"))}
    log.info("errands-%s: %s", event, json.dumps(row))
    try:
        from .loopfeed import gate_log
        gate_log({"event": f"errands-{event}", **row})
    except Exception:  # noqa: BLE001
        pass
    notify_owner(event, d)


def is_on(app) -> bool:
    """An errands run is on now (ended by its cap here when due: the to-do agent is told)."""
    d, capped = store_for(app).state()
    if capped:
        _changed("end", capped)
    return bool(d.get("on"))


def set_on(app, on: bool, by: str, how: str) -> dict:
    s = store_for(app)
    s.state()  # a run past its cap ends first
    if on:
        changed, d = s.start(by, how)
        if changed:
            _changed("start", d)
    else:
        changed, d = s.end(by, "ended by " + (how or "request"))
        if changed:
            _changed("end", d)
    return dict(view(d), changed=changed)


def arrived(app, place: str) -> bool:
    """His phone arrived at a saved place: one named shop or home ends a run that is on (his words: [the owner's words, omitted]
    ; [the owner's words, omitted])."""
    if _fold(place) not in END_PLACES:
        return False
    changed, d = store_for(app).end("phone", f"arrived at {_fold(place)}")
    if changed:
        _changed("end", d)
    return changed


try:
    from fastapi import APIRouter, Request
    from pydantic import BaseModel, Field
except ImportError:  # pragma: no cover
    router = None
else:
    router = APIRouter()

    class ErrandsReq(BaseModel):
        on: bool
        by: str = Field(default="", max_length=80)
        how: str = Field(default="", max_length=20)   # voice, tool, button

    @router.get("/api/errands")
    async def get_errands(request: Request):
        is_on(request.app)
        return view(store_for(request.app).read())

    @router.post("/api/errands")
    async def post_errands(request: Request, body: ErrandsReq):
        """Start ({on: true}) or end ({on: false}) his errands run. by: who (an agent's name, "voice
        command"); how: voice, tool or button."""
        return set_on(request.app, body.on, body.by or body.how or "?", body.how or "request")
