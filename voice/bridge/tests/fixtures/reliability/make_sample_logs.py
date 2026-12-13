#!/usr/bin/env python3
"""Writes client-slice.jsonl and deploys-slice.txt: a synthetic evening of the phone app's logs for
test_reliability.py (standard library only, deterministic: the same files on every run).

    python3 tests/fixtures/reliability/make_sample_logs.py

client-slice.jsonl is in client.log's shape: one batch per line {"ts", "ip", "ua", "events"}, the
batch's "ts" a little after its last event's "t" (ms); batches written while the link was down
arrive after it is back. deploys-slice.txt is deploys.log's shape (local times, Mountain).

Dec 5 2026, 9:58 PM to Dec 6 1:30 AM, Mountain time. One phone (100.64.0.10, and 127.0.0.1 when
it comes through the link relay) and two Mac windows (100.64.0.20 and .30). What the report should
find in it:

    10:02:24 PM  "Can't reach the Mac", 75.5 s: the Mac stops answering health checks, he taps the
                 link banner once, the page dies and comes back (its crash report carries the
                 banner tap, the health failures and the outage start); catch-up closes it
    10:41 PM     the headset mic stalls after a reply: a 96 s zero-frames mic outage and a 62 s
                 silent headset mic in the same minutes
    11:35:15 PM  a deploy restarts the bridge: a 25 s outage announced as one
    12:44 AM     he force-quits the app and reopens it
    1:18 to 1:29 AM  two drains: three of his sends kept as "updating" and delivered 87, 70 and
                 123 s later (the last one started at 1:27 AM)

deploys-slice.txt: one deploy that went through (11:35 PM) and one deferred (1:19 AM), plus the
waits and a coalesced one. Everything else is ordinary use: holds, sends, replies, taps, the
shell's audio and driving events. Session ids are made up (they contain "0000").
"""

import json
import random
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEC5 = 1796454000.0  # Dec 5 2026 12:00 AM Mountain (UTC-7)
PHONE, LINK, MAC1, MAC2 = "100.64.0.10", "127.0.0.1", "100.64.0.20", "100.64.0.30"
UA_PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148"[:80]
UA_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Safari/605.1.15"[:80]
V1, V2 = "4b7e19a2c3", "d08f6e3b51"  # web versions before and after the 11:35 PM deploy
SHELL = 2612051916
SIDS = ["6e2a90d4-0000-4c1b-8f37-a59d02e6b7c1", "a41c7f02-0000-4e8d-b3a6-1d9e5c27f480",
        "0f9d3b6e-0000-4a72-9c5e-e8b14d63a2f9", "c37e5a19-0000-4d06-a8f1-7b2c9e04d65a"]
VOICES = ["af_aoede", "af_nova", "am_michael", "bm_fable", "bm_lewis", "blend"]

rng = random.Random(20261205)
phone: list[dict] = []  # (the phone's events, in order of "t")
other: list[tuple[str, str, dict]] = []  # (ip, ua, event) for the link relay and the Mac windows
late: dict[int, float] = {}  # id(event) -> when its batch could leave (the link was down)
deploys: list[tuple[float, str]] = []


def pm(h: int, m: int, s: float) -> float:
    return DEC5 + (h + 12) * 3600 + m * 60 + s


def am(h: int, m: int, s: float) -> float:
    return DEC5 + 86400 + (h % 12) * 3600 + m * 60 + s


def ms(t: float) -> int:
    return int(round(t * 1000))


def ev(t: float, kind: str, /, native: bool = False, **f) -> dict:
    """One phone event. The shell's own events (native) come with their fields in no set order."""
    e = {"t": ms(t), "ev": kind, **f}
    if native:
        e["native"] = True
        items = list(e.items())
        rng.shuffle(items)
        e = dict(items)
    phone.append(e)
    return e


def elsewhere(ip: str, ua: str, t: float, kind: str, /, **f) -> None:
    other.append((ip, ua, {"t": ms(t), "ev": kind, **f}))


def tap(t: float, target: str, role: str, cls: str, g: int, gesture: str = "tap") -> None:
    down = rng.randint(60, 180)
    ev(t, "ui-gesture", g=g, target=target, role=role, cls=cls, pt="touch", downT=ms(t) - down, ms=down,
       dx=rng.randint(-3, 3) if gesture == "tap" else rng.randint(40, 160), dy=rng.randint(-3, 3),
       gesture=gesture, end="pointerup", prevented=False, endPrevented=False, canceled=False)


G = [0]


def gid() -> int:
    G[0] += 1
    return G[0]


def turn(t: float, sid: int | None = None, voice: str | None = None) -> float:
    """One spoken turn as the page logs it: the hold, the phone's transcription, the send, the
    reply thought about and played."""
    if sid is not None:
        g = gid()
        ev(t, "action", name="transport-next", g=g, gAge=rng.randint(4, 12), gDown=False)
        ev(t + 0.005, "rapid-skip", to=SIDS[sid], waiting=rng.randint(1, 7), how="next")
        t += rng.uniform(2, 6)
    ev(t, "action", name="mic-press", voiceOff=False, micOn=True, standby=True)
    ev(t + 0.002, "action", name="mic-hold-start")
    clip = round(rng.uniform(1.8, 24.0), 1)
    t += clip
    ev(t, "action", name="mic-release", kind="hold", ms=int(clip * 1000), viaVad=True, msSinceSpeech=rng.randint(150, 900))
    ev(t + 0.002, "hold-release", msSinceSpeech=rng.randint(150, 900), detector=True, tail=False, speechAfterLift=False,
       holdBackMs=rng.randint(305, 330), end="sent", graceEnd=None, joined=0, joinedTailMs=0, gesture=None, clipSec=clip)
    chars = rng.randint(8, 420)
    ev(t + 0.15, "stt-local", uid=f"u-{rng.randint(10000, 99999)}", engine="parakeet", ms=rng.randint(60, 240),
       clipSec=clip, chars=chars, rttMs=rng.randint(70, 260))
    ev(t + 0.2, "action", name="send", chars=chars)
    ev(t + 0.2, "reply-read", reason="replied")
    ev(t + 0.23, "send", chars=chars, attachments=0, path="native")
    ev(t + 0.7, "phone-alert", priority=2, why="live", raised=True)
    ev(t + 0.88, "thinking-start")
    ev(t + 0.88, "delivery", outcome="delivered", kind="voice", ms=rng.randint(380, 1600), retries=0, waited=None,
       code=None, legacy=False, restored=False, here=True)
    think = rng.uniform(5, 45)
    t += 0.88 + think
    ev(t, "thinking-stop", why="spoken", ms=int(think * 1000))
    v = voice or rng.choice(VOICES)
    if v == "blend":
        ev(t - 0.2, "tts-local-fallback", why="blend", voice="blend")
    ev(t + 0.05, "tts-first-audio", ms=rng.randint(80, 1900), chars=rng.randint(10, 260), voice=v, where="mac",
       cached=rng.random() < 0.35)
    t += rng.uniform(4, 35)
    ev(t, "playback-end", ctx="running")
    return t


def chatter(t: float) -> None:
    """Something else the page or the shell logs now and then while he uses it."""
    pick = rng.randrange(14)
    if pick == 0:
        ev(t, "visibility", state="hidden", ctx="running")
        ev(t + 0.01, "app-lifecycle", state="hidden", source="web")
        ev(t + 0.3, "native-bg-keep", why="hidden, mic live", input=True, running=True, on=True, appState="background",
           native=True)
        back = t + rng.uniform(3, 40)
        ev(back, "app-lifecycle", state="visible", source="web", awayMs=int((back - t) * 1000))
        ev(back + 0.001, "visibility", state="visible", ctx="running")
        ev(back + 0.02, "native-bg-keep", why="visible", input=True, running=True, on=False, appState="inactive",
           native=True)
        ev(back + 0.05, "track-unmuted", ctx="running")
    elif pick == 1:
        n = rng.randint(0, 3)
        ev(t, "rapid-count", on=rng.random() < 0.5, n=n, sids=[s[:8] for s in SIDS[:n]], news=rng.randint(0, n))
    elif pick == 2:
        n = rng.randint(0, 2)
        ev(t, "open-items", on=False, n=n, needs=n,
           list=[{"kind": rng.choice(["verdict", "reply"]), "why": "verdict", "age": rng.randint(30, 5000)} for _ in range(n)])
    elif pick == 3:
        ev(t, "notices", n=0, needs=0, list=[])
    elif pick == 4:
        ev(t, "voicecore-input-mute", muted=rng.random() < 0.5, native=True)
    elif pick == 5:
        ev(t, "driving-class", confidence=rng.randint(1, 3), src=rng.choice(["live", "replay"]),
           automotive=False, stationary=True, native=True, **{"class": "parked", "from": "notDrive"})
    elif pick == 6:
        ev(t, "cue-plan", route="headset", driving=False, listen=True, listenDb=0, thinkDb=rng.choice([0, -6]))
    elif pick == 7:
        tap(t, "#transcript", "section", "transcript", gid(), gesture=rng.choice(["tap", "drag-vertical"]))
    elif pick == 8:
        g = gid()
        tap(t, "[aria-label=Read this reply aloud]", "button", "replay-btn", g)
        ev(t + 0.003, "action", name="play", g=g, gAge=rng.randint(3, 9), gDown=False, offset=rng.randint(0, 300),
           single=False)
        ev(t + 0.05, "replay", sentences=rng.randint(1, 6), offset=rng.randint(0, 300))
    elif pick == 9:
        ev(t, "tts-local-engine", state="ready")
    elif pick == 10:
        ev(t, "unheard-reply", why="reconnect", n=rng.randint(1, 3))
    elif pick == 11:
        ev(t, "wake-check", result="no match", checks=rng.randint(10, 60))
    elif pick == 12:
        ev(t, "standby-state", appState="active", why="check", recoveries=0, losses=0, native=True, live=True, want=True,
           fallback=False, interruptions=0)
    else:
        ev(t, "settings-sync", pushed=[], changed=[rng.choice(["drivingMode", "speed", "cues"])])


def use(t: float, until: float, sids: bool = True) -> float:
    """Turns, and chatter during them, from t; the last one ends before until (a turn takes at
    most about 111 s)."""
    cur = 0
    while t + 115 <= until:
        if rng.random() < 0.5:
            chatter(t + rng.uniform(1, 20))
        sid = None
        if sids and rng.random() < 0.35:
            cur = (cur + 1) % len(SIDS)
            sid = cur
        t = turn(t, sid) + rng.uniform(60, 300)
    return t


def deploy_line(t: float, text: str) -> None:
    deploys.append((t, text))


# ---------- 9:58 PM: the evening starts mid-session ----------

elsewhere(MAC1, UA_MAC, pm(9, 57, 52.1), "app-lifecycle", state="boot", source="web", persisted=False, visible="visible")
elsewhere(MAC1, UA_MAC, pm(9, 57, 53.0), "ws-open", downMs=0)
elsewhere(MAC1, UA_MAC, pm(9, 57, 53.1), "client-info", shellBuild=None, webVersion=V1)
ev(pm(9, 58, 10.3), "client-info", shellBuild=SHELL, webVersion=V1)
ev(pm(9, 58, 10.4), "driving-motion-config", why="load", auto=True, running=True, driving=False, auth="authorized",
   available=True, asked=True, posted="off", native=True, **{"class": "notDrive"})
t = use(pm(9, 58, 14.0), pm(10, 0, 10))

# ---------- 10:02 PM: the Mac stops answering; the page dies and comes back ----------

t = turn(pm(10, 0, 12.4), voice="am_michael")
g = gid()
tap(pm(10, 2, 8.6), "[data-action=approval-allow]", "button", "btn", g)
ev(pm(10, 2, 8.65), "action", name="approval-answer", g=g, gAge=38, gDown=False, decision="allow", kind="self_clear",
   result="http 200")
# What the dying page kept (its crash report brings these back; it never sent them itself).
S = pm(10, 2, 24.0)
dying = [
    {"t": ms(S - 8.1), "ev": "native-bg-keep", "why": "visible", "on": False, "native": True},
    {"t": ms(S - 4.0), "ev": "health-failed", "err": "Fetch is aborted", "ms": 4001, "down": False},
    {"t": ms(S), "ev": "outage-start", "why": "health", "active": True},
    {"t": ms(S + 4.2), "ev": "health-failed", "err": "Fetch is aborted", "ms": 4002, "down": True},
    {"t": ms(S + 12.6), "ev": "health-failed", "err": "Fetch is aborted", "ms": 4000, "down": True},
    {"t": ms(S + 17.0), "ev": "wake-nearmiss", "text": "hey tide are you there", "best": "TideOS", "action": "drop"},
    {"t": ms(S + 21.3), "ev": "health-failed", "err": "Fetch is aborted", "ms": 4001, "down": True},
    {"t": ms(S + 33.9), "ev": "ui-gesture", "g": gid(), "target": "#linkBanner", "role": "status", "cls": "link-banner",
     "pt": "touch", "downT": ms(S + 33.8), "ms": 96, "dx": 0, "dy": 1, "gesture": "tap", "end": "pointerup",
     "prevented": False, "endPrevented": False, "canceled": False},
    {"t": ms(S + 34.0), "ev": "action", "name": "link-banner-tap", "g": G[0]},
    {"t": ms(S + 34.4), "ev": "mic-hidden-summary", "standby": True, "sec": 30, "frames": 1406},
]
last_t = S + 34.4
boot = pm(10, 3, 12.05)
ev(boot, "app-lifecycle", state="boot", source="web", persisted=False, visible="visible")
ev(boot + 0.01, "crash-report-prev", gapMs=int((boot - last_t) * 1000), prevVersion=V1, hiddenAtDeath=False,
   hiddenForMs=None, lastEventT=ms(last_t), version=V1, shellBuild=SHELL, lifecycle="visible", events=dying)
ev(boot + 0.02, "native-conversation", live=False, why="attach", minutes=10)
ev(boot + 0.02, "native-core", asked={}, core="voicecore", idle="pause", headset="hfp", headsetActive="hfp", echo=False,
   hold=0, guard=True, live=10)
ev(boot + 0.03, "native-standby", why="load", phase="starting", muted=False, mode="always", input="phone")
ev(boot + 0.25, "link", at=ms(boot - 2.0) + 0.3052)
ev(boot + 0.27, "cue-plan", route="headset", driving=False, listen=True, listenDb=0, thinkDb=0)
for k, (a, b) in enumerate([(0.9, "starting"), (6.0, "live")]):
    ev(boot + a, "native-standby", why="shell", phase=b, muted=False, mode="always", input="phone", native=True)
ev(boot + 8.1, "app-active", reason="app active", type="appActive", activate_ms=0, running=True, track="live")
for k in range(3):  # the Mac still not answering while it comes back
    ev(boot + 2 + 6 * k, "webview-probe", booted="undefined" if k == 0 else "boolean", err="", ms=rng.randint(9, 40),
       ok=k > 0, native=True)
E = S + 75.5
for e in phone:  # written while the link was still down: posted once it is back
    if boot <= e["t"] / 1000 < E - 1.6:
        late[id(e)] = E - 1.2
ev(E - 1.6, "ws-open", downMs=73900)
ev(E - 1.3, "action", name="handsfree-start")
ev(E - 0.4, "places-sync", why="load", places=2, enabled=True, auth="always")
ev(E, "catch-up", why="boot", ms=75500, cut=0, missed=0, items=0, others=2, sent=0, his=True, quiet=False, hidden=False)
ev(E + 0.02, "unheard-reply", why="load", n=4)
ev(E + 0.8, "talkback-shared", muted=False, ok=True)
ev(E + 2.9, "scrub-start", at=9, of=13)
ev(E + 3.3, "scrub-end", **{"from": 9}, steps=2)
ev(E + 3.4, "scrub-resume", ms=87, cached=True)
t = use(E + 20, pm(10, 41, 0))

# ---------- 10:41 PM: the headset mic goes silent after a reply ----------

PE = pm(10, 41, 25.0)
ev(PE - 13.0, "thinking-stop", why="spoken", ms=9100)
ev(PE - 12.9, "tts-first-audio", ms=410, chars=131, voice="bm_lewis", where="mac", cached=False)
ev(PE, "playback-end", ctx="running")
ev(PE + 0.4, "audio-claim", why="listening")
ev(PE + 10.5, "mic-stalled", gap=1600, ctx="running")
for k, (dt_, step, silent) in enumerate([(21.0, "restart", 10219), (32.0, "restart", 10455), (55.0, "rebuild", 3368)]):
    when_ = PE + dt_
    why = f"silent input {silent} ms" if step == "restart" else f"rebuild: silent input {silent} ms"
    if step == "restart":
        ev(when_ - 0.01, "voicecore-restart", reason=f"silent input {silent} ms", capture=True, appState="active",
           n=k + 1, native=True)
    else:
        ev(when_ - 0.01, "voicecore-rebuild", reason=f"silent input {silent} ms", capture=True, appState="active",
           n=1, aliveS=rng.randint(30, 90), playing=0, native=True)
        ev(when_ - 0.005, "voicecore-engine-end", reason=why, lock="call", n=1, starts=3, aliveS=44, expected=True,
           unexpected=False, native=True)
    ev(when_, "native-capture-start", why=why, ms=rng.randint(40, 90), input="48000 Hz 1 ch", vp=True, restarts=k,
       start="same", core="voicecore")
    ev(when_ + 0.002, "native-engine-restart", why=why, n=k + 1, input=True)
    ev(when_ + 0.01, "voicecore-silent", ms=silent, reselected="BluetoothHFP", appState="active", phoneMic=False,
       otherAudio=False, input="BluetoothHFP:Headset", dataSource="", step=step, appMuted=False, vpMuted=False,
       native=True)
ev(PE + 77.0, "native-capture-timing", buildMs=71, why="rebuild: silent input 3368 ms", core="voicecore", vpMs=66,
   inputs="BluetoothHFP", firstBufMs=702, appState="active", inputWaitMs=0, activeMs=0, native=True)
ev(PE + 77.0, "voicecore-silent", ms=62000, reselected="BluetoothHFP", appState="active", phoneMic=False,
   otherAudio=False, input="BluetoothHFP:Headset", dataSource="", step="recovered", after="rebuilt", appMuted=False,
   vpMuted=False, native=True)
ev(PE + 96.0, "mic-frames-back", after="recovering")
ev(PE + 96.0, "mic-outage", ms=96000, path="native", mode="standby", input="BluetoothHFP", kind="zero-frames",
   trigger="playback-end", taps=2, recoveredBy="self")
g = gid()
tap(PE + 120.0, "#typeInput", "textarea", "btn", g)
ev(PE + 120.1, "action", name="text-tap", g=g, gAge=305, gDown=False, act=None)
ev(PE + 121.0, "voicecore-typing", why="field", appState="active", route="BluetoothHFP:Headset", mode="on", playing=0,
   live=True, on=True, ms=0, native=True)
ev(PE + 121.0, "typing-mic", on=True, prior="standby", micOn=True, warm=True, native=True)
ev(PE + 121.01, "native-typing", on=True, why="field")
ev(PE + 121.02, "voicecore-hold", appState="active", on=True, route="BluetoothHFP:Headset", why="typing: field", native=True)
ev(PE + 126.5, "voicecore-typing", why="blur", appState="active", route="BluetoothHFP:Headset", mode="on", playing=0,
   live=True, on=False, ms=5500, native=True)
ev(PE + 126.5, "native-typing", on=False, why="blur")
ev(PE + 126.6, "action", name="typing-mic-off", why="blur", prior="standby")
t = use(PE + 150, pm(11, 32, 30))

# ---------- 11:35 PM: a deploy restarts the bridge ----------

deploy_line(pm(11, 32, 45), "deploy waiting: read-aloud button spacing (quiet 120s, cap 900s)")
ev(pm(11, 32, 46.2), "update-waiting-for-quiet")
ev(pm(11, 34, 41.0), "settings-applied", keys=["speed"])
D = pm(11, 35, 15.0)
down = [ev(D - 0.5, "update-announce", why="bridge restart", shown=True),
        ev(D - 0.01, "ws-closed", code=1012, reason="", wasClean=False),
        ev(D, "outage-start", why="stream", active=True, deploy=True),
        ev(D + 6.2, "health-failed", err="Load failed", ms=12, down=True)]
for e in down:
    late[id(e)] = D + 24.6
ev(D + 23.9, "ws-open", downMs=23900)
ev(D + 25.0, "catch-up", why="reconnect", ms=25000, cut=0, missed=1, items=1, others=0, sent=0, his=True, quiet=False,
   hidden=False)
ev(D + 25.1, "update-complete", **{"from": V1}, to=V2)
ev(D + 25.2, "client-info", shellBuild=SHELL, webVersion=V2)
ev(D + 25.3, "update-restored", micOn=True, flowing=True)
ev(D + 25.4, "log-backlog", n=1)
ev(D + 31.0, "foreground-probe", ms=30, reloaded=False, ok=True, link="unknown", why="link-unknown", native=True)
deploy_line(pm(11, 35, 20), 'deployed: read-aloud button spacing; drain {"waited_s":0.0,"quiet_wait_s":148.2,'
            '"still_busy":[],"still_recording":[],"ignored_stuck":[]}')
elsewhere(MAC1, UA_MAC, D + 0.2, "ws-closed", code=1012, reason="", wasClean=False)
elsewhere(MAC1, UA_MAC, D + 0.2, "outage-start", why="stream", active=False, deploy=True)
elsewhere(MAC1, UA_MAC, D + 27.9, "ws-open", downMs=27700)
elsewhere(MAC1, UA_MAC, D + 28.7, "catch-up", why="reconnect", ms=28500, cut=0, missed=0, items=0, others=1, sent=0,
          his=False, quiet=True, hidden=False)
elsewhere(MAC1, UA_MAC, D + 29.0, "client-info", shellBuild=None, webVersion=V2)
t = use(D + 60, pm(11, 49, 0))

# ---------- 11:50 PM: a few turns through the link relay (127.0.0.1) ----------

for k in range(3):
    x = pm(11, 50, 10.0) + 41 * k
    elsewhere(LINK, UA_PHONE, x, "send", chars=rng.randint(20, 200), attachments=0, path="native")
    elsewhere(LINK, UA_PHONE, x + 0.9, "delivery", outcome="delivered", kind="voice", ms=rng.randint(700, 2400), retries=0,
              waited=None, code=None, legacy=False, restored=False, here=True)
    elsewhere(LINK, UA_PHONE, x + 14.0, "tts-first-audio", ms=rng.randint(200, 900), chars=rng.randint(20, 200),
              voice="af_nova", where="mac", cached=False)
t = use(pm(11, 53, 0), pm(11, 58, 0), sids=False)
ev(pm(11, 58, 20.0), "playback-end", ctx="running")
ev(pm(11, 58, 22.4), "mic-outage", ms=2400, path="native", mode="standby", input="BluetoothHFP", kind="zero-frames",
   trigger="playback-end", taps=0, recoveredBy="wait:alive")
elsewhere(MAC2, UA_MAC, am(12, 10, 3.5), "app-lifecycle", state="boot", source="web", persisted=False, visible="visible")
elsewhere(MAC2, UA_MAC, am(12, 10, 4.2), "ws-open", downMs=0)
elsewhere(MAC2, UA_MAC, am(12, 10, 4.3), "client-info", shellBuild=None, webVersion=V2)
elsewhere(MAC2, UA_MAC, am(12, 16, 40.0), "visibility", state="hidden", ctx="running")
t = use(pm(11, 59, 0), am(12, 43, 50))

# ---------- 12:44 AM: he force-quits the app and reopens it ----------

L = am(12, 44, 10.0)
ev(L - 3.6, "app-lifecycle", state="resign", appState="active", native=True)
ev(L - 2.7, "app-lifecycle", state="background", appState="background", native=True)
hid = ev(L - 2.65, "app-lifecycle", state="hidden", source="web")
ev(L - 2.645, "visibility", state="hidden", ctx="running")
ev(L - 0.07, "standby-launch", mode="always", appState="background", lock="call", muted=False, input="phone", native=True)
ev(L, "app-lifecycle", state="launch", appState="background", native=True)
ev(L + 0.03, "app-lifecycle", state="foreground", appState="inactive", native=True)
ev(L + 0.12, "app-lifecycle", state="active", appState="inactive", native=True)
ev(L + 0.4, "audio-config", n=1, kind="arm", armedBefore=False, to="playAndRecord/voiceChat/[speaker,hfp,a2dp,mix]+vp",
   ms=1, why="launch", lock="call", role="armed", outside="always", expected=True, unexpected=False, native=True,
   **{"from": "playAndRecord/default/[speaker]"})
ev(L + 0.45, "audio-armed", lock="call", shape="playAndRecord/voiceChat/[speaker,hfp,a2dp,mix]+vp", outside="always",
   native=True)
ev(L + 0.5, "button-connected", connects=1, native=True)
ev(L + 0.6, "ptt-join", reason="restored", driver="apple", native=True)
ev(L + 0.6, "ptt-hold", full=True, err="no manager", op="duplex", native=True)
B = L + 1.49
ev(B, "app-lifecycle", state="boot", source="web", persisted=False, visible="visible")
ev(B, "crash-report-prev", gapMs=int((B - hid["t"] / 1000) * 1000), prevVersion=V2, hiddenAtDeath=False, hiddenForMs=None,
   lastEventT=hid["t"] + 5, version=V2, shellBuild=SHELL, events=[])
ev(B + 1.6, "ws-open", downMs=0)
ev(B + 1.65, "client-info", shellBuild=SHELL, webVersion=V2)
ev(B + 2.0, "stt-local-engine", engine="parakeet", state="loading")
ev(B + 2.3, "stt-local-load", engine="parakeet", ms=261, download=False, native=True)
ev(B + 2.31, "stt-local-engine", engine="parakeet", state="ready")
ev(B + 2.4, "tts-local-engine", state="loading")
ev(B + 3.3, "tts-local-load", download=False, vocoder="float32", ms=912, warmMs=780, hw="iPhone17,2", memBeforeMB=26,
   memAfterMB=131, sme=1, diskMB=148, native=True)
ev(B + 3.31, "tts-local-engine", state="ready")
ev(B + 3.5, "native-capture-timing", buildMs=88, why="always-on mic on: app active", core="voicecore", vpMs=70,
   inputs="BluetoothHFP", firstBufMs=644, appState="active", inputWaitMs=0, activeMs=0, native=True)
ev(B + 5.0, "mic-warm", ctx="running")
ev(B + 5.3, "handsfree-on", warm=True, ctx="running")
ev(B + 5.5, "delivery-restored", n=1, pending=0)
t = use(B + 20, am(1, 18, 30))

# ---------- 1:18 to 1:29 AM: two drains hold three of his sends ----------

deploy_line(am(1, 18, 31), "deploy waiting: notice tap fix (quiet 0s, cap 900s)")


def held(t0: float, wait: float) -> None:
    clip = round(rng.uniform(3, 12), 1)
    ev(t0 - 0.3, "hold-release", msSinceSpeech=rng.randint(150, 900), detector=True, tail=False, speechAfterLift=False,
       holdBackMs=318, end="sent", graceEnd=None, joined=0, joinedTailMs=0, gesture=None, clipSec=clip)
    chars = rng.randint(30, 300)
    ev(t0 - 0.1, "stt-local", uid=f"u-{rng.randint(10000, 99999)}", engine="parakeet", ms=rng.randint(60, 200),
       clipSec=clip, chars=chars, rttMs=rng.randint(70, 220))
    ev(t0, "send", chars=chars, attachments=0, path="native")
    ev(t0 + 0.8, "delivery-cap", code="updating")
    ev(t0 + 0.8, "send-kept", cause="updating")
    ev(t0 + wait, "delivery", outcome="delivered", kind="voice", ms=int(wait * 1000), retries=rng.randint(2, 5),
       waited=None, code=None, legacy=False, restored=False, here=True)
    ev(t0 + wait, "thinking-start")


held(am(1, 18, 40.2), 87.0)
held(am(1, 19, 5.4), 70.0)
deploy_line(am(1, 19, 31), 'DEFERRED: he was active the whole time, not restarting (notice tap fix); {"deferred":true,'
            '"quiet_wait_s":0.0,"waited_s":60.0,"still_busy":[],"still_recording":["k3v9q2tz7ma"],"ignored_stuck":[],'
            '"deferred":true}')
ev(am(1, 20, 40.0), "thinking-stop", why="spoken", ms=25000)
ev(am(1, 20, 40.1), "tts-first-audio", ms=640, chars=88, voice="bm_fable", where="mac", cached=False)
t = use(am(1, 21, 0), am(1, 26, 30), sids=False)
deploy_line(am(1, 26, 40), "deploy waiting: notice tap fix (tests passed 1:26 AM on this tree) (quiet 120s, cap 900s)")
held(am(1, 27, 10.3), 123.0)
deploy_line(am(1, 29, 12), "coalesced: notice tap fix into the next deploy")
ev(am(1, 29, 20.0), "button-guard", guard="silent-hold", key="ptt", act="kept", heldMs=20026, via="vad", voicedMs=4224)
ev(am(1, 29, 31.5), "live-handoff", to=SIDS[2], live=True)
ev(am(1, 29, 33.0), "notice-added", kind="reply", needs=True, ageS=11)
ev(am(1, 29, 34.0), "bg-keep-speaking", paused=False, items=10, replay=False, thinking=True, live=False)


# ---------- the files ----------

def batches(ip: str, ua: str, evs: list[dict]) -> list[dict]:
    """The page posts its log every few seconds: up to 15 events, or what came within 4 s."""
    out, cur = [], []
    for e in evs:
        if cur and (len(cur) >= 15 or e["t"] - cur[0]["t"] > 4000 or late.get(id(e)) != late.get(id(cur[-1]))):
            out.append(cur)
            cur = []
        cur.append(e)
    if cur:
        out.append(cur)
    rows = []
    for b in out:
        leave = max(late.get(id(b[-1]), 0.0), b[-1]["t"] / 1000) + rng.uniform(0.05, 0.6)
        rows.append({"ts": leave, "ip": ip, "ua": ua, "events": b})
    return rows


phone.sort(key=lambda e: e["t"])
rows = batches(PHONE, UA_PHONE, phone)
for ip, ua in ((LINK, UA_PHONE), (MAC1, UA_MAC), (MAC2, UA_MAC)):
    rows += batches(ip, ua, sorted((e for i, u, e in other if i == ip), key=lambda e: e["t"]))
rows.sort(key=lambda r: r["ts"])
(HERE / "client-slice.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
deploys.sort()
import time as _time  # noqa: E402  (local times in deploys.log, written for Mountain time)
(HERE / "deploys-slice.txt").write_text("".join(
    _time.strftime("%Y-%m-%d %H:%M:%S", _time.gmtime(t - 7 * 3600)) + " " + text + "\n" for t, text in deploys))
print(f"wrote {HERE / 'client-slice.jsonl'} ({len(rows)} batches, {len(phone) + len(other)} events) and deploys-slice.txt")
