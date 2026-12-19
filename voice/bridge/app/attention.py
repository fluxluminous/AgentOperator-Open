"""Spoken attention requests (2026-12-04, L-125): an agent that needs him is announced by voice.

Plan: .agent/handoff/attention-requests-plan-2026-12-04.md.

What is announced is the fleet's own ask ledger (~/.agentoperator/fleet/asks.json on the operator
host, which is this Mac, as phonealerts.py assumes too): its queue (fleet/asks.py queue: checked,
fresh, not answered or put off) of asks made with ask_owner and of hard blocks. The rules (tiers,
the urgent guard, routine once and folded, urgent repeats and caps, the words) are in
fleet/attention.py, shared with the fleet, which applies the guard when an ask is recorded.

Here: the announcement state (~/.agentoperator/fleet/attention.json: per ask when it was said,
the line, and whether he opened or dismissed it; per agent when its last routine line was said)
and three routes for the page, which alone knows whether he is mid-conversation:

    GET  /api/attention?device=&here=   {on, items: [...], due: {urgent, routine}, now}
    POST /api/attention/say             {device, here, routine}: claim what is due and get the
                                        line; nothing due (or already said by another device):
                                        {line: ""}. Under a lock, so one line is said once.
    POST /api/attention/close           {id, how: dismissed|opened}: never said again

The page asks /say only in a gap: urgent right after the reply that is playing, routine only in a
real pause (voice/web/attention.js). The setting attentionVoice (global: on, urgent, off; default
on) is applied here too, so an old page or a second device never says what is turned off.
No sound, cue or push is added; urgent asks also raise one priority 2 alert at record time
(fleet.py _attention_alert), which is how a locked phone hears of it (a silent pop-up).
"""

from __future__ import annotations

import fcntl
import importlib.util
import json
import logging
import os
import sys
import threading
import time
from pathlib import Path

from fastapi import APIRouter, Request
from pydantic import BaseModel, Field

from . import phonealerts

log = logging.getLogger("fleetvoice.attention")

FLEET_SRC = Path(__file__).resolve().parents[3] / "fleet"
SETTING = "attentionVoice"
MODES = ("on", "urgent", "off")
_LOCK = threading.Lock()


def _load(name: str):
    """fleet/<name>.py (pure modules), loaded once as ao_fleet_<name>."""
    key = f"ao_fleet_{name}"
    if key not in sys.modules:
        spec = importlib.util.spec_from_file_location(key, FLEET_SRC / f"{name}.py")
        mod = importlib.util.module_from_spec(spec)
        sys.modules[key] = mod
        spec.loader.exec_module(mod)
    return sys.modules[key]


def fleet_dir() -> Path:
    return Path(os.environ.get("FLEETVOICE_FLEET_DIR") or Path.home() / ".agentoperator" / "fleet")


def _json(path: Path) -> dict:
    try:
        d = json.loads(path.read_text())
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def _config() -> dict:
    return _json(FLEET_SRC / "config.json")


def queue_rows(now: float) -> list:
    """The ask ledger's queue now ([] with no ledger, or one that cannot be read)."""
    asks = _load("asks")
    d = _json(fleet_dir() / "asks.json")
    try:
        return asks.queue(d, now, asks.cfg(_config().get("asks")))
    except Exception:  # noqa: BLE001  a ledger in an odd shape: nothing to announce
        log.exception("attention: ledger unreadable")
        return []


def mode(request: Request | None) -> str:
    """The setting attentionVoice: on (default), urgent (only urgent) or off."""
    try:
        from . import settings as settings_mod
        v = settings_mod._store(request).value(SETTING) if request is not None else "on"
    except Exception:  # noqa: BLE001  no settings store (tests, an old config): the default
        v = "on"
    return v if v in MODES else "on"


def quiet_now(now: float) -> bool:
    return phonealerts.in_quiet_hours(time.localtime(now).tm_hour)


class Store:
    """attention.json, read and written under a file lock (the fleet reads it too)."""

    def __init__(self, path: Path | None = None):
        self.path = path

    def _path(self) -> Path:
        return self.path or fleet_dir() / "attention.json"

    def edit(self, mutate):
        p = self._path()
        p.parent.mkdir(parents=True, exist_ok=True)
        with _LOCK, open(p.with_suffix(".lock"), "w") as lf:
            fcntl.flock(lf, fcntl.LOCK_EX)
            d = _json(p)
            out = mutate(d)
            tmp = p.with_suffix(".tmp")
            tmp.write_text(json.dumps(d, indent=1) + "\n")
            os.replace(tmp, p)
            return out

    def read(self) -> dict:
        return _json(self._path())


def _public(it: dict) -> dict:
    return {k: it.get(k) for k in ("id", "sid", "agent", "machine", "tier", "headline", "why", "hard_block",
                                   "important", "status", "said", "next_at", "done")}


def listing(store: Store, now: float, setting: str = "on", here: str = "") -> dict:
    """What the page needs: every announced ask with its status, and whether anything is due."""
    at = _load("attention")
    c = at.cfg(_config().get("attention"))
    items = at.pending(queue_rows(now), store.read(), now, c, quiet_now(now))
    due = {"urgent": False, "routine": False}
    if setting != "off":
        for it in items:
            if it["sid"] and it["sid"] == here:
                continue
            if it["status"] == "due" and (it["tier"] == "urgent" or setting == "on"):
                due[it["tier"]] = True
    return {"on": setting, "items": [_public(i) for i in items], "due": due, "now": now}


def say(store: Store, now: float, setting: str = "on", routine: bool = False, here: str = "",
        device: str = "", ids: list | None = None) -> dict:
    """Claim what is due now and return its line ('' when nothing is). The state is written
    before the page speaks, so a second device (or a retry) never says it again. ids: only these
    may be said (the page's interrupt rule and the pills it shows, Dec 17); None: any."""
    at = _load("attention")
    c = at.cfg(_config().get("attention"))
    if setting == "off":
        return {"line": "", "items": []}
    rows = queue_rows(now)

    def mutate(d):
        at.prune(d, [r.get("id") for r in rows], now, c)
        return at.take(rows, d, now, c, quiet_now(now), routine_ok=routine and setting == "on",
                       urgent_ok=True, here=here, only=None if ids is None else set(ids))

    out = store.edit(mutate)
    said = [_public(i) for i in out["items"]]
    if out["line"]:
        log.info("attention said: %s", json.dumps({"device": device[:40], "ids": [i["id"] for i in said],
                                                  "tiers": [i["tier"] for i in said]}))
    return {"line": out["line"], "items": said,
            "folded": [i["id"] for i in out["folded"]], "opened": [i["id"] for i in out["opened"]]}


def close(store: Store, rid: str, how: str, now: float) -> bool:
    at = _load("attention")
    return bool(store.edit(lambda d: at.close(d, rid, how, now)))


router = APIRouter()


def _store(request: Request) -> Store:
    s = getattr(request.app.state, "attention", None)
    if s is None:
        s = request.app.state.attention = Store()
    return s


@router.get("/api/attention")
async def get_attention(request: Request, here: str = "", device: str = ""):
    return listing(_store(request), time.time(), mode(request), here[:80])


class SayReq(BaseModel):
    device: str = Field(default="", max_length=80)
    here: str = Field(default="", max_length=80)
    routine: bool = False
    ids: list[str] | None = Field(default=None, max_length=50)


@router.post("/api/attention/say")
async def post_say(request: Request, body: SayReq):
    return say(_store(request), time.time(), mode(request), body.routine, body.here, body.device, body.ids)


class CloseReq(BaseModel):
    id: str = Field(max_length=40)
    how: str = Field(default="dismissed", max_length=20)


@router.post("/api/attention/close")
async def post_close(request: Request, body: CloseReq):
    ok = close(_store(request), body.id, body.how, time.time())
    return {"ok": ok}
