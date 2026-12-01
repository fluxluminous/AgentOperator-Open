"""Read-awareness: what the owner actually heard or saw of each reply.

The bridge records every sentence it streams per turn. The web client reports which
sentences finished playing ("heard") and which were muted, barged in on or dropped
("unheard"), and whether the reply was on a visible screen when it arrived ("seen").
A sentence nobody reported is treated as unheard: hearing is a client fact.

On the next message to that session, `note_for_next()` returns one short flag only
when the last reply was neither spoken (none of it heard) nor shown on screen (seen is
known False). Anything partly heard, seen, or unknown adds nothing, so context stays
small and the agent is never told a guess. Each turn is reported at most once.

Gated: none of this reaches an agent unless the global setting
shareSeenStateWithAgents is on (default off; `shared_with_agents`). Seen state proved
unreliable, so agents were told wrong things. Off, the flag is consumed but never sent, and
the fleet session_receipts tool refuses. The app's own use (unheard outlines, catch-up) is
not gated.
"""

from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path

KEEP_TURNS = 5
NOT_SEEN_FLAG = "[the owner has not seen or heard your last reply]"
SHARE_KEY = "shareSeenStateWithAgents"


def shared_with_agents(config_dir: Path) -> bool:
    """Whether agents may be told what the owner has seen or heard. Off unless set True; a broken
    settings file counts as off."""
    from .settings import SettingsStore  # stdlib only
    try:
        return SettingsStore(Path(config_dir) / "settings.json").value(SHARE_KEY) is True
    except Exception:
        return False


def _trim(turns: list[dict]) -> None:
    """Keep the last KEEP_TURNS of the owner's turns and, apart, the last KEEP_TURNS of the rest, so
    a run of routine replies never pushes one of the owner's out."""
    if len(turns) <= KEEP_TURNS:
        return
    his = [t for t in turns if t.get("origin") in (None, "him")][-KEEP_TURNS:]
    other = [t for t in turns if t.get("origin") not in (None, "him")][-KEEP_TURNS:]
    keep = {id(t) for t in his + other}
    turns[:] = [t for t in turns if id(t) in keep]


class ReceiptStore:
    def __init__(self, path: Path | None = None):
        self.path = Path(path) if path else None
        self._lock = threading.Lock()
        self.data: dict[str, list[dict]] = self._load()

    # -- persistence ----------------------------------------------------------------
    def _load(self) -> dict:
        if not self.path:
            return {}
        try:
            d = json.loads(self.path.read_text())
            return d if isinstance(d, dict) else {}
        except (FileNotFoundError, json.JSONDecodeError):
            return {}

    def _save(self) -> None:
        if not self.path:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.data, indent=1))
        os.replace(tmp, self.path)

    # -- recording (from the bridge's own event stream) -------------------------------
    def _turn(self, sid: str, turn_id: str, create: bool = True) -> dict | None:
        turns = self.data.setdefault(sid, [])
        for t in reversed(turns):
            if t["turn_id"] == turn_id:
                return t
        if not create:
            return None
        t = {"turn_id": turn_id, "sentences": [], "heard": [], "unheard": [], "seen": None,
             "ended": False, "reported": False, "ts": time.time(), "t0": time.time()}
        turns.append(t)
        _trim(turns)
        return t

    def on_event(self, sid: str, ev: dict) -> None:
        """Feed every event the bridge broadcasts; only sentence / turn_end matter."""
        kind = ev.get("type")
        if ev.get("quiet") and ev.get("turn_id") and kind in ("turn_start", "quiet_sentence", "turn_end"):
            # A quiet reply (quietmode.py): never unheard, never caught up (its sentences are not
            # recorded: "quiet_sentence" is not "sentence").
            with self._lock:
                t = self._turn(sid, ev["turn_id"])
                if not t.get("quiet"):
                    t["quiet"] = True
                    self._save()
            if kind == "quiet_sentence":
                return
        if kind == "turn_start" and ev.get("turn_id") and (ev.get("followup") or ev.get("origin")):
            with self._lock:
                t = self._turn(sid, ev["turn_id"])
                if ev.get("followup"):
                    t["voice"] = True  # a follow-up in a voice conversation
                if ev.get("origin"):
                    t["origin"] = ev["origin"]  # who started the turn (relay.Follower)
                    _trim(self.data[sid])
                self._save()
            return
        if kind not in ("sentence", "turn_end") or not ev.get("turn_id"):
            return
        with self._lock:
            t = self._turn(sid, ev["turn_id"])
            if kind == "sentence":
                idx = int(ev.get("index", len(t["sentences"])))
                while len(t["sentences"]) <= idx:
                    t["sentences"].append("")
                t["sentences"][idx] = ev.get("text") or ""
            else:
                t["ended"] = True
            t["ts"] = time.time()
            self._save()

    # -- client reports -------------------------------------------------------------------
    def report(self, sid: str, turn_id: str, heard=(), unheard=(), seen: bool | None = None,
               muted: bool = False) -> dict:
        with self._lock:
            t = self._turn(sid, turn_id)
            if muted:
                t["muted"] = True  # not spoken because talk-back was muted
            h = set(t["heard"]) | {int(i) for i in heard}
            u = (set(t["unheard"]) | {int(i) for i in unheard}) - h
            t["heard"], t["unheard"] = sorted(h), sorted(u)
            if seen is not None:
                t["seen"] = bool(seen) or bool(t["seen"])
            t["ts"] = time.time()
            self._save()
            return self.summary(t)

    # -- reading ------------------------------------------------------------------------------
    @staticmethod
    def summary(t: dict) -> dict:
        total = len([s for s in t["sentences"] if s])
        heard = [i for i in t["heard"] if i < len(t["sentences"]) and t["sentences"][i]]
        unheard = [i for i, s in enumerate(t["sentences"]) if s and i not in set(heard)]
        return {"turn_id": t["turn_id"], "sentences": total, "heard": len(heard),
                "unheard_index": unheard, "seen": t["seen"], "ended": t["ended"],
                "reported": t["reported"], "ts": t["ts"], "t0": t.get("t0"), "texts": list(t["sentences"]),
                "first_unheard": t["sentences"][unheard[0]] if unheard else None,
                **({"origin": t["origin"], "voice": bool(t.get("voice"))} if t.get("origin") else {}),
                **({"quiet": True} if t.get("quiet") else {})}

    def receipts(self, sid: str) -> list[dict]:
        with self._lock:
            return [self.summary(t) for t in self.data.get(sid, [])]

    def note_for_next(self, sid: str) -> str | None:
        """NOT_SEEN_FLAG when the last reply was neither heard (no sentence played) nor
        seen (known not on screen); marks it reported so the session is told once.
        None otherwise, including when seen is unknown."""
        with self._lock:
            # Turns from other sources (remote control, terminal, channels) that were not
            # read aloud here were seen there; only voice turns and read-aloud ones count.
            turns = [t for t in self.data.get(sid, []) if any(t["sentences"])
                     and not (t["turn_id"].startswith("ext-") and not t["heard"] and not t.get("voice"))]
            if not turns:
                return None
            t = turns[-1]
            if t["reported"]:
                return None
            s = self.summary(t)
            t["reported"] = True
            self._save()
        if s["heard"] == 0 and s["seen"] is False:
            return NOT_SEEN_FLAG
        return None
