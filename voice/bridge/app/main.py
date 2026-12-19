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
from . import fbscreen  # feedback screenshots kept 30 days (Dec 12)
from . import reviewscope  # review-code iPhones cannot touch access (Dec 19)
from . import farfiles  # attachments for a session on another Mac (Dec 10)
from . import approvals, devices, newagent
from . import paneprompts, phonemes, procs, restarts, stoptask
from . import menuwatch
from . import shownnames
from . import waiters
from . import heldnotice
from . import remote as remote_mod_mw
from . import addmac
from . import ble
from . import devstatus
from . import histcache
from . import quietmode
from . import pttpush
from . import presented  # the item the app last put in front of him, for the phone's own presses (Dec 9)
from . import remotebutton
from . import appswitch
from . import playsounds
from . import livehandoff
from . import reliabilitylog
from . import spokenlog  # every line said, with its words, kept apart from client.log (Dec 10)
from . import pilesum
from . import fastack
from . import driving
from . import places
from . import dictnames
from . import dictionary
from . import herenow
from . import errands  # errands runs (L-254): errands loops fit only while one is on
from . import macplaces
from . import phonealerts
from . import macdialogs
from . import attention
from . import loopfeed
from . import liveround
from . import poke
from . import looptimes
from . import estimates as estimates_mod  # time estimates in agents' replies, estimates.jsonl (Dec 10)
from . import extensions
from . import listround
from . import linkpair
from . import scoped
from . import staticgz
from . import feedback
from . import sendorigin
from . import cardask
from . import tokenpage
from . import settings as settings_mod
from . import logcap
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
# launchd gives the bridge a soft limit of 256 open files; a page loading ~190 modules at once
# right after a restart passed it (Dec 9, 7:26 PM). Raised here, before anything opens (procs.py).
procs.raise_open_file_limit()
# Startup times (daily report): from this module's import (all of the bridge's imports done but
# its own) to serving, logged on bridge-start as boot_ms.
_IMPORTED_AT = time.time()

BRIDGE_DIR =Path(__file__).resolve().parent.parent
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
    shownnames.bind(app.state.mgr)  # current names for every agent, at the output boundary (Dec 12)
    try:  # F-182: a Grok call's device hold killed outright left the Mac on BlackHole: put it back
        from . import grokpipe
        grokpipe.restore_leftover()
    except Exception:
        pass
    _wire_approvals(app)
    _wire_ble(app)
    _wire_ptt(app)
    if not any(getattr(t, "handoff_tap", False) for t in app.state.mgr.taps):
        app.state.mgr.taps.append(livehandoff.tap(app))  # replies ended: did a handoff's agent offer to send him back
    if not any(getattr(t, "round_gates_tap", False) for t in app.state.mgr.taps):
        app.state.mgr.taps.append(liveround.tap(app))  # replies ended: the round's own-reply gate (roundgates.py)
    if not any(getattr(t, "presented_tap", False) for t in app.state.mgr.taps):
        app.state.mgr.taps.append(presented.tap(app))  # a reply ends the item in front of him (presented.py)
    if not any(getattr(t, "pile_tap", False) for t in app.state.mgr.taps):
        app.state.mgr.taps.append(_pile_summarizer(app.state.mgr))  # a pile of unseen replies: its catch-up summary
    if not any(getattr(t, "estimates_tap", False) for t in app.state.mgr.taps):
        # every finished reply: its time estimates and finishes go to estimates.jsonl (estimates.py)
        app.state.mgr.taps.append(estimates_mod.tap(app.state.mgr, lambda: quietmode.user_name(app.state.mgr.config_dir)))
    cardask.book_for(app)  # its tap: the operator's tagged answers to a card's questions (cardask.py)
    fast = _fast_ack(app.state.mgr)  # the quick acknowledgement of his messages (fastack.py)
    # Silent pop-ups on the phone for the fleet's priority 2 and 3 alerts (phonealerts.py).
    # A prompt alert: the bridge finds that session's row and pane at once (sessions.py prompt_seen).
    app.state.phone_alerts = phonealerts.AlertFeed(broadcast=lambda ev: app.state.mgr.broadcast_all(ev),
                                                   on_prompt=lambda sid: app.state.mgr.prompt_alert(sid))
    # macOS system dialogs waiting on a Mac, as cards the owner can answer (macdialogs.py; settings macDialogCards, macDialogPress).
    macdialogs.wire(app)
    warm = None
    if os.environ.get("FLEETVOICE_NO_WARMUP") != "1":
        warm = asyncio.create_task(proxy.warm_up())
    pruner = fbprune = fdwatch = logwatch = menus = held = None
    if os.environ.get("FLEETVOICE_NO_WARMUP") != "1":  # tests set it: leave real samples alone
        pruner = asyncio.create_task(samples.prune_loop())  # utterance samples: 7 days, 2 GB
        fbprune = asyncio.create_task(fbscreen.prune_loop(lambda: getattr(getattr(app.state, "mgr", None), "config_dir", None)))  # feedback screenshots: 30 days
        fdwatch = asyncio.create_task(procs.watch_open_files())  # warns past 70% of the open-file limit
        logwatch = asyncio.create_task(logcap.watch(BRIDGE_DIR / "logs"))  # launchd logs: 20 MB pieces, past 2 days gzipped to logs/archive (logcap.py)
        paneprompts.agent_key()  # agents on this Mac answer terminal menus with it (fleet MCP)
        liveround.quiet_prepared(app)  # Lightning round prepare replies stored as replies to him: quiet (liveround.py)
        # Sessions stopped at a menu that fires no hook (menuwatch.py): read only, every 5 s (menuwatch.SWEEP_S).
        menus = asyncio.create_task(menuwatch.loop(app.state.mgr, paneprompts.pp.read, remote_mod_mw.ssh), name="menu-watch")
        # A message of his held by a question for 10 minutes: one prompt pop-up (heldnotice.py).
        held = asyncio.create_task(heldnotice.loop(app.state.mgr, _held_alert), name="held-notice")
        phonemes.start()  # the Mac's word-to-sound step for the phone (phonemes.py), warm in ~4 s
        app.state.phone_alerts.start()  # tests leave the live alerts log alone
        fast.boot()  # warm the quick acknowledgement's model only if this Mac used it in the last day
        loopfeed.boot(app)  # the open loops' first read at once, the last copy served until it is done
    # Messages accepted before a restart and not yet in their terminal: resume, in order.
    # Then the sessions this bridge was hosting when it stopped: started again (hosted.py).
    async def _resume(m):
        await m.resume_pending()
        await m.resume_hosted()
    resume = asyncio.create_task(_resume(app.state.mgr))
    app.state.startup = (time.monotonic(), resume)  # /api/health "starting" (bridge_starting)
    # Receipts for every session (followall.py, A9): the bridge follows every session it could
    # relay, so replies of sessions no page opened reach the notices and Lightning round.
    follow_all = None
    if os.environ.get("FLEETVOICE_NO_WARMUP") != "1" and os.environ.get("FLEETVOICE_FOLLOW_ALL", "1") != "0":
        follow_all = asyncio.create_task(app.state.mgr.follow_all_loop(), name="follow-all")
    live = os.environ.get("FLEETVOICE_NO_WARMUP") != "1"  # tests leave the live reliability log alone
    if live:
        reliabilitylog.note("bridge-start", pid=os.getpid(), boot_ms=int((time.time() - _IMPORTED_AT) * 1000))
    try:
        yield
    finally:
        if live:  # a drain in the last 3 min: a deploy; otherwise launchd, a crash guard or by hand
            reliabilitylog.note("bridge-stop", pid=os.getpid(), drained=app.state.mgr.draining
                                or time.time() - _LAST_DRAIN[0] < 180)
        resume.cancel()
        if pruner:
            pruner.cancel()
        if fbprune:
            fbprune.cancel()
        if follow_all:
            follow_all.cancel()
        if fdwatch:
            fdwatch.cancel()
        if logwatch:
            logwatch.cancel()
        if menus:
            menus.cancel()
        if held:
            held.cancel()
        if warm:
            warm.cancel()
        await app.state.mgr.shutdown()
        await fast.stop()  # the warm model goes with the bridge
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
app.include_router(macdialogs.router)  # Mac system dialogs a fleet look found; pressed only by the owner's tap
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
app.include_router(presented.router)  # the page reports the item it put in front of him (presented.py)
app.include_router(remotebutton.router)  # Flic and other HTTP buttons run a button action on the page
app.include_router(appswitch.router)  # an agent switches the session the app views (switch_app_session)
app.include_router(playsounds.router)  # an agent plays him named app sounds (play_sounds, L-192)
app.include_router(livehandoff.router)  # trial: an agent passes the owner to another session and gets him back (hand_to)
app.include_router(driving.router)  # driving mode on or off from a Shortcuts automation (a button key)
app.include_router(places.router)  # named places the iPhone watches; arrive / leave events go to agents
app.include_router(dictnames.router)  # the fleet's names list for the phone's transcriber (dictnames.py)
app.include_router(dictionary.router)  # the dictionary screen and its Yes from an edit (dictionary.py)
app.include_router(herenow.router)  # where he is now: his contexts (voice, screen, desk, shop) for the round's filter
app.include_router(errands.router)  # his errands run: GET/POST /api/errands (errands.py, L-254)
app.include_router(macplaces.router)  # where each Mac is (learned from his phone, or unknown) and whether he is with it
app.include_router(phonealerts.router)  # the fleet's priority 2 and 3 alerts as silent phone pop-ups
app.include_router(attention.router)  # an agent that needs him is announced by voice (attention.py)
app.include_router(loopfeed.router)  # Lightning round loops: open loops that wait on him (loopfeed.py, setting rapidLoops)
app.include_router(liveround.router)  # the live Lightning round: agents prepare their own openings (liveround.py, L-240)
app.include_router(poke.router)  # Poke agents: the Flow button's hold menu asks agents what they need (poke.py)
app.include_router(looptimes.router)  # loop timers: his measured time per loop, loop-times.jsonl (looptimes.py)
app.include_router(estimates_mod.router)  # time estimates: the one line and spoken summary (estimates.py)
app.include_router(listround.router)  # the list round: his own lists, one item at a time (listround.py, setting listRound)
app.include_router(linkpair.router)  # connect an iPhone by QR code from this Mac's own pages (owner at the Mac only)
app.include_router(scoped.router)  # scoped clients (CompanionApp): one agent, four routes, minted only by the owner
app.include_router(feedback.router)  # feedback notes: a hold on the agent's name, his note to the setting's session (feedback.py)
app.include_router(cardask.router)  # Ask about this: a text chat with the operator inside a prompt card (cardask.py, L-211)
app.include_router(waiters.router)  # who waits on him: fleet says waiting vs what this bridge offers (waiters.py, L-299)
app.include_router(tokenpage.router)  # the token audit page, read only: "Where the usage went" (tokenpage.py, V-157)
app.include_router(extensions.router)  # GET /api/extensions and each extension's page files at /x/<name>/
for _r in extensions.routers():  # the routes extensions add (their bridge_ext.py, extensions/README.md)
    app.include_router(_r)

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
    # Pairing a device is asked on every Mac's screen, so he can confirm where he sits.
    extra = ["--all-macs"] if kind == "pair_device" else []
    out = await _fleet(["ask-approval", *extra, "--kind", kind, "--title", title, "--requested-by",
                        requested_by, "--timeout", str(timeout), question], timeout + 60)
    try:
        return json.loads(out.strip().splitlines()[-1])
    except (ValueError, IndexError):
        return {"outcome": "error", "detail": "fleet ask-approval gave no answer"}


async def _held_alert(text: str, sid: str) -> None:
    """heldnotice.py: the fleet's prompt pop-up for a session holding a message of his."""
    await _fleet(["alert", text, "--priority", "2", "--source", sid, "--kind", "prompt"], 30)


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


app.state.client_ask = fleet_ask  # a scoped client's pairing is a fleet approval too (scoped.py)


def _wire_ptt(app) -> None:
    """Push to Talk replies on a locked phone (pttpush.py, apns.py): an Apple push when the
    reply to his Lock Screen message is ready and the phone is away. No key: nothing sent."""
    app.state.ptt = pttpush.wire(app.state.mgr, app.state.devices, presence=pttpush.presence_from(CLIENTS))


def _wire_ble(app) -> None:
    """Bluetooth lab (ble.py): commands go to the pinned lab phone (bleLabDevice) when set, else to
    the phone the owner is using (the active device). Routing never changes the active device."""
    m = app.state.mgr

    def active() -> dict:
        rec = getattr(app.state, "active_device", None)
        if rec is None:
            try:
                rec = json.loads((m.config_dir / "active_device.json").read_text())
            except (OSError, ValueError):
                rec = {}
        return rec if isinstance(rec, dict) else {}
    def lab_device() -> str:  # app setting bleLabDevice: the pinned lab phone (settings.py)
        from .settings import SettingsStore
        return str(SettingsStore(Path(m.config_dir) / "settings.json").value("bleLabDevice") or "")
    app.state.ble = ble.BleHub(m.config_dir, active_device=active, lab_device=lab_device)
    # Which build each device runs (devstatus.py): marks the active one with the same answer.
    app.state.devstatus = devstatus.DeviceStatusBook(m.config_dir / "device_status.json", active_device=active)
    # Remote buttons (remotebutton.py): a Flic press over HTTP runs a button action on the active page.
    remotebutton.wire(app, m.config_dir, broadcast=lambda ev: app.state.mgr.broadcast_all(ev), active_device=active)
    # Agent switches (appswitch.py): put the owner on the line with another session, on the active page.
    appswitch.wire(app, broadcast=lambda ev: app.state.mgr.broadcast_all(ev), active_device=active)
    # Named sounds (playsounds.py): an agent plays him app sounds with spoken labels, on the active page.
    playsounds.wire(app, broadcast=lambda ev: app.state.mgr.broadcast_all(ev), active_device=active)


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
    # Extension page files (/x/<name>/..., extensions.py) are part of the page: a change in one is a
    # new version too, so the phone reloads. With no extension the hash is the same as before.
    for rel, path in extensions.web_files():
        try:
            st = os.stat(path)
        except OSError:
            continue
        h.update(f"{rel}:{st.st_mtime_ns}:{st.st_size};".encode())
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


# Right after a start the bridge is still bringing itself up (the phonemes worker, the warm-up,
# resumed messages and hosted sessions, relays for the pages that reconnect). A page that sees a new
# build waits until this is over before it reloads and asks for ~190 files at once (Dec 9, 7:26 PM:
# a reload 7 s after a start got 24 modules answered 500). Settled after STARTUP_SETTLE_S once the
# resume is done, and never later than STARTUP_MAX_S.
STARTUP_SETTLE_S = 8.0
STARTUP_MAX_S = 30.0


def bridge_starting(app_, now: float | None = None) -> bool:
    st = getattr(app_.state, "startup", None)
    if not st:
        return False
    at, resume = st
    age = (time.monotonic() if now is None else now) - at
    if age < STARTUP_SETTLE_S:
        return True
    if age >= STARTUP_MAX_S:
        return False
    return resume is not None and not resume.done()


# The data API's version, for a store copy of the iPhone app, whose page is built into the app
# (voice/web/bundlefit.js): it works with a range of these and otherwise asks, in one plain
# sentence, to update the Mac or the app. Raise it only when a change breaks an older page
# (a path removed or a field's meaning changed), and raise the page's range with it.
API_VERSION = 1


@app.get("/api/health")
async def health(request: Request):
    m = request.app.state.mgr
    return {"bridge": "ok", "api_version": API_VERSION, "voice_service": await proxy.voice_service_ok(),
            "web_version": web_version(), "web_built": int(_built_at * 1000) or None, "draining": m.draining,
            "web_release": WEB_DIR == RELEASE_WEB, "starting": bridge_starting(request.app)}


def _local_only(request: Request) -> None:
    host = request.client.host if request.client else ""
    if host not in ("127.0.0.1", "::1", "localhost", "testclient"):
        raise BridgeError("admin endpoints are local only", status_override=403)


@app.post("/api/admin/drain")
async def drain(request: Request, timeout: float = 30.0, quiet: float = 0.0, quiet_timeout: float = 900.0,
                at_cap: str = "defer", commit: str = "", reason: str = ""):
    """Called by scripts/deploy.sh before a restart: optionally wait for `quiet` seconds
    without voice activity (up to quiet_timeout, max 15 min), then finish in-flight
    turns and warn clients. Never while the owner is recording or a reply is playing: past
    the cap it defers ({"deferred": true}) or, with at_cap=gap, waits for his next gap.
    While it waits for quiet every page shows "Update now" (commit: the build's short id, reason:
    what waits); his press (POST /api/deploy/release) ends the wait at once."""
    _local_only(request)
    m = mgr(request)
    t0 = time.time()
    refused0 = m.drain_refused
    reliabilitylog.note("drain-start", quiet=quiet, at_cap=at_cap, commit=commit[:12] or None)  # a deploy wants a restart
    out = await m.drain(timeout=min(max(timeout, 0.0), 60.0), quiet=min(max(quiet, 0.0), 600.0),
                        quiet_timeout=min(max(quiet_timeout, 0.0), 900.0),
                        at_cap="gap" if at_cap == "gap" else "defer", commit=commit[:12], reason=reason[:120])
    _LAST_DRAIN[0] = time.time()
    # His sends refused while it drained ("Not sent yet: the Mac is updating"), and how it ended.
    reliabilitylog.note("drain-end", ms=int((time.time() - t0) * 1000), deferred=bool(out.get("deferred")),
                        refused=m.drain_refused - refused0, waited_s=out.get("waited_s"),
                        quiet_wait_s=out.get("quiet_wait_s"), recording=len(out.get("still_recording") or []),
                        busy=len(out.get("still_busy") or []), round_gap=bool(out.get("round_gap")),
                        released_by=(out.get("released") or {}).get("by"),
                        release_waited_ms=(out.get("released") or {}).get("after_recording_ms"))
    return out


class DeployReleaseReq(BaseModel):
    by: str | None = None  # an agent: "agent:<session or persona>" (with the bridge agent key)
    why: str | None = None  # an agent: his words it acts on
    client: str | None = None  # the page's client id (its activity reports)


@app.post("/api/deploy/release")
async def deploy_release(req: DeployReleaseReq, request: Request):
    """His "Update now" while a deploy waits for its quiet gap (the owner, Dec 9, 2026)
    the drain stops waiting for quiet and goes on to
    its normal finish; under an open recording it goes the moment that recording ends. Only a
    paired device (Authorization: Device <token>) or an agent on this Mac (the bridge agent key, the
    fleet's update_now tool, which takes his words). Nothing waiting: {"released": false}."""
    dev = devices.require_device(request) if getattr(request.app.state, "devices", None) else None
    who = f"device:{dev.get('name') or dev.get('id')}" if dev else None
    if not who:
        try:
            ag = paneprompts._agent(request, req.by)
        except paneprompts.Refused as e:
            return JSONResponse(status_code=e.status, content={"detail": e.detail, **e.extra})
        who = ag["id"] if ag else None
    if not who:
        log.info("Update now refused: not a paired device or an agent on this Mac")
        reliabilitylog.note("deploy-release-refused")
        return devices._unpaired()
    m = mgr(request)
    out = m.release_deploy_wait(who, (req.why or "")[:200])
    reliabilitylog.note("deploy-release", by=who, released=bool(out.get("released")), commit=out.get("commit"),
                        waited_s=out.get("waited_s"), recording=out.get("recording"), client=(req.client or "")[:64] or None)
    return out


_LAST_DRAIN = [0.0]  # when the last drain ended (a bridge-stop soon after it is a deploy's restart)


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
    reliabilitylog.note("undrain")
    return {"draining": False}


@app.get("/api/sessions")
async def list_sessions(request: Request, archived: bool = False, hidden: bool = False):
    """The roster. ?archived=1 also lists archived scratch sessions (`archived: true`). Each row
    carries `unheard`: the session's unheard set and its pile (pilesum.py brief), so an arrival on
    the page decides from memory, never a request (the summary overhaul, Dec 6).
    The fleet's hidden agents (the operator's support agent) are left out unless ?hidden=1:
    only the fleet's own agent tools ask for them (answering its terminal prompt)."""
    rows = await mgr(request).roster(archived)
    if not hidden and isinstance(rows, list):
        rows = sessions_mod.public_rows(rows)
    try:
        piles = _piles(request)
        for r in rows if isinstance(rows, list) else []:
            sid = r.get("session_id") if isinstance(r, dict) else None
            if sid:
                r["unheard"] = piles.brief(sid)
    except Exception as e:  # noqa: BLE001 - the roster never fails for it
        log.warning("unheard brief failed: %r", e)
    return rows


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


class MuteReq(BaseModel):
    muted: bool
    by: str | None = None
    device: str | None = None


@app.post("/api/sessions/{sid}/mute")
async def mute_session(sid: str, req: MuteReq, request: Request):
    """Mute or unmute a session (F-178, fleet/mute.py): the row menu's and the header's Mute /
    Unmute. Stored on its persona record on its own Mac (fleet.py mute), so every device sees it
    at its next list read. 404: no such session; 409: not a fleet agent (nothing to store it on)."""
    m = mgr(request)
    sid = m.resolve(sid)
    rows = await m.roster(archived=True)
    row = next((r for r in rows if r.get("session_id") == sid), None)
    if row is None:
        raise BridgeError("no such session", status_override=404)
    name = str(row.get("persona") or "").strip()
    if not name:
        raise BridgeError("only a fleet agent can be muted", status_override=409)
    args = ["mute", name, "on" if req.muted else "off"]
    if row.get("machine"):
        args += ["--machine", str(row["machine"])]
    try:
        out = await _fleet(args, 60)
        res = json.loads(out.strip().splitlines()[-1])
    except (ValueError, IndexError, asyncio.TimeoutError):
        res = {"ok": False, "why": "the fleet did not answer"}
    log.info("mute %s %s by %s: %s", name, req.muted, _who(request, req.by, req.device), res.get("ok"))
    if res.get("ok"):
        try:
            await m.refresh_remote(force=True)
        except Exception:  # noqa: BLE001  the next list read follows anyway
            pass
    return {"ok": bool(res.get("ok")), "session_id": sid, "muted": res.get("muted", req.muted),
            "leader": res.get("leader"), "note": res.get("note") or res.get("why") or ""}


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
    brief: bool = False  # a "Briefly" message: the one-line note after his words (brief.py)
    said_at: float | None = None  # when he said it (ms): a late arrival is dated (latenote.py)
    talk_at: float | None = None  # when his talk or typing for it began (ms): the send cut (pilesum.py)


def _note_talk(m, sid: str, turn_id: str, talk_at_ms: float | None) -> None:
    """When his talk for this message began (the phone's talk_at, ms), for the send cut (receipts.py
    note_talk). Ignored unless plausible: at most 15 minutes before now and not in the future."""
    try:
        at = float(talk_at_ms or 0) / 1000.0
        now = time.time()
        if not turn_id or not (now - 900 <= at <= now + 5):
            return
        m.receipts.note_talk(m.resolve(sid), turn_id, at)
    except Exception as e:  # noqa: BLE001 - a send never fails for it
        log.warning("talk_at note failed: %r", e)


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


# Client message ids whose first post is being handled right now (before the delivery ledger has
# them): a retry of one is answered from it, never handled a second time (send below).
_SENDS_IN_HAND: set[str] = set()


@app.post("/api/sessions/{sid}/send", status_code=202)
async def send(sid: str, req: SendReq, request: Request):
    m = mgr(request)
    t_his = time.time()  # his message, for the round's freshness gate (liveround.heard): before it reaches the agent
    if proxy.ptt_command(req.utterance_id, req.text):
        # "Hey Command, ..." recorded by the phone's own Push to Talk (locked, or the page gone):
        # a command, never typed to an agent. Refused for good: the phone keeps it as not sent
        # (its failure note) and the page shows it with Send when it is back.
        log.info("send: Push to Talk command, not sent to %s", sid[:8])
        raise BridgeError("Not sent: \"Hey Command\" commands run in the app.", status_override=422, code="command")
    # The phone's own Push to Talk whose whole recording was "Hey <agent>" or "Go to <agent>"
    # (locked or in the background): a switch, never a message (proxy.ptt_bare_wake, 2026-12-09).
    bare = proxy.ptt_bare_wake(request.app, sid, req.utterance_id or req.message_id, req.text)
    if bare:
        log.info("send: Push to Talk bare wake from %s, nothing sent (%s)", sid[:8], bare["wake_switch"]["result"])
        return bare
    # The phone's own Push to Talk that began "Hey <agent>, ...": the words after the name go
    # to that agent (proxy.ptt_wake_route; the page does this itself for its own talks).
    # "Briefly <agent>, ..." (or "Briefly, ..." for the agent it talks to) also gets the one-line note.
    routed = proxy.ptt_wake_route(sid, req.utterance_id, req.text)
    if routed:
        log.info("send: Push to Talk wake, %s -> %s%s", sid[:8], routed[0][:8], " (brief)" if routed[2] else "")
        sid, req = routed[0], req.model_copy(update={"text": routed[1], "brief": req.brief or routed[2]})
    if not (routed and routed[3]):
        # No agent named: a press the phone sent goes to the agent of a bare wake he said while
        # away, until the page has applied it (proxy.ptt_redirect).
        to = proxy.ptt_redirect(request.app, sid, req.utterance_id)
        if to != sid:
            log.info("send: Push to Talk press for %s goes to %s (his wake switch, page not back yet)", sid[:8], to[:8])
            sid = to
    ref = req.message_id or req.utterance_id
    known = m.delivery.find(ref) if ref else None
    if known:
        return _send_answer(m, known["turn_id"], ref, duplicate=True)
    dup = m.duplicate_of(sid, req.utterance_id, req.text)
    if dup:
        return _send_answer(m, dup, None, duplicate=True)
    if ref and ref in _SENDS_IN_HAND:
        # A retry of this message while its first post is still being handled here (the phone gave up
        # on that one after its own limit, web delivery.js SEND_TIMEOUT_MS, e.g. during a copy of its
        # attachments to another Mac): it is in hand, never handled twice (no second copy, no second
        # quick spoken ack). The phone asks /api/delivery about it and posts again if it never arrives.
        log.info("send: message %s to %s is already being handled, repeat answered from it", ref, sid[:8])
        return {"turn_id": None, "state": "queued", "duplicate": True, "in_hand": True, "session_id": m.resolve(sid)}
    if ref:
        _SENDS_IN_HAND.add(ref)
    try:
        try:
            paths = [uploads.resolve_attachment(p) for p in req.attachments]
        except uploads.UploadError as e:
            raise BridgeError(str(e))
        # The item the app last put in front of him there (presented.py, Dec 9, 1:53 PM): a press the phone
        # sent itself carries it as the page would; any message ends it.
        native_ptt = bool(req.utterance_id and proxy._ptt_uids.get(req.utterance_id))
        if native_ptt:  # named in its record (never makes it paired): the phone's own Push to Talk
            sendorigin.hint(request.scope, "phone Push to Talk (native)")
        words = presented.attach(request.app, sid, req.text.strip(), native_ptt)
        # Attachments ride in the text as absolute paths: Claude Code Reads them. A session on another
        # Mac gets them copied there first and its paths in the text (farfiles.py, Dec 10); a copy that
        # fails never holds the message: it goes with a line saying so, and the copy is tried again.
        far = await farfiles.deliver(m, sid, paths)
        text = far.apply("\n".join(x for x in (words, uploads.attachment_line(paths)) if x))
        uploads.record_sent(m.resolve(sid), paths)  # whose files these are, for the consult tool
        tid = await m.send(sid, text, req.utterance_id, **({"message_id": req.message_id} if req.message_id else {}),
                           **({"brief": True} if req.brief else {}), **({"said_at": req.said_at} if req.said_at else {}))
    finally:
        if ref:
            _SENDS_IN_HAND.discard(ref)  # from here the delivery ledger knows it (m.delivery.find)
    _note_talk(m, sid, tid, req.talk_at)  # a reply that came while he was recording is after his message
    livehandoff.heard_talk(request.app, m.resolve(sid), req.text)  # his words: the handoff return rules, his ask
    liveround.heard(request.app, m.resolve(sid), t_his, req.text)  # a ready round opening older than this is never said (gate 1)
    _fast_ack(m).on_send(m.resolve(sid), req.text, tid, brief=req.brief)  # one short spoken line now (fastack.py)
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
    and HEIC becomes JPEG; a video gets still frames beside it (videos.py). Returns
    {path, url, name, size, image, width, height} (a video adds video, frames)."""
    limit = uploads.max_bytes(file.filename, file.content_type)  # a video may be larger (videos.py)
    if int(request.headers.get("content-length") or 0) > limit + 1_000_000:
        raise BridgeError(uploads.too_large(limit), status_override=413)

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


@app.post("/api/uploads/redeliver")
async def redeliver_uploads(request: Request):
    """Try every attachment copy to another Mac that failed again now (farfiles.py):
    {"landed", "failed", "left"}."""
    return await farfiles.redeliver(mgr(request))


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
    by: str | None = None
    device: str | None = None


@app.post("/api/sessions/{sid}/control")
async def control(sid: str, req: ControlReq, request: Request):
    # by: who pressed it, for the clear start log (fleet/clearstart.py)
    return await mgr(request).control(sid, req.action, req.value,
                                      by=f"the app's Clear context ({_who(request, req.by, req.device)})")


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
    """The session's history with the live handoff openings said to him in its voice (they are
    not in its transcript as a reply): what he heard is what he sees (livehandoff.py)."""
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
                                            quietmode.is_operator(info.get("cwd"), info.get("name")), who,
                                            long_ack=quietmode.long_ack_on(m.config_dir))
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
                                    quietmode.is_operator(cwd, name), who, long_ack=quietmode.long_ack_on(m.config_dir))
    return await images.annotate_history(items, path, images.ctx_local(sid, cwd))  # "images" on replies


@app.get("/api/sessions/{sid}/images/{token}")
async def session_image(sid: str, token: str, request: Request, v: str = "thumb"):
    """An image this session's transcript made or showed, or a file its agent sent (images.py):
    only by the opaque token the bridge minted for it, re-checked on every read (an image
    re-encoded and stripped of metadata). Each serve is logged with who asked."""
    who = request.client.host if request.client else ""
    return await images.serve(sid, token, v, who=who)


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
    try:  # the shell's own speech ("spoken" events, with words): to the spoken log, never client.log
        rec["events"] = spokenlog.divert(rec.get("events"), rec["ip"], rec["ua"], rec["ts"])
    except Exception as e:  # noqa: BLE001
        log.warning("spoken divert failed: %r", e)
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
    try:  # the unusable moments, kept 8 days for the daily reliability report (reliabilitylog.py)
        reliabilitylog.record(rec.get("events"), rec["ip"], now=rec["ts"], ua=rec["ua"])
    except Exception as e:  # noqa: BLE001
        log.warning("reliability log write failed: %r", e)
    try:
        HEALTH.feed(rec["ip"], rec["ua"], rec.get("events"), rec["ts"])
        lb = _latest_build()
        HEALTH.compute(CLIENTS.snapshot(lb), lb)  # records status transitions as they happen
    except Exception as e:  # noqa: BLE001
        log.warning("health update failed: %r", e)
    return {"ok": True}


@app.post("/api/spoken")
async def spoken_log(request: Request):
    """A batch of the spoken log from a page (web/spokenlog.js): every line it queued, said, cut,
    dropped, refused or held, with the words. Kept apart from client.log, local to this Mac
    (spokenlog.py). Fire and forget for the page: a bad batch is dropped, never an error it waits on."""
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return {"ok": False}
    n = spokenlog.record_page(body, request.client.host if request.client else None,
                              request.headers.get("user-agent"))
    return {"ok": True, "n": n}


class DeviceReq(BaseModel):
    device_id: str
    name: str = ""
    kind: str = ""  # phone, mac, desktop or tablet (web/mirror.js deviceKind): a Mac adds desk (herenow.py)


def _device_file(request: Request):
    return mgr(request).config_dir / "active_device.json"


@app.post("/api/device/active")
async def device_active(req: DeviceReq, request: Request):
    """The device the owner is using right now (last tap, key or send). Only that device
    speaks replies; the others show text. Kept on disk so a restart does not forget."""
    rec = {"id": req.device_id[:64], "name": req.name[:40], "t": time.time()}
    kind = "".join(ch for ch in req.kind.lower() if ch.isalpha())[:12]
    if kind:
        rec["kind"] = kind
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
    # The phone's session rides this 4 s read for a computer mirroring the iPhone (web/mirror.js, V-132).
    try:
        pv = livehandoff.phone_view_for(request.app)
    except Exception:  # noqa: BLE001 - the floor answer never fails on the mirror's part
        pv = None
    return {**(rec if isinstance(rec, dict) else {}), "phone_view": pv}


class ActivityReq(BaseModel):
    client: str
    recording: bool
    voice: bool | None = None  # the same without "waiting for a reply" (a Lightning round's deploy gap)
    talk: bool | None = None  # his open recording only, no reply playing (what his Update now waits for)


@app.post("/api/activity")
async def activity(req: ActivityReq, request: Request):
    """The page says whether the owner is talking right now (deploys wait for him)."""
    mgr(request).note_activity(req.client[:64], req.recording, req.voice, req.talk)
    return {"ok": True}


@app.get("/api/admin/activity")
async def admin_activity(request: Request):
    """Read only: is the owner talking right now (a page busy: recording, sending, a reply
    playing; a stuck client aside)? fleet.py holds automatic wakes of the operator while
    he is."""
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
    """Fleet machines with their display names and emojis (Settings screen), and where each is now
    (macplaces.py, Dec 10: place shop, home, place or unknown, learned from his phone; last_seen; with_him;
    never an address)."""
    view = _machines_view(mgr(request))
    try:
        mp = macplaces.now_view(request)
        by = {x["machine"]: x for x in mp.get("machines") or []}
        for x in view["machines"]:
            p = by.get(x["machine"])
            if p:
                x.update(place=p["place"], place_name=p.get("name") or "", last_seen=p.get("last_seen"), with_him=p.get("with_him"),
                         checked_s_ago=p.get("checked_s_ago"))
        view["owner"] = mp.get("him") or {}
    except Exception as e:  # noqa: BLE001  the names still show
        log.warning("machines: places unreadable: %s", type(e).__name__)
    return view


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
    m = mgr(request)
    out = m.voices.set_defaults(req.voice, req.speed, req.system_voice)
    if req.speed is not None:  # the one speed for every agent: every open page takes it now
        m.broadcast_all({"type": "speed_changed", "speed": out.get("speed")})
    return out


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


@app.get("/api/receipts/latest")
async def get_receipts_latest(request: Request, window: float | None = None):
    """Every session's receipts in one answer (receipts.py latest), for the page's Lightning
    round backlog. window: seconds (default 48 h, 60 s to 7 days). ETag: the store's change
    token; If-None-Match with the current token gets a 304 and no body."""
    from .receipts import LATEST_WINDOW_S
    w = max(60.0, min(float(window or LATEST_WINDOW_S), 7 * 86400.0))
    store = mgr(request).receipts
    piles = _piles(request)
    # The unheard sets ride along (pilesum.py brief): the token moves with a summary made, too.
    token = f"{store.token(w)}-p{piles.version}"
    etag = f'W/"{token}"'
    if etag in [x.strip() for x in (request.headers.get("if-none-match") or "").split(",")]:
        return Response(status_code=304, headers={"ETag": etag, "Cache-Control": "no-cache"})
    body = store.latest(w)
    body["version"] = token
    try:
        body["unheard"] = {sid: piles.brief(sid) for sid in body.get("sessions", {})}
    except Exception as e:  # noqa: BLE001 - the backlog never fails for it
        log.warning("unheard brief failed: %r", e)
    return JSONResponse(body, headers={"ETag": etag, "Cache-Control": "no-cache"})


def _pile_summarizer(m) -> pilesum.PileSummarizer:
    """The catch-up summary of a pile (pilesum.py), fed by every session's events."""
    def agent_name(sid: str) -> str:
        row = next((r for r in getattr(m, "_last_rows", []) or [] if r.get("session_id") == sid), None)
        return (row or {}).get("name") or ((m.meta.get(sid) or {}).get("name")) or "the agent"

    def last_message(sid: str) -> str:
        """His newest message to a session on this Mac, from its transcript ("" elsewhere)."""
        if sid in m.remote_index:
            return ""
        s = m.sessions.get(sid)
        cwd = s.cwd if s else (m.meta.get(sid) or {}).get("cwd") or m._cwd_by_sid.get(sid)
        path = find_session_file(sid, cwd)
        if not path:
            return ""
        for it in reversed(read_transcript(path, 40, quietmode.user_name(m.config_dir))):
            t = str(it.get("text") or "").strip()
            if it.get("role") == "user" and t and not t.startswith(("[fleet", "[operator", "<")):
                return t
        return ""

    return pilesum.PileSummarizer(m.receipts, m.config_dir, name=lambda: quietmode.user_name(m.config_dir),
                                  agent_name=agent_name, last_message=last_message,
                                  on=lambda: pilesum.enabled(m.config_dir))


def _fast_ack(m) -> fastack.FastAck:
    """The quick acknowledgement (fastack.py): one per manager, also its tap (the agent's own text,
    for the race)."""
    for t in m.taps:
        if getattr(t, "fast_ack_tap", False):
            return t
    t = fastack.FastAck(m, m.config_dir)
    m.taps.append(t)
    return t


def _piles(request: Request) -> pilesum.PileSummarizer:
    for t in mgr(request).taps:
        if getattr(t, "pile_tap", False):
            return t
    t = _pile_summarizer(mgr(request))
    mgr(request).taps.append(t)
    return t


class FastAckHeardReq(BaseModel):
    turn: str


@app.post("/api/sessions/{sid}/fast-ack/heard")
async def post_fast_ack_heard(sid: str, req: FastAckHeardReq, request: Request):
    """The page spoke the quick acknowledgement of this turn (fastack.py): the agent's headline
    for it is shown, not spoken (relay.Follower, no double line)."""
    m = mgr(request)
    return {"ok": _fast_ack(m).page_spoke(m.resolve(sid), req.turn)}


@app.get("/api/sessions/{sid}/pile")
async def get_pile(sid: str, request: Request):
    """The session's pile of unseen replies and its catch-up summary (pilesum.py state)."""
    return _piles(request).state(sid)


class PileHeardReq(BaseModel):
    hash: str
    turns: list[str] | None = None  # a bubble made on the phone (replies newer than the bridge's list)


@app.post("/api/sessions/{sid}/pile/heard")
async def post_pile_heard(sid: str, req: PileHeardReq, request: Request):
    """He heard the pile's summary to the end: its replies count as heard."""
    return _piles(request).heard(sid, req.hash, req.turns)


@app.post("/api/sessions/{sid}/receipts")
async def post_receipt(sid: str, req: ReceiptReq, request: Request):
    return mgr(request).receipts.report(sid, req.turn_id, req.heard, req.unheard, req.seen, req.muted)


class VoiceReq(BaseModel):
    voice: str | None = None
    speed: float | None = None
    greeting: str | None = None  # "" clears it; {name} is replaced by his name


@app.get("/api/sessions/{sid}/voice")
async def get_voice(sid: str, request: Request):
    m = mgr(request)
    return m.voices.get(sid, m.cwd_for(sid))


@app.put("/api/sessions/{sid}/voice")
async def put_voice(sid: str, req: VoiceReq, request: Request):
    m = mgr(request)
    out = m.voices.set(sid, req.voice, req.speed, m.cwd_for(sid), req.greeting)
    # Every open page holds the voice it read when it opened the session (web/voicesync.js);
    # tell them now, or an agent's set_session_voice is not heard until a reopen (2026-11-28).
    m.broadcast_all({"type": "voice_changed", "session_id": sid, "voice": out.get("voice"), "speed": out.get("speed")})
    return out


@app.websocket("/api/grok/voice")
async def grok_voice(ws: WebSocket):
    """F-180 Grok voice pipe (app/grokpipe.py): refused unless grokEnabled and grokVoicePipe."""
    from . import grokpipe
    from .settings import SettingsStore
    await ws.accept()
    store = SettingsStore(Path(mgr(ws).config_dir) / "settings.json")
    on, why = grokpipe.allowed(store.value)
    if not on:
        await ws.send_text(json.dumps({"t": "off", "why": why}))
        await ws.close()
        return
    pipe = grokpipe.Pipe(grokpipe.backend_for(store.value), log=lambda kind, **kw: log.info("%s %s", kind, kw))
    try:
        await pipe.run(ws)
    except Exception as e:  # a device missing, the helper not built: said to the phone plainly
        try:
            await ws.send_text(json.dumps({"t": "error", "why": str(e)[:200]}))
            await ws.close()
        except Exception:
            pass


@app.get("/api/grok/chat")
async def grok_chat(request: Request):
    """The Grok Bot chat, read only from the app's own store on this Mac (app/grokchat.py), for
    the Grokbot stop: {on, found, name, open, items}. Off unless grokEnabled. Counts only logged."""
    from . import grokchat
    from .settings import SettingsStore
    store = SettingsStore(Path(mgr(request).config_dir) / "settings.json")
    out = await asyncio.to_thread(grokchat.served, store.value)
    log.debug("grok-chat items=%d open=%s", len(out.get("items") or []), out.get("open"))
    return JSONResponse(out, headers={"Cache-Control": "no-store"})


@app.websocket("/api/sessions/{sid}/stream")
async def stream(ws: WebSocket, sid: str):
    await ws.accept()
    m = mgr(ws)
    q = m.subscribe(sid)
    snap = m.open_turn(sid)  # same tick as subscribe: no event falls between the two
    if snap:
        q.put_nowait(snap)
    if getattr(m, "deploy_wait", None):  # a deploy waiting for his quiet gap: this page shows "Update now" too
        q.put_nowait(m.deploy_wait_event())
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


app.add_middleware(sendorigin.Bind)  # the request a send came from, for its record (sendorigin.py, L-203 step 2)
app.add_middleware(scoped.ScopedClientGate)  # a Client credential reaches only its own routes (scoped.py)
app.add_middleware(reviewscope.ReviewScopeGate)  # a review-code iPhone cannot touch access (reviewscope.py)
app.add_middleware(staticgz.StaticGzip)  # the page's own js, css and html gzipped, once per version (staticgz.py)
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


def native_dir_ready(path: Path) -> Path:
    """Make sure the OTA folder exists, so a Mac with no published phone build answers 404
    ("no build", which native-update.js ignores) instead of 500 (Dec 12: goldmac had none)."""
    if not path.is_dir():
        try:
            path.mkdir(parents=True, exist_ok=True)
            log.info("native: no phone build published yet, created empty %s", path)
        except OSError as e:
            log.warning("native: cannot create %s (%s)", path, e)
    return path


# Static web client last, so /api routes win.
app.mount("/native", StaticFiles(directory=str(native_dir_ready(NATIVE_DIR)), check_dir=False), name="native")
app.mount("/", StaticFiles(directory=str(WEB_DIR), html=True, check_dir=False), name="web")
