"""Utterance samples: keep the audio of every utterance the page transcribes, for a while,
so false triggers (noise sent as speech) can be listened to and analysed.

Each final utterance (not the live partials) lands as
    uploads/samples/<YYYY-MM-DD>/<utterance-id>.wav   the 16 kHz mono WAV, as received
    uploads/samples/<YYYY-MM-DD>/<utterance-id>.json  sidecar: session, time, transcript,
        duration, detector stats (speechMs, meanProb, frames, nearPlayback), level stats
        (rms and peak dBFS, computed here), mode (hands-free or hold), audio route, and
        later the outcome the page reports (sent, ignored-noise, ignored-echo, cancelled)
Kept 7 days, the folder capped at 2 GB (oldest first), pruned hourly and after stores.

List them: GET /api/samples?days=1&limit=50 (newest first, with transcripts and an
audio URL), GET /api/samples/<date>/<id>.wav for the audio, or scripts/samples.py.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import io
import json
import logging
import math
import re
import shutil
import struct
import time
import wave
from pathlib import Path

from . import uploads

log = logging.getLogger("fleetvoice.samples")

KEEP_DAYS = 7
MAX_TOTAL_BYTES = 2 * 1024 ** 3
PRUNE_EVERY_S = 3600
_SAFE_ID = re.compile(r"^[A-Za-z0-9_-]{4,80}$")
_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_last_prune = 0.0


def root() -> Path:
    return uploads.UPLOAD_ROOT / "samples"


def safe_id(uid: str | None) -> str | None:
    return uid if uid and _SAFE_ID.match(uid) else None


def level_stats(data: bytes) -> dict:
    """Duration and loudness of a 16-bit PCM WAV: {duration_s, rms_dbfs, peak_dbfs}."""
    try:
        with wave.open(io.BytesIO(data)) as w:
            if w.getsampwidth() != 2:
                return {}
            rate, n = w.getframerate(), w.getnframes()
            raw = w.readframes(n)
    except (wave.Error, EOFError, struct.error):
        return {}
    count = len(raw) // 2
    if not count:
        return {"duration_s": 0.0}
    samples = struct.unpack(f"<{count}h", raw[: count * 2])
    peak = max(abs(s) for s in samples) / 32768
    rms = math.sqrt(sum(s * s for s in samples) / count) / 32768
    db = lambda x: round(20 * math.log10(x), 1) if x > 0 else -120.0  # noqa: E731
    return {"duration_s": round(count / rate, 2), "rms_dbfs": db(rms), "peak_dbfs": db(peak)}


def _store(data: bytes, meta: dict, text: str, base: Path) -> Path | None:
    uid = safe_id(str(meta.get("uid") or ""))
    if not uid:
        return None
    day = base / dt.date.today().isoformat()
    day.mkdir(parents=True, exist_ok=True)
    (day / f"{uid}.wav").write_bytes(data)
    side = {
        "id": uid,
        "ts": time.time(),
        "session_id": meta.get("session_id"),
        "mode": meta.get("mode"),
        "transcript": text,
        "stats": meta.get("stats") or {},
        "route": meta.get("route"),
        "retry": bool(meta.get("retry")),
        **level_stats(data),
    }
    old = day / f"{uid}.json"
    if old.exists():  # a retry of the same utterance: keep what was already learned
        try:
            side = {**json.loads(old.read_text()), **{k: v for k, v in side.items() if v not in (None, {}, "")}}
        except (OSError, ValueError):
            pass
    old.write_text(json.dumps(side, indent=1))
    return day / f"{uid}.json"


async def store(data: bytes, meta: dict, text: str, base: Path | None = None) -> None:
    """Keep one final utterance (best effort, never fails the transcription)."""
    try:
        await asyncio.to_thread(_store, data, meta, text, base or root())
    except Exception as e:  # noqa: BLE001
        log.warning("could not store sample: %r", e)
    await maybe_prune(base)


def _find(uid: str, base: Path) -> Path | None:
    for day in sorted((p for p in base.glob("*") if p.is_dir()), reverse=True)[:3]:
        f = day / f"{uid}.json"
        if f.exists():
            return f
    return None


def mark(uid: str, outcome: str, extra: dict | None = None, base: Path | None = None) -> bool:
    """Record what the page did with an utterance (sent, ignored-noise, ...)."""
    uid = safe_id(uid)
    if not uid:
        return False
    f = _find(uid, base or root())
    if not f:
        return False
    try:
        side = json.loads(f.read_text())
        side["outcome"] = str(outcome)[:40]
        if extra:
            side["outcome_detail"] = {k: extra[k] for k in list(extra)[:10]}
        f.write_text(json.dumps(side, indent=1))
        return True
    except (OSError, ValueError):
        return False


def listing(days: int = 1, limit: int = 50, base: Path | None = None) -> list[dict]:
    base = base or root()
    cutoff = dt.date.today() - dt.timedelta(days=max(0, days - 1))
    out: list[dict] = []
    for day in sorted((p for p in base.glob("*") if p.is_dir() and _DATE.match(p.name)), reverse=True):
        if dt.date.fromisoformat(day.name) < cutoff:
            break
        for f in day.glob("*.json"):
            try:
                side = json.loads(f.read_text())
            except (OSError, ValueError):
                continue
            side["audio"] = f"api/samples/{day.name}/{f.stem}.wav"
            side["path"] = str(day / f"{f.stem}.wav")
            out.append(side)
    out.sort(key=lambda s: s.get("ts") or 0, reverse=True)
    return out[: max(1, limit)]


def audio_path(date: str, name: str, base: Path | None = None) -> Path | None:
    stem = name[:-4] if name.endswith(".wav") else name
    if not _DATE.match(date) or not safe_id(stem):
        return None
    p = (base or root()) / date / f"{stem}.wav"
    return p if p.exists() else None


def prune(base: Path | None = None, keep_days: int = KEEP_DAYS, max_bytes: int = MAX_TOTAL_BYTES) -> dict:
    """Drop days older than keep_days, then the oldest files until under max_bytes."""
    base = base or root()
    if not base.exists():
        return {"days_removed": 0, "files_removed": 0}
    cutoff = dt.date.today() - dt.timedelta(days=keep_days)
    days_removed = files_removed = 0
    for day in base.glob("*"):
        if day.is_dir() and _DATE.match(day.name) and dt.date.fromisoformat(day.name) < cutoff:
            shutil.rmtree(day, ignore_errors=True)
            days_removed += 1
    files = sorted((f for f in base.glob("*/*") if f.is_file()), key=lambda f: f.stat().st_mtime)
    total = sum(f.stat().st_size for f in files)
    for f in files:
        if total <= max_bytes:
            break
        total -= f.stat().st_size
        f.unlink(missing_ok=True)
        files_removed += 1
    return {"days_removed": days_removed, "files_removed": files_removed}


async def maybe_prune(base: Path | None = None) -> None:
    global _last_prune
    if time.monotonic() - _last_prune < PRUNE_EVERY_S and _last_prune:
        return
    _last_prune = time.monotonic()
    try:
        r = await asyncio.to_thread(prune, base)
        if r["days_removed"] or r["files_removed"]:
            log.info("samples pruned: %s", r)
    except Exception as e:  # noqa: BLE001
        log.warning("samples prune failed: %r", e)


async def prune_loop() -> None:
    while True:
        global _last_prune
        _last_prune = 0.0
        await maybe_prune()
        await asyncio.sleep(PRUNE_EVERY_S)


# --------------------------------------------------------------------------- endpoints
from fastapi import APIRouter, HTTPException  # noqa: E402
from fastapi.responses import FileResponse  # noqa: E402
from pydantic import BaseModel  # noqa: E402

router = APIRouter()


@router.get("/api/samples")
async def list_samples(days: int = 1, limit: int = 50, outcome: str | None = None):
    items = await asyncio.to_thread(listing, days, 2000 if outcome else limit)
    if outcome:
        items = [s for s in items if s.get("outcome") == outcome][:limit]
    return {"samples": items, "root": str(root()), "keep_days": KEEP_DAYS}


@router.get("/api/samples/{date}/{name}")
async def sample_audio(date: str, name: str):
    p = audio_path(date, name)
    if not p:
        raise HTTPException(404, "no such sample")
    return FileResponse(p, media_type="audio/wav")


class Outcome(BaseModel):
    uid: str
    outcome: str
    detail: dict | None = None


@router.post("/api/samples/outcome")
async def sample_outcome(o: Outcome):
    return {"ok": await asyncio.to_thread(mark, o.uid, o.outcome, o.detail)}
