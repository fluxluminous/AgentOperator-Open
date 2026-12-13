"""heldnotice: a message of his held by a question on an agent's screen is never silent.

Dec 12, 2026 report: three sends waited a full day behind a menu on the agent's terminal
(FitBot's unreadable screen, HouseKit's usage-limit menu) while the phone was in the
background; he learned of it only when the 24-hour cap failed them. Now, once a send has been
held by a question for HELD_NOTICE_S (10 minutes: long past a menu he is about to answer anyway,
short against a day), one prompt alert goes through the fleet's existing needs-you path
(`fleet.py alert --kind prompt --source <session>`, the same pop-up a permission prompt gets:
phonealerts.py shows it, a tap opens that session's card where one press answers it). Once per
held send: the ledger entry is marked "held_noticed" (persisted, so a restart never repeats it).
Quiet hours follow the alert's own rule (priority 2 waits until morning).
"""

from __future__ import annotations

import asyncio
import logging
import time
from typing import Awaitable, Callable

from .delivery import PENDING

log = logging.getLogger("fleetvoice.heldnotice")

HELD_NOTICE_S = 10 * 60
CHECK_S = 60.0


def due(entries: list[dict], now: float, held_s: float = HELD_NOTICE_S) -> list[dict]:
    """The pending messages held by a question for held_s and not told yet, one per session
    (the oldest: the rest wait behind it)."""
    out: dict[str, dict] = {}
    for e in sorted(entries, key=lambda x: x.get("created") or 0):
        if e.get("state") not in PENDING or e.get("code") != "menu" or e.get("held_noticed"):
            continue
        since = float(e.get("held_at") or e.get("created") or now)
        if now - since >= held_s and e.get("sid") and e["sid"] not in out:
            out[e["sid"]] = e
    return list(out.values())


def words(name: str, machine: str, here: str) -> str:
    """The pop-up's line, in the shape of the fleet's prompt alert (fleet.py _prompt_alert_text)."""
    n = name or "An agent"
    # never "bluemac on bluemac": a session named after its Mac is named once
    who = n if machine in ("", here) or n.casefold() == str(machine).casefold() else f"{n} on {machine}"
    return f"{who} is stopped at a prompt (your message waits behind it). Tap to answer."


async def check(m, alert: Callable[[str, str], Awaitable[object]], now: float | None = None) -> list[str]:
    """One pass: tell him of each held send that is due; returns the sessions told."""
    now = time.time() if now is None else now
    led = getattr(m, "delivery", None)
    if led is None:
        return []
    rows = {r.get("session_id"): r for r in (getattr(m, "_last_rows", None) or [])}
    told = []
    for e in due(led.pending(), now):
        sid = e["sid"]
        led.update(e["turn_id"], held_noticed=now)  # first: never twice, also if the alert fails
        r = rows.get(sid) or {}
        text = words(str(r.get("name") or ""), str(r.get("machine") or ""), getattr(m, "machine", ""))
        try:
            await alert(text, sid)
        except Exception as x:  # noqa: BLE001 - the card and the bubble still say it
            log.warning("held-send notice for %s failed: %r", sid[:8], x)
            continue
        try:
            from . import reliabilitylog
            reliabilitylog.note("held-send-notice", session=sid, turn=e["turn_id"],
                                held_s=int(now - float(e.get("held_at") or e.get("created") or now)))
        except Exception:  # noqa: BLE001
            pass
        log.info("held-send notice for %s", sid[:8])
        told.append(sid)
    return told


async def loop(m, alert, every: float = CHECK_S) -> None:
    while True:
        await asyncio.sleep(every)
        try:
            await check(m, alert)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - the next pass tries again
            log.exception("held-send notice pass")
