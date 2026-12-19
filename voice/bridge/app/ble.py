"""Bluetooth lab: agents drive the iPhone app's Bluetooth diagnostics through the bridge.

The bridge cannot call the phone. The iPhone app's page (voice/web/blelab.js) holds a long-poll
(GET /api/ble/next) whenever it is open in front; an agent's command (POST /api/ble/cmd, from the
fleet MCP tools ble_*) is queued for the phone the owner is using, handed to that poll at once, run
by the native module (voice/ios/native/App/App/BLELab.swift) and its result posted back
(POST /api/ble/result/{id}). The command waits for the result with a timeout. Results and the
phone's event log are also kept here (bounded) so agents can read them later; the log is also
on disk (config/ble-log.jsonl, rotated) so a bridge restart during a hardware test keeps it.

Why a long-poll and not the session stream: the stream is per session and fans out to every
page on every device; a command must reach exactly one phone, and also when no session is open.

Safety (the native module enforces the same rules again, whatever the bridge says):
  - read-only by default: writes only to devices on the allow list, config/ble-devices.json
    (0600, entries {name, identifier | name_pattern, added, note}). It grows only when the owner
    taps Allow in the on-phone dialog that ble_allow opens (or by his own hand edit).
  - medical, lock, car, payment and security-key devices: never connected or written
    (advertised service UUIDs and name patterns below, same lists as BLELabCore.swift)
  - rate limits, a timeout on every command, and an agent session ends after 10 minutes idle
  - the owner's Stop on the phone: every command refused until he turns agents back on there,
    or an agent passes his own words asking for it (fleet ble_resume, checked by the fleet's
    owner-quote check; resume() here hands the phone's page one "resume", which only clears the
    stop: his Stop and switch still work and still win afterwards)
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import secrets
import time
from collections import deque
from pathlib import Path
from typing import Callable

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from . import site

log = logging.getLogger("fleetvoice.ble")

# BEGIN BLOCKLIST (same as voice/ios/native/App/App/BLELabCore.swift; tests/test_ble.py compares them)
BLOCKED_SERVICES = {
    "1808": "glucose meter",
    "1809": "health thermometer",
    "180D": "heart rate monitor",
    "1810": "blood pressure monitor",
    "181D": "weight scale",
    "181F": "continuous glucose monitor",
    "1822": "pulse oximeter",
    "183A": "insulin pump",
    "1840": "health sensor",
    "FDF0": "hearing aid",
    "FEBC": "glucose monitor (Dexcom)",
    "FFF5": "car digital key",
    "00000211-B2D1-43F0-9B88-960CEBF8B91E": "car (Tesla)",
    "FFFD": "security key (FIDO)",
    "FFF9": "security key (FIDO)",
    "FE24": "door lock (August, Yale)",
    "A92EE100-5501-11E4-916C-0800200C9A66": "door lock (Nuki)",
    "A92EE200-5501-11E4-916C-0800200C9A66": "door lock (Nuki)",
}
BLOCKED_NAMES = [
    (r"glucose|dexcom|freestyle|libre|omnipod|insulin|medtronic|minimed|tandem|t:slim|eversense|guardian|\bcgm\b", "medical device"),
    (r"oximeter|\bspo2\b|blood ?pressure|omron|accu-?chek|contour ?next|one ?touch|pacemaker|inhaler|hearing aid|phonak|oticon", "medical device"),
    (r"\blocks?\b|smart ?lock|deadbolt|nuki|august|\byale\b|schlage|kwikset|ultraloq|lockly|level lock|igloohome|master ?lock", "lock"),
    (r"tesla|\bcar\b|vehicle|digital ?key|\bbmw\b|mercedes|porsche|\baudi\b|volkswagen|toyota|lexus|\bford\b|rivian|polestar|hyundai|\bkia\b|\bobd", "car"),
    (r"^S[0-9a-f]{16}[CDRP]$", "car (Tesla)"),
    (r"\bpay\b|payment|card ?reader|square|sumup|zettle|verifone|ingenico|\bpax\b|clover|\bpos\b|ledger|trezor|wallet", "payment device"),
    (r"fido|yubikey|security key|titan key", "security key"),
]
# END BLOCKLIST
_NAME_RES = [(re.compile(p, re.I), r) for p, r in BLOCKED_NAMES]

OPS = {"scan", "connect", "disconnect", "services", "read", "write", "subscribe", "unsubscribe",
       "allow", "end_session"}
NEEDS_DEVICE = {"connect", "services", "read", "write", "subscribe", "unsubscribe"}
IDLE_LIMIT = 600            # an agent session ends after 10 minutes without a command
PRESENT_S = 45              # a phone counts as connected if heard from this recently (or polling)
MAX_WRITE = 512
LIMITS = {"all": (60, 60), "write": (20, 60), "scan": (10, 60), "allow": (3, 600)}
TIMEOUTS = {"connect": 35, "allow": 75, "default": 20}
LOG_FILE = "ble-log.jsonl"   # the phone's log on disk, so a bridge restart mid-test keeps it
LOG_KEEP = 2000              # entries kept (memory, and what a restart loads back)
LOG_MAX_BYTES = 2_000_000    # past this the file rotates to ble-log.jsonl.1 (one older file kept)
LOG_LINE_MAX = 16_000        # a bigger entry is stored without its payload (marked truncated)
def no_phone() -> str:
    return (f"No iPhone with the Bluetooth lab is connected. {site.owner_name('The owner')} needs Agent Operator "
            "open in front on his iPhone, on a build that has the Bluetooth lab (Settings shows "
            "'Bluetooth lab').")


def lab_away(label: str) -> str:
    return (f"The lab phone ({label}) is not reachable: its Agent Operator app is not open in front. Wake it: "
            "open Agent Operator on that phone and leave it in front (if it is mirrored on a Mac, open the app "
            "in iPhone Mirroring there), then try again. Commands never go to another phone while the lab "
            "phone is set (app setting bleLabDevice).")


def stopped() -> str:
    return (f"{site.owner_name('The owner')} stopped Bluetooth for agents on the phone. He turns it back on in the "
            "voice app: Settings > Phones and Macs > Bluetooth for agents, switch 'Agents may use Bluetooth'. Or, when he "
            "asks an agent in his own words, ble_resume(owner_quote) turns it back on; until then every "
            "command is refused.")


def norm_uuid(s: str) -> str:
    u = str(s or "").strip().upper()
    if u.startswith("0X"):
        u = u[2:]
    if len(u) == 36 and u.endswith("-0000-1000-8000-00805F9B34FB"):
        head = u[:8]
        u = head[4:] if head.startswith("0000") else head
    if len(u) == 8 and u.startswith("0000") and re.fullmatch(r"[0-9A-F]{8}", u):
        u = u[4:]
    return u


def valid_uuid(s: str) -> bool:
    u = norm_uuid(s)
    if len(u) in (4, 8):
        return bool(re.fullmatch(r"[0-9A-F]+", u))
    return bool(re.fullmatch(r"[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}", u))


def blocked_reason(name: str | None = None, services=()) -> str | None:
    for s in services or ():
        r = BLOCKED_SERVICES.get(norm_uuid(s))
        if r:
            return r
    if name:
        for rx, reason in _NAME_RES:
            if rx.search(name):
                return reason
    return None


def parse_hex(s: str) -> bytes | None:
    t = str(s or "").lower().replace("0x", "")
    t = re.sub(r"[\s:\-_,]", "", t)
    if len(t) % 2 or not re.fullmatch(r"[0-9a-f]*", t):
        return None
    return bytes.fromhex(t)


def glob_match(pattern: str, s: str) -> bool:
    rx = "^" + "".join(".*" if c == "*" else "." if c == "?" else re.escape(c) for c in pattern) + "$"
    return bool(re.match(rx, s or "", re.I | re.S))


def pattern_ok(p: str) -> bool:
    return len(p.replace("*", "").replace("?", "").strip()) >= 3


class Limiter:
    def __init__(self, n: int, per: float, now: Callable[[], float]):
        self.n, self.per, self.now, self.hits = n, per, now, deque()

    def take(self) -> bool:
        t = self.now()
        while self.hits and t - self.hits[0] >= self.per:
            self.hits.popleft()
        if len(self.hits) >= self.n:
            return False
        self.hits.append(t)
        return True


class AllowList:
    """config/ble-devices.json: {"devices": [{name, identifier | name_pattern, added, note, agent}]}.
    Read on every check, so a hand edit applies at once; written 0600."""

    def __init__(self, path: Path):
        self.path = Path(path)

    def entries(self) -> list[dict]:
        try:
            d = json.loads(self.path.read_text())
        except (OSError, ValueError):
            return []
        items = d.get("devices", []) if isinstance(d, dict) else d
        return [e for e in items if isinstance(e, dict)] if isinstance(items, list) else []

    def allowed(self, ident: str, name: str | None) -> dict | None:
        for e in self.entries():
            i = str(e.get("identifier") or "")
            if i and ident and i.lower() == ident.lower():
                return e
            p = str(e.get("name_pattern") or "")
            if p and name and pattern_ok(p) and glob_match(p, name):
                return e
        return None

    def _write(self, items: list[dict]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump({"devices": items}, f, indent=2)
        os.chmod(tmp, 0o600)
        os.replace(tmp, self.path)

    def add(self, entry: dict) -> dict:
        items = [e for e in self.entries()
                 if not ((entry.get("identifier") and e.get("identifier") == entry.get("identifier"))
                         or (entry.get("name_pattern") and e.get("name_pattern") == entry.get("name_pattern")))]
        items.append(entry)
        self._write(items)
        return entry

    def remove(self, key: str) -> bool:
        items = self.entries()
        keep = [e for e in items if str(e.get("identifier") or "").lower() != key.lower() and e.get("name_pattern") != key]
        if len(keep) == len(items):
            return False
        self._write(keep)
        return True


class BleFail(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message

    def body(self) -> dict:
        return {"ok": False, "code": self.code, "message": self.message}


class BleHub:
    def __init__(self, config_dir: Path, active_device: Callable[[], dict] = lambda: {},
                 now: Callable[[], float] = time.time, log_path: Path | None = None,
                 lab_device: Callable[[], str] = lambda: ""):
        self.allow = AllowList(Path(config_dir) / "ble-devices.json")
        self.active_device = active_device
        # The pinned lab phone (app setting bleLabDevice, a device id or name): when set, every
        # command goes to it only, never to the phone the owner is using (his own phone).
        self.lab_device = lab_device
        self.now = now
        self.phones: dict[str, dict] = {}       # device id -> {name, seen, status, polls}
        self.queues: dict[str, list] = {}
        self.wakers: dict[str, asyncio.Event] = {}
        self.pending: dict[str, dict] = {}      # command id -> {device, op, future, delivered}
        self.events = deque(maxlen=LOG_KEEP)    # the phone's log, as uploaded by its page
        self._event_keys = deque(maxlen=LOG_KEEP * 2)
        self.log_path = Path(log_path) if log_path else Path(config_dir) / LOG_FILE
        self.log_max_bytes = LOG_MAX_BYTES
        self._log_warned = False
        self._torn = False
        self._load_log()
        self.recent = deque(maxlen=100)         # finished commands
        self.known: dict[str, dict] = {}        # device id -> {name, services, blocked, rssi, t}
        self.session = {"agent": None, "last": 0.0, "phone": None}
        self.limits = {k: Limiter(n, per, now) for k, (n, per) in LIMITS.items()}

    # -- phones ----------------------------------------------------------------------

    def _phone(self, device: str, name: str = "") -> dict:
        p = self.phones.setdefault(device, {"name": name or "iPhone", "seen": 0.0, "status": {}, "polls": 0})
        if name:
            p["name"] = name[:40]
        p["seen"] = self.now()
        return p

    def present(self, device: str) -> bool:
        p = self.phones.get(device)
        return bool(p) and (p["polls"] > 0 or self.now() - p["seen"] < PRESENT_S)

    def resolve(self, ref: str) -> str | None:
        """A device id (or a unique start of one, 8+ characters) or a phone name, to a device id."""
        ref = str(ref or "").strip()
        if not ref:
            return None
        if ref in self.phones:
            return ref
        hit = [d for d in self.phones if len(ref) >= 8 and d.startswith(ref)]
        if not hit:
            hit = [d for d, p in self.phones.items() if str(p.get("name") or "").casefold() == ref.casefold()]
        if len(hit) == 1:
            return hit[0]
        return _dev(ref) if re.fullmatch(r"dev-[A-Za-z0-9_.-]{1,60}", ref) and not hit else None

    def lab(self) -> dict | None:
        """{setting, device, label} for the pinned lab phone, or None when bleLabDevice is not set."""
        try:
            raw = str(self.lab_device() or "").strip()
        except Exception:  # noqa: BLE001  an unreadable setting: as if not set, never another phone by mistake
            raw = ""
        if not raw:
            return None
        dev = self.resolve(raw)
        return {"setting": raw, "device": dev, "label": raw if not raw.startswith("dev-") else raw[:12]}

    def route(self, device: str = "") -> str:
        """The phone a command goes to, or BleFail. A device given per call wins; else the lab
        phone when set (no fallback to any other phone); else target(). Never changes which device
        speaks his replies (that is the active device, which only his taps set)."""
        if str(device or "").strip():
            dev = self.resolve(device)
            if not dev:
                raise BleFail(404, "unknown_phone", f"No phone '{device}' has the Bluetooth lab. ble_status lists them.")
            if not self.present(dev):
                raise BleFail(503, "phone_away", lab_away(str(device).strip()))
            return dev
        lab = self.lab()
        if lab:
            if not lab["device"]:
                raise BleFail(503, "lab_unknown", f"The lab phone '{lab['setting']}' (bleLabDevice) has not been "
                              "heard yet. " + lab_away(lab["label"]))
            if not self.present(lab["device"]):
                raise BleFail(503, "lab_away", lab_away(lab["label"]))
            return lab["device"]
        dev = self.target()
        if not dev:
            raise BleFail(503, "no_phone", no_phone())
        return dev

    def target(self) -> str | None:
        """The phone the owner is using (the active device) if it has the lab, else the one heard most recently."""
        act = (self.active_device() or {}).get("id")
        if act and self.present(act):
            return act
        live = [d for d in self.phones if self.present(d)]
        return max(live, key=lambda d: self.phones[d]["seen"]) if live else None

    def hello(self, device: str, name: str, status: dict | None) -> dict:
        p = self._phone(device, name)
        if isinstance(status, dict):
            p["status"] = status
        return {"end_session": self._idle_check(), "stopped": bool(p["status"].get("stopped"))}

    def _idle_check(self) -> bool:
        """True (once) when an agent session ran out of time; the phone ends it on its side too."""
        s = self.session
        if s["agent"] and self.now() - s["last"] >= IDLE_LIMIT:
            log.info("ble session of %s ended: idle", s["agent"])
            if s["phone"]:
                self._queue(s["phone"], {"id": secrets.token_hex(16), "op": "end_session", "args": {},
                                         "agent": s["agent"]})
            self.session = {"agent": None, "last": 0.0, "phone": None}
            return True
        return False

    def _queue(self, device: str, cmd: dict) -> None:
        self.queues.setdefault(device, []).append(cmd)
        self.wakers.setdefault(device, asyncio.Event()).set()

    async def next(self, device: str, name: str = "", wait: float = 25) -> list[dict]:
        p = self._phone(device, name)
        self._idle_check()
        q = self.queues.setdefault(device, [])
        if not q and wait > 0:
            ev = self.wakers.setdefault(device, asyncio.Event())
            ev.clear()
            p["polls"] += 1
            try:
                await asyncio.wait_for(ev.wait(), min(wait, 30))
            except asyncio.TimeoutError:
                pass
            finally:
                p["polls"] = max(0, p["polls"] - 1)
                p["seen"] = self.now()
        out, self.queues[device] = self.queues.get(device, []), []
        for c in out:
            if c["id"] in self.pending:
                self.pending[c["id"]]["delivered"] = True
        return out

    # -- commands --------------------------------------------------------------------

    def _known_name(self, ident: str) -> str | None:
        return (self.known.get(ident) or {}).get("name")

    def check(self, op: str, args: dict, agent: str) -> dict:
        """Validates a command and applies the safety rules. Returns clean args or raises BleFail."""
        if op not in OPS:
            raise BleFail(400, "bad_args", f"Unknown operation '{op}'. One of: {', '.join(sorted(OPS))}.")
        if not agent.strip():
            raise BleFail(400, "bad_args", "Identify yourself: pass your session id or persona name as sender.")
        a = {k: v for k, v in (args or {}).items() if v is not None and v != ""}
        ident = str(a.get("id") or "")
        if ident and not re.fullmatch(r"[A-Za-z0-9-]{1,64}", ident):
            raise BleFail(400, "bad_args", "id must be the device id from a scan.")
        if op in NEEDS_DEVICE and not ident:
            raise BleFail(400, "bad_args", "Give id: the device id from ble_scan.")
        for k in ("char", "service"):
            if k in a and not valid_uuid(a[k]):
                raise BleFail(400, "bad_args", f"{k} is not a Bluetooth UUID: {a[k]}")
        if op in ("read", "write", "subscribe", "unsubscribe") and "char" not in a:
            raise BleFail(400, "bad_args", "Give char: a characteristic UUID from ble_services.")
        if op == "scan":
            svcs = a.get("services") or []
            if isinstance(svcs, str):
                svcs = [s for s in re.split(r"[,\s]+", svcs) if s]
            bad = [s for s in svcs if not valid_uuid(s)]
            if bad:
                raise BleFail(400, "bad_args", f"Not a Bluetooth UUID: {bad[0]}")
            a["services"] = [norm_uuid(s) for s in svcs]
            a["seconds"] = max(1.0, min(30.0, float(a.get("seconds") or 5)))
        if ident and op in NEEDS_DEVICE | {"allow"}:
            k = self.known.get(ident) or {}
            reason = k.get("blocked") or blocked_reason(k.get("name"), k.get("services") or ())
            if reason:
                raise BleFail(403, "blocked", f"Refused: looks like a {reason}. Agents never connect to or write to it.")
        if op == "write":
            data = parse_hex(a.get("hex", ""))
            if not data:
                raise BleFail(400, "bad_args", 'Give hex: the bytes to write, like "01" or "0a ff".')
            if len(data) > MAX_WRITE:
                raise BleFail(400, "bad_args", f"At most {MAX_WRITE} bytes.")
            a["hex"] = data.hex()
            if not self.allow.allowed(ident, self._known_name(ident)):
                raise BleFail(403, "not_allowed", "Writes are off for this device (read-only by default). "
                              f"Ask {site.owner_name()} with ble_allow; he confirms on the phone.")
        if op == "allow":
            name = str(a.get("name") or "").strip()[:40]
            pat = str(a.get("namePattern") or "")
            if not name or not (ident or pat):
                raise BleFail(400, "bad_args", "Give name, and id (from a scan) or name_pattern.")
            if pat and not pattern_ok(pat):
                raise BleFail(400, "bad_args", "name_pattern must name the device (3 or more letters besides * and ?).")
            reason = blocked_reason(name) or (blocked_reason(pat.replace("*", "")) if pat else None)
            if reason:
                raise BleFail(403, "blocked", f"Refused: the name looks like a {reason}.")
            a["name"] = name
        return a

    def _rate(self, op: str) -> None:
        if not self.limits["all"].take():
            raise BleFail(429, "rate_limited", "Too many Bluetooth commands; wait a minute.")
        for k in ("write", "scan", "allow"):
            if op == k and not self.limits[k].take():
                raise BleFail(429, "rate_limited", f"Too many {k} commands; wait a minute.")

    def _timeout(self, op: str, args: dict) -> float:
        if op == "scan":
            return float(args.get("seconds", 5)) + 15
        return TIMEOUTS.get(op, TIMEOUTS["default"])

    async def command(self, op: str, args: dict, agent: str, device: str = "") -> dict:
        """Runs one command on the phone (route()) and returns {ok, data} or raises BleFail."""
        a = self.check(op, args, agent)
        dev = self.route(device)
        if self.phones[dev]["status"].get("stopped"):
            raise BleFail(423, "stopped", stopped())
        self._rate(op)
        self._idle_check()
        self.session = {"agent": agent[:40], "last": self.now(), "phone": dev}
        cid = secrets.token_hex(16)
        fut = asyncio.get_running_loop().create_future()
        self.pending[cid] = {"device": dev, "op": op, "future": fut, "delivered": False, "t": self.now()}
        self._queue(dev, {"id": cid, "op": op, "args": a, "agent": agent[:40]})
        timeout = self._timeout(op, a)
        started = self.now()
        try:
            res = await asyncio.wait_for(fut, timeout)
        except asyncio.TimeoutError:
            delivered = self.pending.get(cid, {}).get("delivered")
            self.queues[dev] = [c for c in self.queues.get(dev, []) if c["id"] != cid]
            self._finish(cid, op, agent, False, "timeout", started)
            raise BleFail(504, "timeout", (f"The phone took the command but did not answer in {int(timeout)} s."
                                           if delivered else
                                           f"The phone did not pick the command up in {int(timeout)} s "
                                           "(app in the background or the phone locked?)."))
        finally:
            self.pending.pop(cid, None)
        self.session["last"] = self.now()
        self._learn(op, a, res, agent)
        self._finish(cid, op, agent, bool(res.get("ok")), res.get("code"), started)
        if not res.get("ok"):
            code = str(res.get("code") or "failed")
            status = {"blocked": 403, "not_allowed": 403, "stopped": 423, "rate_limited": 429,
                      "timeout": 504, "bad_args": 400, "denied": 403, "no_answer": 408}.get(code, 409)
            raise BleFail(status, code, str(res.get("message") or "failed")[:500])
        return {"ok": True, "data": res.get("data") or {}}

    async def resume(self, agent: str, quote: str, timeout: float = 20, device: str = "") -> dict:
        """Clears the owner's Stop on the phone, on his own words (the fleet's ble_resume checked them
        before calling). The only command that reaches a stopped phone; it does nothing else."""
        agent = str(agent or "").strip()
        if not agent:
            raise BleFail(400, "bad_args", "Identify yourself: pass sender (your session id or persona name).")
        dev = self.route(device)
        if not self.phones[dev]["status"].get("stopped"):
            return {"ok": True, "data": {"stopped": False, "already": True}}
        if not self.limits["allow"].take():
            raise BleFail(429, "rate_limited", "Too many resume requests; wait a few minutes.")
        log.info("ble resume asked by %s, owner's words: %s", agent[:40], str(quote or "")[:200])
        cid = secrets.token_hex(16)
        fut = asyncio.get_running_loop().create_future()
        self.pending[cid] = {"device": dev, "op": "resume", "future": fut, "delivered": False, "t": self.now()}
        self._queue(dev, {"id": cid, "op": "resume", "args": {"quote": str(quote or "")[:200]}, "agent": agent[:40]})
        started = self.now()
        try:
            res = await asyncio.wait_for(fut, timeout)
        except asyncio.TimeoutError:
            delivered = self.pending.get(cid, {}).get("delivered")
            self.queues[dev] = [c for c in self.queues.get(dev, []) if c["id"] != cid]
            self._finish(cid, "resume", agent, False, "timeout", started)
            raise BleFail(504, "timeout", ("The phone took the resume but did not answer." if delivered else
                                           "The phone did not pick the resume up (the voice app must be open "
                                           "in front, on a page loaded since this update)."))
        finally:
            self.pending.pop(cid, None)
        self._finish(cid, "resume", agent, bool(res.get("ok")), res.get("code"), started)
        if not res.get("ok"):
            raise BleFail(409, str(res.get("code") or "failed")[:40], str(res.get("message") or "failed")[:500])
        data = res.get("data") or {}
        if isinstance(data.get("status"), dict):
            self.phones[dev]["status"] = data["status"]
        return {"ok": True, "data": {"stopped": bool(self.phones[dev]["status"].get("stopped"))}}

    def _finish(self, cid, op, agent, ok, code, started) -> None:
        self.recent.append({"id": cid[:8], "op": op, "agent": agent[:40], "ok": ok, "code": code or "",
                            "ms": int((self.now() - started) * 1000), "t": int(self.now())})

    def result(self, cid: str, device: str, body: dict) -> bool:
        p = self.pending.get(cid)
        if not p or p["device"] != device or p["future"].done():
            return False
        p["future"].set_result(body if isinstance(body, dict) else {"ok": False, "message": "bad result"})
        return True

    def _learn(self, op: str, args: dict, res: dict, agent: str) -> None:
        """Keeps what results teach: devices seen (for the blocked check) and allow-list additions."""
        data = res.get("data") or {}
        if op == "scan" and res.get("ok"):
            for d in list(data.get("devices") or []) + list(data.get("connectedToIPhone") or []):
                if isinstance(d, dict) and d.get("id"):
                    k = self.known.setdefault(str(d["id"]), {})
                    k.update({"name": d.get("name") or k.get("name"), "rssi": d.get("rssi"), "t": int(self.now())})
                    if d.get("services"):
                        k["services"] = d["services"]
                    reason = d.get("blocked") or blocked_reason(k.get("name"), k.get("services") or ())
                    if reason:
                        k["blocked"] = reason
            if len(self.known) > 500:
                for i in sorted(self.known, key=lambda i: self.known[i].get("t", 0))[:len(self.known) - 500]:
                    self.known.pop(i, None)
        ident = str(args.get("id") or "")
        if ident and res.get("code") == "blocked":
            self.known.setdefault(ident, {})["blocked"] = str(res.get("message") or "blocked")[:80]
        if op == "allow" and res.get("ok"):
            e = data.get("entry") or {}
            entry = {"name": str(e.get("name") or args.get("name"))[:40],
                     "added": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                     "note": str(e.get("note") or args.get("note") or "")[:200],
                     "agent": agent[:40], "confirmed": "on the phone"}
            if e.get("identifier") or args.get("id"):
                entry["identifier"] = str(e.get("identifier") or args.get("id"))
            if e.get("namePattern") or args.get("namePattern"):
                entry["name_pattern"] = str(e.get("namePattern") or args.get("namePattern"))
            self.allow.add(entry)
            log.info("ble allow list: added %s (by %s, confirmed on the phone)", entry["name"], agent)

    # -- log and status --------------------------------------------------------------

    def add_events(self, device: str, entries: list) -> int:
        added = []
        for e in entries[-1000:]:
            if not isinstance(e, dict):
                continue
            key = (device, e.get("seq"), e.get("t"))
            if key in self._event_keys:
                continue
            self._event_keys.append(key)
            rec = {**e, "device": device}
            self.events.append(rec)
            added.append(rec)
        self._persist(added)
        return len(added)

    # The log on disk: one JSON line per entry, appended as the page uploads, rotated at
    # log_max_bytes to <name>.1 (one older file kept). The last LOG_KEEP entries of both are
    # loaded back at start with their dedupe keys, so `since` and the page's catch-up upload
    # (it resends its native ring buffer) behave the same after a bridge restart.

    def _rotated(self) -> Path:
        return self.log_path.with_name(self.log_path.name + ".1")

    def _load_log(self) -> None:
        for path in (self._rotated(), self.log_path):
            try:
                text = path.read_text(errors="replace")
            except OSError:
                continue
            if path == self.log_path and text and not text.endswith("\n"):
                self._torn = True  # the next append starts on a fresh line
            for line in text.splitlines()[-(LOG_KEEP + 1):]:  # +1: a torn last line
                try:
                    e = json.loads(line)
                except ValueError:
                    continue  # a line cut short by a crash mid-write
                if isinstance(e, dict):
                    self.events.append(e)
                    self._event_keys.append((e.get("device"), e.get("seq"), e.get("t")))

    def _persist(self, added: list[dict]) -> None:
        if not added:
            return
        out = []
        for e in added:
            line = json.dumps(e, separators=(",", ":"), default=str)
            if len(line) > LOG_LINE_MAX:
                keep = {k: e[k] for k in ("seq", "t", "kind", "id", "name", "op", "device") if k in e}
                line = json.dumps({**keep, "truncated": True}, separators=(",", ":"), default=str)
            out.append(line + "\n")
        try:
            self.log_path.parent.mkdir(parents=True, exist_ok=True)
            fd = os.open(self.log_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
            with os.fdopen(fd, "a") as f:
                f.write(("\n" if self._torn else "") + "".join(out))
                self._torn = False
                size = f.tell()
            if size > self.log_max_bytes:
                os.replace(self.log_path, self._rotated())
        except OSError as err:
            if not self._log_warned:
                self._log_warned = True
                log.warning("ble log not saved to %s: %s", self.log_path, err)

    def read_log(self, since_t: int = 0, limit: int = 200, ident: str = "") -> list[dict]:
        out = [e for e in self.events if int(e.get("t") or 0) > since_t and (not ident or e.get("id") == ident)]
        return out[-max(1, min(limit, 2000)):]

    def status(self) -> dict:
        self._idle_check()
        lab = self.lab()
        try:
            dev, why = self.route(), None
        except BleFail as e:
            dev, why = None, e.message
        s = self.session
        keep = ("stopped", "authorization", "radio", "agentActive", "agent", "scanning", "connected")
        return {
            "phone": ({"device": dev, "name": self.phones[dev]["name"], **self.phones[dev]["status"]}
                      if dev else None),
            "lab_phone": ({"setting": lab["setting"], "device": lab["device"],
                           "connected": bool(lab["device"] and self.present(lab["device"])),
                           "note": "Every ble_ command goes to this phone only (app setting bleLabDevice)."}
                          if lab else None),
            "phones": [{"device": d, "name": p["name"], "present": self.present(d),
                        "last_seen_s": int(self.now() - p["seen"]),
                        "lab_phone": bool(lab and lab["device"] == d),
                        **{k: p["status"][k] for k in keep if k in p["status"]}}
                       for d, p in self.phones.items()],
            "message": why,
            "session": ({"agent": s["agent"], "idle_s": int(self.now() - s["last"]), "ends_after_idle_s": IDLE_LIMIT}
                        if s["agent"] else None),
            "allow": self.allow.entries(),
            "recent": list(self.recent)[-10:],
            "log_entries": len(self.events),
            "limits_per_minute": {"all": LIMITS["all"][0], "write": LIMITS["write"][0], "scan": LIMITS["scan"][0]},
        }


# ---------------------------------------------------------------------------------------
router = APIRouter()


def _hub(request: Request) -> BleHub:
    return request.app.state.ble


def _dev(s: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]", "", str(s or ""))[:64]


class HelloReq(BaseModel):
    device: str = Field(min_length=1, max_length=64)
    name: str = Field(default="", max_length=40)
    status: dict | None = None


class CmdReq(BaseModel):
    op: str = Field(max_length=20)
    args: dict = {}
    agent: str = Field(default="", max_length=120)
    device: str = Field(default="", max_length=64)  # one call to this phone instead of the lab phone


class ResultReq(BaseModel):
    device: str = Field(min_length=1, max_length=64)
    ok: bool
    data: dict | None = None
    code: str = Field(default="", max_length=40)
    message: str = Field(default="", max_length=1000)


class LogReq(BaseModel):
    device: str = Field(min_length=1, max_length=64)
    entries: list = []


def _fail(e: BleFail) -> JSONResponse:
    return JSONResponse(status_code=e.status, content=e.body())


@router.post("/api/ble/hello")
async def ble_hello(req: HelloReq, request: Request):
    """The iPhone app's page: here I am, with the lab's status."""
    return _hub(request).hello(_dev(req.device), req.name, req.status)


@router.get("/api/ble/next")
async def ble_next(request: Request, device: str, name: str = "", wait: float = 25):
    """The page's long-poll: commands for this phone (returns at once when one arrives)."""
    cmds = await _hub(request).next(_dev(device), name[:40], wait)
    return JSONResponse({"commands": cmds}, headers={"Cache-Control": "no-store"})


@router.post("/api/ble/result/{cid}")
async def ble_result(cid: str, req: ResultReq, request: Request):
    body = {"ok": req.ok, "data": req.data or {}, "code": req.code, "message": req.message}
    if not _hub(request).result(cid, _dev(req.device), body):
        return JSONResponse(status_code=404, content={"detail": "no such command for this device"})
    return {"ok": True}


@router.post("/api/ble/log")
async def ble_log_post(req: LogReq, request: Request):
    return {"added": _hub(request).add_events(_dev(req.device), req.entries)}


@router.post("/api/ble/cmd")
async def ble_cmd(req: CmdReq, request: Request):
    """An agent's command (fleet MCP ble_* tools). Waits for the phone's answer."""
    try:
        return await _hub(request).command(req.op, req.args, req.agent, req.device)
    except BleFail as e:
        return _fail(e)


class ResumeReq(BaseModel):
    agent: str = Field(default="", max_length=120)
    quote: str = Field(default="", max_length=600)
    device: str = Field(default="", max_length=64)


@router.post("/api/ble/resume")
async def ble_resume(req: ResumeReq, request: Request):
    """Turn Bluetooth for agents back on after the owner's Stop (fleet ble_resume, on his checked words)."""
    try:
        return await _hub(request).resume(req.agent, req.quote, device=req.device)
    except BleFail as e:
        return _fail(e)


@router.get("/api/ble/status")
async def ble_status(request: Request):
    return JSONResponse(_hub(request).status(), headers={"Cache-Control": "no-store"})


@router.get("/api/ble/log")
async def ble_log_get(request: Request, since: int = 0, limit: int = 200, id: str = ""):
    """The phone's Bluetooth log as uploaded by its page; since is a time in ms."""
    return {"entries": _hub(request).read_log(since, limit, id)}


@router.get("/api/ble/allow")
async def ble_allow_list(request: Request):
    return {"devices": _hub(request).allow.entries()}


@router.delete("/api/ble/allow")
async def ble_allow_remove(request: Request, key: str):
    """The owner's Remove in the lab screen (taking a device off only ever reduces what agents can do)."""
    return {"removed": _hub(request).allow.remove(key[:80])}
