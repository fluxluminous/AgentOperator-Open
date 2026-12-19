"""Connect an iPhone from the Mac's own pages: the QR code card (no Terminal, no Tailscale).

The card (voice/web/linkpair.js) lives in the fleet dashboard (http://127.0.0.1:8878) and in the
web app's Settings on this Mac. It asks the link sidecar's own tool, `ao-link`, for a one-time
code and shows it as a QR code; the iPhone app scans it and is connected from then on.

  POST   /api/link/pair            open a pairing window: {code, expires, seconds}
  GET    /api/link/pair/status     {state: idle|waiting|paired|expired|closed, seconds?, device?}
  DELETE /api/link/pair            close our window early (Cancel)
  GET    /api/link/devices         {ready, devices: [{id, name, paired_at}]}
  DELETE /api/link/devices/{id}    remove an iPhone (ao-link revoke); its connection drops at once

`ao-link pair --no-qr --no-wait --payload-file <file>` writes the code to a 0600 file in a fresh
0700 temp folder; we read it, delete the folder and hand the code to the page once. The code is
never logged and the response is never cached. The sidecar keeps only a hash of the secret, the
code works once and for a few minutes.

Who may call these: only the owner sitting at this Mac. A request is refused when
  - it came through the link sidecar (it sets X-AO-Link-Device on everything it forwards),
  - it carries X-Forwarded-*, X-Real-IP, Forwarded or a Tailscale-* header (tailscale serve or
    any other proxy in front of the bridge),
  - the socket peer is not loopback,
  - Host is not 127.0.0.1, localhost or [::1] (DNS rebinding),
  - Origin is set and is not one of those (a web page elsewhere trying it, CSRF).
The 4-digit device pairing (devices.py) and every Tailscale route are untouched.

Paths: $AO_LINK_HOME (default ~/.agentoperator/link, as the sidecar) and $AO_LINK_BIN (default
~/.agentoperator/bin/ao-link, where voice/link/install.sh puts it, else
voice/link/target/release/ao-link in this checkout).
"""

from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import os
import re
import shutil
import tempfile
import time
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse

log = logging.getLogger("fleetvoice.linkpair")

BRIDGE_DIR = Path(__file__).resolve().parent.parent
PAYLOAD_PREFIX = "agentoperator://pair?"
ID_RE = re.compile(r"^[0-9a-f]{64}$")
LOCAL_HOST_RE = re.compile(r"^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$", re.I)
LOCAL_ORIGIN_RE = re.compile(r"^https?://(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$", re.I)
RUN_TIMEOUT = 20.0
# try_pair removes pairing.json a moment before it saves the new device: a missing window
# counts as "closed" only after this long without a new device.
CLOSED_GRACE = 2.0
NO_STORE = {"Cache-Control": "no-store"}


# ---------- who may call ----------

def refusal(request: Request) -> str | None:
    """Why this request may not use the pairing routes, or None when it may."""
    for name in request.headers.keys():
        n = name.lower()
        if n.startswith("x-ao-link-"):
            return "link"
        if n.startswith("x-forwarded-") or n in ("x-real-ip", "forwarded"):
            return "forwarded"
        if n.startswith("tailscale-"):
            return "tailscale"
    peer = request.client.host if request.client else ""
    try:
        if not ipaddress.ip_address(peer).is_loopback:
            return "peer"
    except ValueError:
        return "peer"
    if not LOCAL_HOST_RE.match(request.headers.get("host", "")):
        return "host"
    origin = request.headers.get("origin")
    if origin is not None and not LOCAL_ORIGIN_RE.match(origin):
        return "origin"
    return None


def owner_at_this_mac(request: Request) -> None:
    why = refusal(request)
    if why:
        log.warning("link pairing refused (%s) from %s", why, request.client.host if request.client else "?")
        raise HTTPException(status_code=403, detail="Open this on the Mac itself.")


# ---------- the sidecar's files ----------

def link_home() -> Path:
    return Path(os.environ.get("AO_LINK_HOME") or Path.home() / ".agentoperator" / "link")


def link_bin() -> Path | None:
    env = os.environ.get("AO_LINK_BIN")
    cands = [Path(env)] if env else [
        Path.home() / ".agentoperator" / "bin" / "ao-link",  # voice/link/install.sh
        BRIDGE_DIR.parent / "link" / "target" / "release" / "ao-link",  # a local cargo build
    ]
    for p in cands:
        if p.is_file() and os.access(p, os.X_OK):
            return p
    return None


def _read_json(p: Path):
    try:
        return json.loads(p.read_text())
    except (OSError, ValueError):
        return None


def sidecar_up(home: Path) -> bool:
    st = _read_json(home / "status.json")
    try:
        pid = int(st["pid"])
    except (TypeError, KeyError, ValueError):
        return False
    try:
        os.kill(pid, 0)
    except PermissionError:
        return True
    except (ProcessLookupError, OverflowError, OSError):
        return False
    return True


def devices(home: Path) -> list[dict]:
    d = _read_json(home / "devices.json") or {}
    out = []
    for x in d.get("devices", []) if isinstance(d, dict) else []:
        if isinstance(x, dict) and isinstance(x.get("id"), str):
            d = {"id": x["id"], "name": str(x.get("name") or "iPhone"), "paired_at": x.get("paired_at")}
            if x.get("review"):  # paired with a review code (ao-link review), works until `until`
                d["review"] = str(x["review"])
                d["until"] = x.get("until")
            out.append(d)
    return out


def ready() -> bool:
    return link_bin() is not None and sidecar_up(link_home())


async def _run(args: list[str], home: Path) -> tuple[int, str]:
    """Run ao-link; returns (exit code, stderr). stdout is dropped (it never holds the code,
    but nothing it says is needed here)."""
    binp = link_bin()
    if binp is None:
        return 127, "ao-link not found"
    p = await asyncio.create_subprocess_exec(
        str(binp), *args, env={**os.environ, "AO_LINK_HOME": str(home)},
        stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE)
    try:
        _, err = await asyncio.wait_for(p.communicate(), RUN_TIMEOUT)
    except asyncio.TimeoutError:
        p.kill()
        await p.wait()
        return 124, "timed out"
    return p.returncode or 0, (err or b"").decode(errors="replace").strip()[:300]


def _expires_of(code: str) -> int | None:
    try:
        return int(parse_qs(urlsplit(code).query)["exp"][0])
    except (KeyError, IndexError, ValueError):
        return None


class PairWatch:
    """The one pairing window this bridge opened (a new one replaces it, as in ao-link)."""

    def __init__(self, before: set[str], expires: int):
        self.before = before
        self.expires = expires
        self.missing_since: float | None = None

    def ours(self, home: Path) -> bool:
        p = _read_json(home / "pairing.json")
        return isinstance(p, dict) and p.get("expires") == self.expires

    def state(self, home: Path) -> dict:
        new = [d for d in devices(home) if d["id"] not in self.before]
        if new:
            return {"state": "paired", "device": {"id": new[-1]["id"], "name": new[-1]["name"]}}
        now = time.time()
        if now >= self.expires:
            return {"state": "expired"}
        if not self.ours(home):
            if self.missing_since is None:
                self.missing_since = now
            if now - self.missing_since >= CLOSED_GRACE:
                return {"state": "closed"}
        else:
            self.missing_since = None
        return {"state": "waiting", "seconds": max(0, int(self.expires - now))}


def _not_ready() -> JSONResponse:
    return JSONResponse(status_code=503, content={"error": "not_ready"}, headers=NO_STORE)


# ---------- routes ----------

router = APIRouter()


def _lock(request: Request) -> asyncio.Lock:
    lk = getattr(request.app.state, "link_pair_lock", None)
    if lk is None:
        lk = request.app.state.link_pair_lock = asyncio.Lock()
    return lk


@router.post("/api/link/pair")
async def pair_start(request: Request):
    owner_at_this_mac(request)
    home = link_home()
    if not ready():
        return _not_ready()
    async with _lock(request):
        before = {d["id"] for d in devices(home)}
        tmp = tempfile.mkdtemp(prefix="ao-link-pair-")  # 0700
        try:
            pf = Path(tmp) / "code"
            rc, err = await _run(["pair", "--no-qr", "--no-wait", "--payload-file", str(pf)], home)
            try:
                code = pf.read_text().strip()
            except OSError:
                code = ""
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
        expires = _expires_of(code) if code.startswith(PAYLOAD_PREFIX) else None
        if rc != 0 or expires is None:
            log.warning("ao-link pair failed (exit %s): %s", rc, err)
            return _not_ready()
        request.app.state.link_pair = PairWatch(before, expires)
        log.info("link pairing window open until %s", expires)
        return JSONResponse({"code": code, "expires": expires, "seconds": max(0, int(expires - time.time()))},
                            headers=NO_STORE)


@router.get("/api/link/pair/status")
async def pair_status(request: Request):
    owner_at_this_mac(request)
    w: PairWatch | None = getattr(request.app.state, "link_pair", None)
    if w is None:
        return JSONResponse({"state": "idle"}, headers=NO_STORE)
    return JSONResponse(w.state(link_home()), headers=NO_STORE)


@router.delete("/api/link/pair")
async def pair_cancel(request: Request):
    owner_at_this_mac(request)
    w: PairWatch | None = getattr(request.app.state, "link_pair", None)
    request.app.state.link_pair = None
    home = link_home()
    if w is not None and w.ours(home):
        try:
            (home / "pairing.json").unlink()
        except OSError:
            pass
    return JSONResponse({"ok": True}, headers=NO_STORE)


@router.get("/api/link/devices")
async def list_devices(request: Request):
    owner_at_this_mac(request)
    return JSONResponse({"ready": ready(), "devices": devices(link_home())}, headers=NO_STORE)


@router.delete("/api/link/devices/{device_id}")
async def remove_device(device_id: str, request: Request):
    owner_at_this_mac(request)
    home = link_home()
    if not ID_RE.match(device_id):
        raise HTTPException(status_code=400, detail="bad device id")
    if not any(d["id"] == device_id for d in devices(home)):
        raise HTTPException(status_code=404, detail="no such iPhone")
    if link_bin() is None:
        return _not_ready()
    rc, err = await _run(["revoke", device_id], home)
    if rc != 0:
        log.warning("ao-link revoke failed (exit %s): %s", rc, err)
        return _not_ready()
    log.info("link device %s removed", device_id[:10])
    return JSONResponse({"ok": True, "devices": devices(home)}, headers=NO_STORE)
