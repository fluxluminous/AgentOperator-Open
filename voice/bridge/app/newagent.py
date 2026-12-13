"""Create a new agent (a fleet persona) from the app, with no terminal.

The "New agent" sheet (web/newagent.js) picks a name, a Mac, a folder, a model, an optional
first instruction and the permission mode it starts in. Everything here needs a paired device
(devices.py): tapping Create on a paired device IS the approval, the way the Mac's own
dashboard is an owner surface, so there is no second dialog. Each create is written to fleet's
approvals.jsonl with answered_via "app" and the device.

  GET  /api/dirs?machine=&path=   folders on that Mac (fleet.py dirs), plus recent ones
  POST /api/dirs                  {machine, path, name}: a new folder (fleet.py mkdir)
  GET  /api/personas/modes?machine=   the permission modes that Mac's Claude has (fleet.py
                                  permission-modes) and the one preselected: the last agent's
  POST /api/personas              {name, machine, cwd, model, prompt, permission_mode, outside_text}

outside_text (default true, F-148): the sheet's switch "This agent reads email, messages or web
pages from other people". Off is passed as `create --outside-text no --by app:<device>`: the
paired device's tap is the owner's choice, as for the create itself. On sends nothing extra
(fleet counts a missing field as yes).

The permission modes are never listed here: they are whatever the Claude CLI on the target Mac
lists, asked through fleet each time. A create is checked against that list on this side and
again by fleet on the Mac itself. With no mode in the request the agent gets the preselected
one, so the default is the same whoever asks.

The work is done by fleet.py on the target Mac: run here for this Mac, over the existing ssh
path (remote.py) for another. If the agent does not start, fleet returns what its screen was
showing and the app shows that text; nobody is told to attach to a terminal.

The sheet's second entry, "Add an existing session", is at the end of this file
(GET /api/adoptable, POST /api/adopt), behind the same require_device gate.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import shlex
import sys
import time
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from . import procs
from . import remote as remote_mod
from .devices import _unpaired, require_device

log = logging.getLogger("fleetvoice.newagent")

FLEET_PY = Path(__file__).resolve().parents[3] / "fleet" / "fleet.py"
APPROVALS_LOG = Path.home() / ".agentoperator" / "fleet" / "approvals.jsonl"
NAME_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,39}")  # fleet's own rule for a persona name
MODEL_RE = re.compile(r"[A-Za-z0-9._\[\]-]{1,60}")
NEWAGENT_LAST = Path.home() / ".agentoperator" / "fleet" / "newagent-last.json"  # shared with fleet.py
MODE_RE = re.compile(r"[A-Za-z][A-Za-z0-9_-]{0,39}")
ASK_MODES = ("manual", "default")  # one mode, two names (Claude renamed it); fleet.py ASK_MODES
BYPASS_MODE = "bypassPermissions"
MODE_WORDS = {"manual": "asking before risky actions", "default": "asking before risky actions",
              "acceptEdits": "editing files without asking", "plan": "planning only",
              "auto": "deciding by itself when to ask",
              "dontAsk": "refusing whatever is not already allowed",
              BYPASS_MODE: "working without asking"}  # for the approvals log; the list itself is the CLI's
MODES_TTL = 600           # a create trusts a list read this recently; the sheet always reads fresh
_modes_cache: dict[str, tuple[float, dict]] = {}
CREATE_TIMEOUT = 120      # fleet waits for the session to start, then types the first instruction
RECENT_MAX = 6
_create_lock = asyncio.Lock()


def _err(status: int, detail: str, **extra) -> JSONResponse:
    return JSONResponse(status_code=status, content={"detail": detail, **extra})


def remote_script(fleet_path: str, args: list[str]) -> str:
    """The command line run on another Mac. Every argument is quoted; the path may start
    with ~ (the remote shell expands it)."""
    return f"python3 {fleet_path} " + " ".join(shlex.quote(a) for a in args)


def _fleet_path(machine: str) -> str:
    """hosts.json may name where fleet.py lives on that Mac ({"fleet": "..."}), as fleet does."""
    try:
        e = json.loads(remote_mod.HOSTS.read_text()).get(machine) or {}
    except (OSError, ValueError, AttributeError):
        e = {}
    p = str(e.get("fleet") or "~/code/AgentOperator/fleet/fleet.py")
    return p if re.fullmatch(r"[A-Za-z0-9_~./ -]+", p) else "~/code/AgentOperator/fleet/fleet.py"


async def fleet_exec(target: str | None, machine: str, args: list[str], timeout: float) -> tuple[int, str]:
    """Run fleet.py with args on this Mac (target None) or over ssh. (exit code, stdout)."""
    if target:
        return await remote_mod.ssh(target, remote_script(_fleet_path(machine), args), timeout=timeout,
                                    deadline=timeout + 300)  # let a slow create finish there
    p = await asyncio.create_subprocess_exec(
        sys.executable, str(FLEET_PY), *args,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    try:
        out, err = await procs.communicate(p, timeout)  # killed and reaped on a timeout or cancel
    except asyncio.TimeoutError:
        return 124, "timeout"
    return p.returncode or 0, (out or b"").decode(errors="replace") or (err or b"").decode(errors="replace")


def _parse(rc: int, out: str, machine: str) -> dict:
    """fleet's JSON reply, or a plain-words error."""
    for line in reversed((out or "").strip().splitlines()):
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if isinstance(d, dict):
            return d
    if rc == 124:
        return {"error": f"{machine} took too long to answer."}
    if rc == 255 or "ssh" in (out or "").lower():
        return {"error": f"Could not reach {machine}. Is it awake and on the network?"}
    return {"error": f"{machine} gave no usable answer.", "screen": (out or "").strip()[-600:]}


async def _run(request: Request, machine: str, args: list[str], timeout: float) -> dict:
    m = request.app.state.mgr
    target = None
    if machine != m.machine:
        target = m.hosts_loader().get(machine)
        if not target:
            return {"error": f"Unknown Mac: {machine}.", "status": 404}
    run = getattr(request.app.state, "fleet_exec", None) or fleet_exec
    try:
        rc, out = await run(target, machine, args, timeout)
    except Exception as e:  # noqa: BLE001
        log.exception("fleet call failed")
        return {"error": f"Could not run the command on {machine}: {type(e).__name__}."}
    return _parse(rc, out, machine)


def _machine(request: Request, machine: str | None) -> str:
    return (machine or "").strip() or request.app.state.mgr.machine


def recent_folders(rows: list[dict], machine: str, scratch_root: str = "") -> list[str]:
    """Folders agents on that Mac already work in, most recently active first."""
    seen: list[str] = []
    for r in sorted(rows or [], key=lambda r: -(r.get("last_active") or 0)):
        cwd = r.get("cwd")
        if (not cwd or r.get("machine") != machine or r.get("internal") or r.get("scratch")
                or (scratch_root and cwd.startswith(scratch_root)) or cwd in seen):
            continue
        seen.append(cwd)
        if len(seen) >= RECENT_MAX:
            break
    return seen


def same_mode(mode: str, modes: list[str]) -> str:
    """`mode` as that Mac's CLI spells it, or "" when it does not have it."""
    if mode in modes:
        return mode
    if mode in ASK_MODES:
        return next((a for a in ASK_MODES if a in modes), "")
    return ""


def last_created() -> dict:
    """The last agent made through the New agent flow from this Mac (the app, or an agent's
    create_persona here): {mode, name, machine, at}. {} when there is none."""
    try:
        d = json.loads(NEWAGENT_LAST.read_text())
        return d if isinstance(d, dict) and d.get("mode") else {}
    except (OSError, ValueError):
        return {}


def suggest(info: dict, last: dict) -> dict:
    """The mode preselected for a new agent on one Mac. In order: the last agent created
    through the flow (this Mac's record, or that Mac's own when it is newer), then the fleet
    session started most recently on that Mac when fleet knows its mode, then what a launch
    with no choice gives there. The last two come from that Mac's fleet (info["suggested"]).
    A Mac whose default was chosen at setup (fleet's "mac_setting") always preselects it."""
    modes = info.get("modes") or []
    theirs = info.get("suggested") if isinstance(info.get("suggested"), dict) else {}
    if theirs.get("source") == "mac_setting" and same_mode(str(theirs.get("mode") or ""), modes):
        return {"mode": same_mode(str(theirs["mode"]), modes), "source": "mac_setting", "name": "",
                "machine": str(theirs.get("machine") or ""), "at": 0}
    mine = same_mode(str(last.get("mode") or ""), modes)
    if mine and not (theirs.get("source") == "last_created" and (theirs.get("at") or 0) > (last.get("at") or 0)):
        return {"mode": mine, "source": "last_created", "name": str(last.get("name") or ""),
                "machine": str(last.get("machine") or ""), "at": last.get("at") or 0}
    mode = same_mode(str(theirs.get("mode") or ""), modes)
    if mode:
        return {"mode": mode, "source": str(theirs.get("source") or "launcher_default"),
                "name": str(theirs.get("name") or ""), "machine": str(theirs.get("machine") or ""),
                "at": theirs.get("at") or 0}
    return {"mode": same_mode(str(info.get("default") or ""), modes), "source": "launcher_default"}


async def machine_modes(request: Request, mach: str, max_age: float = 0) -> dict:
    """{modes, default, suggested} from fleet on that Mac, or {error}. modes is [] when that
    Mac's Claude could not be asked: then no mode is offered or passed."""
    hit = _modes_cache.get(mach)
    if hit and max_age and time.time() - hit[0] < max_age:
        return hit[1]
    out = await _run(request, mach, ["permission-modes"], 25)
    if out.get("error"):
        return out
    modes = [x for x in (out.get("modes") or []) if isinstance(x, str) and MODE_RE.fullmatch(x)]
    info = {"modes": modes, "default": same_mode(str(out.get("default") or ""), modes),
            "suggested": out.get("suggested") if isinstance(out.get("suggested"), dict) else {},
            "guard_on": out.get("outside_text_guard") is True}
    _modes_cache[mach] = (time.time(), info)
    return info


def _remember(name: str, mode: str, mach: str) -> None:
    """The next new agent starts the same way as this one."""
    if not mode:
        return
    try:
        NEWAGENT_LAST.parent.mkdir(parents=True, exist_ok=True)
        tmp = NEWAGENT_LAST.with_suffix(".bridge.tmp")
        tmp.write_text(json.dumps({"mode": mode, "name": name, "machine": mach, "via": "app",
                                   "at": int(time.time())}) + "\n")
        tmp.replace(NEWAGENT_LAST)
    except OSError:
        log.exception("could not record the last agent's permission mode")


router = APIRouter()


@router.get("/api/personas/modes")
async def personas_modes(request: Request, machine: str = ""):
    """What the sheet's permission picker shows for one Mac, and which one is preselected."""
    if not require_device(request):
        return _unpaired()
    m = request.app.state.mgr
    mach = _machine(request, machine)
    if mach != m.machine and mach not in m.hosts_loader():
        return _err(404, f"Unknown Mac: {mach}.")
    info = await machine_modes(request, mach)
    if info.get("error"):  # an older fleet there, or unreachable: no choice, Claude's own default
        info = {"modes": [], "default": "", "suggested": {}, "note": str(info["error"])[:200]}
    sug = suggest(info, last_created())
    body = {"machine": mach, "modes": info["modes"], "default": info["default"],
            "selected": sug["mode"], "source": sug["source"], "from": sug.get("name", ""),
            "from_machine": sug.get("machine", ""), "at": sug.get("at", 0),
            "guard_on": info.get("guard_on") is True}
    if info.get("note"):
        body["note"] = info["note"]
    return JSONResponse(body, headers={"Cache-Control": "no-store"})


@router.get("/api/dirs")
async def dirs_list(request: Request, machine: str = "", path: str = ""):
    if not require_device(request):
        return _unpaired()
    mach = _machine(request, machine)
    out = await _run(request, mach, ["dirs"] + ([path] if path else []), 20)
    if out.get("error"):
        return _err(out.get("status", 502), out["error"])
    m = request.app.state.mgr
    recent = recent_folders(m._last_rows, mach, str(m.scratch_root)) if not path else []
    return JSONResponse({"machine": mach, "path": out.get("path", ""), "parent": out.get("parent", ""),
                         "dirs": out.get("dirs", []), "recent": recent},
                        headers={"Cache-Control": "no-store"})


class MkdirReq(BaseModel):
    machine: str = ""
    path: str = Field(min_length=1, max_length=1024)
    name: str = Field(min_length=1, max_length=60)


@router.post("/api/dirs", status_code=201)
async def dirs_make(req: MkdirReq, request: Request):
    me = require_device(request)
    if not me:
        return _unpaired()
    mach = _machine(request, req.machine)
    out = await _run(request, mach, ["mkdir", req.path, req.name.strip()], 20)
    if out.get("error"):
        return _err(out.get("status", 400), out["error"])
    log.info("folder made on %s by device %s", mach, me["id"])
    return {"machine": mach, "path": out.get("path", ""), "parent": out.get("parent", ""),
            "dirs": out.get("dirs", []), "recent": []}


class PersonaReq(BaseModel):
    name: str = Field(default="", max_length=60)
    machine: str = Field(default="", max_length=64)
    cwd: str = Field(default="", max_length=1024)
    model: str = Field(default="", max_length=60)
    prompt: str = Field(default="", max_length=4000)
    permission_mode: str = Field(default="", max_length=40)  # one of that Mac's modes; empty: the last agent's
    permissions: str = Field(default="", max_length=10)      # a page from before modes: ask | bypass
    outside_text: bool = True                                 # the sheet's switch; off only by his tap


def mode_words(mode: str) -> str:
    """A mode for the log: what it means, then Claude's own name for it."""
    if not mode:
        return "in Claude's own default permission mode"
    return f"{MODE_WORDS[mode]} (permission mode {mode})" if mode in MODE_WORDS else f"in permission mode {mode}"


async def _resolve_mode(request: Request, req: PersonaReq, mach: str) -> tuple[str, JSONResponse | None]:
    """The mode this create runs in, checked against what Claude on that Mac has."""
    want = req.permission_mode.strip()
    if want and not MODE_RE.fullmatch(want):
        return "", _err(422, "That permission mode is not one Claude has.")
    if req.permissions not in ("", "ask", "bypass"):
        return "", _err(422, "permissions must be ask or bypass")
    info = await machine_modes(request, mach, MODES_TTL)
    if info.get("error") and not want and req.permissions != "bypass":
        return "", None  # that Mac cannot list modes (an older fleet): no flag, as before modes
    if info.get("error"):
        return "", _err(info.get("status", 502), f"Could not ask {mach} which permission modes it has, "
                                                 "so nothing was created. Try again.")
    modes = info["modes"]
    if not want and req.permissions:
        want = BYPASS_MODE if req.permissions == "bypass" else same_mode(ASK_MODES[0], modes)
        if req.permissions == "ask" and not want:
            return "", None
    if not want:
        return suggest(info, last_created())["mode"], None
    if want not in modes:
        return "", _err(422, f"That permission mode is not one Claude on {mach} has"
                             f"{' (it has ' + ', '.join(modes) + ')' if modes else ''}.")
    return want, None


def _log_create(req: PersonaReq, mach: str, here: str, device: dict) -> None:
    """One line in fleet's approvals log: who allowed this create, and from where."""
    row = {"ts": time.time(), "kind": "create_persona",
           "question": (f"Create agent '{req.name}' on {mach} in {req.cwd}"
                        f"{' with model ' + req.model if req.model else ''}, "
                        f"{mode_words(req.permission_mode)}"
                        f"{'' if req.outside_text else ', marked as not reading outside text'}")[:300],
           "permission_mode": req.permission_mode,
           "machine": here, "target_machine": mach, "timeout": 0, "outcome": "allow", "secs": 0,
           "detail": f"created in the app on {device.get('name') or 'a paired device'}",
           "answered_via": "app", "device": {"id": device.get("id"), "name": device.get("name")},
           "app": True, "requested_by": f"device:{device.get('name') or device.get('id')}"}
    try:
        APPROVALS_LOG.parent.mkdir(parents=True, exist_ok=True)
        with APPROVALS_LOG.open("a") as f:
            f.write(json.dumps(row) + "\n")
    except OSError:
        log.exception("could not write the approvals log")


@router.post("/api/personas", status_code=201)
async def personas_create(req: PersonaReq, request: Request):
    """Create an agent. The paired device's tap is the approval; nothing else asks."""
    me = require_device(request)
    if not me:
        return _unpaired()
    req.name = req.name.strip()
    req.cwd = req.cwd.strip()
    req.prompt = req.prompt.replace("\r\n", "\n").strip()
    if not NAME_RE.fullmatch(req.name):
        return _err(422, "Name: 1 to 40 letters, digits, dot, dash or underscore, starting with "
                         "a letter or digit. No spaces.")
    if not req.cwd:
        return _err(422, "Choose a folder for the agent to work in.")
    if req.model and not MODEL_RE.fullmatch(req.model):
        return _err(422, "That model is not one this app knows.")
    m = request.app.state.mgr
    mach = _machine(request, req.machine)
    if mach != m.machine and mach not in m.hosts_loader():
        return _err(404, f"Unknown Mac: {mach}.")
    if _create_lock.locked():
        return _err(409, "Another agent is being created. Wait for it to finish.")
    async with _create_lock:
        req.permission_mode, bad = await _resolve_mode(request, req, mach)
        if bad:
            return bad
        args = ["create", req.name, req.cwd, req.prompt]  # the prompt slot is positional, kept when empty
        if req.model:
            args += ["--model", req.model]
        if req.permission_mode:
            args += ["--permission-mode", req.permission_mode]
        if not req.outside_text:
            args += ["--outside-text", "no", "--by", f"app:{(me.get('name') or me.get('id') or 'paired device')}"[:120]]
        _log_create(req, mach, m.machine, me)
        log.info("create agent %s on %s by device %s (%s)", req.name, mach, me["id"],
                 req.permission_mode or "no mode")
        out = await _run(request, mach, args, CREATE_TIMEOUT + (30 if mach != m.machine else 0))
    if out.get("error") or not out.get("session_id"):
        detail = str(out.get("error") or "The agent was not created.")
        if "already exists" in detail:
            return _err(409, f"An agent named {req.name} already exists on {mach}. Pick another name.")
        if detail.startswith("no such directory"):
            return _err(422, f"That folder does not exist on {mach}.")
        log.warning("create agent %s on %s failed: %s", req.name, mach, detail[:200])
        return _err(out.get("status", 502), detail, screen=str(out.get("screen") or "")[-4000:])
    m.remote_cache.pop(mach, None)  # the next roster asks that Mac again, so the agent shows at once
    _remember(req.name, req.permission_mode, mach)
    return {"created": req.name, "session_id": out["session_id"], "machine": mach,
            "cwd": out.get("cwd", req.cwd), "model": out.get("model", req.model),
            "permission_mode": req.permission_mode, "first_prompt": out.get("first_prompt"),
            "reads_outside_text": out.get("reads_outside_text", True) is not False}


# --------------------------------------------------------------------------
# Add an existing session: one made in the Claude desktop app or a terminal joins the fleet
# (fleet.py adoptable / adopt on the chosen Mac). It keeps its Claude name and its permission
# mode, and stays listed in the Claude desktop app (that list is the desktop app's own record;
# a resume keeps the conversation id). A session that anything runs right now is listed with
# where it is open and is never taken over: a second process on a conversation forks it.
#
#   GET  /api/adoptable?machine=    sessions on that Mac not in the fleet, newest first
#   POST /api/adopt                 {machine, session_id}: bring one in
#
# No MCP tool does this: the gate is a tap on a paired device, which an agent cannot give.
# --------------------------------------------------------------------------

SID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
ADOPT_TIMEOUT = 90  # fleet waits up to 25 s for the resume to start, plus the liveness checks
ROW_KEYS = ("session_id", "name", "name_source", "cwd", "last_active", "started_in",
            "permission_mode", "open", "where", "addable", "reason")


def adoptable_rows(rows: list, own: set, scratch_root: str = "") -> list[dict]:
    """fleet's rows, minus the bridge's own quick chats and fleet-internal folders, newest
    first, with only the fields the sheet uses."""
    from .sessions import internal_cwd
    out = []
    for r in rows or []:
        if not isinstance(r, dict) or not SID_RE.fullmatch(str(r.get("session_id") or "")):
            continue
        cwd = str(r.get("cwd") or "")
        if r["session_id"] in own or internal_cwd(cwd) or (
                scratch_root and (cwd == scratch_root or cwd.startswith(scratch_root + "/"))):
            continue
        out.append({k: r.get(k) for k in ROW_KEYS})
    out.sort(key=lambda r: -(r.get("last_active") or 0))
    return out


@router.get("/api/adoptable")
async def adoptable_list(request: Request, machine: str = ""):
    if not require_device(request):
        return _unpaired()
    m = request.app.state.mgr
    mach = _machine(request, machine)
    out = await _run(request, mach, ["adoptable"], 45)
    if out.get("error"):
        return _err(out.get("status", 502), out["error"])
    here = mach == m.machine
    rows = adoptable_rows(out.get("sessions"), set(m.meta) if here else set(),
                          str(m.scratch_root) if here else "")
    return JSONResponse({"machine": mach, "checked": bool(out.get("checked")), "sessions": rows},
                        headers={"Cache-Control": "no-store"})


class AdoptReq(BaseModel):
    machine: str = Field(default="", max_length=64)
    session_id: str = Field(min_length=36, max_length=36)
    name: str = Field(default="", max_length=200)  # what the list showed, for the log only


def _log_adopt(req: AdoptReq, mach: str, here: str, device: dict) -> None:
    """One line in fleet's approvals log: who added this session, and from where."""
    row = {"ts": time.time(), "kind": "adopt_session",
           "question": (f"Add existing session '{req.name or req.session_id[:8]}' "
                        f"({req.session_id}) on {mach}")[:300],
           "machine": here, "target_machine": mach, "timeout": 0, "outcome": "allow", "secs": 0,
           "detail": f"added in the app on {device.get('name') or 'a paired device'}",
           "answered_via": "app", "device": {"id": device.get("id"), "name": device.get("name")},
           "app": True, "requested_by": f"device:{device.get('name') or device.get('id')}"}
    try:
        APPROVALS_LOG.parent.mkdir(parents=True, exist_ok=True)
        with APPROVALS_LOG.open("a") as f:
            f.write(json.dumps(row) + "\n")
    except OSError:
        log.exception("could not write the approvals log")


@router.post("/api/adopt", status_code=201)
async def adopt_session(req: AdoptReq, request: Request):
    """Bring one existing session into the fleet. The paired device's tap is the approval."""
    me = require_device(request)
    if not me:
        return _unpaired()
    if not SID_RE.fullmatch(req.session_id):
        return _err(422, "That is not a Claude session id.")
    req.name = " ".join(req.name.split())[:80]
    m = request.app.state.mgr
    mach = _machine(request, req.machine)
    if mach != m.machine and mach not in m.hosts_loader():
        return _err(404, f"Unknown Mac: {mach}.")
    if mach == m.machine and req.session_id in m.meta:
        return _err(409, "That is a quick chat in this app, not a Claude session to add.")
    if _create_lock.locked():
        return _err(409, "Another agent is being added. Wait for it to finish.")
    async with _create_lock:
        _log_adopt(req, mach, m.machine, me)
        log.info("adopt %s on %s by device %s", req.session_id[:8], mach, me["id"])
        out = await _run(request, mach, ["adopt", req.session_id],
                         ADOPT_TIMEOUT + (30 if mach != m.machine else 0))
    if out.get("error") or not out.get("session_id"):
        detail = str(out.get("error") or "It was not added.")
        status = 409 if out.get("open") or out.get("persona") else out.get("status", 502)
        log.warning("adopt %s on %s refused or failed: %s", req.session_id[:8], mach, detail[:200])
        return _err(status, detail, open=out.get("open"), screen=str(out.get("screen") or "")[-4000:])
    m.remote_cache.pop(mach, None)  # the next roster asks that Mac again, so it shows at once
    return {"added": True, "created": out.get("claude_name") or out.get("adopted"),
            "persona": out.get("adopted"), "claude_name": out.get("claude_name"),
            "session_id": out["session_id"], "was": out.get("was"), "machine": mach,
            "cwd": out.get("cwd"), "permission_mode": out.get("permission_mode"),
            "remote_control": out.get("remote_control"),
            "remote_control_note": out.get("remote_control_note")}
