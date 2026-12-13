"""The wake trace log (2026-11-27): the page's "wake-trace" client events, also kept apart from
client.log (which rotates at 5 MB, about half a day of his use) in logs/wake-trace.jsonl, so a
"Hey <agent> did not work" report can be read days later. Each entry holds at most the first
three heard words of a "hey"-like clip (wake.wake_trace); per device, the last KEEP entries
within MAX_AGE_S are kept and older ones are dropped on the next write."""

from __future__ import annotations

import json
import os
import time
from pathlib import Path

KEEP = 200
MAX_AGE_S = 7 * 24 * 3600
EVENT = "wake-trace"
_FIELDS = ("t", "ev", "device", "w3", "n", "heyish", "stage", "top", "nt", "near", "result", "gate", "speechMs",
           "meanProb", "marginDb", "sec", "long", "playing", "after", "by", "afterMs", "engine", "early")


def _clean(e: dict) -> dict:
    out = {k: e[k] for k in _FIELDS if k in e}
    w = str(out.get("w3") or "").split()
    out["w3"] = " ".join(w[:3])  # never more than three words, whatever the page sent
    if isinstance(out.get("top"), list):
        out["top"] = [{"name": str(x.get("name") or "")[:40], "score": x.get("score")}
                      for x in out["top"][:2] if isinstance(x, dict)]
    return out


def record(path: Path, events, ip: str | None = None, now: float | None = None) -> int:
    """Append the wake-trace events of one client batch; trim the file. Returns how many."""
    new = [_clean(e) for e in events or [] if isinstance(e, dict) and e.get("ev") == EVENT]
    if not new:
        return 0
    now = time.time() if now is None else now
    for e in new:
        e["device"] = str(e.get("device") or ip or "?")[:64]
        e["at"] = now
    rows: list[dict] = []
    try:
        for line in path.read_text().splitlines():
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if isinstance(r, dict):
                rows.append(r)
    except OSError:
        pass
    rows = [r for r in rows + new if now - float(r.get("at") or 0) <= MAX_AGE_S]
    per: dict = {}
    for r in rows:
        per.setdefault(r.get("device"), []).append(r)
    kept = sorted((r for rs in per.values() for r in rs[-KEEP:]), key=lambda r: float(r.get("at") or 0))
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text("".join(json.dumps(r) + "\n" for r in kept))
    os.replace(tmp, path)
    return len(new)
