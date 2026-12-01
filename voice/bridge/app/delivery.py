"""Delivery truth: what became of every message sent to a session.

A message accepted by the bridge has one lifecycle, kept here and persisted to disk so
it survives a bridge restart:

  queued     the bridge has it, in the session's queue (in order, behind earlier ones)
  typing     at the head of the queue: waiting for the terminal to be ready (reason says
             why, in plain words) or being typed
  delivered  the terminal has it and it was submitted (the input box let go of it), or
             the SDK accepted the turn
  failed     it can never be delivered by waiting (the session or its pane is gone, or it
             waited 24 hours); the reason says so

Every message is keyed by the client's message id when it has one, else by its turn id,
so a client that reconnects or reloads can ask "what happened to message X", and a resend
of X is never typed a second time (the entry stays, small, for 48 hours after it settles).

A message whose typing had started when the bridge stopped is never typed again: on
resume the terminal is checked instead (see relay.py `_resume_typed`).
"""

from __future__ import annotations

import json
import logging
import os
import threading
import time
from pathlib import Path
from typing import Callable

log = logging.getLogger("fleetvoice.delivery")

QUEUED, TYPING, DELIVERED, FAILED = "queued", "typing", "delivered", "failed"
PENDING = (QUEUED, TYPING)
MAX_PENDING_S = 24 * 3600.0   # undelivered this long: failed, and said so
KEEP_SETTLED_S = 48 * 3600.0  # settled entries kept this long for idempotency and queries
MAX_SETTLED = 600             # and at most this many

# Plain-words reasons (the page builds the spoken sentence around the agent's name).
REASONS = {
    "unsent_text": "the terminal has unsent text",
    "menu": "the terminal is showing a menu or a question",
    "not_submitted": "the message is typed in the terminal but not submitted yet",
    "stuck": "typed in the terminal, but Enter did not send it",
    "not_taken": "Enter did not send it; its words are still in the terminal",
    "cleared": "its words were cleared from the terminal before it was sent",
    "not_seen": "the terminal never showed it",
    "retrying": "the terminal could not be reached, trying again",
    "slow": "the terminal is slow to answer, still trying",
    "reconnecting": "reconnecting to the session",
}


class DeliveryLedger:
    def __init__(self, path: Path, now: Callable[[], float] = time.time):
        self.path = Path(path)
        self.now = now
        self.items: dict[str, dict] = {}  # key -> entry (key: client message id, else "turn:<id>")
        self._by_turn: dict[str, str] = {}
        self._lock = threading.Lock()
        self._load()

    # -- persistence ---------------------------------------------------------------
    def _load(self) -> None:
        try:
            d = json.loads(self.path.read_text())
        except (OSError, ValueError):
            return
        for e in d.get("items") or []:
            if isinstance(e, dict) and e.get("key") and e.get("turn_id") and e.get("state"):
                self.items[e["key"]] = e
                self._by_turn[e["turn_id"]] = e["key"]

    def _prune(self) -> None:
        now = self.now()
        settled = [e for e in self.items.values() if e["state"] not in PENDING]
        settled.sort(key=lambda e: e.get("updated") or 0)
        drop = [e for e in settled if now - (e.get("updated") or 0) > KEEP_SETTLED_S]
        keep = [e for e in settled if e not in drop]
        drop += keep[:max(0, len(keep) - MAX_SETTLED)]
        for e in drop:
            self.items.pop(e["key"], None)
            self._by_turn.pop(e["turn_id"], None)

    def save(self) -> None:
        with self._lock:
            self._prune()
            data = {"items": sorted(self.items.values(), key=lambda e: e.get("created") or 0)}
            try:
                self.path.parent.mkdir(parents=True, exist_ok=True)
                tmp = self.path.with_suffix(".tmp")
                tmp.write_text(json.dumps(data))
                os.replace(tmp, self.path)
            except OSError:
                log.warning("could not save %s", self.path)

    # -- entries ---------------------------------------------------------------------
    def add(self, sid: str, turn_id: str, text: str, mid: str | None = None) -> dict:
        now = self.now()
        key = mid or f"turn:{turn_id}"
        e = {"key": key, "id": mid, "turn_id": turn_id, "sid": sid, "text": text,
             "state": QUEUED, "reason": None, "code": None, "created": now, "updated": now,
             "typed_at": None, "delivered_at": None, "waited": None, "attempts": 0}
        self.items[key] = e
        self._by_turn[turn_id] = key
        self.save()
        return e

    def find(self, ref: str | None) -> dict | None:
        if not ref:
            return None
        e = self.items.get(ref)
        if e is None and ref in self._by_turn:
            e = self.items.get(self._by_turn[ref])
        return e

    def by_turn(self, turn_id: str | None) -> dict | None:
        key = self._by_turn.get(turn_id or "")
        return self.items.get(key) if key else None

    def drop(self, turn_id: str) -> None:
        """Never accepted (the send raised before the queue had it): forget it."""
        key = self._by_turn.pop(turn_id, None)
        if key:
            self.items.pop(key, None)
            self.save()

    def update(self, turn_id: str, *, persist: bool = True, **fields) -> dict | None:
        e = self.by_turn(turn_id)
        if e is None:
            return None
        if e["state"] in (DELIVERED, FAILED) and fields.get("state") in PENDING:
            return e  # settled is final
        state = fields.get("state")
        if state == DELIVERED and e["state"] != DELIVERED:
            fields.setdefault("delivered_at", self.now())
            fields.setdefault("reason", None)
            fields.setdefault("code", None)
        if state in (DELIVERED, FAILED):
            e["text"] = ""  # the words are kept only while they still have to be typed
        if fields.get("code") and not e.get("waited") and fields["code"] != "behind":
            e["waited"] = fields["code"]  # the first thing it waited on (telemetry)
        e.update(fields)
        e["updated"] = self.now()
        if persist:
            self.save()
        return e

    def pending(self, sid: str | None = None) -> list[dict]:
        out = [e for e in self.items.values() if e["state"] in PENDING and (sid is None or e["sid"] == sid)]
        return sorted(out, key=lambda e: e["created"])

    def rebind(self, old: str, new: str) -> None:
        changed = False
        for e in self.items.values():
            if e["sid"] == old:
                e["sid"] = new
                changed = True
        if changed:
            self.save()

    def expired(self) -> list[dict]:
        now = self.now()
        return [e for e in self.pending() if now - e["created"] > MAX_PENDING_S]

    def view(self, e: dict) -> dict:
        """What a client may see (never the text)."""
        out = {"id": e.get("id"), "turn_id": e["turn_id"], "session_id": e["sid"], "state": e["state"],
               "reason": e.get("reason"), "code": e.get("code"), "created": e["created"],
               "delivered_at": e.get("delivered_at"), "waited": e.get("waited")}
        if e["state"] == QUEUED:
            ahead = [x for x in self.pending(e["sid"]) if x["created"] < e["created"]]
            out["ahead"] = len(ahead)
            head = ahead[0] if ahead else None
            if head and head.get("code"):
                out["code"] = "behind"
                out["reason"] = f"an earlier message is waiting: {head.get('reason')}"
        return out
