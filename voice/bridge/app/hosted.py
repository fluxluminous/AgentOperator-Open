"""The sessions this bridge hosts (it owns their Claude process), kept on disk.

Why: a hosted session lives only as long as the bridge process. A restart (a deploy) ended
every one of them, and unless a page was open on it and reattached, it then showed as
"closed" with no reason (2026-11-11, "Hire Nora"). With this file:

  - after a restart the bridge starts again the sessions it was hosting (resume by
    conversation id; nothing is sent into them);
  - a session the bridge itself let go of (idle for 30 minutes, an error) is remembered
    as released, so the roster shows it as resting (it resumes when opened), not closed.

hosted.json: {session_id: {"cwd", "active_at" (wall time of the last use), "released":
null (hosting; start it again after a restart) | "idle" | "error" | "detached"}}.
Entries unused for KEEP_DAYS are forgotten; the session then reads as closed, as before.
"""

from __future__ import annotations

import json
import logging
import os
import time
from pathlib import Path
from typing import Callable

log = logging.getLogger("fleetvoice.hosted")

KEEP_DAYS = 7.0


class HostedStore:
    def __init__(self, path: Path, now: Callable[[], float] = time.time):
        self.path = Path(path)
        self.now = now
        self.entries: dict[str, dict] = {}
        try:
            d = json.loads(self.path.read_text())
            if isinstance(d, dict):
                self.entries = {k: v for k, v in d.items() if isinstance(v, dict)}
        except (OSError, ValueError):
            pass

    def _save(self) -> None:
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.entries, indent=2))
            os.replace(tmp, self.path)
        except OSError:
            log.warning("could not save %s", self.path)

    def _fresh(self, e: dict) -> bool:
        return self.now() - float(e.get("active_at") or 0) < KEEP_DAYS * 86400

    def get(self, sid: str) -> dict | None:
        e = self.entries.get(sid)
        return e if e and self._fresh(e) else None

    def hosting(self, sid: str, cwd: str | None, idle_for: float = 0.0) -> None:
        """The bridge runs this session now. idle_for: seconds it had already sat unused
        (a start after a restart keeps the time of its last real use)."""
        self.entries[sid] = {"cwd": cwd, "active_at": self.now() - max(0.0, idle_for), "released": None}
        self._save()

    def touch(self, sid: str) -> None:
        e = self.entries.get(sid)
        if e:
            e["active_at"] = self.now()
            self._save()

    def release(self, sid: str, why: str) -> None:
        """The bridge let go of it (why: idle, error, detached): not started again after a
        restart, still shown as resting."""
        e = self.entries.get(sid)
        if e and e.get("released") != why:
            e["released"] = why
            self._save()

    def drop(self, sid: str) -> None:
        if self.entries.pop(sid, None) is not None:
            self._save()

    def to_resume(self) -> list[tuple[str, dict]]:
        """Sessions that were running when the bridge stopped, most recently used first.
        Forgets entries past KEEP_DAYS."""
        stale = [sid for sid, e in self.entries.items() if not self._fresh(e)]
        for sid in stale:
            del self.entries[sid]
        if stale:
            self._save()
        live = [(sid, e) for sid, e in self.entries.items() if not e.get("released")]
        return sorted(live, key=lambda x: -float(x[1].get("active_at") or 0))
