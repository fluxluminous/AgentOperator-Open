"""Restart or start a session again from the app (no terminal needed).

  GET    /api/sessions/{id}/restart   what a restart would do (kind, can, why, running)
  POST   /api/sessions/{id}/restart   {mode: now | when_idle | interrupt}
  DELETE /api/sessions/{id}/restart   stop waiting for "when it finishes its turn"

The work is fleet's (fleet/restart.py through `fleet.py restart`): the CLI's own /exit when
the box is empty and no turn runs, then the same launch line resuming the same conversation,
refused while any process is still on that conversation. For a session on another Mac the
same command runs there over ssh, like every other remote call.

Rules here: a paired device only; never automatic (only these requests start one, and
"when_idle" is the owner's explicit choice, cancellable, given up after 2 hours); every request is
logged to the fleet approvals log; rate limited with the other pane actions.
"""

from __future__ import annotations

import asyncio
import json
import logging
import shlex
import sys
import time
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from . import panesend as ps
from . import procs
from . import paneprompts as ppm
from . import remote as remote_mod
from .paneprompts import Refused

log = logging.getLogger("fleetvoice.restarts")

FLEET_PY = Path(__file__).resolve().parents[3] / "fleet" / "fleet.py"
REMOTE_FLEET = "~/code/AgentOperator/fleet/fleet.py"
RESTART_TIMEOUT = 180.0     # exit + relaunch + the CLI reporting in, on a slow Mac
IDLE_WAIT_MAX = 2 * 3600.0  # "when it finishes its turn" is given up after this
IDLE_POLL = 3.0
MODES = ("now", "when_idle", "interrupt")


async def _run_fleet(args: list[str], timeout: float, target: str | None = None) -> dict:
    """fleet.py <args> on this Mac, or on another over ssh; its JSON answer."""
    if target:
        rc, out = await remote_mod.ssh(target, f"python3 {remote_fleet(target)} " + " ".join(shlex.quote(a) for a in args),
                                       timeout=timeout, deadline=timeout + 300)  # never cut a restart midway
        if rc in (255, 124):  # ssh itself failed, or timed out
            return {"state": "error", "why": "could not reach that Mac"}
    else:
        p = await asyncio.create_subprocess_exec(sys.executable, str(FLEET_PY), *args,
                                                 stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        try:
            raw, _ = await procs.communicate(p, timeout)  # killed and reaped on a timeout or cancel
        except asyncio.TimeoutError:
            return {"state": "error", "why": "the restart took too long"}
        out = (raw or b"").decode(errors="replace")
    try:
        d = json.loads(out.strip().splitlines()[-1])
        return d if isinstance(d, dict) else {"state": "error", "why": "bad answer from fleet"}
    except (ValueError, IndexError):
        return {"state": "error", "why": "that Mac's Agent Operator is too old to restart sessions" if target
                else "fleet gave no answer"}


run_fleet = _run_fleet  # tests replace this name; the real one never runs in a test


def remote_fleet(target: str, hosts_path: Path | None = None) -> str:
    """Where fleet.py lives on the Mac reached as `target`: hosts.json may say ({"fleet":
    path}, as fleet.py's own remote calls honour), else the usual checkout."""
    try:
        hosts = json.loads(Path(hosts_path or remote_mod.HOSTS).read_text())
    except (OSError, ValueError):
        hosts = {}
    for e in (hosts.values() if isinstance(hosts, dict) else []):
        if isinstance(e, dict) and e.get("ssh") == target and e.get("fleet"):
            p = str(e["fleet"])
            if all(c.isalnum() or c in "_~./ -" for c in p):
                return shlex.quote(p) if not p.startswith("~/") else "~/" + shlex.quote(p[2:])
    return REMOTE_FLEET


def _where(m, sid: str) -> tuple[str, str | None, str]:
    """(session id, ssh target or None for this Mac, machine name). The Mac that runs it: a
    live session from the roster, else a stopped persona from that Mac's own registry (each
    Mac keeps its launch records, so the restart must be read there)."""
    sid = m.resolve(sid)
    info = m.remote_index.get(sid)
    if info:
        return sid, info["target"], info["machine"]
    for machine, d in sorted((getattr(m, "remote_cache", None) or {}).items()):
        if machine != m.machine and isinstance(d, dict) and d.get("ok") and d.get("target") and any(
                p.get("session_id") == sid for p in d.get("personas") or []):
            return sid, d["target"], machine
    return sid, None, m.machine


def _name(m, sid: str, plan: dict | None = None) -> str:
    return ppm._row_name(m, sid) or (plan or {}).get("name") or sid[:8]


SAY = {  # plain words for the page, by fleet's answer
    "busy": "It is in the middle of a turn.",
    "not_ready": "Its terminal is not ready.",
    "exit_failed": "It did not exit, so nothing was restarted.",
    "held": "Not restarted: it has background work running. Left as it was.",
    "refused": "Not started: the conversation is still running somewhere.",
    "unsupported": "This session was not started by Agent Operator. Restart it where it was started.",
    "unconfirmed": "Started, but it has not reported in yet.",
    "failed": "Could not start it.",
    "error": "Could not restart it.",
}


class Restarts:
    """Restarts in flight and waiting, one per session at most."""

    def __init__(self, mgr, run=None):
        self.m = mgr
        self.run = run or (lambda *a, **kw: run_fleet(*a, **kw))
        self.waiting: dict[str, asyncio.Task] = {}
        self.running: set[str] = set()

    def _emit(self, sid: str, state: str, **extra) -> None:
        ev = {"type": "restart", "session_id": sid, "state": state, **extra}
        self.m.broadcast(sid, ev)
        self.m.broadcast_all({"type": "roster_changed", "reason": "restart"})

    async def plan(self, sid: str) -> dict:
        sid, target, machine = _where(self.m, sid)
        p = await self.run(["restart", sid, "--plan"], 30, target)
        if "can" not in p:
            p = {"can": False, "kind": None, "why": p.get("why") or SAY["error"], "running": None}
        return {**p, "session_id": sid, "machine": machine, "name": _name(self.m, sid, p),
                "waiting": sid in self.waiting}

    async def now(self, sid: str, mode: str, dev: dict, waited: bool = False) -> dict:
        """Run the restart. waited: the "when it finishes its turn" watcher is trying; a busy
        answer then only means "not yet" (no event, no log line)."""
        sid, target, machine = _where(self.m, sid)
        if sid in self.running:
            raise Refused(409, "a restart of this session is already under way", code="running")
        self.running.add(sid)
        row = {"kind": "restart", "session": sid, "machine": machine, "mode": "when_idle" if waited else mode,
               "device": {"id": dev["id"], "name": dev["name"]}, "name": _name(self.m, sid)}
        if not waited:
            self._emit(sid, "restarting")
        try:
            out = await self.run(["restart", sid, "--mode", mode], RESTART_TIMEOUT, target)
        finally:
            self.running.discard(sid)
        state = out.get("state") or "error"
        ok = state in ("restarted", "started", "restarted_missing_channels", "started_missing_channels")
        say = None if state in ("restarted", "started") else (out.get("why") or SAY.get(state) or SAY["error"])
        res = {"session_id": out.get("session_id") or sid, "state": state, "ok": ok, "why": say,
               "kind": out.get("kind"), "pids": out.get("pids"), "warning": out.get("warning")}
        if waited and state == "busy":
            return res
        ppm.log_action({**row, "outcome": state, "detail": (out.get("why") or "")[:200],
                        "pids": out.get("pids")})
        log.info("restart %s (%s) by %s: %s", sid, mode, dev["id"], state)
        if ok:
            await self._after(sid, out)
        self._emit(sid, state, **({"why": say} if say else {}),
                   **({"new_session_id": out["session_id"]} if ok and out.get("session_id") else {}))
        return res

    async def _after(self, sid: str, out: dict) -> None:
        """The session lives in a new pane now (maybe under a new id): let go of the old
        relay so the next message finds the new pane, and tell the pages."""
        try:
            await self.m.detach(sid)
        except Exception:  # noqa: BLE001
            log.exception("detach after restart failed")
        new = out.get("session_id")
        if new and new != sid:
            self.m._announce_rebind(sid, new, out.get("pane"), out.get("cwd") or None)

    def wait_idle(self, sid: str, dev: dict) -> dict:
        sid = self.m.resolve(sid)
        if sid in self.waiting:
            return {"session_id": sid, "state": "waiting", "ok": True}
        t = asyncio.get_running_loop().create_task(self._wait(sid, dev))
        self.waiting[sid] = t
        t.add_done_callback(lambda _t, s=sid: self.waiting.pop(s, None) if self.waiting.get(s) is _t else None)
        self._emit(sid, "waiting")
        return {"session_id": sid, "state": "waiting", "ok": True}

    async def _wait(self, sid: str, dev: dict) -> None:
        deadline = time.monotonic() + IDLE_WAIT_MAX
        calm = 0
        try:
            while time.monotonic() < deadline:
                await asyncio.sleep(IDLE_POLL)
                try:
                    t = await ppm.locate(self.m, sid)
                    screen = await t.tmux.capture(t.pane)
                except Refused:
                    self._emit(sid, "failed", why="Its terminal is gone, so it was not restarted.")
                    return
                idle = bool(screen) and ps.prompt_state(screen) == "empty" and not ps.session_busy(screen)
                calm = calm + 1 if idle else 0
                if calm >= 2:  # idle on two looks in a row: its turn may be over (fleet decides)
                    try:
                        out = await self.now(sid, "now", dev, waited=True)
                    except Refused as e:
                        self._emit(sid, "failed", why=e.detail)
                        return
                    if out["state"] != "busy":  # busy: a reply is still streaming; keep waiting
                        return
                    calm = 0
            self._emit(sid, "failed", why="It was still working after 2 hours, so it was not restarted.")
        except asyncio.CancelledError:
            raise

    def cancel(self, sid: str) -> bool:
        sid = self.m.resolve(sid)
        t = self.waiting.pop(sid, None)
        if not t:
            return False
        t.cancel()
        self._emit(sid, "cancelled")
        return True

    def shutdown(self) -> None:
        for t in self.waiting.values():
            t.cancel()
        self.waiting.clear()


def annotate(rows: list[dict], personas: list[dict], local: str, remote: dict | None = None) -> None:
    """Mark roster rows the app can offer "Start again" for: a fleet persona whose process is
    gone, on this Mac or (remote: {machine: that Mac's personas}) on the Mac it belongs to."""
    known = {(local, p.get("session_id")) for p in personas}
    for machine, ps_ in (remote or {}).items():
        known |= {(machine, p.get("session_id")) for p in ps_ or [] if isinstance(p, dict)}
    for r in rows:
        if not r.get("live") and (r.get("machine"), r.get("session_id")) in known:
            r["stopped"] = True


router = APIRouter()


class RestartReq(BaseModel):
    mode: str = "now"


def _book(request: Request) -> Restarts:
    b = getattr(request.app.state, "restarts", None)
    if b is None:
        b = request.app.state.restarts = Restarts(request.app.state.mgr)
    return b


@router.get("/api/sessions/{sid}/restart")
async def restart_plan(sid: str, request: Request):
    try:
        ppm.gate(request, limited=False)
    except Refused as e:
        return ppm._refusal(e)
    return JSONResponse(await _book(request).plan(sid), headers={"Cache-Control": "no-store"})


@router.post("/api/sessions/{sid}/restart")
async def restart_post(sid: str, req: RestartReq, request: Request):
    if req.mode not in MODES:
        return JSONResponse(status_code=400, content={"detail": "mode must be now, when_idle or interrupt"})
    try:
        dev = ppm.gate(request)
        b = _book(request)
        if req.mode == "when_idle":
            ppm.log_action({"kind": "restart", "session": sid, "mode": "when_idle", "outcome": "waiting",
                            "device": {"id": dev["id"], "name": dev["name"]}})
            return b.wait_idle(sid, dev)
        b.cancel(sid)  # a restart now replaces a waiting one
        return await b.now(sid, req.mode, dev)
    except Refused as e:
        return ppm._refusal(e)


@router.delete("/api/sessions/{sid}/restart")
async def restart_cancel(sid: str, request: Request):
    try:
        ppm.gate(request, limited=False)
    except Refused as e:
        return ppm._refusal(e)
    return {"session_id": sid, "cancelled": _book(request).cancel(sid)}
