#!/usr/bin/env python3
"""Writes sample-night.jsonl: a synthetic client.log for test_restarts.py (standard library only,
deterministic: the same file on every run).

    python3 tests/fixtures/restarts/make_sample_night.py

One phone (100.64.0.10) from just after midnight to about 1:24 AM on Dec 6 2026, Mountain time,
in client.log's shape: one batch per line {"ts", "ip", "ua", "events"}, one event per batch, the
batch's "ts" half a second after the event's own "t" (ms). Every start in it, as restarts.py
should read it:

    12:04 AM  first start of the night                       f (not his)
    12:18 AM  force-quit from the app switcher, crash report a high
    12:27 AM  force-quit from the app switcher, no report    a high
    12:50 AM  iOS starts it in the background                c (not his)
    1:05 AM   the app reloads itself (foreground probe)      s (not his)
    1:20 AM   a quick look away and back, then a force-quit  a high

so his restarts are exactly 12:18, 12:27 and 1:20 AM. In between he uses it: holds, sends,
replies playing, session switches, the voice engines loading. Session ids are made up (they
contain "0000").
"""

import json
import random
from pathlib import Path

OUT = Path(__file__).resolve().parent / "sample-night.jsonl"
MIDNIGHT = 1796540400.0  # Dec 6 2026 12:00 AM Mountain (UTC-7)
IP = "100.64.0.10"
UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148"[:80]
WEB = "3e5a0c91d7"
SHELL = 2612051916
SESSIONS = ["2f6b91c4-0000-4a1e-9d3b-5c7e0a8f6d21", "b70e3d58-0000-4f62-8a19-e4c2d7a9b013",
            "5a19c7e2-0000-4b8d-a6f0-37d1e9c4b582"]
VOICES = ["am_michael", "af_nova", "bm_lewis", "af_aoede"]

rng = random.Random(20261206)
events: list[tuple[float, dict]] = []


def at(h: int, m: int, s: float) -> float:
    return MIDNIGHT + h * 3600 + m * 60 + s


def ev(t: float, kind: str, /, **f) -> float:
    events.append((t, {"t": int(round(t * 1000)), "ev": kind, **f}))
    return t


def nat(t, state, app, **f):
    return ev(t, "app-lifecycle", state=state, appState=app, native=True, **f)


def web(t, state, **f):
    return ev(t, "app-lifecycle", state=state, source="web", **f)


def engines(t: float) -> float:
    """The voice engines and the mic coming up after a launch."""
    ev(t, "audio-config", n=1, kind="arm", armedBefore=False, to="playAndRecord/voiceChat/[speaker,hfp,a2d",
       ms=1, why="launch", **{"from": "playAndRecord/default/[speaker]"}, lock="call")
    ev(t + 0.85, "native-capture-timing", buildMs=rng.randint(60, 110), why="always-on mic on: app active",
       core="voicecore", vpMs=rng.randint(50, 90), inputs="BluetoothHFP", firstBufMs=rng.randint(400, 900),
       appState="active", inputWaitMs=0, native=True)
    ev(t + 1.47, "tts-local-engine", state="downloaded")
    ev(t + 1.55, "stt-local-engine", engine="parakeet", state="loading")
    ev(t + 1.8, "stt-local-load", engine="parakeet", ms=rng.randint(200, 320), download=False)
    ev(t + 1.81, "stt-local-engine", engine="parakeet", state="ready")
    ev(t + 1.9, "tts-local-engine", state="loading")
    ev(t + 2.4, "tts-local-load", download=False, vocoder="float32", ms=rng.randint(850, 1000),
       warmMs=rng.randint(700, 850), hw="iPhone17,2", memBeforeMB=rng.randint(20, 30), memAfterMB=rng.randint(125, 140),
       sme=1, diskMB=148)
    ev(t + 2.41, "tts-local-engine", state="ready")
    ev(t + 4.8, "mic-warm", ctx="running")
    ev(t + 5.2, "delivery-restored", n=rng.randint(0, 2), pending=0)
    return ev(t + 5.3, "handsfree-on", warm=True, ctx="running")


def launch(t: float, active: bool = True, crash_gap: float | None = None, last_t: float | None = None,
           version: str = WEB) -> float:
    """A native launch: the shell's standby launch, the app's states, the page's boot."""
    ev(t - 0.07, "standby-launch", mode="always", appState="background", lock="call", muted=False, input="phone",
       native=True)
    nat(t, "launch", "background")
    if active:
        nat(t + 0.03, "foreground", "inactive")
        nat(t + 0.12, "active", "inactive")
    b = t + 1.49
    if crash_gap is not None:
        ev(b, "crash-report-prev", gapMs=int(crash_gap * 1000), prevVersion=version, hiddenAtDeath=False,
           lastEventT=int(round(last_t * 1000)), version=version, shellBuild=SHELL)
    web(b, "boot", persisted=False, visible="visible" if active else "hidden")
    web(b + 0.08, "pageshow", persisted=False)
    ev(b + 1.64, "ws-open")
    ev(b + 1.64, "client-info", shellBuild=SHELL, webVersion=version)
    return engines(b + 2.0) if active else b + 1.64


def leave(t: float) -> float:
    """He leaves the app from the app switcher: resign, the background, the page hidden."""
    nat(t, "resign", "active")
    nat(t + rng.uniform(0.75, 1.05), "background", "background")
    h = web(t + 1.09, "hidden")
    return ev(h + 0.006, "visibility", state="hidden", ctx="running")


def turn(t: float, sid: int | None = None) -> float:
    """One spoken turn: a hold, the send, the reply thought about and played."""
    if sid is not None:
        ev(t, "action", name="session-switch", to=SESSIONS[sid], by=rng.choice(["chip", "rapid"]))
        ev(t + 0.39, "history-shown", **{"from": rng.choice(["cache", "network"])}, n=200, ms=rng.randint(120, 420),
           early=True)
        t += rng.uniform(4, 9)
    ev(t, "state", name="micState", **{"from": "standby"}, to="recording")
    t += rng.uniform(3, 25)
    ev(t, "hold-release", msSinceSpeech=rng.randint(150, 4500), detector=True, tail=False, speechAfterLift=False,
       holdBackMs=rng.randint(300, 330), end="sent", joined=0, joinedTailMs=0)
    ev(t + 0.01, "state", name="micState", **{"from": "recording"}, to="standby")
    ev(t + 0.41, "send", chars=rng.randint(12, 480), attachments=0, path="native")
    ev(t + 1.12, "thinking-start")
    ev(t + 1.12, "delivery", outcome="delivered", kind="voice", ms=rng.randint(450, 1400), retries=0, code=None,
       legacy=False, restored=False, here=True)
    think = rng.uniform(6, 40)
    t += 1.12 + think
    ev(t, "state", name="playback", **{"from": "idle"}, to="playing")
    ev(t + 0.06, "tts-first-audio", ms=rng.randint(90, 900), chars=rng.randint(10, 240), voice=rng.choice(VOICES),
       where="mac", cached=rng.random() < 0.4)
    ev(t + 0.06, "thinking-stop", why="spoken", ms=int(think * 1000))
    if rng.random() < 0.3:
        ev(t + rng.uniform(2, 5), "tts-slow-clip", ms=rng.randint(3100, 5200), mac=rng.randint(2900, 4900), how="made",
           chars=rng.randint(150, 260), asks=1)
    t += rng.uniform(4, 30)
    ev(t, "state", name="playback", **{"from": "playing"}, to="idle")
    return t


def use(t: float, until: float) -> float:
    cur = 0
    while t + 115 < until:  # a turn takes at most about 110 s
        switch = rng.random() < 0.4
        if switch:
            cur = (cur + 1) % len(SESSIONS)
        t = turn(t, cur if switch else None) + rng.uniform(60, 240)
    return t


# 12:04 AM: the first start of the night.
t = launch(at(0, 4, 31.204))
use(t + 20, at(0, 18, 0))

# 12:18 AM: he leaves through the app switcher and the app dies right away; he reopens it and the
# new page reports the old one's unclean end.
hidden = leave(at(0, 18, 17.172))
t = launch(at(0, 18, 19.812), crash_gap=at(0, 18, 21.302) - hidden, last_t=hidden)
use(t + 15, at(0, 27, 30))

# 12:27 AM: the same, without a crash report this time.
leave(at(0, 27, 40.327))
t = launch(at(0, 27, 42.887))
use(t + 20, at(0, 36, 0))

# 12:36 AM: he puts the phone down; the app stays in the background until iOS ends it unseen.
leave(at(0, 36, 12.5))
ev(at(0, 37, 10.4), "ws-closed", code=1006, reason="", wasClean=False)

# 12:50 AM: iOS starts it in the background (the always-on mic); he opens it at 12:58 AM.
launch(at(0, 50, 9.733), active=False)
nat(at(0, 58, 2.1), "foreground", "background", awayMs=470000)
nat(at(0, 58, 2.35), "active", "inactive", awayMs=470250)
web(at(0, 58, 2.36), "visible", awayMs=470260)
ev(at(0, 58, 2.361), "visibility", state="visible", ctx="running")
ev(at(0, 58, 2.4), "native-app-active", src="app-state", ms=rng.randint(200, 400))
ev(at(0, 58, 2.41), "webview-probe", ok=True, booted="boolean", ms=12, native=True)
ev(at(0, 58, 2.5), "foreground-probe", ok=True, link="open", ms=17, reloaded=False, why="link-open", native=True)
t = engines(at(0, 58, 3.0))
use(t + 10, at(1, 5, 0))

# 1:05 AM: back from a short look away, the link is not open: the shell reloads the page itself.
leave(at(1, 5, 2.0))
nat(at(1, 5, 9.2), "foreground", "background", awayMs=6200)
nat(at(1, 5, 9.4), "active", "inactive", awayMs=6400)
ev(at(1, 5, 9.43), "foreground-probe", ok=False, link="unknown", ms=1503, reloaded=True, why="link-not-open", native=True)
web(at(1, 5, 11.1), "boot", persisted=False, visible="visible", navType="reload")
ev(at(1, 5, 12.3), "ws-open")
ev(at(1, 5, 12.31), "client-info", shellBuild=SHELL, webVersion=WEB)
ev(at(1, 5, 12.9), "update-restored", micOn=True, flowing=True)
use(at(1, 5, 30), at(1, 19, 50))

# 1:20 AM: a glance at another app and back, then he leaves again and the app dies at once.
nat(at(1, 19, 56.974), "resign", "active")
nat(at(1, 20, 1.006), "active", "inactive")
nat(at(1, 20, 1.44), "resign", "active")
nat(at(1, 20, 3.203), "background", "background")
web(at(1, 20, 3.388), "hidden")
ev(at(1, 20, 3.391), "visibility", state="hidden", ctx="running")
ev(at(1, 20, 7.06), "native-bg-return", awayMs=3781, survived=True, drained=1, droppedMs=0, running=True)
web(at(1, 20, 7.069), "visible", awayMs=3681)
ev(at(1, 20, 7.07), "visibility", state="visible", ctx="running")
nat(at(1, 20, 7.082), "foreground", "background", awayMs=3879)
nat(at(1, 20, 7.338), "active", "inactive", awayMs=4134)
ev(at(1, 20, 7.35), "native-app-active", src="app-state", ms=3962)
ev(at(1, 20, 7.352), "foreground-probe", ok=True, link="open", ms=14, reloaded=False, why="link-open", native=True)
hidden = leave(at(1, 20, 12.227))
t = launch(at(1, 20, 46.461), crash_gap=at(1, 20, 47.95) - hidden, last_t=hidden)
nat(at(1, 20, 53.836), "resign", "active")
nat(at(1, 20, 54.2), "active", "inactive")
use(t + 12, at(1, 24, 30))

events.sort(key=lambda x: x[0])
OUT.write_text("".join(json.dumps({"ts": round(e["t"] / 1000 + 0.5, 3), "ip": IP, "ua": UA, "events": [e]}) + "\n"
                       for _, e in events))
print(f"wrote {OUT} ({len(events)} batches)")
