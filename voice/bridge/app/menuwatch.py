"""menuwatch: a session stopped at a terminal menu that fires no hook still shows as needing him.

The owner, 2026-12-09, 3:17 AM: [the owner's words, omitted]

. That night five sessions on goldmac sat at Claude Code's "This
session belongs to another account" menu. That menu fires no Notification hook, so their rows
said idle: the app never looked at their panes and no card came up for any of them.

How: every SWEEP_S the panes of live relay rows that say idle or done are read (one tmux capture
each on this Mac, one ssh per other Mac for all its panes) and parsed by fleet/paneprompt.py. A
pane that shows a menu with options, or asks for a password or code, marks its row
needs_attention (apply(), in the roster pass) with need_at the time that prompt was first seen,
so the card, the Sessions list and the blocked line treat it as any other prompt, once. Read
only: nothing here presses a key. A row whose pane is no longer read (FRESH_S) is left as it was.
"""

from __future__ import annotations

import asyncio
import logging
import shlex
import time
import uuid

from .paneprompts import Target, prompt_key, scrub

log =logging.getLogger("fleetvoice.menuwatch")

SWEEP_S = 20.0
FRESH_S = 75.0
QUIET_STATES = ("idle", "done")
MAX_PANES = 40  # per sweep, at most


def asking(v: dict) -> bool:
    """A screen read that asks him something: a menu with options, or a password or code."""
    return v.get("state") == "none" and (
        (v.get("kind") == "choice" and bool(v.get("options"))) or bool(v.get("secret")))


def need_words(v: dict) -> str:
    """The Sessions list's need line: the known screen's own title, else plain words."""
    plain = str((v.get("help") or {}).get("title") or "")
    if v.get("screen_id") and plain:
        return (plain[:1].upper() + plain[1:])[:120]  # the card's own plain title (Dec 9)
    if v.get("screen_id") and v.get("title"):
        return str(v["title"])[:120]
    if v.get("secret") and v.get("kind") != "choice":
        return "Its terminal asks for a password or code"
    return "Its terminal is showing a menu"


class MenuWatch:
    def __init__(self, now=time.time):
        self.now = now
        self.seen: dict[str, dict] = {}  # sid -> {fp, at (first seen), checked, need}
        self.held: set[str] = set()  # sessions holding a message of his behind a screen (delivery "menu")

    def note(self, sid: str, v: dict | None, held: bool = False) -> bool:
        """One read of a session's pane; True when it is a prompt not seen before. held: a message
        of his waits on this pane behind a screen with no input box (delivery code "menu"); then a
        screen the reader cannot name counts too (Dec 12, FitBot: a screen with neither a box
        nor a readable menu held his sends for a day and its row never said it needed him)."""
        t = self.now()
        unread = bool(v) and held and v.get("state") == "none" and not asking(v)
        if not v or not (asking(v) or unread):
            self.seen.pop(sid, None)
            return False
        old = self.seen.get(sid)
        # The prompt's stable key (paneprompts.prompt_key, what closed cards are keyed on), never
        # the screen's fingerprint: a password prompt's fingerprint is its last 12 lines, so output
        # moving above it made it "new" and it was announced again (review fix, 2026-12-09).
        # An unreadable screen keeps one key while it stands (its lines move on).
        key = "held-unread" if unread else (v.get("prompt_key") or prompt_key(v))
        fresh = not old or old["fp"] != key
        self.seen[sid] = {"fp": key, "at": t if fresh else old["at"], "checked": t,
                          "need": need_words(v)}
        return fresh

    def apply(self, rows: list[dict]) -> None:
        """Rows that say idle or done (or hold a message of his) but whose pane was just seen
        asking: needs_attention."""
        t = self.now()
        for r in rows:
            s = self.seen.get(r.get("session_id"))
            if not s or t - s["checked"] > FRESH_S or not r.get("live"):
                continue
            if r.get("state") in QUIET_STATES or r.get("menu_waiting") or r.get("session_id") in self.held:
                r["state"] = "needs_attention"
                r["need"] = s["need"]
                r["need_at"] = s["at"]
                r["menu_waiting"] = True

    def candidates(self, rows: list[dict], here: str) -> list[dict]:
        out = [r for r in rows if r.get("live") and r.get("pane") and r.get("mode") == "relay"
               and not r.get("not_answering") and (r.get("state") in QUIET_STATES or r.get("menu_waiting")
                                                   or r.get("session_id") in self.held)]
        return out[:MAX_PANES]


def held_sessions(m) -> set[str]:
    """Sessions where a message of his waits behind a screen with no input box (delivery.py code
    "menu", as the relay found it)."""
    led = getattr(m, "delivery", None)
    try:
        return {e["sid"] for e in led.pending() if e.get("code") == "menu"} if led is not None else set()
    except Exception:  # noqa: BLE001 - a sweep never fails over the ledger
        return set()


def _masked(v: dict | None, machine: str | None, pane: str) -> dict | None:
    """A password he typed into this pane lately masked in the read, as every card read is
    (paneprompts.scrub), before its title can become a row's need line."""
    if v and machine:
        scrub(Target("", None, pane, None, machine, False), v)
    return v


async def capture_remote(target: str, panes: list[str], ssh) -> dict[str, str]:
    """{pane: screen} for several panes on another Mac in one ssh (read only)."""
    tok = "@@AOPANE-" + uuid.uuid4().hex[:10]
    script = "; ".join(f"printf '%s\\n' {shlex.quote(tok + ' ' + p)}; tmux capture-pane -p -e -t {shlex.quote(p)} 2>/dev/null"
                       for p in panes)
    rc, out = await ssh(target, script, timeout=10)
    if rc != 0 and tok not in out:
        return {}
    res: dict[str, str] = {}
    cur, buf = None, []
    for line in out.split("\n"):
        if line.startswith(tok + " "):
            if cur is not None:
                res[cur] = "\n".join(buf)
            cur, buf = line[len(tok) + 1:].strip(), []
        elif cur is not None:
            buf.append(line)
    if cur is not None:
        res[cur] = "\n".join(buf)
    return res


async def sweep(m, watch: MenuWatch, read, ssh) -> list[str]:
    """One pass. read(screen) -> view (paneprompt.read). Returns the sessions newly seen asking."""
    rows = list(getattr(m, "_last_rows", None) or [])
    watch.held = held_sessions(m)
    cands = watch.candidates(rows, m.machine)
    wanted = {r["session_id"] for r in cands}
    for sid in [s for s in watch.seen if s not in wanted]:
        watch.seen.pop(sid, None)  # working again, gone, or answered: the hook state speaks again
    new: list[str] = []
    local = [r for r in cands if (r.get("machine") or m.machine) == m.machine]
    for r in local:
        try:
            screen = await m.tmux.capture(r["pane"])
        except Exception:  # noqa: BLE001 - one pane that cannot be read is left as it was
            continue
        if screen and watch.note(r["session_id"], _masked(read(screen), r.get("machine") or m.machine, r["pane"]),
                                 held=r["session_id"] in watch.held):
            new.append(r["session_id"])
    by_target: dict[str, list[tuple[str, str]]] = {}
    machines: dict[str, str] = {}
    for r in cands:
        if (r.get("machine") or m.machine) == m.machine:
            continue
        info = (getattr(m, "remote_index", {}) or {}).get(r["session_id"]) or {}
        if info.get("target") and info.get("pane"):
            by_target.setdefault(info["target"], []).append((r["session_id"], info["pane"]))
            machines[r["session_id"]] = info.get("machine") or r.get("machine")
    for target, items in by_target.items():
        try:
            screens = await capture_remote(target, [p for _, p in items], ssh)
        except Exception:  # noqa: BLE001 - that Mac is left as it was
            continue
        for sid, pane in items:
            if pane in screens and screens[pane].strip() and watch.note(sid, _masked(read(screens[pane]), machines.get(sid), pane),
                                                                        held=sid in watch.held):
                new.append(sid)
    return new


async def loop(m, read, ssh, every: float = SWEEP_S) -> None:
    """Forever, in the background: sweep, and tell the pages when a prompt is new."""
    watch = m.__dict__.setdefault("menu_watch", MenuWatch())
    while True:
        await asyncio.sleep(every)
        try:
            for sid in await sweep(m, watch, read, ssh):
                log.info("menu waiting in %s", sid[:8])
                m.broadcast_all({"type": "pane_prompt", "session_id": sid, "event": "waiting"})
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - the next sweep tries again
            log.exception("menu sweep")
