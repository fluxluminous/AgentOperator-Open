"""His latest turn per session, remembered: the "My latest interaction" sort's high-water marks.

The owner, Dec 9, 2026, about 5:12 AM: [the owner's words, omitted]

PromoBot had moved to
goldmac; the probe reads only the last 4 MB of a remote transcript, and the agent wrote more than
that after his message, so the probe found no time and the row sank to the bottom.

The fix keeps every time once seen, on disk (a deploy restarts the bridge several times a night):

  sids     session id -> his newest turn there (epoch ms). Raised from the transcript (this Mac),
           the probe (other Macs), the one-time deeper look, and the moment the bridge delivers
           his message (sessions.py set_delivery). Never lowered.
  agents   persona (casefolded) -> the same, raised only from the persona's own main session, and
           given to whichever session is its main now: an agent moved to another Mac or restarted
           under a new id keeps its place (the name system links them by persona).
  looked   session id -> when it had its one-time deeper look, so it is never repeated, not even
           after a restart, for a session he never talked to.
"""

from __future__ import annotations

import json
import logging
import os
import threading
import time
from pathlib import Path

log = logging.getLogger("fleetvoice.himmarks")

MAX_SIDS = 3000  # the oldest marks go first past this
MAX_LOOKED = 3000


class HimMarks:
    def __init__(self, path: Path, now=time.time):
        self.path = Path(path)
        self.now = now
        self.sids: dict[str, int] = {}
        self.agents: dict[str, int] = {}
        self.looked_at: dict[str, float] = {}
        self._dirty = False
        self._lock = threading.Lock()
        self._load()

    def _load(self) -> None:
        try:
            d = json.loads(self.path.read_text())
        except (OSError, ValueError):
            return
        if not isinstance(d, dict):
            return
        for name, cast in (("sids", int), ("agents", int), ("looked", float)):
            src = d.get(name)
            dst = self.looked_at if name == "looked" else getattr(self, name)
            if isinstance(src, dict):
                for k, v in src.items():
                    if isinstance(k, str) and isinstance(v, (int, float)) and v > 0:
                        dst[k] = cast(v)

    def save(self) -> None:
        """Write when something changed (a roster read calls this every time; most change nothing)."""
        with self._lock:
            if not self._dirty:
                return
            for d, cap in ((self.sids, MAX_SIDS), (self.looked_at, MAX_LOOKED)):
                if len(d) > cap:
                    for k in sorted(d, key=d.get)[: len(d) - cap]:
                        d.pop(k, None)
            data = {"sids": self.sids, "agents": self.agents, "looked": self.looked_at}
            try:
                self.path.parent.mkdir(parents=True, exist_ok=True)
                tmp = self.path.with_suffix(".tmp")
                tmp.write_text(json.dumps(data))
                os.replace(tmp, self.path)
                self._dirty = False
            except OSError:
                log.warning("could not save %s", self.path)

    @staticmethod
    def _agent(persona) -> str:
        return str(persona or "").strip().casefold()

    def note(self, sid: str, ms) -> bool:
        """His turn in sid at ms (epoch ms). True when it raised the mark."""
        if not sid or not isinstance(ms, (int, float)) or ms <= 0:
            return False
        with self._lock:
            if ms <= self.sids.get(sid, 0):
                return False
            self.sids[sid] = int(ms)
            self._dirty = True
            return True

    def resolve(self, sid: str, seen, persona=None, main: bool = False) -> int | None:
        """The row's last_user_active: the newest of what was just seen, the session's mark and,
        for a persona's main session, the persona's mark. Raises the marks to it."""
        self.note(sid, seen)
        with self._lock:
            best = self.sids.get(sid) or None
            key = self._agent(persona) if main else ""
            if key:
                have = self.agents.get(key, 0)
                if best and best > have:
                    self.agents[key] = best
                    self._dirty = True
                elif have > (best or 0):
                    best = have
            return best

    def looked(self, sid: str) -> bool:
        return sid in self.looked_at

    def mark_looked(self, sid: str) -> None:
        with self._lock:
            self.looked_at[sid] = self.now()
            self._dirty = True
