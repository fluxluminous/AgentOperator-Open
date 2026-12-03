"""Agent Operator bridge: FastAPI app on 127.0.0.1:8010."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import signal
import sys
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, File, Request, Response, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import proxy
from . import images, samples, sttdebug, uploads
from . import approvals, devices, newagent
from . import paneprompts, phonemes, procs, restarts, stoptask
from . import addmac
from . import ble
from . import devstatus
from . import histcache
from . import quietmode
from . import pttpush
from . import remotebutton
from . import appswitch
from . import livehandoff
from . import driving
from . import places
from . import phonealerts
from . import linkpair
from . import settings as settings_mod
from . import rename as rename_mod
from .clients import ClientRegistry, latest_ota
from .health import HealthTracker
from . import events as trace_events
from . import sessions as sessions_mod
from .sessions import BridgeError, SessionManager, Unavailable
from .transcript import find_session_file, items_since, read_transcript
from .voices import VoiceStore

logging.basicConfig(level=os.environ.get("FLEETVOICE_LOG", "INFO"),
                    format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("fleetvoice")

BRIDGE_DIR = Path(__file__).resolve().parent.parent
# The page is served from a release folder that only voice/scripts/deploy.sh fills (after its
# tests, at a quiet moment), so a plain `git pull` of the checkout (the fleet auto-updater)
# never ships a page change on its own. No release folder yet: the checkout, as before.
RELEASE_WEB = BRIDGE_DIR / "release" / "web"


def pick_web_dir(env: dict, bridge_dir: Path) -> Path:
    if env.get("FLEETVOICE_WEB_DIR"):
        return Path(env["FLEETVOICE_WEB_DIR"])
    release = bridge_dir / "release" / "web"
    return release if (release / "index.html").is_file() else bridge_dir.parent / "web"


WEB_DIR = pick_web_dir(dict(os.environ), BRIDGE_DIR)
CONFIG_DIR = Path(os.environ.get("FLEETVOICE_CONFIG_DIR", BRIDGE_DIR / "config"))
# Over-the-air iPhone builds (voice/ios/scripts/publish-ota.sh): .ipa, manifest.plist, latest.json.
NATIVE_DIR = Path(os.environ.get("FLEETVOICE_NATIVE_DIR", BRIDGE_DIR.parent / "ios" / "ota"))


def build_manager() -> SessionManager:
    voices = VoiceStore(CONFIG_DIR / "voices.json")
    return SessionManager(voices, CONFIG_DIR)


@asynccontextmanager
async def lifespan(app: FastAPI):
    if not hasattr(app.state, "mgr"):
        app.state.mgr = build_manager()
    _wire_approvals(app)
    _wire_ble(app)
    _wire_ptt(app)
    # Silent pop-ups on the phone for the fleet's priority 2 and 3 alerts (phonealerts.py).
    app.state.phone_alerts = phonealerts.AlertFeed(broadcast=lambda ev: app.state.mgr.broadcast_all(ev))
    warm = None
    if os.environ.get("FLEETVOICE_NO_WARMUP") != "1":
        warm = asyncio.create_task(proxy.warm_up())
    pruner = fdwatch = None
    if os.environ.get("FLEETVOICE_NO_WARMUP") != "1":  # tests set it: leave real samples alone
        pruner = asyncio.create_task(samples.prune_loop())  # utterance samples: 7 days, 2 GB
        fdwatch = asyncio.create_task(procs.watch_open_files())  # warns past 70% of the open-file limit
        paneprompts.agent_key()  # agents on this Mac answer terminal menus with it (fleet MCP)
        phonemes.start()  # the Mac's word-to-sound step for the phone (phonemes.py), warm in ~4 s
        app.state.phone_alerts.start()  # tests leave the live alerts log alone
    # Messages accepted before a restart and not yet in their terminal: resume, in order.
    # Then the sessions this bridge was hosting when it stopped: started again (hosted.py).
    async def _resume(m):
        await m.resume_pending()
        await m.resume_hosted()
    resume = asyncio.create_task(_resume(app.state.mgr))
    try:
        yield
    finally:
        resume.cancel()
        if pruner:
            pruner.cancel()
        if fdwatch:
            fdwatch.cancel()
        if warm:
            warm.cancel()
        await app.state.mgr.shutdown()
        await app.state.ptt.close()
        await proxy.close_client()
        phonemes.stop()
        app.state.phone_alerts.stop()


app = FastAPI(title="Agent Operator bridge", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"https?://(localhost|127\.0\.0\.1)(:\d+)?",
    allow_methods=["*"], allow_headers=["*"],
)
app.include_router(proxy.router)
app.include_router(samples.router)
app.include_router(sttdebug.router)  # the last 20 phone-transcribed clips, to compare with the Mac
app.include_router(approvals.router)
app.include_router(devices.router)
app.include_router(newagent.router)
app.include_router(paneprompts.router)  # see and answer what a terminal asks
app.include_router(restarts.router)     # restart a session from the app
app.include_router(stoptask.router)     # stop the agent's current task (one Escape, guarded)
app.include_router(addmac.router)       # add a Mac to the fleet from the app
app.include_router(ble.router)
app.include_router(devstatus.router)
app.include_router(settings_mod.router)  # app settings agents can read and set (GET/PUT /api/settings)
app.include_router(pttpush.router)  # Push to Talk replies on a locked phone (Apple push)
app.include_router(remotebutton.router)  # Flic and other HTTP buttons run a button action on the page
app.include_router(appswitch.router)  # an agent switches the session the app views (switch_app_session)
app.include_router(livehandoff.router)  # trial: an agent passes the owner to another session and gets them back (hand_to)
app.include_router(driving.router)  # driving mode on or off from a Shortcuts automation (a button key)
app.include_router(places.router)  # named places the iPhone watches; arrive / leave events go to agents
app.include_router(phonealerts.router)  # the fleet's priority 2 and 3 alerts as silent phone pop-ups
app.include_router(linkpair.router)  # connect an iPhone by QR code from this Mac's own pages (owner at the Mac only)

# --------------------------------------------------------------------------
# In-app approvals (approvals.py, devices.py). Pairing a device is itself a fleet approval:
# fleet.py ask-approval shows the Mac's dialog, registers the request here so a paired device
# can answer it too, alerts the owner and logs to approvals.jsonl.
# --------------------------------------------------------------------------
FLEET_PY = BRIDGE_DIR.parent.parent / "fleet" / "fleet.py"
BRIDGE_PORT = os.environ.get("FLEETVOICE_PORT", "8010")


async def _fleet(args: list[str], timeout: float) -> str:
    env = {**os.environ, "FLEET_APPROVALS_URL": f"http://127.0.0.1:{BRIDGE_PORT}"}
    p = await asyncio.create_subprocess_exec(
        sys.executable, str(FLEET_PY), *args, env=env, start_new_session=True,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    try:
        out, _ = await asyncio.wait_for(p.communicate(), timeout)
    except (asyncio.TimeoutError, asyncio.CancelledError):
        # Its whole group: fleet.py, the dialog it opened and its ssh calls to the other
        # Macs (whose dialogs close when their ssh goes away). A cancelled pairing leaves
        # no window open anywhere.
        try:
            os.killpg(p.pid, signal.SIGTERM)
        except (ProcessLookupError, PermissionError):
            pass
        raise
    return (out or b"").decode(errors="replace")


async def fleet_ask(kind: str, title: str, question: str, requested_by: str, timeout: int) -> dict:
    # Pairing a device is asked on every Mac's screen, so the owner can confirm where the owner sits.
    extra = ["--all-macs"] if kind == "pair_device" else []
    out = await _fleet(["ask-approval", *extra, "--kind", kind, "--title", title, "--requested-by",
                        requested_by, "--timeout", str(timeout), question], timeout + 60)
    try:
        return json.loads(out.strip().splitlines()[-1])
    except (ValueError, IndexError):
        return {"outcome": "error", "detail": "fleet ask-approval gave no answer"}


def _alert_tamper(msg: str) -> None:
    asyncio.get_running_loop().create_task(_fleet(["alert", msg, "--priority", "2"], 30))


def _wire_approvals(app) -> None:
    m = app.state.mgr
    app.state.approvals = approvals.ApprovalBook(broadcast=lambda ev: app.state.mgr.broadcast_all(ev))
    app.state.devices = devices.DeviceStore(m.config_dir / "devices.json", on_tamper=_alert_tamper)
    app.state.pairing = devices.Pairing(
        app.state.devices, fleet_ask, machine=m.machine,
        macs=lambda: [m.machine] + sorted(m.hosts_loader()),
        on_cancel=lambda rec: app.state.approvals.cancel(
            lambda r: r["kind"] == "pair_device" and r["requested_by"] == f"device:{rec['name']}"
            and f"code {rec['code']}" in r["title"]))


def _wire_ptt(app) -> None:
    """Push to Talk replies on a locked phone (pttpush.py, apns.py): an Apple push when the
    reply to the owner's Lock Screen message is ready and the phone is away. No key: nothing sent."""
    app.state.ptt = pttpush.wire(app.state.mgr, app.state.devices, presence=pttpush.presence_from(CLIENTS))


def _wire_ble(app) -> None:
    """Bluetooth lab (ble.py): commands go to the phone the owner is using (the active device)."""
    m = app.state.mgr

    def active() -> dict:
        rec = getattr(app.state, "active_device", None)
        if rec is None:
            try:
                rec = json.loads((m.config_dir / "active_device.json").read_text())
            except (OSError, ValueError):
                rec = {}
        return rec if isinstance(rec, dict) else {}
    app.state.ble = ble.BleHub(m.config_dir, active_device=active)
    # Which build each device runs (devstatus.py): marks the active one with the same answer.
    app.state.devstatus = devstatus.DeviceStatusBook(m.config_dir / "device_status.json", active_device=active)
    # Remote buttons (remotebutton.py): a Flic press over HTTP runs a button action on the active page.
    remotebutton.wire(app, m.config_dir, broadcast=lambda ev: app.state.mgr.broadcast_all(ev), active_device=active)
    # Agent switches (appswitch.py): put the owner on the line with another session, on the active page.
    appswitch.wire(app, broadcast=lambda ev: app.state.mgr.broadcast_all(ev), active_device=active)


# --------------------------------------------------------------------------
# Versioned web client. "/" serves index.html with <base href="/v/<hash>/">, so every
# module, sound and API URL the page uses carries the hash of the web files. A deploy
# changes the hash, so no browser (iPhone Safari keeps modules it thinks are fresh)
# ever mixes a new app.js with an old commands.js. /v/<hash>/... maps back to /...
# --------------------------------------------------------------------------
_VPATH = re.compile(r"^/v/[0-9a-f]{6,16}(/.*)?$")
_ver_cache: tuple[float, str] = (0.0, "")
_built_at: float = 0.0  # newest web file's mtime (seconds), for "Update complete, build from ..."


def web_version() -> str:
    global _ver_cache, _built_at
    if time.monotonic() - _ver_cache[0] < 2.0 and _ver_cache[1]:
        return _ver_cache[1]
    h = hashlib.sha1()
    newest = 0.0
    for root, dirs, files in os.walk(WEB_DIR):
        dirs[:] = sorted(d for d in dirs if d not in ("dev", "tests", "node_modules"))
        for f in sorted(files):
            try:
                st = os.stat(os.path.join(root, f))
            except OSError:
                continue
            h.update(f"{os.path.relpath(os.path.join(root, f), WEB_DIR)}:{st.st_mtime_ns}:{st.st_size};".encode())
            newest = max(newest, st.st_mtime)
    _built_at = newest
    _ver_cache = (time.monotonic(), h.hexdigest()[:10])
    return _ver_cache[1]


class VersionPrefix:
    """Pure ASGI (covers websockets too): strip a /v/<hash> prefix from the path."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] in ("http", "websocket"):
            m = _VPATH.match(scope.get("path") or "")
            if m:
                scope = dict(scope)
                scope["path"] = m.group(1) or "/"
                scope["raw_path"] = scope["path"].encode()
        await self.app(scope, receive, send)


@app.get("/", include_in_schema=False)
@app.get("/index.html", include_in_schema=False)
async def index():
    try:
        html = (WEB_DIR / "index.html").read_text()
    except OSError:
        return HTMLResponse("Agent Operator web client missing", status_code=500)
    ver = web_version()
    html = html.replace("<head>", f'<head>\n  <base href="/v/{ver}/">', 1)
    return HTMLResponse(html, headers={"Cache-Control": "no-store"})


@app.middleware("http")
async def _revalidate_static(request: Request, call_next):
    """The web client is unbundled ES modules; make browsers (iPhone Safari especially)
    revalidate each file so a new app.js never runs against a stale cached commands.js."""
    resp = await call_next(request)
    path = request.url.path
    if path.startswith("/vendor/") and resp.status_code == 200:
        # Pinned third-party files (vad-web, onnxruntime): immutable, keep forever.
        resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    elif not path.startswith("/api/"):
        resp.headers.setdefault("Cache-Control", "no-cache")
    return resp


def mgr(request_or_ws) -> SessionManager:
    return request_or_ws.app.state.mgr


@app.exception_handler(BridgeError)
async def _bridge_error(_: Request, e: BridgeError):
    extra = {k: v for k, v in e.extra.items() if k != "status_override"}
    return JSONResponse(status_code=e.extra.get("status_override", e.status),
                        content={"detail": e.message, **extra})


@app.exception_handler(rename_mod.RenameError)
async def _rename_error(_: Request, e: rename_mod.RenameError):
    return JSONResponse(status_code=e.status, content={"detail": e.message, "code": e.code,
                                                       "can_wait": e.wait, **e.extra})


@app.get("/api/health")
async def health(request: Request):
    m = request.app.state.mgr
    return {"bridge": "ok", "voice_service": await proxy.voice_service_ok(),
            "web_version": web_version(), "web_built": int(_built_at * 1000) or None, "draining": m.draining,
            "web_release": WEB_DIR == RELEASE_WEB}


def _local_only(request: Request) -> None:
    host = request.client.host if request.client else ""
    if host not in ("127.0.0.1", "::1", "localhost", "testclient"):
        raise BridgeError("admin endpoints are local only", status_override=403)


@app.post("/api/admin/drain")
async def drain(request: Request, timeout: float = 30.0, quiet: float = 0.0, quiet_timeout: float = 900.0,
                at_cap: str = "defer"):
    """Called by scripts/deploy.sh before a restart: optionally wait for `quiet` seconds
    without voice activity (up to quiet_timeout, max 15 min), then finish in-flight
    turns and warn clients. Never while the owner is recording or a reply is playing: past
    the cap it defers ({"deferred": true}) or, with at_cap=gap, waits for the owner's next gap."""
    _local_only(request)
    return await mgr(request).drain(timeout=min(max(timeout, 0.0), 60.0), quiet=min(max(quiet, 0.0), 600.0),
                                    quiet_timeout=min(max(quiet_timeout, 0.0), 900.0),
                                    at_cap="gap" if at_cap == "gap" else "defer")


@app.post("/api/admin/reload-now")
async def reload_now(request: Request):
    """Tell every connected page to reload into the current web build at its next short gap
    (scripts/deploy.sh --reload-now, or the operator when the owner says "update now")."""
    _local_only(request)
    return {"notified": mgr(request).broadcast_all({"type": "reload_now"})}


CLIENTS = ClientRegistry(BRIDGE_DIR / "logs" / "clients.json")


@app.get("/api/admin/clients")
async def admin_clients(request: Request):
    """Which native shell build and web version each client runs, against the latest OTA
    build (scripts/phone-build.sh prints it)."""
    _local_only(request)
    latest = latest_ota(NATIVE_DIR)
    lb = latest.get("build") if latest else None
    lb = lb if isinstance(lb, int) else None
    return {"latest_build": lb, "latest": latest, "web_version": web_version(),
            "clients": CLIENTS.snapshot(lb)}


HEALTH = HealthTracker(BRIDGE_DIR / "logs")
_STARTED = time.time()
if os.environ.get("FLEETVOICE_NO_WARMUP") != "1":
    HEALTH.load_file(BRIDGE_DIR / "logs" / "client.log")


def _latest_build() -> int | None:
    latest = latest_ota(NATIVE_DIR)
    lb = latest.get("build") if latest else None
    return lb if isinstance(lb, int) else None


@app.get("/api/admin/health")
async def admin_health(request: Request):
    """One-call app health: bridge, voice service, latest OTA build, per-client status
    (scripts/app-health.sh prints it)."""
    _local_only(request)
    t0 = time.time()
    vs_ok = await proxy.voice_service_ok()
    lat = round((time.time() - t0) * 1000)
    lb = _latest_build()
    return {"bridge": {"ok": True, "uptime_s": round(time.time() - _STARTED), "webVersion": web_version(),
                       "voiceService": {"ok": vs_ok, "latency_ms": lat}},
            "latestOtaBuild": lb, "clients": HEALTH.compute(CLIENTS.snapshot(lb), lb)}


def _events_args(client, since, until, ev, limit):
    try:
        return trace_events.query_events(HEALTH, BRIDGE_DIR / "logs", client=client, since=since, until=until,
                                         ev=ev, limit=limit)
    except ValueError as e:
        raise BridgeError(str(e))


@app.get("/api/admin/events")
async def admin_events(request: Request, client: str | None = None, since: str | None = None,
                       until: str | None = None, ev: str | None = None, limit: int = 500):
    """Raw client events (web/trace.js ui-gesture, action, state plus everything else).
    client: ip, 'phone', 'mac' or UA text; since/until: 15m, 2h or ISO; ev: substring list."""
    _local_only(request)
    rows = await asyncio.to_thread(_events_args, client, since, until, ev, limit)
    return {"count": len(rows), "events": rows}


@app.get("/api/admin/timeline")
async def admin_timeline(request: Request, client: str | None = None, since: str | None = None,
                         until: str | None = None, ev: str | None = None, limit: int = 500):
    """Same query, sorted, with dtMs and gesture -> action -> state chains (scripts/app-events.sh)."""
    _local_only(request)
    rows = await asyncio.to_thread(_events_args, client, since, until, ev, limit)
    return trace_events.build_timeline(rows)


WAKE_MISS_EVENTS = ("wake-nearmiss", "wake-fuzzy", "wake-ask", "wake-drop")


def _wake_misses(limit: int, since: str) -> list[dict]:
    rows = trace_events.query_events(HEALTH, BRIDGE_DIR / "logs", client="all", since=since,
                                     ev=",".join(WAKE_MISS_EVENTS), limit=5000)
    rows = [r for r in rows if r.get("ev") in WAKE_MISS_EVENTS]
    return rows[-max(1, min(int(limit), 500)):][::-1]


@app.get("/api/admin/wake-misses")
async def admin_wake_misses(request: Request, limit: int = 50, since: str = "7d"):
    """The last near misses of a wake phrase, newest first (web logs wake-nearmiss with the
    words, best target and score, then what it did: wake-fuzzy, wake-ask or wake-drop). Use it
    to tune config/wake_aliases.json."""
    _local_only(request)
    try:
        rows = await asyncio.to_thread(_wake_misses, limit, since)
    except ValueError as e:
        raise BridgeError(str(e))
    return {"count": len(rows), "misses": rows}


@app.post("/api/admin/undrain")
async def undrain(request: Request):
    _local_only(request)
    mgr(request).undrain()
    return {"draining": False}


@app.get("/api/sessions")
async def list_sessions(request: Request, archived: bool = False, hidden: bool = False):
    """The roster. ?archived=1 also lists archived scratch sessions (`archived: true`).
    The fleet's hidden agents (the operator's support agent) are left out unless ?hidden=1:
    only the fleet's own agent tools ask for them (answering its terminal prompt)."""
    rows = await mgr(request).roster(archived)
    return rows if hidden else sessions_mod.public_rows(rows)


class CreateReq(BaseModel):
    cwd: str | None = None
    name: str | None = None
    allow_any_cwd: bool = False


@app.get("/api/sessions/{sid}/context")
async def session_context(sid: str, request: Request):
    """{context_tokens, context_window, model}: the session's live context size."""
    m = mgr(request)
    info = m.remote_index.get(sid)
    if info:  # a session on another Mac: the end of its JSONL over ssh (was never read, so no context showed)
        return await m.remote_context(sid, info)
    return await asyncio.to_thread(m.context, sid)


class NameReq(BaseModel):
    nicknames: list[str] | None = None  # extra spoken addresses; the real name is Claude's
    name: str | None = None  # older pages: a spoken name (other than the real one: a nickname)
    alternates: list[str] = []  # older pages: nicknames
    device: str | None = None  # the page's device id, for the bridge log


@app.put("/api/sessions/{sid}/name")
async def put_name(sid: str, req: NameReq, request: Request):
    """Nicknames (up to 5) for a session; its name stays Claude's real name (names.py)."""
    by = req.device or (request.client.host if request.client else "")
    return await mgr(request).set_nicknames(sid, req.nicknames, req.name, req.alternates, by=by)


@app.post("/api/sessions/{sid}/name/check")
async def check_name(sid: str, req: NameReq, request: Request):
    return mgr(request).name_check(sid, req.nicknames, req.name, req.alternates)


@app.post("/api/sessions", status_code=201)
async def create_session(req: CreateReq, request: Request):
    # A session outside the scratch folder runs with permissions bypassed in any folder on this
    # Mac, so only a paired device may ask for one (scratch sessions stay open to the app).
    if req.allow_any_cwd and not devices.require_device(request):
        return devices._unpaired()
    return mgr(request).create(req.cwd, req.name, req.allow_any_cwd)


class RenameReq(BaseModel):
    name: str
    when_idle: bool = False  # a live session that cannot take it now: apply at its next idle moment
    by: str | None = None  # who asked: "agent:<session>" from the fleet tools
    device: str | None = None  # the page's device id


def _who(request: Request, by: str | None = None, device: str | None = None) -> str:
    return (by or device or (request.client.host if request.client else "") or "?")[:80]


@app.post("/api/sessions/{sid}/rename")
async def rename_session(sid: str, req: RenameReq, request: Request, response: Response):
    """Rename a session in Claude itself (rename.py): the creation name for one never started,
    the SDK for a closed one, `/rename <name>` typed into an idle pane with an empty box for a
    live one. 409 with can_wait: it cannot take it now; send when_idle to queue it (202)."""
    out = await rename_mod.rename(mgr(request), sid, req.name, _who(request, req.by, req.device), req.when_idle)
    if out.get("queued"):
        response.status_code = 202
    return out


@app.get("/api/sessions/{sid}/rename")
async def rename_status(sid: str, request: Request):
    return rename_mod.status(mgr(request), sid)


@app.delete("/api/sessions/{sid}/rename")
async def rename_cancel(sid: str, request: Request, by: str | None = None):
    return rename_mod.cancel(mgr(request), sid, _who(request, by))


@app.delete("/api/sessions/{sid}")
async def remove_session(sid: str, request: Request, archive: bool = False, by: str | None = None):
    """Remove a scratch session that has no turns yet. One with content is refused (409,
    can_archive), or with ?archive=1 hidden from the list; never deleted."""
    return await rename_mod.remove(mgr(request), sid, _who(request, by), archive)


@app.post("/api/sessions/{sid}/unarchive")
async def unarchive_session(sid: str, request: Request, by: str | None = None):
    return rename_mod.unarchive(mgr(request), sid, _who(request, by))


@app.post("/api/sessions/{sid}/attach")
async def attach(sid: str, request: Request):
    s = await mgr(request).attach_and_wait(sid)
    # After /clear the live session has a new id: return it so the client follows without a rebound event.
    return {"session_id": getattr(s, "session_id", sid) or sid, "attached": s.attached, "cwd": s.cwd}


@app.post("/api/sessions/{sid}/detach")
async def detach(sid: str, request: Request):
    return {"session_id": sid, "detached": await mgr(request).detach(sid)}


class SendReq(BaseModel):
    text: str
    utterance_id: str | None = None  # one per recording; a repeat is dropped
    message_id: str | None = None  # one per message (typed or spoken): never typed twice
    attachments: list[str] = []


def _send_answer(m: SessionManager, turn_id: str, ref: str | None, **extra) -> dict:
    """The 202 body: the turn id plus where the message is now (delivery.py), so a page
    that knows the lifecycle keeps its copy until "delivered"."""
    e = m.delivery.find(ref) if ref else None
    e = e or m.delivery.by_turn(turn_id)
    out = {"turn_id": turn_id, **extra}
    if e:
        v = m.delivery.view(e)
        out.update(state=v["state"], reason=v.get("reason"), code=v.get("code"), session_id=v["session_id"],
                   ahead=v.get("ahead"))
    return out


@app.post("/api/sessions/{sid}/send", status_code=202)
async def send(sid: str, req: SendReq, request: Request):
    m = mgr(request)
    if proxy.ptt_command(req.utterance_id, req.text):
        # "Hey Command, ..." recorded by the phone's own Push to Talk (locked, or the page gone):
        # a command, never typed to an agent. Refused for good: the phone keeps it as not sent
        # (its failure note) and the page shows it with Send when it is back.
        log.info("send: Push to Talk command, not sent to %s", sid[:8])
        raise BridgeError("Not sent: \"Hey Command\" commands run in the app.", status_override=422, code="command")
    # The phone's own Push to Talk that began "Hey <agent>, ...": the words after the name go
    # to that agent (proxy.ptt_wake_route; the page does this itself for its own talks).
    routed = proxy.ptt_wake_route(sid, req.utterance_id, req.text)
    if routed:
        log.info("send: Push to Talk wake, %s -> %s", sid[:8], routed[0][:8])
        sid, req = routed[0], req.model_copy(update={"text": routed[1]})
    ref = req.message_id or req.utterance_id
    known = m.delivery.find(ref) if ref else None
    if known:
        return _send_answer(m, known["turn_id"], ref, duplicate=True)
    dup = m.duplicate_of(sid, req.utterance_id, req.text)
    if dup:
        return _send_answer(m, dup, None, duplicate=True)
    try:
        paths = [uploads.resolve_attachment(p) for p in req.attachments]
    except uploads.UploadError as e:
        raise BridgeError(str(e))
    # Attachments ride in the text as absolute paths: Claude Code Reads them.
    text = "\n".join(x for x in (req.text.strip(), uploads.attachment_line(paths)) if x)
    tid = await m.send(sid, text, req.utterance_id, **({"message_id": req.message_id} if req.message_id else {}))
    return _send_answer(m, tid, ref)


@app.get("/api/delivery")
async def delivery(request: Request, ids: str = ""):
    """What became of these messages (client message ids or turn ids, comma separated):
    {"items": {id: {state, reason, code, turn_id, session_id, ahead, ...}}}. Unknown ids are
    left out (the bridge never had them, or they settled more than 48 hours ago)."""
    refs = [x for x in (i.strip() for i in ids.split(",")) if x][:200]
    return {"items": mgr(request).delivery_view(refs)}


@app.post("/api/upload")
async def upload(request: Request, session_id: str = "unsorted", file: UploadFile = File(...)):
    """Store an attachment under uploads/<session>/<date>/; images are capped at 2048 px
    and HEIC becomes JPEG. Returns {path, url, name, size, image, width, height}."""
    if int(request.headers.get("content-length") or 0) > uploads.MAX_BYTES + 1_000_000:
        raise BridgeError("file is larger than 25 MB", status_override=413)

    async def chunks():
        while True:
            b = await file.read(1 << 20)
            if not b:
                break
            yield b
    try:
        info = await uploads.save_upload(session_id, file.filename, file.content_type, chunks())
    except uploads.UploadError as e:
        raise BridgeError(str(e), status_override=e.status)
    rel = os.path.relpath(os.path.realpath(info["path"]), os.path.realpath(uploads.UPLOAD_ROOT))
    return {**info, "url": f"api/uploads/{rel}"}


@app.get("/api/uploads/{rel:path}")
async def get_upload(rel: str):
    try:
        real = uploads.resolve_attachment(str(uploads.UPLOAD_ROOT / rel))
    except uploads.UploadError:
        raise BridgeError("not found", status_override=404)
    return FileResponse(real, headers={"Cache-Control": "private, max-age=86400"})


class ControlReq(BaseModel):
    action: str  # compact | clear | model | effort
    value: str | None = None


@app.post("/api/sessions/{sid}/control")
async def control(sid: str, req: ControlReq, request: Request):
    return await mgr(request).control(sid, req.action, req.value)


_models_lock = asyncio.Lock()


@app.get("/api/models")
async def models_list(request: Request, refresh: bool = False, session: str | None = None):
    """The models the per-session picker offers: {top: newest of each family in tier order,
    more: older and secondary versions, source: live | cache | fallback, fetched_at, stale}.
    Discovered from /v1/models (cached 1h, last good list on failure, then a shipped
    fallback); ?refresh=1 refetches now. ?session=<id> marks entries that session cannot
    switch to with `unavailable: {code, note}` (eg a process older than the model)."""
    m = mgr(request)
    proc = await m.session_proc(session) if session else None
    async with _models_lock:  # one fetch at a time; the others get its result
        return await asyncio.to_thread(m.models.get, refresh, session, proc)


@app.post("/api/sessions/{sid}/interrupt")
async def interrupt(sid: str, request: Request):
    return {"session_id": sid, "interrupted": await mgr(request).interrupt(sid)}


HISTORY = histcache.HistoryCache()
_extending: dict[str, asyncio.Task] = {}


async def _extend_history(sid: str, target: str) -> None:
    from . import remote as remote_mod
    try:
        await HISTORY.extend(sid, target, lambda t, s: remote_mod.ssh_bytes(t, s, timeout=180, tries=1))
    except Exception as e:  # noqa: BLE001
        log.warning("history extend %s failed: %r", sid[:8], e)
    finally:
        _extending.pop(sid, None)


def _with_openings(request: Request, sid: str, items: list[dict], limit: int, skew: float = 0.0) -> list[dict]:
    """The session's history with the live handoff openings said to the owner in its voice (they are
    not in its transcript as a reply): what the owner heard is what the owner sees (livehandoff.py)."""
    try:
        said = livehandoff._book(request).said_for(sid)
    except Exception as e:  # noqa: BLE001  the history never fails for this
        log.warning("handoff openings for %s: %r", sid[:8], e)
        return items
    return livehandoff.merge_openings(items, said, skew, full=len(items) >= limit)


@app.get("/api/sessions/{sid}/transcript")
async def transcript(sid: str, request: Request, limit: int = 50, since: str | None = None):
    """The last `limit` messages, oldest first; with `since` (the newest item the app keeps),
    only those from that item on (histcache.js merges them)."""
    m = mgr(request)
    info = m.remote_index.get(sid)
    who = quietmode.user_name(m.config_dir)  # "[for <name>]" marker (quietmode.py)
    if info:  # a session on another Mac: its kept history, brought up to date over ssh (histcache.py)
        from . import remote as remote_mod
        import tempfile
        e = await HISTORY.read(sid, info["target"], remote_mod.remote_jsonl_path(info["home"], info["cwd"], sid),
                               remote_mod.ssh_bytes)
        if e is None:  # could not read it: say so, never an empty history (the page retries)
            raise Unavailable(f"couldn't reach {info.get('machine') or info['target']} for the history")
        if not e.buf:
            return []
        with tempfile.NamedTemporaryFile(suffix=".jsonl", delete=False) as f:
            f.write(e.buf)
        try:
            if e.items is not None and e.items_end == e.end and e.items_limit == limit:
                items = [dict(i) for i in e.items]  # parsed already for this end of the file
            else:
                items = await asyncio.to_thread(read_transcript, Path(f.name), limit, who)
                e.items, e.items_end, e.items_limit = [dict(i) for i in items], e.end, limit
            if len(items) < limit and e.start > 0 and sid not in _extending:  # older history: read it after
                _extending[sid] = asyncio.create_task(_extend_history(sid, info["target"]))
            skew = (m.remote_cache.get(info.get("machine")) or {}).get("skew") or 0.0
            items = _with_openings(request, sid, items, limit, skew)  # what a live handoff said in its voice
            items = remote_mod.on_local_clock(items_since(items, since), skew)  # "at": its time on this Mac's clock
            items = quietmode.apply_history(items, quietmode.policy_quiet(m.config_dir, sid, info.get("cwd"), info.get("name")),
                                            quietmode.is_operator(info.get("cwd"), info.get("name")))
            return await images.annotate_history(items, Path(f.name), images.ctx_remote(sid, info))
        finally:
            os.unlink(f.name)
    cwd = (m.meta.get(sid) or {}).get("cwd")
    s = m.sessions.get(sid)
    if s:
        cwd = s.cwd
    path = await asyncio.to_thread(find_session_file, sid, cwd)
    if not path:
        return []
    items = await asyncio.to_thread(read_transcript, path, limit, who)
    items = items_since(_with_openings(request, sid, items, limit), since)  # what a live handoff said in its voice
    name = s.name if s else (m.meta.get(sid) or {}).get("name")
    items = quietmode.apply_history(items, quietmode.policy_quiet(m.config_dir, sid, cwd, name),  # "quiet" replies
                                    quietmode.is_operator(cwd, name))
    return await images.annotate_history(items, path, images.ctx_local(sid, cwd))  # "images" on replies


@app.get("/api/sessions/{sid}/images/{token}")
async def session_image(sid: str, token: str, v: str = "thumb"):
    """An image this session's transcript made or showed (images.py): only by the opaque token
    the bridge minted for it, re-checked, re-encoded and stripped of metadata on every read."""
    return await images.serve(sid, token, v)


LOG_DIR = BRIDGE_DIR / "logs"
CLIENT_LOG_MAX = 5 << 20


@app.post("/api/clientlog")
async def client_log(request: Request):
    """Web client state transitions (mic, VAD, playback, WS), one JSON line per batch in
    logs/client.log, so a stall on the owner's phone can be read from the server."""
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        raise BridgeError("bad JSON")
    rec = {"ts": time.time(), "ip": request.client.host if request.client else None,
           "ua": (request.headers.get("user-agent") or "")[:80], **(body if isinstance(body, dict) else {})}
    path = LOG_DIR / "client.log"
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    try:
        if path.exists() and path.stat().st_size > CLIENT_LOG_MAX:
            os.replace(path, path.with_suffix(".log.1"))
        with open(path, "a") as f:
            f.write(json.dumps(rec)[:200_000] + "\n")
    except OSError as e:
        log.warning("client log write failed: %r", e)
    try:
        from . import wakelog

        wakelog.record(LOG_DIR / "wake-trace.jsonl", rec.get("events"), rec["ip"])
    except Exception as e:  # noqa: BLE001  (the wake trace is a bonus: never fail the log for it)
        log.warning("wake trace write failed: %r", e)
    try:
        HEALTH.feed(rec["ip"], rec["ua"], rec.get("events"), rec["ts"])
        lb = _latest_build()
        HEALTH.compute(CLIENTS.snapshot(lb), lb)  # records status transitions as they happen
    except Exception as e:  # noqa: BLE001
        log.warning("health update failed: %r", e)
    return {"ok": True}


class DeviceReq(BaseModel):
    device_id: str
    name: str = ""


def _device_file(request: Request):
    return mgr(request).config_dir / "active_device.json"


@app.post("/api/device/active")
async def device_active(req: DeviceReq, request: Request):
    """The device the owner is using right now (last tap, key or send). Only that device
    speaks replies; the others show text. Kept on disk so a restart does not forget."""
    rec = {"id": req.device_id[:64], "name": req.name[:40], "t": time.time()}
    request.app.state.active_device = rec
    try:
        _device_file(request).write_text(json.dumps(rec))
    except OSError:
        pass
    return rec


@app.get("/api/device/active")
async def device_active_get(request: Request):
    rec = getattr(request.app.state, "active_device", None)
    if rec is None:
        try:
            rec = json.loads(_device_file(request).read_text())
        except (OSError, ValueError):
            rec = {}
        request.app.state.active_device = rec
    return rec


class ActivityReq(BaseModel):
    client: str
    recording: bool


@app.post("/api/activity")
async def activity(req: ActivityReq, request: Request):
    """The page says whether the owner is talking right now (deploys wait for them)."""
    mgr(request).note_activity(req.client[:64], req.recording)
    return {"ok": True}


@app.get("/api/admin/activity")
async def admin_activity(request: Request):
    """Read only: is the owner talking right now (a page busy: recording, sending, a reply
    playing; a stuck client aside)? fleet.py holds automatic wakes of the operator while
    the owner is."""
    _local_only(request)
    m = mgr(request)
    rec = m.recording_clients()
    return {"recording": bool(rec), "clients": rec, "quiet_for_s": round(min(m.quiet_for(), 1e9), 1)}


class StandbyReq(BaseModel):
    on: bool


_standby = {"on": False, "since": None}


@app.post("/api/standby")
async def set_standby(req: StandbyReq):
    """Voice off (standby) on the owner's phone: kept here so the Mac tray can mirror it."""
    if req.on != _standby["on"]:
        _standby.update(on=req.on, since=int(time.time() * 1000))
    return _standby


@app.get("/api/standby")
async def get_standby():
    return _standby


class MachineReq(BaseModel):
    machine: str
    display: str | None = None
    emoji: str | None = None
    reset: bool = False


def _machines_view(m) -> dict:
    from . import remote as remote_mod
    emoji = remote_mod.machine_emoji(m.config_dir)
    display = remote_mod.machine_display(m.config_dir)
    names = [m.machine] + sorted(set(m.hosts_loader()) | set(m.remote_cache) - {m.machine})
    return {"local": m.machine, "machines": [
        {"machine": n, "display": display.get(n, n), "emoji": emoji.get(n, ""),
         "default_emoji": remote_mod.DEFAULT_EMOJI.get(n, ""), "default_display": n} for n in names]}


_updates_cache: dict = {"at": 0.0, "data": None}


@app.get("/api/fleet/updates")
async def fleet_updates(request: Request):
    """Each Mac's auto-update status (fleet/updater.py), one entry per machine, for Settings.
    Other Macs are read over ssh in parallel; cached 20 s."""
    from . import remote as remote_mod
    if _updates_cache["data"] and time.monotonic() - _updates_cache["at"] < 20:
        return _updates_cache["data"]
    m = mgr(request)
    view = _machines_view(m)
    hosts = m.hosts_loader()
    names = [x["machine"] for x in view["machines"]]
    remote = [n for n in names if n != m.machine and n in hosts]
    got = await asyncio.gather(*(remote_mod.remote_update_status(hosts[n]) for n in remote))
    by = dict(zip(remote, got))
    by[m.machine] = remote_mod.local_update_status()
    data = {"local": m.machine, "machines": [
        dict(by.get(x["machine"], {"unreachable": True}), machine=x["machine"], display=x["display"])
        for x in view["machines"]]}
    _updates_cache.update(at=time.monotonic(), data=data)
    return data


@app.get("/api/machines")
async def get_machines(request: Request):
    """Fleet machines with their display names and emojis (Settings screen)."""
    return _machines_view(mgr(request))


@app.put("/api/machines")
async def put_machine(req: MachineReq, request: Request):
    from . import remote as remote_mod
    m = mgr(request)
    if req.machine not in {x["machine"] for x in _machines_view(m)["machines"]}:
        raise BridgeError(f"unknown machine {req.machine}", status_override=404)
    remote_mod.set_machine(m.config_dir, req.machine, req.display, req.emoji, req.reset)
    return _machines_view(m)


class DefaultsReq(BaseModel):
    voice: str | None = None
    speed: float | None = None
    system_voice: str | None = None


@app.get("/api/voices/defaults")
async def get_voice_defaults(request: Request):
    return mgr(request).voices.defaults


@app.put("/api/voices/defaults")
async def put_voice_defaults(req: DefaultsReq, request: Request):
    return mgr(request).voices.set_defaults(req.voice, req.speed, req.system_voice)


class PinsReq(BaseModel):
    pins: list[dict] = []


@app.get("/api/roster/pins")
async def get_roster_pins(request: Request):
    """Pinned agents for the sessions list, in pinned order (web/pins.js), shared by every device."""
    return mgr(request).pins.get()


@app.put("/api/roster/pins")
async def put_roster_pins(req: PinsReq, request: Request):
    return mgr(request).pins.set(req.pins)


class ReceiptReq(BaseModel):
    turn_id: str
    heard: list[int] = []
    unheard: list[int] = []
    seen: bool | None = None
    muted: bool = False


@app.get("/api/sessions/{sid}/receipts")
async def get_receipts(sid: str, request: Request):
    """What the owner heard or saw of the last few replies (newest last)."""
    return mgr(request).receipts.receipts(sid)


@app.post("/api/sessions/{sid}/receipts")
async def post_receipt(sid: str, req: ReceiptReq, request: Request):
    return mgr(request).receipts.report(sid, req.turn_id, req.heard, req.unheard, req.seen, req.muted)


class VoiceReq(BaseModel):
    voice: str | None = None
    speed: float | None = None
    greeting: str | None = None  # "" clears it; {name} is replaced by the owner's name


@app.get("/api/sessions/{sid}/voice")
async def get_voice(sid: str, request: Request):
    m = mgr(request)
    return m.voices.get(sid, m.cwd_for(sid))


@app.put("/api/sessions/{sid}/voice")
async def put_voice(sid: str, req: VoiceReq, request: Request):
    m = mgr(request)
    out = m.voices.set(sid, req.voice, req.speed, m.cwd_for(sid), req.greeting)
    # Every open page holds the voice it read when it opened the session (web/voicesync.js);
    # tell them now, or an agent's set_session_voice is not heard until a reopen.
    m.broadcast_all({"type": "voice_changed", "session_id": sid, "voice": out.get("voice"), "speed": out.get("speed")})
    return out


@app.websocket("/api/sessions/{sid}/stream")
async def stream(ws: WebSocket, sid: str):
    await ws.accept()
    m = mgr(ws)
    q = m.subscribe(sid)
    snap = m.open_turn(sid)  # same tick as subscribe: no event falls between the two
    if snap:
        q.put_nowait(snap)
    c_ip = ws.client.host if ws.client else None
    c_ua = ws.headers.get("user-agent")
    c_sid = getattr(m, "resolve", lambda x: x)(sid)  # pttpush: which session this phone's stream would speak
    CLIENTS.connect(c_ip, c_ua, c_sid)

    async def pump_out():
        while True:
            await ws.send_json(await q.get())

    async def pump_in():  # heartbeat pings, and detect client close
        while True:
            msg = await ws.receive_text()
            if msg == "ping":
                q.put_nowait({"type": "pong"})
                CLIENTS.touch(c_ip, c_ua, c_sid)  # alive now (pttpush: a live page speaks its own replies)
            elif msg.startswith("{"):
                try:
                    hello = json.loads(msg)
                except ValueError:
                    continue
                if isinstance(hello, dict) and hello.get("type") == "hello":
                    CLIENTS.hello(c_ip, c_ua, hello)

    out_t = asyncio.create_task(pump_out())
    in_t = asyncio.create_task(pump_in())
    try:
        await asyncio.wait({out_t, in_t}, return_when=asyncio.FIRST_COMPLETED)
    except WebSocketDisconnect:
        pass
    finally:
        out_t.cancel()
        in_t.cancel()
        m.unsubscribe(sid, q)
        CLIENTS.disconnect(c_ip, c_ua, c_sid)


app.add_middleware(VersionPrefix)  # outermost: runs before routing and the static mount

# The Action button Shortcut (signed by voice/ios/shortcuts/make_shortcut.py), opened in Safari on
# the iPhone from Settings > Action button: Safari hands a .shortcut file to Shortcuts (Add Shortcut).
SHORTCUTS_DIR = Path(os.environ.get("FLEETVOICE_SHORTCUTS_DIR", BRIDGE_DIR.parent / "ios" / "shortcuts"))


@app.get("/shortcuts/{name}")
def shortcut_file(name: str):
    path = SHORTCUTS_DIR / name
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}\.shortcut", name) or not path.is_file():
        return JSONResponse({"detail": "not found"}, status_code=404)
    return FileResponse(path, media_type="application/octet-stream", filename=name)


# Static web client last, so /api routes win.
app.mount("/native", StaticFiles(directory=str(NATIVE_DIR), check_dir=False), name="native")
app.mount("/", StaticFiles(directory=str(WEB_DIR), html=True, check_dir=False), name="web")
