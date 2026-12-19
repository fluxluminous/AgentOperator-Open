#!/usr/bin/env python3
"""DEV ONLY mock of the Agent Operator bridge REST API (Contract B), python3 stdlib only.

Serves web/ statically and fakes the /api/* endpoints so the client can be developed
without the bridge or voice-service. The WebSocket stream is NOT mocked here; open the
page with ?mock=1 so app.js uses web/dev/mock_stream.js instead.

    python3 web/dev/mock_server.py            # http://127.0.0.1:8020/?mock=1
    python3 web/dev/mock_server.py --port 8021
"""
import argparse
import datetime
import urllib.parse
import io
import itertools
import json
import math
import os
import re
import struct
import threading
import time
import uuid
import wave
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

WEB_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = WEB_ROOT.parent.parent
LOCK = threading.Lock()
_EXT_MOD = []


def _extensions():
    """[(name, folder)] of the extensions to load, by the one discovery rule (fleet/extensions.py
    discover(): AO_EXTENSIONS=off loads none), or [] when it cannot be read. GET /api/extensions
    lists their page modules and /x/<name>/<path> serves extensions/<name>/web/<path>, as the bridge
    does; with no extension present there is nothing."""
    try:
        if not _EXT_MOD:
            import importlib.util
            spec = importlib.util.spec_from_file_location("ao_mock_extensions", REPO_ROOT / "fleet" / "extensions.py")
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            _EXT_MOD.append(mod)
        return list(_EXT_MOD[0].discover())
    except Exception as err:  # noqa: BLE001 - the mock goes on without extensions
        print(f"[mock] extensions: {type(err).__name__}: {err}")
        return []
CTX: dict[str, int] = {}

SESSIONS = [
    {"session_id": "11111111-aaaa-4bbb-8ccc-000000000001", "name": "voice test",
     "cwd": "/Users/sam/code/AgentOperator/voice/scratch/voice-test", "live": False, "owner": None,
     "status": "idle", "summary": "Scratch session for voice tests", "voice": "af_heart", "speed": 1.0},
    {"session_id": "22222222-aaaa-4bbb-8ccc-000000000002", "name": "Sketch2CNC",
     "cwd": "/Users/sam/code/Sketch2CNC", "live": False, "owner": None,
     "status": "idle", "summary": "Vector art to PCB converter", "voice": "am_michael", "speed": 1.1,
     "state": "blocked", "need": "Pay the $12.40 FABCO fixtures invoice under Order History by Nov 12, then tell it which board revision to fab next"},
    {"session_id": "33333333-aaaa-4bbb-8ccc-000000000003", "name": "DeskBot",
     "cwd": "/Users/sam/code/DeskBot", "live": True, "owner": "terminal", "name_source": "claude",
     "status": "busy", "summary": "Business bot", "voice": "bf_emma", "speed": 1.0},
    # wake-phrase targets ("Hey operator", "Hey FitBot"); "done" sorts them after the others
    {"session_id": "44444444-aaaa-4bbb-8ccc-000000000004", "name": "Agent Operator", "aliases": ["Agent Operator", "operator"],
     "cwd": "/Users/sam/.agentoperator/operator", "live": True, "owner": None, "mode": "relay", "attachable": True, "state": "done",
     "status": "idle", "summary": "The operator", "voice": "af_heart", "speed": 1.0, "machine": "redmac"},
    {"session_id": "55555555-aaaa-4bbb-8ccc-000000000005", "name": "FitBot", "aliases": ["FitBot", "fitbot"],
     "cwd": "/Users/sam/code/FitBot", "persona": "fitbot", "name_source": "persona", "live": True, "owner": None, "mode": "relay", "attachable": True, "state": "done",
     "status": "idle", "summary": "Fit Bot", "voice": "af_bella", "speed": 1.0, "machine": "redmac",
     "model": "claude-opus-4-8[1m]"},  # an older model: the picker shows it inside "More models"
]
VOICE_IDS = ["af_heart", "af_bella", "af_nicole", "am_michael", "am_adam", "bf_emma", "bm_fable", "bm_george", "ff_siwis", "jf_alpha", "zf_xiaobei"]
DEFAULTS = {"voice": "af_heart", "speed": 1.0}  # /api/voices/defaults (system_voice once set)
RECEIPTS: dict = {}  # sid -> receipt rows (GET /api/sessions/{sid}/receipts)
BRIEFS: dict = {}  # sid -> the bridge's unheard set U (pilesum.py brief), on the session row and the scan (POST /mock/brief)
PILES: dict = {}  # sid -> the bridge's pile answer (GET /api/sessions/{sid}/pile; set with POST /mock/pile)
PILE_HEARD: list = []  # [{sid, hash}] POST /api/sessions/{sid}/pile/heard
PILE_DELAY: dict = {}  # sid -> ms each GET of its pile takes (a slow bridge; POST /mock/pile {"delayMs"})
PILE_GETS: list = []  # [{sid, t}] every GET of a pile (arrivalgap.check.mjs)
SEEN_POSTS: list = []  # [{sid, ...body}] POST /api/sessions/{sid}/receipts with seen
PHONE_VIEW = [None]  # the phone's session for a mirroring computer (GET /api/device/active phone_view; POST /mock/phone-view)
RECEIPTS_VER = [0]  # the change token of GET /api/receipts/latest (bumped by POST /mock/receipts)
RECEIPTS_DELAY = [0]  # ms GET /api/receipts/latest waits before answering (POST /mock/receipts-delay {"ms"}; lightningbatch.check.mjs A6)
RECEIPT_READS = {"per_session": 0, "latest": 0, "latest_304": 0, "max_open": 0, "open": 0, "ps_open": 0, "ps_max_open": 0}  # GET /mock/receipt-reads
PINS = {"pins": [], "updated": None}  # /api/roster/pins (pinned agents, web/pins.js)
WS_SUBS: dict = {}  # sid -> open WebSocket streams (the shell's background voice)
WS_LOG = []  # connects and closes, and every scripted event sent (GET /mock/ws-log)
PLAY_ACKS = []  # every POST /api/play_sounds/ack/{id} (GET /mock/play-acks); playsounds.check.mjs


def ws_send(sid, ev):
    data = json.dumps(ev).encode()
    n = len(data)
    head = bytes([0x81, n]) if n < 126 else bytes([0x81, 126]) + struct.pack(">H", n) if n < 65536 else bytes([0x81, 127]) + struct.pack(">Q", n)
    sent = 0
    for sub in list(WS_SUBS.get(sid, [])):
        try:
            with sub["lock"]:
                sub["w"].write(head + data)
                sub["w"].flush()
            sent += 1
        except OSError:
            sub["open"] = False
    WS_LOG.append({"t": time.time(), "sid": sid, "ev": ev.get("type"), "turn": ev.get("turn_id"), "index": ev.get("index"), "to": sent})


def script_turn(sid, turn_id, sentences, delay_ms, gap_ms):
    """POST /mock/turn: a turn on the shell's stream: turn_start, one sentence each gap, turn_end."""
    def run():
        time.sleep(delay_ms / 1000)
        ws_send(sid, {"type": "turn_start", "turn_id": turn_id})
        for i, text in enumerate(sentences):
            time.sleep(gap_ms / 1000)
            ws_send(sid, {"type": "sentence", "turn_id": turn_id, "index": i, "text": text})
        time.sleep(gap_ms / 1000)
        ws_send(sid, {"type": "turn_end", "turn_id": turn_id, "text": " ".join(sentences)})
    threading.Thread(target=run, daemon=True).start()


# Lightning round loops (bridge loopfeed.py): what GET /api/loops/owner answers (POST /mock/loops sets
# it) and every POST /api/loops/answered (GET /mock/loop-answers). loopround.check.mjs.
LOOPS = {"on": True, "items": [], "excluded": {}, "by_agent": {}}
LOOP_ANSWERS = []
# Poke agents (bridge poke.py): every POST /api/poke (GET /mock/pokes); a second one inside 5 minutes is "recent".
POKES = []
# The open loops list (GET /api/loops/all; POST /mock/loops-all sets it) and the list round
# (GET /api/listround, POST /mock/listround sets it; POST /api/listround/answer recorded, GET
# /mock/listround-answers). listround.check.mjs.
LOOPS_ALL = {"items": [], "at": 0}
LISTROUND = {"on": True, "mode": "all", "feeds": ["todos"], "todos": None}
LISTROUND_ANSWERS = []
FEEDBACK = []  # every POST /api/feedback (GET /mock/feedback); feedback.check.mjs. 409 while feedbackSession is empty, as the bridge.
LOOP_TIMES = []  # every POST /api/loops/time (the loop timers; GET /mock/loop-times). listround.check.mjs.
TTS_LOG = []  # every /api/tts request: {"text", "voice"} (GET /mock/tts-log, for the system voice check)
# A slow Mac (ttsbudget.check.mjs): POST /mock/tts-delay {"ms": 10000 | -1 (forever), "match": "words"}
# holds every /api/tts (or only those whose text contains match) that long; a new POST lets the
# held ones go (forever is at most 10 min).
TTS_DELAY = {"ms": 0, "match": None, "gen": 0}
BLENDS = {}  # slug -> {"name", "parts"}  (saved blends, "My voices")
VOICES = {s["session_id"]: {"voice": s["voice"], "speed": s["speed"]} for s in SESSIONS}
HISTORY_CTL = {"delay_ms": 0, "fail": 0, "empty": 0}
HISTORY_LOG = []
TRANSCRIPTS = {
    SESSIONS[0]["session_id"]: [
        {"role": "user", "text": "hello there", "ts": "2026-11-08T08:00:00Z"},
        {"role": "assistant", "text": "Hi. This is a mock transcript entry.", "ts": "2026-11-08T08:00:03Z"},
    ],
}
for _s in SESSIONS[1:]:  # every session has a few distinct turns (edge swipe previews them)
    TRANSCRIPTS.setdefault(_s["session_id"], [
        {"role": "user", "text": f"status of {_s['name']}?", "ts": "2026-11-08T09:00:00Z"},
        {"role": "assistant", "text": f"{_s['name']} is humming along.", "ts": "2026-11-08T09:00:03Z"},
    ])
# Images an agent's turn made (bridge images.py): served by token, thumb (<= 512 px) or full.
# "tok-down-*" answers like a bridge whose other Mac is unreachable.
MOCK_IMAGES = {"tok-plot-0001-aaaaaaaa": (1200, 700, 0), "tok-shot-0002-bbbbbbbb": (390, 844, 1),
               "tok-wide-0003-cccccccc": (1600, 500, 2)}
MOCK_IMAGES.update({f"tok-many-{i:04d}-dddddddd": (300 + 20 * i, 300, i % 3) for i in range(14)})
MOCK_IMAGES.update({"tok-sent-0001-ffffffff": (1000, 600, 1), "tok-sent-0002-ffffffff": (400, 800, 2)})
# Files an agent sent that are not images (bridge images.py ?v=file): served as themselves.
MOCK_FILES = {"tok-file-0001-ffffffff": ("spec.pdf", "application/pdf", b"%PDF-1.4 mock spec")}
_PNG_CACHE: dict = {}


def mock_png(w, h, hue):
    import zlib
    key = (w, h, hue)
    if key not in _PNG_CACHE:
        rows = []
        for y in range(h):
            r = bytearray(b"\x00")
            for x in range(w):
                c = [(x * 255) // max(1, w - 1), (y * 255) // max(1, h - 1), 160]
                r += bytes(c[hue:] + c[:hue])
            rows.append(bytes(r))

        def chunk(t, d):
            return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
        _PNG_CACHE[key] = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
                           + chunk(b"IDAT", zlib.compress(b"".join(rows), 6)) + chunk(b"IEND", b""))
    return _PNG_CACHE[key]


def image_rows(sid, toks, machine=None):
    out = []
    for t in toks:
        name = {"plot": "plot.png", "shot": "screenshot.png", "wide": "banner.jpg", "down": "remote.png"}.get(t.split("-")[1], f"{t}.png")
        if t.startswith("tok-many-"):
            name = f"frame-{t.split('-')[2]}.png"
        base = f"api/sessions/{sid}/images/{t}"
        row = {"token": t, "name": name, "path": f"/Users/me/code/project/out/{name}", "thumb": base + "?v=thumb", "full": base + "?v=full"}
        if machine:
            row["machine"] = machine
        out.append(row)
    return out


TRANSCRIPTS[SESSIONS[0]["session_id"]] += [
    {"role": "user", "text": "make me a plot", "ts": "2026-11-08T08:01:00Z"},
    {"role": "assistant", "text": "Here is the plot and a screenshot of the page.", "ts": "2026-11-08T08:01:09Z",
     "images": image_rows(SESSIONS[0]["session_id"], ["tok-plot-0001-aaaaaaaa", "tok-shot-0002-bbbbbbbb", "tok-wide-0003-cccccccc"])
     + image_rows(SESSIONS[0]["session_id"], ["tok-down-0004-eeeeeeee"], machine="graymac")},
]

# Wake phrases: the bridge's own matcher (stdlib only).
import sys as _sys
_sys.path.insert(0, str(WEB_ROOT.parent / "bridge"))
from app.wake import command_wake_rest, match_relay, match_wake, near_wake, phone_hey, wake_rule  # noqa: E402
from app import names as _names  # noqa: E402
from app.models import FALLBACK_FILE as _MODELS_FILE, group as _group_models, normalize as _normalize_models  # noqa: E402

MOCK_OLD_PROCESS = "55555555-aaaa-4bbb-8ccc-000000000005"  # GET /api/models?session= marks a model unavailable
import tempfile as _tempfile  # noqa: E402
# Spoken names (PUT /api/sessions/{sid}/name): the bridge's own rules, in a temp file that lives
# as long as this server (a page reload sees them). GET /mock/renames: the renames, newest last.
NAMES = _names.NamesStore(Path(_tempfile.mkdtemp(prefix="mock-names-")) / "session_names.json")
# App settings (GET/PUT /api/settings): the bridge's own store and rules, in the same temp folder;
# GET /mock/settings-log is its change log (who, what, when).
from app import settings as _settings  # noqa: E402
SETTINGS = _settings.SettingsStore(NAMES.path.parent / "settings.json")
# The mock is a developer's page: it starts as an install that existed (Developer mode on, so the
# checks that open the Developer box see it); devmode.check.mjs turns it off for a new user's page.
SETTINGS.migrate_developer_mode(existing=True)
RENAMES = []
# Rename in Claude (POST /api/sessions/{sid}/rename, the bridge's rename.py): GET
# /mock/claude-renames lists them; POST /mock/rename-busy {"sid", "on"} makes a session answer
# "it is working" (409, can_wait) until turned off, and {"delay_ms"} makes every rename answer
# that late; POST /mock/rename-failed {"sid", "name", "reason"} marks a waiting rename that gave up.
CLAUDE_RENAMES = []
RENAME_BUSY = set()
RENAME_CTL = {"delay_ms": 0}
PERSONA_POSTS = []  # POST /api/personas bodies, newest last (GET /mock/personas)
# The New agent sheet's permission picker (GET /api/personas/modes): each Mac's Claude has its
# own list (bluemac runs an older CLI, where asking is "default" and there is no auto or
# dontAsk; any other Mac cannot list any), and the preselected mode is the last agent's. No agent has
# been made in the app yet, so redmac starts from the fleet session started last there.
MOCK_MODES = {"redmac": {"modes": ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"], "default": "manual",
                            "suggested": {"mode": "bypassPermissions", "source": "last_started", "name": "DeskBot", "machine": "redmac"}},
              "bluemac": {"modes": ["acceptEdits", "bypassPermissions", "default", "plan"], "default": "default",
                         "suggested": {"mode": "default", "source": "launcher_default"}}}
MOCK_LAST_MODE = {}  # {mode, name, machine}: the last agent made in the sheet


def _mock_same_mode(mode, modes):
    if mode in modes:
        return mode
    return next((a for a in ("manual", "default") if a in modes), "") if mode in ("manual", "default") else ""


def _mock_modes(mach):
    info = MOCK_MODES.get(mach)
    if not info:
        return {"machine": mach, "modes": [], "default": "", "selected": "", "source": "launcher_default", "from": "",
                "from_machine": "", "at": 0, "note": f"{mach} gave no usable answer."}
    mine = _mock_same_mode(MOCK_LAST_MODE.get("mode", ""), info["modes"])
    sug = ({"mode": mine, "source": "last_created", "name": MOCK_LAST_MODE["name"], "machine": MOCK_LAST_MODE["machine"]}
           if mine else info["suggested"])
    return {"machine": mach, "modes": info["modes"], "default": info["default"], "selected": sug["mode"], "source": sug["source"],
            "from": sug.get("name", ""), "from_machine": sug.get("machine", ""), "at": 0}

# Add a Mac (bridge app/addmac.py), scripted: "gallery" is a live installation; a dry run goes
# straight through; anything else needs a password ("open sesame"), runs a moment, then needs a
# Claude sign-in by token, then is done.
# GET /mock/addmac: every answer's kind and which fields it carried (never a value).
ADDMAC = {"job": None, "log": []}
_AM_STEPS = [("check", "Check the name"), ("reach", "Reach the Mac"), ("inspect", "Look at the Mac"),
             ("github", "GitHub access"), ("clone", "Get Agent Operator"), ("claude", "Claude Code"),
             ("install", "Install the fleet"), ("updater", "Turn on updates"), ("register", "Add it to the fleet"),
             ("signin", "Sign in to Claude")]


def _am_set(job, upto, state, say_last="", need=None):
    for i, _ in enumerate(_AM_STEPS):
        st = job["steps"][i]
        if i < upto:
            st.update(state="ok", say=st["say"] or ("Would do it." if job["dry_run"] else "Done."))
        elif i == upto:
            st.update(state=state, say=say_last)
    job["state"] = {"needs": "needs", "failed": "failed", "running": "running"}.get(state, "done")
    job["need"] = need


def _am_public(job):
    return {k: v for k, v in job.items() if not k.startswith("_")}


def _addmac(method, path, data, authed):
    """(body, status) for /api/macs/add*, or None when the path is not one."""
    if not path.startswith("/api/macs/add"):
        return None
    if not authed:
        return {"detail": "this device is not paired"}, 401
    job = ADDMAC["job"]
    if path == "/api/macs/add" and method == "GET":
        return {"here": "redmac", "job": job and _am_public(job), "key": "ssh-ed25519 AAAAmockkey redmac"}, 200
    if path == "/api/macs/add" and method == "POST":
        if job and job["state"] in ("running", "needs"):
            return {"detail": f"{job['name']} is still being added.", "job": _am_public(job)}, 409
        tgt = data.get("target") or ""
        job = ADDMAC["job"] = {"id": uuid.uuid4().hex[:12], "name": data.get("name"), "target": tgt,
                               "dry_run": bool(data.get("dry_run")), "here": "redmac", "need": None, "state": "running",
                               "steps": [{"id": i, "label": lab, "state": "pending", "say": ""} for i, lab in _AM_STEPS]}
        if data.get("name") == "gallery":
            _am_set(job, 0, "failed", "gallery is marked as a live installation, so Agent Operator is never "
                                      "installed there. Nothing was done.")
        elif job["dry_run"]:
            _am_set(job, len(_AM_STEPS), "ok")
            job["steps"][6]["lines"] = ["dry run: nothing is changed", "hooks: would wire SessionStart",
                                        "launchd: would write com.superorchestrator.fleet-dashboard.plist and load it"]
        else:
            job["steps"][0]["say"] = f"{job['name']}, reached as {tgt}."
            _am_set(job, 1, "needs", "This Mac has no key on that Mac yet.",
                    {"step": "reach", "kind": "password", "account": tgt.split("@")[0] if "@" in tgt else "",
                     "host": tgt.split("@")[-1], "key": "ssh-ed25519 AAAAmockkey redmac"})
        return _am_public(job), 202
    if not job or not path.startswith(f"/api/macs/add/{job['id']}"):
        return {"detail": "no such add"}, 404
    if method == "GET":
        if job["state"] == "running" and job.get("_next"):
            job.pop("_next")()
        return _am_public(job), 200
    if method == "DELETE":
        job.update(state="cancelled", need=None)
        return _am_public(job), 200
    kind = data.get("kind")
    ADDMAC["log"].append({"kind": kind, "fields": sorted(k for k, v in data.items() if v)})
    need = job.get("need") or {}
    if kind == "retry":
        return {"ok": True, "job": _am_public(job)}, 200
    if kind != need.get("kind"):
        return {"detail": "That is not what this step is waiting for.", "job": _am_public(job)}, 409
    if kind == "password":
        if data.get("password") != "open sesame":
            job["steps"][1]["say"] = "That password was not accepted. Nothing was changed."
            return {"ok": False, "why": "That password was not accepted. Nothing was changed.", "job": _am_public(job)}, 200
        job["steps"][1]["say"] = "Added this Mac's key there. Reached Studio Mac as studio."
        _am_set(job, 2, "running")
        job["_next"] = lambda: _am_set(job, 9, "needs", "Agents on that Mac cannot sign in to Claude yet.",
                                       {"step": "signin", "kind": "signin",
                                        "why": "no Claude login is readable in this launch context"})
        return {"ok": True, "job": _am_public(job)}, 200
    if kind == "signin":
        _am_set(job, 9, "needs", "Open the sign-in page, sign in, and paste the code it gives you.",
                {"step": "signin", "kind": "signin_code", "method": data.get("method"),
                 "url": "https://claude.ai/oauth/authorize?mock=1"})
        return {"ok": True, "job": _am_public(job)}, 200
    if kind == "signin_code":
        _am_set(job, 10, "ok")
        job["steps"][9].update(state="ok", say="Its agents use a long-lived token. They work, but do not show in "
                                               "the Claude app.")
        return {"ok": True, "job": _am_public(job)}, 200
    return {"detail": "Unknown answer."}, 409
MOCK_DIRS = {"/Users/sam/code": ["AgentOperator", "garden", "Notes"], "/Users/sam/code/garden": ["beds", "seeds"],
             "/Users/sam": ["code", "Documents"], "/Users/alex/code": ["studio"], "/Users/alex": ["code"]}
CONTROLS = []  # POST /api/sessions/{sid}/control calls, newest last (GET /mock/controls)
# Stop task (bridge stoptask.py): POST /mock/stop {"sid", "working": bool, "answer": "stopped" |
# "question" | "not_running", "delay_ms"} sets a session working and what its next stop answers;
# GET /mock/stops lists the stop calls (session ids), newest last.
STOPS = {"calls": [], "answer": {}, "delay": {}}
# POST /api/upload (bridge uploads.py, the "+" button, paste and drag and drop): what came up,
# newest last (GET /mock/uploads: {"session_id", "name", "type", "size"}). Nothing is stored.
UPLOADS = []
# Add an existing session (GET /api/adoptable, POST /api/adopt): Claude sessions per Mac that are
# not in the fleet. POST bodies are listed at GET /mock/adopts. "Raced" opens in the desktop app
# between list and tap (409); "Broken" never starts (its screen comes back).
ADOPT_POSTS = []


def _adopt_row(sid, name, cwd, ago_min, started="terminal", **kw):
    return {"session_id": sid, "name": name, "name_source": "claude", "cwd": cwd,
            "last_active": int((time.time() - ago_min * 60) * 1000), "started_in": started,
            "permission_mode": "default", "open": False, "where": None, "addable": True, "reason": "", **kw}


MOCK_ADOPTABLE = {
    "redmac": [
        _adopt_row("a0000000-0000-4000-8000-000000000001", "Tide OS", "/Users/sam/code/TideOS", 5, "desktop"),
        _adopt_row("a0000000-0000-4000-8000-000000000002", "Budget review", "/Users/sam/Documents/budget", 20, "desktop",
                   open=True, where="desktop", addable=False,
                   reason="It is open in the Claude desktop app right now. Quit the Claude desktop app, then add it."),
        _adopt_row("a0000000-0000-4000-8000-000000000003", "Garden notes", "/Users/sam/code/garden", 60 * 26),
        _adopt_row("a0000000-0000-4000-8000-000000000004", "Sketch2CNC", "/Users/sam/code/Sketch-to-CNC", 90,
                   open=True, where="terminal", addable=False,
                   reason="It is open in a terminal right now. Close it there, then add it."),
        _adopt_row("a0000000-0000-4000-8000-000000000005", "Raced", "/Users/sam/code/raced", 30, "desktop"),
        _adopt_row("a0000000-0000-4000-8000-000000000006", "Broken", "/Users/sam/code/broken", 60 * 24 * 4),
        _adopt_row("a0000000-0000-4000-8000-000000000007", "Old project", "/Users/sam/code/gone", 60 * 24 * 9,
                   addable=False, reason="Its folder is no longer on this Mac."),
    ],
    "bluemac": [_adopt_row("b0000000-0000-4000-8000-000000000001", "Studio mix", "/Users/alex/code/studio", 15, "desktop")],
}

STT_NEXT = {"text": None, "near": False, "relay": False, "relay_as": None, "wake_delay_ms": 0, "no_text_path": False, "audio_down": False}
# POST /api/stt-debug (bridge sttdebug.py, the kept phone clips): {"uid", "file": bool, "meta"}
# per post, GET /mock/stt-debug-log. POST /mock/stt {"audioDown": true}: audio STT answers 503.
STT_DEBUG_LOG = []
# Every /api/stt call (GET /mock/stt-log): {"kind": "audio" | "text", "purpose", "engine"}.
# Never the words. POST /mock/stt {"noTextPath": true} answers text as an older bridge (422).
STT_LOG = []
# Delivery truth (bridge delivery.py), opt in with POST /mock/delivery {"mode": "lifecycle"}:
#   hold: a code ("unsent_text", "menu") keeps new messages typing until POST /mock/delivery/release
#   fail: "down" (connection dropped, no answer), "503" (bridge updating), "500", "404", for fail_count posts
#   deliver_ms: queued to delivered when nothing holds it
# GET /mock/sends lists every send POST (message_id, text, duplicate) for checks.
DELIVERY = {"mode": "legacy", "hold": None, "fail": None, "fail_count": 0, "deliver_ms": 300, "items": {}, "sends": []}


def _delivery_view(e):
    now = time.time()
    if e["state"] in ("queued", "typing") and not e.get("code") and now - e["created"] >= DELIVERY["deliver_ms"] / 1000:
        e["state"] = "delivered"
        e["delivered_at"] = now
        # the terminal has it now: it shows in the session's history (as the bridge's transcript does)
        TRANSCRIPTS.setdefault(e["session_id"], []).append({"role": "user", "text": e.get("text", ""), "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
    v = {k: e.get(k) for k in ("id", "turn_id", "session_id", "state", "code", "reason", "created", "delivered_at")}
    if e["state"] in ("queued", "typing"):
        ahead = [x for x in DELIVERY["items"].values() if x["session_id"] == e["session_id"]
                 and x["state"] in ("queued", "typing") and x["created"] < e["created"]]
        v["ahead"] = len(ahead)
        if ahead and ahead[0].get("code"):
            v.update(state="queued", code="behind", reason="an earlier message is waiting")
    return v  # POST /mock/stt {"text": ...}: what every STT call hears until changed


def form_field(body: bytes, name: str):
    m = re.search(rb'name="' + name.encode() + rb'"\r\n(?:[^\r\n]+\r\n)*\r\n(.*?)\r\n--', body, re.S)
    return m.group(1).decode("utf-8", "replace") if m else None


STT_LINES = itertools.cycle([
    "What is two plus two, answer in two sentences.",
    "Switch to Sketch2CNC.",
    "Tell me about the project.",
    "Talk to voice test.",
])


def tone_wav(text: str, voice: str, speed: float) -> bytes:
    """A soft beep whose length tracks the text, so playback order and timing are audible."""
    rate = 24000
    secs = max(0.4, min(6.0, len(text) * 0.05 / max(0.5, speed)))
    freq = 180 + (sum(map(ord, voice)) % 8) * 30
    n = int(rate * secs)
    fade = int(rate * 0.03)
    frames = bytearray()
    for i in range(n):
        env = min(1.0, i / fade, (n - i) / fade)
        frames += struct.pack("<h", int(0.12 * env * 32767 * math.sin(2 * math.pi * freq * i / rate)))
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(bytes(frames))
    return buf.getvalue()


class Handler(SimpleHTTPRequestHandler):
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript",
        ".mjs": "text/javascript",
        ".wasm": "application/wasm",
        ".onnx": "application/octet-stream",
    }

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(WEB_ROOT), **kw)

    def log_message(self, fmt, *args):
        print("[mock] " + fmt % args)

    def end_headers(self):
        # Every answer names its run (--token), so a check can prove the page is its own mock's.
        if RUN_TOKEN:
            self.send_header("X-Mock-Token", RUN_TOKEN)
        super().end_headers()

    # ---- helpers
    def _json(self, obj, status=200):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _upload(self, body):
        """The bridge's answer shape: {path, url, name, size, image}. The file part is parsed
        just enough to read its name, type and size."""
        from urllib.parse import parse_qs, urlsplit
        sid = (parse_qs(urlsplit(self.path).query).get("session_id") or ["unsorted"])[0]
        name, ctype, size = "upload", "", 0
        m = re.search(rb'filename="([^"]*)"\r\n(?:Content-Type: ([^\r]*)\r\n)?\r\n', body)
        if m:
            name = m.group(1).decode(errors="replace") or "upload"
            ctype = (m.group(2) or b"").decode()
            end = body.rfind(b"\r\n--")
            size = max(0, end - m.end())
        rel = f"{sid}/2026-01-01/{uuid.uuid4().hex[:6]}-{name}"
        UPLOADS.append({"session_id": sid, "name": name, "type": ctype, "size": size})
        image = ctype.startswith("image/")
        return self._json({"path": f"/mock/voice/uploads/{rel}", "url": f"api/uploads/{rel}", "name": name, "size": size, "image": image})

    def _ext_file(self, path):
        """/x/<name>/<path>: a file of extensions/<name>/web/ (never outside it), else 404."""
        name, _, rel = path[len("/x/"):].partition("/")
        folder = next((d for n, d in _extensions() if n == name), None)
        f = None
        if folder and rel:
            root = (folder / "web").resolve()
            f = (root / rel).resolve()
            if root not in f.parents or not f.is_file():
                f = None
        if not f:
            return self._json({"error": "not found"}, status=404)
        data = f.read_bytes()
        types = {".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json"}
        self.send_response(200)
        self.send_header("Content-Type", types.get(f.suffix, "application/octet-stream"))
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _body(self) -> bytes:
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    def _session(self, sid):
        return next((s for s in SESSIONS if s["session_id"] == sid), None)

    # ---- routes
    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/mock/token":
            return self._json({"token": RUN_TOKEN})
        if path == "/mock/sends":
            return self._json(DELIVERY["sends"])
        if path == "/mock/receipt-reads":  # how many receipts reads the page made (rapidfire.check.mjs part 13)
            with LOCK:
                return self._json(dict(RECEIPT_READS))
        if path == "/mock/history-log":
            return self._json(HISTORY_LOG)
        if path == "/mock/controls":
            return self._json(CONTROLS)
        if path == "/mock/stops":
            return self._json(STOPS["calls"])
        if path == "/mock/uploads":
            return self._json(UPLOADS)
        if path == "/mock/settings-log":
            try:
                return self._json([json.loads(x) for x in SETTINGS.log_path.read_text().splitlines()])
            except OSError:
                return self._json([])
        if path == "/mock/personas":
            return self._json(PERSONA_POSTS)
        if path == "/mock/adopts":
            return self._json(ADOPT_POSTS)
        if path == "/api/adoptable":  # Add an existing session (paired devices only)
            if not (self.headers.get("Authorization") or "").startswith("Device "):
                return self._json({"detail": "this device is not paired"}, 401)
            from urllib.parse import parse_qs, urlsplit
            mach = (parse_qs(urlsplit(self.path).query).get("machine") or ["redmac"])[0]
            with LOCK:
                rows = [dict(r) for r in MOCK_ADOPTABLE.get(mach, [])]
            return self._json({"machine": mach, "checked": True, "sessions": rows})
        if path == "/mock/tts-log":
            return self._json(TTS_LOG)
        if path == "/mock/pokes":
            with LOCK:
                return self._json(list(POKES))
        if path == "/mock/loop-answers":
            with LOCK:
                return self._json(list(LOOP_ANSWERS))
        if path == "/mock/listround-answers":
            with LOCK:
                return self._json(list(LISTROUND_ANSWERS))
        if path == "/mock/feedback":
            return self._json(FEEDBACK)
        if path == "/api/feedback/options":  # a customer's install offers a copy to the makers (feedback.py)
            return self._json({"makers": bool(os.environ.get("MOCK_FEEDBACK_MAKERS"))})
        if path == "/mock/loop-times":
            with LOCK:
                return self._json(list(LOOP_TIMES))
        if path == "/mock/ws-log":
            return self._json(WS_LOG)
        if path == "/mock/play-acks":
            return self._json(PLAY_ACKS)
        if path == "/mock/claude-renames":
            return self._json(CLAUDE_RENAMES)
        if path == "/mock/renames":
            return self._json(RENAMES)
        if path == "/mock/stt-log":
            return self._json(STT_LOG)
        if path == "/mock/stt-debug-log":
            return self._json(STT_DEBUG_LOG)
        if path == "/mock/addmac":
            return self._json(ADDMAC["log"])
        if path == "/mock/pile-log":  # what the page reported about a pile (pile.check.mjs)
            with LOCK:
                return self._json({"heard": PILE_HEARD, "seen": SEEN_POSTS})
        am = _addmac("GET", path, {}, (self.headers.get("Authorization") or "").startswith("Device "))
        if am:
            return self._json(am[0], am[1])
        if path.startswith("/x/"):  # an extension's page files (before the static files: never from web/)
            return self._ext_file(path)
        if not path.startswith("/api/"):
            return super().do_GET()
        if path == "/api/sessions":
            with LOCK:
                out = []
                for s in SESSIONS:
                    v = VOICES.get(s["session_id"], {})
                    out.append({**s, **v, "speed": DEFAULTS["speed"], "attachable": s.get("attachable", (not s["live"]) or s["owner"] == "bridge"),
                                "context_tokens": 150000, "context_window": 200000, "model": s.get("model", "claude-sonnet-4"),
                                **({"unheard": BRIEFS[s["session_id"]]} if s["session_id"] in BRIEFS else {})})
            return self._json(_names.apply(out, NAMES.load()))
        if path == "/api/delivery":
            if DELIVERY["mode"] != "lifecycle":
                return self._json({"detail": "not found"}, 404)
            from urllib.parse import parse_qs, urlsplit
            ids = [i for i in (parse_qs(urlsplit(self.path).query).get("ids") or [""])[0].split(",") if i]
            with LOCK:
                return self._json({"items": {i: _delivery_view(DELIVERY["items"][i]) for i in ids if i in DELIVERY["items"]}})
        if path == "/api/health":
            return self._json({"bridge": "ok", "voice_service": True})
        if path == "/api/machines":
            return self._json({"local": "redmac", "machines": [
                {"machine": n, "display": n, "emoji": "", "default_emoji": "", "default_display": n}
                for n in ("redmac", "bluemac")]})
        if path == "/api/personas/modes":  # the New agent sheet's permission picker (paired devices only)
            if not (self.headers.get("Authorization") or "").startswith("Device "):
                return self._json({"detail": "this device is not paired"}, 401)
            from urllib.parse import parse_qs, urlsplit
            mach = (parse_qs(urlsplit(self.path).query).get("machine") or ["redmac"])[0]
            with LOCK:
                return self._json(_mock_modes(mach))
        if path == "/api/dirs":  # the New agent sheet's folder browser (paired devices only)
            if not (self.headers.get("Authorization") or "").startswith("Device "):
                return self._json({"detail": "this device is not paired"}, 401)
            from urllib.parse import parse_qs, urlsplit
            q = parse_qs(urlsplit(self.path).query)
            mach, p = (q.get("machine") or ["redmac"])[0], (q.get("path") or [""])[0]
            home = f"/Users/{mach}"
            p = p or f"{home}/code"
            with LOCK:
                kids = sorted(MOCK_DIRS.get(p, []), key=str.lower)
            return self._json({"machine": mach, "path": p, "parent": "" if p == "/" else (p.rsplit("/", 1)[0] or "/"),
                               "dirs": kids, "recent": [f"{home}/code/AgentOperator"] if p == f"{home}/code" and not q.get("path") else []})
        if path == "/api/models":  # the bridge's shipped fallback list, grouped the bridge's way
            g = _group_models(_normalize_models(json.loads(_MODELS_FILE.read_text())["models"]))
            q = self.path.split("?", 1)[1] if "?" in self.path else ""
            if f"session={MOCK_OLD_PROCESS}" in q:  # a process older than Haiku 5.5: it needs a restart
                g["top"] = [{**m, "unavailable": {"code": "restart", "note": "Restart this session to use it"}}
                            if m["id"] == "claude-haiku-5-5" else m for m in g["top"]]
            return self._json({**g, "source": "mock", "fetched_at": None, "stale": False, "error": None})
        if path == "/api/quota":  # the plan usage the bridge proxies (shape of /api/quota)
            return self._json({"rows": [
                {"scope": "All models", "five_hour": {"pct": 12.0, "resets_in": "3h10m"},
                 "seven_day": {"pct": 70.0, "resets_in": "1d14h", "resets_at": "2099-11-14T08:00:00+00:00"}},
                {"scope": "Fable", "five_hour": None,
                 "seven_day": {"pct": 95.0, "resets_in": "1d14h", "resets_at": "2099-11-14T08:00:00+00:00"}}],
                "account": {"email": "mock@example.com", "machine": "mock"}, "fetched_at": None})
        if path == "/api/quota/pace":
            return self._json({"status": "safe", "rows": []})
        if path == "/api/roster/pins":
            return self._json(PINS)
        if path == "/api/device/active":  # the floor (none here) and the phone's session (POST /mock/phone-view)
            return self._json({"phone_view": PHONE_VIEW[0]})
        if path == "/api/loops/owner":
            with LOCK:
                return self._json(dict(LOOPS))
        if path == "/api/loops/all":
            with LOCK:
                return self._json(dict(LOOPS_ALL))
        if path == "/api/extensions":
            exts = _extensions()
            return self._json({"loaded": [n for n, _ in exts], "errors": [],
                               "web": [f"/x/{n}/index.js" for n, d in exts if (d / "web" / "index.js").is_file()]})
        if path == "/api/listround":
            with LOCK:
                return self._json(json.loads(json.dumps(LISTROUND)))
        if path == "/api/settings":
            return self._json(SETTINGS.get())
        if path == "/api/voices/defaults":
            return self._json(DEFAULTS)
        if path == "/api/voices":
            return self._json({"data": [{"id": v, "name": v} for v in VOICE_IDS] + [
                {"id": f"my:{k}", "name": b["name"], "custom": True, "parts": b["parts"]} for k, b in BLENDS.items()]})
        m = re.fullmatch(r"/api/sessions/([^/]+)/pile", path)
        if m:  # the pile of unseen replies and its summary (bridge pilesum.py; POST /mock/pile)
            with LOCK:
                delay = PILE_DELAY.get(m.group(1), 0)
                PILE_GETS.append({"sid": m.group(1), "t": time.time()})
            if delay:
                time.sleep(delay / 1000)
            with LOCK:
                return self._json({"pile": PILES.get(m.group(1))})
        m = re.fullmatch(r"/api/sessions/([^/]+)/receipts", path)
        if m:  # what was heard or seen of its last turns (set with POST /mock/receipts; none by default)
            with LOCK:
                RECEIPT_READS["per_session"] += 1
                RECEIPT_READS["ps_open"] = RECEIPT_READS.get("ps_open", 0) + 1
                RECEIPT_READS["ps_max_open"] = max(RECEIPT_READS.get("ps_max_open", 0), RECEIPT_READS["ps_open"])
                rows = RECEIPTS.get(m.group(1), [])
            try:
                time.sleep(0.05)  # a moment in flight, so a burst shows in ps_max_open
                return self._json(rows)
            finally:
                with LOCK:
                    RECEIPT_READS["ps_open"] -= 1
        if path == "/api/receipts/latest":  # every session's receipts in one answer (bridge receipts.py latest)
            if RECEIPTS_DELAY[0]:
                time.sleep(RECEIPTS_DELAY[0] / 1000)  # a slow link right after a reload
            with LOCK:
                RECEIPT_READS["latest"] += 1
                RECEIPT_READS["open"] += 1
                RECEIPT_READS["max_open"] = max(RECEIPT_READS["max_open"], RECEIPT_READS["open"])
                ver = f"mock-{RECEIPTS_VER[0]}"
                body = {"version": ver, "sessions": {k: v for k, v in RECEIPTS.items() if v}, **({"unheard": dict(BRIEFS)} if BRIEFS else {})}
            try:
                time.sleep(0.05)  # a moment in flight, so two at once would show in max_open
                etag = f'W/"{ver}"'
                if self.headers.get("If-None-Match") == etag:
                    with LOCK:
                        RECEIPT_READS["latest_304"] += 1
                    self.send_response(304)
                    self.send_header("ETag", etag)
                    self.end_headers()
                    return
                data = json.dumps(body).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("ETag", etag)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            finally:
                with LOCK:
                    RECEIPT_READS["open"] -= 1
        m = re.fullmatch(r"/api/sessions/([^/]+)/context", path)
        if m:
            CTX[m.group(1)] = CTX.get(m.group(1), 400000) + 12345  # grows each turn
            return self._json({"session_id": m.group(1), "context_tokens": CTX[m.group(1)],
                               "context_window": 1000000, "model": "claude-opus-5-5"})
        m = re.fullmatch(r"/api/sessions/([^/]+)/images/([A-Za-z0-9_-]+)", path)
        if m:
            tok = m.group(2)
            time.sleep(0.3)  # a real bridge encodes first: the boxes must not jump when it lands
            if tok.startswith("tok-down-"):
                return self._json({"detail": "Image on graymac could not be loaded", "machine": "graymac"}, 502)
            if tok in MOCK_FILES and "v=file" in self.path:
                name, ctype, body = MOCK_FILES[tok]
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Disposition", f'inline; filename="{name}"')
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if tok not in MOCK_IMAGES:
                return self._json({"detail": "unknown image"}, 404)
            w, h, hue = MOCK_IMAGES[tok]
            if "v=full" not in self.path:
                k = 512 / max(w, h)
                w, h = (max(1, int(w * k)), max(1, int(h * k))) if k < 1 else (w, h)
            body = mock_png(w, h, hue)
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        m = re.fullmatch(r"/api/sessions/([^/]+)/(transcript|voice|stream)", path)
        if m:
            sid, what = m.groups()
            if not self._session(sid):
                return self._json({"detail": "unknown session"}, 404)
            if what == "transcript":
                # POST /mock/history {"delay_ms", "fail": n (503s), "empty": n (answers [])}: a slow or
                # unreachable Mac (order.check.mjs). GET /mock/history-log: every read, newest last.
                with LOCK:
                    ctl = dict(HISTORY_CTL)
                    if HISTORY_CTL["fail"] > 0:
                        HISTORY_CTL["fail"] -= 1
                    elif HISTORY_CTL["empty"] > 0:
                        HISTORY_CTL["empty"] -= 1
                    HISTORY_LOG.append({"t": time.time(), "sid": sid, "query": self.path.split("?", 1)[1] if "?" in self.path else ""})
                if ctl["delay_ms"]:
                    time.sleep(ctl["delay_ms"] / 1000)
                if ctl["fail"] > 0:
                    return self._json({"detail": "couldn't reach the Mac for the history"}, 503)
                if ctl["empty"] > 0:
                    return self._json([])
                items = TRANSCRIPTS.get(sid, [])
                since = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "").get("since", [None])[0]
                if since:  # as the bridge: from the first item at or after it (histcache.js)
                    def ms(ts):
                        try:
                            return datetime.datetime.fromisoformat(str(ts).replace("Z", "+00:00")).timestamp()
                        except ValueError:
                            return None
                    s = ms(since)
                    first = next((i for i, it in enumerate(items) if ms(it.get("ts")) is not None and ms(it.get("ts")) >= s), len(items))
                    items = items[first:]
                return self._json(items)
            if what == "voice":
                return self._json({**VOICES.get(sid, {"voice": "af_heart"}), "speed": DEFAULTS["speed"]})  # the one speed
            if self.headers.get("Upgrade", "").lower() == "websocket":
                return self._ws_stream(sid)  # the shell's own stream (BgVoice.swift); the page uses mock_stream.js
            return self._json({"detail": "WebSocket not mocked; use ?mock=1"}, 426)
        return self._json({"detail": "not found"}, 404)

    def _ws_stream(self, sid):
        """A minimal WebSocket for /api/sessions/{sid}/stream (text frames out; client frames read
        and dropped): it carries the turns POST /mock/turn scripts, for the shell's background
        voice test. The page in ?mock=1 never uses it."""
        import base64, hashlib
        key = self.headers.get("Sec-WebSocket-Key", "")
        acc = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
        self.protocol_version = "HTTP/1.1"  # URLSession wants an HTTP/1.1 101
        self.send_response(101)
        self.send_header("Upgrade", "websocket")
        self.send_header("Connection", "Upgrade")
        self.send_header("Sec-WebSocket-Accept", acc)
        self.end_headers()
        self.wfile.flush()
        sub = {"w": self.wfile, "lock": threading.Lock(), "open": True}
        with LOCK:
            WS_SUBS.setdefault(sid, []).append(sub)
        WS_LOG.append({"t": time.time(), "sid": sid, "ev": "connect"})
        try:
            while True:
                h = self.rfile.read(2)
                if len(h) < 2:
                    break
                op, ln = h[0] & 0x0F, h[1] & 0x7F
                if ln == 126:
                    ln = struct.unpack(">H", self.rfile.read(2))[0]
                elif ln == 127:
                    ln = struct.unpack(">Q", self.rfile.read(8))[0]
                mask = self.rfile.read(4) if h[1] & 0x80 else b""
                self.rfile.read(ln)
                if op == 8:
                    break
        finally:
            sub["open"] = False
            with LOCK:
                WS_SUBS[sid] = [x for x in WS_SUBS.get(sid, []) if x is not sub]
            WS_LOG.append({"t": time.time(), "sid": sid, "ev": "close"})
        self.close_connection = True

    def do_DELETE(self):
        am = _addmac("DELETE", self.path.split("?", 1)[0], {}, (self.headers.get("Authorization") or "").startswith("Device "))
        if am:
            return self._json(am[0], am[1])
        m = re.fullmatch(r"/api/sessions/([^/]+)/rename", self.path.split("?", 1)[0])
        if m:
            with LOCK:
                row = next((r for r in SESSIONS if r["session_id"] == m.group(1)), None)
                had = bool(row and row.pop("rename_pending", None))
            return self._json({"session_id": m.group(1), "cancelled": had})
        m = re.fullmatch(r"/api/voices/blends/([^/]+)", self.path.split("?", 1)[0])
        if m and BLENDS.pop(m.group(1), None):
            return self._json({"deleted": m.group(1)})
        return self._json({"detail": "not found"}, 404)

    def do_PUT(self):
        if self.path.split("?", 1)[0] == "/api/settings":
            data = json.loads(self._body() or b"{}")
            try:
                dev = data.get("device")
                return self._json(SETTINGS.put(data.get("scope"), data.get("values"),
                                               (data.get("by") or dev or "?")[:80],
                                               from_device=bool(dev) and not data.get("by") and data.get("scope") == f"device:{dev}"))
            except _settings.SettingError as e:
                return self._json(e.body(), e.status)
        if self.path.split("?", 1)[0] == "/api/settings/native":
            data = json.loads(self._body() or b"{}")
            try:
                return self._json(SETTINGS.report_native(str(data.get("device") or ""), data.get("status"), data.get("result")))
            except _settings.SettingError as e:
                return self._json(e.body(), e.status)
        if self.path.split("?", 1)[0] == "/api/roster/pins":
            data = json.loads(self._body() or b"{}")
            with LOCK:
                PINS.update(pins=[p for p in data.get("pins") or [] if isinstance(p, dict)], updated=int(time.time() * 1000))
            return self._json(PINS)
        if self.path.split("?", 1)[0] == "/api/voices/defaults":
            data = json.loads(self._body() or b"{}")
            with LOCK:
                DEFAULTS.update({k: data[k] for k in ("voice", "speed", "system_voice") if data.get(k) is not None})
            return self._json(DEFAULTS)
        if self.path.split("?", 1)[0] == "/api/voices/blends":
            data = json.loads(self._body() or b"{}")
            slug = re.sub(r"[^a-z0-9]+", "-", str(data.get("name", "")).lower()).strip("-")
            parts = [[p["voice"], p.get("weight", 1)] for p in data.get("parts", [])]
            if not slug or not parts:
                return self._json({"detail": "name and voices required"}, 400)
            tot = sum(w for _, w in parts) or 1
            BLENDS[slug] = {"name": data["name"], "parts": [[v, round(w / tot, 4)] for v, w in parts]}
            return self._json({"id": f"my:{slug}", "slug": slug, **BLENDS[slug]})
        m = re.fullmatch(r"/api/sessions/([^/]+)/name", self.path.split("?", 1)[0])
        if m:
            data = json.loads(self._body() or b"{}")
            with LOCK:
                rows = _names.apply([dict(x) for x in SESSIONS], NAMES.load())
                row = next((r for r in rows if r["session_id"] == m.group(1)), None)
                if not row:
                    return self._json({"detail": "unknown session"}, 404)
                want = _names.wanted_nicknames(data.get("nicknames"), data.get("name"), data.get("alternates") or [], row.get("name"))
                try:
                    out, old = _names.set_nicknames(NAMES, rows, row, want, by=data.get("device") or "")
                except _names.NameRefused as e:
                    return self._json({"detail": e.message, "conflicts": e.conflicts}, e.status)
                RENAMES.append({"session_id": row["session_id"], "by": data.get("device"), "name": out["name"],
                                "old": _names.migrate(old).get("nicknames") or [], "nicknames": out["nicknames"]})
            return self._json(out)
        m = re.fullmatch(r"/api/sessions/([^/]+)/voice", self.path.split("?", 1)[0])
        if not m or not self._session(m.group(1)):
            return self._json({"detail": "not found"}, 404)
        data = json.loads(self._body() or b"{}")
        with LOCK:
            VOICES[m.group(1)] = {"voice": data.get("voice", "af_heart")}
            if data.get("speed") is not None:  # as the bridge: one speed for every agent, 0.5 to 4
                DEFAULTS["speed"] = max(0.5, min(4.0, float(data["speed"])))
        return self._json({**VOICES[m.group(1)], "speed": DEFAULTS["speed"]})

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        body = self._body()
        if path.startswith("/api/play_sounds/ack/"):  # the page's answers to an agent's play_sounds (GET /mock/play-acks)
            PLAY_ACKS.append({"id": path.rsplit("/", 1)[1], **json.loads(body or b"{}")})
            return self._json({"ok": True})
        if path == "/mock/turn":  # a scripted turn on the shell's stream (BgVoice test)
            d = json.loads(body or b"{}")
            script_turn(d["sid"], d.get("turn_id") or f"turn-{uuid.uuid4().hex[:8]}", d.get("sentences") or ["Hello."],
                        int(d.get("delay_ms", 0)), int(d.get("gap_ms", 300)))
            return self._json({"ok": True})
        if path == "/mock/stop":
            d = json.loads(body or b"{}")
            with LOCK:
                s = next((x for x in SESSIONS if x["session_id"] == d.get("sid")), None)
                if s is not None and "working" in d:
                    s["state"] = "working" if d["working"] else "idle"
                    s["status"] = "busy" if d["working"] else "idle"
                STOPS["answer"][d.get("sid")] = d.get("answer") or "stopped"
                STOPS["delay"][d.get("sid")] = int(d.get("delay_ms") or 0)
            return self._json({"ok": True})
        if path == "/mock/loops":
            with LOCK:
                LOOPS.clear()
                LOOPS.update(json.loads(body or b"{}"))
            return self._json({"ok": True})
        if path in ("/mock/loops-all", "/mock/listround"):
            with LOCK:
                t = LOOPS_ALL if path == "/mock/loops-all" else LISTROUND
                t.clear()
                t.update(json.loads(body or b"{}"))
            return self._json({"ok": True})
        if path == "/api/listround/answer":
            with LOCK:
                LISTROUND_ANSWERS.append(json.loads(body or b"{}"))
            return self._json({"ok": True, "sent": True})
        if path == "/api/poke":
            with LOCK:
                POKES.append(json.loads(body or b"{}"))
                again = len(POKES) > 1
            return self._json({"ok": True, "poked": 0 if again else 3, "recent": 3 if again else 0, "skipped": {}})
        if path == "/api/loops/answered":
            with LOCK:
                LOOP_ANSWERS.append(json.loads(body or b"{}"))
            return self._json({"ok": True})
        if path == "/api/feedback":
            if not str(SETTINGS.value("feedbackSession") or "").strip():
                return self._json({"ok": False, "sent": False, "why": "off"}, 409)
            with LOCK:
                FEEDBACK.append(json.loads(body or b"{}"))
            return self._json({"ok": True, "sent": True, "id": f"fb-mock-{len(FEEDBACK)}", "to": SETTINGS.value("feedbackSession")})
        if path == "/api/loops/time":
            with LOCK:
                LOOP_TIMES.append(json.loads(body or b"{}"))
            return self._json({"ok": True, "kept": True})
        if path == "/api/upload":
            return self._upload(body)
        m = re.fullmatch(r"/api/sessions/([^/]+)/stop", path)
        if m:
            sid = m.group(1)
            STOPS["calls"].append(sid)
            time.sleep(STOPS["delay"].get(sid, 0) / 1000)
            ans = STOPS["answer"].get(sid, "stopped")
            if ans == "question":
                why = "The agent is waiting on a question, not working. Nothing was pressed."
                return self._json({"detail": why, "message": why, "code": "question", "stopped": False}, 409)
            s = self._session(sid)
            if ans == "not_running" or not s or s.get("state") != "working":
                return self._json({"session_id": sid, "outcome": "not_running", "stopped": False, "message": "Nothing was running."})
            with LOCK:
                s["state"], s["status"] = "idle", "idle"
            return self._json({"session_id": sid, "outcome": "stopped", "stopped": True, "queued": 0, "message": "Stopped.", "how": "escape"})
        m = re.fullmatch(r"/mock/clear/([^/]+)", path)
        if m:  # a /clear: same agent (persona, pane, cwd), new session id (pins check)
            with LOCK:
                s = next((x for x in SESSIONS if x["session_id"] == m.group(1)), None)
                if not s:
                    return self._json({"detail": "not found"}, 404)
                new = str(uuid.uuid4())
                VOICES[new] = VOICES.get(s["session_id"], {"voice": s["voice"], "speed": s["speed"]})
                s["session_id"] = new
            return self._json({"session_id": new})
        m = re.fullmatch(r"/mock/history/([^/]+)", path)
        if m:  # items appended to this session's history, as the bridge would return them (missingturns check)
            with LOCK:
                TRANSCRIPTS.setdefault(m.group(1), []).extend(json.loads(body or b"{}").get("items") or [])
            return self._json({"ok": True})
        m = re.fullmatch(r"/mock/compact/([^/]+)", path)
        if m:  # a compaction in this session's history, as the bridge returns it (compaction check)
            with LOCK:
                TRANSCRIPTS.setdefault(m.group(1), []).append(
                    {"role": "compaction", "ts": "2026-11-10T19:28:30.706Z", "pre_tokens": 168671, "post_tokens": 20248,
                     "trigger": "auto", "text": "This session is being continued from a previous conversation that ran "
                     "out of context. The summary below covers the earlier portion of the conversation.\n\nSummary: mock."})
                TRANSCRIPTS[m.group(1)].append({"role": "assistant", "text": "Back after the compaction.", "ts": "2026-11-10T19:29:00Z"})
            return self._json({"ok": True})
        if path == "/api/stt":
            purpose, wake = form_field(body, "purpose"), form_field(body, "wake")
            # Words transcribed on the phone (bridge proxy.py: text + engine, no file).
            phone = b'name="file"' not in body and b'name="text"' in body
            engine = form_field(body, "engine") if phone else None
            STT_LOG.append({"kind": "text" if phone else "audio", "purpose": purpose, "engine": engine})
            if not phone and STT_NEXT["audio_down"]:
                return self._json({"detail": "voice-service unavailable"}, 503)
            if b'name="file"' not in body and (not phone or STT_NEXT["no_text_path"]):
                return self._json({"detail": "multipart field 'file' required"}, 422)
            if phone and not (form_field(body, "text") or ""):
                # As the bridge: FastAPI reads an empty form field as missing (proven 2026-11-11).
                return self._json({"detail": "send an audio file, or text transcribed on the phone"}, 400)
            if phone:
                text = (form_field(body, "text") or "").strip()
                if purpose == "partial":
                    return self._json({"text": text})
            else:
                ok = body.find(b"RIFF") != -1 and body.find(b"WAVE") != -1
                print(f"[mock] stt got {len(body)} bytes, wav header {'ok' if ok else 'MISSING'}")
                text = STT_NEXT["text"] if STT_NEXT["text"] is not None else next(STT_LINES)
            heard = phone_hey(text, engine) if phone else text
            targets = json.loads(wake) if wake else []
            try:  # as the bridge: the press rule for a hold, a cut or Push to Talk (wake.wake_rule)
                mode = (json.loads(form_field(body, "meta") or "{}") or {}).get("mode")
            except (ValueError, AttributeError):
                mode = None
            rule = wake_rule(None if purpose == "wake" else mode)
            cmd = command_wake_rest(text) if text else None
            if cmd is not None:  # as the bridge (proxy.py): "Hey Command, ..." is a command, never a wake
                relay = match_relay(cmd, targets) if cmd and targets else None
                relay = STT_NEXT["relay_as"] or relay  # a scripted relay (two agents with near names: ambiguous)
                if purpose == "wake":
                    return self._json({"wake": None, "command": {"text": text, "relay": relay}})
                return self._json({"text": text, "command": cmd, **({"relay": relay} if relay else {})})
            if purpose == "wake":
                if STT_NEXT["wake_delay_ms"]:
                    time.sleep(STT_NEXT["wake_delay_ms"] / 1000)  # a phone round trip
                m = match_wake(heard, targets, **rule)
                near = near_wake(heard, targets) if m is None and STT_NEXT["near"] else None
                return self._json({"wake": m, "near": near} if near else {"wake": m})
            out = {"text": text}
            if wake:
                out["wake"] = match_wake(heard, targets, **rule)
                if out["wake"] is None and STT_NEXT["near"]:  # "tell X" relays only after "Hey Command"
                    out["near"] = near_wake(heard, targets)
            return self._json(out)
        if path == "/mock/rename-busy":
            d = json.loads(body or b"{}")
            if "delay_ms" in d:
                RENAME_CTL["delay_ms"] = int(d["delay_ms"] or 0)
            if d.get("sid"):
                (RENAME_BUSY.add if d.get("on", True) else RENAME_BUSY.discard)(d.get("sid"))
            return self._json({"busy": sorted(RENAME_BUSY)})
        if path == "/mock/rename-failed":
            d = json.loads(body or b"{}")
            with LOCK:
                row = next((r for r in SESSIONS if r["session_id"] == d.get("sid")), None)
                if row is not None:
                    row["rename_failed"] = {"name": d.get("name"), "reason": d.get("reason"), "at": int(time.time() * 1000)}
            return self._json({"ok": row is not None})
        m = re.fullmatch(r"/api/sessions/([^/]+)/mute", path)
        if m:  # F-178: the persona record's "muted", served with the roster (bridge main.py mute_session)
            data = json.loads(body or b"{}")
            with LOCK:
                row = next((r for r in SESSIONS if r["session_id"] == m.group(1)), None)
                if not row:
                    return self._json({"detail": "no such session"}, 404)
                if data.get("muted"):
                    row["muted"] = True
                else:
                    row.pop("muted", None)
            return self._json({"ok": True, "session_id": m.group(1), "muted": bool(data.get("muted")),
                               "leader": row.get("mute_leader"), "note": ""})
        m = re.fullmatch(r"/api/sessions/([^/]+)/rename", path)
        if m:
            data = json.loads(body or b"{}")
            if RENAME_CTL["delay_ms"]:
                time.sleep(RENAME_CTL["delay_ms"] / 1000)
            name = re.sub(r"\s+", " ", str(data.get("name") or "")).strip()
            with LOCK:
                row = next((r for r in SESSIONS if r["session_id"] == m.group(1)), None)
                if not row:
                    return self._json({"detail": f"Unknown session {m.group(1)}.", "code": "unknown_session", "can_wait": False}, 404)
                if not name or len(name) > 60 or name[0] in "/!":
                    return self._json({"detail": "A name cannot be empty.", "code": "bad_name", "can_wait": False}, 400)
                old = row.get("name")
                if m.group(1) in RENAME_BUSY:
                    if not data.get("when_idle"):
                        return self._json({"detail": f"{old} cannot be renamed right now: it is working.", "code": "busy", "can_wait": True}, 409)
                    row["rename_pending"] = {"name": name, "by": data.get("device"), "reason": "it is working",
                                             "until": int((time.time() + 900) * 1000)}
                    CLAUDE_RENAMES.append({"session_id": row["session_id"], "old": old, "name": name, "queued": True, "by": data.get("device")})
                    return self._json({"session_id": row["session_id"], "name": name, "old": old, "renamed": False, "queued": True,
                                       "reason": "it is working", "code": "busy", "until": row["rename_pending"]["until"], "warnings": []}, 202)
                rows = _names.apply([dict(x) for x in SESSIONS], NAMES.load())
                me = next(r for r in rows if r["session_id"] == row["session_id"])
                warns = [{"word": name, "against": r["name"], "session": r["name"], "kind": "session", "why": "same"}
                         for r in rows if r is not me and r.get("live") and _names.norm(r.get("name")) == _names.norm(name)]
                row.update(name=name, name_source="claude")
                row.pop("rename_pending", None)
                CLAUDE_RENAMES.append({"session_id": row["session_id"], "old": old, "name": name, "queued": False, "by": data.get("device")})
            return self._json({"session_id": row["session_id"], "name": name, "old": old, "renamed": True,
                               "route": "typed" if row.get("live") else "closed", "warnings": warns})
        m = re.fullmatch(r"/api/sessions/([^/]+)/name/check", path)
        if m:
            data = json.loads(body or b"{}")
            with LOCK:
                rows = _names.apply([dict(x) for x in SESSIONS], NAMES.load())
                row = next((r for r in rows if r["session_id"] == m.group(1)), {"session_id": m.group(1)})
                want = _names.wanted_nicknames(data.get("nicknames"), data.get("name"), data.get("alternates") or [], row.get("name"))
                return self._json(_names.check(NAMES, rows, row, want))
        if path == "/mock/names":  # seed session_names.json as written (an old file: migration)
            with LOCK:
                NAMES.path.write_text((body or b"{}").decode())
                return self._json(NAMES.load())
        if path == "/mock/transcript-add":  # {"sid", "items": [{role, text, ts}]}: history the Mac wrote
            d = json.loads(body or b"{}")
            with LOCK:
                TRANSCRIPTS.setdefault(d["sid"], []).extend(d.get("items") or [])
                row = next((x for x in SESSIONS if x["session_id"] == d["sid"]), None)
                if row:  # the roster says it wrote something (histwarm.js)
                    row["last_active"] = int(time.time() * 1000)
            return self._json({"ok": True})
        if path == "/mock/history":
            d = json.loads(body or b"{}")
            with LOCK:
                for k in ("delay_ms", "fail", "empty"):
                    if k in d:
                        HISTORY_CTL[k] = d[k]
            return self._json(HISTORY_CTL)
        if path == "/mock/delivery":
            d = json.loads(body or b"{}")
            with LOCK:
                for k in ("mode", "hold", "fail", "fail_count", "deliver_ms"):
                    if k in d:
                        DELIVERY[k] = d[k]
                if d.get("reset"):
                    DELIVERY["items"].clear()
                    DELIVERY["sends"].clear()
            return self._json({k: v for k, v in DELIVERY.items() if k not in ("items", "sends")})
        if path == "/mock/brief":  # {"sid", "brief": {...} | null}: the bridge's U for a session (arrival.js)
            d = json.loads(body or b"{}")
            with LOCK:
                BRIEFS[d["sid"]] = d.get("brief")
                RECEIPTS_VER[0] += 1
            return self._json({"ok": True})
        if path == "/mock/pile":  # {"sid", "pile": {...} | null}: the bridge's pile answer for a session
            d = json.loads(body or b"{}")
            with LOCK:
                PILES[d["sid"]] = d.get("pile")
                if "delayMs" in d:  # a slow bridge: each GET of this session's pile answers this late (arrivalgap.check.mjs)
                    PILE_DELAY[d["sid"]] = float(d.get("delayMs") or 0)
            return self._json({"ok": True})
        m = re.fullmatch(r"/api/sessions/([^/]+)/receipts", path)
        if m:  # the page's heard / seen report: only the "seen" ones are kept (pile.check.mjs)
            d = json.loads(body or b"{}")
            if d.get("seen") is True:
                with LOCK:
                    SEEN_POSTS.append({"sid": m.group(1), **d})
            return self._json({"turn_id": d.get("turn_id"), "heard": len(d.get("heard") or []), "seen": d.get("seen")})
        m = re.fullmatch(r"/api/sessions/([^/]+)/pile/heard", path)
        if m:
            d = json.loads(body or b"{}")
            with LOCK:
                PILE_HEARD.append({"sid": m.group(1), "hash": d.get("hash")})
                p = PILES.get(m.group(1))
                ok = bool(p and p.get("hash") == d.get("hash"))
                if ok:
                    PILES[m.group(1)] = None
            return self._json({"ok": ok, "marked": len(p.get("turns") or []) if ok else 0})
        if path == "/mock/receipts":  # {"sid", "rows": [...]}: the bridge's receipts of a session (Lightning round's backlog)
            d = json.loads(body or b"{}")
            with LOCK:
                RECEIPTS[d["sid"]] = d.get("rows") or []
                RECEIPTS_VER[0] += 1
            return self._json({"ok": True})
        if path == "/mock/phone-view":  # {"device", "session_id", "at"} or {}: the session the phone shows (mirror.check.mjs)
            d = json.loads(body or b"{}")
            PHONE_VIEW[0] = d if d.get("session_id") else None
            return self._json({"ok": True})
        if path == "/mock/receipts-delay":  # {"ms"}: how long GET /api/receipts/latest waits
            RECEIPTS_DELAY[0] = int(json.loads(body or b"{}").get("ms") or 0)
            return self._json({"ok": True})
        if path == "/mock/receipt-reads":  # reset the counts
            with LOCK:
                for k in RECEIPT_READS:
                    RECEIPT_READS[k] = 0
            return self._json({"ok": True})
        if path == "/mock/session":  # upsert a roster row (e.g. a session on another Mac whose turn just ended)
            d = json.loads(body or b"{}")
            with LOCK:
                s = self._session(d.get("session_id"))
                if s:
                    s.update(d)
                else:
                    SESSIONS.append({"live": True, "owner": "terminal", "status": "idle", "summary": None,
                                     "voice": "af_heart", "speed": 1.0, **d})
                    VOICES.setdefault(d["session_id"], {"voice": "af_heart", "speed": 1.0})
            return self._json({"ok": True})
        if path == "/mock/delivery/release":
            with LOCK:
                for e in DELIVERY["items"].values():
                    if e["state"] in ("queued", "typing"):
                        e.update(state="queued", code=None, reason=None, created=time.time() - 10)
                DELIVERY["hold"] = None
            return self._json({"ok": True})
        if path == "/mock/tts-delay":
            d = json.loads(body or b"{}")
            TTS_DELAY.update(ms=int(d.get("ms") or 0), match=d.get("match"), gen=TTS_DELAY["gen"] + 1)
            return self._json({"ok": True})
        if path == "/mock/stt":
            d = json.loads(body or b"{}")
            STT_NEXT["text"] = d.get("text")
            STT_NEXT["near"] = bool(d.get("near"))  # opt in: near misses as the bridge returns them
            STT_NEXT["relay"] = bool(d.get("relay"))  # opt in: "tell X ..." relays as the bridge returns them
            STT_NEXT["relay_as"] = d.get("relayAs")  # or exactly this relay ({id: null, ambiguous: [...]} asks which one)
            STT_NEXT["wake_delay_ms"] = int(d.get("wakeDelayMs") or 0)
            STT_NEXT["no_text_path"] = bool(d.get("noTextPath"))
            STT_NEXT["audio_down"] = bool(d.get("audioDown"))
            if d.get("resetLog"):
                STT_LOG.clear()
                STT_DEBUG_LOG.clear()
            return self._json({"ok": True})
        if path == "/api/stt-debug":
            try:
                meta = json.loads(form_field(body, "meta") or "{}")
            except ValueError:
                meta = {}
            STT_DEBUG_LOG.append({"uid": form_field(body, "uid"), "file": b'name="file"' in body, "meta": meta})
            return self._json({"ok": True})
        if path == "/api/tts":
            data = json.loads(body or b"{}")
            if not data.get("text"):
                return self._json({"detail": "text required"}, 422)
            TTS_LOG.append({"text": data["text"], "voice": data.get("voice")})
            del TTS_LOG[:-200]
            hold, match, gen = TTS_DELAY["ms"], TTS_DELAY["match"], TTS_DELAY["gen"]
            if hold and (not match or match in data["text"]):
                until = time.time() + (600 if hold < 0 else hold / 1000)
                while time.time() < until and TTS_DELAY["gen"] == gen:
                    time.sleep(0.05)
            audio = tone_wav(data["text"], data.get("voice", "af_heart"), float(data.get("speed", 1.0)))
            time.sleep(0.15)  # pretend synthesis latency
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(len(audio)))
            self.end_headers()
            try:
                self.wfile.write(audio)
            except (BrokenPipeError, ConnectionResetError):
                pass  # the page gave up on it (a stalled clip)
            return
        if path == "/api/voices/blend":
            data = json.loads(body or b"{}")
            audio = tone_wav("blend", "mix:" + json.dumps(data.get("parts")), 1.0)
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(len(audio)))
            self.end_headers()
            self.wfile.write(audio)
            return
        am = _addmac("POST", path, json.loads(body or b"{}") if path.startswith("/api/macs/add") else {},
                     (self.headers.get("Authorization") or "").startswith("Device "))
        if am:
            return self._json(am[0], am[1])
        if path in ("/api/dirs", "/api/personas", "/api/adopt") and not (self.headers.get("Authorization") or "").startswith("Device "):
            return self._json({"detail": "this device is not paired"}, 401)
        if path == "/api/adopt":  # bring an existing session in: it shows live under its Claude name
            data = json.loads(body or b"{}")
            ADOPT_POSTS.append(data)
            mach = data.get("machine") or "redmac"
            with LOCK:
                rows = MOCK_ADOPTABLE.get(mach, [])
                r = next((x for x in rows if x["session_id"] == data.get("session_id")), None)
            if not r or not r["addable"]:
                return self._json({"detail": "It is open in the Claude desktop app right now. Quit the Claude desktop app, then add it.",
                                   "open": "desktop"}, 409)
            if r["name"] == "Raced":
                why = "It is open in the Claude desktop app right now. Quit the Claude desktop app, then add it."
                with LOCK:
                    r.update(open=True, where="desktop", addable=False, reason=why)
                return self._json({"detail": why, "open": "desktop", "screen": ""}, 409)
            if r["name"] == "Broken":
                return self._json({"detail": "It did not start. Its screen is below.", "screen": "No conversation found with session ID"}, 502)
            sid = r["session_id"]
            row = {"session_id": sid, "name": r["name"], "cwd": r["cwd"], "live": True, "owner": "terminal",
                   "status": "idle", "summary": None, "attachable": True, "voice": "af_heart", "speed": 1.0,
                   "machine": mach, "model": "claude-sonnet-4", "persona": re.sub(r"[^A-Za-z0-9._-]+", "-", r["name"])}
            with LOCK:
                rows.remove(r)
                SESSIONS.insert(0, row)
                VOICES[sid] = {"voice": "af_heart", "speed": 1.0}
            return self._json({"added": True, "created": r["name"], "persona": row["persona"], "claude_name": r["name"],
                               "session_id": sid, "was": sid, "machine": mach, "cwd": r["cwd"],
                               "permission_mode": "default", "remote_control": True, "remote_control_note": None}, 201)
        if path == "/api/dirs":
            data = json.loads(body or b"{}")
            new = f"{data['path'].rstrip('/')}/{data['name']}"
            with LOCK:
                if data["name"] in MOCK_DIRS.setdefault(data["path"], []):
                    return self._json({"detail": f"'{data['name']}' already exists there."}, 400)
                MOCK_DIRS[data["path"]].append(data["name"])
            return self._json({"machine": data.get("machine") or "redmac", "path": new, "parent": data["path"], "dirs": [], "recent": []}, 201)
        if path == "/api/personas":  # a new agent: a live terminal session on the chosen Mac
            data = json.loads(body or b"{}")
            PERSONA_POSTS.append(data)
            mach, mode = data.get("machine") or "redmac", data.get("permission_mode") or ""
            if mode and mode not in MOCK_MODES.get(mach, {}).get("modes", []):  # checked on the server, as the bridge does
                return self._json({"detail": f"That permission mode is not one Claude on {mach} has."}, 422)
            if data.get("name") == "Stuck":  # a launch that never starts: the screen comes back
                return self._json({"detail": "The agent did not start. Its screen is below.",
                                   "screen": "Do you trust the files in this folder?\n> 1. Yes, proceed\n  2. No, exit"}, 502)
            sid = str(uuid.uuid4())
            row = {"session_id": sid, "name": data["name"], "cwd": data["cwd"], "live": True, "owner": "terminal",
                   "status": "idle", "summary": None, "attachable": True, "voice": "af_heart", "speed": 1.0,
                   "machine": data.get("machine") or "redmac", "model": data.get("model") or "claude-sonnet-4"}
            with LOCK:
                SESSIONS.insert(0, row)
                VOICES[sid] = {"voice": "af_heart", "speed": 1.0}
                if mode:
                    MOCK_LAST_MODE.update(mode=mode, name=data["name"], machine=mach)
            return self._json({"created": data["name"], "session_id": sid, "machine": row["machine"], "cwd": data["cwd"],
                               "model": data.get("model"), "permission_mode": mode, "first_prompt": None}, 201)
        if path == "/api/sessions":
            data = json.loads(body or b"{}")
            sid = str(uuid.uuid4())
            name = data.get("name") or "scratch"
            cwd = data.get("cwd") or "/Users/me/code/AgentOperator/voice/scratch/" + re.sub(r"[^A-Za-z0-9_-]", "-", name)
            s = {"session_id": sid, "name": name, "cwd": cwd, "live": False, "owner": None,
                 "status": None, "summary": None, "attachable": True, "voice": "af_heart", "speed": 1.0}
            with LOCK:
                SESSIONS.insert(0, s)
                VOICES[sid] = {"voice": "af_heart", "speed": 1.0}
            return self._json(s, 201)
        m = re.fullmatch(r"/api/sessions/([^/]+)/control", path)
        if m:
            s = self._session(m.group(1))
            data = json.loads(body or b"{}")
            CONTROLS.append({"session_id": m.group(1), **data})
            if data.get("action") == "model" and data.get("value") == "claude-sonnet-5":
                return self._json({"detail": "This session's Claude Code does not offer Sonnet 5."}, 400)
            if s and data.get("action") == "model":
                s["model"] = data.get("value")
            return self._json({"session_id": m.group(1), "action": data.get("action"),
                               "value": data.get("value"), "detail": data.get("value")})
        m = re.fullmatch(r"/api/sessions/([^/]+)/(attach|detach|send|interrupt)", path)
        if m:
            sid, action = m.groups()
            s = self._session(sid)
            if not s:
                return self._json({"detail": "unknown session"}, 404)
            if action == "attach" and s["live"] and s["owner"] == "terminal":
                return self._json({"detail": "owned by a live terminal process"}, 409)
            if action == "send":
                data = json.loads(body or b"{}")
                text = data.get("text", "")
                mid = data.get("message_id") or data.get("utterance_id")
                with LOCK:
                    if DELIVERY["fail"] and DELIVERY["fail_count"] > 0:
                        DELIVERY["fail_count"] -= 1
                        DELIVERY["sends"].append({"id": mid, "text": text, "refused": DELIVERY["fail"]})
                        if DELIVERY["fail"] == "down":
                            self.close_connection = True
                            try:
                                self.connection.shutdown(2)
                            except OSError:
                                pass
                            return
                        code = int(DELIVERY["fail"])
                        return self._json({"detail": "bridge updating, send again in a moment" if code == 503 else "unknown session" if code == 404 else "boom"}, code)
                    known = DELIVERY["items"].get(mid) if mid else None
                    DELIVERY["sends"].append({"id": mid, "text": text, "duplicate": bool(known), "sid": sid, "attachments": data.get("attachments") or []})
                    if DELIVERY["mode"] != "lifecycle":
                        TRANSCRIPTS.setdefault(sid, []).append({"role": "user", "text": text, "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
                        return self._json({"turn_id": f"turn-{uuid.uuid4().hex[:8]}"}, 202)
                    if known:
                        return self._json({**_delivery_view(known), "duplicate": True}, 202)
                    e = {"id": mid, "turn_id": f"turn-{uuid.uuid4().hex[:8]}", "session_id": sid, "state": "queued",
                         "code": None, "reason": None, "created": time.time(), "delivered_at": None, "text": text}
                    if DELIVERY["hold"]:
                        e.update(state="typing", code=DELIVERY["hold"], reason="the terminal has unsent text"
                                 if DELIVERY["hold"] == "unsent_text" else "the terminal is showing a menu or a question")
                    DELIVERY["items"][mid or e["turn_id"]] = e
                    return self._json(_delivery_view(e), 202)
            return self._json({"ok": True})
        return self._json({"detail": "not found"}, 404)


RUN_TOKEN = ""  # --token: this run's name, served at GET /mock/token and on every answer


def main():
    global RUN_TOKEN
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8020)
    ap.add_argument("--token", default="")
    args = ap.parse_args()
    RUN_TOKEN = args.token
    # A stopped mock leaves nothing behind: its temp folder (names, settings) goes with it.
    import shutil
    import signal

    def _bye(*_):
        shutil.rmtree(NAMES.path.parent, ignore_errors=True)
        raise SystemExit(0)
    signal.signal(signal.SIGTERM, _bye)
    signal.signal(signal.SIGINT, _bye)
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"[mock] serving {WEB_ROOT} at http://127.0.0.1:{args.port}/?mock=1")
    srv.serve_forever()


if __name__ == "__main__":
    main()
