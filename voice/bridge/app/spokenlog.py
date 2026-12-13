"""The spoken log: one JSON line for every piece of text the app turns into speech, on every device,
whatever its source (the owner, 2026-12-10 about 12:30 PM, asked whether the logs show [the owner's words, omitted]
: [the owner's words, omitted]

).

client.log says that speech happened (turn ids, character counts) and must stay free of his words;
this file holds the words, so it lives apart and is kept like the transcripts: local to this Mac
(~/.agentoperator/voice/spoken/YYYY-MM-DD.jsonl, folder 0700, files 0600, outside every repo),
never sent anywhere, 15 days kept. Read it with `fleet.py spoken` or the fleet tool spoken_log.

Sources (each row's "src"):
  page    the web page on any device (web/spokenlog.js, POST /api/spoken): queued, started,
          finished, cut, dropped, refused, held. Joined with the bridge's row by "said".
  bridge  every clip the bridge makes (proxy.synth): stage "tts", with how (made, hit, join), ms,
          the caller's path (page, native-bgvoice, native-ptt, presynth-opening, blend-preview)
          and the page's "said" id when it sent one. Recorded even if the page's post is lost.
  native  the iPhone shell's own speech (BgVoice.swift away from the page): its "spoken" client
          events, moved here from client.log (divert) so the words never land there.
  fleet   macOS `say` on the operator Mac (fleet.py alerts and reminders; fleet/spokenlog.py).

Nothing here may slow speech: writes are one small append, errors are swallowed.
"""

from __future__ import annotations

import json
import os
import time
from pathlib import Path

KEEP_DAYS = 15
TEXT_MAX = 2000
STR_MAX = 160
BATCH_MAX = 500  # rows per POST
# The fields a row may carry (anything else a client sends is dropped).
FIELDS = frozenset({
    "t", "stage", "said", "kind", "text", "lead", "sid", "name", "voice", "turn", "index", "path",
    "why", "by", "flags", "guard", "end", "sec", "dur", "ms", "chars", "active", "how", "status",
    "speed", "spelled", "n", "native",
})
_pruned_day: str | None = None


def spoken_dir() -> Path:
    """FLEETVOICE_SPOKEN_DIR, else ~/.agentoperator/voice/spoken (read at each call: tests move HOME)."""
    p = os.environ.get("FLEETVOICE_SPOKEN_DIR")
    return Path(p) if p else Path.home() / ".agentoperator" / "voice" / "spoken"


def day_file(now: float | None = None, d: Path | None = None) -> Path:
    return (d or spoken_dir()) / (time.strftime("%Y-%m-%d", time.localtime(now or time.time())) + ".jsonl")


def ua_kind(ua: str | None) -> str:
    ua = str(ua or "")
    if "iPhone" in ua or "CFNetwork" in ua and "Mac OS X" not in ua:
        return "iPhone"
    for k, v in (("iPad", "iPad"), ("Macintosh", "Mac")):
        if k in ua:
            return v
    return "other"


def clean(r: dict) -> dict:
    """Only known fields, short strings, the words capped."""
    out = {}
    for k, v in r.items():
        if k not in FIELDS or v is None or v == "":
            continue
        if k in ("text", "spelled"):
            v = str(v)[:TEXT_MAX]
        elif k == "flags":
            v = [str(x)[:24] for x in v][:40] if isinstance(v, list) else None
        elif isinstance(v, bool) or isinstance(v, (int, float)):
            pass
        else:
            v = str(v)[:STR_MAX]
        if v is not None:
            out[k] = v
    return out


def _prune(d: Path, now: float) -> None:
    global _pruned_day
    today = time.strftime("%Y-%m-%d", time.localtime(now))
    if _pruned_day == today:
        return
    _pruned_day = today
    cutoff = time.strftime("%Y-%m-%d", time.localtime(now - KEEP_DAYS * 86400))
    try:
        for f in d.glob("*.jsonl"):
            if f.stem < cutoff:
                f.unlink(missing_ok=True)
    except OSError:
        pass


def append(rows: list[dict], now: float | None = None, d: Path | None = None) -> int:
    """Append rows to today's file. Never raises. Returns how many were written."""
    if not rows:
        return 0
    now = time.time() if now is None else now
    d = d or spoken_dir()
    try:
        d.mkdir(parents=True, exist_ok=True, mode=0o700)
        f = day_file(now, d)
        fd = os.open(f, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        with os.fdopen(fd, "a") as fh:
            fh.write("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows))
        _prune(d, now)
        return len(rows)
    except OSError:
        return 0


def record_page(body, ip: str | None = None, ua: str | None = None, now: float | None = None) -> int:
    """One batch from a page (POST /api/spoken): {device, version, dropped, recs}."""
    if not isinstance(body, dict):
        return 0
    now = time.time() if now is None else now
    base = {"at": round(now, 3), "src": "page", "device": str(body.get("device") or ip or "?")[:64],
            "ua": ua_kind(ua)}
    if body.get("version"):
        base["version"] = str(body["version"])[:16]
    rows = []
    recs = body.get("recs")
    for r in (recs if isinstance(recs, list) else [])[:BATCH_MAX]:
        if isinstance(r, dict):
            rows.append({**base, **clean(r)})
    try:
        dropped = int(body.get("dropped") or 0)
    except (TypeError, ValueError):
        dropped = 0
    if dropped > 0:  # the page's bound lost some: said so, never silently
        rows.append({**base, "stage": "lost", "n": dropped})
    return append(rows, now)


def divert(events, ip: str | None = None, ua: str | None = None, now: float | None = None):
    """A client-log batch's "spoken" events (the iPhone shell's own speech) go here, and are taken
    out of the batch so their words never reach client.log. Returns the events left."""
    if not isinstance(events, list) or not any(isinstance(e, dict) and e.get("ev") == "spoken" for e in events):
        return events
    now = time.time() if now is None else now
    rows, rest = [], []
    for e in events:
        if isinstance(e, dict) and e.get("ev") == "spoken":
            rows.append({"at": round(now, 3), "src": "native", "device": str(ip or "?")[:64], "ua": ua_kind(ua),
                         **clean(e)})
            rest.append({"t": e.get("t"), "ev": "spoken", "stage": e.get("stage"), "kind": e.get("kind"),
                         "chars": len(str(e.get("text") or ""))})  # client.log keeps the fact, not the words
        else:
            rest.append(e)
    append(rows, now)
    return rest


def note_tts(text: str, *, voice: str | None, speed: float | None, how: str, ms: int, status: int | None = None,
             said: str | None = None, path: str | None = None, spelled: str | None = None,
             ip: str | None = None, ua: str | None = None, now: float | None = None) -> None:
    """One clip the bridge made or served (proxy.synth). Never raises."""
    try:
        row = {"at": round(time.time() if now is None else now, 3), "src": "bridge", "device": str(ip or "bridge")[:64],
               "ua": ua_kind(ua), **clean({"stage": "tts", "text": text, "voice": voice, "speed": speed, "how": how,
                                          "ms": ms, "status": status, "said": said, "path": path or "tts",
                                          "spelled": spelled if spelled and spelled != text else None})}
        append([row], now)
    except Exception:  # noqa: BLE001  the log never fails a clip
        pass
