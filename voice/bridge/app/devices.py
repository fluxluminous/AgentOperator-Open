"""Paired devices: the app devices (phone, desktop app) allowed to answer fleet approvals.

A device is paired once: it asks (POST /api/devices/pair), and the request is itself a fleet
approval, answered by a click on the Mac's dialog or by an already-paired device. On Allow the
requesting device collects its token exactly once (GET /api/devices/pair/{id} with the claim
secret it got from its own request). The bridge keeps only sha256(token) in config/devices.json,
so the file never holds a usable token. Tokens travel only in the Authorization header
("Device <token>"), never in a URL, and are never logged.

Honest floor: a process running as the same user can still edit devices.json or this code.
A change to devices.json that did not come through pairing or revoking is reported to the owner
(on_tamper) the next time a token is checked.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import time
from pathlib import Path
from typing import Awaitable, Callable

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

log = logging.getLogger("fleetvoice.devices")

PAIR_TIMEOUT = 300          # seconds the owner has to answer a pairing request
PAIR_CLAIM_WINDOW = 600     # an approved pairing must be collected within this
MAX_PENDING_PAIRS = 2       # each one opens a dialog on the Mac: no flood


def _sha(s: str) -> str:
    return hashlib.sha256(s.encode()).hexdigest()


def clean_name(name: str) -> str:
    n = re.sub(r"[^\w .'()-]", "", str(name or ""), flags=re.UNICODE).strip()
    return (n or "device")[:40]


class DeviceStore:
    """config/devices.json: [{id, name, created, token_sha256}]. Only hashes on disk."""

    def __init__(self, path: Path, on_tamper: Callable[[str], None] | None = None):
        self.path = Path(path)
        self.on_tamper = on_tamper or (lambda msg: None)
        self.devices: list[dict] = []
        self._stamp = None  # (mtime_ns, size) of the file as we last wrote or read it
        self.last_seen: dict[str, float] = {}
        self._load()

    def _stat(self):
        try:
            st = self.path.stat()
            return (st.st_mtime_ns, st.st_size)
        except OSError:
            return None

    def _load(self) -> None:
        try:
            d = json.loads(self.path.read_text())
            self.devices = [x for x in d if isinstance(x, dict) and x.get("token_sha256")] \
                if isinstance(d, list) else []
        except FileNotFoundError:
            self.devices = []
        except (OSError, ValueError) as e:
            log.warning("ignoring unreadable %s: %s", self.path, e)
            self.devices = []
        self._stamp = self._stat()

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump(self.devices, f, indent=1)
        os.replace(tmp, self.path)
        self._stamp = self._stat()

    def _check_tamper(self) -> None:
        """devices.json changed behind our back (not by pairing or revoking): reload it and
        tell the owner, since a token hash added by hand would let that device answer."""
        if self._stat() == self._stamp:
            return
        before = {d.get("id") for d in self.devices}
        self._load()
        after = {d.get("id") for d in self.devices}
        msg = (f"Agent Operator: the paired devices file changed outside pairing "
               f"(added {sorted(after - before) or 'none'}, removed {sorted(before - after) or 'none'}). "
               f"If you did not do this, revoke unknown devices in Settings.")
        log.warning("devices.json changed outside the bridge")
        try:
            self.on_tamper(msg)
        except Exception:  # an alert failure must not break auth
            log.exception("tamper alert failed")

    def add(self, name: str) -> tuple[dict, str]:
        """A new device and its token. The token is returned once and never stored."""
        self._check_tamper()
        token = secrets.token_urlsafe(32)
        dev = {"id": secrets.token_hex(6), "name": clean_name(name), "created": time.time(),
               "token_sha256": _sha(token)}
        self.devices.append(dev)
        self._save()
        return self.public(dev), token

    def verify(self, token: str | None) -> dict | None:
        if not token:
            return None
        self._check_tamper()
        h = _sha(token)
        found = None
        for d in self.devices:  # compare every entry in constant time
            if hmac.compare_digest(str(d.get("token_sha256", "")), h):
                found = d
        if found:
            self.last_seen[found["id"]] = time.time()
            return self.public(found)
        return None

    def revoke(self, dev_id: str) -> bool:
        self._check_tamper()
        n = len(self.devices)
        self.devices = [d for d in self.devices if d.get("id") != dev_id]
        if len(self.devices) == n:
            return False
        self._save()
        return True

    def public(self, d: dict) -> dict:
        return {"id": d.get("id"), "name": d.get("name"), "created": d.get("created"),
                "last_seen": self.last_seen.get(d.get("id"))}

    def list(self) -> list[dict]:
        self._check_tamper()
        return [self.public(d) for d in self.devices]


def device_token(request: Request) -> str | None:
    h = request.headers.get("authorization") or ""
    if h[:7].lower() == "device ":
        return h[7:].strip() or None
    return None


def require_device(request: Request) -> dict | None:
    return request.app.state.devices.verify(device_token(request))


def _unpaired() -> JSONResponse:
    return JSONResponse(status_code=401, content={"detail": "this device is not paired"})


# Ask = async (kind, title, question, requested_by, timeout) -> {"outcome": ...}. In the bridge
# it runs fleet.py ask-approval, the same path every fleet approval takes (dialog on the Mac,
# the app, alert to the owner, approvals.jsonl).
Ask = Callable[[str, str, str, str, int], Awaitable[dict]]


class Pairing:
    """Pending pairing requests, in memory only."""

    def __init__(self, store: DeviceStore, ask: Ask, machine: str = "",
                 macs: Callable[[], list] | None = None,
                 on_cancel: Callable[[dict], object] | None = None):
        self.store = store
        self.ask = ask
        self.machine = machine  # this Mac, for the phone's wording
        self.macs = macs or (lambda: [machine] if machine else [])  # every Mac that shows the dialog
        self.on_cancel = on_cancel or (lambda rec: None)
        self.pending: dict[str, dict] = {}
        self.tasks: set[asyncio.Task] = set()

    def _sweep(self) -> None:
        now = time.monotonic()
        for pid in [p for p, r in self.pending.items() if now > r["drop_at"]]:
            del self.pending[pid]

    def start(self, name: str) -> dict:
        self._sweep()
        if sum(1 for r in self.pending.values() if r["state"] == "pending") >= MAX_PENDING_PAIRS:
            raise OverflowError("too many pairing requests waiting; answer or let them expire")
        pid, claim = secrets.token_hex(8), secrets.token_urlsafe(24)
        code = f"{secrets.randbelow(10000):04d}"
        name = clean_name(name)
        rec = {"id": pid, "name": name, "code": code, "claim_sha256": _sha(claim),
               "state": "pending", "detail": "", "drop_at": time.monotonic() + PAIR_TIMEOUT + PAIR_CLAIM_WINDOW}
        self.pending[pid] = rec
        t = asyncio.get_running_loop().create_task(self._run(rec))
        rec["task"] = t
        self.tasks.add(t)
        t.add_done_callback(self.tasks.discard)
        return {"pair_id": pid, "claim": claim, "code": code, "name": name, "expires_in": PAIR_TIMEOUT,
                "machine": self.machine, "macs": list(self.macs()), "first": not self.store.devices}

    def cancel(self, pid: str, claim: str | None) -> bool:
        """The device that asked gives up: the request ends everywhere (its dialogs close,
        its card goes) and can never be collected."""
        rec = self.pending.get(pid)
        if not rec or not claim or not hmac.compare_digest(rec["claim_sha256"], _sha(claim)):
            return False
        if rec["state"] == "pending":
            rec["state"] = "cancelled"
            t = rec.get("task")
            if t and not t.done():
                t.cancel()
            try:
                self.on_cancel(rec)
            except Exception:
                log.exception("pairing cancel hook failed")
        elif rec["state"] == "approved":
            rec["state"] = "cancelled"  # allowed but never collected: no token is issued
        rec["drop_at"] = time.monotonic() + 60
        return True

    async def _run(self, rec: dict) -> None:
        q = (f"Pair {rec['name']} with code {rec['code']}? Allow only if you just tapped Pair "
             f"on that device and it shows the same code. It will be able to answer approvals "
             f"and create agents.")
        try:
            res = await self.ask("pair_device", f"pair device {rec['name']}, code {rec['code']}",
                                 q, f"device:{rec['name']}", PAIR_TIMEOUT)
            outcome = res.get("outcome") if isinstance(res, dict) else None
        except Exception as e:  # never approve on a failure
            log.exception("pairing approval failed")
            outcome, res = "error", {"detail": str(e)[:200]}
        if rec["state"] != "pending":
            return  # cancelled by its own device while the question was open
        # Only an explicit Allow pairs; anything else (deny, no answer, error) does not.
        rec["state"] = "approved" if outcome == "allow" else (outcome if outcome in ("deny", "no_answer") else "error")
        rec["detail"] = str((res or {}).get("detail", ""))[:200]
        rec["drop_at"] = time.monotonic() + PAIR_CLAIM_WINDOW

    def status(self, pid: str, claim: str | None) -> dict | None:
        """The pairing's state for its own requester. The token is created and handed out
        here, once: the record then forgets it."""
        self._sweep()
        rec = self.pending.get(pid)
        if not rec or not claim or not hmac.compare_digest(rec["claim_sha256"], _sha(claim)):
            return None
        if rec["state"] == "approved":
            dev, token = self.store.add(rec["name"])
            rec["state"] = "paired"
            rec["device_id"] = dev["id"]
            log.info("paired device %s (%s)", dev["id"], dev["name"])
            return {"state": "paired", "token": token, "device": dev}
        out = {"state": rec["state"], "code": rec["code"]}
        if rec["state"] == "error":
            out["detail"] = rec["detail"]
        return out


router = APIRouter()


class PairReq(BaseModel):
    name: str = ""


@router.post("/api/devices/pair", status_code=202)
async def pair_start(req: PairReq, request: Request):
    """Ask to pair this device. Needs no token (it is how a device gets one); the answer
    comes from the Mac's dialog or an already-paired device."""
    try:
        return request.app.state.pairing.start(req.name)
    except OverflowError as e:
        return JSONResponse(status_code=429, content={"detail": str(e)})


@router.get("/api/devices/pair/{pid}")
async def pair_status(pid: str, request: Request):
    out = request.app.state.pairing.status(pid, request.headers.get("x-pair-claim"))
    if out is None:
        return JSONResponse(status_code=404, content={"detail": "no such pairing request"})
    return JSONResponse(out, headers={"Cache-Control": "no-store"})


@router.delete("/api/devices/pair/{pid}")
async def pair_cancel(pid: str, request: Request):
    if not request.app.state.pairing.cancel(pid, request.headers.get("x-pair-claim")):
        return JSONResponse(status_code=404, content={"detail": "no such pairing request"})
    return {"cancelled": pid}


@router.get("/api/devices")
async def devices_list(request: Request):
    me = require_device(request)
    if not me:
        return _unpaired()
    return {"devices": request.app.state.devices.list(), "self": me["id"]}


@router.delete("/api/devices/{dev_id}")
async def devices_revoke(dev_id: str, request: Request):
    me = require_device(request)
    if not me:
        return _unpaired()
    if not request.app.state.devices.revoke(dev_id):
        return JSONResponse(status_code=404, content={"detail": "no such device"})
    log.info("device %s revoked by %s", dev_id, me["id"])
    return {"revoked": dev_id}
