"""Apple push (APNs) sender for Push to Talk replies (pttpush.py), self-hosted, no service.

One job: post a `pushtotalk` push to one phone's ephemeral Push to Talk token, so iOS wakes
the app with the agent as the channel's speaker and the app plays the reply.

- Token auth: an APNs auth key (.p8, EC P-256) signs a short JWT (ES256, kid = key id,
  iss = team id, iat). The JWT is reused for 50 minutes (Apple: refresh no more than every
  20 and at least every 60 minutes) and made again at once when Apple says it expired.
- The key is read ONLY through the owner's secret helper: the command named by
  $AGENT_OPERATOR_SECRET_HELPER, run as `<helper> get apns-ptt-p8` (the key id from
  `apns-ptt-key-id` or config), which prints the stored value (for example from the
  Keychain). No helper set: the key reads as missing. Never from a
  file in the repo, never logged or printed, never put on a command line. Missing: the sender
  says "not configured" and sends nothing; the rest of the bridge behaves exactly as before.
- Request: POST https://api.push.apple.com/3/device/<token> (api.sandbox.push.apple.com for a
  development build, as the phone's aps-environment says) over HTTP/2 with apns-push-type
  pushtotalk, apns-topic <bundle id>.voip-ptt, apns-priority 10, apns-expiration 0.
- HTTP/2: the bridge's venv has httpx but not h2, so by default the system curl (built with
  nghttp2) carries it, with the whole request (bearer JWT included) passed as a curl config on
  stdin. If h2 is ever installed, httpx is used instead. No new dependency.
- At most one push per call is delivered: a retry happens only after Apple explicitly refused
  the first try (expired JWT, 500, 503) or the connection never opened. A timeout after the
  request went out is not retried (it may have arrived).
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import importlib.util
import json
import logging
import os
import re
import subprocess
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Awaitable, Callable

from . import procs

log = logging.getLogger("fleetvoice.apns")

PROD_HOST = "api.push.apple.com"
SANDBOX_HOST = "api.sandbox.push.apple.com"
KEY_NAME = "apns-ptt-p8"          # secret helper name of the .p8 key (its PEM text)
KEY_ID_NAME = "apns-ptt-key-id"   # secret helper name of the key's 10-character id
DEFAULT_TEAM = "ABCDE12345"       # the team id in the app's provisioning profile (public)
JWT_REUSE_S = 50 * 60
MISSING_RECHECK_S = 60            # "not configured" is asked again at most once a minute
REJECTED_RECHECK_S = 10 * 60      # a key Apple refused is tried again after 10 minutes
THROTTLE_S = 60                   # after a 429: nothing sent for a minute
TIMEOUT_S = 10.0

_ID = re.compile(r"^[A-Z0-9]{10}$")


def host_for(environment: str) -> str:
    """aps-environment "development" -> sandbox; anything else -> production."""
    return SANDBOX_HOST if str(environment).lower() in ("development", "sandbox") else PROD_HOST


# ---------------------------------------------------------------------------------------
# The key (through the secret helper)
# ---------------------------------------------------------------------------------------

class BadKey(ValueError):
    pass


def secret_helper_path() -> str | None:
    """The secret helper command ($AGENT_OPERATOR_SECRET_HELPER), if set and executable. Any
    program that prints the value stored under a name for `<helper> get <name>` works."""
    p = os.path.expanduser(os.environ.get("AGENT_OPERATOR_SECRET_HELPER") or "")
    return p if p and os.access(p, os.X_OK) else None


def run_secret_helper(name: str, timeout: float = 15.0) -> str | None:
    """The value stored under `name`, or None (missing, no helper, locked store).
    Only stdout is read; stderr (which never holds the value) is dropped; nothing is logged."""
    exe = secret_helper_path()
    if not exe:
        return None
    try:
        p = subprocess.run([exe, "get", name], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL, timeout=timeout, check=False)
    except (OSError, subprocess.SubprocessError):
        return None
    if p.returncode != 0:
        return None
    v = p.stdout.decode("utf-8", "replace").strip()
    return v or None


def normalize_pem(text: str) -> bytes:
    """The .p8 as PEM bytes. Accepts the file as downloaded, the same text with its line breaks
    lost (a one-line paste), or the bare base64 body."""
    s = (text or "").strip()
    s = re.sub(r"-----(BEGIN|END) [A-Z ]*PRIVATE KEY-----", "", s)
    body = re.sub(r"\s+", "", s)
    if not body or not re.fullmatch(r"[A-Za-z0-9+/=]+", body):
        raise BadKey("not a PEM key")
    try:
        base64.b64decode(body, validate=True)
    except (binascii.Error, ValueError):
        raise BadKey("not a PEM key") from None
    lines = [body[i:i + 64] for i in range(0, len(body), 64)]
    return ("-----BEGIN PRIVATE KEY-----\n" + "\n".join(lines) + "\n-----END PRIVATE KEY-----\n").encode()


def load_key(text: str):
    """An EC P-256 private key object from the .p8 text, or BadKey (the message never holds
    any of the key)."""
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    try:
        key = serialization.load_pem_private_key(normalize_pem(text), password=None)
    except BadKey:
        raise
    except Exception:  # noqa: BLE001 - cryptography's message is not shown either
        raise BadKey("the key could not be read") from None
    if not isinstance(key, ec.EllipticCurvePrivateKey) or key.curve.name != "secp256r1":
        raise BadKey("not an APNs key (EC P-256)")
    return key


@dataclass
class Creds:
    key: object = field(repr=False)
    key_id: str
    team_id: str


class KeySource:
    """Reads the key once and keeps it in memory. Missing or unreadable: (None, why), asked
    again at most once a minute, so a reply never waits on the Keychain twice in a row."""

    def __init__(self, config_path: Path | None = None, reader: Callable[[str], str | None] | None = None,
                 clock: Callable[[], float] = time.monotonic):
        self.config_path = Path(config_path) if config_path else None
        self.reader = reader
        self.clock = clock
        self._creds: Creds | None = None
        self._why = "not checked yet"
        self._next_check = 0.0

    def _config(self) -> dict:
        if not self.config_path:
            return {}
        try:
            d = json.loads(self.config_path.read_text())
            return d if isinstance(d, dict) else {}
        except (OSError, ValueError):
            return {}

    def load(self) -> tuple[Creds | None, str]:
        if self._creds is not None:
            return self._creds, "ok"
        now = self.clock()
        if now < self._next_check:
            return None, self._why
        self._next_check = now + MISSING_RECHECK_S
        cfg = self._config()
        read = self.reader or run_secret_helper  # looked up now, so a test can replace it
        text = read(str(cfg.get("key_name") or KEY_NAME))
        if not text:
            self._why = "not configured: no APNs key from the secret helper (" + str(cfg.get("key_name") or KEY_NAME) + ")"
            return None, self._why
        key_id = str(cfg.get("key_id") or read(str(cfg.get("key_id_name") or KEY_ID_NAME)) or "").strip().upper()
        team_id = str(cfg.get("team_id") or DEFAULT_TEAM).strip().upper()
        if not _ID.match(key_id):
            self._why = "not configured: no APNs key id (secret helper " + KEY_ID_NAME + " or config key_id)"
            return None, self._why
        if not _ID.match(team_id):
            self._why = "not configured: bad team id in config"
            return None, self._why
        try:
            key = load_key(text)
        except BadKey as e:
            self._why = f"bad key: {e}"
            return None, self._why
        self._creds = Creds(key=key, key_id=key_id, team_id=team_id)
        self._why = "ok"
        return self._creds, "ok"

    def rejected(self, why: str) -> None:
        """Apple refused the key (InvalidProviderToken): forget it, try again in 10 minutes."""
        self._creds = None
        self._why = f"bad key: Apple refused it ({why}); check the key id and team id"
        self._next_check = self.clock() + REJECTED_RECHECK_S

    def status(self) -> tuple[bool, str]:
        return self._creds is not None, self._why


def make_jwt(creds: Creds, now: float) -> str:
    import jwt  # PyJWT, in the bridge's venv
    return jwt.encode({"iss": creds.team_id, "iat": int(now)}, creds.key, algorithm="ES256",
                      headers={"kid": creds.key_id})


# ---------------------------------------------------------------------------------------
# HTTP/2 transports
# ---------------------------------------------------------------------------------------

@dataclass
class Response:
    status: int
    headers: dict
    body: bytes


class TransportError(Exception):
    """definite: the request never reached Apple (no connection, DNS, TLS): safe to retry."""

    def __init__(self, why: str, definite: bool):
        super().__init__(why)
        self.why = why
        self.definite = definite


Runner = Callable[[list, bytes, float], Awaitable[tuple[int, bytes]]]


async def _run(argv: list, stdin: bytes, timeout: float) -> tuple[int, bytes]:
    p = await asyncio.create_subprocess_exec(*argv, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                                             stderr=asyncio.subprocess.DEVNULL)
    try:
        out, _ = await procs.communicate(p, timeout, stdin)  # killed and reaped on a timeout or cancel
    except asyncio.TimeoutError:
        return 28, b""  # curl's own "timed out"
    return p.returncode or 0, out or b""


def _cfg_quote(s: str) -> str:
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n").replace("\r", "\\r").replace("\t", "\\t") + '"'


def curl_config(url: str, headers: dict, body: bytes, timeout: float) -> bytes:
    """The whole request as a curl config (read from stdin): nothing of it on the command line."""
    lines = ["http2", "silent", "show-error", 'proto = "=https"', 'request = "POST"', f"url = {_cfg_quote(url)}",
             f"max-time = {int(timeout)}", f"connect-timeout = {min(int(timeout), 5)}", 'dump-header = "-"']
    for k, v in headers.items():
        lines.append(f"header = {_cfg_quote(f'{k}: {v}')}")
    lines.append(f"data-binary = {_cfg_quote(body.decode())}")
    return ("\n".join(lines) + "\n").encode()


def parse_curl_output(out: bytes) -> Response:
    """`dump-header -` output: one or more header blocks, then the body."""
    rest = out
    status, headers = 0, {}
    while rest.startswith(b"HTTP/"):
        head, sep, rest = rest.partition(b"\r\n\r\n")
        if not sep:
            head, sep, rest = head.partition(b"\n\n")
        lines = head.decode("latin-1").splitlines()
        m = re.match(r"HTTP/[\d.]+\s+(\d{3})", lines[0] if lines else "")
        status = int(m.group(1)) if m else 0
        headers = {}
        for ln in lines[1:]:
            k, _, v = ln.partition(":")
            if k:
                headers[k.strip().lower()] = v.strip()
    if not status:
        raise TransportError("no HTTP status from curl", definite=False)
    return Response(status, headers, rest)


# curl exit codes where nothing reached Apple: 6 resolve, 7 connect, 35 TLS handshake.
_CURL_DEFINITE = {6, 7, 35}


class CurlTransport:
    name = "curl"

    def __init__(self, curl: str = "/usr/bin/curl", runner: Runner | None = None):
        self.curl = curl
        self.runner = runner

    async def post(self, url: str, headers: dict, body: bytes, timeout: float = TIMEOUT_S) -> Response:
        rc, out = await (self.runner or _run)([self.curl, "--config", "-"], curl_config(url, headers, body, timeout), timeout + 5)
        if rc != 0:
            raise TransportError(f"curl exit {rc}", definite=rc in _CURL_DEFINITE)
        return parse_curl_output(out)

    async def close(self) -> None:
        pass


class HttpxTransport:
    """httpx over HTTP/2 (needs the h2 package; used only when it is installed)."""
    name = "httpx-h2"

    def __init__(self, client=None):
        import httpx
        self._httpx = httpx
        self.client = client or httpx.AsyncClient(http2=True, timeout=TIMEOUT_S)

    async def post(self, url: str, headers: dict, body: bytes, timeout: float = TIMEOUT_S) -> Response:
        httpx = self._httpx
        try:
            r = await self.client.post(url, headers=headers, content=body, timeout=timeout)
        except (httpx.ConnectError, httpx.ConnectTimeout) as e:
            raise TransportError(type(e).__name__, definite=True) from None
        except httpx.HTTPError as e:
            raise TransportError(type(e).__name__, definite=False) from None
        return Response(r.status_code, {k.lower(): v for k, v in r.headers.items()}, r.content)

    async def close(self) -> None:
        await self.client.aclose()


def pick_transport():
    if importlib.util.find_spec("h2") is not None:
        try:
            return HttpxTransport()
        except Exception:  # noqa: BLE001
            pass
    if os.access("/usr/bin/curl", os.X_OK):
        return CurlTransport()
    return None


# ---------------------------------------------------------------------------------------
# The sender
# ---------------------------------------------------------------------------------------

@dataclass
class PushResult:
    ok: bool
    status: int = 0
    reason: str = ""
    apns_id: str = ""
    drop_token: bool = False  # the token is dead (Unregistered, BadDeviceToken, ...): forget it
    attempts: int = 0

    def view(self) -> dict:
        return {"ok": self.ok, "status": self.status, "reason": self.reason, "attempts": self.attempts,
                **({"drop_token": True} if self.drop_token else {})}


# Apple's reasons that mean this token will never work again for this topic.
_DEAD_TOKEN = {"Unregistered", "ExpiredToken", "BadDeviceToken", "DeviceTokenNotForTopic"}


def _reason(r: Response) -> str:
    try:
        return str(json.loads(r.body or b"{}").get("reason") or "")[:80]
    except ValueError:
        return ""


class ApnsSender:
    def __init__(self, keys: KeySource, transport=None, clock: Callable[[], float] = time.time,
                 sleep: Callable[[float], Awaitable] = asyncio.sleep):
        self.keys = keys
        self.transport = transport if transport is not None else pick_transport()
        self.clock = clock
        self.sleep = sleep
        self._jwt: tuple[str, float] | None = None  # (token, made at)
        self.throttled_until = 0.0

    async def status(self) -> dict:
        """Configured or not, and why (reads the Keychain at most once a minute; never the key)."""
        creds, why = await asyncio.to_thread(self.keys.load)
        ok = creds is not None
        if self.transport is None:
            ok, why = False, "no HTTP/2 client (needs /usr/bin/curl or the h2 package)"
        return {"configured": ok, "why": why, "transport": getattr(self.transport, "name", None)}

    def _bearer(self, creds: Creds, fresh: bool = False) -> str:
        now = self.clock()
        if fresh or self._jwt is None or now - self._jwt[1] >= JWT_REUSE_S:
            self._jwt = (make_jwt(creds, now), now)
        return self._jwt[0]

    async def send_ptt(self, token: str, environment: str, bundle_id: str, payload: dict) -> PushResult:
        """One pushtotalk push to one token. Never raises."""
        if self.transport is None:
            return PushResult(False, reason="not configured: no HTTP/2 client")
        creds, why = await asyncio.to_thread(self.keys.load)
        if creds is None:
            return PushResult(False, reason=why)
        if self.clock() < self.throttled_until:
            return PushResult(False, 429, "throttled: waiting after TooManyRequests")
        url = f"https://{host_for(environment)}/3/device/{token}"
        body = json.dumps(payload, separators=(",", ":")).encode()
        if len(body) > 4096:
            return PushResult(False, reason="payload too large")
        apns_id = str(uuid.uuid4())
        fresh = False
        res = PushResult(False)
        for attempt in (1, 2):
            try:
                bearer = self._bearer(creds, fresh)
            except Exception:  # noqa: BLE001 - a signing failure is a bad key
                self.keys.rejected("signing failed")
                return PushResult(False, reason="bad key: signing failed", attempts=attempt - 1)
            headers = {"authorization": f"bearer {bearer}", "apns-push-type": "pushtotalk",
                       "apns-topic": f"{bundle_id}.voip-ptt", "apns-priority": "10", "apns-expiration": "0",
                       "apns-id": apns_id, "content-type": "application/json"}
            try:
                r = await self.transport.post(url, headers, body, TIMEOUT_S)
            except TransportError as e:
                res = PushResult(False, 0, f"network: {e.why}", attempts=attempt)
                if e.definite and attempt == 1:
                    await self.sleep(1.0)
                    continue
                return res
            except Exception as e:  # noqa: BLE001
                return PushResult(False, 0, f"network: {type(e).__name__}", attempts=attempt)
            reason = _reason(r)
            res = PushResult(r.status == 200, r.status, reason or ("ok" if r.status == 200 else ""),
                             r.headers.get("apns-id", apns_id), attempts=attempt)
            if r.status == 200:
                return res
            if r.status == 403 and reason == "ExpiredProviderToken" and attempt == 1:
                fresh = True  # refused, so not delivered: once more with a new JWT
                continue
            if r.status == 403 and reason in ("InvalidProviderToken", "MissingProviderToken"):
                self._jwt = None
                self.keys.rejected(reason)
                return res
            if r.status == 410 or reason in _DEAD_TOKEN:
                res.drop_token = True
                return res
            if r.status == 429:
                if reason == "TooManyRequests":
                    self.throttled_until = self.clock() + THROTTLE_S
                return res
            if r.status in (500, 503) and attempt == 1:
                await self.sleep(1.0)
                continue
            return res
        return res

    async def close(self) -> None:
        if self.transport is not None:
            try:
                await self.transport.close()
            except Exception:  # noqa: BLE001
                pass
