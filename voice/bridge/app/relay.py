"""Relay mode: talk to a session that a tmux terminal owns, without taking it over.

Sending: the user's text goes into the session's tmux pane as one bracketed paste, then
Enter, the same way fleet.py's wake_session does it (fleet/panesend.py, shared: reading
the pane, and when a message counts as submitted). One send at a time per session (and
per pane, with fleet). We type as soon as the input box is empty, even mid-turn (Claude
Code queues typed input as its next turn); we only wait while a human has half-typed
text in the box or a menu / permission prompt is up. Events: `typed` when the terminal
has it, `status` with state waiting / queued / thinking.

Receiving: we tail the session's JSONL transcript from its end at send time (never
reading the whole file), find our prompt's user record, then turn assistant text
into the usual WS events (turn_start, delta, sentence, turn_end). Claude Code only
writes an assistant message once it is complete, so sentences arrive per message,
not per token. Every prose block of the turn is spoken, in order, including text
written between tool calls, so what is heard matches the transcript exactly; tool
calls, tool results and thinking are never spoken (tool names are sent as `tool`
events). The turn ends on the transcript's `turn_duration` record.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import re
import shutil
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from .priority import norm_priority
from .chunker import SentenceChunker, shown_field
from . import phonemes
from . import fastack as fastack_mod
from . import procs
from . import quietmode
from . import shownnames
from . import panesend as ps
from . import images as images_mod
from .panesend import box_text, prompt_state, session_busy  # noqa: F401 (re-exported)
from .delivery import DELIVERED, FAILED, MAX_PENDING_S, REASONS, TYPING
from .models import unavailable_sentence
from .transcript import (ANSWERABLE, HAND_TOOLS, ROUND_TOOLS, TaskChain, answer_hop, relay_turn, compact_boundary, compaction_item, find_session_file,
                         is_compact_summary, is_harness_notification, prompt_origin)

log = logging.getLogger("fleetvoice.relay")

HOME = Path.home()
PERSONAS = HOME / ".agentoperator" / "fleet" / "personas.json"
TMUX = (shutil.which("tmux")
        or next((p for p in ("/opt/homebrew/bin/tmux", "/usr/local/bin/tmux")
                 if os.path.exists(p)), "tmux"))
READ_CAP = 4 << 20       # bytes read from the JSONL per poll
POLL = 0.25              # seconds between JSONL polls
# The follower reads the reply as it is written: a text block shows and its first sentence is
# asked for this soon after Claude Code writes it (0.25 s was 125 ms of wait on average, 2026-11-28).
FOLLOW_POLL = 0.1
HEADLINE_WORDS = 12     # a first block this short, after the quick line was heard, is a headline (no double line)
# ONE SPOKEN STATEMENT PER ROUND ANSWER (the owner, Dec 12, 2026, about 7:40 PM, after hearing three
# The cause: in a Lightning round answer he has already moved on, so the Speak-first
# headline is never heard live, and the agent's reply after round_ready (which tells it to write only
# "[quiet] Opening ready.") restated its earlier words. On a turn his round answer started (the page's
# app note, liveround.js liveNote): the headline is held and spoken only when it is the turn's only
# text; text written after round_ready lined up a next opening is shown, not spoken, when the turn
# already spoke before it; when the only text is after round_ready, it is the answer and is spoken.
# Never silenced: [needs you] or [attention], a question or "needs you" (quietmode.needs_him), a block
# or an error (ROUND_KEEP). Nothing leaves the chat: only speech changes.
ROUND_ANSWER_NOTE = " is answering the opening you gave for Lightning round"
ROUND_KEEP = re.compile(r"\b(?:blocked|failed|fails|error|errors|could ?n[o'’]t|did ?n[o'’]t go|not sent|is stuck)\b", re.I)
END_QUIET = 4.0          # end_turn seen and file quiet this long, with the agent idle: turn over
LATE_WINDOW = 900.0      # after "no reply yet", keep watching this long for a late reply
SLOW_AFTER = 20.0        # a message still on its way this long with no reason given: "slow"
PASTE_SETTLE = 3.0       # after a failed paste: the other Mac's command deadline (remote.py) runs out
PASTE_LOOK = 5.0         # ... then an empty box this long means the paste never landed

# Reading a pane and the submit policy are shared with fleet.py (fleet/panesend.py).
_ANSI = ps.ANSI
_RULE = ps.RULE
PROMPT_CHARS = ps.PROMPT_CHARS
PANE_LOCK_DIR = None  # None: panesend's default (~/.agentoperator/fleet/locks); tests point it elsewhere


# --------------------------------------------------------------------------
# tmux access (injectable for tests)
# --------------------------------------------------------------------------
ALIVE, GONE, UNKNOWN = "alive", "gone", "unknown"  # what a pane check found


class NotTyped(RuntimeError):
    """Typing failed before anything could reach the pane (tmux set-buffer): safe to type again."""


class PasteUnsure(RuntimeError):
    """The paste step failed (an ssh timeout may still have run it on the other Mac): the
    words may or may not be in the box. Look before doing anything else."""


async def pane_state(tmux: Any, pane: str) -> str:
    """tmux.pane_state when it has one; a bare alive() (unit fakes) answers ALIVE or GONE."""
    f = getattr(tmux, "pane_state", None)
    if f is not None:
        return await f(pane)
    return ALIVE if await tmux.alive(pane) else GONE


class Tmux:
    """Thin async wrapper over the tmux CLI."""

    def __init__(self, binary: str = TMUX):
        self.bin = binary

    async def _run(self, *args: str, timeout: float = 5) -> tuple[int, str]:
        try:
            proc = await asyncio.create_subprocess_exec(
                self.bin, *args, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE)
            out, _ = await procs.communicate(proc, timeout)  # killed and reaped on a timeout or cancel
        except (OSError, asyncio.TimeoutError) as e:
            log.debug("tmux %s failed: %r", args[:1], e)
            return 1, ""
        return proc.returncode or 0, out.decode("utf-8", "replace")

    async def list_panes(self) -> dict[int, str]:
        """{pane_pid: pane_id} for every pane on the default server."""
        rc, out = await self._run("list-panes", "-a", "-F", "#{pane_pid}\t#{pane_id}")
        panes: dict[int, str] = {}
        if rc != 0:
            return panes
        for line in out.splitlines():
            pid, _, pane = line.partition("\t")
            if pid.strip().isdigit() and pane:
                panes[int(pid)] = pane.strip()
        return panes

    async def windows(self) -> dict[str, str]:
        """{pane_id: window name} for windows whose name was set on purpose
        (automatic-rename off), eg "SproutBot"; auto names like "zsh" or "2.1.319" are skipped.
        Else the launch name of a fleet tmux session "so-<Name>" (launch_name)."""
        rc, out = await self._run("list-panes", "-a", "-F",
                                  "#{pane_id}\t#{automatic-rename}\t#{window_name}\t#{session_name}")
        names: dict[str, str] = {}
        if rc != 0:
            return names
        for line in out.splitlines():
            parts = line.split("\t", 3)
            if len(parts) >= 3:
                n = launch_name(parts[1], parts[2], parts[3] if len(parts) > 3 else "")
                if n:
                    names[parts[0]] = n
        return names

    async def alive(self, pane: str) -> bool:
        return pane in (await self.list_panes()).values()

    async def pane_state(self, pane: str) -> str:
        """ALIVE, GONE, or UNKNOWN when tmux could not be asked (a slow or unreachable Mac,
        an ssh timeout, tmux not answering). alive() reads a failed check as False; this
        never does (TideOS, 2026-11-18: one ssh timeout to bluemac read as "pane %0 is gone")."""
        rc, out = await self._run("list-panes", "-a", "-F", "#{pane_id}")
        ids = {x.strip() for x in out.splitlines() if x.strip()} if rc == 0 else set()
        if not ids:
            return UNKNOWN  # failed, or no panes at all (a running tmux server always has one)
        return ALIVE if pane in ids else GONE

    async def capture(self, pane: str) -> str:
        rc, out = await self._run("capture-pane", "-p", "-e", "-t", pane)
        return out if rc == 0 else ""

    async def send_text(self, pane: str, text: str) -> None:
        """One bracketed paste (never send-keys -l: past ~1 KB Claude Code drops the start).
        A failed set-buffer raises NotTyped (nothing reached the pane); a failed paste raises
        PasteUnsure (it may have, eg an ssh timeout after the other Mac ran it)."""
        for args in ps.paste_args(pane, text, f"ao-{uuid.uuid4().hex[:8]}"):
            rc, _ = await self._run(*args)
            if rc != 0:
                exc = NotTyped if args[0] == "set-buffer" else PasteUnsure
                raise exc(f"tmux {args[0]} to {pane} failed")

    async def send_key(self, pane: str, key: str) -> None:
        rc, _ = await self._run("send-keys", "-t", pane, key)
        if rc != 0:
            raise RuntimeError(f"tmux send-keys {key} to {pane} failed")


async def process_parents() -> dict[int, int]:
    """{pid: ppid} for every process (one `ps` call)."""
    try:
        proc = await asyncio.create_subprocess_exec(
            "ps", "-A", "-o", "pid=,ppid=", stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL)
        out, _ = await procs.communicate(proc, 5)
    except (OSError, asyncio.TimeoutError):
        return {}
    parents: dict[int, int] = {}
    for line in out.decode().splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
            parents[int(parts[0])] = int(parts[1])
    return parents


def pane_for_pid(pid: int, panes: dict[int, str], parents: dict[int, int],
                 max_depth: int = 12) -> str | None:
    """Walk pid's ancestry until it meets a tmux pane's shell (pane_pid)."""
    cur: int | None = pid
    for _ in range(max_depth):
        if cur is None or cur <= 1:
            return None
        if cur in panes:
            return panes[cur]
        cur = parents.get(cur)
    return None


_GENERIC = {"zsh", "bash", "sh", "fish", "claude", "node", "tmux", "python", "python3", "login"}


_HAND_TOOLS = HAND_TOOLS  # transcript.py: the fleet's live handoff tools


def hands_over(tool_name: str | None) -> bool:
    """A fleet live handoff tool (mcp__fleet__hand_to, ...): text after it in the turn is not spoken."""
    n = str(tool_name or "")
    return n.rsplit("__", 1)[-1] in _HAND_TOOLS


def round_answer_note(text: str | None) -> bool:
    """His message answers a Lightning round opening (the page's app note, liveround.js liveNote)."""
    return ROUND_ANSWER_NOTE in str(text or "")


def lines_up(tool_input: Any) -> bool:
    """A round_ready call that lined up a next opening (not nothing=true)."""
    i = tool_input if isinstance(tool_input, dict) else {}
    return bool(str(i.get("opening") or "").strip()) and not i.get("nothing")


def round_keep(mark: str | None, text: str, name: str | None = None) -> bool:
    """Never silenced on a round answer: [needs you] / [attention], a question or a wait on him, a
    block or an error."""
    return mark in ("needs", "attention") or bool(quietmode.needs_him(text, name)) or bool(ROUND_KEEP.search(str(text or "")))


def round_tool(tool_name: str | None) -> bool:
    """The live Lightning round's round_ready (transcript.ROUND_TOOLS): text after it in a turn he did
    not start is never lifted by its words (its prepare acknowledgement)."""
    return str(tool_name or "").rsplit("__", 1)[-1] in ROUND_TOOLS


def launch_name(auto: str, window: str, session: str = "") -> str | None:
    """A pane's name from tmux: its window name when set on purpose (automatic-rename "0"), else
    the name a fleet launch gave its tmux session ("so-OperatorLab" -> "OperatorLab"), else None.
    The launch name stands in when Claude's own title is missing or not his (2026-12-09)."""
    if str(auto).strip() == "0" and meaningful_name(window):
        return str(window).strip()
    s = str(session or "").strip()
    if s.startswith("so-") and meaningful_name(s[3:]):
        return s[3:]
    return None


def meaningful_name(name: str | None) -> bool:
    n = (name or "").strip()
    # Never the fleet's own nudge ("[fleet] You have 1 unread ...", a copied session's title).
    return bool(n) and n.lower() not in _GENERIC and not re.fullmatch(r"[\d.]+", n) and not ps.fleet_typed(n)


def personas(path: Path = PERSONAS) -> list[dict]:
    """Fleet persona registry entries: [{session_id, name, pane, cwd, title, title_map, replaces}].
    title: the agent's expected name (fleet/agentnames.py, written by the fleet's revive pass);
    title_map: that name came from the Mac's name map (a person chose it, so it wins over the
    agent's other own names, its persona name included);
    replaces: the session id it followed (lineage carry-over)."""
    try:
        reg = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError):
        return []
    return [persona_view(sid, e) for sid, e in reg.items() if isinstance(e, dict)]


def persona_view(sid: str, e: dict) -> dict:
    """One registry entry as the roster uses it (this Mac's registry and the probe's alike)."""
    return {"session_id": sid, "name": e.get("name"), "pane": e.get("pane"), "cwd": e.get("cwd"),
            "title": e.get("title") if isinstance(e.get("title"), str) else None,
            "title_map": e.get("title_map") is True,
            "replaces": e.get("replaces") if isinstance(e.get("replaces"), str) else None}


def _personas_panes(path: Path = PERSONAS) -> dict[str, str]:
    try:
        reg = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError):
        return {}
    return {sid: e["pane"] for sid, e in reg.items()
            if isinstance(e, dict) and isinstance(e.get("pane"), str)}


async def find_panes(agents: list[dict], own_pids: set[int], tmux: Tmux,
                     personas_path: Path = PERSONAS) -> dict[str, str]:
    """{session_id: pane_id} for live sessions running inside a tmux pane.

    Primary: the session's claude pid descends from a pane's shell pid. Fallback:
    the fleet persona registry (personas.json) names a pane that is still alive
    and whose process tree is not some other live session's.
    """
    panes = await tmux.list_panes()
    if not panes:
        return {}
    parents = await process_parents()
    out: dict[str, str] = {}
    for a in agents:
        sid, pid = a.get("sessionId"), a.get("pid")
        if not sid or not isinstance(pid, int) or pid in own_pids:
            continue
        pane = pane_for_pid(pid, panes, parents)
        if pane:
            out[sid] = pane
    claimed = set(out.values())
    live_sids = {a.get("sessionId") for a in agents}
    alive = set(panes.values())
    for sid, pane in _personas_panes(personas_path).items():
        if sid in live_sids and sid not in out and pane in alive and pane not in claimed:
            out[sid] = pane
    # A persona whose session id went stale (/clear) but whose pane and project dir
    # still match a live, unplaced session.
    try:
        reg = json.loads(personas_path.read_text())
    except (OSError, json.JSONDecodeError):
        reg = {}
    claimed = set(out.values())
    for a in agents:
        sid = a.get("sessionId")
        cwd = (a.get("cwd") or "").rstrip("/")
        if not sid or sid in out or not cwd or a.get("pid") in own_pids:
            continue
        for psid, e in reg.items():
            if (isinstance(e, dict) and psid not in live_sids and e.get("pane") in alive
                    and e["pane"] not in claimed and (e.get("cwd") or "").rstrip("/") == cwd):
                out[sid] = e["pane"]
                claimed.add(e["pane"])
                break
    return out


# --------------------------------------------------------------------------
# Terminal screen check (pure, unit tested): prompt_state, box_text and session_busy
# live in fleet/panesend.py, shared with fleet.py
# --------------------------------------------------------------------------
def _box_index(plain: list[str]) -> int | None:
    return ps.box_index(plain)


EFFORTS = ["low", "medium", "high", "xhigh", "max"]
EFFORT_WORDS = {"xhigh": "extra high"}
# A numbered row ("❯ 3.  Fable 5.2 ✔   For your..."); "↑"/"↓" mark a scrolled list and
# rows past 9 have two digits once "More models" is expanded.
_PICK_ROW = re.compile(r"^\s*(❯)?\s*(?:[↑↓]\s*)?(\d{1,2})\.\s+(.+?)(?:\s{2,}|$)")
# The "More models" row: ▸ collapsed, ▾ expanded, no number (2.1.321+). CLI 2.1.319 numbers
# it and says "Show 9 more" (collapsed) or "Hide" (expanded) after the label. Either way the
# row is a stop for Up/Down.
_MORE_ROW = re.compile(r"^\s*(❯)?\s*(?:[↑↓]\s*)?(?:([▸▾])|\d{1,2}\.)\s+More models\b(.*)$")
# A list longer than the pane: "… +3 models" stands for the rows that did not fit (2.1.322).
_HIDDEN_ROWS = re.compile(r"…\s*\+(\d+)\s+models?\b")
# How long the picker gets on a loaded Mac (2026-11-12, load average in the hundreds: keys
# took seconds to show, and a fixed 5 s wait gave up on a switch that was still going).
PICK_OPEN_S = 20.0     # /model typed: the picker opens
PICK_STEP_S = 8.0      # one key: the picker shows it
PICK_CONFIRM_S = 20.0  # "s": the confirmation line
PICK_CLOSE_S = 10.0    # Escape: the picker closes
PICK_POLL_S = 0.15


def _model_catalog(mgr):
    """The manager's ModelCatalog, or a fallback-only one (unit tests with a bare manager)."""
    cat = getattr(mgr, "models", None)
    if cat is None:
        from .models import ModelCatalog
        cat = ModelCatalog(Path("/nonexistent/models_cache.json"))
    return cat


# Permission modes, as Claude Code 2.1.x names them in the footer ("manual mode on",
# "accept edits on", "plan mode on", "auto mode on", "bypass permissions on"). Shift+Tab
# cycles manual, accept edits, plan, auto (bypass joins the cycle only in a session that
# was started with it enabled).
PERMISSION_MODES = {"default": "manual mode", "acceptEdits": "accept edits", "plan": "plan mode",
                    "auto": "auto mode", "bypassPermissions": "bypass permissions"}
_FOOTER = re.compile(r"(manual mode|accept edits|plan mode|auto mode|bypass permissions) on\b")


def permission_mode_of(screen: str) -> tuple[str, str] | None:
    """(mode key, footer text) from the last lines of a captured pane, or None."""
    plain = [_ANSI.sub("", ln) for ln in screen.splitlines()]
    for ln in reversed(plain[-8:]):
        m = _FOOTER.search(ln)
        if m:
            key = next(k for k, v in PERMISSION_MODES.items() if v == m.group(1))
            return key, ln.strip()
    return None


def parse_model_picker(screen: str) -> dict | None:
    """The /model picker on a captured pane: {rows: [(number, label)], at: index of the
    highlighted numbered row or None, effort: the slider's word (Low/Medium/...) or None,
    current: label of the highlighted row ("More models" for that row) or None,
    more: None, or {expanded, at} for the "More models" row}."""
    plain = [_ANSI.sub("", ln) for ln in screen.splitlines()]
    if not any("Select model" in ln for ln in plain):
        return None
    rows, at, effort, more, current, hidden = [], None, None, None, None, 0
    for ln in plain:
        m = _HIDDEN_ROWS.search(ln)
        if m:  # a pane too short for the list: "… +3 models" (2.1.322); rows past it scroll in
            hidden = int(m.group(1))
            continue
        m = _MORE_ROW.match(ln)
        if m:
            expanded = m.group(2) == "▾" or (m.group(2) is None and bool(re.search(r"\bHide\b", m.group(3))))
            more = {"expanded": expanded, "at": bool(m.group(1))}
            if m.group(1):
                current = "More models"
            continue
        m = _PICK_ROW.match(ln)
        if m:
            label = re.sub(r"\s*[✔✓]\s*$", "", m.group(3)).strip()
            if m.group(1):
                at = len(rows)
                current = label
            rows.append((int(m.group(2)), label))
            continue
        m = re.search(r"([A-Za-z ]+?) effort\b.*(?:adjust)", ln)
        if m:
            effort = m.group(1).strip().lower()
    scrolled = hidden > 0 or any(re.match(r"^\s*(?:❯\s*)?[↑↓]", ln) for ln in plain)
    return {"rows": rows, "at": at, "effort": effort, "current": current, "more": more,
            "hidden": hidden, "scrolled": scrolled}


def _picker_sig(p: dict | None):
    """What one key press changes in the picker: the highlight, the visible rows, the effort."""
    return None if p is None else (p["current"], tuple(p["rows"]), p["effort"], bool(p["more"] and p["more"]["expanded"]))


# After "s" in a conversation with a warm cache (2.1.322): "Switch model? / Your next response
# will be slower ... / ❯ 1. Yes, switch to Opus 5.5 / 2. No, go back". Escape there goes back
# to the picker.
_SWITCH_Q = re.compile(r"^\s*Switch model\?\s*$", re.M)
_SWITCH_YES = re.compile(r"^\s*(❯)?\s*(\d)\.\s+Yes, switch to (.+?)\s*$", re.M)


def _switch_yes(plain: str) -> tuple[str, str] | None:
    """(model label, key that answers Yes) when the "Switch model?" question is up, else None."""
    if not _SWITCH_Q.search(plain):
        return None
    m = _SWITCH_YES.search(plain)
    if not m:
        return None
    return m.group(3).strip(), "Enter" if m.group(1) else m.group(2)


def _effort_key(word: str | None) -> str | None:
    """The picker's effort word ("medium", "extra high") as an EFFORTS key ("xhigh"), or None."""
    w = (word or "").replace("(default)", "").strip().lower()
    w = {"extra high": "xhigh", "extra-high": "xhigh"}.get(w, w)
    return w if w in EFFORTS else None


def _is_label(row_label: str | None, want: str) -> bool:
    """Exact picker label match: "Opus 5" must not pick "Opus 5.5"."""
    return bool(row_label) and (row_label == want or row_label.startswith(want + " "))


# --------------------------------------------------------------------------
# JSONL tail (never reads the whole file)
# --------------------------------------------------------------------------
class JsonlTail:
    def __init__(self, path: Path | None, offset: int | None = None):
        self.path = path
        self.offset = offset if offset is not None else self._size()
        self.partial = b""
        self.last_growth = time.monotonic()

    def _size(self) -> int:
        try:
            return os.path.getsize(self.path) if self.path else 0
        except OSError:
            return 0

    def read_new(self, cap: int = READ_CAP) -> list[dict]:
        if not self.path:
            return []
        size = self._size()
        if size < self.offset:  # truncated or replaced: start over at its end
            self.offset, self.partial = size, b""
            return []
        if size == self.offset:
            return []
        with open(self.path, "rb") as f:
            f.seek(self.offset)
            chunk = f.read(min(cap, size - self.offset))
        self.offset += len(chunk)
        self.last_growth = time.monotonic()
        data = self.partial + chunk
        lines = data.split(b"\n")
        self.partial = lines.pop()  # incomplete last line (or b"")
        out = []
        for ln in lines:
            if not ln.strip():
                continue
            try:
                rec = json.loads(ln)
            except (json.JSONDecodeError, UnicodeDecodeError):
                continue
            if isinstance(rec, dict):
                out.append(rec)
        return out


# --------------------------------------------------------------------------
# Turn parsing from transcript records (pure, unit tested)
# --------------------------------------------------------------------------
def _norm(s: str) -> str:
    """Lowercase, punctuation dropped, whitespace collapsed (for matching prompts)."""
    return ps.norm(s)


def _user_text(rec: dict) -> str | None:
    """Prompt text of a real user record, or None for tool results / meta records."""
    if rec.get("type") != "user" or rec.get("isSidechain") or rec.get("isMeta"):
        return None
    content = (rec.get("message") or {}).get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        if any(isinstance(b, dict) and b.get("type") == "tool_result" for b in content):
            return None
        return "\n".join(b.get("text") or "" for b in content
                         if isinstance(b, dict) and b.get("type") == "text")
    return None


class RelayTurnParser:
    """Feed transcript records in order; yields actions for one relayed prompt.

    Actions: ("start",), ("tool", name), ("text", text), ("end", reason)
    """

    def __init__(self, sent_text: str):
        self.want = _norm(sent_text)[:60]
        self.started = False
        self.ended = False
        self.saw_end_turn = False

    def _is_ours(self, rec: dict, text: str) -> bool:
        t = _norm(text)
        if self.want and (t.startswith(self.want) or self.want in t):
            return True
        # Long pastes can be stored differently; accept a human-typed prompt.
        return rec.get("promptSource") in ("typed", "queued") and \
            (rec.get("origin") or {}).get("kind") == "human" and len(self.want) >= 60

    def feed(self, rec: dict) -> list[tuple]:
        if self.ended:
            return []
        acts: list[tuple] = []
        typ = rec.get("type")
        if not self.started:
            text = _user_text(rec)
            if text is None and rec.get("type") == "attachment":
                # Typed into a busy session, Claude Code may absorb the prompt into the
                # running turn as a queued_command attachment instead of a user record.
                a = rec.get("attachment") or {}
                if a.get("type") == "queued_command" and isinstance(a.get("prompt"), str):
                    text = a["prompt"]
            if text is not None and self._is_ours(rec, text):
                self.started = True
                acts.append(("start",))
            return acts
        if typ == "assistant" and not rec.get("isSidechain"):
            msg = rec.get("message") or {}
            stop = msg.get("stop_reason")
            for b in msg.get("content") or []:
                if not isinstance(b, dict):
                    continue
                bt = b.get("type")
                if bt in ("tool_use", "server_tool_use", "mcp_tool_use"):
                    acts.append(("tool", b.get("name") or "tool"))
                elif bt == "text" and (b.get("text") or "").strip():
                    acts.append(("text", b["text"]))
            if stop == "end_turn":
                self.saw_end_turn = True
        elif typ == "system" and rec.get("subtype") == "turn_duration":
            self.ended = True
            acts.append(("end", "done"))
        elif typ == "user":
            text = _user_text(rec) or ""
            if text.startswith("[Request interrupted"):
                self.ended = True
                acts.append(("end", "interrupted"))
        return acts


# --------------------------------------------------------------------------
# Relay session (same surface the manager uses for SDK-owned sessions)
# --------------------------------------------------------------------------
@dataclass
class RelayTurn:
    turn_id: str
    chunker: SentenceChunker = field(default_factory=SentenceChunker)
    index: int = 0
    texts: list[str] = field(default_factory=list)
    tools: list[str] = field(default_factory=list)  # tool calls seen so far (turn_open)
    status: str | None = None  # last relay status: waiting | queued | thinking
    interrupted: bool = False
    stopped: bool = False  # a Stop was confirmed: the reply loop ends now (stoptask.py)
    done: asyncio.Event = field(default_factory=asyncio.Event)
    mode: Any = None  # quietmode.TurnMode: quiet or not, from its first text block (Follower)
    handed: bool = False  # the turn called hand_to / hand_back / hand_ready: what it writes after is not spoken
    tool_seen: bool = False  # a tool call came in this turn (a headline is text before any)
    held: list | None = None  # a headline's sentences, held while the quick line was heard (fastack.py)
    round_answer: bool = False  # his message was a Lightning round answer (ROUND_ANSWER_NOTE)
    lined_up: bool = False  # round_ready lined up a next opening in this turn
    spoke_before: bool = False  # words other than the headline were spoken before that


class RelaySession:
    relay = True

    def __init__(self, mgr: Any, session_id: str, cwd: str, name: str | None, pane: str,
                 tmux: Tmux, reply_timeout: float = 120.0, busy_wait: float = 300.0,
                 file_finder: Callable[[str, str | None], Path | None] = find_session_file,
                 tail_factory: Callable[[], Any] | None = None,
                 status_fetcher: Callable[[], Any] | None = None,
                 machine: str | None = None):
        self.mgr = mgr
        # Remote sessions (another Mac): a started remote tail and that machine's agents.
        self.tail_factory = tail_factory
        self.status_fetcher = status_fetcher
        self.machine = machine
        self.session_id = session_id
        self.cwd = cwd
        self.name = name
        self.pane = pane
        self.tmux = tmux
        self.reply_timeout = reply_timeout
        self.busy_wait = busy_wait
        self.file_finder = file_finder
        self.queue: asyncio.Queue = asyncio.Queue()
        self.task: asyncio.Task | None = None
        self.ready = asyncio.Event()
        self.stop = asyncio.Event()
        self.idle = asyncio.Event()
        self.idle.set()
        self.attached = False
        self.client = None
        self.child_pid: int | None = None  # the terminal owns the process, not us
        self.turn: RelayTurn | None = None
        self.connect_error: str | None = None
        self.new = False
        self.last_activity = mgr.clock()
        self.stats: list[dict] = []  # per-turn timings, newest last
        self._claims: list[tuple] = []  # prompts the relay typed: (normalized, time, turn_id)
        self.turn_text_seen: set[str] = set()  # relay turns the follower has streamed text for
        self.follow_done: dict[str, asyncio.Event] = {}  # relay turn -> follower ended it
        self.last_voice_at = 0.0  # when the relay last typed a message for the owner (monotonic)
        self.followup_spent = False  # a follow-up was spoken since that message (Follower)
        self.follower: Follower | None = None
        self.follow = True
        self.page_ended: str | None = None  # the last turn the follower sent turn_end for
        # Delivery: a turn waiting on the terminal (unsent text, a menu) blocks the queue
        # behind it but is never given up on; `blocked` keeps it out of the drain's wait.
        self.blocked = False
        self._wait_code: str | None = None  # what holds the front message ("menu", "unsent_text")
        self._front: list[tuple[str, str]] = []  # turns to try again before the queue (in order)
        self._typing: set[str] = set()  # turns whose text has started going into the pane
        self.prompt_seen: set[str] = set()  # turns whose prompt the transcript shows (follower)
        self._typed_due: dict[str, bool] = {}  # turn -> busy, until its "typed" event is sent
        # Replies still being followed after his next message was typed (see _type_and_follow).
        self._trails: dict[str, tuple[asyncio.Task, RelayTurn]] = {}

    def _typed(self, turn_id: str) -> None:
        """The "typed" event (old pages: chime, latency, flash), once, the moment the turn is
        delivered: by the box letting go or by the follower seeing the prompt, whichever is
        first. Sent only from _confirm's loop it came up to 0.3 s late, after the reply's
        turn_end when the reply was quick or the event loop was slow."""
        if turn_id in self._typed_due:
            busy = self._typed_due.pop(turn_id)
            self._emit({"type": "typed", "turn_id": turn_id, "pane": self.pane, "busy": busy})

    def claim(self, text: str, turn_id: str | None = None) -> None:
        now = time.monotonic()
        self.last_voice_at = now
        self.followup_spent = False
        self._claims = [c for c in self._claims if now - c[1] < 900] + [(_norm(text)[:60], now, turn_id)]

    def claims(self, text: str, keep: bool = False):
        """The turn id (or True) if `text` is a prompt this relay typed (once; `keep` only
        looks, for a prompt queued while busy that comes back as a user record later)."""
        n = _norm(ps.unwrap_paste(text))
        for i, (c, _, tid) in enumerate(self._claims):
            if c and (n.startswith(c) or c in n[:400]):
                if not keep:
                    del self._claims[i]
                return tid or True
        return None

    async def _open_follow_tail(self):
        if self.tail_factory:
            return await self.tail_factory()
        path = await asyncio.to_thread(self.file_finder, self.session_id, self.cwd)
        return JsonlTail(path)

    def start(self) -> None:
        self.attached = True
        self.ready.set()
        self.task = asyncio.create_task(self._runner(), name=f"relay-{self.session_id[:8]}")
        if self.follow:
            self.follower = Follower(self, self._open_follow_tail)
            self.follower.start()
        log.info("relay attached %s (pane %s, cwd=%s)", self.session_id, self.pane, self.cwd)

    # -- helpers --------------------------------------------------------------
    def _emit(self, ev: dict) -> None:
        if ev.get("type") in ("turn_end", "alert"):
            ev["priority"] = norm_priority(ev.get("priority"))
        self.mgr.broadcast(self.session_id, ev)

    def _sentences(self, sents: list[str]) -> None:
        t = self.turn
        for s in sents:
            self._emit({"type": "sentence", "turn_id": t.turn_id, "index": t.index, "text": s,
                        **phonemes.fields(s), **shown_field(s)})
            t.index += 1

    def _begin(self, turn_id: str) -> RelayTurn:
        self.turn = RelayTurn(turn_id)
        self.idle.clear()
        self._emit({"type": "turn_start", "turn_id": turn_id})
        return self.turn

    def _text(self, text: str) -> None:
        t = self.turn
        if t.texts:
            self._emit({"type": "delta", "turn_id": t.turn_id, "text": "\n\n"})
        t.texts.append(text)
        self._emit({"type": "delta", "turn_id": t.turn_id, "text": text})
        self._sentences(t.chunker.feed(text + "\n"))
        self._sentences(t.chunker.flush())

    def _finish(self) -> None:
        t = self.turn
        if t is None:
            return
        self._sentences(t.chunker.flush())
        self._emit({"type": "turn_end", "turn_id": t.turn_id,
                    "text": "\n\n".join(t.texts), "session_id": self.session_id})
        t.done.set()
        self.turn = None
        self.last_activity = self.mgr.clock()
        self.idle.set()

    def open_turn(self) -> dict | None:
        """The turn in progress as a `turn_open` event, for a stream that connects mid-turn:
        the one the relay typed (status, tools, and the text the follower streamed so far),
        else a reply the follower is streaming from elsewhere (external). None when idle."""
        f = self.follower.turn if self.follower else None
        mine = self.turn
        if mine is not None and mine.turn_id == self.page_ended:
            mine = None  # the follower sent its turn_end; the relay is only tidying up
        if f is not None and f.turn_id in self._trails and (mine is None or mine.turn_id != f.turn_id):
            mine = self._trails[f.turn_id][1]  # the reply streaming now; his next message waits behind it
        if mine is None and f is None:
            return None
        if mine is not None:
            ev = {"type": "turn_open", "turn_id": mine.turn_id, "tools": list(mine.tools),
                  "text": "\n\n".join(f.texts) if f is not None and f.turn_id == mine.turn_id else ""}
            if mine.status:
                ev["status"] = mine.status
            return ev
        # Only the follower holds it: it ends on Claude Code's turn_duration record, which an
        # interrupted turn may never write, so the page trusts it only while the session works.
        ev = {"type": "turn_open", "turn_id": f.turn_id, "text": "\n\n".join(f.texts), "tools": [], "follow": True,
              **Follower._quiet(f)}
        if not self.follower.ours:
            ev.update(external=True, source=self.follower.source or "background")
            if self.follower.origin:
                ev["origin"] = self.follower.origin
        return ev

    async def _agent_status(self) -> str | None:
        """'busy' / 'idle' / None if the session is no longer live anywhere."""
        try:
            agents = await (self.status_fetcher or self.mgr.agents_fetcher)()
        except Exception:  # noqa: BLE001
            return "unknown"
        for a in agents:
            if a.get("sessionId") == self.session_id:
                return a.get("status") or "idle"
        return None

    async def _rebind(self, wait: float = 10.0) -> bool:
        """The session id vanished: if a new session now lives in the same tmux pane (or
        the same project dir, when exactly one candidate), follow it. On another Mac: the
        new id its persona registry says replaces this one, else the one now in this pane."""
        if self.tail_factory or self.machine not in (None, self.mgr.machine):
            return await self._rebind_remote(wait)
        deadline = time.monotonic() + wait
        while True:
            try:
                agents = await self.mgr.agents_fetcher()
            except Exception:  # noqa: BLE001
                agents = []
            new = await self.mgr.find_successor(self, agents)
            if new:
                self.mgr.rebind(self, new)
                return True
            if time.monotonic() >= deadline or not await self.tmux.alive(self.pane):
                return False
            await asyncio.sleep(0.5)

    async def _rebind_remote(self, wait: float) -> bool:
        """_rebind for a session on another Mac (TideOS on bluemac, 2026-11-18: after /clear
        the relay kept the dead id and his next message was not sent). One fresh look (an ssh
        probe takes seconds): the new id is listed there as soon as /clear has run."""
        find = getattr(self.mgr, "remote_successor", None)
        if find is None:
            return False
        try:
            hit = await find(self.session_id, self.machine, self.pane)
        except Exception as e:  # noqa: BLE001 - that Mac did not answer: not followed now
            log.info("relay %s: could not look for a successor: %r", self.session_id, e)
            return False
        if not hit:
            return False
        new, info = hit
        self.mgr.rebind(self, {"sessionId": new, "cwd": info.get("cwd")}, info)
        return True

    # -- where the pane is ------------------------------------------------------
    def _sentence(self, what: str) -> str:
        """A plain sentence about this session for the owner (`what` follows its name)."""
        return f"{self.name or 'This session'} {what}"

    async def _check_pane(self) -> None:
        """Returns when the pane is there. A check that could not be made raises
        _Unreachable (the message is tried again, never failed). A pane tmux does not list
        is looked up again in a fresh roster of this session's own Mac (never another Mac's)
        before it counts as gone: found elsewhere, the relay follows it; found nowhere, _Gone."""
        st = await pane_state(self.tmux, self.pane)
        if st == ALIVE:
            return
        remote = bool(self.tail_factory) or self.machine not in (None, self.mgr.machine)
        if st == UNKNOWN and remote:
            raise _Unreachable(UNREACHABLE)
        locate = getattr(self.mgr, "locate_pane", None)
        if locate is None:  # managers without a roster (unit fakes): tmux's word stands
            if st == UNKNOWN:
                raise _Unreachable(UNREACHABLE)
            raise _Gone(self._sentence(PANE_CLOSED))
        try:
            pane = await locate(self)
        except Exception as e:  # noqa: BLE001
            raise _Unreachable(f"{UNREACHABLE} ({e})") from e
        if not pane and await self._moved_away():
            return  # the fleet moved it to another Mac: this relay now types there
        if not pane:
            raise _Gone(self._sentence(PANE_CLOSED))
        if pane != self.pane:
            log.info("relay %s: pane %s not listed; the roster has it in %s now, following",
                     self.session_id, self.pane, pane)
            self.pane = pane
        else:
            log.info("relay %s: pane %s missed one check but the roster still has it there",
                     self.session_id, self.pane)

    async def _moved_away(self) -> bool:
        """This Mac has the session in no pane: is it live on another Mac now? Dec 12, 1:58 PM
        (an agent the fleet moved between Macs): the fleet moved it to another Mac under the
        same session id, this relay kept the old pane, and his message failed as
        "its terminal window closed" while it ran fine there. A move keeps the session id, so
        the relay follows it to that Mac (SessionManager.follow_move) and the message goes."""
        follow = getattr(self.mgr, "follow_move", None)
        if follow is None:
            return False
        try:
            return bool(await follow(self))
        except Exception as e:  # noqa: BLE001 - the other Macs could not be asked: as before
            log.info("relay %s: could not look for it on the other Macs: %r", self.session_id, e)
            return False

    async def _still_listed(self) -> bool:
        """The status read said the session is not running: ask its Mac's roster once more
        before believing it (one bad `claude agents` read must not fail a message)."""
        locate = getattr(self.mgr, "locate_pane", None)
        if locate is None:
            return False
        try:
            return bool(await locate(self))
        except Exception as e:  # noqa: BLE001
            raise _Unreachable(f"{UNREACHABLE} ({e})") from e

    async def _check_pane_for_action(self) -> None:
        """For a control action (compact, model, permission): the same check, said plainly."""
        try:
            await self._check_pane()
        except _Unreachable:
            raise RuntimeError("Can't reach this session's terminal right now. Try again in a moment.")
        except _Gone as e:
            raise RuntimeError(str(e))

    def _restart_follower(self) -> None:
        if not self.follow:
            return
        if self.follower:
            asyncio.ensure_future(self.follower.stop())
        self.follower = Follower(self, self._open_follow_tail)
        self.follower.start()

    # -- runner -----------------------------------------------------------------
    async def _runner(self) -> None:
        stop_wait = asyncio.create_task(self.stop.wait())
        retries = 0
        try:
            while True:
                if self._front:
                    turn_id, text = self._front.pop(0)
                else:
                    get = asyncio.create_task(self.queue.get())
                    done, _ = await asyncio.wait({get, stop_wait}, return_when=asyncio.FIRST_COMPLETED)
                    if stop_wait in done:
                        get.cancel()
                        break
                    turn_id, text = get.result()
                work = asyncio.create_task(self._relay_one(turn_id, text))
                done, _ = await asyncio.wait({work, stop_wait}, return_when=asyncio.FIRST_COMPLETED)
                if stop_wait in done:
                    work.cancel()
                    break
                try:
                    work.result()
                    retries = 0
                except _Gone as e:
                    self._fail(str(e), turn_id=turn_id, plain=True)
                    break
                except _Expired as e:
                    # The 24-hour cap: the session is alive, only its screen never let the words
                    # in. "expired", never "gone" (Dec 12 report: three held sends told him the
                    # agent had stopped running when it was only waiting on a question).
                    # What held it (the first thing it waited on, else what the screen showed
                    # when it was next in line): the page says "behind a question" for "menu".
                    held = (self._ledger(turn_id) or {}).get("waited") or self._wait_code
                    self._fail(str(e), stop=False, turn_id=turn_id, code="expired",
                               **({"waited": held} if held else {}))
                except Exception as e:  # noqa: BLE001
                    if isinstance(e, _Unreachable):
                        log.warning("relay %s turn %s: %s; trying again", self.session_id, turn_id, e)
                    else:
                        log.exception("relay %s turn failed", self.session_id)
                    if turn_id in self._typing:
                        led = self._ledger(turn_id)
                        if led is None or led["state"] in (DELIVERED, FAILED):
                            # Delivered already: the terminal has it; only following failed.
                            self._fail(f"{type(e).__name__}: {e}", stop=False)
                            continue
                        # Typing started and was never confirmed: never left "typing" for good
                        # (TideOS, 2026-11-18: 14 minutes of "Sending" after one ssh timeout),
                        # never typed blindly again. Looked at again after the pause
                        # (_resume_typed: submit it, type it again, or count it as taken).
                        self._typing.discard(turn_id)
                    # Not typed yet: never dropped. Try again (first, so order holds) after a pause.
                    retries += 1
                    self._front.insert(0, (turn_id, text))
                    self._deliv(turn_id, TYPING, "retrying")
                    self.blocked = True
                    pause = asyncio.create_task(asyncio.sleep(min(30.0, 0.5 * 2 ** retries)))
                    await asyncio.wait({pause, stop_wait}, return_when=asyncio.FIRST_COMPLETED)
                    pause.cancel()
                    if stop_wait.done():
                        break
        except asyncio.CancelledError:
            raise
        finally:
            stop_wait.cancel()
            for task, _ in list(self._trails.values()):
                task.cancel()
            if self.follower:
                await self.follower.stop()
            if self.turn and not self.turn.done.is_set():
                self._finish()
            self.attached = False
            self.blocked = False
            self.idle.set()
            self.mgr._on_detached(self)
            log.info("relay detached %s", self.session_id)

    def _unlock(self) -> None:
        ps.lock_release(getattr(self, "_pane_lock", None))
        self._pane_lock = None

    def _deliv(self, turn_id: str, state: str | None = None, code: str | None = None, **extra) -> None:
        """Report a turn's delivery state (managers without a ledger, eg unit fakes, ignore it)."""
        f = getattr(self.mgr, "set_delivery", None)
        if f:
            f(turn_id, state, code, **extra)

    def _ledger(self, turn_id: str) -> dict | None:
        led = getattr(self.mgr, "delivery", None)
        return led.by_turn(turn_id) if led is not None else None

    def _fail(self, msg: str, stop: bool = True, turn_id: str | None = None, plain: bool = False,
              code: str = "gone", **extra) -> None:
        # plain: msg is a whole sentence for the owner; the page shows it as is (no "Session error:").
        # code: the failed turn's delivery code ("gone" for a session that ended, "expired" for
        # the 24-hour cap); messages behind it that a stop fails are always "gone".
        self._emit({"type": "error", "message": msg, **({"plain": True} if plain else {})})
        if turn_id and turn_id not in self._typing:
            self._deliv(turn_id, FAILED, code, reason=msg, **extra)
        if self.turn:
            self._finish()
        if stop:
            rest = list(self._front)
            self._front.clear()
            while not self.queue.empty():
                try:
                    rest.append(self.queue.get_nowait())
                except Exception:  # noqa: BLE001
                    break
            for tid, _ in rest:
                self._deliv(tid, FAILED, "gone", reason=msg)  # each bubble says "Not sent" itself

    def _status(self, state: str, **extra) -> None:
        t = self.turn
        if t:
            t.status = state
        self._emit({"type": "status", "turn_id": t.turn_id if t else None, "state": state, **extra})

    async def _wait_ready(self, turn_id: str | None = None, line: str | None = None) -> bool:
        """Wait until the input box is empty, then return whether the session is busy.

        Busy is fine: Claude Code queues typed input as the next turn. We only wait
        while someone has half-typed text in the box or a menu / permission prompt
        is showing, so we never type over a human or into a dialog. There is no time
        limit (the message is never dropped for waiting): the state says why it waits,
        and only a session that is gone, or a wait of 24 hours, ends it.

        A box that holds exactly this message's words (`line`; an earlier try of it that
        Enter did not send, put back and sent again) is ready too: the caller presses Enter
        on them and never types them a second time.
        """
        announced = None
        checked = time.monotonic()
        first = True
        acts = 0
        while True:
            await self._check_pane()
            if first or (announced and time.monotonic() - checked > 30):
                checked = time.monotonic()
                if await self._agent_status() is None:
                    # /clear and /compact-restart give the pane a new session id: follow it.
                    if (not await self._rebind() and not await self._still_listed()
                            and not await self._moved_away()):
                        raise _Gone(self._sentence(ENDED))
            first = False
            e = self._ledger(turn_id) if turn_id else None
            if e and time.time() - e["created"] > MAX_PENDING_S:
                raise _Expired("it waited 24 hours for the terminal and was not sent")
            screen = await self.tmux.capture(self.pane)
            if not screen:
                await asyncio.sleep(0.5)  # the capture failed (a slow Mac): look again
                continue
            state = prompt_state(screen)
            if state == "empty" or (state == "typed" and line and ps.is_exactly(box_text(screen), line)):
                self.blocked = False
                self._wait_code = None
                self._ready_screen = screen
                return session_busy(screen)
            if state == "typed" and acts < ps.LEFTOVER_ACTS_MAX:
                acts += 1  # leftover text: ours is sent first, anything else is cleared (Dec 15)
                await self._leftover(box_text(screen))
                continue
            if announced != state:
                announced = state
                code = "unsent_text" if state == "typed" else "menu"
                self._wait_code = code
                why = ("someone has unsent text in the terminal" if state == "typed"
                       else "the terminal is showing a menu or prompt")
                self.blocked = True
                self._status("waiting", reason=why, code=code)
                if turn_id:
                    self._deliv(turn_id, TYPING, code)
            await asyncio.sleep(0.5)

    def _our_digests(self) -> set:
        """Digests of the messages this app sent to this session (the delivery ledger keeps each
        one's digest after its words are dropped)."""
        led = getattr(self.mgr, "delivery", None)
        try:
            return {e.get("owner_digest") for e in (led.items.values() if led is not None else ())
                    if e.get("sid") == self.session_id and e.get("owner_digest")}
        except Exception:  # noqa: BLE001 - unknown: treated as not ours (cleared)
            return set()

    async def _leftover(self, box: str) -> None:
        """Leftover text in the input box (the owner, Dec 15, about 10:20 PM)
        our own unsent message (one of ours, or a fleet-typed one) is
        sent with Enter; anything else is cleared with the line-kill keys. A menu is never touched (the
        caller acts only on a "typed" box). Logged with the length only, never the words."""
        from .delivery import text_digest
        delivered = False
        if not self.tail_factory:  # a local transcript: is the leftover a copy of a turn already sent?
            with contextlib.suppress(Exception):
                path = await asyncio.to_thread(self.file_finder, self.session_id, self.cwd)
                delivered = await asyncio.to_thread(ps.delivered_recently, path, box)
        rule = ps.leftover_rule(box, ps.leftover_ours(box, self._our_digests(), text_digest), delivered)
        if rule == "submit":
            await self.tmux.send_key(self.pane, "Enter")
            log.info("leftover %s: sent ours first (%d chars)", self.session_id[:8], len(box))
            await asyncio.sleep(0.5)
            return
        if rule == "set_aside":
            # Unknown origin (Dec 17, L-299): never sent, never lost. Saved first; the fleet's
            # unsent-text pass on this Mac tells him once, with a way to send it after all.
            if not await asyncio.to_thread(ps.set_aside, self.session_id, self.pane, box, "bridge"):
                log.warning("leftover %s: could not save it, left in place", self.session_id[:8])
                return
        key, stalls = "C-u", 0
        for _ in range(ps.CLEAR_KEYS_MAX):
            before = box_text(await self.tmux.capture(self.pane) or "")
            await self.tmux.send_key(self.pane, key)
            await asyncio.sleep(0.2)
            screen = await self.tmux.capture(self.pane) or ""
            if prompt_state(screen) != "typed":
                break
            after = box_text(screen)
            stalls = stalls + 1 if after == before else 0
            if stalls >= 3:
                break
            key = ps.clear_key(key, before, after)
        log.info("leftover %s: cleared (%d chars)", self.session_id[:8], len(box))

    async def _relay_one(self, turn_id: str, text: str) -> None:
        e = self._ledger(turn_id)
        if e and e.get("state") in (DELIVERED, FAILED):
            return  # settled already (a resend raced a resume)
        if e and e.get("typed_at"):
            return await self._resume_typed(turn_id, text)
        t0 = time.monotonic()
        stat = {"turn_id": turn_id}
        self._begin(turn_id)
        self._deliv(turn_id, TYPING)
        slow = asyncio.create_task(self._say_slow(turn_id))
        try:
            line = " ".join(text.split())
            busy = await self._wait_ready(turn_id, line)
            self.claim(line, turn_id)  # the follower streams this turn's reply under our turn id
            self.follow_done[turn_id] = asyncio.Event()
            if self.tail_factory:
                tail = await self.tail_factory()  # remote: streaming before we type
            else:
                path = await asyncio.to_thread(self.file_finder, self.session_id, self.cwd)
                tail = JsonlTail(path)
            handed = False
            try:
                handed = await self._type_and_follow(tail, turn_id, line, t0, stat, busy)
            finally:
                if not handed and hasattr(tail, "close"):
                    await tail.close()
        finally:
            slow.cancel()

    async def _say_slow(self, turn_id: str) -> None:
        """A message still on its way after SLOW_AFTER with no reason given (each step to the
        other Mac is slow, not failed) says so, instead of a bare "Sending" for minutes."""
        await asyncio.sleep(SLOW_AFTER)
        while True:
            e = self._ledger(turn_id)
            if e is None or e["state"] != TYPING:
                return
            if not e.get("code"):
                self._deliv(turn_id, TYPING, "slow")
            await asyncio.sleep(5.0)

    async def _resume_typed(self, turn_id: str, text: str) -> None:
        """Typing of this turn started and was never confirmed (the bridge stopped, or the
        other Mac stopped answering mid-type): never type it twice. Its words still in the
        box: submit them. Enter never pressed for it and its words neither in the box nor
        shown above it: they never arrived, so it is typed again. Otherwise the terminal took
        them. A screen that cannot be read is looked at again later, never guessed."""
        line = " ".join(text.split())
        screen = await self.tmux.capture(self.pane)
        if not screen:
            raise _Unreachable(f"{UNREACHABLE} (could not read the terminal)")
        v = ps.view(screen, line)
        e = self._ledger(turn_id) or {}
        self._typing.add(turn_id)
        if v.box == "ours":
            self.claim(line, turn_id)  # the follower confirms it from the transcript
            self._deliv(turn_id, TYPING, entered_at=time.time())
            if v.exact:  # only on exactly our words; _confirm presses again once they are
                await self.tmux.send_key(self.pane, "Enter")
            await self._confirm(turn_id, line, seen=True)
        elif not e.get("entered_at") and not v.echo and turn_id not in self.prompt_seen:
            log.info("relay %s: turn %s never reached the terminal (Enter was never pressed); "
                     "typing it again", self.session_id, turn_id)
            self._typing.discard(turn_id)
            self._deliv(turn_id, TYPING, typed_at=None)
            await self._relay_one(turn_id, text)
        else:
            log.info("relay %s: turn %s was typed before a restart; not typing it again", self.session_id, turn_id)
            self._deliv(turn_id, DELIVERED, resumed=True)

    async def _pasted(self, turn_id: str, line: str, echo_before: int) -> bool:
        """After a paste that failed here but may have run on the other Mac (an ssh timeout):
        did our words reach the box? Enter has not been pressed, so words that are not in the
        box never went. Waits out the other Mac's command deadline first (a late paste could
        still land), looks for as long as the pane cannot be read (saying why), then gives a
        slow screen PASTE_LOOK to draw them."""
        self._deliv(turn_id, TYPING, "retrying")
        await asyncio.sleep(PASTE_SETTLE)
        since = None
        while True:
            if turn_id in self.prompt_seen:
                return True
            v = ps.view(await self.tmux.capture(self.pane), line, echo_before)
            if v.box == "ours" or v.echo:
                return True
            if v.box != "unknown":
                since = since or time.monotonic()
                if time.monotonic() - since >= PASTE_LOOK:
                    return False
            await asyncio.sleep(0.5 if v.box != "unknown" else 1.0)

    def _untype(self, turn_id: str, e: Exception) -> _Unreachable:
        """Nothing reached the pane: forget the typing (a resume types it again) and hand the
        runner a retry, which says "retrying" on the page."""
        self._typing.discard(turn_id)
        self._deliv(turn_id, TYPING, typed_at=None)
        return _Unreachable(f"could not type into the terminal ({e})")

    async def _confirm(self, turn_id: str, line: str, echo_before: int = 0, seen: bool = False) -> bool:
        """After Enter: delivered only on evidence (fleet/panesend.py `Submit`): the
        transcript has the prompt (the follower), our words show above the box, or the box
        held them and let go. Enter is pressed again, with backoff, while the box holds
        exactly our words (never someone else's, never ours with more added, never retyped);
        the page says it is still sending ("not_submitted"), never asks him. Still there at
        the patient limit: failed "not_taken" (the page keeps his words, with Put back).
        Other text with ours, or a menu, after the retries: "unsent_text" / "menu" (his call,
        the page's inline note), watched until the box clears; later messages wait behind it
        ("behind"), never typed on top. Words then cleared by hand, or never shown, fail with
        the reason. Local and remote panes alike. Returns True when delivered."""
        sub = ps.Submit(line, time.monotonic(), seen=seen, patient=True)
        while True:
            await asyncio.sleep(sub.poll())
            if self.stop.is_set():
                return False
            seen_tx = turn_id in self.prompt_seen
            screen = "" if seen_tx else await self.tmux.capture(self.pane)
            act = sub.step(time.monotonic(), ps.view(screen, line, echo_before), seen_tx)
            if act == ps.ENTER:
                log.info("relay %s: prompt still in the box, pressing Enter again (%d)",
                         self.session_id, sub.presses)
                await self.tmux.send_key(self.pane, "Enter")
                if not sub.said and time.monotonic() - sub.t0 >= sub.t_said:
                    # A busy Mac's late looks can all be presses: the bubble still says why.
                    sub.said = True
                    self._status("waiting", reason=REASONS["not_submitted"], code="not_submitted")
                    self._deliv(turn_id, TYPING, "not_submitted")
            elif act == ps.NOT_SUBMITTED:
                self.blocked = True
                self._status("waiting", reason=REASONS["not_submitted"], code="not_submitted")
                self._deliv(turn_id, TYPING, "not_submitted")
            elif act == ps.STUCK:
                why = ps.WHY.get(sub.why or "ours")
                code = {"other": "unsent_text", "menu": "menu"}.get(sub.why or "", "stuck")
                log.warning("relay %s: turn %s stuck after %d extra Enter(s): %s",
                            self.session_id, turn_id, sub.presses, why)
                self.blocked = True
                self._status("waiting", reason=why, code=code)
                self._deliv(turn_id, TYPING, code, reason=why)
                self._unlock()  # fleet wakes see the box is not clear and use the inbox
            elif act == ps.GAVE_UP:
                why = REASONS["not_taken"]
                log.warning("relay %s: turn %s not sent after %d extra Enter(s): %s",
                            self.session_id, turn_id, sub.presses, why)
                self.blocked = False
                self._status("waiting", reason=why, code="not_taken")
                self._deliv(turn_id, FAILED, "not_taken", reason=why)
                return False
            elif act == ps.DELIVERED:
                break
            elif act in (ps.CLEARED, ps.NOT_SEEN):
                why = ("its words were cleared from the terminal before it was sent" if act == ps.CLEARED
                       else "the terminal never showed it")
                log.warning("relay %s: turn %s not sent: %s", self.session_id, turn_id, why)
                self.blocked = False
                self._status("waiting", reason=why, code=act)
                self._deliv(turn_id, FAILED, act, reason=why)
                return False
            if sub.stuck:
                try:
                    await self._check_pane()
                except _Unreachable:
                    pass  # could not look this time: keep watching, never a failure
                e = self._ledger(turn_id)
                if e and time.time() - e["created"] > MAX_PENDING_S:
                    raise _Expired("it waited 24 hours for the terminal and was not sent")
        self.blocked = False
        self.prompt_seen.discard(turn_id)
        self._deliv(turn_id, DELIVERED)
        self._typed(turn_id)
        return True

    async def _type_and_follow(self, tail, turn_id: str, line: str, t0: float, stat: dict,
                               busy: bool) -> bool:
        """Type the turn, confirm it, then follow its reply. True when the reply's follower
        took the tail (it closes it); False when the caller still owns it."""
        # One sender at a time in a local pane (fleet.py takes the same lock); with it held,
        # the box must still be empty, else wait for it again.
        def ready(scr: str) -> bool:  # an empty box, or one holding exactly these words
            st = prompt_state(scr)
            return st == "empty" or (st == "typed" and ps.is_exactly(box_text(scr), line))

        while True:
            if not self.tail_factory:
                self._pane_lock = await asyncio.to_thread(ps.lock_acquire, self.pane, 30.0, PANE_LOCK_DIR)
            screen = await self.tmux.capture(self.pane)
            if ready(screen):
                busy = session_busy(screen)
                break
            self._unlock()
            busy = await self._wait_ready(turn_id, line)
            screen = getattr(self, "_ready_screen", "")
            if self.tail_factory:
                break
        echo_before = ps.echo_count(screen, line)
        # His words are already in the box (an earlier try that Enter did not send): Enter
        # only, never a second copy of them.
        adopt = prompt_state(screen) == "typed"
        # Recorded (on disk) before the first key: after a restart it is never typed twice.
        self._typing.add(turn_id)
        self._typed_due[turn_id] = busy
        # entered_at stays None until the first Enter: a resume then knows words that are not
        # in the box never went, and types them again.
        self._deliv(turn_id, TYPING, typed_at=time.time(), entered_at=None)
        try:
            if adopt:
                log.info("relay %s turn %s: its words are already in the box; pressing Enter, "
                         "not typing them again", self.session_id, turn_id)
            else:
                try:
                    await self.tmux.send_text(self.pane, line)
                except NotTyped as e:
                    raise self._untype(turn_id, e) from e
                except PasteUnsure as e:
                    log.warning("relay %s turn %s: %s; looking at the terminal before going on",
                                self.session_id, turn_id, e)
                    if not await self._pasted(turn_id, line, echo_before):
                        raise self._untype(turn_id, e) from e
                await asyncio.sleep(0.15)
            self._deliv(turn_id, TYPING, entered_at=time.time())
            try:
                await self.tmux.send_key(self.pane, "Enter")
            except RuntimeError as e:
                # The key may or may not have gone: _confirm presses Enter again while our
                # words are visibly in the box, and never types them again.
                log.warning("relay %s turn %s: %s; watching the box", self.session_id, turn_id, e)
            stat["typed_s"] = round(time.monotonic() - t0, 2)
            stat["busy"] = busy
            if not await self._confirm(turn_id, line, echo_before, seen=adopt):
                if not self.stop.is_set():  # not sent (failed, with its reason): next message
                    self.follow_done.pop(turn_id, None)
                    if self.turn and self.turn.turn_id == turn_id:
                        self._finish()
                return False
        finally:
            self._unlock()
            self._typed_due.pop(turn_id, None)  # sent on delivery, or never delivered
        stat["delivered_s"] = round(time.monotonic() - t0, 2)
        # "queued": the session is mid-turn; Claude Code runs our text as its next turn.
        self._status("queued" if busy else "thinking")
        turn = self.turn
        follow = asyncio.create_task(self._follow_reply(tail, turn, turn_id, line, stat, busy),
                                     name=f"reply-{turn_id}")
        # His next message does not wait for this reply to end: the terminal has this one, and
        # Claude Code queues a prompt typed mid-turn (or folds it into the running turn), as it
        # does for a turn started anywhere else. The reply is followed on in the background.
        # Waiting here held a phone message in "Sending" for the rest of a long turn
        # (HouseKit, 2026-11-11: 144 s and 79 s, typed seconds after each turn ended).
        try:
            while not follow.done():
                if (self._front or not self.queue.empty()) and turn is not None:
                    self._trails[turn_id] = (follow, turn)
                    follow.add_done_callback(lambda _t, k=turn_id: self._trails.pop(k, None))
                    log.info("relay %s: next message waiting; turn %s followed in the background",
                             self.session_id, turn_id)
                    return True
                await asyncio.wait({follow}, timeout=POLL)
        except asyncio.CancelledError:
            follow.cancel()
            raise
        follow.result()
        return True

    async def _follow_reply(self, tail, turn: RelayTurn | None, turn_id: str, line: str,
                            stat: dict, busy: bool) -> None:
        """Follow one typed turn's reply to its end (tools, timing; the follower speaks it).
        Owns `tail` and closes it. `turn` is this reply's own RelayTurn: a later message may
        have become self.turn meanwhile, so status and tools go to this turn's id."""
        try:
            await self._follow_reply_loop(tail, turn, turn_id, line, stat, busy)
        finally:
            if hasattr(tail, "close"):
                await tail.close()

    async def _follow_reply_loop(self, tail, turn: RelayTurn | None, turn_id: str, line: str,
                                 stat: dict, busy: bool) -> None:
        sent_at = time.monotonic()
        clock_from = sent_at  # the reply timeout restarts when the session picks the prompt up
        parser = RelayTurnParser(line)
        timed_out = False
        quiet_status_at = 0.0
        while True:
            if tail.path is None and not self.tail_factory:
                tail.path = await asyncio.to_thread(self.file_finder, self.session_id, self.cwd)
                tail.offset = 0
            ended = False
            for rec in tail.read_new():
                for act in parser.feed(rec):
                    kind = act[0]
                    if kind == "start":
                        stat["prompt_seen_s"] = round(time.monotonic() - sent_at, 2)
                        clock_from = time.monotonic()
                        if busy and turn:
                            turn.status = "thinking"
                            self._emit({"type": "status", "turn_id": turn_id, "state": "thinking"})
                    elif kind == "tool":
                        # Not once the page has ended this turn: a later message folded into
                        # it (queued_command) owns the rest of the reply, tools included.
                        if turn and self.page_ended != turn_id:
                            turn.tools.append(act[1])
                            self._emit({"type": "tool", "turn_id": turn_id, "name": act[1]})
                    elif kind == "text":
                        # The follower speaks it (one source of truth); we only time it.
                        stat.setdefault("first_text_s", round(time.monotonic() - sent_at, 2))
                    elif kind == "end":
                        ended = True
            if turn is not None and turn.stopped:
                ended = True  # a confirmed Stop: there may never be a record of the end
            now = time.monotonic()
            if (not ended and parser.saw_end_turn and now - tail.last_growth > END_QUIET
                    and now >= quiet_status_at):
                quiet_status_at = now + 2.0
                if await self._agent_status() != "busy":
                    ended = True
            if ended:
                stat["turn_end_s"] = round(time.monotonic() - sent_at, 2)
                break
            if not timed_out and turn_id not in self.turn_text_seen and now - clock_from > self.reply_timeout:
                timed_out = True
                # Nothing spoken (the owner, 2026-11-11: a wait is a sound, never a voice): the
                # page's thinking sound covers it, and a late reply is still read out (LATE_WINDOW).
                log.info("relay %s: no reply after %.0fs, still watching", self.session_id, self.reply_timeout)
            if timed_out and (now - clock_from > self.reply_timeout + LATE_WINDOW
                              or not self.queue.empty()):
                break  # stop waiting for a late reply once something new is queued
            if self.stop.is_set():
                break
            await asyncio.sleep(POLL)
        # Let the follower finish emitting this turn before the next prompt is typed,
        # so turns reach the page in order.
        # The event stays registered while we wait: the follower sets it only if it is still
        # in follow_done (popping it first made a follower that ended the turn a moment
        # later miss it, and the next queued message waited 5 s; the flaky receipts test).
        done = self.follow_done.get(turn_id)
        if done is not None and self.follower and self.follower.task and not self.follower.task.done():
            try:
                await asyncio.wait_for(done.wait(), timeout=5)
            except asyncio.TimeoutError:
                log.warning("relay %s: follower did not end turn %s", self.session_id, turn_id)
        self.follow_done.pop(turn_id, None)
        if self.turn is turn:  # not a later message's turn, typed while this reply ran
            self.turn = None
            self.idle.set()
        self.last_activity = self.mgr.clock()
        self.turn_text_seen.discard(turn_id)
        self.stats = (self.stats + [stat])[-20:]
        log.info("relay %s turn %s: %s", self.session_id, turn_id, stat)

    async def control(self, action: str, value: str | None = None) -> str:
        """Per-session controls typed into the pane: compact, clear, model, effort.

        Only when the input box is empty and the session is not mid-turn (a menu would
        eat the keys). /model and /effort are driven through the /model picker and
        confirmed with "s" (this session only): typing /model <name> or /effort <level>
        would also overwrite the user's default in ~/.claude/settings.json.
        """
        if action == "permission":
            return await self._set_permission(value)
        if action not in ("compact", "clear", "model", "effort"):
            raise RuntimeError(f"unknown action {action!r}")
        want = None
        if action == "model":
            cat = _model_catalog(self.mgr)
            entry = cat.resolve(value)
            if not entry:
                raise RuntimeError(f"unknown model {value!r}")
            want = entry["label"]
            why = cat.unavailable(entry, self.session_id, getattr(self, "proc", None))
            if why:  # known before touching the pane: say so plainly, type nothing
                raise RuntimeError(unavailable_sentence(want, why))
        if action == "effort" and value not in EFFORTS:
            raise RuntimeError(f"unknown effort {value!r}")
        await self._check_pane_for_action()
        screen = await self.tmux.capture(self.pane)
        state = prompt_state(screen)
        if state != "empty":
            raise RuntimeError("the terminal has unsent text or a menu open; clear it first")
        if session_busy(screen) or self.turn is not None:
            raise RuntimeError("the session is working; try again when it is idle")
        if action in ("compact", "clear"):
            await self.tmux.send_text(self.pane, "/" + action)
            await asyncio.sleep(0.15)
            await self.tmux.send_key(self.pane, "Enter")
            self.last_activity = self.mgr.clock()
            return action
        return await self._pick_model(want, value if action == "effort" else None)

    async def _set_permission(self, mode: str | None) -> str:
        """Shift+Tab until the footer shows `mode`; returns the footer text. Nothing is
        written to settings.json (the cycle only changes this session)."""
        if mode not in PERMISSION_MODES:
            raise RuntimeError(f"unknown permission mode {mode!r}")
        await self._check_pane_for_action()
        if prompt_state(await self.tmux.capture(self.pane)) != "empty":
            raise RuntimeError("the terminal has unsent text or a menu open; clear it first")
        for i in range(8):
            cur = permission_mode_of(await self.tmux.capture(self.pane))
            if cur and cur[0] == mode:
                self.last_activity = self.mgr.clock()
                return cur[1]
            if i == 7:
                break
            await self.tmux.send_key(self.pane, "BTab")
            await asyncio.sleep(0.6)
        if mode == "bypassPermissions":
            raise RuntimeError("this session was not started with bypass permissions enabled, so it is not in its cycle")
        raise RuntimeError(f"could not reach {PERMISSION_MODES[mode]}")

    async def _read_picker(self) -> tuple[dict | None, str]:
        """(parsed picker or None, plain screen) right now."""
        screen = _ANSI.sub("", await self.tmux.capture(self.pane))
        return parse_model_picker(screen), screen

    async def _await_picker(self, cond, timeout: float, opening: bool = False) -> tuple[dict | None, bool]:
        """Read the pane until cond(parsed picker) holds; (last parse, held). A picker that
        closed comes back as None at once, unless it is `opening` (not drawn yet)."""
        deadline = time.monotonic() + timeout
        while True:
            pick, _ = await self._read_picker()
            if (pick is None and not opening) or (pick is not None and cond(pick)):
                return pick, pick is not None
            if time.monotonic() >= deadline:
                return pick, False
            await asyncio.sleep(PICK_POLL_S)

    async def _press(self, key: str, pick: dict) -> dict:
        """One key into the open picker, then wait until the picker shows it (a loaded Mac
        can take seconds). Never a second key before the first one is seen: keys sent blind
        ran past the row on 2026-11-12."""
        before = _picker_sig(pick)
        await self.tmux.send_key(self.pane, key)
        deadline = time.monotonic() + PICK_STEP_S
        last = None
        while True:
            after, _ = await self._read_picker()
            if after is None:
                raise RuntimeError("the model picker closed before the change was made")
            sig = _picker_sig(after)
            # Changed, and the same on two reads in a row: a capture taken mid-redraw can
            # show new rows with the old highlight (seen live, 2026-11-12).
            if sig != before and sig == last:
                return after
            last = sig
            if time.monotonic() >= deadline:
                raise RuntimeError("the terminal stopped responding to the model picker")
            await asyncio.sleep(PICK_POLL_S)

    async def _pick_model(self, model: str | None, effort: str | None) -> str:
        await self.tmux.send_text(self.pane, "/model")
        await asyncio.sleep(0.15)
        await self.tmux.send_key(self.pane, "Enter")
        pick, ok = await self._await_picker(lambda p: bool(p["rows"]) and p["at"] is not None, PICK_OPEN_S, opening=True)
        if not ok:
            await self._close_picker()  # it may open just after this: never leave it up
            raise RuntimeError("the model picker did not open")
        try:
            if model:
                pick = await self._goto(pick, model)
            if effort:
                pick = await self._set_effort(pick, effort)
            await self.tmux.send_key(self.pane, "s")  # this session only
        except BaseException:
            await self._close_picker()
            raise
        return await self._confirm_pick(model)

    async def _goto(self, pick: dict, want: str) -> dict:
        """Highlight the row labelled `want` (e.g. "Opus 5.5"); the parse with it highlighted."""
        if _is_label(pick["current"], want):
            return pick
        idx = next((i for i, (_, label) in enumerate(pick["rows"]) if _is_label(label, want)), None)
        if idx is not None:
            # Walk and read rather than count: the "More models" row between two numbered
            # rows is a stop too (2.1.319 lists it mid-list, expanded).
            key = "Down" if idx > pick["at"] else "Up"
            found = await self._step_until(pick, lambda p: _is_label(p["current"], want), len(pick["rows"]) + 4, key)
            if not found:
                raise RuntimeError(f"could not reach {want} in the picker")
            return found
        # Not on screen: past "… +N models" in a short pane, or under "More models". One lap
        # of the list (it wraps) finds a top-level row; else it is under More models.
        start, seen_more, moved = pick["current"], bool(pick["more"]), False

        def lap(p):
            nonlocal seen_more, moved
            seen_more = seen_more or bool(p["more"])
            back = moved and p["current"] == start  # all the way round
            moved = moved or p["current"] != start
            return _is_label(p["current"], want) or back

        cur = pick
        if pick["scrolled"] or not pick["more"]:
            cur = await self._step_until(pick, lap, 40, "Down")
            if cur and _is_label(cur["current"], want):
                return cur
            cur = cur or (await self._read_picker())[0]
            if cur is None:
                raise RuntimeError("the model picker closed")
        if not seen_more:
            self._lacks(_model_catalog(self.mgr), want)
        return await self._pick_from_more(cur, want)

    async def _set_effort(self, pick: dict, effort: str) -> dict:
        """Move the effort slider one key at a time to `effort`, reading it after each key."""
        cur = _effort_key(pick["effort"])
        if cur is None:  # the slider's line can be drawn a moment after the rows (seen live)
            pick, _ = await self._await_picker(lambda p: _effort_key(p["effort"]) is not None, PICK_STEP_S)
            if pick is None:
                raise RuntimeError("the model picker closed before the change was made")
            cur = _effort_key(pick["effort"])
        if cur is None:
            raise RuntimeError("could not read the effort in the picker")
        for _ in range(len(EFFORTS) + 2):
            if cur == effort:
                return pick
            key = "Right" if EFFORTS.index(effort) > EFFORTS.index(cur) else "Left"
            try:
                pick = await self._press(key, pick)
            except RuntimeError:
                break  # the slider did not move: the end of what this model offers
            nxt = _effort_key(pick["effort"])
            if nxt is None or nxt == cur:
                break
            cur = nxt
        raise RuntimeError(f"this model does not offer {EFFORT_WORDS.get(effort, effort)} effort")

    async def _confirm_pick(self, model: str | None) -> str:
        """After "s": the picker closes and the newest line under the "/model" echo says what
        was set. The switch counts only when that line names the model asked for.

        A conversation with a warm cache gets one more question first (2.1.322): "Switch
        model? ... ❯ 1. Yes, switch to Opus 5.5 / 2. No, go back". He asked for the switch,
        so it is answered Yes, once, and only when it names the model asked for. Before this,
        nothing answered it: the wait ran out, one Escape went "back" to the picker, and the
        picker stayed open (OperatorLab, 2:02 PM, 2026-11-12)."""
        deadline = time.monotonic() + PICK_CONFIRM_S
        settled, said_yes = 0, False
        while True:
            pick, screen = await self._read_picker()
            yes = _switch_yes(screen) if pick is None else None
            if yes and not said_yes:
                label, key = yes
                if model and not _is_label(label, model):
                    await self._close_picker()
                    raise RuntimeError(f"the terminal offered {label}, not {model}")
                await self.tmux.send_key(self.pane, key)
                said_yes, settled = True, 0
                deadline = max(deadline, time.monotonic() + PICK_CONFIRM_S / 2)
                await asyncio.sleep(PICK_POLL_S)
                continue
            # Back at the input box, three reads in a row: a capture taken mid-redraw can
            # miss the picker and show only an earlier switch's line (seen live).
            box = pick is None and not yes and ps.box_index(screen.splitlines()) is not None
            settled = settled + 1 if box else 0
            if settled >= 3:
                tail = screen[screen.rfind("/model"):] if "/model" in screen else screen
                hits = list(re.finditer(r"Set model to (.+?) for this session only(?: with (\w+(?: \w+)?) effort)?", tail))
                if hits:
                    m = hits[-1]
                    got = m.group(1).strip().strip("`")
                    if model and not _is_label(got, model):
                        raise RuntimeError(f"the terminal switched to {got}, not {model}")
                    self.last_activity = self.mgr.clock()
                    return got + (f", {m.group(2)} effort" if m.group(2) else "")
                kept = re.findall(r"Kept model as (.+)", tail)
                if kept:
                    raise RuntimeError(f"the terminal kept {kept[-1].strip().strip('`')}")
            if time.monotonic() >= deadline:
                break
            await asyncio.sleep(PICK_POLL_S)
        await self._close_picker()
        raise RuntimeError("could not confirm the change")

    async def _close_picker(self) -> None:
        """Escape the picker (and its "Switch model?" question) while either is up, and see
        them go. If they stay, say so: a picker left open eats the next message (2026-11-12,
        it stayed up until the app's card answered it). One Escape at a time, only while
        something is still up, so none lands on the empty input box."""
        deadline = time.monotonic() + PICK_CLOSE_S
        sent = 0.0
        while True:
            pick, screen = await self._read_picker()
            if pick is None and not _SWITCH_Q.search(screen):
                return
            now = time.monotonic()
            if now >= deadline:
                break
            if now - sent >= PICK_CLOSE_S / 4:
                await self.tmux.send_key(self.pane, "Escape")
                sent = now
            await asyncio.sleep(PICK_POLL_S)
        raise RuntimeError("the model picker is still open in its terminal; answer it on the Needs you card")

    async def _step_until(self, pick: dict, done, limit: int, key: str = "Down") -> dict | None:
        """Press `key` one row at a time until done(parsed picker) is true; the picker wraps
        around and scrolls, so this reads the screen after every step rather than counting.
        Returns the parsed picker, or None after `limit` steps."""
        for _ in range(limit):
            pick = await self._press(key, pick)
            if done(pick):
                return pick
        return None

    async def _pick_from_more(self, pick: dict, want: str) -> dict:
        """Highlight `want` inside the expanded "More models" list (older and secondary
        versions). The same picker and the same "s" confirm as a top-level row."""
        cat = _model_catalog(self.mgr)
        limit = 40  # from inside an expanded list the lap to "More models" passes every row
        if pick["current"] != "More models":
            pick = await self._step_until(pick, lambda p: p["current"] == "More models", limit)
            if not pick:
                raise RuntimeError("could not reach More models in the picker")
        if not (pick["more"] and pick["more"]["expanded"]):
            pick = await self._press("Enter", pick)  # expand
        # A full lap of the expanded list: past the end it wraps back to the top rows.
        found = await self._step_until(
            pick, lambda p: _is_label(p["current"], want) or (p["current"] == "More models" and p["more"]["expanded"]), limit)
        if not found:
            raise RuntimeError(f"could not find {want} in the picker")
        if not _is_label(found["current"], want):
            # Walked the whole submenu: this session's picker does not offer the model.
            self._lacks(cat, want)
        cat.mark_present(self.session_id, want)
        return found

    def _lacks(self, cat, want: str) -> None:
        """Record that this session (this claude process) has no picker row for `want`, so
        its menu shows the row disabled, and raise the sentence the owner sees."""
        proc = getattr(self, "proc", None) or {}
        cat.mark_lacking(self.session_id, proc.get("pid"), want)
        entry = cat.resolve(want) or {"label": want}
        raise RuntimeError(unavailable_sentence(want, cat.unavailable(entry, self.session_id, proc)))

    def running_turns(self) -> tuple[RelayTurn | None, str | None]:
        """(the turn the relay typed, the id of the turn the follower holds), for end_stopped."""
        f = self.follower.turn if self.follower else None
        return self.turn, (f.turn_id if f is not None else None)

    def end_stopped(self, mine: RelayTurn | None, follow_id: str | None) -> None:
        """A Stop was confirmed (stoptask.py): the turns that ran when its Escape went are over,
        whether or not the transcript ever says so. An interrupt before the first reply block
        writes nothing, so without this the page kept "Thinking" and the next message waited
        for the reply timeout. A turn that began after the Escape (his queued message) is
        left alone, and so is a message of his the relay typed behind the running turn (Claude
        Code's own queue runs it next)."""
        if mine is not None and (follow_id is None or follow_id == mine.turn_id):
            mine.stopped = True
        f = self.follower
        if f is not None and follow_id and f.turn is not None and f.turn.turn_id == follow_id:
            f.interrupted()

    async def interrupt(self) -> bool:
        if self.turn is None or self.blocked:
            return False  # waiting on someone's unsent text or a menu: never press Escape there
        self.turn.interrupted = True
        await self.tmux.send_key(self.pane, "Escape")
        return True


# --------------------------------------------------------------------------
# Following turns from every source (remote control, terminal, channels, routing)
# --------------------------------------------------------------------------
FOLLOWUP_WINDOW = 45 * 60  # seconds after the owner's last voice message

_CHANNEL_NAMES = {"telegram": "telegram", "discord": "discord", "imessage": "imessage"}


def classify_user(rec: dict) -> tuple[str | None, str | None]:
    """(text, source) of a prompt record, or (None, None) for tool results, slash
    commands and other bookkeeping. source: "telegram" / "discord" / "imessage",
    "routed" (fleet message), "remote control" (queued human prompt), "terminal"
    (typed), "background" (task notifications, subagent hand-backs, scheduled)."""
    if rec.get("type") != "user" or rec.get("isSidechain"):
        return None, None
    content = (rec.get("message") or {}).get("content")
    if isinstance(content, list):
        if any(isinstance(b, dict) and b.get("type") == "tool_result" for b in content):
            return None, None
        content = "\n".join(b.get("text") or "" for b in content if isinstance(b, dict) and b.get("type") == "text")
    text = (content or "").strip() if isinstance(content, str) else ""
    text = ps.unwrap_paste(text)  # a long prompt typed as a paste
    if not text:
        return None, None
    if is_harness_notification(text):
        return None, None
    origin = rec.get("origin") or {}
    kind = origin.get("kind")
    if kind == "channel":
        server = str(origin.get("server") or "")
        name = next((v for k, v in _CHANNEL_NAMES.items() if k in server), "channel")
        body = re.sub(r"^<channel[^>]*>\s*|\s*</channel>\s*$", "", text)
        return body, name
    if kind in ("task-notification", "peer") or rec.get("promptSource") == "system":
        return text, "background"
    if rec.get("isMeta") or text.startswith(("<command-", "<local-command", "Caveat:", "<system-reminder>")):
        return None, None
    if text.startswith("[fleet \u00b7 from") or text.startswith("[fleet · from"):
        return text, "routed"
    if kind == "human":
        return text, "remote control" if rec.get("promptSource") == "queued" else "terminal"
    return text, "terminal"


class Follower:
    """Tails the session's JSONL while it is attached and is the single source of what
    gets shown and spoken: every assistant prose block, in order. Turns the relay typed
    keep the relay's turn id; turns from elsewhere (remote control, the terminal,
    channels, routed messages, background work) come as `user_message` events and
    `external` turns."""

    def __init__(self, session: "RelaySession", open_tail):
        self.s = session
        self.open_tail = open_tail
        self.ours = False  # inside a turn the relay typed (self.turn carries its id)
        self.turn: RelayTurn | None = None
        self.source: str | None = None
        # Who started the turn being followed (transcript.prompt_origin): "him", "agent",
        # "routine" or "answer" (an agent turn the fleet marked his exchange, transcript.answer_hop);
        # None until a prompt is seen. A turn is his once any prompt in it is his.
        self.origin: str | None = None
        self.task_note = False  # the prompt was a background task's report (a voice follow-up may speak it)
        self.handed = False  # a hand_* call came before any text of the turn: its later text is not spoken
        self.round_called = False  # round_ready came before any text of the turn (round_tool): no lift
        self.task: asyncio.Task | None = None
        self.boundary: dict | None = None  # the last compact_boundary, for the summary after it
        self.images = images_mod.TurnImages()  # what the turn made or showed (images.py)
        self.chain = TaskChain()  # background tasks started in his turns (transcript.TaskChain)

    def start(self) -> None:
        self.task = asyncio.create_task(self._run(), name=f"follow-{self.s.session_id[:8]}")

    async def stop(self) -> None:
        if self.task:
            self.task.cancel()

    async def _run(self) -> None:
        tail = None
        try:
            delay = 1.0
            while tail is None:  # a remote Mac may be away right now: keep trying, never give up
                try:
                    tail = await self.open_tail()
                except asyncio.CancelledError:
                    raise
                except Exception as e:  # noqa: BLE001
                    log.warning("follower %s: cannot open the transcript (%r); again in %.0fs",
                                self.s.session_id, e, delay)
                    await asyncio.sleep(delay)
                    delay = min(30.0, delay * 2)
            if isinstance(tail, JsonlTail) and tail.path is not None and tail.offset:
                # Tasks started before the bridge came up (a deploy mid-job): read back a stretch.
                await asyncio.to_thread(self.chain.seed, tail.path, tail.offset)
            while True:
                if self._orphaned():
                    break
                looking = isinstance(tail, JsonlTail) and tail.path is None
                if looking:
                    # a brand-new session writes its transcript on its first prompt
                    path = await asyncio.to_thread(self.s.file_finder, self.s.session_id, self.s.cwd)
                    if path:
                        tail.path, tail.offset = path, 0
                for rec in tail.read_new():
                    self.feed(rec)
                await asyncio.sleep(POLL if looking else FOLLOW_POLL)  # the file search stays at its old pace
        except asyncio.CancelledError:
            pass
        except Exception as e:  # noqa: BLE001
            log.warning("follower %s stopped: %r", self.s.session_id, e)
        finally:
            if tail is not None and hasattr(tail, "close"):
                try:
                    await tail.close()
                except Exception:  # noqa: BLE001
                    pass

    def _emit(self, ev: dict) -> None:
        if ev.get("type") in ("turn_end", "alert"):
            ev["priority"] = norm_priority(ev.get("priority"))
        self.s.mgr.broadcast(self.s.session_id, ev)

    def _orphaned(self) -> bool:
        """One follower per session (Dec 9, PromoBot): this follower stops when its relay is
        no longer the one the bridge runs for its session id, or it is no longer its relay's
        follower. Two followers on one transcript made every record two turns: each reply spoken
        twice and his own message shown again as a "terminal" message. The relay stops too when
        it has nothing in hand."""
        s = self.s
        sessions = getattr(getattr(s, "mgr", None), "sessions", None)
        holder = sessions.get(s.session_id) if isinstance(sessions, dict) else None
        mine = getattr(s, "follower", None)
        if mine is not None and mine is not self:
            why = "its relay follows with a newer follower"
        elif holder is not None and holder is not s:
            why = "another relay holds this session"
        else:
            return False
        log.warning("follower %s stops: %s (one follower per session)", s.session_id, why)
        if holder is not None and holder is not s and getattr(s, "turn", None) is None \
                and not getattr(s, "_front", None) and getattr(getattr(s, "queue", None), "empty", lambda: True)() \
                and getattr(s, "stop", None) is not None:
            s.stop.set()
        return True

    def _ext(self) -> dict:
        return {} if self.ours else {"external": True}

    def _end(self) -> None:
        t = self.turn
        refs = self.images.pop()
        if t is None:
            return
        self._release_headline(t, "whole answer")  # the turn ended with it: it is the answer, spoken
        for s in t.chunker.flush():
            self._sentence(t, s)
        if True:  # every turn ends on the page, ours too (even one with no prose)
            self._emit({"type": "turn_end", "turn_id": t.turn_id, "text": "\n\n".join(t.texts),
                        "session_id": self.s.session_id, **self._ext(), **self._quiet(t),
                        **({} if self.ours else {"source": self.source, **self._origin()})})
        self.s.page_ended = t.turn_id
        images_mod.publish(self.s, t.turn_id, refs)  # an "images" event after turn_end
        if self.ours and t.turn_id in self.s.follow_done:
            self.s.follow_done[t.turn_id].set()
        self.turn = None

    def _origin(self) -> dict:
        return {"origin": self.origin} if self.origin else {}

    @staticmethod
    def _quiet(t: RelayTurn | None) -> dict:
        return t.mode.fields() if t is not None and t.mode is not None else {}

    def _sentence(self, t: RelayTurn, text: str) -> None:
        """One sentence of the reply. A quiet turn's go out as "quiet_sentence" (quietmode.py): no
        speech path speaks those (the page, the shell's BgVoice, the locked phone's reply)."""
        if text is None:  # nothing left to say once its opener went (drop_opener): its place is kept
            t.index += 1
            return
        quiet = (t.mode is not None and t.mode.quiet) or t.handed
        self._emit({"type": "quiet_sentence" if quiet else "sentence", "turn_id": t.turn_id, "index": t.index,
                    "text": text, **phonemes.fields(text), **self._ext(), **self._quiet(t)})
        t.index += 1

    def _fast_heard(self, turn_id: str) -> bool:
        """The page spoke the quick acknowledgement for this turn (fastack.py)."""
        for tap in getattr(self.s.mgr, "taps", None) or []:
            if getattr(tap, "fast_ack_tap", False):
                try:
                    return bool(tap.was_spoken(turn_id))
                except Exception:  # noqa: BLE001
                    return False
        return False

    def _fast_line(self, turn_id: str) -> tuple[str, str | None] | None:
        """(the quick line, his words) when the page spoke it for this turn, else None."""
        for tap in getattr(self.s.mgr, "taps", None) or []:
            if getattr(tap, "fast_ack_tap", False):
                try:
                    if not tap.was_spoken(turn_id):
                        return None
                    got = getattr(tap, "spoken_line", None)
                    return (got(turn_id) if got else None) or ("", None)
                except Exception:  # noqa: BLE001
                    return None
        return None

    def _drop_openers(self, t: RelayTurn, sents: list) -> list:
        """No echo (the owner, Dec 6 about 3:25 AM): after a quick line he heard, the first spoken
        sentence of this text block does not open with "Got it" or with the quick line's own
        opening words (fastack.drop_opener). A sentence that is only an opener becomes None
        (skipped, its index kept) and the next one is checked. Only speech changes."""
        if not sents or not self.ours or t.handed or (t.mode is not None and t.mode.quiet):
            return sents
        got = self._fast_line(t.turn_id)
        if got is None:
            return sents
        line, his = got
        out = list(sents)
        for i, snt in enumerate(out):
            new, info = fastack_mod.drop_opener(snt, line, his)
            if info is not None:
                log.info("opener-%s %s", "kept" if info.get("kept") else "dropped",
                         json.dumps({"sid": self.s.session_id[:8], "turn": t.turn_id, "index": t.index + i,
                                     "opener": info.get("opener"), "why": info.get("why"),
                                     "skipped": bool(info.get("skipped"))}))
            out[i] = new
            if new is not None:
                break
        return out

    def _round_silent(self, t: RelayTurn, mark: str | None, text: str, sents: list) -> bool:
        """A round answer's words after round_ready lined up the next opening, when the turn already
        spoke before it: shown, not spoken (their sentence indexes are used). True when silenced."""
        if not (t.round_answer and t.lined_up and t.spoke_before) or t.handed:
            return False
        if round_keep(mark, text, t.mode.name if t.mode is not None else None):
            return False
        t.index += len(sents)
        log.info("round-answer-silenced %s", json.dumps({"sid": self.s.session_id[:8], "turn": t.turn_id,
                                                         "mark": mark, "words": len(str(text).split()),
                                                         "first": quietmode.first_sentence(text)}))
        return True

    def _hold_headline(self, t: RelayTurn, sents: list) -> bool:
        """No double line (2026-12-06): when the quick line was heard for his turn, the agent's
        headline (its first text block, before any tool call, one sentence of at most
        HEADLINE_WORDS words) is held: shown now, spoken only if the turn ends with it (then it is
        the answer). True when held."""
        n = 2 if t.round_answer else 1  # a round answer's headline may be two short sentences
        if not self.ours or t.texts or t.tool_seen or t.held is not None or t.handed or not 1 <= len(sents) <= n:
            return False
        if any(x is None for x in sents):
            return False
        if (t.mode is not None and t.mode.quiet) or sum(len(str(x).split()) for x in sents) > HEADLINE_WORDS:
            return False
        if t.round_answer:
            # He moved on as he sent it: never heard live, so held whether or not the quick line was.
            m = t.mode
            if round_keep(m.mark if m is not None else None, " ".join(sents), m.name if m is not None else None):
                return False  # a question, a wait on him, a block or an error is never held
        elif not self._fast_heard(t.turn_id):
            return False
        t.held = list(sents)
        return True

    def _release_headline(self, t: RelayTurn, why: str) -> None:
        """The held headline: spoken when the turn ended with it, else shown only (its sentence
        index is used, so the reply's later sentences keep their places)."""
        if t.held is None:
            return
        held, t.held = t.held, None
        spoken = why == "whole answer"
        if spoken:
            for snt in held:
                self._sentence(t, snt)
        else:
            t.index += len(held)
        log.info("headline-suppressed %s", json.dumps({"sid": self.s.session_id[:8], "turn": t.turn_id,
                                                       "suppressed": not spoken, "reason": why,
                                                       "words": sum(len(str(x).split()) for x in held)}))

    def _mode(self, followup: bool = False) -> quietmode.TurnMode:
        """Who started this turn, the session's setting and his name, for the turn's first block."""
        cfg = getattr(self.s.mgr, "config_dir", None)
        origin = "him" if self.ours else self.origin
        cwd, name = getattr(self.s, "cwd", None), getattr(self.s, "name", None)
        return quietmode.TurnMode(origin, quietmode.policy_quiet(cfg, self.s.session_id, cwd, name),
                                  quietmode.user_name(cfg) if cfg is not None else None, followup,
                                  operator=quietmode.is_operator(cwd, name),
                                  handed=bool(self.turn is not None and self.turn.handed)
                                  or bool(self.round_called and origin in quietmode.NOT_HIS),
                                  long_ack=quietmode.long_ack_on(cfg))

    def interrupted(self) -> None:
        """The turn being followed was interrupted: end it on the page (turn_end, then
        "interrupted"). From the transcript's "[Request interrupted" record, or from a Stop the
        bridge confirmed (an interrupt before the first reply block writes no record at all)."""
        t = self.turn
        self._end()
        if t is not None:
            self._emit({"type": "interrupted", "turn_id": t.turn_id, "session_id": self.s.session_id})
        self.ours = False
        self.origin, self.task_note = None, False

    def _prompt(self, rec: dict, origin: str) -> None:
        """A prompt nobody claimed starts a turn: remember who started it."""
        self.origin, self.handed = origin, False
        to, kind = rec.get("turnOrigin"), (rec.get("origin") or {}).get("kind")
        a = rec.get("attachment") or {}
        self.task_note = to == "task_notification" or kind == "task-notification" \
            or a.get("commandMode") == "task-notification"
        if self.task_note and origin == "routine" and self.chain.his(rec):
            self.origin = "result"  # a task he started reporting back: a reply to him (quietmode.py)

    def _start_ours(self, claimed, text: str | None = None) -> None:
        self._end()
        self.ours = True
        self.origin, self.task_note, self.handed = "him", False, False
        tid = claimed if isinstance(claimed, str) else f"auto-{uuid.uuid4().hex[:10]}"
        if isinstance(claimed, str):
            # His prompt is in the transcript: delivered, before any of the reply is shown.
            self.s.prompt_seen.add(tid)
            self.s._deliv(tid, DELIVERED)
            self.s._typed(tid)
        self.turn = RelayTurn(tid, round_answer=round_answer_note(text))  # the relay already sent turn_start for it

    def _followup(self) -> bool:
        """A background-triggered reply in a voice conversation he is having (see feed)."""
        return (self.source or "background") == "background" and self.s.last_voice_at > 0 \
            and time.monotonic() - self.s.last_voice_at < FOLLOWUP_WINDOW \
            and (self.origin is None or self.task_note) and not self.s.followup_spent

    def _sent(self, call: dict) -> None:
        """Files the agent sent on purpose (SendUserFile, publish_file: images.sent_call): shown
        now, where they were sent in the reply ("sent_files"), and the caption, the agent's own
        words for them, is spoken like its reply. Never the paths. A turn that sends before it
        writes anything starts here."""
        try:
            group = images_mod.sent_group(images_mod.ctx_of_session(self.s), call)
        except Exception as e:  # noqa: BLE001 - a strange call never breaks the follower
            log.warning("sent files for %s: %r", self.s.session_id, e)
            return
        if group is None:
            return
        t = self.turn
        if t is None:
            self.ours = False
            t = self.turn = RelayTurn(f"ext-{uuid.uuid4().hex[:10]}", handed=self.handed)
            self.handed = False
            followup = self._followup()
            if followup:
                self.s.followup_spent = True
            t.mode = self._mode(followup)
            self._emit({"type": "turn_start", "turn_id": t.turn_id, "external": True,
                        "source": self.source or "background", "followup": followup, **self._origin(),
                        **self._quiet(t)})
        if t.mode is None:
            t.mode = self._mode()
        if self.ours:
            self.s.turn_text_seen.add(t.turn_id)
        self._emit({"type": "sent_files", "turn_id": t.turn_id, "session_id": self.s.session_id, **group,
                    **self._quiet(t)})
        log.info("sent-files %s", json.dumps({"sid": self.s.session_id[:8], "turn": t.turn_id,
                                               "images": len(group["images"]), "files": len(group["files"]),
                                               "via": group["via"], "caption": bool(group.get("caption"))}))
        if group.get("caption"):
            for snt in t.chunker.feed(group["caption"] + "\n") + t.chunker.flush():
                self._sentence(t, snt)

    def feed(self, rec: dict) -> None:
        typ = rec.get("type")
        self.images.feed(rec)
        sent = self.images.take_sent()  # placed after this record's own text and tool handling
        self.chain.feed(rec)
        if typ == "attachment":
            if answer_hop(rec) and not self.ours and self.turn is None and self.origin in ANSWERABLE:
                self.origin = "answer"  # the fleet marked this turn his exchange (transcript.answer_hop)
                return
            if relay_turn(rec) and not self.ours and self.turn is None and self.origin in ANSWERABLE:
                self.origin = "relay"  # The Mailman's errand for other agents (transcript.relay_turn)
                return
            a = rec.get("attachment") or {}
            if a.get("type") == "queued_command" and isinstance(a.get("prompt"), str):
                claimed = self.s.claims(a["prompt"])
                if claimed:
                    self._start_ours(claimed, a["prompt"])  # our prompt was absorbed into the running turn
                elif prompt_origin(rec) == "him" and not self.ours and self.origin != "him":
                    # He typed into a routine turn: the reply from here on is his (case d).
                    self._end()
                    self._prompt(rec, "him")
                    self.source = "terminal"
            return
        if typ == "queue-operation":
            # Typed while the session works: Claude Code queued it (the user record comes when
            # it runs). The terminal has it: delivered now, the claim stays for that record.
            claimed = self.s.claims(ps.record_prompt(rec) or "", keep=True)
            if isinstance(claimed, str) and claimed not in self.s.prompt_seen:
                self.s.prompt_seen.add(claimed)
                self.s._deliv(claimed, DELIVERED)
                self.s._typed(claimed)
            return
        if typ == "system" and rec.get("subtype") == "compact_boundary":
            self.boundary = compact_boundary(rec)
            return
        if typ == "user" and not rec.get("isSidechain") and is_compact_summary(rec):
            # Claude Code's own summary after a compaction, not a prompt: one "compaction"
            # event (the client shows a collapsed row; never spoken, never a user bubble).
            # An auto compaction happens mid-turn, so the turn is left running.
            item = compaction_item(rec, self.boundary)
            self.boundary = None
            self._emit({"type": "compaction", **{k: v for k, v in item.items() if k != "role"}})
            return
        if typ == "user" and (_user_text(rec) or "").lstrip().startswith("[Request interrupted"):
            # Escape (at the Mac, or Stop in the app): the turn ends here. Claude Code writes no
            # turn_duration for it, so this is its end; not a message of his (no user bubble).
            self.interrupted()
            return
        if typ == "user":
            text, source = classify_user(rec)
            origin = prompt_origin(rec)
            if text is None:
                if origin in ("routine", "agent"):
                    # A notification that is not shown (a task report, a system note) still
                    # starts a turn: its reply is not his.
                    self._end()
                    self.ours = False
                    self.source = "background"
                    self._prompt(rec, origin)
                return
            claimed = self.s.claims(text)
            if claimed:
                self._start_ours(claimed, text)
                return
            self._end()
            self.ours = False
            self.source = source
            self._prompt(rec, origin or "him")
            if source in ("remote control", "terminal", "telegram", "discord", "imessage", "channel"):
                self.s.last_voice_at = 0.0  # The owner moved to another channel
            if source != "background":
                self._emit({"type": "user_message", "text": text, "source": source,
                            "ts": rec.get("timestamp")})
        elif typ == "assistant" and not rec.get("isSidechain"):
            for b in (rec.get("message") or {}).get("content") or []:
                if isinstance(b, dict) and b.get("type") == "tool_use" and self.turn is not None:
                    # A tool call: no headline after it, and a held one was a headline (the quick
                    # line said it).
                    self.turn.tool_seen = True
                    if not self.turn.round_answer:  # a round answer's headline waits for the next words
                        self._release_headline(self.turn, "turn continues")
                if isinstance(b, dict) and b.get("type") == "tool_use" and round_tool(b.get("name")):
                    # The live Lightning round's round_ready: in a turn he did not start, what the agent
                    # writes after it is its prepare acknowledgement, never lifted by its words.
                    if self.turn is not None and self.turn.round_answer and lines_up(b.get("input")):
                        self.turn.lined_up = True  # his round answer: the next opening is lined up
                    if self.turn is not None and self.turn.mode is not None:
                        if self.turn.mode.origin in quietmode.NOT_HIS:
                            self.turn.mode.handed = True
                    else:
                        self.round_called = True
                    continue
                if isinstance(b, dict) and b.get("type") == "tool_use" and hands_over(b.get("name")):
                    # The live handoff's line was said before the call; a word the harness asks
                    # for after it ("Handed over.") is never spoken (livehandoff.py).
                    if self.turn is not None:
                        self.turn.handed = True
                        if self.turn.mode is not None:
                            self.turn.mode.handed = True  # its words never lift it either
                    else:
                        self.handed = True
                    continue
                if not (isinstance(b, dict) and b.get("type") == "text" and (b.get("text") or "").strip()):
                    continue
                if (self.turn.handed if self.turn is not None else self.handed) and \
                        quietmode.is_housekeeping(quietmode.parse_marker(b["text"])[1]):
                    continue  # "Handed over." after a hand tool: never shown or spoken (history folds it too)
                new = self.turn is None
                if new:
                    self.ours = False
                    self.turn = RelayTurn(f"ext-{uuid.uuid4().hex[:10]}", handed=self.handed)
                    self.handed = False
                    # A background-triggered reply (eg a delegated job reporting back) in a
                    # conversation the owner is having by voice is a follow-up: speak it.
                    # Only a background task's report counts: a scheduled fire, a heartbeat or
                    # another agent's message is never a follow-up (the owner, 2026-11-11).
                    # Once per message of his (2026-11-26: dozens of "still waiting on the
                    # deploy" reports were spoken): the first is his answer, the rest are
                    # background unless they lead with [attention] (quietmode.py).
                    followup = self._followup()
                    if followup:
                        self.s.followup_spent = True
                    self.turn.mode = self._mode(followup)
                t = self.turn
                if not t.round_answer:  # a round answer's: only by words (below), never by a marker line
                    self._release_headline(t, "turn continues")  # more text after a held headline
                if t.mode is None:
                    t.mode = self._mode()  # a turn the relay typed: his
                was_up = t.mode.upgrade is not None
                mark = quietmode.parse_marker(b["text"], t.mode.name)[0]
                text = t.mode.block(b["text"])  # its marker line, if any, is never shown or spoken
                # an agent's former name (PlanBot for The Planner) is never shown or spoken (Dec 12)
                text = shownnames.shown(text, "reply", self.s.session_id)
                if t.mode.upgrade is not None and not was_up:
                    # A marked [ack] made news by the trial (quietmode.long_ack, longAckIsNews): the
                    # false-trigger record (voice/bridge/app/longacks.py lists a day's).
                    log.info("reply-kind-upgraded %s", json.dumps({
                        "sid": self.s.session_id[:8], "agent": getattr(self.s, "name", None), "turn": t.turn_id,
                        "why": t.mode.upgrade["why"], "sentences": t.mode.upgrade["sentences"],
                        "words": t.mode.upgrade["words"], "origin": "him" if self.ours else self.origin,
                        "first": quietmode.first_sentence(text)}))
                if new:
                    self._emit({"type": "turn_start", "turn_id": t.turn_id, "external": True,
                                "source": self.source or "background", "followup": followup, **self._origin(),
                                **self._quiet(t)})
                if self.ours:
                    self.s.turn_text_seen.add(t.turn_id)
                if not text.strip():
                    continue  # only a marker
                if t.round_answer:
                    self._release_headline(t, "round answer goes on")  # other words: the headline is shown only
                if t.texts:
                    self._emit({"type": "delta", "turn_id": t.turn_id, "text": "\n\n", **self._ext(), **self._quiet(t)})
                sents = t.chunker.feed(text + "\n") + t.chunker.flush()
                sents = self._drop_openers(t, sents)  # spoken only: the delta below shows it in full
                held = self._hold_headline(t, sents)  # before texts.append: it must be the first block
                said = not held and self._round_silent(t, mark, text, sents)
                t.texts.append(text)
                self._emit({"type": "delta", "turn_id": t.turn_id, "text": text, **self._ext(), **self._quiet(t)})
                if not held and not said:
                    for snt in sents:
                        self._sentence(t, snt)
                    if t.round_answer and not t.lined_up and not (t.mode is not None and t.mode.quiet):
                        t.spoke_before = True
            for call in sent:
                self._sent(call)
        elif typ == "system" and rec.get("subtype") == "turn_duration":
            self._end()
            self.ours = False
            self.origin, self.task_note, self.handed = None, False, False
            self.round_called = False
        elif typ == "user" and not self.ours:
            pass


class _Expired(Exception):
    """A turn waited too long (24 hours) for the terminal."""


class _Gone(Exception):
    """The pane or the terminal session went away (its own Mac's roster agrees); the relay
    detaches. Its message is a plain sentence for the owner."""


class _Unreachable(RuntimeError):
    """The pane could not be checked (the other Mac or tmux did not answer). A RuntimeError,
    so the runner tries the message again after a pause; never a failure."""


# Plain words (the owner sees them): what happened, and what follows.
UNREACHABLE = "cannot reach the other Mac"
PANE_CLOSED = "has stopped: its terminal window closed, so messages can't reach it until it is started again."
# "no longer running" is matched by the page (rebind.js) to follow a /clear'd session.
ENDED = "is no longer running in its terminal, so messages can't reach it until it is started again."
