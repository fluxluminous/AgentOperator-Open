"""Kokoro voice blending.

mlx-audio 0.6.4 only averages comma-separated voices with equal weights, so the bridge
blends the voice tensors itself: it reads the stock `voices/<name>.safetensors` packs
(float32, shape [510,1,256]) from the local HF cache, mixes them by weight, writes the
result as a safetensors file in a cache dir and hands the voice-service that absolute
path as the voice (mlx-audio's pipeline loads a voice given as a .safetensors path).
Pure standard library, no numpy.

Voice specs the bridge understands (besides a plain voice name):
  my:<slug>                         a saved blend (voices.json "blends")
  mix:af_heart=0.6,am_michael=0.4   an inline blend (previews)
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import struct
import sys
from array import array
from pathlib import Path

MAX_PARTS = 3
NAME_RE = re.compile(r"^[a-z]{2}_[a-z0-9]+$")
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")


class BlendError(ValueError):
    pass


def voices_dir() -> Path:
    env = os.environ.get("FLEETVOICE_KOKORO_VOICES")
    if env:
        return Path(env)
    hub = Path(os.environ.get("HF_HOME", Path.home() / ".cache/huggingface")) / "hub"
    snaps = sorted((hub / "models--prince-canuma--Kokoro-82M" / "snapshots").glob("*/voices"))
    if not snaps:
        raise BlendError("Kokoro voice packs not found in the Hugging Face cache")
    return snaps[-1]


def slugify(name: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", (name or "").lower()).strip("-")[:40].strip("-")
    if not SLUG_RE.match(s):
        raise BlendError("give the voice a name (letters or digits)")
    return s


def clean_parts(parts) -> list[tuple[str, float]]:
    """[(voice, weight)] with weights normalised to sum 1; 1 to 3 distinct known voices."""
    out: dict[str, float] = {}
    for p in parts or []:
        v, w = (p.get("voice"), p.get("weight")) if isinstance(p, dict) else (p[0], p[1])
        v = str(v or "")
        if not NAME_RE.match(v):
            raise BlendError(f"bad voice name {v!r}")
        try:
            w = float(w)
        except (TypeError, ValueError):
            raise BlendError(f"bad weight for {v}")
        if w < 0:
            raise BlendError("weights cannot be negative")
        out[v] = out.get(v, 0.0) + w
    out = {v: w for v, w in out.items() if w > 0}
    if not out:
        raise BlendError("pick at least one voice with a weight above zero")
    if len(out) > MAX_PARTS:
        raise BlendError(f"at most {MAX_PARTS} voices in a blend")
    total = sum(out.values())
    return [(v, round(w / total, 4)) for v, w in out.items()]


def _read(path: Path) -> tuple[dict, bytes]:
    raw = path.read_bytes()
    n = struct.unpack("<Q", raw[:8])[0]
    header = json.loads(raw[8:8 + n])
    return header, raw[8 + n:]


def blend_bytes(parts: list[tuple[str, float]], vdir: Path | None = None) -> bytes:
    vdir = vdir or voices_dir()
    header0, mixed = None, None
    for name, w in parts:
        f = vdir / f"{name}.safetensors"
        if not f.is_file():
            raise BlendError(f"unknown voice {name}")
        header, data = _read(f)
        if header0 is None:
            header0 = header
        elif header["voice"]["shape"] != header0["voice"]["shape"]:
            raise BlendError("voice packs have different shapes")
        a = array("f")
        a.frombytes(data)
        if sys.byteorder == "big":
            a.byteswap()
        if mixed is None:
            mixed = array("f", [0.0]) * len(a)
        for i, x in enumerate(a):
            mixed[i] += x * w
    if sys.byteorder == "big":
        mixed.byteswap()
    body = mixed.tobytes()
    hdr = {"voice": {"dtype": "F32", "shape": header0["voice"]["shape"], "data_offsets": [0, len(body)]}}
    hb = json.dumps(hdr, separators=(",", ":")).encode()
    hb += b" " * (-len(hb) % 8)
    return struct.pack("<Q", len(hb)) + hb + body


def pack_bytes(name: str, vdir: Path | None = None) -> bytes:
    """One stock voice's style vectors as raw little-endian float32 (the safetensors body, rows of
    256: [510, 1, 256] for Kokoro-82M), the layout of the phone's `<voice>.bin` voice packs
    (FluidAudio KokoroAneVoicePack, byte-identical for af_heart, checked 2026-12-06). The iPhone
    app fetches its blend components here, from the Mac, never from the internet
    (NativeSpeaker.swift ensureBlend), and mixes them as blend_bytes does."""
    if not NAME_RE.match(name or ""):
        raise BlendError(f"bad voice name {name!r}")
    f = (vdir or voices_dir()) / f"{name}.safetensors"
    if not f.is_file():
        raise BlendError(f"unknown voice {name}")
    header, data = _read(f)
    v = header.get("voice") or {}
    n = 1
    for d in v.get("shape") or []:
        n *= int(d)
    if v.get("dtype") != "F32" or len(data) != n * 4:
        raise BlendError(f"voice pack {name} is not a float32 tensor")
    if sys.byteorder == "big":
        a = array("f")
        a.frombytes(data)
        a.byteswap()
        data = a.tobytes()
    return data


def ensure_file(parts: list[tuple[str, float]], cache_dir: Path, vdir: Path | None = None) -> Path:
    """Path of the blended voice file, built once per distinct blend."""
    if len(parts) == 1:
        f = (vdir or voices_dir()) / f"{parts[0][0]}.safetensors"
        if not f.is_file():
            raise BlendError(f"unknown voice {parts[0][0]}")
        return f
    key = hashlib.sha1(json.dumps(parts).encode()).hexdigest()[:16]
    path = Path(cache_dir) / f"mix-{key}.safetensors"
    if not path.is_file():
        Path(cache_dir).mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_bytes(blend_bytes(parts, vdir))
        os.replace(tmp, path)
    return path


def parse_mix(spec: str) -> list[tuple[str, float]]:
    """'mix:af_heart=0.6,am_michael=0.4' -> cleaned parts."""
    body = spec.split(":", 1)[1]
    parts = []
    for item in body.split(","):
        v, _, w = item.partition("=")
        parts.append((v.strip(), w or 1))
    return clean_parts(parts)
