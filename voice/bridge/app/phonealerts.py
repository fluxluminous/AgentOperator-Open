"""Silent pop-up alerts on the phone (2026-11-26).

The fleet's alerts (fleet.py _alert_owner: the alert_owner tool, `fleet.py alert`, the fleet's
own escalations) are logged to ~/.agentoperator/fleet/alerts.jsonl, one row each:
{ts, priority, message, id, sid, from, quiet}. Until now priority 2 (attention) and 3 (break
through) only chimed on the Mac. The phone is where the owner is, so the bridge passes those
two levels on to the app as a pop-up: who it is from and the short text, a tap opens that
session. Never a sound, a voice or a buzz.

  - The feed: rows of priority 2 or 3, at most MAX_AGE_S old, once each (by id).
  - Quiet hours (the owner, 2026-11-26)
    priority 3 pops up at any
    hour. Priority 2 raised in quiet hours is held, not dropped: its "ts" becomes the end of
    that quiet window (8 AM) and it pops up from then, under the same MAX_AGE_S as any other
    alert, so only the night just ended is ever shown ("held": true, "raised": the real
    time). Quiet hours are decided where the alert is raised (the row's "quiet", the same
    rule and window as the fleet's other pushes); a row without the field (an older
    fleet.py) is judged here by the same rule and the default window. This is the phone
    pop-up only: Discord, nags and the Mac's sounds keep their own quiet-hours rule.
  - Live: a watcher tails the file and broadcasts {"type": "phone_alert", ...} to every page
    (the sessions' WebSockets, broadcast_all). The page shows it in its alert banner.
  - Catch up and background: GET /api/alerts?since=<ts> lists the feed after `since`. The page
    asks it when it comes back to the front; the iPhone shell asks it every few seconds while
    the app runs in the background and posts each one as a silent local notification.
  - A permission prompt (row "kind": "prompt", 2026-12-01): the alert says so ("kind"), and
    the shell reads the prompt from the paired-device screen route and offers Allow and Deny
    on its notification (paneprompts.notice). The feed itself stays words-free.
  - An approval request (row "approval": the app card's id, 2026-12-03): the alert carries the
    id, and the page opens that card (Allow and Deny) instead of a text banner covering it.
  - One agent's open question (row "kind": "ask", with its words in "ask", 2026-12-10): the
    page lands a tap on the reply that holds the question, and drops a stale one.
  - Withdrawn (2026-12-17, L-301): an id listed in alerts-withdrawn.jsonl beside the log (fleet.py
    _alert_withdraw, e.g. the notice that offered a line nobody typed) is never listed or popped up.
The app's "phoneAlerts" setting (per device, default on) turns it off on a device; the bridge
always serves the feed.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import time
from datetime import datetime, timedelta
from pathlib import Path
from typing import Callable

from fastapi import APIRouter, Request

from .priority import norm_priority

log = logging.getLogger("fleetvoice.phonealerts")

ALERTS_LOG = Path.home() / ".agentoperator" / "fleet" / "alerts.jsonl"
MIN_PRIORITY = 2          # 2 attention, 3 break through (docs/OPERATOR.md)
MAX_AGE_S = 30 * 60       # an older alert never pops up (the app was away; it is in the log)
QUIET = (23, 8)           # the fleet's default quiet hours (fleet.py _quiet_now, owner_wait.quiet)
TAIL_BYTES = 64 * 1024    # the catch-up reads only the end of the log
POLL_S = 2.0
SEEN_MAX = 500
TEXT_MAX = 300
APPROVAL_ID = re.compile(r"[0-9a-f]{8,64}")  # fleet's approval ids are uuid4 hex


def in_quiet_hours(hour: int, window=QUIET) -> bool:
    """fleet.py _quiet_now's rule for one hour of the day: [start, end) wrapping midnight."""
    start, end = window
    return (start <= hour or hour < end) if start > end else (start <= hour < end)


def alert_id(row: dict) -> str:
    """The fleet's id, else a stable one from the time and the words (an older fleet.py)."""
    rid = row.get("id")
    if isinstance(rid, str) and rid:
        return rid
    raw = f"{row.get('ts')}|{row.get('message')}"
    return hashlib.sha1(raw.encode()).hexdigest()[:16]


def quiet_end(ts: float, window=QUIET) -> float:
    """The end of the quiet window `ts` fell in: the next `window[1]` o'clock (local) after ts."""
    t = datetime.fromtimestamp(ts)
    end = t.replace(hour=window[1], minute=0, second=0, microsecond=0)
    if end <= t:
        end += timedelta(days=1)
    return end.timestamp()


def judge(row) -> dict | None:
    """One alerts.jsonl row as a phone alert whatever the time now, or None when it never
    pops up (below priority 2, no text, not a usable row). A priority 2 row raised in quiet
    hours comes back held: its "ts" is the time it may pop up (the window's end)."""
    if not isinstance(row, dict):
        return None
    try:
        ts = float(row.get("ts"))
    except (TypeError, ValueError):
        return None
    priority = norm_priority(row.get("priority"))
    if priority < MIN_PRIORITY:
        return None
    from . import shownnames  # whoever wrote the row, he reads current names (Dec 12)
    text = shownnames.shown(" ".join(str(row.get("message") or "").split()), "alert")[:TEXT_MAX]
    if not text:
        return None
    sid = row.get("sid") if isinstance(row.get("sid"), str) else ""
    who = row.get("from") if isinstance(row.get("from"), str) else ""
    a = {"id": alert_id(row), "ts": ts, "priority": priority, "text": text, "sid": sid, "from": who}
    if row.get("kind") == "prompt" and sid:
        # A session stopped at a terminal prompt (fleet.py _prompt_alert_pass): the iPhone
        # shell reads that prompt itself (GET api/sessions/{sid}/screen, paired device only)
        # and puts Allow and Deny on its own notification. The words never ride this feed.
        a["kind"] = "prompt"
    elif row.get("kind") == "ask" and sid and isinstance(row.get("ask"), str) and row["ask"].strip():
        # One agent's open question (fleet.py _owner_wait_escalate, Dec 10): its words, whole. The
        # page lands his tap on the reply that holds it, and drops the alert once he has written
        # to that session after it was raised.
        a["kind"] = "ask"
        a["ask"] = shownnames.shown(" ".join(row["ask"].split()), "alert")[:TEXT_MAX]
    ref = row.get("approval")
    if isinstance(ref, str) and APPROVAL_ID.fullmatch(ref):
        # An approval request (fleet.py _ask_approval): the page raises that approval card,
        # with its Allow and Deny, instead of a text banner over it (2026-12-03).
        a["approval"] = ref
    if priority < 3:
        quiet = row.get("quiet")
        if not isinstance(quiet, bool):
            quiet = in_quiet_hours(time.localtime(ts).tm_hour)
        if quiet:
            # 8 AM plus under a second, in the order raised: the page and the shell take only
            # an alert newer than the last one handled, so held ones must not share one time.
            end = quiet_end(ts)
            a.update(ts=end + (ts - (end - 86400)) * 1e-5, held=True, raised=ts)
    return a


def to_alert(row, now: float | None = None) -> dict | None:
    """One alerts.jsonl row as a phone alert now, or None when it must not pop up: below
    priority 2, held for the end of quiet hours and not yet due, more than MAX_AGE_S past
    its time (a held one: past 8 AM), or not a usable row."""
    a = judge(row)
    if a is None:
        return None
    now = time.time() if now is None else now
    if a["ts"] > now or now - a["ts"] > MAX_AGE_S:
        return None
    return a


def parse_lines(data: str) -> list[dict]:
    rows = []
    for ln in data.splitlines():
        ln = ln.strip()
        if not ln:
            continue
        try:
            rows.append(json.loads(ln))
        except ValueError:
            continue
    return rows


class AlertFeed:
    """The phone alerts, from one alerts.jsonl. `broadcast(event)` reaches every page."""

    def __init__(self, path: Path = ALERTS_LOG, broadcast: Callable[[dict], object] | None = None,
                 clock: Callable[[], float] = time.time, on_prompt: Callable[[str], object] | None = None):
        self.path = Path(path)
        self.broadcast = broadcast
        # A session stopped at a prompt (an alert of kind "prompt"): the bridge looks for its row
        # and pane at once (sessions.py prompt_seen), so the card is up when he taps (Dec 8).
        self.on_prompt = on_prompt
        self.clock = clock
        self.offset: int | None = None  # None: not started; the first look starts at the end
        self.seen: list[str] = []
        self.held: dict[str, dict] = {}  # priority 2 from quiet hours, by id, until their time
        self.live: list[dict] = []  # raised in the bridge itself (add): a Mac dialog card
        self._task: asyncio.Task | None = None
        self._gone: tuple[float, set] = (-1.0, set())

    def withdrawn(self) -> set:
        """Ids in alerts-withdrawn.jsonl beside the log (re-read when it changes)."""
        wp = self.path.with_name("alerts-withdrawn.jsonl")
        try:
            mtime = wp.stat().st_mtime
        except OSError:
            return set()
        if mtime != self._gone[0]:
            ids = {r.get("id") for r in parse_lines(wp.read_text(errors="replace")) if isinstance(r, dict)}
            self._gone = (mtime, {i for i in ids if isinstance(i, str)})
        return self._gone[1]

    def add(self, row: dict) -> dict | None:
        """An alert raised in the bridge itself, not by the fleet's log (a Mac dialog waiting:
        macdialogs.py, 2026-12-07). Same rules as a log row (judge: priority, quiet hours, the
        "approval" card reference); kept in memory for the catch-up list, broadcast at once
        unless held for the end of quiet hours."""
        a = judge(row)
        if a is None or a["id"] in self.seen or a["id"] in self.held:
            return None
        self.live.append(a)  # the catch-up list shows it from its time on
        del self.live[:-50]
        if a["ts"] > self.clock():
            self.held[a["id"]] = a  # poll() pops it up at the end of quiet hours
            return a
        self.seen.append(a["id"])
        del self.seen[:-SEEN_MAX]
        log.info("phone alert %s priority %s (bridge)", a["id"], a["priority"])
        if self.broadcast:
            try:
                self.broadcast({"type": "phone_alert", **a})
            except Exception:
                log.exception("phone alert broadcast failed")
        return a

    def recent(self, since: float = 0.0) -> list[dict]:
        """Alerts after `since` (seconds), oldest first, each id once."""
        size, data = 0, ""
        try:
            with self.path.open("rb") as f:
                f.seek(0, 2)
                size = f.tell()
                f.seek(max(0, size - TAIL_BYTES))
                data = f.read().decode(errors="replace")
        except OSError:
            pass
        if size > TAIL_BYTES:
            data = data.split("\n", 1)[-1]  # the first line may be cut
        now = self.clock()
        out, ids = [], set(self.withdrawn())
        for row in parse_lines(data):
            a = to_alert(row, now)
            if a and a["ts"] > since and a["id"] not in ids:
                ids.add(a["id"])
                out.append(a)
        for a in self.live:
            if since < a["ts"] <= now and now - a["ts"] <= MAX_AGE_S and a["id"] not in ids:
                ids.add(a["id"])
                out.append(a)
        out.sort(key=lambda a: a["ts"])
        return out

    def _hold_from_tail(self, now: float) -> None:
        """At startup: hold the quiet-hours alerts not yet due, so a bridge restarted in the
        night still pops them up at 8 AM."""
        try:
            with self.path.open("rb") as f:
                f.seek(0, 2)
                size = f.tell()
                f.seek(max(0, size - TAIL_BYTES))
                data = f.read().decode(errors="replace")
        except OSError:
            return
        if size > TAIL_BYTES:
            data = data.split("\n", 1)[-1]
        for row in parse_lines(data):
            a = judge(row)
            if a and a.get("held") and a["ts"] > now:
                self.held[a["id"]] = a

    def _release(self, now: float) -> list[dict]:
        """Held alerts whose time has come (the end of quiet hours), oldest first."""
        due = sorted((a for a in self.held.values() if a["ts"] <= now), key=lambda a: a["ts"])
        out = []
        for a in due:
            del self.held[a["id"]]
            if now - a["ts"] <= MAX_AGE_S and a["id"] not in self.seen:
                self.seen.append(a["id"])
                out.append(a)
        return out

    def poll(self) -> list[dict]:
        """New rows since the last look, as alerts (each id once ever); broadcast each.
        The first look only notes where the file ends: nothing old is pushed at startup."""
        now = self.clock()
        gone = self.withdrawn()
        fresh = [a for a in self._release(now) + self._read_new(now) if a["id"] not in gone]
        del self.seen[:-SEEN_MAX]
        for a in fresh:
            log.info("phone alert %s priority %s", a["id"], a["priority"])
            if self.broadcast:
                try:
                    self.broadcast({"type": "phone_alert", **a})
                except Exception:
                    log.exception("phone alert broadcast failed")
            self._prompt(a)
        return fresh

    def _prompt(self, a: dict) -> None:
        if a.get("kind") == "prompt" and a.get("sid") and self.on_prompt:
            try:
                self.on_prompt(a["sid"])
            except Exception:
                log.exception("phone alert prompt look failed")

    def _read_new(self, now: float) -> list[dict]:
        """Alerts in the rows added since the last look; quiet-hours ones are held."""
        try:
            size = self.path.stat().st_size
        except OSError:
            self.offset = 0 if self.offset is None else self.offset
            return []
        if self.offset is None or size < self.offset:  # first look, or the log was replaced
            first = self.offset is None
            self.offset = size if first else 0
            if first:
                self._hold_from_tail(now)
                return []
        if size == self.offset:
            return []
        try:
            with self.path.open("rb") as f:
                f.seek(self.offset)
                chunk = f.read(size - self.offset)
        except OSError:
            return []
        cut = chunk.rfind(b"\n")
        if cut < 0:
            return []  # a row still being written: wait for its newline
        self.offset += cut + 1
        fresh = []
        for row in parse_lines(chunk[:cut + 1].decode(errors="replace")):
            a = judge(row)
            if not a or a["id"] in self.seen:
                continue
            if a["ts"] > now:
                self.held[a["id"]] = a  # quiet hours: pops up at their end
                continue
            if now - a["ts"] > MAX_AGE_S:
                continue
            self.seen.append(a["id"])
            fresh.append(a)
        return fresh

    async def run(self, every: float = POLL_S) -> None:
        while True:
            try:
                self.poll()
            except Exception:
                log.exception("phone alert watch failed")
            await asyncio.sleep(every)

    def start(self) -> None:
        if self._task is None:
            self._task = asyncio.create_task(self.run())

    def stop(self) -> None:
        if self._task:
            self._task.cancel()
            self._task = None


router = APIRouter()


@router.get("/api/alerts")
async def list_alerts(request: Request, since: float = 0.0):
    """Phone alerts after `since` (seconds since 1970): priority 2 and 3, at most 30 minutes
    old (priority 2 from quiet hours: dated and shown from 8 AM). `now` is the bridge's clock, for the next `since`."""
    feed = getattr(request.app.state, "phone_alerts", None)
    if feed is None:
        return {"alerts": [], "now": time.time()}
    return {"alerts": feed.recent(since), "now": feed.clock()}
