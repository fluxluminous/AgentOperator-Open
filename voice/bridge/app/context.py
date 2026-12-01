"""Live context size of a Claude Code session, from the tail of its transcript JSONL.

The last assistant record's usage block gives the context the model saw on that turn:
input_tokens + cache_read_input_tokens + cache_creation_input_tokens. Only the last
few KB of the file are read (more only if the tail holds no usage), and results are
cached by file size and mtime, so the roster can ask for every live session cheaply.

The window per model comes from config/context_windows.json (example checked in):
{"default": 200000, "match": [["fable", 1000000], ["opus-5-5", 1000000], ...]}; the first
substring of the model id that matches wins, and a "[1m]" in the id means 1M.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

TAIL_STEPS = (16 << 10, 128 << 10, 1 << 20)
DEFAULT_WINDOWS = {
    "default": 200_000,
    "match": [["[1m]", 1_000_000], ["fable", 1_000_000], ["opus-5-5", 1_000_000], ["opus-5.5", 1_000_000]],
}
_cache: dict[str, tuple[int, int, dict | None]] = {}


def load_windows(config_dir: Path | None) -> dict:
    if config_dir:
        try:
            w = json.loads((Path(config_dir) / "context_windows.json").read_text())
            if isinstance(w, dict):
                return {**DEFAULT_WINDOWS, **w}
        except (OSError, ValueError):
            pass
    return DEFAULT_WINDOWS


def window_for(model: str | None, windows: dict | None = None) -> int:
    w = windows or DEFAULT_WINDOWS
    m = (model or "").lower()
    for key, size in w.get("match") or []:
        if key.lower() in m:
            return int(size)
    return int(w.get("default") or 200_000)


def _usage_in(chunk: bytes) -> dict | None:
    for line in reversed(chunk.split(b"\n")):
        if b'"usage"' not in line or b'"assistant"' not in line:
            continue
        try:
            rec = json.loads(line)
        except ValueError:
            continue  # the first line of a tail is usually cut
        if rec.get("type") != "assistant" or rec.get("isSidechain"):
            continue
        msg = rec.get("message") or {}
        u = msg.get("usage") or {}
        if not isinstance(u, dict) or "input_tokens" not in u:
            continue
        tokens = sum(int(u.get(k) or 0) for k in ("input_tokens", "cache_read_input_tokens",
                                                     "cache_creation_input_tokens"))
        return {"context_tokens": tokens, "model": msg.get("model"), "ts": rec.get("timestamp"),
                "effort": rec.get("perTurnEffort") or rec.get("effort")}
    return None


def context_of(path: Path) -> dict | None:
    """{context_tokens, model, ts} from the newest main-thread assistant usage, or None."""
    try:
        st = os.stat(path)
    except OSError:
        return None
    hit = _cache.get(str(path))
    if hit and hit[0] == st.st_size and hit[1] == st.st_mtime_ns:
        return hit[2]
    res = None
    with open(path, "rb") as f:
        for n in TAIL_STEPS:
            f.seek(max(0, st.st_size - n))
            res = _usage_in(f.read())
            if res or n >= st.st_size:
                break
    _cache[str(path)] = (st.st_size, st.st_mtime_ns, res)
    if len(_cache) > 500:
        _cache.pop(next(iter(_cache)))
    return res


def annotate_bytes(row: dict, tail: bytes, windows: dict) -> None:
    """annotate() for a transcript tail read elsewhere (a session on another Mac, over ssh)."""
    c = _usage_in(tail) if tail else None
    if not c:
        return
    row["context_tokens"] = c["context_tokens"]
    row["model"] = c["model"]
    if c.get("effort"):
        row["effort"] = c["effort"]
    row["context_window"] = window_for(c["model"], windows)


def annotate(row: dict, path: Path | None, windows: dict) -> None:
    """Add context_tokens, context_window, model to a roster row (when known)."""
    c = context_of(path) if path else None
    if not c:
        return
    row["context_tokens"] = c["context_tokens"]
    row["model"] = c["model"]
    if c.get("effort"):
        row["effort"] = c["effort"]
    row["context_window"] = window_for(c["model"], windows)
