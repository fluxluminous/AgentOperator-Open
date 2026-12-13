"""Videos sent from the phone: keep the file, cut still frames a session can Read.

The owner, 2026-12-07: [the owner's words, omitted]


Claude Code cannot watch a video, so after a video is stored (uploads.save_upload) ffmpeg cuts
about one JPEG frame a second (at most MAX_FRAMES, spread evenly over a longer clip; the long
side at most FRAME_SIDE px) into <uuid>.frames/ beside it, and writes video.json there. The
message that carries the video then gets one note line per video (note()), after the usual
"(the owner attached ...)" line: where the frames are, how many, how far apart, the duration and
whether it has sound. ffmpeg runs under `nice -n 19` (redmac hosts the bridge) as an asyncio
child, one at a time, so the bridge never blocks. ffmpeg turns phone video upright by itself
(it applies the rotation metadata by default) and decodes HEVC .mov.

No ffmpeg on the Mac: the video is still stored and the note says no frames could be made.
The sound is never transcribed here.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import re
import shutil
from pathlib import Path

from . import procs

log = logging.getLogger("fleetvoice.videos")

VIDEO_EXT = {".mov", ".mp4", ".m4v", ".3gp", ".avi", ".mkv", ".webm", ".hevc"}
MAX_BYTES = 500 * 1024 * 1024  # a video may be larger than other files (uploads.MAX_BYTES)
MAX_FRAMES = 60
FRAME_SIDE = 1280
MIN_INTERVAL = 1.0  # seconds between frames for a short clip
TIMEOUT = 300.0  # seconds for one video's frames (probe and cut)
MANIFEST = "video.json"
_TOOL_DIRS = ("/opt/homebrew/bin", "/usr/local/bin", "/usr/bin")
_locks: dict[int, asyncio.Lock] = {}  # one cut at a time, per event loop


def is_video(ext: str, content_type: str | None) -> bool:
    return ext.lower() in VIDEO_EXT or (content_type or "").lower().startswith("video/")


def tool(name: str) -> str | None:
    """Full path of ffmpeg or ffprobe, or None. launchd's PATH may lack Homebrew, so look there too."""
    found = shutil.which(name)
    if found:
        return found
    for d in _TOOL_DIRS:
        p = os.path.join(d, name)
        if os.path.isfile(p) and os.access(p, os.X_OK):
            return p
    return None


def frames_dir(video: Path) -> Path:
    return video.with_name(video.stem + ".frames")


def plan(duration: float | None) -> tuple[float, int]:
    """(seconds between frames, most frames): one a second, spread over MAX_FRAMES when longer."""
    if not duration or duration <= 0:
        return MIN_INTERVAL, MAX_FRAMES
    interval = max(MIN_INTERVAL, math.ceil(duration / MAX_FRAMES * 10) / 10)
    return interval, max(1, min(MAX_FRAMES, math.ceil(duration / interval)))


def _lock() -> asyncio.Lock:
    loop = asyncio.get_running_loop()
    lk = _locks.get(id(loop))
    if lk is None:
        _locks.clear()  # an old loop (tests) is gone
        lk = _locks[id(loop)] = asyncio.Lock()
    return lk


async def _run(args: list[str], timeout: float) -> tuple[int, str, str]:
    p = await asyncio.create_subprocess_exec("/usr/bin/nice", "-n", "19", *args, stdin=asyncio.subprocess.DEVNULL,
                                             stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    out, err = await procs.communicate(p, timeout)  # killed and reaped on a timeout or cancel
    return p.returncode or 0, out.decode("utf-8", "replace"), err.decode("utf-8", "replace")


async def probe(path: Path, timeout: float = 30.0) -> dict | None:
    """{duration, has_audio, width, height} from ffprobe, or None."""
    ffprobe = tool("ffprobe")
    if not ffprobe:
        return None
    try:
        rc, out, _ = await _run([ffprobe, "-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height",
                                 "-of", "json", str(path)], timeout)
        if rc != 0:
            return None
        j = json.loads(out or "{}")
    except (OSError, ValueError, asyncio.TimeoutError):
        return None
    streams = j.get("streams") or []
    vid = next((s for s in streams if s.get("codec_type") == "video"), {})
    try:
        duration = float((j.get("format") or {}).get("duration"))
    except (TypeError, ValueError):
        duration = None
    return {"duration": duration, "has_audio": any(s.get("codec_type") == "audio" for s in streams),
            "width": vid.get("width"), "height": vid.get("height")}


def _short(msg: str) -> str:
    """One plain line, no parentheses (the note is one parenthesised line)."""
    line = next((x.strip() for x in reversed((msg or "").splitlines()) if x.strip()), "")
    return re.sub(r"[()\[\]]", "", line)[:160].rstrip(" .") or "ffmpeg failed"


async def extract(video: Path, timeout: float = TIMEOUT) -> dict:
    """Cut the frames and write video.json beside them. Never raises for a bad video: the
    manifest says what happened ("ok", "no_tool" or "failed")."""
    video = Path(video)
    out = frames_dir(video)
    out.mkdir(parents=True, exist_ok=True)
    m: dict = {"video": str(video), "dir": str(out), "status": "failed", "frames": 0, "interval": None,
               "duration": None, "has_audio": None, "reason": None}
    ffmpeg = tool("ffmpeg")
    if not ffmpeg:
        m.update(status="no_tool", reason="ffmpeg is not installed on this Mac")
    else:
        async with _lock():
            info = await probe(video) or {}
            m.update(duration=info.get("duration"), has_audio=info.get("has_audio"))
            interval, most = plan(m["duration"])
            scale = f"scale='min({FRAME_SIDE},iw)':'min({FRAME_SIDE},ih)':force_original_aspect_ratio=decrease"
            args = [ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-threads", "2", "-i", str(video),
                    "-an", "-sn", "-vf", f"fps=1/{interval:g},{scale}", "-frames:v", str(most),
                    "-q:v", "4", str(out / "frame-%03d.jpg")]
            try:
                rc, _, err = await _run(args, timeout)
            except asyncio.TimeoutError:
                rc, err = 1, f"ffmpeg took longer than {int(timeout)} s"
            except OSError as e:
                rc, err = 1, str(e)
            n = len(list(out.glob("frame-*.jpg")))
            if n:
                m.update(status="ok", frames=n, interval=interval)
            else:
                m["reason"] = _short(err)
                log.warning("video frames failed for %s: %s", video.name, err.strip()[:300])
    (out / MANIFEST).write_text(json.dumps(m, indent=1))
    return m


def manifest(video: str | Path) -> dict | None:
    try:
        return json.loads((frames_dir(Path(video)) / MANIFEST).read_text())
    except (OSError, ValueError):
        return None


def _secs(x: float) -> str:
    return f"{x:.1f}".rstrip("0").rstrip(".") if x < 10 else str(round(x))


def note(video: str) -> str:
    """The line the session gets for one stored video ("" for anything else)."""
    m = manifest(video)
    if m is None:
        return ""
    bits = []
    if m.get("duration"):
        bits.append(f"{_secs(float(m['duration']))} s")
    if m.get("has_audio") is True:
        bits.append("has sound, not transcribed")
    elif m.get("has_audio") is False:
        bits.append("no sound")
    head = f"(Video {video}" + (f": {', '.join(bits)}." if bits else ":")
    n = int(m.get("frames") or 0)
    if m.get("status") == "ok" and n:
        last = f"frame-{n:03d}.jpg"
        span = "frame-001.jpg" if n == 1 else f"frame-001.jpg to {last}"
        return (f"{head} {n} {'frame' if n == 1 else 'frames'} as JPEG in {frames_dir(Path(video))}/, {span}, one every "
                f"{_secs(float(m['interval']))} s from 0 s; read them one by one with the Read tool.)")
    return f"{head} No frames could be made: {_short(m.get('reason') or '')}. The video file is kept.)"
