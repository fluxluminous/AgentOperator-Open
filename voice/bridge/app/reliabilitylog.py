"""The reliability log (2026-12-06): every moment the app was unusable for the owner, kept apart from
client.log in logs/reliability.jsonl for 8 days, so the daily report (voice/scripts/
reliability_report.py) can count and explain them. The owner, Dec 6 2026: [the owner's words, omitted]

.

client.log rotates at 5 MB (about 9 hours of his use), which loses most of a day. This file keeps
only the events that say "unusable, and why" (link outages, mic outages, relaunches, holds that
produced nothing, sends kept or lost, playback failures, wake misses, drains and bridge restarts),
and of each only ids, reasons, counts and timings: never message text, transcripts or audio.

Rows: {"at": server time, "src": "phone" | "bridge", "device": ip or name, "ev": ..., fields}.
Phone rows also carry "t" (the phone's own clock, ms) when it sent one."""

from __future__ import annotations

import json
import os
import time
from pathlib import Path

MAX_AGE_S = 8 * 24 * 3600
MAX_BYTES = 16 << 20  # trimmed past this (by age first, then the oldest half)
STR_MAX = 80

# Client events kept, by name. Volume: about 5k rows a day of his use, ~1 MB (with the startup
# and wait rows added 2026-12-06, about 9k rows, ~1.6 MB a day: 8 days stay under MAX_BYTES).
KEEP = frozenset({
    # the link to the Mac ("Reconnecting to the Mac", "Can't reach the Mac. Retrying")
    "outage-start", "outage-end", "catch-up", "catch-up-failed", "link-down", "link-up",
    "link-stall-ridden", "ws-open", "ws-closed", "ws-dead", "ws-dead-reload", "ws-dead-no-reload",
    "ws-reconnect", "health-failed", "net-offline", "net-online", "sessions-load-failed",
    # the page and the shell
    "crash-report-prev", "webkit-process-terminated", "update-reload", "update-complete",
    "update-announce", "reload-held", "freeze-recovered", "app-lifecycle", "visibility",
    # the mic and the headset
    "mic-outage", "mic-outage-start", "mic-restart-failed", "mic-auto-gave-up", "mic-auto-failed",
    "mic-stalled", "mic-lost", "mic-engine-failed", "mic-recover-failed", "mic-reopen-failed",
    "mic-rebuild-failed", "handsfree-failed", "native-capture-failed", "native-audio-resume-failed",
    "resume-mic-failed", "voicecore-silent", "voicecore-headset-lost", "route-lost", "route-back",
    "native-engine-restart", "voicecore-restart", "hold-lost-finger",
    # A10 (2026-12-06): connecting states that end, the button's words, zero holds, every retry
    "mic-stuck-retry", "mic-label-long", "mic-label-redrawn", "mic-zero-hold", "mic-zero-hold-rebuild",
    "native-hung-expired", "ws-retry",
    # holds and speech to text
    "hold-release", "silent-hold-dropped", "stt-local-empty", "stt-local-fallback", "stt-guard-failed",
    "kept-for-replay", "dictation-timeout-empty", "utterance-outcome",
    # sends
    "send", "send-kept", "delivery", "delivery-cap", "delivery-failed", "delivery-restored",
    "outbox-error", "pending-voice-failed",
    # playback
    "tts-local-failed", "player-watchdog", "speak-silent", "tts-wait", "speech-failed",
    "system-speech-failed", "tts-first-audio",
    # wake phrases
    "wake-nearmiss", "wake-fuzzy", "wake-ask", "wake-drop", "wake-early-dropped", "wake-error",
    # errors the page showed
    "ui-error",
    # startup times and the three waits he notices (2026-12-06, voice/scripts/startups.py): the
    # shell's launch, the page's load, the mic coming up, the voice getting ready, returns from the
    # background, how long "Reconnecting", "Starting microphone...", "Resuming audio..." and
    # "Getting audio" showed (wait, web/waitlog.js), and where each first clip was made
    "standby-launch", "client-info", "history-shown", "mic-warm", "handsfree-on", "native-capture-timing",
    "native-capture-start", "stt-local-load", "tts-local-load", "tts-local-engine", "stt-local-engine",
    "native-app-active", "native-bg-return", "bg-return", "resume-recover", "foreground-probe",
    "update-restored", "audio-config", "tts-local", "tts-local-fallback", "tts-slow-clip", "wait",
    # who restarted the app (2026-12-06, voice/scripts/restarts.py): the page's boot-cause (its
    # previous run's last state), the shell's app-prev-exit, every reload's reason, and what he
    # was in the middle of (thinking, prompt cards, lightning round). The owner, Dec 6: [the owner's words, omitted]
    # 
    "boot-cause", "app-prev-exit", "update-gap", "update-waiting-for-gap", "reload-now-waiting", "audio-resume-reload",
    "mic-engine-reload", "webview-probe", "thinking-start", "thinking-stop", "notice-added",
    "rapid-entered", "rapid-left",
})
# "state" events (web/trace.js) kept only for these names: what the mic and playback were doing.
STATE_NAMES = frozenset({"micState", "playback", "voiceMode", "micHealth"})
# Fields that may hold his words or other free text: never kept.
DROP = frozenset({"text", "line", "words", "w3", "best", "options", "prev", "url", "heard", "reason_text",
                  "title", "target", "label", "events", "top", "msg", "message", "transcript"})
# Fields that name a device ("BluetoothHFP:Casey's AirPods Pro"): only the route type is kept.
ROUTES = frozenset({"input", "previous", "now", "startInName", "startOutName", "endInName", "endOutName"})


def default_path() -> Path:
    p = os.environ.get("FLEETVOICE_RELIABILITY_LOG")
    return Path(p) if p else Path(__file__).resolve().parent.parent / "logs" / "reliability.jsonl"


def _value(k: str, v):
    if v is None or isinstance(v, (bool, int, float)):
        return v
    if isinstance(v, str):
        if k in ROUTES:
            v = v.split(":", 1)[0]
        return v[:STR_MAX]
    if isinstance(v, list) and all(isinstance(x, (str, int, float, bool)) for x in v):
        return [x[:STR_MAX] if isinstance(x, str) else x for x in v[:6]]
    return None  # objects: dropped (they can carry anything)


def clean(e: dict) -> dict:
    """The kept fields of one client event: ids, reasons, counts, timings; never text."""
    out = {}
    for k, v in e.items():
        if k in DROP or not isinstance(k, str):
            continue
        v = _value(k, v)
        if v is not None or k in ("why", "code", "trigger"):
            out[k[:40]] = v
    return out


def _crash_events(e: dict) -> list[dict]:
    """The last events of a page that died (crashlog.js keeps them across the death): the kept ones
    ride along as "recovered", since the page never got to send them itself."""
    inner = [x for x in e.get("events") or [] if isinstance(x, dict) and x.get("ev") != "crash-report-prev"]
    return [{**r, "recovered": True} for r in pick(inner)][-20:]


def pick(events) -> list[dict]:
    """The kept events of one client batch, cleaned."""
    rows = []
    for e in events or []:
        if not isinstance(e, dict):
            continue
        ev = e.get("ev")
        if ev == "ui-gesture" and e.get("target") == "#linkBanner":
            rows.append({"ev": "banner-tap", "t": e.get("t")})  # he tapped the link banner: it was in his way
            continue
        if ev == "action" and e.get("name") == "discard":
            rows.append({"ev": "discard", "t": e.get("t"), "why": str(e.get("why") or "")[:40]})
            continue
        if ev == "action" and e.get("name") == "session-switch":  # which session he was in (id only)
            rows.append({"ev": "session-switch", "t": e.get("t"), "to": str(e.get("to") or "")[:8], "by": str(e.get("by") or "")[:20]})
            continue
        if ev == "state":
            if e.get("name") in STATE_NAMES:
                rows.append({"ev": "state", "t": e.get("t"), "name": e["name"], "to": str(e.get("to") or "")[:20]})
            continue
        if ev not in KEEP:
            continue
        row = clean(e)
        if ev == "crash-report-prev":
            row["recovered_events"] = _crash_events(e)
        rows.append(row)
    return rows


def _append(path: Path, rows: list[dict], now: float) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a") as f:
        f.write("".join(json.dumps(r, separators=(",", ":")) + "\n" for r in rows))
    try:
        if path.stat().st_size > MAX_BYTES:
            trim(path, now)
    except OSError:
        pass


def trim(path: Path, now: float | None = None) -> int:
    """Drop rows older than MAX_AGE_S; if still too big, the oldest half. Returns rows kept."""
    now = time.time() if now is None else now
    try:
        lines = path.read_text().splitlines()
    except OSError:
        return 0
    kept = []
    for ln in lines:
        try:
            r = json.loads(ln)
        except ValueError:
            continue
        if not isinstance(r, dict):
            continue
        try:
            at = float(r.get("at") or 0)
        except (TypeError, ValueError):  # an older row whose "at" a phone field replaced: dated by its "t"
            t = r.get("t")
            at = t / 1000 if isinstance(t, (int, float)) else 0.0
        if now - at <= MAX_AGE_S:
            kept.append(ln)
    if sum(len(x) + 1 for x in kept) > MAX_BYTES:
        kept = kept[len(kept) // 2:]
    tmp = path.with_suffix(".tmp")
    tmp.write_text("".join(x + "\n" for x in kept))
    os.replace(tmp, path)
    return len(kept)


def ua_kind(ua: str | None) -> str:
    """iPhone, iPad, Mac or other: the phone reaches the bridge from its tailnet address or, through
    the link, from 127.0.0.1, so the report tells devices apart by this as well as the address."""
    ua = str(ua or "")
    for k in ("iPhone", "iPad", "Macintosh"):
        if k in ua:
            return "Mac" if k == "Macintosh" else k
    return "other"


def record(events, device: str | None = None, path: Path | None = None, now: float | None = None,
           ua: str | None = None) -> int:
    """Append the kept events of one phone batch (POST /api/clientlog). Returns how many."""
    rows = pick(events)
    if not rows:
        return 0
    now = time.time() if now is None else now
    dev = str(device or "?")[:64]
    kind = ua_kind(ua)
    # The bridge's time always wins: a phone event's own "at" (where an update check ran, 2026-12-06)
    # is kept as "at_phone" instead of replacing it (it stopped the 8 AM reports on 2026-12-07).
    out = [{"src": "phone", "device": dev, "ua": kind, **{("at_phone" if k == "at" else k): v for k, v in r.items()},
            "at": round(now, 3)} for r in rows]
    _append(path or default_path(), out, now)
    return len(out)


def note(ev: str, path: Path | None = None, now: float | None = None, **fields) -> None:
    """One bridge-side event (bridge-start, bridge-stop, drain-start, drain-end, send-refused-draining,
    voice-service-down, voice-service-up). Never fails the caller."""
    now = time.time() if now is None else now
    row = {"at": round(now, 3), "src": "bridge", "device": "bridge", "ev": ev, **clean(fields)}
    try:
        _append(path or default_path(), [row], now)
    except OSError:
        pass


class ServiceState:
    """The voice service (speech to text and speech, :8000) as the bridge sees it: one row when it
    stops answering and one when it answers again (with how long), never one per request."""

    def __init__(self, name: str = "voice-service"):
        self.name = name
        self.down_since: float | None = None
        self.fails = 0

    def ok(self, now: float | None = None) -> None:
        if self.down_since is None:
            return
        now = time.time() if now is None else now
        note(f"{self.name}-up", now=now, ms=int((now - self.down_since) * 1000), fails=self.fails)
        self.down_since, self.fails = None, 0

    def failed(self, op: str, why: str, now: float | None = None) -> None:
        now = time.time() if now is None else now
        self.fails += 1
        if self.down_since is None:
            self.down_since = now
            note(f"{self.name}-down", now=now, op=op, why=why)


VOICE_SERVICE = ServiceState()
