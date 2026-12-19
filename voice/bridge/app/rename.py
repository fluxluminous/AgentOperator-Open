"""Rename a session in Claude from the app or an agent, and remove or archive scratch sessions.

The name is Claude's own session title (the last `custom-title` record in the transcript,
mirrored by a running process). There are three routes, picked by who holds the session:

- never started (made in the app, no turn yet): the creation name in the bridge's metadata;
  Claude gets it after the first turn, as before.
- closed (no live process in `claude agents --json`): the Agent SDK's rename_session.
- live in a tmux pane the bridge relays into (this Mac or another): the literal command
  `/rename <name>` typed through the safe paste path, only when the session is idle and its
  input box is empty, read again right before typing, then confirmed from
  `claude agents --json`. An outside rename never reaches a running process.

Anything else live (the Claude desktop app, a bare terminal, two processes on one session)
is refused in plain words. When a live session cannot take the command right now, the caller
may ask for "rename when it is idle": one bounded, visible entry per session (15 minutes),
shown on the roster row as `rename_pending`, applied at the next idle moment.

Every rename, removal and archive is written to config/session_actions.jsonl with who asked.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
import unicodedata
from pathlib import Path
from typing import Any

from . import names as names_mod
from . import panesend as ps
from . import relay as relay_mod
from . import site
from .relay import RelaySession

log = logging.getLogger("fleetvoice.rename")

MAX_TITLE = 60
QUEUE_SECONDS = 15 * 60.0  # a "rename when idle" request gives up after this
QUEUE_MAX = 10
QUEUE_POLL = 5.0
FAILED_SHOWN_SECONDS = 15 * 60.0  # a waiting rename that gave up stays on its row this long
CONFIRM_SECONDS = 20.0  # how long Claude gets to show the new name after Enter
CONFIRM_POLL = 1.0
ENTER_RETRY_AT = (2.0, 6.0)  # Enter again, only while our own command still sits in the box
# What may be typed into a running session's box: letters, digits, spaces and plain marks.
# Others (@ opens a file menu, # and ! and / start modes) only go through the closed route.
TYPE_SAFE = re.compile(r"[\w .,'()&+:\-]+")

WHY = {
    "busy": "it is working",
    "typed": "someone has text in its box",
    "prompt": "a question or menu is showing in its terminal",
    "sending": "a message is on its way to it",
    "locked": "another sender is typing into its terminal",
}


class RenameError(Exception):
    """A plain refusal. code: why; wait: True when the same request can work at the next
    idle moment (so "rename when it is idle" is offered)."""

    def __init__(self, message: str, code: str = "refused", status: int = 409, wait: bool = False, **extra: Any):
        super().__init__(message)
        self.message, self.code, self.status, self.wait, self.extra = message, code, status, wait, extra


def clean_title(name: Any) -> str:
    """One line, 1 to 60 characters, no control characters, not starting with / or !."""
    s = "" if name is None else str(name)
    if any(unicodedata.category(c).startswith("C") for c in s):
        raise RenameError("A name is one line of plain text, with no control characters.", "bad_name", 400)
    s = re.sub(r"\s+", " ", s).strip()
    if not s:
        raise RenameError("A name cannot be empty.", "bad_name", 400)
    if len(s) > MAX_TITLE:
        raise RenameError(f"A name can be at most {MAX_TITLE} characters (this one is {len(s)}).", "bad_name", 400)
    if s[0] in "/!":
        raise RenameError("A name cannot start with / or !.", "bad_name", 400)
    return s


def name_warnings(title: str, rows: list[dict], names: dict, row: dict) -> list[dict]:
    """Close calls with other sessions' names and nicknames, app words and everyday words
    (names.py, as the nicknames sheet shows them). Never blocks: Claude allows two sessions
    one name."""
    key = row.get("name_key") or names_mod.name_key(row)
    sid = row.get("session_id")
    out = []
    for w, who, kind in names_mod._others(rows, names, key, sid):
        if names_mod.norm(w) == names_mod.norm(title):
            out.append({"word": title, "against": w, "session": who, "kind": "session", "why": "same",
                        "what": kind})
    return out + names_mod.warnings(title, [], rows, names, key, sid)


def turn_count(path: Path | None) -> int:
    """User and assistant records in a transcript (0 for no file)."""
    if not path:
        return 0
    n = 0
    try:
        with open(path, "rb") as f:
            for line in f:
                if b'"type":"user"' in line or b'"type":"assistant"' in line \
                        or b'"type": "user"' in line or b'"type": "assistant"' in line:
                    n += 1
    except OSError:
        return 0
    return n


def audit(mgr, action: str, sid: str, by: str, outcome: str, **extra: Any) -> None:
    rec = {"ts": time.time(), "action": action, "session": sid, "by": by or "?", "outcome": outcome,
           **{k: v for k, v in extra.items() if v is not None}}
    log.info("%s session=%s by=%s outcome=%s %s", action, sid, by or "?", outcome,
             " ".join(f"{k}={v!r}" for k, v in extra.items() if v is not None))
    try:
        mgr.config_dir.mkdir(parents=True, exist_ok=True)
        with open(mgr.config_dir / "session_actions.jsonl", "a") as f:
            f.write(json.dumps(rec) + "\n")
    except OSError as e:
        log.warning("session_actions.jsonl write failed: %r", e)


# --------------------------------------------------------------------------
# The SDK calls (replaced in tests)
# --------------------------------------------------------------------------
def sdk_rename(sid: str, title: str, cwd: str | None) -> None:
    from claude_agent_sdk import rename_session

    rename_session(sid, title, cwd)


def sdk_title(sid: str, cwd: str | None) -> str | None:
    from claude_agent_sdk import get_session_info

    info = get_session_info(sid, cwd)
    return getattr(info, "custom_title", None) if info else None


# --------------------------------------------------------------------------
# Live route: type /rename into an idle pane with an empty box
# --------------------------------------------------------------------------
def _screen_block(screen: str) -> str | None:
    """Why this captured pane cannot take a command now (a WHY code), or None."""
    if not screen:
        return "prompt"
    state = ps.prompt_state(screen)
    if state == "none":
        return "prompt"
    if state == "typed":
        return "typed"
    if ps.session_busy(screen):
        return "busy"
    return None


def _not_now(name: str, code: str) -> RenameError:
    return RenameError(f"{name} cannot be renamed right now: {WHY[code]}.", code, 409, wait=True)


async def type_rename(mgr, sid: str, title: str, label: str, tmux, pane: str, agents_fn, local: bool,
                      confirm_s: float = CONFIRM_SECONDS, sleep=asyncio.sleep) -> None:
    """Type `/rename <title>` into the pane and confirm Claude took it. Raises RenameError."""
    if not TYPE_SAFE.fullmatch(title):
        raise RenameError(
            f"{label} is running, and this name has characters that cannot be typed safely into a running "
            "session (use letters, digits, spaces and . , ' ( ) & + : -). Pick a plainer name, or rename it "
            "in Claude.", "unsafe_name", 400)
    command = f"/rename {title}"

    def entry(agents):
        return next((a for a in agents or [] if a.get("sessionId") == sid), None)

    try:
        a = entry(await agents_fn())
    except Exception as e:  # noqa: BLE001
        raise RenameError(f"Cannot tell whether {label} is idle ({getattr(e, 'message', e)}), so nothing was typed.",
                          "unknown", 503)
    if not a:
        raise RenameError(f"{label} is no longer running. Try again: it can be renamed while closed.", "gone")
    if a.get("status") != "idle":
        raise _not_now(label, "busy")
    s = mgr.sessions.get(sid)
    if isinstance(s, RelaySession) and s.turn is not None:
        raise _not_now(label, "busy")
    if mgr.delivery.pending(sid):
        raise _not_now(label, "sending")
    if not await tmux.alive(pane):
        raise RenameError(f"{label}'s terminal pane is gone. Refresh the list and try again.", "gone")
    lock = None
    if local:
        lock = await asyncio.to_thread(ps.lock_acquire, pane, 3.0, relay_mod.PANE_LOCK_DIR)
        if lock is None:
            raise _not_now(label, "locked")
    try:
        why = _screen_block(await tmux.capture(pane))
        if why:
            raise _not_now(label, why)
        await sleep(0.3)
        why = _screen_block(await tmux.capture(pane))  # read again right before typing
        if why:
            raise _not_now(label, why)
        await tmux.send_text(pane, command)
        await sleep(0.3)
        await tmux.send_key(pane, "Enter")
        t0 = time.monotonic()
        retries = list(ENTER_RETRY_AT)
        while time.monotonic() - t0 < confirm_s:
            await sleep(CONFIRM_POLL)
            try:
                a = entry(await agents_fn())
            except Exception:  # noqa: BLE001  (a slow or failed read: look again)
                a = None
            if a and (a.get("name") or "").strip() == title:
                return
            el = time.monotonic() - t0
            if retries and el >= retries[0]:
                retries.pop(0)
                if ps.is_ours(ps.box_text(await tmux.capture(pane)), command):
                    await tmux.send_key(pane, "Enter")
        if ps.is_ours(ps.box_text(await tmux.capture(pane)), command):
            if site.stock_operator():
                raise RenameError(f'"{command}" is waiting in {label}\'s message box, not sent yet. '
                                  "Tap Send it on its card, or clear it there.", "stuck", 502)
            raise RenameError(f'"{command}" is typed in {label}\'s terminal, but Enter did not send it. '
                              "Press Enter there, or clear the box.", "stuck", 502)
        if site.stock_operator():
            raise RenameError(f"The new name was sent to {label}, but Claude still shows the old name. "
                              "Ask the operator to check it.", "unconfirmed", 502)
        raise RenameError(f"/rename was typed into {label}, but Claude still shows the old name. "
                          "Check it in its terminal.", "unconfirmed", 502)
    finally:
        ps.lock_release(lock)


# --------------------------------------------------------------------------
# The Claude app title (Remote Control) does not always follow
# --------------------------------------------------------------------------
# After an account change Claude suppresses a session's history on Remote Control
# (`noHistoryBackfill` on its `bridge-session` transcript record) and then drops every /rename
# for the Claude app title; only `/remote-control <name>` after a disconnect sets it (LESSONS
# 2026-12-01). Doing that from here would mean driving Claude's own Remote Control menu, so the
# answer says it plainly with the one-line fix instead of claiming the app title changed.
def remote_title_stuck(path) -> bool:
    """True when the session's last Remote Control record has noHistoryBackfill."""
    if not path:
        return False
    last = None
    try:
        with open(path, "rb") as f:
            for line in f:
                if b'"bridge-session"' in line[:60]:
                    last = line
    except OSError:
        return False
    try:
        return bool(last) and json.loads(last).get("noHistoryBackfill") is True
    except ValueError:
        return False


def remote_title_note(mgr, sid: str, row: dict, title: str) -> str | None:
    """The plain warning for a live session on this Mac whose Claude app title a rename
    cannot reach, else None."""
    if not row.get("live") or (row.get("machine") or mgr.machine) != mgr.machine:
        return None
    cwd = row.get("cwd") or (mgr.meta.get(sid) or {}).get("cwd")
    if not remote_title_stuck(mgr.relay_file_finder(sid, cwd)):
        return None
    return ("Claude's own name is set, but the Claude app title does not follow a rename for this session "
            "(its Remote Control started after an account change). To fix it, at an empty prompt in its pane: "
            f'/remote-control, choose "Disconnect this session", then /remote-control {title}')


# --------------------------------------------------------------------------
# Rename
# --------------------------------------------------------------------------
def _queue(mgr) -> dict[str, dict]:
    if not hasattr(mgr, "rename_queue"):
        mgr.rename_queue = {}
    return mgr.rename_queue


def _row(rows: list[dict], sid: str) -> dict | None:
    return next((r for r in rows if r.get("session_id") == sid), None)


async def _find(mgr, sid: str) -> tuple[str, dict, list[dict]]:
    sid = mgr.resolve(sid)
    mgr._sdk_cache = (0.0, mgr._sdk_cache[1])  # a closed session's current title, not one 20 s old
    rows = await mgr.roster(archived=True)
    row = _row(rows, sid)
    if row is None and sid in mgr.meta:  # collapsed into a same-named row, or not listed
        m = mgr.meta[sid]
        row = {"session_id": sid, "name": m.get("name"), "cwd": m.get("cwd"), "live": False,
               "machine": mgr.machine, "scratch": True}
    if row is None:
        raise RenameError(f"Unknown session {sid}.", "unknown_session", 404)
    return sid, row, rows


async def _apply(mgr, sid: str, row: dict, title: str) -> str:
    """Do the rename by the right route; returns the route. Raises RenameError."""
    label = row.get("name") or sid[:8]
    meta = mgr.meta.get(sid)
    cwd = row.get("cwd") or (meta or {}).get("cwd")
    finder = mgr.relay_file_finder

    def set_meta():
        if meta is not None:
            meta["name"] = title
            mgr._save_meta()
        s = mgr.sessions.get(sid)
        if s is not None and not isinstance(s, RelaySession):
            s.name = title

    if (row.get("machine") or mgr.machine) != mgr.machine:
        info = mgr.remote_index.get(sid)
        if not info:
            raise RenameError(f"{label} runs on {row.get('machine')} outside Agent Operator, so the app cannot reach it. "
                              "Rename it in Claude there.", "not_reachable")
        from . import remote as remote_mod

        async def agents_fn():
            return await mgr.remote_agents(info["machine"])
        await type_rename(mgr, sid, title, label, remote_mod.RemoteTmux(info["target"]), info["pane"],
                          agents_fn, local=False)
        return "typed"

    if meta and meta.get("pending") and not await asyncio.to_thread(finder, sid, cwd):
        set_meta()  # never had a turn: Claude gets the name after its first one
        return "pending"

    try:
        agents = await mgr.agents_fetcher()
    except Exception as e:  # noqa: BLE001
        raise RenameError(f"Cannot tell whether {label} is running ({getattr(e, 'message', e)}), so it was "
                          "not renamed.", "unknown", 503)
    from .sessions import _pid_alive, is_own_pid

    procs = [a for a in agents if a.get("sessionId") == sid and isinstance(a.get("pid"), int)
             and _pid_alive(a["pid"])]
    if len(procs) > 1:
        raise RenameError(f"{label} is open in two places at once. Close one of them, then rename.", "two_owners")
    s = mgr.sessions.get(sid)
    ours = bool(procs) and is_own_pid(procs[0]["pid"], mgr.own_pids())
    if procs and not ours:
        pane = (await mgr.relay_panes(agents)).get(sid)
        if not pane:
            raise RenameError(f"{label} is open outside a terminal the app can reach (the Claude desktop app or a "
                              "bare terminal). Rename it in Claude.", "not_reachable")
        await type_rename(mgr, sid, title, label, mgr.tmux, pane, mgr.agents_fetcher, local=True)
        return "typed"
    if procs and (s is None or isinstance(s, RelaySession)):
        raise RenameError(f"{label} is running in a process the app cannot reach. Rename it in Claude.",
                          "not_reachable")
    if s is not None and not isinstance(s, RelaySession) and s.task and not s.task.done():
        # The bridge's own process holds it (a scratch session): let it go while idle, then
        # rename the closed session; it comes back on the next message under the new name.
        if s.turn is not None or not s.queue.empty() or mgr.delivery.pending(sid):
            raise _not_now(label, "busy")
        await mgr.detach(sid)
    path = await asyncio.to_thread(finder, sid, cwd)
    if not path:
        raise RenameError(f"{label} has no conversation on this Mac to rename.", "no_transcript", 404)
    try:
        await asyncio.to_thread(mgr.sdk_rename, sid, title, cwd)
        got = await asyncio.to_thread(mgr.sdk_title, sid, cwd)
    except Exception as e:  # noqa: BLE001
        raise RenameError(f"Claude could not rename {label}: {e}", "sdk_failed", 502)
    if (got or "").strip() != title:
        raise RenameError(f"The rename of {label} was written, but Claude reads the name as {got!r}.",
                          "unconfirmed", 502)
    set_meta()
    mgr._sdk_cache = (0.0, mgr._sdk_cache[1])
    return "closed"


async def rename(mgr, sid: str, name: Any, by: str = "", when_idle: bool = False, why: str = "") -> dict:
    """Rename a session in Claude. Returns {session_id, name, old, renamed, route, warnings};
    with when_idle and a session that cannot take it now: {queued: true, reason, until}.
    why: the caller's reason, written with every audit line of it (the name check's, namecheck.py)."""
    title = clean_title(name)
    sid, row, rows = await _find(mgr, sid)
    old = row.get("name")
    warns = name_warnings(title, rows, mgr.names.load(), row)
    out = {"session_id": sid, "name": title, "old": old, "machine": row.get("machine"), "warnings": warns}
    note = await asyncio.to_thread(remote_title_note, mgr, sid, row, title)
    if note:
        out["remote_title_note"] = note
    if old == title and row.get("name_source") == "claude":
        return dict(out, renamed=False, route="unchanged")
    try:
        route = await _apply(mgr, sid, row, title)
    except RenameError as e:
        if e.wait and when_idle:
            q = _queue(mgr)
            if sid not in q and len(q) >= QUEUE_MAX:
                raise RenameError("Too many renames are already waiting. Try again later.", "queue_full", 429)
            now = time.time()
            q[sid] = {"name": title, "old": old, "by": by, "asked": now, "until": now + QUEUE_SECONDS,
                      "reason": WHY.get(e.code, e.message), "code": e.code,
                      **({"why": why} if why else {})}
            audit(mgr, "rename", sid, by, "queued", old=old, new=title, why=e.code, reason=why or None)
            _ensure_runner(mgr)
            return dict(out, renamed=False, queued=True, reason=q[sid]["reason"], code=e.code,
                        until=int(q[sid]["until"] * 1000))
        audit(mgr, "rename", sid, by, "refused", old=old, new=title, why=e.code, reason=why or None)
        raise
    _queue(mgr).pop(sid, None)
    audit(mgr, "rename", sid, by, "renamed", old=old, new=title, route=route, machine=row.get("machine"),
          reason=why or None)
    remember(mgr, sid, old, title)
    follow_expected(mgr, sid, title, row.get("machine"), by)
    return dict(out, renamed=True, route=route)


# --------------------------------------------------------------------------
# A confirmed rename shows at once
# --------------------------------------------------------------------------
# Claude confirmed the new name, but a read of its records can still be older than that: another
# Mac's sessions come from a probe up to REMOTE_TTL old (longer while that Mac is slow), and a
# probe already on its way when /rename went in lands with the old name. The list then showed the
# old name again right after "Renamed to ..." (2026-11-19). Claude stays the source: the cached
# probe gets the confirmed name, and for a short while a row that still reads the OLD name is
# shown with the new one. A row that reads anything else (renamed again in Claude) is left alone.
RECENT_SECONDS = 120.0
NAME_CHECK = "name-check"  # who the name check's renames are by (namecheck.py)


FLEET_PY = Path(__file__).resolve().parents[3] / "fleet" / "fleet.py"


def _run_expected_name(args: list[str]) -> None:
    """fleet.py expected-name ..., in the background (tests replace it)."""
    import subprocess
    import sys
    try:
        subprocess.Popen(["nice", "-n", "10", sys.executable, str(FLEET_PY), "expected-name", *args],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    except OSError as e:
        log.warning("expected-name after rename not run: %r", e)


expected_name_runner = _run_expected_name


def follow_expected(mgr, sid: str, title: str, machine: str | None, by: str = "") -> None:
    """A confirmed rename through the fleet (the app, rename_session, an agent's request) makes the
    new name the agent's expected one on its own Mac (fleet.py expected-name: registry "title",
    the old name kept as a former one), so the name check never reports it as a mismatch later
    ("is named 'The Bright Beacon' in Claude, but its expected name is 'Beacon Project'", 2026-12-17).
    The name check's own corrections already go to the expected name and are left out."""
    if by == NAME_CHECK or not title:
        return
    args = [sid, title, "--by", (by or "app")[:80], "--why", "renamed through the fleet's rename route"]
    if machine and machine != getattr(mgr, "machine", None):
        args += ["--machine", machine]
    expected_name_runner(args)


def remember(mgr, sid: str, old: str | None, title: str) -> None:
    now = time.time()
    mgr.recent_renames = {k: v for k, v in getattr(mgr, "recent_renames", {}).items() if v["until"] > now}
    mgr.recent_renames[sid] = {"old": old, "name": title, "until": now + RECENT_SECONDS}
    for cache in (getattr(mgr, "remote_cache", {}), getattr(mgr, "_remote_good", {})):
        for d in cache.values():
            for a in (d or {}).get("agents") or []:
                if isinstance(a, dict) and a.get("sessionId") == sid:
                    a["name"], a["nameSource"] = title, "user"
    for r in mgr._last_rows:
        if r.get("session_id") == sid:
            r["name"], r["name_source"] = title, "claude"


def hold_names(mgr, rows: list[dict]) -> list[dict]:
    """Roster pass (before nicknames): a row that still reads a just-renamed session's old name
    shows the confirmed new one (remember)."""
    recent = getattr(mgr, "recent_renames", None)
    if not recent:
        return rows
    now = time.time()
    for r in rows:
        e = recent.get(r.get("session_id"))
        if not e or e["until"] <= now or r.get("name") == e["name"] or r.get("name") != e["old"]:
            continue
        r["name"], r["name_source"] = e["name"], "claude"
        r["aliases"] = list(dict.fromkeys([e["name"], *(r.get("aliases") or [])]))
    return rows


def cancel(mgr, sid: str, by: str = "") -> dict:
    e = _queue(mgr).pop(mgr.resolve(sid), None)
    if e:
        audit(mgr, "rename", sid, by, "cancelled", old=e.get("old"), new=e.get("name"))
    return {"session_id": sid, "cancelled": bool(e)}


def _ensure_runner(mgr) -> None:
    t = getattr(mgr, "_rename_runner", None)
    if t is None or t.done():
        mgr._rename_runner = asyncio.create_task(_run_queue(mgr), name="rename-when-idle")


async def run_queue_once(mgr) -> None:
    q = _queue(mgr)
    for sid, e in list(q.items()):
        if time.time() >= e["until"]:
            q.pop(sid, None)
            mgr.rename_results = {**getattr(mgr, "rename_results", {}),
                                  sid: {"name": e["name"], "outcome": "expired", "at": time.time(), "by": e.get("by"),
                                        "reason": f"never idle in {int(QUEUE_SECONDS // 60)} minutes: {e['reason']}"}}
            audit(mgr, "rename", sid, e.get("by", ""), "expired", old=e.get("old"), new=e["name"], why=e.get("code"),
                  reason=e.get("why"))
            continue
        try:
            _, row, _rows = await _find(mgr, sid)
            route = await _apply(mgr, sid, row, e["name"])
        except RenameError as err:
            if err.wait:
                e["reason"], e["code"] = WHY.get(err.code, err.message), err.code
                continue
            q.pop(sid, None)
            mgr.rename_results = {**getattr(mgr, "rename_results", {}),
                                  sid: {"name": e["name"], "outcome": "failed", "at": time.time(), "reason": err.message,
                                        "by": e.get("by")}}
            audit(mgr, "rename", sid, e.get("by", ""), "failed", old=e.get("old"), new=e["name"], why=err.code,
                  reason=e.get("why"))
            continue
        except Exception as err:  # noqa: BLE001
            log.warning("queued rename %s failed: %r", sid, err)
            continue
        q.pop(sid, None)
        remember(mgr, sid, e.get("old"), e["name"])
        follow_expected(mgr, sid, e["name"], row.get("machine"), e.get("by", ""))
        mgr.rename_results = {**getattr(mgr, "rename_results", {}),
                              sid: {"name": e["name"], "outcome": "renamed", "at": time.time(), "route": route}}
        audit(mgr, "rename", sid, e.get("by", ""), "renamed", old=e.get("old"), new=e["name"], route=route,
              queued=True, reason=e.get("why"))


async def _run_queue(mgr) -> None:
    while _queue(mgr):
        await asyncio.sleep(QUEUE_POLL)
        await run_queue_once(mgr)


def status(mgr, sid: str) -> dict:
    """The waiting rename for a session, and how the last queued one ended."""
    sid = mgr.resolve(sid)
    e = _queue(mgr).get(sid)
    return {"session_id": sid, "pending": _pending_view(e) if e else None,
            "last": getattr(mgr, "rename_results", {}).get(sid)}


def _pending_view(e: dict) -> dict:
    return {"name": e["name"], "by": e.get("by") or None, "reason": e.get("reason"),
            "until": int(e["until"] * 1000)}


def annotate(mgr, rows: list[dict], archived: bool = False) -> list[dict]:
    """Roster pass: drop archived (hidden) scratch sessions unless asked for; put a waiting
    rename on its row."""
    q = _queue(mgr)
    results = getattr(mgr, "rename_results", {})
    now = time.time()
    out = []
    for r in rows:
        hidden = bool((mgr.meta.get(r.get("session_id")) or {}).get("hidden"))
        if hidden and not archived and not r.get("live"):
            continue
        if hidden:
            r["archived"] = True
        e = q.get(r.get("session_id"))
        if e:
            r["rename_pending"] = _pending_view(e)
        last = results.get(r.get("session_id"))
        if not e and last and last.get("outcome") in ("failed", "expired") and now - last["at"] < FAILED_SHOWN_SECONDS \
                and last.get("by") != NAME_CHECK:  # the name check's own: reported to OperatorLab, not shown
            # a "rename when it is idle" that gave up: the page says so once (never silent)
            r["rename_failed"] = {"name": last["name"], "reason": last.get("reason"), "at": int(last["at"] * 1000)}
        out.append(r)
    return out


# --------------------------------------------------------------------------
# Remove an empty scratch session; archive one with content
# --------------------------------------------------------------------------
def _in_scratch(mgr, cwd: str | None) -> bool:
    real = os.path.realpath(cwd) if cwd else ""
    return bool(real) and real.startswith(str(mgr.scratch_root) + os.sep)


async def remove(mgr, sid: str, by: str = "", archive: bool = False) -> dict:
    """Remove a scratch session that has no turns yet (its entry and its empty folder). One
    with content is never deleted: refused, or with archive=True hidden from the list
    (`hidden` in bridge_sessions.json; POST .../unarchive brings it back)."""
    sid, row, _rows = await _find(mgr, sid)
    label = row.get("name") or sid[:8]
    meta = mgr.meta.get(sid)
    cwd = (meta or {}).get("cwd") or row.get("cwd")
    if (row.get("machine") or mgr.machine) != mgr.machine or not (meta or _in_scratch(mgr, cwd)):
        audit(mgr, "remove", sid, by, "refused", name=label, why="not_scratch")
        raise RenameError(f"{label} is not a scratch session made in the app, so it is not removed here.",
                          "not_scratch", 403)
    s = mgr.sessions.get(sid)
    if row.get("live") and row.get("owner") == "terminal" or isinstance(s, RelaySession):
        audit(mgr, "remove", sid, by, "refused", name=label, why="open_in_terminal")
        raise RenameError(f"{label} is open in a terminal. Close it there first.", "open_in_terminal")
    if (s is not None and (s.turn is not None or not s.queue.empty())) or mgr.delivery.pending(sid):
        audit(mgr, "remove", sid, by, "refused", name=label, why="busy")
        raise RenameError(f"{label} has a message on its way or is working. Try again when it is idle.", "busy")
    path = await asyncio.to_thread(mgr.relay_file_finder, sid, cwd)
    turns = await asyncio.to_thread(turn_count, path)
    if turns and not archive:
        audit(mgr, "remove", sid, by, "refused", name=label, why="has_turns", turns=turns)
        raise RenameError(f"{label} has a conversation ({turns} messages), so it is not removed. It can be "
                          "archived (hidden from the list) instead.", "has_turns", turns=turns, can_archive=True)
    if s is not None:
        await mgr.detach(sid)
    mgr.hosted.drop(sid)  # removed or archived on purpose: never started again, never "resting"
    _queue(mgr).pop(sid, None)
    if turns or path:  # a transcript exists: keep it, hide the row
        m = mgr.meta.setdefault(sid, {"name": row.get("name"), "cwd": cwd, "pending": False,
                                      "created": (row.get("last_active") or time.time() * 1000) / 1000})
        m["hidden"] = True
        mgr._save_meta()
        audit(mgr, "archive", sid, by, "archived", name=label, turns=turns)
        return {"session_id": sid, "name": label, "removed": False, "archived": True, "turns": turns}
    mgr.meta.pop(sid, None)
    mgr._save_meta()
    try:
        if f"sid:{sid}" in mgr.names.load():
            mgr.names.put(f"sid:{sid}", [])
    except OSError:
        pass
    folder = False
    if _in_scratch(mgr, cwd):
        try:
            os.rmdir(os.path.realpath(cwd))  # only ever an empty folder
            folder = True
        except OSError:
            pass
    mgr._last_rows = [r for r in mgr._last_rows if r.get("session_id") != sid]
    audit(mgr, "remove", sid, by, "removed", name=label, folder_removed=folder)
    return {"session_id": sid, "name": label, "removed": True, "archived": False, "turns": 0,
            "folder_removed": folder}


def unarchive(mgr, sid: str, by: str = "") -> dict:
    sid = mgr.resolve(sid)
    m = mgr.meta.get(sid)
    if not m or not m.get("hidden"):
        raise RenameError(f"Session {sid} is not archived.", "not_archived", 404)
    m.pop("hidden", None)
    mgr._save_meta()
    audit(mgr, "unarchive", sid, by, "restored", name=m.get("name"))
    return {"session_id": sid, "name": m.get("name"), "archived": False}
