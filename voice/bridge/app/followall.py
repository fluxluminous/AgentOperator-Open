"""Receipts for every session (A9, 2026-12-06).

The owner, Dec 5 2026, 8:42 PM: [the owner's words, omitted]
. The page's notices and Lightning round read the bridge's receipts
(receipts.py), and receipts were recorded only for sessions the bridge streamed: a relay starts
when a page opens a session and lasts until the bridge restarts. So the replies of sessions he had
not opened since the last deploy (four agents that day) never reached them.

The smallest correct change: the bridge follows every session in its roster that it could relay
(a live terminal session in a tmux pane, on this Mac or another), the way a page opening it would.
A relay costs a file tail here, or one `tail -F` over ssh for another Mac, and is never reaped
(sessions.py _is_idle: "costs nothing to keep"). Nothing is typed into a pane, nothing is spoken
(no page is subscribed), and a session the bridge would own (no terminal holds it) is never
started: only relays. Unattended "auto-" turns stay untracked as before (broadcast).

Paced: one pass every PASS_S, at most PER_PASS new relays per pass (no burst of ssh starts after
a deploy); a session that failed to start is left alone for RETRY_S. Off with
FLEETVOICE_FOLLOW_ALL=0. Logs: "follow-all start" per relay, "follow-all pass" when a pass
started any, "follow-all failed" per failure.
"""

from __future__ import annotations

PASS_S = 30.0
PER_PASS = 4
RETRY_S = 600.0
FIRST_PASS_S = 20.0  # after the bridge starts: let a page's own attaches go first


def pick(cands: list[dict], have: set[str], failed: dict[str, float], now: float,
         limit: int = PER_PASS) -> list[dict]:
    """The sessions to start following now, in roster order.
    cands: [{"sid", "kind": "local" | "remote", "pane": str | None, ...}]
    have: session ids the bridge already runs (relay or its own); failed: sid -> when it failed."""
    out: list[dict] = []
    seen: set[str] = set()
    for c in cands:
        sid = c.get("sid")
        if not sid or sid in seen or sid in have or not c.get("pane"):
            continue
        seen.add(sid)
        if now - failed.get(sid, -1e18) < RETRY_S:
            continue
        out.append(c)
        if len(out) >= limit:
            break
    return out
