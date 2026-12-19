"""Review devices: what an iPhone paired with a review code may not do on this Mac.

A review code (voice/link/src/review.rs, `ao-link review create|list|revoke`) lets an App Store
reviewer pair with a demo Mac more than once and for days. The link sidecar marks every request
from such a device with `X-AO-Link-Scope: review`; a device cannot set or remove that header
itself (the sidecar drops every X-AO-Link-* header a device sends and adds its own).

A review device uses the app like any paired iPhone (sessions, voice, rounds, approvals of agent
questions, settings of that demo Mac), because the reviewer must see the real app. What it may
not touch is access to the Mac and its software:
  - pairing and device management: /api/link/*, /api/devices*, /api/clients*, /api/client/pair*
    (it cannot pair anyone else, list or remove the owner's devices, or mint a client app);
  - /api/admin/* (the sidecar already refuses these for every device);
  - changes to the fleet and the account: POST /api/deploy/*, /api/switch*, /api/macs/add*,
    PUT /api/machines.
Everything else is refused only by the demo Mac itself holding nothing private: run review
codes on a Mac set up for the review, never on a working Mac.

Honest floor: the bridge trusts the tailnet and the loopback. A request without the header is
not narrowed; the header only ever narrows.
"""

from __future__ import annotations

import json
import logging
import re

log = logging.getLogger("fleetvoice.reviewscope")

HEADER = b"x-ao-link-scope"
# (methods or None for every method, path pattern)
DENIED = [
    (None, re.compile(r"^/api/(link|devices|clients|admin)(/|$)", re.I)),
    (None, re.compile(r"^/api/client/pair(/|$)", re.I)),
    ({"POST", "PUT", "PATCH", "DELETE"}, re.compile(r"^/api/(deploy|switch|macs/add|machines)(/|$)", re.I)),
]


def is_review(headers) -> bool:
    return any(k.lower() == HEADER and v.strip().lower() == b"review" for k, v in headers or [])


def denied(method: str, path: str) -> bool:
    p = re.sub(r"/{2,}", "/", path or "")
    return any((ms is None or method in ms) and rx.match(p) for ms, rx in DENIED)


class ReviewScopeGate:
    """Pure ASGI (covers websockets): runs before routing."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] in ("http", "websocket") and is_review(scope.get("headers")):
            method = "WS" if scope["type"] == "websocket" else scope.get("method", "GET")
            path = scope.get("path") or ""
            if denied(method, path):
                log.info("review device refused: %s %s", method, path[:120])
                if scope["type"] == "websocket":
                    await send({"type": "websocket.close", "code": 1008})
                    return
                body = json.dumps({"detail": "A review device cannot change who can reach this Mac.",
                                   "code": "review_scope"}).encode()
                await send({"type": "http.response.start", "status": 403,
                            "headers": [(b"content-type", b"application/json"),
                                        (b"content-length", str(len(body)).encode()),
                                        (b"cache-control", b"no-store")]})
                await send({"type": "http.response.body", "body": body})
                return
        await self.app(scope, receive, send)
