"""Attachments: store uploaded files where the session's Claude can Read them.

Files land in voice/uploads/ (or site.json "uploads_dir") as <session>/<YYYY-MM-DD>/<uuid>.<ext>. Images
are downscaled to at most 2048 px on the long side and HEIC/HEIF is converted to
JPEG, with macOS `sips` (no extra Python packages). A message with attachments
reaches the session with the absolute paths in its text, so Claude Code opens them
with its Read tool, the same way for relay and bridge-owned sessions.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import os
import re
import uuid
from pathlib import Path

from . import procs, site

# FLEETVOICE_UPLOADS (legacy name) wins, then site.json "uploads_dir", then voice/uploads.
UPLOAD_ROOT = Path(os.environ.get("FLEETVOICE_UPLOADS") or site.path("uploads_dir", site.VOICE_DIR / "uploads"))
MAX_BYTES = 25 * 1024 * 1024
MAX_SIDE = 2048
IMAGE_EXT = {".jpg", ".jpeg", ".png", ".gif", ".webp", ".heic", ".heif", ".tif", ".tiff", ".bmp"}
_SAFE = re.compile(r"[^A-Za-z0-9._-]+")


class UploadError(Exception):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def safe_ext(filename: str | None, content_type: str | None) -> str:
    ext = Path(filename or "").suffix.lower()
    if not ext and content_type:
        ext = {"image/jpeg": ".jpg", "image/png": ".png", "image/heic": ".heic", "image/heif": ".heif",
               "image/gif": ".gif", "image/webp": ".webp", "application/pdf": ".pdf",
               "text/plain": ".txt"}.get(content_type.split(";")[0].strip(), "")
    ext = _SAFE.sub("", ext)[:10]
    return ext if ext.startswith(".") else (("." + ext) if ext else ".bin")


def session_dir(session_id: str, root: Path | None = None) -> Path:
    root = root or UPLOAD_ROOT
    sid = _SAFE.sub("", session_id or "unsorted")[:64] or "unsorted"
    return root / sid / dt.date.today().isoformat()


async def _sips(*args: str) -> tuple[int, str]:
    try:
        p = await asyncio.create_subprocess_exec("/usr/bin/sips", *args, stdout=asyncio.subprocess.PIPE,
                                                 stderr=asyncio.subprocess.STDOUT)
        out, _ = await procs.communicate(p, 30)  # killed and reaped on a timeout or cancel
        return p.returncode or 0, out.decode("utf-8", "replace")
    except (OSError, asyncio.TimeoutError) as e:
        return 1, str(e)


async def image_size(path: Path) -> tuple[int, int] | None:
    rc, out = await _sips("-g", "pixelWidth", "-g", "pixelHeight", str(path))
    w = re.search(r"pixelWidth:\s*(\d+)", out)
    h = re.search(r"pixelHeight:\s*(\d+)", out)
    return (int(w.group(1)), int(h.group(1))) if rc == 0 and w and h else None


async def normalize_image(path: Path) -> Path:
    """HEIC/HEIF -> JPEG; anything larger than MAX_SIDE is scaled down (never up)."""
    ext = path.suffix.lower()
    if ext in (".heic", ".heif"):
        out = path.with_suffix(".jpg")
        rc, msg = await _sips("-s", "format", "jpeg", str(path), "--out", str(out))
        if rc != 0 or not out.exists():
            raise UploadError(f"could not convert HEIC: {msg[:200]}", 415)
        path.unlink(missing_ok=True)
        path = out
    size = await image_size(path)
    if size and max(size) > MAX_SIDE:
        rc, msg = await _sips("-Z", str(MAX_SIDE), str(path))
        if rc != 0:
            raise UploadError(f"could not resize image: {msg[:200]}", 415)
    return path


async def save_upload(session_id: str, filename: str | None, content_type: str | None, chunks,
                      root: Path | None = None) -> dict:
    """chunks: async iterator of bytes. Returns {path, name, size, content_type, width, height}."""
    d = session_dir(session_id, root)
    d.mkdir(parents=True, exist_ok=True)
    ext = safe_ext(filename, content_type)
    path = d / f"{uuid.uuid4().hex}{ext}"
    total = 0
    try:
        with open(path, "wb") as f:
            async for chunk in chunks:
                total += len(chunk)
                if total > MAX_BYTES:
                    raise UploadError("file is larger than 25 MB", 413)
                f.write(chunk)
        if total == 0:
            raise UploadError("empty file")
        is_image = ext in IMAGE_EXT or (content_type or "").startswith("image/")
        if is_image:
            path = await normalize_image(path)
    except BaseException:
        path.unlink(missing_ok=True)
        raise
    size = await image_size(path) if path.suffix.lower() in IMAGE_EXT else None
    return {"path": str(path), "name": filename or path.name, "size": path.stat().st_size,
            "content_type": content_type, "image": bool(size),
            "width": size[0] if size else None, "height": size[1] if size else None}


def resolve_attachment(p: str, root: Path | None = None) -> str:
    """Only files we stored can be attached."""
    root = root or UPLOAD_ROOT
    real = os.path.realpath(p)
    base = os.path.realpath(root)
    if not (real.startswith(base + os.sep) and os.path.isfile(real)):
        raise UploadError(f"not an uploaded file: {p}")
    return real


def attachment_line(paths: list[str]) -> str:
    """Text the session receives; Claude Code reads the files with its Read tool."""
    if not paths:
        return ""
    noun = "file" if len(paths) == 1 else "files"
    return f"(the owner attached {len(paths)} {noun}; read with the Read tool: {' '.join(paths)})"
