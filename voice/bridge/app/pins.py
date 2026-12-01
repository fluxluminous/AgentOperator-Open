"""Pinned agents at the top of the web client's sessions list, persisted in
bridge/config/pins.json so every device (phone, desktop app) sees the same pins.

The bridge only stores the ordered list; the web client (web/pins.js) decides what
each entry means. An entry names an agent, not a session id, so a /clear, compact or
restart keeps it pinned: {"persona": fleet persona name or null, "dir": "machine:cwd"
or null, "name": label when pinned}. The list order is the pinned order.
"""

from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path

MAX_PINS = 50


def clean(entries) -> list[dict]:
    """Keep well-formed entries only (at least a persona or a dir), at most MAX_PINS."""
    out: list[dict] = []
    for e in entries if isinstance(entries, list) else []:
        if not isinstance(e, dict):
            continue
        persona = str(e["persona"]).strip()[:120] if e.get("persona") else None
        d = str(e["dir"]).strip()[:600] if e.get("dir") else None
        if not persona and not d:
            continue
        out.append({"persona": persona, "dir": d, "name": str(e.get("name") or "")[:120]})
        if len(out) >= MAX_PINS:
            break
    return out


class PinStore:
    def __init__(self, path: Path | None = None):
        self.path = Path(path) if path else None
        self._lock = threading.Lock()
        self._data = self._load()

    def _load(self) -> dict:
        try:
            d = json.loads(self.path.read_text()) if self.path else {}
        except (FileNotFoundError, json.JSONDecodeError):
            d = {}
        if not isinstance(d, dict):
            d = {}
        return {"pins": clean(d.get("pins")), "updated": d.get("updated")}

    def _save(self) -> None:
        if not self.path:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self._data, indent=1) + "\n")
        os.replace(tmp, self.path)

    def get(self) -> dict:
        """{"pins": [...], "updated": ms or None}; updated None means never set, so a
        client can seed the bridge from its own local copy."""
        with self._lock:
            return {"pins": [dict(e) for e in self._data["pins"]], "updated": self._data["updated"]}

    def set(self, entries) -> dict:
        """Replace the whole ordered list (last write wins)."""
        with self._lock:
            self._data = {"pins": clean(entries), "updated": int(time.time() * 1000)}
            self._save()
        return self.get()
