"""Where a message the app records as his came from (L-203 step 2, log-only, Dec 12, 2026).

The fleet grades words "confirmed" as the owner's when this bridge's delivery ledger
(delivery.py) has them: every send that reaches SessionManager.send. None of the routes that get
there (POST /api/sessions/{sid}/send, /api/feedback, /api/listround/answer, /api/loops/dismiss and
/later, /api/client/sessions/{sid}/send) checks a device, so one local curl could plant words that
grade as his. This module only RECORDS where each one came from; it refuses and delays nothing.

  paired   True only when the request carried a credential that pairing issued: "Authorization:
           Device <token>" that devices.json knows (the phone and web app hold it, approvals.js),
           or a scoped app's "Client <token>" (scoped.py). Never from a user agent or an address.
  device   the paired device's id ("client:<id>" for a scoped app), else None.
  via      what the caller looks like, in plain words, for the log only: "paired device <name>",
           "iPhone app", "phone Push to Talk (native)", "Mac app", "curl", "python script",
           "test client", "bridge: <what>" for the bridge's own notes. Never trusted.

Each send's origin goes on its ledger entry (paired, device, via) and as one line in
config/send_origins.jsonl (time, route, session, message key, paired, device, via, peer and user
agent; never the words). An unpaired one is also logged ("unpaired-send: ..."). The fleet reads
both: `fleet.py unpaired-sends` lists them, and fleet/config.json owner_quote_needs_paired_device
(default off) is the switch under which an unpaired record would no longer confirm his words.

The request reaches SessionManager.send through a context variable that Bind (pure ASGI, outermost)
sets per HTTP request; tasks a request starts inherit it. A send outside any request (a background
note of the bridge) is "bridge" unless the caller names itself with internal().
"""

from __future__ import annotations

import contextlib
import contextvars
import json
import logging
import os
import time
from pathlib import Path

log = logging.getLogger("fleetvoice.sendorigin")

LOG_NAME = "send_origins.jsonl"
LOG_MAX = 1 << 20          # trimmed to its newer half past this
UA_MAX = 160
_SCOPE: contextvars.ContextVar = contextvars.ContextVar("ao_send_scope", default=None)
_INTERNAL: contextvars.ContextVar = contextvars.ContextVar("ao_send_internal", default="")
_HINT: contextvars.ContextVar = contextvars.ContextVar("ao_send_hint", default="")
HINT_KEY = "ao_send_hint"  # set on the request scope by a route that knows more (native Push to Talk)


class Bind:
    """Pure ASGI: the current HTTP request's scope, for describe(). Costs nothing per request."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http":
            return await self.app(scope, receive, send)
        tok = _SCOPE.set(scope)
        try:
            return await self.app(scope, receive, send)
        finally:
            _SCOPE.reset(tok)


@contextlib.contextmanager
def internal(what: str):
    """A send the bridge makes on its own (not a request of any client): named in the record."""
    tok, tok2 = _INTERNAL.set(str(what or "bridge")[:60]), _SCOPE.set(None)
    try:
        yield
    finally:
        _SCOPE.reset(tok2)
        _INTERNAL.reset(tok)


def hint(scope, what: str) -> None:
    """A route that knows the caller better than its user agent says (never makes it paired)."""
    _HINT.set(str(what)[:60])  # the route's own task: seen by the send it makes next
    try:
        scope[HINT_KEY] = str(what)[:60]
    except TypeError:
        pass


def _headers(scope) -> dict:
    out = {}
    for k, v in scope.get("headers") or []:
        try:
            out[k.decode("latin-1").lower()] = v.decode("latin-1")
        except (AttributeError, UnicodeDecodeError):
            continue
    return out


def ua_label(ua: str) -> str:
    """What a user agent looks like, in plain words. Description only, never trust."""
    u = str(ua or "")
    lo = u.casefold()
    if not u.strip():
        return "no user agent"
    if lo.startswith("testclient"):
        return "test client"
    if lo.startswith("curl/"):
        return "curl"
    if "python" in lo or "aiohttp" in lo or "httpx" in lo:
        return "python script"
    if "iphone" in lo or "ipad" in lo:
        return "iPhone app"
    if "macintosh" in lo:
        if "chrome/" in lo or "firefox/" in lo or "safari/" in lo:
            return "Mac browser"
        return "Mac app"
    if "android" in lo:
        return "Android browser"
    return u.split()[0][:40]


def _verify(app, kind: str, token: str):
    """The paired record for a token, or None. Never raises (an odd store: not paired)."""
    try:
        if kind == "device":
            return app.state.devices.verify(token)
        from . import scoped
        return scoped.book(app).store.verify(token)
    except Exception:  # noqa: BLE001
        return None


def describe(scope=None) -> dict:
    """{paired, device, via, route, peer, ua, why?} for the send being recorded now."""
    what = _INTERNAL.get()
    scope = _SCOPE.get() if scope is None else scope
    if what or scope is None:
        return {"paired": False, "device": None, "via": f"bridge: {what}" if what else "bridge",
                "route": "", "peer": "", "ua": ""}
    h = _headers(scope)
    ua = h.get("user-agent", "")[:UA_MAX]
    client = scope.get("client") or ("", 0)
    peer = str(client[0] if client else "")
    if h.get("x-forwarded-for"):
        peer = f"{peer} for {h['x-forwarded-for'][:60]}"
    out = {"paired": False, "device": None, "via": ua_label(ua), "route": str(scope.get("path") or "")[:120],
           "peer": peer[:100], "ua": ua}
    if scope.get(HINT_KEY) or _HINT.get():
        out["via"] = scope.get(HINT_KEY) or _HINT.get()
    auth = h.get("authorization", "")
    kind = auth[:7].lower().strip()
    token = auth[7:].strip()
    if kind in ("device", "client") and token:
        rec = _verify(scope.get("app"), kind, token)
        if rec:
            if kind == "device":
                out.update(paired=True, device=rec.get("id"), via=f"paired device {rec.get('name') or rec.get('id')}")
            else:
                out.update(paired=True, device=f"client:{rec.get('id')}", via=f"paired app {rec.get('client') or rec.get('name')}")
        else:
            out["why"] = f"{kind} token not recognized"
    elif kind and auth:
        out["why"] = "credential of another kind"
    return out


def record(config_dir, entry: dict, origin: dict, now=time.time) -> None:
    """One line per send in config/send_origins.jsonl, and a log line for an unpaired one.
    Never the words. Never raises: a send never fails for its record."""
    try:
        line = {"ts": round(now(), 3), "key": entry.get("key"), "turn": entry.get("turn_id"),
                "sid": str(entry.get("sid") or "")[:40], **origin}
        if not origin.get("paired"):
            log.info("unpaired-send: %s", json.dumps({k: line.get(k) for k in
                                                     ("route", "via", "peer", "sid", "key", "why") if line.get(k)}))
        if config_dir is None:
            return
        p = Path(config_dir) / LOG_NAME
        p.parent.mkdir(parents=True, exist_ok=True)
        with p.open("a") as f:
            f.write(json.dumps(line) + "\n")
        if p.stat().st_size > LOG_MAX:
            rows = p.read_text().splitlines()
            tmp = p.with_suffix(".tmp")
            tmp.write_text("".join(r + "\n" for r in rows[len(rows) // 2:]))
            os.replace(tmp, p)
    except Exception as e:  # noqa: BLE001
        log.warning("send origin not recorded: %r", e)
