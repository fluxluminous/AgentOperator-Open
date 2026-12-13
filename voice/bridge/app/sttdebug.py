"""On-phone transcription check store: the last 20 clips the phone transcribed, with the
phone's words, so they can be run through the Mac's Parakeet and compared
(voice/scripts/stt-compare.sh).

Why (2026-11-12): after switching to Parakeet on the phone, some messages arrived with
words he never said ([the owner's words, omitted] for "go ahead"). Phone-transcribed clips
were never kept anywhere (only text leaves the phone), so a bad one could not be replayed.
The page now uploads each such clip in the background (Settings > Transcription > "Keep the
last 20 clips on the Mac for checking", on by default for now).

Local only: the files live on this Mac, owner-only (0600 in a 0700 folder), never leave it,
and only the newest KEEP pairs are kept. FLEETVOICE_STT_DEBUG=0 refuses uploads here
whatever the page says.

    uploads/stt-debug/<uid>.wav   the 16 kHz clip exactly as the phone engine got it
    uploads/stt-debug/<uid>.json  {uid, ts, engine, phone_text, phone_ms, clip_sec,
                                   voiced_sec, trim_ms, guard, mac_text}
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
from pathlib import Path

from fastapi import APIRouter, File, Form, HTTPException, UploadFile

from . import uploads

log = logging.getLogger("fleetvoice.sttdebug")

KEEP = 20
MAX_BYTES = 8 * 1024 * 1024  # one clip: about 4 minutes of 16 kHz audio
_SAFE_ID = re.compile(r"^[A-Za-z0-9_-]{4,80}$")
_FIELDS = {"engine": str, "phone_text": str, "phone_ms": (int, float), "clip_sec": (int, float),
           "voiced_sec": (int, float), "trim_ms": (int, float), "guard": str, "mac_text": str}


def enabled() -> bool:
    return os.environ.get("FLEETVOICE_STT_DEBUG", "1") != "0"


def root() -> Path:
    return uploads.UPLOAD_ROOT / "stt-debug"


def _private_dir(p: Path) -> None:
    p.mkdir(parents=True, exist_ok=True)
    os.chmod(p, 0o700)


def _write_private(p: Path, data: bytes) -> None:
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, data)
    finally:
        os.close(fd)
    os.chmod(p, 0o600)  # an older file with wider bits


def clean_meta(meta: dict) -> dict:
    """Only the known fields, with their types; text capped. Pure."""
    out = {}
    for k, t in _FIELDS.items():
        v = meta.get(k)
        if isinstance(v, bool) or not isinstance(v, t):
            continue
        out[k] = v[:2000] if isinstance(v, str) else v
    return out


def store(uid: str, data: bytes, meta: dict, base: Path | None = None, keep: int = KEEP) -> Path | None:
    if not _SAFE_ID.match(uid or ""):
        return None
    base = base or root()
    _private_dir(base)
    _write_private(base / f"{uid}.wav", data)
    side = {"uid": uid, "ts": time.time(), **clean_meta(meta)}
    old = base / f"{uid}.json"
    if old.exists():  # the Mac's words may come in a second post for the same clip
        try:
            side = {**json.loads(old.read_text()), **{k: v for k, v in side.items() if v not in (None, "")}}
        except (OSError, ValueError):
            pass
    _write_private(old, json.dumps(side, indent=1).encode())
    prune(base, keep)
    return old


def prune(base: Path | None = None, keep: int = KEEP) -> int:
    """Keep the newest `keep` clips (by their sidecar's time); remove the rest. Returns removed."""
    base = base or root()
    if not base.exists():
        return 0
    stems = {}
    for f in base.iterdir():
        if f.suffix in (".wav", ".json") and f.is_file():
            stems.setdefault(f.stem, []).append(f)
    def age(stem: str) -> float:
        return max(f.stat().st_mtime for f in stems[stem])
    order = sorted(stems, key=age, reverse=True)
    removed = 0
    for stem in order[keep:]:
        for f in stems[stem]:
            f.unlink(missing_ok=True)
        removed += 1
    return removed


def listing(base: Path | None = None) -> list[dict]:
    base = base or root()
    out = []
    if not base.exists():
        return out
    for f in base.glob("*.json"):
        try:
            side = json.loads(f.read_text())
        except (OSError, ValueError):
            continue
        side["path"] = str(f.with_suffix(".wav"))
        out.append(side)
    out.sort(key=lambda s: s.get("ts") or 0, reverse=True)
    return out


router = APIRouter()


@router.get("/api/stt-debug")
async def status():
    """Whether clips are kept, and how many there are (no words, no audio)."""
    items = await asyncio.to_thread(listing)
    return {"enabled": enabled(), "keep": KEEP, "count": len(items)}


@router.post("/api/stt-debug")
async def upload(uid: str = Form(...), meta: str | None = Form(None), file: UploadFile | None = File(None)):
    """One phone-transcribed clip (file) with the phone's words (meta), or the Mac's words
    for a clip already kept (meta only)."""
    if not enabled():
        return {"ok": False, "why": "off on this Mac"}
    if not _SAFE_ID.match(uid or ""):
        raise HTTPException(400, "bad uid")
    try:
        m = json.loads(meta) if meta else {}
    except ValueError:
        m = {}
    if not isinstance(m, dict):
        m = {}
    data = await file.read() if file is not None else None
    if data is not None and (not data or len(data) > MAX_BYTES):
        raise HTTPException(400, "empty or too large")
    try:
        if data is None:
            p = root() / f"{uid}.json"
            if not p.exists():
                return {"ok": False, "why": "no such clip"}
            side = {**json.loads(p.read_text()), **clean_meta(m)}
            await asyncio.to_thread(_write_private, p, json.dumps(side, indent=1).encode())
        else:
            await asyncio.to_thread(store, uid, data, m)
    except Exception as e:  # noqa: BLE001
        log.warning("could not keep stt-debug clip: %r", e)
        return {"ok": False, "why": "store failed"}
    return {"ok": True}
