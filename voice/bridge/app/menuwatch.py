"""menuwatch: a session stopped at a terminal menu that fires no hook still shows as needing him.

That night five sessions on goldmac sat at Claude Code's "This
session belongs to another account" menu. That menu fires no Notification hook, so their rows
said idle: the app never looked at their panes and no card came up for any of them.

How: every SWEEP_S the panes of live relay rows that say idle or done are read (one tmux capture
each on this Mac, one ssh per other Mac for all its panes) and parsed by fleet/paneprompt.py. A
pane that shows a menu with options, or asks for a password or code, marks its row
needs_attention (apply(), in the roster pass) with need_at the time that prompt was first seen,
so the card, the Sessions list and the blocked line treat it as any other prompt, once. Read
only: nothing here presses a key. A row whose pane is no longer read (FRESH_S) is left as it was.
A session the fleet started that stopped at a screen before it reported in (starting()) is read
too, live or not, so a startup menu reaches him at once as a card (Dec 15).

One block, one need_at (the owner, 2026-12-15)
The bridge log that night:
the same account menus "new" again and again while nobody answered them (SproutBot 17 times from
4:00 to 9:26 AM; eight sessions at once at 6:12 PM, four at once at 8:38 and 8:40 PM), each time
with a new need_at, so every page took it for a new prompt and said and showed it again. A row
that left the sweep for a moment (one roster pass without it, a state flicker) or one read that
did not show the menu forgot it, and the next read was "fresh". Now a prompt that goes is kept
REMEMBER_S: the same prompt key back on that session within it, with no answer of his between
(answered(), the card's answer and key routes), is the same block and keeps its first time.
A different prompt, or the same one after he answered, is new.
"""

from __future__ import annotations

import asyncio
import logging
import shlex
import time
import uuid

from .paneprompts import Target, prompt_key, scrub

log =logging.getLogger("fleetvoice.menuwatch")

# Dec 18, 2026 (V-182): 20 s until then. ZESTFX's permission prompt at 3:06 PM reached the bridge about
# 17 s after the fleet's hook fired. At 5 s a prompt is found within 5 s (2.5 s on average). Cost: four
# times the reads of quiet panes (one tmux capture per idle relay pane on this Mac, one ssh over the
# shared connection per other Mac), at most MAX_PANES per pass; busy panes are never read.
SWEEP_S = 5.0
FRESH_S = 75.0
QUIET_STATES = ("idle", "done")
MAX_PANES = 40  # per sweep, at most
REMEMBER_S = 2 * 3600.0  # a prompt that went and came back within this, unanswered, is the same block
GONE_MAX = 200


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
        self.gone: dict[str, dict] = {}  # sid -> {fp, at, gone}: a prompt no longer seen, not answered
        self.held: set[str] = set()  # sessions holding a message of his behind a screen (delivery "menu")

    def note(self, sid: str, v: dict | None, held: bool = False) -> bool:
        """One read of a session's pane; True when it is a prompt not seen before. held: a message
        of his waits on this pane behind a screen with no input box (delivery code "menu"); then a
        screen the reader cannot name counts too (Dec 12, FitBot: a screen with neither a box
        nor a readable menu held his sends for a day and its row never said it needed him)."""
        t = self.now()
        unread = bool(v) and held and v.get("state") == "none" and not asking(v)
        if not v or not (asking(v) or unread):
            self.forget(sid)
            return False
        old = self.seen.get(sid)
        # The prompt's stable key (paneprompts.prompt_key, what closed cards are keyed on), never
        # the screen's fingerprint: a password prompt's fingerprint is its last 12 lines, so output
        # moving above it made it "new" and it was announced again (review fix, 2026-12-09).
        # An unreadable screen keeps one key while it stands (its lines move on).
        key = "held-unread" if unread else (v.get("prompt_key") or prompt_key(v))
        if not old:
            g = self.gone.pop(sid, None)
            if g and g["fp"] == key and t - g["gone"] < REMEMBER_S:
                old = {"fp": key, "at": g["at"]}  # the same block back: its first time, not news
        fresh = not old or old["fp"] != key
        self.seen[sid] = {"fp": key, "at": t if fresh else old["at"], "checked": t,
                          "need": need_words(v)}
        return fresh

    def forget(self, sid: str) -> None:
        """No longer seen asking (or out of the sweep): kept a while as gone, unless answered."""
        s = self.seen.pop(sid, None)
        if s:
            self.gone.pop(sid, None)
            self.gone[sid] = {"fp": s["fp"], "at": s["at"], "gone": self.now()}
            while len(self.gone) > GONE_MAX:
                self.gone.pop(next(iter(self.gone)))

    def answered(self, sid: str) -> None:
        """He answered or pressed a key on this session's prompt: whatever it asks next is new."""
        self.gone.pop(sid, None)
        self.seen.pop(sid, None)

    def apply(self, rows: list[dict]) -> None:
        """Rows that say idle or done (or hold a message of his) but whose pane was just seen
        asking: needs_attention."""
        t = self.now()
        for r in rows:
            s = self.seen.get(r.get("session_id"))
            if not s or t - s["checked"] > FRESH_S or not (r.get("live") or starting(r)):
                continue
            if (r.get("state") in QUIET_STATES or r.get("menu_waiting") or r.get("session_id") in self.held
                    or starting(r)):
                r["state"] = "needs_attention"
                r["need"] = s["need"]
                r["need_at"] = s["at"]
                r["menu_waiting"] = True

    def candidates(self, rows: list[dict], here: str) -> list[dict]:
        out = [r for r in rows if r.get("pane") and r.get("mode") == "relay" and not r.get("not_answering")
               and (starting(r) or (r.get("live") and (r.get("state") in QUIET_STATES or r.get("menu_waiting")
                                                       or r.get("session_id") in self.held)))]
        return out[:MAX_PANES]


def starting(r: dict) -> bool:
    """A session the fleet started that stopped at a screen before Claude reported in (moves.py
    starting_row: the development channels warning, a folder trust question), its pane still up.
    Read like an idle row (Dec 15, 10:42 PM: TideOS sat at the development channels warning after a
    restart and no card reached him; its row was not live, so this watch never read its pane)."""
    st = r.get("starting")
    return bool(st) and not (isinstance(st, dict) and st.get("ended"))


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
        watch.forget(sid)  # working again, gone, or answered: the hook state speaks again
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
