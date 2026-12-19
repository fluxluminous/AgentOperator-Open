"""Session ownership, SDK clients, turn queue and event broadcast."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import shutil
import time
import types
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Awaitable, Callable

from .priority import norm_priority
from .chunker import SentenceChunker, shown_field
from . import phonemes
from . import procs
from . import panesend as ps
from . import brief as brief_mod
from . import latenote
from . import driving, site
from .policy import Policy
from .pins import PinStore
from . import receipts as receipts_mod
from . import followall
from . import sendorigin
from .receipts import ReceiptStore
from .delivery import DELIVERED, FAILED, QUEUED, REASONS, TYPING, DeliveryLedger
from . import hosted as hosted_mod
from .hosted import HostedStore
from .relay import PERSONAS as PERSONAS_PATH, RelaySession, Tmux, find_panes, meaningful_name, pane_for_pid, personas
from .relay import GONE as PANE_GONE, pane_state
from . import remote as remote_mod
from . import claudeapp
from . import context as context_mod
from . import moves as moves_mod
from . import names as names_mod
from . import rename as rename_mod
from . import spoken as spoken_mod
from . import turnstate
from . import outofusage
from .models import ModelCatalog
from .himmarks import HimMarks
from .transcript import _origin_of, deep_him_ms, find_session_file, last_him_ms
from .voices import VoiceStore

log = logging.getLogger("fleetvoice.sessions")

HOME = Path.home()
CLAUDE_PROJECTS = HOME / ".claude" / "projects"  # <folder as Claude names it>/<session id>.jsonl


def folder_key(path: str | None) -> str:
    """A working folder the way Claude names its transcript folder (each character that is not
    a letter or digit a hyphen), symlinks resolved, so a folder and a transcript's place compare.
    "" when unknown. "~" is this Mac's home (a registry may write it so)."""
    p = os.path.expanduser(str(path or "").strip()).rstrip("/")
    return re.sub(r"[^A-Za-z0-9]", "-", os.path.realpath(p)) if p else ""


def _differ(a: tuple[str, str], b: tuple[str, str]) -> bool:
    """Two (folder key, persona name) pairs known to be different agents."""
    (fa, na), (fb, nb) = a, b
    return bool((fa and fb and fa != fb) or (na and nb and na != nb))


def moved_folders(moved: dict, registries: list[dict]) -> dict[str, str]:
    """{folder key: one key for all its places} from the fleet's explicit move records: a
    session `fleet.py move` carried to another Mac (moved.json on the Mac it left, the entry's
    `moved_from` in the registry of the Mac it went to) is the same agent in both folders, e.g.
    /Users/sam/code/2DBot and /Users/alex/code/2DBot. A record, never a guess."""
    pairs = [(r.get("from_cwd"), r.get("to_cwd")) for r in (moved or {}).values() if isinstance(r, dict)]
    for reg in registries:
        pairs += [((e.get("moved_from") or {}).get("cwd"), e.get("cwd")) for e in (reg or {}).values()
                  if isinstance(e, dict) and isinstance(e.get("moved_from"), dict)]
    root: dict[str, str] = {}

    def find(k: str) -> str:
        while root.get(k, k) != k:
            k = root[k]
        return k
    for a, b in pairs:
        ka, kb = folder_key(a), folder_key(b)
        if ka and kb and ka != kb:
            ra, rb = find(ka), find(kb)
            if ra != rb:
                root[max(ra, rb)] = min(ra, rb)
    return {k: find(k) for k in root}


async def _clear_start_exec(target, machine: str, args: list[str], timeout: float) -> tuple[int, str]:
    """fleet.py on the session's Mac for the clear start mark (newagent.fleet_exec; tests swap
    this one name)."""
    from . import newagent
    return await newagent.fleet_exec(target, machine, args, timeout)


DEFAULT_SCRATCH = site.path("scratch_dir", site.VOICE_DIR / "scratch")  # voice/scratch unless site.json says otherwise
SDK_CACHE_TTL = 20.0
RECENT_LIMIT = int(os.environ.get("FLEETVOICE_RECENT_LIMIT", "40"))
# The fleet's own one-shot runs (`claude -p` from fleet/fleet.py: the attention classifier,
# the heartbeat triage) start in the fleet home folder. Nobody can open or talk to them, so
# rows there are internal: hidden like test sessions, behind the same toggle. By folder, on
# any Mac (a remote's home differs), never by name.
_FLEET_HOME_RE = re.compile(r"^/(?:Users|home)/[^/]+/\.agentoperator/fleet(?:/|$)")


def internal_cwd(cwd: str | None, home: Path = HOME) -> bool:
    """True for a session started in the fleet home folder (~/.agentoperator/fleet) or under it."""
    if not cwd:
        return False
    local = str(home / ".agentoperator" / "fleet")
    return cwd == local or cwd.startswith(local + os.sep) or bool(_FLEET_HOME_RE.match(cwd))


def is_hidden_row(row: dict, registry: dict) -> bool:
    """True when the row is a hidden fleet persona's (its registry entry says "hidden": true:
    the operator's support agent, fleet.py _is_hidden)."""
    e = claudeapp._entry_for(row, registry) if registry else None
    return isinstance(e, dict) and bool(e.get("hidden"))


SESSION_KINDS = ("project", "codebase", "specialist", "service")


def annotate_kinds(rows: list[dict], registries: dict[str, dict]) -> None:
    """agent_kind and project on the rows of fleet personas whose record names a kind (fleet.py
    kind, set_session_kind): the app draws its Sessions list in sections from them (PROJECTS with
    each code base under its project, SPECIALISTS, SERVICES, OTHER). registries: {machine:
    personas.json}. Only the persona's own session (not a helper run in its folder) and a row of
    a Mac that answered. The row's own "kind" is Claude's and is left alone."""
    for r in rows:
        reg = registries.get(r.get("machine")) or {}
        if not reg or r.get("persona_main") is False and r.get("session_id") not in reg:
            continue
        e = claudeapp._entry_for(r, reg)
        if not isinstance(e, dict):
            continue
        if e.get("muted") is True:
            # F-178 (fleet/mute.py): muted, so it never reaches out; its needs go to its
            # project leader (mute_leader) or stay quietly on its row. Every device reads it here.
            r["muted"] = True
            p = e.get("project") if e.get("kind") != "project" else None
            if isinstance(p, str) and p.strip():
                r["mute_leader"] = p.strip()
        k = e.get("kind")
        if k in SESSION_KINDS:
            r["agent_kind"] = k
        lead = e.get("leads_project")
        if isinstance(lead, str) and lead.strip() and k != "project":
            # an existing session leading a project under the project's name (create_project)
            r["leads_project"] = lead.strip()
        elif k != "project" and isinstance(e.get("project"), str) and e["project"].strip():
            # a member of any kind (move_to_project): its project's head, fleet name plus Mac
            r["project"] = e["project"].strip()
            pm = e.get("project_machine")
            if isinstance(pm, str) and pm.strip():  # the head's Mac (it may not be this one)
                r["project_machine"] = pm.strip()


def public_rows(rows: list[dict]) -> list[dict]:
    """The rows anyone may see or address: without the fleet's hidden agents (hidden_agent).
    The app's session list, the wake-name targets and live handoff all read through this."""
    return [r for r in rows if not r.get("hidden_agent")]


# --------------------------------------------------------------------------
# Errors (mapped to HTTP codes in main.py)
# --------------------------------------------------------------------------
class BridgeError(Exception):
    status = 400

    def __init__(self, message: str, **extra: Any):
        super().__init__(message)
        self.message = message
        self.extra = extra


class NotFound(BridgeError):
    status = 404


class OwnedElsewhere(BridgeError):
    status = 409


class Unavailable(BridgeError):
    status = 503


class NotAttachable(BridgeError):
    """Refused by policy (protected path or missing cwd)."""
    status = 409


# --------------------------------------------------------------------------
# claude CLI helpers
# --------------------------------------------------------------------------
def claude_bin() -> str:
    env = os.environ.get("FLEETVOICE_CLAUDE_BIN")
    if env:
        return env
    found = shutil.which("claude")
    if found:
        return found
    fallback = HOME / ".local" / "bin" / "claude"
    return str(fallback)


class AgentsCache:
    """The live sessions of one Mac, without touching its keychain on a timer.

    `read_files` reads Claude's own per-process records (~/.claude/sessions, no keychain):
    it returns the list, None when that Mac has no sessions folder, or raises Unavailable.
    One answer serves every caller for `fresh` seconds (several relays poll at once).
    `run_cli` (`claude agents --json`, which reads the login keychain) runs only when the
    files are missing, at most once per `fallback_every` s, waiting twice as long after each
    failure (up to `max_backoff`); in between, its last answer is reused.
    2026-11-25: polling the CLI every 2 s took down bluemac's securityd and locked its keychain."""

    def __init__(self, read_files: Callable[[], Awaitable[list[dict] | None]],
                 run_cli: Callable[[], Awaitable[list[dict]]], fresh: float = 1.5,
                 fallback_every: float = 60.0, max_backoff: float = 900.0,
                 clock: Callable[[], float] = time.monotonic):
        self.read_files, self.run_cli = read_files, run_cli
        self.fresh, self.fallback_every, self.max_backoff, self.clock = fresh, fallback_every, max_backoff, clock
        self._val: list[dict] | None = None
        self._at = 0.0
        self._cli_val: list[dict] | None = None
        self._cli_next = 0.0
        self._cli_fails = 0
        self._lock: asyncio.Lock | None = None
        self._lock_loop: Any = None

    async def get(self) -> list[dict]:
        loop = asyncio.get_running_loop()
        if self._lock is None or self._lock_loop is not loop:  # a lock belongs to one event loop
            self._lock, self._lock_loop = asyncio.Lock(), loop
        async with self._lock:
            if self._val is not None and self.clock() - self._at < self.fresh:
                return [dict(a) for a in self._val]
            val = await self._load()
            self._val, self._at = val, self.clock()
            return [dict(a) for a in val]

    async def _load(self) -> list[dict]:
        agents = await self.read_files()
        if agents is not None:
            return agents
        now = self.clock()
        if now < self._cli_next:
            if self._cli_val is not None:
                return self._cli_val
            raise Unavailable("the sessions list cannot be read there yet (waiting to retry)")
        try:
            agents = await self.run_cli()
        except Exception:
            self._cli_fails += 1
            self._cli_next = now + min(self.max_backoff, self.fallback_every * 2 ** self._cli_fails)
            raise
        self._cli_fails = 0
        self._cli_next = now + self.fallback_every
        self._cli_val = agents
        return agents


async def read_local_agents(sessions_dir: Path | None = None) -> list[dict] | None:
    """This Mac's live sessions from ~/.claude/sessions and `ps` (what `claude agents --json`
    prints, without the keychain), or None when there is no sessions folder."""
    d = sessions_dir or HOME / ".claude" / "sessions"
    if not d.is_dir():
        return None

    def read() -> str:
        parts = []
        for f in d.glob("*.json"):
            try:
                parts.append(f.read_text())
            except OSError:
                pass
        return "".join(parts)
    text = await asyncio.to_thread(read)
    try:
        proc = await asyncio.create_subprocess_exec(
            "ps", "-A", "-o", "pid=,lstart=", env={**os.environ, "TZ": "UTC"},
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        out, _ = await procs.communicate(proc, 10)  # killed and reaped on a timeout or cancel
    except (OSError, asyncio.TimeoutError) as e:
        raise Unavailable(f"cannot list processes: {e}")
    starts = remote_mod.parse_starts(out.decode("utf-8", "replace").splitlines())
    return add_name_sources(remote_mod.agents_from_records(remote_mod.parse_records(text), starts), d)


async def fetch_agents() -> list[dict]:
    """This Mac's live sessions (`claude agents --json` shape), from Claude's session files;
    the CLI only as a rare fallback. Raises Unavailable if they cannot be read."""
    return await LOCAL_AGENTS.get()


async def cli_agents() -> list[dict]:
    """Run `claude agents --json` (reads the login keychain: never on a timer). Raises
    Unavailable if it cannot be read."""
    try:
        proc = await asyncio.create_subprocess_exec(
            claude_bin(), "agents", "--json",
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            cwd=str(HOME),
        )
        out, err = await procs.communicate(proc, 10)
    except (OSError, asyncio.TimeoutError) as e:
        raise Unavailable(f"cannot run `claude agents --json`: {e}")
    if proc.returncode != 0:
        raise Unavailable(f"`claude agents --json` failed: {err.decode()[:200]}")
    try:
        data = json.loads(out.decode() or "[]")
    except json.JSONDecodeError as e:
        raise Unavailable(f"`claude agents --json` returned bad JSON: {e}")
    return add_name_sources(data if isinstance(data, list) else [])


LOCAL_AGENTS = AgentsCache(read_local_agents, cli_agents)


def add_name_sources(agents: list[dict], sessions_dir: Path | None = None) -> list[dict]:
    """Put Claude's own "nameSource" on each agent ("user": set by a human with /rename or
    --name; "derived": Claude's auto name), and "statusUpdatedAt" (ms: when its busy / idle
    flag last changed, for turnstate.py) when the file's status is the one listed.
    `claude agents --json` leaves both out; they are in ~/.claude/sessions/<pid>.json. Read
    only. A file for another session (a reused pid) or one that cannot be read leaves the agent
    as it is (display_names then goes by pattern)."""
    d = sessions_dir or HOME / ".claude" / "sessions"
    for a in agents:
        if not isinstance(a, dict) or not isinstance(a.get("pid"), int) \
                or (a.get("nameSource") and a.get("statusUpdatedAt")):
            continue
        try:
            f = json.loads((d / f"{a['pid']}.json").read_text())
        except (OSError, ValueError):
            continue
        if not isinstance(f, dict) or f.get("sessionId") != a.get("sessionId"):
            continue
        if f.get("nameSource") and not a.get("nameSource"):
            a["nameSource"] = str(f["nameSource"])
        if isinstance(f.get("statusUpdatedAt"), (int, float)) and f.get("status") == a.get("status"):
            a["statusUpdatedAt"] = f["statusUpdatedAt"]
    return agents


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _parent_pid(pid: int) -> int | None:
    try:
        import subprocess

        out = subprocess.run(["ps", "-o", "ppid=", "-p", str(pid)],
                             capture_output=True, text=True, timeout=3).stdout.strip()
        return int(out) if out else None
    except Exception:
        return None


def is_own_pid(pid: int | None, own_pids: set[int]) -> bool:
    if not pid:
        return False
    if pid in own_pids:
        return True
    return _parent_pid(pid) == os.getpid()


def find_terminal_owner(session_id: str, agents: list[dict], own_pids: set[int],
                        own_check: Callable[[int | None, set[int]], bool] = is_own_pid,
                        alive_check: Callable[[int], bool] = _pid_alive) -> dict | None:
    """Return the agents entry of a live process (not ours) holding session_id."""
    for a in agents:
        if a.get("sessionId") != session_id:
            continue
        pid = a.get("pid")
        if not isinstance(pid, int) or not alive_check(pid):
            continue
        if own_check(pid, own_pids):
            continue
        return a
    return None


# --------------------------------------------------------------------------
# Roster merge (pure, unit tested)
# --------------------------------------------------------------------------
def _info_get(info: Any, key: str):
    if info is None:
        return None
    if isinstance(info, dict):
        return info.get(key)
    return getattr(info, key, None)


def merge_roster(agents: list[dict], infos: list[Any], bridge: dict[str, dict],
                 voices: Callable[[str], dict], own_pids: set[int],
                 meta: dict[str, dict] | None = None,
                 alive_check: Callable[[int], bool] = _pid_alive,
                 block_reason: Callable[[str | None], str | None] | None = None,
                 relay_panes: dict[str, str] | None = None,
                 display: dict[str, dict] | None = None) -> list[dict]:
    """Merge liveness, SDK metadata, bridge state and voices into roster rows.

    agents:  `claude agents --json` entries (pid, cwd, kind, sessionId, name, status)
    infos:   SDK list_sessions() items (SDKSessionInfo or dicts)
    bridge:  {session_id: {"attached": bool, "busy": bool}}
    meta:    bridge-created sessions {session_id: {"name", "cwd", "created"}}
    block_reason: policy check on cwd; a non-None reason makes the row not attachable
    relay_panes: {session_id: tmux pane} for terminal-owned sessions reachable in relay mode
    display: {session_id: {"name", "aliases"}} human names for live terminal sessions

    Each row gets `mode`: "sdk" (the bridge owns the Claude process), "relay" (a tmux
    terminal owns it and the bridge types into its pane), or None (not attachable).
    Rows that share a project dir and a name collapse into the most recently active one.
    """
    meta = meta or {}
    relay_panes = relay_panes or {}
    display = display or {}
    rows: dict[str, dict] = {}
    order: list[str] = []

    def row(sid: str) -> dict:
        if sid not in rows:
            rows[sid] = {"session_id": sid, "name": None, "cwd": None, "live": False,
                         "owner": None, "status": None, "summary": None,
                         "last_active": None, "pid": None}
            order.append(sid)
        return rows[sid]

    live_agents: dict[str, dict] = {}
    for a in agents:
        sid = a.get("sessionId")
        pid = a.get("pid")
        if not sid or not isinstance(pid, int) or not alive_check(pid):
            continue
        live_agents[sid] = a
        r = row(sid)
        r["name"] = a.get("name") or r["name"]
        r["cwd"] = a.get("cwd") or r["cwd"]
        r["live"] = True
        r["pid"] = pid
        r["status"] = a.get("status")
        r["status_at"] = a.get("statusUpdatedAt")  # ms, when the flag last changed (turnstate.py)
        r["owner"] = "bridge" if pid in own_pids else "terminal"
        r["kind"] = a.get("kind")
        started = a.get("startedAt")
        if isinstance(started, (int, float)):
            r["last_active"] = int(started)

    for sid, m in meta.items():
        r = row(sid)
        # The name given at creation, until Claude has it (the bridge renames the session in
        # Claude after its first turn); after that Claude's own name wins (a /rename there).
        if m.get("pending") or not r["name"]:
            r["name"] = m.get("name") or r["name"]
        r["cwd"] = r["cwd"] or m.get("cwd")
        if r["last_active"] is None and m.get("created"):
            r["last_active"] = int(m["created"] * 1000)

    for info in infos:
        sid = _info_get(info, "session_id")
        if not sid:
            continue
        r = row(sid)
        title = _info_get(info, "custom_title")
        title = title if meaningful_name(title) else None  # never the fleet's nudge as a name
        summary = _info_get(info, "summary")
        if title and not r["live"] and not (meta.get(sid) or {}).get("pending"):
            r["name"] = title  # a closed session: its /rename title in the transcript
            r["name_source"] = "claude"
        r["name"] = r["name"] or title
        r["cwd"] = r["cwd"] or _info_get(info, "cwd")
        first = _info_get(info, "first_prompt")
        r["summary"] = next((x for x in (summary, first) if x and not ps.fleet_typed(x)), None)
        lm = _info_get(info, "last_modified")
        if isinstance(lm, (int, float)):
            r["last_active"] = max(r["last_active"] or 0, int(lm))

    for sid, b in bridge.items():
        r = row(sid)
        if b.get("relay"):
            pass  # the terminal still owns it; liveness comes from `claude agents`
        elif b.get("attached"):
            r["live"] = True
            r["owner"] = "bridge"
            r["status"] = "busy" if b.get("busy") else "idle"
        r["cwd"] = r["cwd"] or b.get("cwd")
        r["name"] = r["name"] or b.get("name")

    out = []
    for sid in order:
        r = rows[sid]
        d = display.get(sid) if r["live"] else None
        r["aliases"] = []
        r["persona"] = None
        r["persona_main"] = False
        if d:
            r["aliases"] = [a for a in d.get("aliases") or [] if a]
            r["persona"] = d.get("persona") or None
            r["persona_main"] = bool(d.get("persona_main"))
            r["name"] = d.get("name") or r["name"]
            r["name_source"] = d.get("source") if d.get("name") else None
            if d.get("check"):
                r["name_check"] = d["check"]  # read and removed by namecheck.run
        # Where the name came from: "claude" (set there by a human), "persona" (fleet), "default".
        r["name_source"] = r.get("name_source") or "default"
        if not r["name"]:
            base = os.path.basename((r["cwd"] or "").rstrip("/")) or sid[:8]
            r["name"] = base
        v = voices(sid, r["cwd"])
        r["voice"] = v["voice"]
        r["speed"] = v["speed"]
        r["greeting"] = v.get("greeting")
        r["attachable"] = (not r["live"]) or r["owner"] == "bridge"
        r["mode"] = "sdk" if r["attachable"] else None
        r["pane"] = None
        if not r["attachable"]:
            pane = relay_panes.get(sid)
            if pane and r["owner"] == "terminal":
                # Relay never owns the process, so protected paths do not apply.
                r.update(attachable=True, mode="relay", pane=pane, reason=None)
            else:
                who = f"pid {r['pid']}" if r.get("pid") else "another process"
                r["reason"] = f"open in a terminal outside tmux ({who}); close it there to attach"
        else:
            r["reason"] = None
            why = block_reason(r["cwd"]) if block_reason else None
            if why:
                r["attachable"] = False
                r["mode"] = None
                r["reason"] = why
        r["attached"] = bool(bridge.get(sid, {}).get("attached"))
        r.setdefault("kind", None)
        out.append(r)

    out = name_collisions(dedupe_rows(out))
    # Live first, then most recently active.
    out.sort(key=lambda r: (not r["live"], -(r["last_active"] or 0)))
    return out


def dedupe_rows(rows: list[dict]) -> list[dict]:
    """Collapse rows with the same project dir and name (old transcripts left in the
    same folder), keeping the live one, else the attached one, else the newest. Live first:
    a relay still attached under a session id that /clear ended is a dead row, and ranking
    attached first let it hide the live session (Sketch2CNC, 2026-11-28)."""
    best: dict[tuple, dict] = {}
    order: list[tuple] = []
    for r in rows:
        if not r.get("cwd") or not r.get("name") or (
                r.get("live") and any(o.get("live") and o is not r and o.get("cwd") == r.get("cwd")
                                      and (o.get("name") or "").lower() == r["name"].lower()
                                      for o in rows)):
            # two live sessions in one folder are both real: keep each (renamed below)
            key = ("id", r["session_id"])
        else:
            key = (r["cwd"].rstrip("/"), r["name"].strip().lower())
        rank = (bool(r.get("live")), bool(r.get("attached")), r.get("last_active") or 0)
        cur = best.get(key)
        if cur is None:
            order.append(key)
            best[key] = r
        elif rank > (bool(cur.get("live")), bool(cur.get("attached")), cur.get("last_active") or 0):
            best[key] = r
    return [best[k] for k in order]


def name_collisions(rows: list[dict]) -> list[dict]:
    """Two live sessions with the same name: add the session id prefix to each."""
    seen: dict[str, list[dict]] = {}
    for r in rows:
        if r.get("live") and r.get("name"):
            seen.setdefault(r["name"].lower(), []).append(r)
    for group in seen.values():
        if len(group) > 1:
            for r in group:
                r["aliases"] = list(dict.fromkeys((r.get("aliases") or []) + [r["name"]]))
                r["name"] = f"{r['name']} {r['session_id'][:4]}"
    return rows


# --------------------------------------------------------------------------
# Attention state for sorting: the fleet's own hook log and attention verdicts
# --------------------------------------------------------------------------
_HOOK_STATE = {"SessionStart": "working", "UserPromptSubmit": "working", "Stop": "idle",
               "StopFailure": "idle", "Notification": "needs_attention", "SessionEnd": "closed"}


def _clean_hint(text: str) -> str:
    """As fleet.py: drop XML-ish wrappers (<channel ...>) so a hint reads as content."""
    s = re.sub(r"<[^>]{0,200}>", " ", text or "")
    s = re.sub(r"<[^>]*$", "", s)
    return re.sub(r"\s+", " ", s).strip()[:200]


_FLEET_TEXT = re.compile(r"\s*(\[fleet|<task-notification|<channel|<agent-message|Another Claude session)")


def _fold_fleet_wait(waits: dict, sid: str, e: dict) -> None:
    """As fleet.py _fold_wait: a Stop with wait=yes starts (or renews the ask of) a wait on him; his own
    prompt (origin human or reply) and SessionEnd end it; a fleet-typed turn leaves it in place."""
    ev = e.get("event")
    if ev == "Stop" and e.get("wait") == "yes":
        w = waits.setdefault(sid, {"since": float(e.get("ts") or 0)})
        w["ask"] = str(e.get("ask") or w.get("ask") or "")
    elif ev == "UserPromptSubmit":
        origin = e.get("origin") or ("fleet" if _FLEET_TEXT.match(str(e.get("hint") or "")) else "human")
        if origin in ("human", "reply"):
            waits.pop(sid, None)
    elif ev == "SessionEnd":
        waits.pop(sid, None)


def fleet_states(status_log: Path, attn_cache: Path, max_bytes: int = 2_000_000) -> dict[str, dict]:
    """{session_id: {"state", "ts", "summary", "hint"}} from the last hook event per session
    in the fleet's status.jsonl (read from the end), refined by attn-cache verdicts
    (blocked / done). summary: what the owner must do (the triage verdict's line, or the
    permission ask of a Notification); hint: the last prompt or notification text."""
    out: dict[str, dict] = {}
    hints: dict[str, str] = {}
    waits: dict[str, dict] = {}  # the fleet's own waiting_on_owner per session (_fold_fleet_wait)
    try:
        with open(status_log, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(max(0, size - max_bytes))
            data = f.read()
    except OSError:
        data = b""
    for line in data.splitlines():
        if b'"session_id"' not in line:
            continue
        try:
            e = json.loads(line)
        except (json.JSONDecodeError, UnicodeDecodeError):
            continue
        st = _HOOK_STATE.get(e.get("event"))
        sid = e.get("session_id")
        if sid and e.get("hint") and "waiting for your input" not in str(e["hint"]):
            hints[sid] = _clean_hint(str(e["hint"]))  # the CLI's generic idle notice says nothing
        if st == "needs_attention" and "waiting for your input" in str(e.get("hint") or ""):
            st = "idle"  # the CLI's generic 60 s idle notice, not a permission gate (as fleet.py)
        if sid:
            _fold_fleet_wait(waits, sid, e)
        if st and sid:
            # event and transcript_path: turnstate.py settles a "working" that outlived its turn
            out[sid] = {"state": st, "ts": float(e.get("ts") or 0), "event": e.get("event"),
                        "transcript_path": e.get("transcript_path")}
            if e.get("event") == "Notification" and e.get("hint") \
                    and "waiting for your input" not in str(e["hint"]):
                out[sid]["summary"] = _clean_hint(str(e["hint"]))  # the actual permission ask
    try:
        verdicts = json.loads(Path(attn_cache).read_text())
    except (OSError, json.JSONDecodeError):
        verdicts = {}
    for sid, v in (verdicts or {}).items():
        cur = out.get(sid)
        if cur and cur["state"] == "idle" and isinstance(v, dict) and v.get("verdict") in ("blocked", "done") \
                and float(v.get("since") or 0) >= cur["ts"] - 5:
            cur["state"] = v["verdict"]
            if v.get("summary"):
                cur["summary"] = str(v["summary"])[:300]
    # The fleet's own rule (fleet.py _is_waiting, the waiting_on_owner tool): a turn whose Stop said
    # wait=yes waits on him until he himself next prompts that session, whatever the triage cache
    # says. Until Dec 17 the roster read only the cache, so an ask the cache called "expired" or
    # "done" (PromoBot, , 6 hours, L-299) was idle here, never a
    # verdict, while the fleet listed it as waiting.
    for sid, w in waits.items():
        cur = out.get(sid)
        if not cur:
            continue
        cur["fleet_waits"] = {"since": w["since"], "ask": w.get("ask") or ""}
        if cur["state"] in ("idle", "done"):
            if w.get("ask"):
                cur["summary"] = w["ask"][:300]  # his question, not the cache's line about the turn
            cur["state"] = "blocked"
    # The fleet's ask ledger (Dec 17, 5:07 PM, L-299: PromoBot's open in
    # the ledger while its later news reply said nothing, so nothing here offered it): an ask open there
    # keeps its agent waiting on him whatever its later replies were, until the ledger closes it.
    for sid, a in ledger_open(status_log.parent / "asks.json").items():
        if sid in out:
            out[sid]["ledger_ask"] = a
    for sid, h in hints.items():
        if sid in out:
            out[sid]["hint"] = h
    return out


def ledger_open(path: Path) -> dict[str, dict]:
    """{sid: {id, text, at}} of the newest ask open in the fleet's ask ledger per session (state open:
    not answered, deferred, withdrawn or bounced). Empty when the ledger cannot be read."""
    try:
        d = json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return {}
    asks = (d or {}).get("asks") if isinstance(d, dict) else None
    out: dict[str, dict] = {}
    for a in (asks.values() if isinstance(asks, dict) else asks or []):
        if not isinstance(a, dict) or a.get("state") != "open" or not a.get("sid"):
            continue
        at = float(a.get("created") or 0)
        if a["sid"] not in out or at >= out[a["sid"]]["at"]:
            out[a["sid"]] = {"id": str(a.get("id") or ""), "text": str(a.get("text") or "")[:300], "at": at}
    return out


def ledger_row(r: dict, ledger: dict) -> None:
    """An ask open in the fleet's ledger for this row's session, on any Mac (Dec 17, 9:11 PM, L-299):
    until then only a session with a hook line on THIS Mac got its ledger_ask (fleet_states), so
    RETRO_CORE on bluemac was open in the
    ledger while its later news reply asked nothing, and the bridge offered the page nothing."""
    a = (ledger or {}).get(r.get("session_id"))
    if a and not r.get("ledger_ask") and r.get("state") != "closed":
        r["ledger_ask"] = a


def attention_state(r: dict, hook: dict | None) -> None:
    """Set r["state"] (blocked | needs_attention | working | idle | done | closed) and
    refresh r["last_active"] from the hook time."""
    status = (r.get("status") or "").lower()
    if not r.get("live"):
        state = "closed"
    elif hook and hook["state"] != "closed":
        state = hook["state"]
        if state == "idle" and status == "busy":
            state = "working"
    elif status in ("busy", "working"):
        state = "working"
    elif status in ("blocked", "needs_attention"):
        state = status
    else:
        state = "idle"
    r["state"] = state
    if hook and hook.get("fleet_waits") and state != "closed":
        r["fleet_waits"] = hook["fleet_waits"]  # the fleet says it waits on him (GET api/waiters)
    if hook and hook.get("ledger_ask") and state != "closed":
        r["ledger_ask"] = hook["ledger_ask"]  # an ask open in the fleet's ledger (web openItems kind "ask")
    r["priority"] = norm_priority((hook or {}).get("priority"))
    # What the owner must do (blocked, needs attention) or what got done: the triage line,
    # else the last prompt or notification. "summary" is taken (the session's topic).
    if hook and state in ("blocked", "needs_attention", "done"):
        r["need"] = hook.get("summary") or None
        r["need_hint"] = hook.get("hint") or None
    if hook and state == "needs_attention" and hook.get("ts"):
        r["need_at"] = hook["ts"]  # when this ask came: a second prompt is a new block (web blockedvoice.js)
    if hook and state == "blocked" and hook.get("ts"):
        # When the turn the fleet's verdict is about ended (its Stop hook). The CLI's busy flag and
        # its status_at move with background work after that (sub-agents, a watcher), so the page
        # dates the verdict by this, never by them (web rapidfire.js verdictForHim, A7, Dec 6).
        r["verdict_at"] = hook["ts"]
    if hook and hook.get("ts"):
        r["last_active"] = max(r.get("last_active") or 0, int(hook["ts"] * 1000))


_AUTO_SUFFIX = re.compile(r"(.+)-[0-9a-z]{2,4}")


def _slug(s: str | None) -> str:
    return re.sub(r"[^a-z0-9]", "", str(s or "").lower())


def display_names(agents: list[dict], panes: dict[str, str], windows: dict[str, str],
                  persona_list: list[dict]) -> dict[str, dict]:
    """Names for live sessions: {sid: {"name", "source", "aliases", "persona"}}. The rule:

    1. Claude's name, when a human set it (/rename in the session, or --name at launch):
       shown exactly as Claude has it. source "claude".
    2. Else (Claude has only its auto name, like "agentoperator-2a", or none) and the session
       is a fleet persona: the persona's name as the app showed it before nicknames (its tmux
       window name set on purpose, "SproutBot", else the registry name). source "persona".
    3. Else, not a persona: also what the app showed before (the window name, Claude's auto
       name without its suffix, the folder). source "default".

    Human-set or auto: Claude's own "nameSource" ("user" or "derived"), which is in
    ~/.claude/sessions/<pid>.json (add_name_sources; the remote probe's @@NAMESRC). When that
    is not known, the pattern: an auto name is the folder (or persona) name, lowercased,
    plus "-" and 2 to 4 letters or digits. A /rename flips nameSource to "user" at once and
    the roster re-reads it on every list, so the app follows with no restart.
    Every candidate (window, Claude's name, persona, the auto name's stem, folder) is kept
    as an alias, so "Hey agentoperator" still wakes OperatorLab; nicknames come on top."""
    out: dict[str, dict] = {}
    for a in agents:
        sid = a.get("sessionId")
        if not sid:
            continue
        cwd = (a.get("cwd") or "").rstrip("/")
        pane = panes.get(sid)
        base = os.path.basename(cwd)
        persona = next((p for p in persona_list if p["session_id"] == sid), None) \
            or next((p for p in persona_list if pane and p.get("pane") == pane), None) \
            or next((p for p in persona_list if cwd and (p.get("cwd") or "").rstrip("/") == cwd), None)
        pname = (persona or {}).get("name")
        aname = (a.get("name") or "").strip()
        m = _AUTO_SUFFIX.fullmatch(aname)
        auto = bool(m) and _slug(m.group(1)) in {_slug(base), _slug(pname)} - {""}
        src = a.get("nameSource")
        human = bool(aname) and (src == "user" or (src != "derived" and not auto))
        # Not his name, whatever Claude says (it marks both "user"): the fleet's own nudge as a
        # title, or, for a persona, a copied session's automatic "<first prompt> (Branch)" title.
        # The persona or launch name shows instead (OperatorLab, 2026-12-09).
        if ps.fleet_typed(aname) or (pname and ps.branch_title(aname)):
            human = False
        window = windows.get(pane) if pane else None
        # persona_main: the persona's own managed session (its registered id or its pane), not just
        # another process in its folder (a headless job: live handoff name resolution, 2026-11-29)
        main = bool(persona) and (persona["session_id"] == sid or bool(pane and persona.get("pane") == pane))
        # The agent's expected name (its registry "title", fleet/agentnames.py): shown instead of
        # a name nobody chose, never over one a person set (the owner, 2026-12-09, L-207).
        expect = (persona or {}).get("title") if main else None
        expect = expect if expect and meaningful_name(expect) and not ps.fleet_typed(expect) else None
        # A name a person set in the Mac's name map (title_map) wins over the agent's other own
        # names (its persona or tmux window name): OperatorLab shows as "The Surveyor" at once,
        # while the name check renames it in Claude when idle (the owner, 2026-12-09, L-212).
        own = [n for n in (pname, window) if n] if expect and (persona or {}).get("title_map") else []
        if human and own and aname.casefold() in {n.casefold() for n in own} \
                and aname.casefold() != expect.casefold():
            human = False
        # Not human-set: the candidates exactly as before nicknames (a strict stem match), so
        # nothing that is not a persona changes; a persona never shows Claude's auto name.
        old_auto = bool(m) and m.group(1).lower() in {base.lower(), (pname or "").lower()}
        title = aname if aname and meaningful_name(aname) and (human or not (old_auto or pname)) else None
        cands = [window, title, pname, m.group(1) if (old_auto or auto and not human) else None, aname, base]
        if human:
            name, source = aname, "claude"
        elif expect:
            name, source = expect, "persona"
        else:  # exactly what the app showed before nicknames
            name = next((c for c in cands if c and meaningful_name(c)), None)
            if name and base and name.lower() == base.lower():
                name = base  # the folder usually has the human casing ("housekit" -> "HouseKit")
            source = "persona" if pname else "default"
        if expect:
            cands.insert(0, expect)
        out[sid] = {"name": name, "source": source, "aliases": list(dict.fromkeys(c for c in cands if c and not ps.fleet_typed(c))),
                    "persona": pname or None, "persona_main": main,  # persona: the stable agent identity (web pins survive /clear)
                    # for the name check and the voice carry-over (namecheck.py)
                    "check": {"expected": expect, "claude": aname, "source": src, "own": own,
                              "replaces": (persona or {}).get("replaces") if main else None} if main else None}
    return out


# --------------------------------------------------------------------------
# Per-session state
# --------------------------------------------------------------------------
@dataclass
class Turn:
    turn_id: str
    chunker: SentenceChunker = field(default_factory=SentenceChunker)
    index: int = 0
    blocks: list[str] = field(default_factory=list)
    open_text: dict[int, list[str]] = field(default_factory=dict)
    saw_stream: bool = False
    interrupted: bool = False
    fallback_texts: list[str] = field(default_factory=list)
    fallback_tools: list[str] = field(default_factory=list)
    tools: list[str] = field(default_factory=list)  # tool calls streamed so far (turn_open)
    done: asyncio.Event = field(default_factory=asyncio.Event)


class BridgeSession:
    def __init__(self, mgr: "SessionManager", session_id: str, cwd: str,
                 new: bool, name: str | None):
        self.mgr = mgr
        self.session_id = session_id
        self.cwd = cwd
        self.new = new
        self.name = name
        self.queue: asyncio.Queue = asyncio.Queue()
        self.task: asyncio.Task | None = None
        self.ready = asyncio.Event()
        self.stop = asyncio.Event()
        self.idle = asyncio.Event()
        self.idle.set()
        self.attached = False
        self.client = None
        self.child_pid: int | None = None
        self.turn: Turn | None = None
        self.connect_error: str | None = None
        self.last_activity = mgr.clock()
        self.idle_credit = 0.0  # seconds already unused before a restart (resume_hosted)
        self.release_reason: str | None = None  # why the bridge let go of it ("idle")

    # -- lifecycle ----------------------------------------------------------
    def start(self) -> None:
        self.task = asyncio.create_task(self._runner(), name=f"session-{self.session_id[:8]}")

    def _options(self):
        from claude_agent_sdk import ClaudeAgentOptions

        kw: dict[str, Any] = dict(
            include_partial_messages=True,
            cwd=self.cwd,
            permission_mode="bypassPermissions",
            setting_sources=["user", "project", "local"],
        )
        if self.new:
            kw["session_id"] = self.session_id
        else:
            kw["resume"] = self.session_id
        cli = os.environ.get("FLEETVOICE_SDK_CLI")
        if cli:
            kw["cli_path"] = cli
        return ClaudeAgentOptions(**kw)

    async def _runner(self) -> None:
        from claude_agent_sdk import ClaudeSDKClient

        client = ClaudeSDKClient(self._options())
        reader: asyncio.Task | None = None
        stop_wait = asyncio.create_task(self.stop.wait())
        try:
            await client.connect()
            self.client = client
            try:
                self.child_pid = client._transport._process.pid  # type: ignore[attr-defined]
            except Exception:
                self.child_pid = None
            self.attached = True
            self.last_activity = self.mgr.clock() - self.idle_credit
            self.mgr._on_attached(self)
            self.idle_credit = 0.0
            self.ready.set()
            log.info("attached %s (cwd=%s, new=%s, pid=%s)", self.session_id,
                     self.cwd, self.new, self.child_pid)
            reader = asyncio.create_task(self._read_loop(client))
            while True:
                get = asyncio.create_task(self.queue.get())
                done, _ = await asyncio.wait({get, reader, stop_wait},
                                             return_when=asyncio.FIRST_COMPLETED)
                if get not in done:
                    get.cancel()
                if stop_wait in done:
                    break
                if reader in done:
                    reader.result()
                    raise RuntimeError("Claude process ended unexpectedly")
                turn_id, text = get.result()
                # Wait for any unsolicited turn to finish first.
                if not self.idle.is_set():
                    w = asyncio.create_task(self.idle.wait())
                    await asyncio.wait({w, reader, stop_wait},
                                       return_when=asyncio.FIRST_COMPLETED)
                    w.cancel()
                    if stop_wait.done() or reader.done():
                        self.queue.put_nowait((turn_id, text))
                        continue
                e = self.mgr.delivery.by_turn(turn_id) if hasattr(self.mgr, "delivery") else None
                if e and (e["state"] in (DELIVERED, FAILED) or e.get("typed_at")):
                    # Handed to the SDK before a restart (or settled): never sent twice.
                    if e["state"] not in (DELIVERED, FAILED):
                        self.mgr.set_delivery(turn_id, DELIVERED, resumed=True)
                    continue
                self._begin_turn(turn_id)
                self._deliv(turn_id, TYPING, typed_at=time.time())
                try:
                    await client.query(text)
                except BaseException:
                    self._deliv(turn_id, None, typed_at=None)  # it did not go in: a resume sends it
                    raise
                self._deliv(turn_id, DELIVERED)
                w = asyncio.create_task(self.turn.done.wait())
                await asyncio.wait({w, reader, stop_wait},
                                   return_when=asyncio.FIRST_COMPLETED)
                w.cancel()
        except asyncio.CancelledError:
            raise
        except BaseException as e:  # noqa: BLE001 - report everything to the client
            msg = f"{type(e).__name__}: {e}"
            log.exception("session %s failed", self.session_id)
            self.connect_error = msg
            self.mgr.broadcast(self.session_id, {"type": "error", "message": msg})
            # Queued turns stay in the delivery ledger; the manager reattaches and sends them.
            self._drain_queue("session stopped after an error", keep=True)
        finally:
            stop_wait.cancel()
            if reader:
                reader.cancel()
            self.attached = False
            self.ready.set()
            if self.turn and not self.turn.done.is_set():
                self.turn.done.set()
            self.turn = None
            self.idle.set()
            try:
                await asyncio.wait_for(client.disconnect(), timeout=10)
            except BaseException as e:  # noqa: BLE001
                log.warning("disconnect %s: %r", self.session_id, e)
            self.client = None
            self.child_pid = None
            self.mgr._on_detached(self)
            log.info("detached %s", self.session_id)

    def _drain_queue(self, why: str, keep: bool = False) -> None:
        while not self.queue.empty():
            try:
                turn_id, _ = self.queue.get_nowait()
            except Exception:
                break
            if not keep:
                self.mgr.broadcast(self.session_id, {"type": "error",
                                                     "message": f"turn {turn_id} dropped: {why}"})

    def _deliv(self, turn_id: str, state: str | None = None, code: str | None = None, **extra) -> None:
        f = getattr(self.mgr, "set_delivery", None)
        if f:
            f(turn_id, state, code, **extra)

    # -- turns ----------------------------------------------------------------
    def open_turn(self) -> dict | None:
        """The turn in progress as a `turn_open` event (its text and tools so far), for a
        stream that connects mid-turn; None when idle."""
        t = self.turn
        if t is None:
            return None
        parts = list(t.blocks) + ["".join(t.open_text[i]) for i in sorted(t.open_text)]
        return {"type": "turn_open", "turn_id": t.turn_id,
                "text": "\n\n".join(p for p in parts if p), "tools": list(t.tools)}

    def _begin_turn(self, turn_id: str) -> None:
        self.turn = Turn(turn_id)
        self.idle.clear()
        self.mgr.broadcast(self.session_id, {"type": "turn_start", "turn_id": turn_id})

    def _sentences(self, sents: list[str]) -> None:
        t = self.turn
        for s in sents:
            self.mgr.broadcast(self.session_id, {"type": "sentence", "turn_id": t.turn_id,
                                                 "index": t.index, "text": s, **phonemes.fields(s),
                                                 **shown_field(s)})
            t.index += 1

    async def _read_loop(self, client) -> None:
        from claude_agent_sdk import AssistantMessage, ResultMessage, StreamEvent
        from claude_agent_sdk import TextBlock, ToolUseBlock

        async for msg in client.receive_messages():
            if isinstance(msg, StreamEvent):
                if msg.parent_tool_use_id is not None:
                    continue
                ev = msg.event or {}
                et = ev.get("type")
                if self.turn is None and et in ("message_start", "content_block_start",
                                                "content_block_delta"):
                    self._begin_turn(f"auto-{uuid.uuid4().hex[:10]}")
                t = self.turn
                if t is None:
                    continue
                t.saw_stream = True
                if et == "content_block_start":
                    cb = ev.get("content_block") or {}
                    if cb.get("type") in ("tool_use", "server_tool_use", "mcp_tool_use"):
                        t.tools.append(cb.get("name") or "tool")
                        self.mgr.broadcast(self.session_id, {"type": "tool", "turn_id": t.turn_id,
                                                             "name": cb.get("name") or "tool"})
                    elif cb.get("type") == "text":
                        t.open_text[ev.get("index", 0)] = []
                elif et == "content_block_delta":
                    d = ev.get("delta") or {}
                    if d.get("type") == "text_delta":
                        text = d.get("text") or ""
                        if not text:
                            continue
                        t.open_text.setdefault(ev.get("index", 0), []).append(text)
                        self.mgr.broadcast(self.session_id, {"type": "delta", "turn_id": t.turn_id,
                                                             "text": text})
                        self._sentences(t.chunker.feed(text))
                elif et == "content_block_stop":
                    idx = ev.get("index", 0)
                    if idx in t.open_text:
                        t.blocks.append("".join(t.open_text.pop(idx)))
                        self._sentences(t.chunker.flush())
            elif isinstance(msg, AssistantMessage):
                if msg.parent_tool_use_id is not None:
                    continue
                if self.turn is None:
                    self._begin_turn(f"auto-{uuid.uuid4().hex[:10]}")
                for b in msg.content:
                    if isinstance(b, TextBlock) and b.text:
                        self.turn.fallback_texts.append(b.text)
                    elif isinstance(b, ToolUseBlock):
                        self.turn.fallback_tools.append(b.name)
            elif isinstance(msg, ResultMessage):
                self._end_turn(msg)

    def _end_turn(self, msg) -> None:
        t = self.turn
        if t is None:
            return
        if not t.saw_stream:
            for name in t.fallback_tools:
                self.mgr.broadcast(self.session_id, {"type": "tool", "turn_id": t.turn_id,
                                                     "name": name})
            for txt in t.fallback_texts:
                self._sentences(t.chunker.feed(txt + "\n"))
            t.blocks = list(t.fallback_texts)
        for idx in sorted(t.open_text):
            t.blocks.append("".join(t.open_text[idx]))
        t.open_text.clear()
        self._sentences(t.chunker.flush())
        full = "\n\n".join(b for b in t.blocks if b)
        if not full and msg.result and not msg.is_error:
            full = msg.result
        if msg.session_id and msg.session_id != self.session_id:
            log.warning("session id changed %s -> %s", self.session_id, msg.session_id)
        if msg.is_error and not t.interrupted:
            errs = "; ".join(msg.errors or []) or msg.subtype
            if "interrupt" not in (errs or "").lower():
                self.mgr.broadcast(self.session_id, {"type": "error",
                                                     "message": f"turn ended with error: {errs}"})
        self.mgr.broadcast(self.session_id, {"type": "turn_end", "turn_id": t.turn_id,
                                             "text": full,
                                             "session_id": msg.session_id or self.session_id})
        if self.new:
            self.new = False  # file exists now; later reattach must resume
            self.mgr._after_first_turn(self)
        t.done.set()
        self.turn = None
        self.last_activity = self.mgr.clock()
        self.mgr.hosted.touch(self.session_id)
        self.idle.set()


# --------------------------------------------------------------------------
# Manager
# --------------------------------------------------------------------------
def remote_panes(d: dict) -> dict[str, str]:
    """{session_id: pane_id} from one Mac's probe (its own panes and process tree only)."""
    panes: dict[str, str] = {}
    for a in d.get("agents") or []:
        if a.get("sessionId") and isinstance(a.get("pid"), int):
            pane = pane_for_pid(a["pid"], d.get("panes") or {}, d.get("parents") or {})
            if pane:
                panes[a["sessionId"]] = pane
    return panes


class SessionManager:
    def __init__(self, voices: VoiceStore, config_dir: Path,
                 scratch_root: Path = DEFAULT_SCRATCH,
                 agents_fetcher: Callable[[], Awaitable[list[dict]]] = fetch_agents,
                 sdk_lister: Callable[[], list[Any]] | None = None,
                 policy: Policy | None = None,
                 clock: Callable[[], float] = time.monotonic,
                 tmux: Tmux | None = None,
                 pane_finder: Callable[[list[dict], set[int]], Awaitable[dict[str, str]]]
                 | None = None):
        self.voices = voices
        self.config_dir = Path(config_dir)
        self.policy = policy or Policy.load(self.config_dir)
        self.clock = clock
        self._reaper: asyncio.Task | None = None
        self.scratch_root = Path(os.path.realpath(scratch_root))
        self.policy.allow(scratch_root)
        self.agents_fetcher = agents_fetcher
        self.tmux = tmux or Tmux()
        self.relay_file_finder = find_session_file
        self.persona_loader = personas
        self.pane_finder = pane_finder or (lambda agents, own: find_panes(agents, own, self.tmux))
        self.sdk_lister = sdk_lister or self._default_sdk_lister
        self.sessions: dict[str, BridgeSession] = {}
        self.subscribers: dict[str, set[asyncio.Queue]] = {}
        self._sdk_cache: tuple[float, list[Any]] = (0.0, [])
        self._sdk_lock = asyncio.Lock()
        self._meta_path = self.config_dir / "bridge_sessions.json"
        self.meta: dict[str, dict] = self._load_meta()
        # The sessions this bridge hosts, on disk (hosted.py): started again after a restart,
        # and shown as resting, not closed, when the bridge itself let go of them.
        self.hosted = HostedStore(self.config_dir / "hosted.json")
        self._attach_lock = asyncio.Lock()
        self._cwd_by_sid: dict[str, str] = {}
        self.pane_history: dict[str, tuple[str, str]] = {}  # sid -> (pane, cwd) of relays we ran
        self.personas_path = PERSONAS_PATH
        self.claude_sessions_dir = claudeapp.SESSIONS_DIR  # Claude's <pid>.json records (in the Claude app or not)
        self.aliases: dict[str, str] = {}  # old session id -> new one (after /clear in the same pane)
        # Where each relay into another Mac last ran: sid -> {machine, pane, cwd}. With the
        # aliases, on disk (followed.json) so a /clear is still followed after a restart.
        self.remote_places: dict[str, dict] = {}
        self.claude_projects_dir = CLAUDE_PROJECTS
        self._followed_file = self.config_dir / "followed.json"
        self._load_followed()
        self.receipts = ReceiptStore(self.config_dir / "receipts.json")
        self.taps: list = []  # fn(sid, event) for every broadcast event (livehandoff.tap); never fail one
        self.pins = PinStore(self.config_dir / "pins.json")  # pinned agents in the web roster (synced)
        self.names = names_mod.NamesStore(self.config_dir / "session_names.json")  # nicknames (wake)
        # Rename in Claude (rename.py): the SDK calls for a closed session, replaceable in tests.
        self.sdk_rename = rename_mod.sdk_rename
        self.sdk_title = rename_mod.sdk_title
        self.rename_queue: dict[str, dict] = {}  # "rename when it is idle" requests, by session id
        self._last_rows: list[dict] = []
        self.turn_stops: dict[str, float] = {}  # sid -> wall time of the Escape of a confirmed Stop
        self.models = ModelCatalog(self.config_dir / "models_cache.json")  # /api/models; no network here
        # Other Macs in the fleet (hosts.json): probed over ssh, cached briefly.
        self.machine = remote_mod.this_machine()
        self.status_log = HOME / ".agentoperator" / "fleet" / "status.jsonl"
        self.attn_cache = HOME / ".agentoperator" / "fleet" / "attn-cache.json"
        self.hosts_loader = remote_mod.load_hosts
        self.prober = remote_mod.probe
        self.remote_ssh = remote_mod.ssh  # the remote_agents calls (tests swap it)
        self._agents_caches: dict[str, AgentsCache] = {}  # machine -> its live sessions, keychain-free
        self.remote_cache: dict[str, dict] = {}
        self.remote_index: dict[str, dict] = {}  # session_id -> {machine, target, cwd, pane, home, name}
        self._remote_probes: dict[str, asyncio.Task] = {}  # machine -> its probe in flight
        self._remote_fails: dict[str, int] = {}  # machine -> failed probes in a row (backoff)
        self._remote_good: dict[str, dict] = {}  # machine -> its last probe that answered
        self._utterances: dict[str, dict[str, str]] = {}  # sid -> {utterance_id: turn_id}
        self._recent_text: dict[str, list] = {}  # sid -> [[normalized text, wall time, turn_id]]
        self._dedupe_file = self.config_dir / "sent_dedupe.json"  # survives a bridge restart (a deploy)
        self._load_dedupe()
        self.client_activity: dict[str, tuple[bool, float, float]] = {}  # client -> (recording, when, last busy)
        # client -> monotonic start of its current unbroken "recording" stretch. A page that
        # reports recording without a break for longer than stuck_after_s is taken as a stuck
        # flag, not activity: drains ignore it (2026-11-19: one page held every deploy for 30 min).
        self._rec_since: dict[str, float] = {}
        self._stuck_logged: set[str] = set()
        self.stuck_after_s = 20 * 60.0
        self.draining_until = 0.0  # monotonic deadline; sends are refused while draining
        self.drain_refused = 0  # his sends refused while draining, ever (the reliability log counts per drain)
        # The final quiet before a restart once the cap is reached: no voice activity from any
        # page (an utterance, a hold, a transcription or a send in flight, a reply playing) for
        # this long. It was 3 s, and a 2026-11-11 restart came 3.1 s after a reply ended while
        # his reply-end to next-press gaps that hour were 0.9, 3.9 and 6.7 s.
        self.gap_settle_s = 20.0
        # Lightning round (the owner, Dec 7, 2026 to
        # while the round is on, a deploy
        # goes at the next gap this long in which no page speaks, records or sends and no turn is
        # in flight, instead of the 2 quiet minutes he never gives in a round (wait_round_gap).
        self.round_gap_s = 3.0
        # A conversation he is having (the owner, Dec 12, 2026, 2:32 AM, driving, mid-talk with The
        # Surveyor): no automatic restart within convo_heard_s after the last voice moment of any page
        # (a reply he heard ending included) while he sent a message in the last convo_sent_s; he is
        # likely about to answer. Not in a Lightning round (its own 3 s gap, Dec 7) and not after his
        # own Update now (his press means he is not talking, Dec 9).
        self.convo_heard_s = 45.0
        self.convo_sent_s = 180.0
        self.owner_sent_at = 0.0  # monotonic: his last message accepted (send)
        # client -> (speaking, recording or sending now, its last such moment): the page's report
        # without "waiting for a reply" (web/deployhold.js voiceHold). A page that does not send it
        # counts its whole "recording" here. Only a round's deploy reads it.
        self.client_voice: dict[str, tuple[bool, float]] = {}
        self._voice_since: dict[str, float] = {}
        # client -> his open recording right now (talking, holding, transcribing, sending), without a
        # reply playing or waiting for one: what his "Update now" release still waits for. A page that
        # does not send it counts its `voice` report (or its whole "recording") here.
        self.client_talk: dict[str, bool] = {}
        # A deploy waiting for his quiet gap (drain with quiet > 0): {"commit", "reason", "since"}
        # shown on every page as "Update now" (deploy_waiting events), or None. His press (or an agent
        # on his word) releases it: _deploy_release = {"by", "why", "at"} (the owner, Dec 9, 2026).
        self.deploy_wait: dict | None = None
        self._deploy_release: dict | None = None
        # Delivery truth (delivery.py): every accepted message until the terminal has it,
        # on disk so a restart resumes them in order and never types one twice.
        self.delivery = DeliveryLedger(self.config_dir / "delivery.json")
        # His latest turn per session, never forgotten (himmarks.py: "My latest interaction").
        self.him_marks = HimMarks(self.config_dir / "him_marks.json")
        self._live_turns: set[str] = set()  # ledger turns sitting in a running session's queue
        self._resume_tasks: dict[str, asyncio.Task] = {}
        self._gone_tasks: dict[str, tuple[asyncio.Task, float]] = {}  # sid -> (retry timer, when due)
        self._resume_attempts: dict[str, int] = {}
        self._follow_tasks: set[asyncio.Task] = set()  # following a /clear the bridge typed
        self._shutting_down = False
        self._follow_all_failed: dict[str, float] = {}  # sid -> when its relay failed to start (followall.py)

    # -- persistence of bridge-created sessions --------------------------------
    def _load_meta(self) -> dict[str, dict]:
        try:
            d = json.loads(self._meta_path.read_text())
            return d if isinstance(d, dict) else {}
        except (FileNotFoundError, json.JSONDecodeError):
            return {}

    def _save_meta(self) -> None:
        self.config_dir.mkdir(parents=True, exist_ok=True)
        tmp = self._meta_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.meta, indent=2))
        os.replace(tmp, self._meta_path)

    # -- SDK metadata ----------------------------------------------------------
    @staticmethod
    def _default_sdk_lister() -> list[Any]:
        # list_sessions(limit=...) read every transcript (10 to 14 s here); sdklist reads only the newest.
        from .sdklist import recent_sessions

        return recent_sessions(RECENT_LIMIT)

    async def sdk_sessions(self, force: bool = False) -> list[Any]:
        async with self._sdk_lock:
            ts, data = self._sdk_cache
            if force or time.time() - ts > SDK_CACHE_TTL:
                try:
                    data = await asyncio.to_thread(self.sdk_lister)
                except Exception as e:  # noqa: BLE001
                    log.warning("list_sessions failed: %r", e)
                    data = data or []
                self._sdk_cache = (time.time(), data)
            return data

    def own_pids(self) -> set[int]:
        return {s.child_pid for s in self.sessions.values() if s.child_pid}

    def bridge_state(self) -> dict[str, dict]:
        """This Mac's sessions only. A relay into another Mac's pane belongs to that
        machine's rows (remote_rows); listing it here too made a second, local row with
        the same id whose cwd does not exist on this Mac ("cwd missing"), and the page
        picked that broken row first."""
        return {sid: {"attached": s.attached, "busy": s.turn is not None,
                      "cwd": s.cwd, "name": s.name, "relay": isinstance(s, RelaySession)}
                for sid, s in self.sessions.items()
                if getattr(s, "machine", None) in (None, self.machine)}

    async def relay_panes(self, agents: list[dict]) -> dict[str, str]:
        try:
            return await self.pane_finder(agents, self.own_pids())
        except Exception as e:  # noqa: BLE001
            log.warning("tmux pane lookup failed: %r", e)
            return {}

    async def roster(self, archived: bool = False) -> list[dict]:
        try:
            agents = await self.agents_fetcher()
        except BridgeError as e:
            log.warning("roster without liveness: %s", e.message)
            agents = []
        await self._follow_cleared(agents)
        infos = await self.sdk_sessions()
        panes = await self.relay_panes(agents)
        try:
            windows = await self.tmux.windows()
        except Exception:  # noqa: BLE001
            windows = {}
        names = display_names(agents, panes, windows, self.persona_loader())
        rows = merge_roster(agents, infos, self.bridge_state(), self.voices.get,
                            self.own_pids(), self.meta, block_reason=self.policy.block_reason,
                            relay_panes=panes, display=names)
        for r in rows:
            r["machine"] = self.machine
        rows += await self._local_starting(agents, rows)
        rows += await self.remote_rows()
        # A session the fleet moves to another Mac keeps one row, never a dead one (moves.py).
        rows = moves_mod.merge(rows, self.machine, self._moves())
        rename_mod.hold_names(self, rows)  # a confirmed rename shows at once, even on a stale read
        # Nicknames (the session menu): every Mac's rows, one file on this bridge.
        names_mod.apply(rows, self.names.load(), self.aliases)
        # Every agent keeps its expected name and its voice follows a new id (namecheck.py, L-207).
        from . import namecheck
        namecheck.run(self, rows)
        # Archived scratch sessions stay out unless asked for; a waiting rename shows on its row.
        rows = rename_mod.annotate(self, rows, archived)
        self._last_rows = rows
        self._cwd_by_sid.update({r["session_id"]: r["cwd"] for r in rows if r.get("cwd")})
        # This Mac first, then the others by name; live and recent first within each.
        rows.sort(key=lambda r: (r["machine"] != self.machine, r["machine"], not r["live"],
                                 -(r["last_active"] or 0)))
        scratch = str(self.scratch_root) + os.sep
        for r in rows:
            r["scratch"] = (r.get("cwd") or "").startswith(scratch) or r.get("cwd") == str(self.scratch_root)
            r["internal"] = internal_cwd(r.get("cwd"))
        emoji = remote_mod.machine_emoji(self.config_dir)
        display = remote_mod.machine_display(self.config_dir)
        # Every name in this list is said as its words in speech (spoken.py set_names).
        spoken_mod.set_names([r.get("name") for r in rows] + [r.get("machine") for r in rows]
                             + [self.machine, *self.hosts_loader(), *display.values()])
        hooks = await asyncio.to_thread(fleet_states, self.status_log, self.attn_cache)
        ledger = await asyncio.to_thread(ledger_open, self.status_log.parent / "asks.json")
        for r in rows:
            r["machine_emoji"] = emoji.get(r["machine"], "")
            r["machine_display"] = display.get(r["machine"], r["machine"])
            attention_state(r, hooks.get(r["session_id"]))
            ledger_row(r, ledger)
            moves_mod.state(r)  # waiting at a question before it starts: the card shows it
            # "working" only while a turn runs: an interrupt fires no Stop hook, and the CLI says
            # busy while background work runs (turnstate.py)
            stopped = self.turn_stops.get(r["session_id"])
            if r.get("machine") == self.machine:
                turnstate.settle(r, hooks.get(r["session_id"]), stopped)
                # the turn clock (A17): how long it works, and stalled or Anthropic trouble
                try:
                    ck = turnstate.clock(r, hooks.get(r["session_id"]))
                except Exception:  # noqa: BLE001  a roster read never fails over the clock
                    ck = None
                if ck:
                    r["clock"] = ck
            elif stopped:
                turnstate.settle(r, None, stopped)
        # A pane seen at a menu that fired no hook (the account menu, 2026-12-09): it needs him.
        if self.__dict__.get("menu_watch") is not None:
            self.menu_watch.apply(rows)
        turnstate.mark_shared_stalls([r for r in rows if r.get("machine") == self.machine])
        self._log_clock_changes(rows)
        # out of usage or signed out: kept out of the round, told once (outofusage.py, Dec 12)
        await asyncio.to_thread(outofusage.roster, self, rows)
        self._annotate_resting(rows)
        await asyncio.to_thread(self._annotate_context, rows)
        await asyncio.to_thread(self._annotate_him, rows)
        self._him_deep_remote(rows)
        await self._annotate_permissions(rows)
        from . import restarts  # "stopped": a persona whose process is gone (Start again)
        restarts.annotate(rows, self.persona_loader(), self.machine,
                          {m: d.get("personas") or [] for m, d in self.remote_cache.items() if d.get("ok")})
        await asyncio.to_thread(self._annotate_claude_app, rows)
        await asyncio.to_thread(self._annotate_hidden, rows)
        await asyncio.to_thread(self._annotate_kinds, rows)
        self._annotate_clearing(rows)
        return rows

    def _annotate_hidden(self, rows: list[dict]) -> None:
        """hidden_agent (and internal) on the rows of a hidden fleet persona: persona entry
        "hidden": true (fleet.py _is_hidden), the operator's support agent. Such rows stay in
        the roster for the bridge's own lookups (an agent answering its terminal prompt), but
        everything shown or spoken drops them (public_rows: the app's lists, wake names, live
        handoff). A fleet with no hidden persona (every one until now) is left as it was.
        Never fails the roster."""
        try:
            local = claudeapp.load_registry(self.personas_path)
            remote = {m: d.get("registry") or {} for m, d in self.remote_cache.items() if d.get("ok")}
            if not any(isinstance(e, dict) and e.get("hidden")
                       for reg in (local, *remote.values()) for e in reg.values()):
                return
            for r in rows:
                reg = local if r.get("machine") == self.machine else remote.get(r.get("machine")) or {}
                if is_hidden_row(r, reg):
                    r["hidden_agent"] = True
                    r["internal"] = True
        except Exception as e:  # noqa: BLE001
            log.warning("hidden annotate failed: %r", e)

    def _annotate_kinds(self, rows: list[dict]) -> None:
        """Each persona row's kind for the Sessions list sections (annotate_kinds). Never fails
        the roster."""
        try:
            regs = {self.machine: claudeapp.load_registry(self.personas_path)}
            for m, d in self.remote_cache.items():
                if m != self.machine:
                    # a Mac that missed this check keeps its rows as last seen: its kinds too
                    d = d if d.get("ok") else (getattr(self, "_remote_good", {}) or {}).get(m) or {}
                    regs[m] = d.get("registry") or {}
            annotate_kinds(rows, regs)
        except Exception as e:  # noqa: BLE001
            log.warning("kind annotate failed: %r", e)

    def _annotate_clearing(self, rows: list[dict]) -> None:
        """An approved self clear still waiting: what for, since when, gives up when, on its
        row (clearhold.py, the owner, Dec 9). Never fails the roster."""
        try:
            from . import clearhold
            docs = {self.machine: (clearhold.load(self.status_log.parent / "self-clear.json"), 0.0)}
            for m, d in self.remote_cache.items():
                if m != self.machine and d.get("ok"):
                    docs[m] = (d.get("selfclear") or {}, float(d.get("skew") or 0.0))
            clearhold.annotate(rows, docs)
        except Exception as e:  # noqa: BLE001
            log.warning("clearing annotate failed: %r", e)

    async def _follow_cleared(self, agents: list[dict]) -> None:
        """A local relay whose session id is no longer live (/clear, a restart) follows the
        new id now in its pane at every roster read, not only at its next send. Until then
        it stayed attached under the dead id: the app listed that dead row and not the live
        session, and its voice, nicknames and place keyed to the persona showed on neither
        (Sketch2CNC, 2026-11-28: cleared, then no message sent through the app). A relay with
        a turn in flight is left to its own follow (_wait_ready)."""
        if not agents:
            return  # liveness unknown: never take a session for gone
        live = {a.get("sessionId") for a in agents}
        for sid, s in list(self.sessions.items()):
            if not isinstance(s, RelaySession) or sid in live or s.turn is not None \
                    or getattr(s, "tail_factory", None) or getattr(s, "machine", None) not in (None, self.machine) \
                    or not s.task or s.task.done() or s.stop.is_set():
                continue
            try:
                new = await self.find_successor(s, agents)
            except Exception as e:  # noqa: BLE001 - tried again on the next roster read
                log.info("relay %s: could not look for a successor: %r", sid, e)
                continue
            # Still the same relay under the same id (a concurrent read may have moved it),
            # and no other bridge session holds the new id.
            if new and self.sessions.get(sid) is s and s.session_id == sid \
                    and new["sessionId"] not in self.sessions:
                self.rebind(s, new)

    def _annotate_claude_app(self, rows: list[dict]) -> None:
        """in_claude_app and remote_control_note on live persona rows (claudeapp.py): the
        fleet's own answer to "why is this one not in the Claude app"."""
        local = claudeapp.candidates(rows, self.machine)
        if local:
            claudeapp.annotate(local, claudeapp.load_registry(self.personas_path),
                               claudeapp.remote_control_by_pid(self.claude_sessions_dir, [r["pid"] for r in local]))
        for m, d in self.remote_cache.items():
            rem = claudeapp.candidates(rows, m) if m != self.machine and d.get("ok") else []
            if rem:
                claudeapp.annotate(rem, d.get("registry") or {}, d.get("rc") or {})

    def _log_clock_changes(self, rows: list[dict]) -> None:
        """One log line each time a row's clock trouble starts, changes or ends (A17), so a
        stall or an Anthropic outage can be found afterwards. Never raises."""
        try:
            seen = getattr(self, "_clock_trouble", None)
            if seen is None:
                seen = self._clock_trouble = {}
            now = {r["session_id"]: (r.get("clock") or {}).get("trouble") or ""
                   for r in rows if r.get("machine") == self.machine and r.get("session_id")}
            for sid in set(seen) | set(now):
                was, cur = seen.get(sid, ""), now.get(sid, "")
                if was != cur:
                    r = next((x for x in rows if x.get("session_id") == sid), {})
                    ck = r.get("clock") or {}
                    log.info("turn clock %s: %s -> %s (quiet %ss, error %s, shared %s)",
                             r.get("name") or sid[:8], was or "fine", cur or "fine",
                             ck.get("quiet_s"), ck.get("error") or "-", ck.get("shared") or "-")
            self._clock_trouble = {k: v for k, v in now.items() if v}
        except Exception:  # noqa: BLE001
            pass

    def _annotate_resting(self, rows: list[dict]) -> None:
        """A session this bridge hosts that has no process right now is not "closed": it
        opens (resumes) on a tap. Its row reads idle and says why it rests: "restart" (the
        bridge restarted and is starting it again), "idle" (let go after the idle limit),
        "error", "detached", or "new" (made in the app, no message yet). A closed scratch row
        hides behind "Show test sessions", which is how these looked gone."""
        now = time.time()
        for r in rows:
            if r.get("machine") != self.machine or r.get("live") or r.get("state") != "closed" \
                    or not r.get("attachable"):
                continue
            m = self.meta.get(r["session_id"]) or {}
            if m.get("hidden"):
                continue  # archived on purpose
            e = self.hosted.get(r["session_id"])
            if e:
                why = e.get("released") or "restart"
            elif m.get("pending") and now - float(m.get("created") or 0) < hosted_mod.KEEP_DAYS * 86400:
                why = "new"
            else:
                continue
            r["state"] = "idle"
            r["resting"] = why

    async def set_nicknames(self, sid: str, nicknames: list | None, name: str | None = None,
                            alternates: list | None = None, by: str = "") -> dict:
        """Set a session's nicknames (extra spoken addresses; names.py). The real name is
        Claude's and is not changed here. Empty: no nicknames. A nickname another session
        already answers to (any Mac) is refused; close calls come back as warnings. An older
        page sends name and alternates: a name other than the real one becomes a nickname."""
        rows = self._last_rows or await self.roster()
        sid = self.resolve(sid)
        row = next((r for r in rows if r.get("session_id") == sid), None)
        if row is None:
            rows = await self.roster()
            row = next((r for r in rows if r.get("session_id") == sid), None)
        if row is None:
            raise NotFound(f"unknown session {sid}")
        want = names_mod.wanted_nicknames(nicknames, name, alternates, row.get("name"))
        try:
            out, old = names_mod.set_nicknames(self.names, rows, row, want, by=by)
        except names_mod.NameRefused as e:
            raise BridgeError(e.message, conflicts=e.conflicts, status_override=e.status)
        log.info("nicknames session=%s key=%s by=%s name=%r nicknames=%r->%r machine=%s",
                 sid, out["name_key"], by or "?", out["name"], names_mod.migrate(old).get("nicknames") or [],
                 out["nicknames"], row.get("machine"))
        return out

    def name_check(self, sid: str, nicknames: list | None, name: str | None = None,
                   alternates: list | None = None) -> dict:
        """What a save would say, without saving: {conflicts, warnings}."""
        sid = self.resolve(sid)
        row = next((r for r in self._last_rows if r.get("session_id") == sid), {"session_id": sid})
        want = names_mod.wanted_nicknames(nicknames, name, alternates, row.get("name"))
        return names_mod.check(self.names, self._last_rows, row, want)

    async def _annotate_permissions(self, rows: list[dict]) -> None:
        """permission_mode per local relay row, read from the pane's footer."""
        from .relay import permission_mode_of

        async def one(r):
            try:
                hit = permission_mode_of(await self.tmux.capture(r["pane"]))
            except Exception:  # noqa: BLE001
                return
            if hit:
                r["permission_mode"] = hit[0]

        todo = [r for r in rows if r.get("mode") == "relay" and r.get("pane") and r.get("machine") == self.machine]
        if todo:
            await asyncio.gather(*(one(r) for r in todo))

    CONTEXT_ROWS = 40

    def _annotate_context(self, rows: list[dict]) -> None:
        """Context size per local session (live or active in the last day), from the tail
        of its transcript; cheap (a few KB, cached by size and mtime)."""
        windows = context_mod.load_windows(self.config_dir)
        cutoff = (time.time() - 86400) * 1000
        n = 0
        for r in rows:
            if r.get("machine") != self.machine or n >= self.CONTEXT_ROWS:
                continue
            if not r.get("live") and (r.get("last_active") or 0) < cutoff:
                continue
            n += 1
            try:
                context_mod.annotate(r, self.relay_file_finder(r["session_id"], r.get("cwd")), windows)
            except Exception:  # noqa: BLE001
                pass

    HIM_ROWS = 80
    HIM_DAYS = 14
    HIM_DEEP_PER_READ = 2  # local one-time deeper looks per roster read (each up to 64 MB)

    def _him_marks(self) -> HimMarks:
        m = self.__dict__.get("him_marks")
        if m is None:
            m = self.him_marks = HimMarks(Path(self.__dict__.get("config_dir") or "/nonexistent") / "him_marks.json")
        return m

    def _annotate_him(self, rows: list[dict]) -> None:
        """last_user_active (ms): when the owner last started a turn in the session (his app message,
        typed in its terminal or the Claude app, his Telegram), never a routine or another
        agent's turn. Seen in local rows' transcripts (cached; appended bytes only) and, for rows
        on other Macs, by the probe; then the newest time ever seen for the session (himmarks.py:
        a probe that no longer finds it, a restart, a move to a new id never lose it). A local
        session with none gets one deeper look, ever. None: never seen."""
        marks = self._him_marks()
        cutoff = (time.time() - self.HIM_DAYS * 86400) * 1000
        n, deep = 0, self.HIM_DEEP_PER_READ
        for r in rows:
            sid = r.get("session_id") or ""
            seen = r.get("last_user_active") if r.get("machine") != self.machine else None
            if r.get("machine") == self.machine and n < self.HIM_ROWS and (
                    r.get("live") or (r.get("last_active") or 0) >= cutoff):
                n += 1
                try:
                    path = self.relay_file_finder(sid, r.get("cwd"))
                    seen = last_him_ms(path)
                    if seen is None and path is not None and deep > 0 and not marks.looked(sid) \
                            and not marks.sids.get(sid):
                        deep -= 1
                        seen = deep_him_ms(path)
                        marks.mark_looked(sid)
                except Exception:  # noqa: BLE001
                    pass
            r["last_user_active"] = marks.resolve(sid, seen, r.get("persona"), bool(r.get("persona_main")))
        marks.save()

    def _him_deep_remote(self, rows: list[dict]) -> None:
        """Sessions on other Macs whose probe never found his turn (it reads the last 4 MB only)
        and that have no time remembered: one deeper look each (remote.deep_him), in the
        background, one at a time per Mac, never repeated (not even after a restart)."""
        marks = self._him_marks()
        want: dict[str, list[str]] = {}
        for r in rows:
            m, sid = r.get("machine"), r.get("session_id") or ""
            if (m and m != self.machine and r.get("last_user_active") is None and not r.get("not_answering")
                    and r.get("live") and sid and not marks.looked(sid)):
                want.setdefault(m, []).append(sid)
        if not want:
            return
        hosts = self.hosts_loader()
        tasks = self.__dict__.setdefault("_him_deep_tasks", {})
        for m, sids in want.items():
            busy = tasks.get(m)
            if m not in hosts or (busy is not None and not busy.done()):
                continue
            tasks[m] = asyncio.ensure_future(self._him_deep_run(m, hosts[m], sids[:remote_mod.HIM_DEEP_MAX_SIDS]))

    async def _him_deep_run(self, machine: str, target: str, sids: list[str]) -> None:
        marks = self._him_marks()
        runner = self.__dict__.get("him_deep_runner") or remote_mod.deep_him
        try:
            found = await runner(target, sids)
        except Exception as e:  # noqa: BLE001
            log.info("his-turn deeper look on %s failed: %r", machine, e)
            return
        if found is None:
            return  # the Mac did not answer: a later roster read tries again
        raised = [sid for sid, ms in found.items() if sid in sids and marks.note(sid, ms)]
        for sid in sids:
            marks.mark_looked(sid)
        await asyncio.to_thread(marks.save)
        log.info("his-turn deeper look on %s: %d sessions, %d found", machine, len(sids), len(raised))
        if raised:
            self.broadcast_all({"type": "roster_changed", "reason": "his latest turn found"})

    def context(self, sid: str) -> dict:
        """The live context size of one session (the page asks after every turn)."""
        windows = context_mod.load_windows(self.config_dir)
        row: dict = {"session_id": sid}
        context_mod.annotate(row, self.relay_file_finder(sid, self._cwd_by_sid.get(sid)), windows)
        return row

    async def remote_context(self, sid: str, info: dict) -> dict:
        """context() for a session on another Mac: the last 256 KB of its JSONL over ssh."""
        windows = context_mod.load_windows(self.config_dir)
        row: dict = {"session_id": sid}
        tail = await remote_mod.remote_tail_bytes(
            info["target"], remote_mod.remote_jsonl_path(info["home"], info["cwd"], sid), max_bytes=256 << 10)
        context_mod.annotate_bytes(row, tail, windows)
        return row

    # -- other machines ------------------------------------------------------------------
    REMOTE_TTL = 10.0
    REMOTE_BACKOFF_MAX = 60.0  # a Mac that keeps failing is probed at least this often (a probe is ~1 s)

    def remote_due(self, machine: str, now: float) -> bool:
        """Time to probe again: REMOTE_TTL after the last answer, doubling per failure in a row."""
        last = (self.remote_cache.get(machine) or {}).get("ts", 0)
        fails = self._remote_fails.get(machine, 0)
        return now - last > min(self.REMOTE_TTL * (2 ** fails), self.REMOTE_BACKOFF_MAX)

    REMOTE_FORCE_MIN_S = 2.0  # a forced probe (a prompt just raised) is never sooner than this after the last answer

    async def refresh_remote(self, wait: float = 3.0, force: bool = False) -> None:
        """Re-probe due machines in the background; wait up to `wait` s only for machines we
        have never heard from. One probe per machine at a time (a slow Mac never stacks up
        probes, nor holds up the others), and a Mac that keeps failing is probed less often.
        force: a session just stopped at a prompt somewhere (prompt_seen, an unknown session's
        card): every Mac answering well is probed now, not REMOTE_TTL after its last answer,
        and the wait covers every probe on its way, so the row and its pane are known at once."""
        hosts = self.hosts_loader()
        now = time.time()
        for m in list(self.remote_cache):
            if m not in hosts:
                self.remote_cache.pop(m, None)
                self._remote_fails.pop(m, None)
                self._remote_good.pop(m, None)

        async def run(m: str, t: str) -> None:
            try:
                r = await self.prober(m, t)
            except Exception as e:  # noqa: BLE001
                r = {"machine": m, "ok": False, "error": repr(e), "agents": [], "ts": time.time()}
            r["target"] = t
            if r.get("ok"):
                self._remote_fails.pop(m, None)
                self._remote_good[m] = r
            else:
                self._remote_fails[m] = self._remote_fails.get(m, 0) + 1
                log.info("machine %s unreachable (%d in a row): %s", m, self._remote_fails[m], r.get("error"))
            self.remote_cache[m] = r

        def forced_due(m: str) -> bool:
            last = (self.remote_cache.get(m) or {}).get("ts", 0)
            return not self._remote_fails.get(m) and now - last > self.REMOTE_FORCE_MIN_S

        for m, t in hosts.items():
            busy = self._remote_probes.get(m)
            if (busy is None or busy.done()) and (self.remote_due(m, now) or (force and forced_due(m))):
                self._remote_probes[m] = asyncio.create_task(run(m, t))
        pending = [self._remote_probes[m] for m in hosts
                   if (force or m not in self.remote_cache) and m in self._remote_probes
                   and not self._remote_probes[m].done()]
        if pending and wait > 0:
            await asyncio.wait(pending, timeout=wait)  # never cancels; they finish in the background

    async def remote_rows(self) -> list[dict]:
        await self.refresh_remote()
        rows: list[dict] = []
        index: dict[str, dict] = {}
        for m, d in sorted(self.remote_cache.items()):
            # A Mac that missed this check keeps its sessions listed as last seen, marked
            # not answering (TideOS, 2026-11-18: three ssh timeouts to a loaded bluemac and
            # its sessions vanished from the app while TideOS ran on).
            away = not d.get("ok")
            if away:
                d = self._remote_good.get(m)
                if not d:
                    continue
            agents = [a for a in d["agents"] if a.get("sessionId") and isinstance(a.get("pid"), int)]
            panes = remote_panes(d)
            names = display_names(agents, panes, d["windows"], d["personas"])
            reg = d.get("registry") or {}
            seen = set()
            for a in sorted(agents, key=lambda a: a["sessionId"] not in panes):
                sid = a["sessionId"]
                if sid in seen or sid in self.sessions and not isinstance(self.sessions[sid], RelaySession):
                    continue
                seen.add(sid)
                pane = panes.get(sid)
                nm = names.get(sid, {})
                v = self.voices.get(sid, a.get("cwd"))
                s = self.sessions.get(sid)
                # Last activity is the remote transcript's mtime (skew corrected), as local rows
                # use theirs; startedAt alone buried a persona that just had a turn (2026-11-11).
                started = a.get("startedAt") if isinstance(a.get("startedAt"), (int, float)) else 0
                last = max(int(started), (d.get("mtimes") or {}).get(sid, 0)) or None
                check = nm.get("check")
                if check:  # the folder it left on a move: where its voice was kept (namecheck.carry)
                    mf = (reg.get(sid) or {}).get("moved_from")
                    check = dict(check, moved_from_cwd=mf.get("cwd") if isinstance(mf, dict) else None)
                rows.append({
                    "session_id": sid, "name": nm.get("name") or a.get("name"), "aliases": nm.get("aliases") or [],
                    "persona": nm.get("persona") or None, "persona_main": bool(nm.get("persona_main")),
                    "name_source": (nm.get("source") if nm.get("name") else None) or "default",
                    "cwd": a.get("cwd"), "live": True, "owner": "terminal", "status": a.get("status"),
                    "summary": None, "last_active": last, "pid": a.get("pid"),
                    "last_user_active": (d.get("him") or {}).get(sid),
                    "kind": a.get("kind"), "machine": m, "mode": "relay" if pane else None, "pane": pane,
                    "attachable": bool(pane), "attached": bool(s and s.attached),
                    "reason": None if pane else f"on {m}, open outside tmux; close it there to talk here",
                    "voice": v["voice"], "speed": v["speed"], "greeting": v.get("greeting"),
                    **({"moved_from": moves_mod._moved_from(reg[sid])} if isinstance(reg.get(sid), dict)
                       and moves_mod._moved_from(reg[sid]) else {}),
                    **({"name_check": check} if check else {}),  # namecheck.run reads and removes it
                    **({"not_answering": True} if away else {})})
                if pane and not away:
                    index[sid] = {"machine": m, "target": d["target"], "cwd": a.get("cwd") or "",
                                  "pane": pane, "home": d.get("home") or "", "name": nm.get("name")}
            # Started by the fleet but stopped at a question before Claude reports in (a folder
            # trust question after a move): a row with its pane, so the prompt card shows (moves.py).
            for sid, info in moves_mod.starting(reg, d["agents"], (d.get("panes") or {}).values()).items():
                if sid in seen:
                    continue
                seen.add(sid)
                rows.append({**moves_mod.starting_row(sid, m, info, self.voices.get),
                             **({"not_answering": True} if away else {})})
                if not info["ended"] and not away:
                    index[sid] = {"machine": m, "target": d["target"], "cwd": info.get("cwd") or "",
                                  "pane": info["pane"], "home": d.get("home") or "", "name": info.get("name"),
                                  "starting": True}
        # A Mac that did not answer this time keeps its sessions' last known place, so a send
        # to one is queued (and tried until that Mac answers) instead of refused as an unknown
        # session (TideOS, 2026-11-18: a resend during a bluemac blip got 404). Dropped only
        # when that Mac answers without the session.
        hosts = self.hosts_loader()
        for sid, info in self.remote_index.items():
            m = info.get("machine")
            if sid not in index and m in hosts and not (self.remote_cache.get(m) or {}).get("ok"):
                index[sid] = info
        self.remote_index = index
        return name_collisions(rows)

    def prompt_alert(self, sid: str) -> None:
        """prompt_seen in the background (the alert watcher calls this); the task is kept until it ends."""
        bg = self.__dict__.setdefault("_prompt_tasks", set())
        t = asyncio.ensure_future(self.prompt_seen(sid))
        bg.add(t)
        t.add_done_callback(bg.discard)

    async def prompt_seen(self, sid: str) -> None:
        """The fleet just raised "<agent> is stopped at a prompt" for `sid` (a phone alert of
        kind prompt). Before, the card waited for the next roster probe of that Mac (REMOTE_TTL)
        and the page's next roster read (20 s): 7 to 33 s after the alert on Dec 8 (moves to
        goldmac). Now the Macs are probed at once, so the row and its pane are known here,
        and every page is told to look again (pane_prompt "waiting"): the card is up about as
        soon as the alert. Never raises."""
        try:
            if self.hosts_loader():
                await self.refresh_remote(wait=4.0, force=True)
                await self.remote_rows()
            self.broadcast_all({"type": "pane_prompt", "session_id": sid, "event": "waiting"})
        except Exception:  # noqa: BLE001 - the ordinary probe still finds it
            log.exception("prompt_seen %s", sid[:8])

    async def locate_pane(self, s: Any) -> str | None:
        """Where relay `s`'s session is now, from a fresh read of its OWN Mac (never another
        Mac's, so two Macs' panes, both often %0, are never mixed): its tmux pane id, or None
        when that Mac answers and the session is in no pane there. Raises when the Mac or
        tmux could not be asked, so the caller tries again rather than calling it gone."""
        sid = s.session_id
        machine = getattr(s, "machine", None)
        if getattr(s, "tail_factory", None) or machine not in (None, self.machine):
            target = getattr(s, "remote_target", None) or self.hosts_loader().get(machine)
            if not target:
                raise Unavailable(f"{machine} is not in the hosts list")
            r = await self.prober(machine, target)
            if not r.get("ok"):
                raise Unavailable(f"cannot reach {machine}: {r.get('error') or 'no answer'}")
            r["target"] = target
            self.remote_cache[machine] = r
            self._remote_good[machine] = r
            self._remote_fails.pop(machine, None)
            pane = remote_panes(r).get(sid)
            if not pane:  # stopped at a question before it starts: its pane is still its place
                st = moves_mod.starting(r.get("registry") or {}, r.get("agents") or [],
                                        (r.get("panes") or {}).values()).get(sid)
                pane = st["pane"] if st and not st["ended"] else None
            if pane and sid in self.remote_index:
                self.remote_index[sid] = {**self.remote_index[sid], "pane": pane}
            return pane
        agents = await self.agents_fetcher()
        live = [a for a in agents if a.get("sessionId") == sid and isinstance(a.get("pid"), int)]
        if not live:
            return None
        pane = (await self.relay_panes(live)).get(sid)
        if pane:
            self._remember(sid, pane, s.cwd)
        return pane

    async def remote_agents(self, machine: str) -> list[dict]:
        """Another Mac's live sessions (`claude agents --json` shape). Never `claude agents
        --json` on a timer: every run of the claude CLI reads the login keychain, and relays
        ask for this every 2 s near a turn's end (2026-11-25: about 145 keychain requests a
        minute on bluemac; securityd crashed and came back with the keychain locked). It reads
        that Mac's session files (AGENTS_PROBE: no keychain, far lighter than the roster
        probe), one answer shared by every caller for a moment; the CLI runs there only as a
        rate-limited fallback for a Mac with no sessions folder (AgentsCache)."""
        c = self._agents_caches.get(machine)
        if c is None:
            def target() -> str:
                t = (self.remote_cache.get(machine) or {}).get("target") or self.hosts_loader().get(machine)
                if not t:
                    raise Unavailable(f"{machine} is not in the hosts list")
                return t

            async def read_files() -> list[dict] | None:
                rc, out = await self.remote_ssh(target(), remote_mod.AGENTS_PROBE, timeout=8)
                if rc != 0:
                    raise Unavailable(f"cannot reach {machine}")
                return remote_mod.parse_agents_probe(out)

            async def run_cli() -> list[dict]:
                rc, out = await self.remote_ssh(target(), "claude agents --json 2>/dev/null", timeout=8)
                if rc != 0:
                    raise Unavailable(f"cannot reach {machine}")
                try:
                    data = json.loads(out or "[]")
                except json.JSONDecodeError:
                    raise Unavailable(f"bad agents list from {machine}")
                return data if isinstance(data, list) else []
            c = self._agents_caches[machine] = AgentsCache(read_files, run_cli)
        return await c.get()

    def _start_remote_relay(self, sid: str, info: dict) -> RelaySession:
        tmux = remote_mod.RemoteTmux(info["target"])
        path = remote_mod.remote_jsonl_path(info["home"], info["cwd"], sid)

        async def tail_factory():
            # s.remote_path, read now: after a /clear the relay follows the new transcript.
            t = remote_mod.RemoteJsonlTail(info["target"], s.remote_path)
            await t.start()
            return t

        async def status():
            return await self.remote_agents(s.machine)

        s = RelaySession(self, sid, info["cwd"], info.get("name"), info["pane"], tmux,
                         reply_timeout=self.policy.relay_reply_timeout,
                         busy_wait=self.policy.relay_busy_wait,
                         tail_factory=tail_factory, status_fetcher=status, machine=info["machine"])
        s.remote_path = path
        s.remote_target = info["target"]
        s.remote_home = info.get("home") or ""
        self.sessions[sid] = s
        self._unlink_revived(sid)  # a relay on this id: it is live, never an alias of another
        self._place(sid, info)
        s.start()
        log.info("remote relay %s on %s pane %s", sid, info["machine"], info["pane"])
        return s

    async def follow_move(self, s: Any) -> bool:
        """A relay whose session is in no pane on its own Mac any more: when a fresh roster of
        another Mac (this one included) lists the same session id in a pane (a fleet move keeps
        the id), the relay is moved there and True is returned. False when it is live nowhere
        else (it really stopped). Dec 12 (an agent moved to another Mac): the relay
        kept its old pane and his message failed as "its terminal window closed"."""
        if not isinstance(s, RelaySession):
            return False
        mine = self._machine_of(s)
        if mine != self.machine:  # moved onto this Mac?
            agents = await self.agents_fetcher()
            live = [a for a in agents if a.get("sessionId") == s.session_id and isinstance(a.get("pid"), int)]
            pane = (await self.relay_panes(live)).get(s.session_id) if live else None
            if pane:
                self._relocate(s, {"machine": self.machine, "pane": pane, "cwd": live[0].get("cwd")})
                return True
        if not self.hosts_loader():
            return False
        await self.refresh_remote(wait=4.0, force=True)
        await self.remote_rows()
        info = self.remote_index.get(s.session_id)
        if not info or info.get("machine") in (None, mine) or not info.get("pane"):
            return False
        self._relocate(s, info)
        return True

    def _machine_of(self, s: Any) -> str:
        return getattr(s, "machine", None) or self.machine

    def _relocate(self, s: RelaySession, info: dict) -> None:
        """Point a relay at the same session on another Mac (what _start_remote_relay or
        _start_relay sets up), keeping its queue, turns and clients. Its follower restarts on
        that Mac's transcript."""
        old = (self._machine_of(s), s.pane)
        s.pane = info["pane"]
        s.cwd = info.get("cwd") or s.cwd
        if info.get("machine") in (None, self.machine):
            s.tmux, s.machine, s.tail_factory, s.status_fetcher = self.tmux, None, None, None
            s.file_finder = self.relay_file_finder
            self.remote_places.pop(s.session_id, None)
            self.remote_index.pop(s.session_id, None)
            self._remember(s.session_id, s.pane, s.cwd)
        else:
            target = info["target"]
            s.tmux = remote_mod.RemoteTmux(target)
            s.machine = info["machine"]
            s.remote_target = target
            s.remote_home = info.get("home") or ""
            s.remote_path = remote_mod.remote_jsonl_path(s.remote_home, s.cwd, s.session_id)

            async def tail_factory():
                t = remote_mod.RemoteJsonlTail(target, s.remote_path)
                await t.start()
                return t

            async def status():
                return await self.remote_agents(s.machine)

            s.tail_factory, s.status_fetcher = tail_factory, status
            self._place(s.session_id, info)
        s._restart_follower()
        log.info("relay %s moved: %s pane %s -> %s pane %s (same session, moved by the fleet)",
                 s.session_id, old[0], old[1], self._machine_of(s), s.pane)

    async def _left_its_mac(self, s: RelaySession) -> bool:
        """Follow-all: is relay `s`'s session gone from its own Mac? This Mac: its pane is gone
        (one local tmux call). Another Mac: that Mac's last good probe (no new ssh) answered
        and does not list the session live."""
        if self._machine_of(s) == self.machine:
            try:
                return await pane_state(s.tmux, s.pane) == PANE_GONE
            except Exception:  # noqa: BLE001
                return False
        d = self.remote_cache.get(s.machine) or {}
        if not d.get("ok"):
            return False
        return not any(a.get("sessionId") == s.session_id and isinstance(a.get("pid"), int)
                       for a in d.get("agents") or [])

    async def _follow_moves(self, cands: list[dict]) -> None:
        """Follow-all: a relay whose session id now shows up on another Mac (a fleet move) and
        has left its own Mac moves there at once, so its replies stay in the receipts and his
        next message is typed there with no failed first try. A relay with a turn in hand is
        left to its send (_check_pane follows the move the same way)."""
        for c in cands:
            s = self.sessions.get(c.get("sid"))
            if not isinstance(s, RelaySession) or s.turn is not None or s.stop.is_set() or not c.get("pane"):
                continue
            if c.get("kind") == "remote":
                info = c.get("info") or {}
            else:
                info = {"machine": self.machine, "pane": c["pane"], "cwd": (c.get("owner") or {}).get("cwd")}
            if (info.get("machine") or self.machine) == self._machine_of(s):
                continue  # listed on the Mac it already relays into: not a move
            if await self._left_its_mac(s):
                self._relocate(s, info)

    def cwd_for(self, sid: str) -> str | None:
        """Best known project dir for a session (bridge state, meta, last roster)."""
        s = self.sessions.get(sid)
        if s and s.cwd:
            return s.cwd
        m = self.meta.get(sid)
        if m and m.get("cwd"):
            return m["cwd"]
        return self._cwd_by_sid.get(sid)

    # -- create / attach / detach ----------------------------------------------
    def _check_cwd(self, cwd: str, allow_any_cwd: bool) -> str:
        real = os.path.realpath(os.path.expanduser(cwd))
        inside = real == str(self.scratch_root) or real.startswith(str(self.scratch_root) + os.sep)
        if not inside and not allow_any_cwd:
            raise BridgeError(f"cwd must be under {self.scratch_root} "
                              "(pass allow_any_cwd=true to override)")
        if inside:
            os.makedirs(real, exist_ok=True)
        elif not os.path.isdir(real):
            raise BridgeError(f"cwd does not exist: {real}")
        return real

    def create(self, cwd: str | None, name: str | None, allow_any_cwd: bool = False) -> dict:
        name = (name or "").strip() or None
        if not cwd:
            slug = "".join(c if c.isalnum() or c in "-_" else "-" for c in (name or "")).strip("-")
            slug = slug or time.strftime("session-%Y%m%d-%H%M%S")
            cwd = str(self.scratch_root / slug)
        real = self._check_cwd(cwd, allow_any_cwd)
        if self.policy.is_protected(real):
            raise NotAttachable(f"cwd is a protected path: {real}", reason="protected path")
        sid = str(uuid.uuid4())
        self.meta[sid] = {"name": name, "cwd": real, "created": time.time(), "pending": True}
        self._save_meta()
        return {"session_id": sid, "name": name or os.path.basename(real), "cwd": real,
                "live": False, "owner": None, "status": None, "summary": None,
                "attachable": True, **self.voices.get(sid, real)}

    async def _resolve_cwd(self, sid: str, agents: list[dict]) -> tuple[str, bool, str | None]:
        """Return (cwd, is_new, name) for a session id or raise NotFound."""
        m = self.meta.get(sid)
        if m:
            exists = find_session_file(sid, m.get("cwd")) is not None
            return m["cwd"], not exists, m.get("name")
        from claude_agent_sdk import get_session_info

        info = await asyncio.to_thread(get_session_info, sid)
        if info and info.cwd:
            return info.cwd, False, info.custom_title
        for a in agents:
            if a.get("sessionId") == sid and a.get("cwd"):
                return a["cwd"], False, a.get("name")
        raise NotFound(f"unknown session {sid}")

    async def attach(self, sid: str) -> BridgeSession:
        sid = self.resolve(sid)
        async with self._attach_lock:
            s = self.sessions.get(sid)
            if s and s.task and not s.task.done():
                if not s.stop.is_set():
                    return s
                await self._wait_closed(s)  # detaching (idle); let it finish, then reopen
            if sid not in self.remote_index and self.hosts_loader():
                await self.remote_rows()  # may be a session on another Mac
            if sid in self.remote_index:
                return self._start_remote_relay(sid, self.remote_index[sid])
            rsucc = await self.remote_successor(sid)
            if rsucc:  # a session on another Mac whose id died (/clear) with a new one in its pane
                new, info = rsucc
                log.info("attach %s: replaced on %s by %s in pane %s", sid, info["machine"], new, info["pane"])
                ns = self.sessions.get(new)
                if not (isinstance(ns, RelaySession) and ns.task and not ns.task.done() and not ns.stop.is_set()):
                    ns = self._start_remote_relay(new, info)
                self._announce_rebind(sid, new, info["pane"], info["cwd"])
                return ns
            agents = await self.agents_fetcher()
            owner = find_terminal_owner(sid, agents, self.own_pids())
            if owner:
                pane = (await self.relay_panes(agents)).get(sid)
                if pane:
                    return self._start_relay(sid, owner, pane)
                raise OwnedElsewhere(
                    f"session {sid} is open in another process (pid {owner.get('pid')}, "
                    f"{owner.get('kind') or 'interactive'}, name {owner.get('name')!r}); "
                    "close it there first",
                    pid=owner.get("pid"), name=owner.get("name"))
            succ = await self.dead_sid_successor(sid, agents)
            if succ:  # the session id died (/clear) but its pane now hosts a new one
                new_agent, pane = succ
                log.info("attach %s: replaced by %s in pane %s", sid, new_agent["sessionId"], pane)
                ns = self._start_relay(new_agent["sessionId"], new_agent, pane)
                self._announce_rebind(sid, ns.session_id, pane, ns.cwd)
                return ns
            # Moved (or moving) to another Mac, or waiting at a question before it starts here:
            # never resumed here as a second copy; the message is kept for the new place.
            self._move_hold(sid)
            cwd, is_new, name = await self._resolve_cwd(sid, agents)
            why = self.policy.block_reason(cwd)
            if why:
                raise NotAttachable(f"session {sid} is not attachable: {why} ({cwd})",
                                    reason=why, cwd=cwd)
            s = BridgeSession(self, sid, cwd, is_new, name)
            self.sessions[sid] = s
            s.start()
            self._ensure_reaper()
            return s

    def resolve(self, sid: str) -> str:
        seen = 0
        while sid in self.aliases and seen < 10:
            if self._live_id(sid):  # its own id runs again: the saved link is stale (dropped
                break  # when a relay starts on it, _unlink_revived; never here: callers iterate aliases)
            sid, seen = self.aliases[sid], seen + 1
        return sid

    def _live_id(self, sid: str) -> bool:
        """sid runs now: a live session on another Mac (remote_index holds live ones only) or a
        relay here that is running."""
        if sid in self.remote_index:
            return True
        s = self.sessions.get(sid)
        return bool(s and s.task and not s.task.done() and not s.stop.is_set())

    def _unlink_revived(self, sid: str) -> None:
        """An old id that was followed to a newer one (/clear, compaction) and now runs again
        (a Mac restored from a backup resumed the older conversation): its saved link goes, so
        his sends reach the live session instead of the dead newer id (ZESTFX, 2026-12-13,
        9:30 AM: 88397b1e ran again on bluemac after the Dec 12 restore, but the link from Dec 8
        sent every message to 8b0351a6, gone: "unknown session", his words not sent)."""
        new = self.aliases.pop(sid, None)
        if new is None:
            return
        log.info("dropped link %s -> %s: %s runs again", sid, new, sid)
        self._save_followed()

    async def find_successor(self, s: Any, agents: list[dict]) -> dict | None:
        """The live agent that replaced session `s` (anything with session_id, pane, cwd):
        same tmux pane, else the only unclaimed one in the same project dir. Only ever the
        same agent: same working folder, and the same persona where the registry names both.
        A pane number alone is never enough: tmux numbers panes from %0 again after its
        server restarts (2026-12-04: one agent followed %4 to another agent, and three of his
        messages went to the wrong agent)."""
        cwd = folder_key(s.cwd)
        if not cwd:
            return None  # whose it was is unknown: follow nothing
        live = [a for a in agents if a.get("sessionId") and a["sessionId"] != s.session_id
                and isinstance(a.get("pid"), int) and folder_key(a.get("cwd")) == cwd]
        taken = {sid for sid, o in self.sessions.items() if sid != s.session_id and o.attached}
        live = [a for a in live if a["sessionId"] not in taken
                and not self.different_agents(s.session_id, a["sessionId"],
                                              {s.session_id: s.cwd, a["sessionId"]: a.get("cwd")})]
        if not live:
            return None
        panes = await self.relay_panes(live)
        hit = [a for a in live if s.pane and panes.get(a["sessionId"]) == s.pane]
        if hit:
            return hit[0]
        if s.pane and await self.tmux.alive(s.pane):
            same = [a for a in live if a["sessionId"] not in panes]
            if len(same) == 1:
                return same[0]
        return None

    def _identity(self, sids: list[str], folders: dict[str, str | None] | None = None) -> dict[str, tuple[str, str]]:
        """{sid: (folder key, persona name)} for session ids, "" where unknown. The folder:
        `folders`, the live session, the relays this bridge ran, the places of relays into
        other Macs, the persona registry, else the folder of its transcript on this Mac. The
        folders of a session the fleet moved to another Mac count as one (moved_folders)."""
        reg = {p.get("session_id"): p for p in self.persona_loader()}
        out: dict[str, tuple[str, str]] = {}
        for sid in sids:
            p = reg.get(sid) or {}
            folder = ((folders or {}).get(sid) or getattr(self.sessions.get(sid), "cwd", None)
                      or self.pane_history.get(sid, ("", ""))[1]
                      or (self.remote_places.get(sid) or {}).get("cwd")
                      or (getattr(self, "remote_index", {}).get(sid) or {}).get("cwd") or p.get("cwd"))
            out[sid] = (folder_key(folder), str(p.get("name") or "").strip().lower())
        for sid, key in self._transcript_folders([s for s, (f, _) in out.items() if not f]).items():
            out[sid] = (key, out[sid][1])
        same = self._moved_folders()
        return {sid: (same.get(f, f), n) for sid, (f, n) in out.items()}

    @staticmethod
    def _load_dict(path: Path) -> dict:
        try:
            d = json.loads(path.read_text())
            return d if isinstance(d, dict) else {}
        except (OSError, ValueError):
            return {}

    def _moved_folders(self) -> dict[str, str]:
        """moved_folders from this Mac's moved.json and registry and the other Macs' registries."""
        regs = [self._load_dict(self.personas_path)] + [d.get("registry") or {} for d in
                                                        getattr(self, "remote_cache", {}).values() if isinstance(d, dict)]
        return moved_folders(self._load_dict(self.personas_path.with_name("moved.json")), regs)

    def _move_record(self, sid: str) -> dict:
        """This Mac's record of moving session `sid` to another Mac ({to, to_cwd, from_cwd,
        new_session_id}), or {} (never moved from here, or it came back)."""
        r = self._load_dict(self.personas_path.with_name("moved.json")).get(sid)
        return r if isinstance(r, dict) and not r.get("returned") else {}

    def _moves(self) -> dict:
        """This Mac's moved.json (fleet.py move): every session moved from here, with its phase."""
        return self._load_dict(self.personas_path.with_name("moved.json"))

    async def _local_starting(self, agents: list[dict], rows: list[dict]) -> list[dict]:
        """moves.starting for this Mac's own personas: a fleet launch here that stopped at a
        question before Claude reported in (its pane still there)."""
        reg = self._load_dict(self.personas_path)
        marked = {sid: e for sid, e in reg.items() if isinstance(e, dict)
                  and (isinstance(e.get("start_wait"), dict) or isinstance(e.get(moves_mod.DEV_WAIT_KEY), dict))}
        if not marked:
            return []
        panes = set()
        for e in marked.values():
            pane = (e.get("start_wait") or {}).get("pane") or (e.get(moves_mod.DEV_WAIT_KEY) or {}).get("pane") or e.get("pane")
            try:
                if pane and await self.tmux.alive(pane):
                    panes.add(pane)
            except Exception:  # noqa: BLE001 - unknown: not offered now, looked at again next read
                continue
        listed = {r.get("session_id") for r in rows if r.get("live")}
        out = []
        for sid, info in moves_mod.starting(marked, agents, panes).items():
            if sid not in listed:
                out.append(moves_mod.starting_row(sid, self.machine, info, self.voices.get))
        return out

    def _move_hold(self, sid: str) -> None:
        """A message for a session that is moving (or waiting at a question before it starts)
        and has no terminal to type into yet: refused with a 503, which the page keeps and sends
        again by itself (web delivery.js), so it goes to the new Mac once the session is there.
        Logged with ids only (never the text)."""
        rec = self._moves().get(sid)
        moving = moves_mod.active(rec) and rec.get("to") != self.machine
        e = self._load_dict(self.personas_path).get(sid) or {}
        wait = e.get("start_wait") if isinstance(e.get("start_wait"), dict) else e.get(moves_mod.DEV_WAIT_KEY)
        if not moving and not isinstance(wait, dict):
            return
        from . import reliabilitylog
        to = rec.get("to") if moving else self.machine
        reliabilitylog.note("move-held-message", session=sid, to=to, phase=(rec or {}).get("phase") if moving else "start_wait")
        log.info("move-held-message %s (to %s)", sid[:8], to)
        raise Unavailable(f"{(rec or {}).get('name') or sid[:8]} is moving to {to}; kept and sent there by itself"
                          if moving else "it is waiting at a question before it starts; kept and sent once it is up",
                          moving=True)

    def _transcript_folders(self, sids: list[str]) -> dict[str, str]:
        """{sid: folder key} from where Claude keeps each session's transcript on this Mac."""
        found: dict[str, str] = {}
        if not sids:
            return found
        try:
            dirs = [d.path for d in os.scandir(self.claude_projects_dir) if d.is_dir()]
        except OSError:
            return found
        for sid in sids:
            d = next((d for d in dirs if os.path.exists(os.path.join(d, f"{sid}.jsonl"))), None)
            if d:
                found[sid] = os.path.basename(os.path.realpath(d))
        return found

    def different_agents(self, a: str, b: str, folders: dict[str, str | None] | None = None) -> bool:
        """True when two session ids are known to be different agents: different working
        folders, or different persona names in the registry. Unknown is not different."""
        ids = self._identity([a, b], folders)
        return _differ(ids[a], ids[b])

    def _agent_name(self, *sids: str) -> str | None:
        """The name he knows an agent by, for a quiet line about it."""
        rows = {r.get("session_id"): r.get("name") for r in self._last_rows}
        reg = {p.get("session_id"): p.get("name") for p in self.persona_loader()}
        for sid in sids:
            for n in (rows.get(sid), reg.get(sid), (self.remote_index.get(sid) or {}).get("name"),
                      getattr(self.sessions.get(sid), "name", None)):
                if meaningful_name(n):
                    return n
        return None

    def _remember(self, sid: str, pane: str | None, cwd: str | None) -> None:
        if pane:
            self.pane_history[sid] = (pane, cwd or "")
            while len(self.pane_history) > 200:
                self.pane_history.pop(next(iter(self.pane_history)))

    async def dead_sid_successor(self, sid: str, agents: list[dict]) -> tuple[dict, str] | None:
        """For a session id that is no longer live: where it lived (persona registry or
        pane history) and the different live session now in that pane, if any."""
        pane, cwd = self.pane_history.get(sid, (None, ""))
        if not pane:
            p = next((p for p in self.persona_loader() if p["session_id"] == sid), None)
            if p:
                pane, cwd = p.get("pane"), p.get("cwd") or ""
        if not pane:
            return None
        ghost = types.SimpleNamespace(session_id=sid, pane=pane, cwd=cwd)
        new = await self.find_successor(ghost, agents)
        return (new, pane) if new else None

    def _update_persona(self, old: str, new: str, pane: str | None, cwd: str | None) -> None:
        """Point the fleet persona entry at the new session id (best effort)."""
        path = self.personas_path
        try:
            import fcntl
            with open(path.with_suffix(".lock"), "w") as lf:
                fcntl.flock(lf, fcntl.LOCK_EX)
                reg = json.loads(path.read_text())
                e = reg.get(old)
                if not isinstance(e, dict) or new in reg:
                    return
                if pane and e.get("pane") not in (None, pane):
                    return
                reg[new] = {**e, "pane": pane or e.get("pane"), "cwd": cwd or e.get("cwd")}
                del reg[old]
                tmp = path.with_suffix(".tmp-bridge")
                tmp.write_text(json.dumps(reg, indent=2) + "\n")
                os.replace(tmp, path)
        except Exception as e:  # noqa: BLE001
            log.warning("persona update %s -> %s failed: %r", old, new, e)

    def _announce_rebind(self, old: str, new: str, pane: str | None, cwd: str | None) -> None:
        if self.different_agents(old, new, {new: cwd}):
            log.warning("not following %s -> %s: a different agent", old, new)
            return
        self.aliases[old] = new
        self.delivery.rebind(old, new)
        for k, v in list(self.aliases.items()):
            if v != old:
                continue
            if self.different_agents(k, new, {new: cwd}):  # an older bad link: never carried on
                log.warning("dropped saved link %s -> %s: a different agent than %s", k, old, new)
                del self.aliases[k]
            else:
                self.aliases[k] = new
        self._save_followed()
        self._update_persona(old, new, pane, cwd)
        name = self._agent_name(old, new) or "This agent"
        self.broadcast(new, {"type": "rebound", "old_session_id": old, "session_id": new,
                             "message": f"{name} restarted; reconnecting"})
        self.broadcast_all({"type": "roster_changed", "reason": "session replaced"})

    def rebind(self, s: RelaySession, agent: dict, info: dict | None = None) -> None:
        """Move a relay to the session id that replaced its own; clients on the old id
        keep receiving events and sends to the old id reach the new one."""
        old, new = s.session_id, agent["sessionId"]
        log.info("relay rebound %s -> %s (pane %s)", old, new, s.pane)
        other = self.sessions.get(new)
        if other is not None and other is not s:
            self._retire_duplicate(other, s)
        if self.sessions.get(old) is s:
            del self.sessions[old]
        self.sessions[new] = s
        s.session_id = new
        s.cwd = agent.get("cwd") or s.cwd
        if info:  # on another Mac: its new transcript there, and its place
            s.pane = info.get("pane") or s.pane
            s.remote_home = info.get("home") or getattr(s, "remote_home", "")
            s.remote_path = remote_mod.remote_jsonl_path(s.remote_home, s.cwd, new)
            self.remote_index[new] = {**info, "pane": s.pane, "cwd": s.cwd}
            self.remote_index.pop(old, None)
            self._place(new, self.remote_index[new])
        self._remember(new, s.pane, s.cwd)
        s._restart_follower()
        self._announce_rebind(old, new, s.pane, s.cwd)

    def _retire_duplicate(self, other: Any, keep: RelaySession) -> None:
        """One relay per session id (Dec 9, PromoBot): `keep` moves onto an id another relay
        already runs (the follow-all pass started one for the new id before the old relay
        followed the clear). Two relays meant two followers on one transcript: every reply
        spoken twice, his own message shown again as "terminal". The other one stops: at once
        when it has nothing in hand, else after the turn it is typing (its follower stops at its
        next read, Follower._orphaned). Prompts it typed are claimed by `keep` from now on."""
        log.warning("relay %s: a second relay held this id; it stops (one relay per session)", other.session_id)
        if not isinstance(other, RelaySession):
            return
        keep._claims = keep._claims + [c for c in other._claims if c not in keep._claims]
        if other.turn is None and other.queue.empty() and not other._front:
            other.stop.set()
            return

        async def after_turn() -> None:
            try:
                await asyncio.wait_for(other.idle.wait(), timeout=other.reply_timeout + 60)
            except asyncio.TimeoutError:
                pass
            other.stop.set()
        t = asyncio.ensure_future(after_turn())
        self._follow_tasks.add(t)
        t.add_done_callback(self._follow_tasks.discard)

    # -- receipts for every session (followall.py, A9) ------------------------------------
    async def follow_all_once(self, limit: int = followall.PER_PASS) -> list[str]:
        """Start a relay for up to `limit` roster sessions this bridge could relay and does not
        follow yet (a live terminal session in a tmux pane, here or on another Mac), so their
        replies are in the receipts. Never starts a session the bridge would own; never types.
        Returns the ids started."""
        if self._shutting_down or self.draining:
            return []
        cands: list[dict] = []
        try:
            agents = await self.agents_fetcher()
        except Exception as e:  # noqa: BLE001
            log.info("follow-all: no local agents list: %r", e)
            agents = []
        panes = await self.relay_panes(agents) if agents else {}
        own = self.own_pids()
        for sid, pane in panes.items():
            owner = find_terminal_owner(sid, agents, own)
            if owner:
                cands.append({"sid": sid, "kind": "local", "pane": pane, "owner": owner})
        if self.hosts_loader():
            try:
                await self.remote_rows()
            except Exception as e:  # noqa: BLE001
                log.info("follow-all: no remote rows: %r", e)
            for sid, info in list(self.remote_index.items()):
                cands.append({"sid": sid, "kind": "remote", "pane": info.get("pane"), "info": info})
        await self._follow_moves(cands)
        cands = self._follow_all_held(cands)
        now = time.time()
        started: list[str] = []
        for c in followall.pick(cands, set(self.sessions), self._follow_all_failed, now, limit):
            sid = c["sid"]
            async with self._attach_lock:
                if sid in self.sessions or self._shutting_down:
                    continue  # a page attached it meanwhile
                try:
                    if c["kind"] == "remote":
                        self._start_remote_relay(sid, c["info"])
                    else:
                        self._start_relay(sid, c["owner"], c["pane"])
                except Exception as e:  # noqa: BLE001 - one failure never stops the pass
                    self._follow_all_failed[sid] = now
                    log.warning("follow-all failed %s (%s): %r", sid[:8], c["kind"], e)
                    continue
            self._follow_all_failed.pop(sid, None)
            started.append(sid)
            log.info("follow-all start %s (%s%s)", sid[:8], c["kind"],
                     f" on {c['info'].get('machine')}" if c["kind"] == "remote" else "")
        if started:
            log.info("follow-all pass: started %d of %d candidates", len(started), len(cands))
        return started

    def _follow_all_held(self, cands: list[dict]) -> list[dict]:
        """The follow-all candidates without the ones whose pane a live relay of the same agent
        already holds under another id: that relay is the session's one relay. Dec 9, 6:22 AM:
        the fleet cleared PromoBot on goldmac, this pass started a second relay for the new
        id while the old relay still held the pane under the dead id, and his next send moved the
        old relay onto the same id: two followers, every reply spoken twice. Now the pass moves
        an idle old relay to the new id itself (rebind: what his next send would have done, by
        reading only); one with a turn in hand follows at that turn (_wait_ready)."""
        held: dict[tuple, RelaySession] = {}
        for s in self.sessions.values():
            if isinstance(s, RelaySession) and s.pane and s.task and not s.task.done() and not s.stop.is_set():
                held[(getattr(s, "machine", None) or self.machine, s.pane)] = s
        listed = {c.get("sid") for c in cands}
        out: list[dict] = []
        for c in cands:
            machine = (c.get("info") or {}).get("machine") if c.get("kind") == "remote" else self.machine
            r = held.get((machine or self.machine, c.get("pane")))
            sid = c.get("sid")
            if r is None or r.session_id == sid or sid in self.sessions:
                out.append(c)
                continue
            cwd = (c.get("info") or {}).get("cwd") if c.get("kind") == "remote" else (c.get("owner") or {}).get("cwd")
            if self.different_agents(r.session_id, sid, {sid: cwd}):
                out.append(c)  # another agent in a reused pane number: its own relay
                continue
            if r.session_id in listed or r.turn is not None:
                log.info("follow-all: %s shares pane %s with relay %s; not followed twice",
                         sid[:8], c.get("pane"), r.session_id[:8])
                continue
            log.info("follow-all: relay %s follows its pane %s to %s (no second relay)",
                     r.session_id[:8], c.get("pane"), sid[:8])
            if c.get("kind") == "remote":
                self.rebind(r, {"sessionId": sid, "cwd": cwd}, c["info"])
            else:
                self.rebind(r, c.get("owner") or {"sessionId": sid, "cwd": cwd})
        return out

    async def follow_all_loop(self) -> None:
        await asyncio.sleep(followall.FIRST_PASS_S)
        while not self._shutting_down:
            try:
                await self.follow_all_once()
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001 - the loop never dies
                log.warning("follow-all pass failed: %r", e)
            await asyncio.sleep(followall.PASS_S)

    def _start_relay(self, sid: str, owner: dict, pane: str) -> RelaySession:
        s = RelaySession(self, sid, owner.get("cwd") or "", owner.get("name"), pane, self.tmux,
                         reply_timeout=self.policy.relay_reply_timeout,
                         busy_wait=self.policy.relay_busy_wait,
                         file_finder=self.relay_file_finder)
        self.sessions[sid] = s
        self._unlink_revived(sid)  # a relay on this id: it is live, never an alias of another
        self._remember(sid, pane, s.cwd)
        s.start()
        return s

    async def attach_and_wait(self, sid: str, timeout: float = 60) -> BridgeSession:
        s = await self.attach(sid)
        try:
            await asyncio.wait_for(s.ready.wait(), timeout=timeout)
        except asyncio.TimeoutError:
            raise Unavailable(f"timed out connecting to session {sid}")
        if not s.attached:
            raise Unavailable(s.connect_error or f"could not attach {sid}")
        return s

    async def detach(self, sid: str) -> bool:
        s = self.sessions.get(sid)
        if not s or not s.task:
            return False
        s.stop.set()
        try:
            await asyncio.wait_for(asyncio.shield(s.task), timeout=15)
        except asyncio.TimeoutError:
            s.task.cancel()
        return True

    async def _wait_closed(self, s: BridgeSession, timeout: float = 15) -> None:
        try:
            await asyncio.wait_for(asyncio.shield(s.task), timeout=timeout)
        except asyncio.TimeoutError:
            s.task.cancel()
        except BaseException:  # noqa: BLE001 - the runner reports its own errors
            pass

    # -- idle detach -------------------------------------------------------------
    def idle_limit_seconds(self) -> float:
        return self.policy.idle_detach_minutes * 60.0

    def _ensure_reaper(self) -> None:
        if self.idle_limit_seconds() <= 0:
            return
        if self._reaper is None or self._reaper.done():
            self._reaper = asyncio.create_task(self._reap_loop(), name="idle-reaper")

    async def _reap_loop(self) -> None:
        interval = min(30.0, max(0.2, self.idle_limit_seconds() / 4))
        while self.sessions:
            await asyncio.sleep(interval)
            await self.reap_idle()

    def _is_idle(self, s: BridgeSession) -> bool:
        if isinstance(s, RelaySession):
            return False  # costs nothing to keep; the terminal owns the process
        return (s.attached and not s.stop.is_set() and s.turn is None
                and s.idle.is_set() and s.queue.empty())

    async def reap_idle(self) -> list[str]:
        """Detach bridge-owned sessions idle longer than the limit. Never mid-turn."""
        limit = self.idle_limit_seconds()
        if limit <= 0:
            return []
        now = self.clock()
        victims = [s for s in list(self.sessions.values())
                   if self._is_idle(s) and now - s.last_activity >= limit]
        for s in victims:
            # No await between the idle check and stop.set(), so a send cannot slip in.
            self.broadcast(s.session_id, {"type": "detached", "reason": "idle"})
            s.release_reason = "idle"
            s.stop.set()
            log.info("idle detach %s after %.0fs", s.session_id, now - s.last_activity)
        await asyncio.gather(*(self._wait_closed(s) for s in victims))
        return [s.session_id for s in victims]

    def _on_attached(self, s: BridgeSession) -> None:
        self.hosted.hosting(s.session_id, s.cwd, s.idle_credit)

    def _on_detached(self, s: BridgeSession) -> None:
        if self.sessions.get(s.session_id) is s:
            del self.sessions[s.session_id]
        # A restart (shutdown) keeps it as hosted, so the next bridge starts it again. Any
        # other end is the bridge letting go: remembered with its reason, shown as resting.
        if not isinstance(s, RelaySession) and not self._shutting_down:
            self.hosted.release(s.session_id, "error" if s.connect_error
                                else getattr(s, "release_reason", None) or "detached")
        pend = self.delivery.pending(s.session_id)
        for e in pend:
            self._live_turns.discard(e["turn_id"])  # out of that queue: the next runner takes them
        if pend and not self._shutting_down:
            self._schedule_resume(s.session_id)

    def _after_first_turn(self, s: BridgeSession) -> None:
        m = self.meta.get(s.session_id)
        if not m or not m.get("pending"):
            return
        m["pending"] = False
        self._save_meta()
        self._sdk_cache = (0.0, self._sdk_cache[1])
        if m.get("name"):
            async def _rename():
                try:
                    from claude_agent_sdk import rename_session

                    await asyncio.to_thread(rename_session, s.session_id, m["name"], s.cwd)
                except Exception as e:  # noqa: BLE001
                    log.warning("rename %s failed: %r", s.session_id, e)
            asyncio.create_task(_rename())

    # -- send / interrupt --------------------------------------------------------
    DUP_TEXT_SECONDS = 120.0
    DUP_TEXT_MIN_CHARS = 25  # shorter lines ("yes", "continue") may legitimately repeat

    FOLLOWED_KEEP = 200

    def _load_followed(self) -> None:
        try:
            d = json.loads(self._followed_file.read_text())
            self.aliases.update({str(k): str(v) for k, v in (d.get("aliases") or {}).items()})
            self.remote_places.update({str(k): dict(v) for k, v in (d.get("places") or {}).items()
                                       if isinstance(v, dict)})
        except (OSError, ValueError, AttributeError, TypeError):
            pass
        # A saved link between two different agents heals itself here (2026-12-04: one agent's
        # ids pointed at another agent and survived restarts in this file).
        ids = self._identity(list({*self.aliases, *self.aliases.values()}))
        bad = [k for k, v in self.aliases.items() if _differ(ids[k], ids[v])]
        for k in bad:
            log.warning("dropped saved link %s -> %s: different agents", k, self.aliases.pop(k))
        if bad:
            self._save_followed()

    def _save_followed(self) -> None:
        for m in (self.aliases, self.remote_places):
            while len(m) > self.FOLLOWED_KEEP:
                m.pop(next(iter(m)))
        try:
            self._followed_file.parent.mkdir(parents=True, exist_ok=True)
            tmp = self._followed_file.with_suffix(".tmp")
            tmp.write_text(json.dumps({"aliases": self.aliases, "places": self.remote_places}))
            tmp.replace(self._followed_file)
        except OSError:
            log.warning("could not save %s", self._followed_file)

    def _place(self, sid: str, info: dict) -> None:
        """Remember where a relay into another Mac runs (for following a /clear later)."""
        place = {"machine": info.get("machine"), "pane": info.get("pane"), "cwd": info.get("cwd") or ""}
        if self.remote_places.get(sid) != place:
            self.remote_places.pop(sid, None)
            self.remote_places[sid] = place
            self._save_followed()

    async def remote_successor(self, sid: str, machine: str | None = None,
                               pane: str | None = None) -> tuple[str, dict] | None:
        """For a session id on another Mac that is no longer live there (/clear gives the
        pane a new id): (the new id, its place {machine, target, cwd, pane, home, name}),
        else None. Asks that Mac fresh. The new id is the one the fleet's persona registry
        there says "replaces" the old (the fleet re-keys a persona on every new id), else the
        only other session now in the same tmux pane on the same Mac. Raises Unavailable when
        that Mac cannot be asked (the caller tries again; never "unknown session")."""
        hosts = self.hosts_loader() or {}
        place = self.remote_places.get(sid) or {}
        machine = machine or place.get("machine")
        pane = pane or place.get("pane")
        if machine:
            machines = [machine] if machine in hosts else []
        else:  # not ours before: only a registry entry there, or this Mac's move record, says where it went
            machines = [m for m, d in self.remote_cache.items() if m in hosts and d.get("ok")
                        and any(isinstance(e, dict) and e.get("replaces") == sid
                                for e in (d.get("registry") or {}).values())]
        mv = self._move_record(sid)
        if mv.get("to") in hosts and mv["to"] not in machines and (not machine or machine == mv["to"]):
            machines.append(mv["to"])
        for m in machines:
            r = await self._probe_fresh(m, hosts[m])
            agents = [a for a in r.get("agents") or [] if a.get("sessionId") and isinstance(a.get("pid"), int)]
            panes = remote_panes(r)
            if sid in panes:
                return None  # still live there: nothing replaced it
            reg = r.get("registry") or {}
            back = {e["replaces"]: k for k, e in reg.items()
                    if isinstance(e, dict) and isinstance(e.get("replaces"), str)}
            new, n = sid, 0
            if m == mv.get("to") and isinstance(mv.get("new_session_id"), str):
                new = mv["new_session_id"]  # the move started it under a new id there (its record says so)
            while new in back and n < 10:
                new, n = back[new], n + 1
            folder = {a["sessionId"]: folder_key(a.get("cwd")) for a in agents}
            was = folder_key(place.get("cwd"))
            if new == sid or new not in panes:
                new = None
                if pane and was:  # a pane number alone is never enough: the same folder too
                    taken = {k for k, o in self.sessions.items() if o.attached and k != sid}
                    same = [k for k, p in panes.items() if p == pane and k != sid and k not in taken
                            and folder.get(k) == was]
                    new = same[0] if len(same) == 1 else None
            if not new or (was and folder.get(new) and folder[new] != was):
                continue  # never another agent's session (a different folder)
            # "replaces" in that Mac's registry and a move record are the fleet's own word, but
            # still never a different persona than the one he had (different_agents).
            if self.different_agents(sid, new, {new: next((a.get("cwd") for a in agents if a["sessionId"] == new), None)}):
                log.warning("not following %s -> %s on %s: a different agent", sid, new, m)
                continue
            a = next((a for a in agents if a["sessionId"] == new), {})
            e = reg.get(new) if isinstance(reg.get(new), dict) else {}
            info = {"machine": m, "target": hosts[m], "cwd": a.get("cwd") or place.get("cwd") or "",
                    "pane": panes[new], "home": r.get("home") or "", "name": e.get("name") or a.get("name")}
            self.remote_index[new] = info
            return new, info
        return None

    async def _probe_fresh(self, machine: str, target: str) -> dict:
        r = await self.prober(machine, target)
        if not r.get("ok"):
            raise Unavailable(f"cannot reach {machine}: {r.get('error') or 'no answer'}")
        r["target"] = target
        self.remote_cache[machine] = r
        self._remote_good[machine] = r
        self._remote_fails.pop(machine, None)
        return r

    def _load_dedupe(self) -> None:
        try:
            d = json.loads(self._dedupe_file.read_text())
            self._utterances = {k: dict(v) for k, v in (d.get("utterances") or {}).items()}
            self._recent_text = {k: list(v) for k, v in (d.get("texts") or {}).items()}
        except (OSError, ValueError, AttributeError):
            pass

    def _save_dedupe(self) -> None:
        now = time.time()
        texts = {sid: [x for x in v if now - x[1] < self.DUP_TEXT_SECONDS] for sid, v in self._recent_text.items()}
        utts = {sid: dict(list(v.items())[-50:]) for sid, v in self._utterances.items()}
        try:
            self._dedupe_file.parent.mkdir(parents=True, exist_ok=True)
            tmp = self._dedupe_file.with_suffix(".tmp")
            tmp.write_text(json.dumps({"utterances": utts, "texts": {k: v for k, v in texts.items() if v}}))
            tmp.replace(self._dedupe_file)
        except OSError:
            log.warning("could not save %s", self._dedupe_file)

    @staticmethod
    def _norm_text(text: str) -> str:
        return " ".join((text or "").lower().split())

    def duplicate_of(self, sid: str, utterance_id: str | None, text: str | None = None) -> str | None:
        """turn_id of an earlier send of the same recording (same utterance id, kept across
        restarts) or of identical text to this session within 2 minutes, if any."""
        if utterance_id:
            hit = self._utterances.get(sid, {}).get(utterance_id)
            if hit:
                return hit
        if text and utterance_id:  # typed sends carry no id; only recordings are text-checked
            n = self._norm_text(text)
            if len(n) >= self.DUP_TEXT_MIN_CHARS:
                now = time.time()
                for t, at, tid in reversed(self._recent_text.get(sid, [])):
                    if t == n and now - at < self.DUP_TEXT_SECONDS:
                        return tid
        return None

    async def send(self, sid: str, text: str, utterance_id: str | None = None,
                   message_id: str | None = None, brief: bool = False, said_at: float | None = None) -> str:
        """Queue a message; returns its turn id. message_id (else utterance_id) is the
        client's id for it: a repeat of an id the bridge already has is never queued or typed
        again, whatever its state (the same turn id comes back). brief: a "Briefly" message
        (brief.py), the one-line note goes after his words."""
        text = (text or "").strip()
        if not text:
            raise BridgeError("text is empty")
        sid = self.resolve(sid)
        mid = message_id or utterance_id
        known = self.delivery.find(mid) if mid else None
        if known:
            log.info("dropped repeat of message %s to %s (turn %s, %s)", mid, sid, known["turn_id"], known["state"])
            return known["turn_id"]
        dup = self.duplicate_of(sid, utterance_id, text)
        if dup:
            log.info("dropped duplicate send of utterance %s to %s (turn %s)", utterance_id, sid, dup)
            return dup
        self.owner_sent_at = time.monotonic()  # the conversation window (conversation_left)
        # Register before any await, so a concurrent repeat is caught too.
        turn_id = uuid.uuid4().hex[:12]
        if utterance_id:
            seen = self._utterances.setdefault(sid, {})
            seen[utterance_id] = turn_id
            while len(seen) > 500:
                seen.pop(next(iter(seen)))
            if utterance_id and len(self._norm_text(text)) >= self.DUP_TEXT_MIN_CHARS:
                self._recent_text.setdefault(sid, []).append([self._norm_text(text), time.time(), turn_id])
                self._recent_text[sid] = self._recent_text[sid][-20:]
            self._save_dedupe()
        entry = None
        try:
            if self.draining:
                self.drain_refused += 1
                raise Unavailable("bridge updating, send again in a moment", updating=True)
            # Late (latenote.py, Dec 6, 2:22 PM): a message that waited on his phone says when he
            # said it, right after his words, so the session never takes it for a new one.
            late = latenote.with_note(text, said_at)
            if late != text:
                log.info("late note to %s: message %s said %.0f s ago", sid[:8], mid or turn_id, time.time() - float(said_at) / 1000.0)
                text = late
            # Read-awareness (A19, 2026-12-06): one fixed-form line of certain playback facts
            # after his words ("he heard your last reply up to sentence 3 of 7"), only when
            # something did not play; never a guess about what he saw. Only when the owner lets
            # agents know (shareSeenStateWithAgents, off by default): off, the replies are
            # still marked reported, so switching it on later never tells an old reply.
            note = self.receipts.note_for_next(sid)
            if note and receipts_mod.shared_with_agents(self.config_dir):
                text = f"{text}\n{note}"
                log.info("seen-heard note to %s: %s", sid[:8], note[:120])
            # "Briefly" (brief.py): one fixed line after his words asks for a one-line answer.
            text = brief_mod.with_note(text, brief)
            # Driving mode (driving.py): one fixed line after his words asks for short spoken replies.
            text = driving.with_note(text, driving.is_on(self.config_dir))
            try:  # where it came from (sendorigin.py, L-203 step 2): recorded, never refused
                origin = sendorigin.describe()
            except Exception:  # noqa: BLE001
                origin = {"paired": False, "device": None, "via": "unknown"}
            entry = self.delivery.add(sid, turn_id, text, mid, origin=origin)
            self._live_turns.add(turn_id)
            s = self.sessions.get(sid)
            if not s or not s.task or s.task.done() or s.stop.is_set():
                s = await self.attach(sid)  # ownership and policy checks happen here
            if s.session_id != sid:  # attached to the session that replaced it
                self.delivery.rebind(sid, s.session_id)
            s.last_activity = self.clock()
            self.hosted.touch(s.session_id)
            self._requeue_orphans(s, fresh=True)  # older undelivered messages first: order holds
            s.queue.put_nowait((turn_id, text))
            self._delivery_event(entry)
            sendorigin.record(self.config_dir, entry, origin)
            return turn_id
        except BaseException:
            if entry is not None:
                self.delivery.drop(turn_id)  # never accepted: the client's retry may use the id
                self._live_turns.discard(turn_id)
            if utterance_id:
                self._utterances.get(sid, {}).pop(utterance_id, None)  # not sent: a retry may use it
                self._recent_text[sid] = [x for x in self._recent_text.get(sid, []) if x[2] != turn_id]
                self._save_dedupe()
            raise

    # -- delivery (delivery.py) ------------------------------------------------------
    def _delivery_event(self, e: dict) -> None:
        self.broadcast(e["sid"], {"type": "delivery", **self.delivery.view(e)})

    def set_delivery(self, turn_id: str, state: str | None = None, code: str | None = None, *,
                     reason: str | None = None, persist: bool = True, **extra) -> dict | None:
        """A session reports where a turn is; the client hears it as a `delivery` event."""
        e = self.delivery.by_turn(turn_id)
        if e is None:
            return None
        if state == FAILED and code == "gone" and self._retry_gone(e, reason):
            return e  # proven never typed: tried again in the background (see _retry_gone)
        fields = dict(extra)
        if state:
            fields["state"] = state
            if state in (TYPING, DELIVERED) or code or reason:
                fields["code"] = code
                fields["reason"] = reason or REASONS.get(code or "")
        prev = (e["state"], e.get("code"))
        # His message, as the transcript would count it (a "[fleet" line is the fleet's), read
        # now: the words are cleared once it is delivered.
        his = _origin_of(None, e.get("text") or "") == "him"
        e = self.delivery.update(turn_id, persist=persist, **fields)
        if e is None:
            return None
        if e["state"] == DELIVERED:
            self._resume_attempts.pop(e["sid"], None)
            if prev[0] != DELIVERED and his:
                self._him_delivered(e)
        if (e["state"], e.get("code")) != prev:
            self._delivery_event(e)
            # Messages queued behind it say why they wait too.
            for x in self.delivery.pending(e["sid"]):
                if x["state"] == QUEUED and x["turn_id"] != turn_id:
                    self._delivery_event(x)
        return e

    def _him_delivered(self, e: dict) -> None:
        """His message reached the session: it is his latest turn there now (the "My latest
        interaction" sort), on any Mac, without waiting for the transcript or the probe. Held
        messages do not count until delivered, as a transcript read counts them (it has them
        only then). Every page reorders its roster at once."""
        try:
            at = e.get("delivered_at") or time.time()
            marks = self._him_marks()
            if marks.note(e["sid"], int(float(at) * 1000)):
                marks.save()
                self.broadcast_all({"type": "roster_changed", "reason": "his message delivered"})
        except Exception as x:  # noqa: BLE001  a delivery never fails over the sort
            log.info("his-turn mark for %s failed: %r", str(e.get("sid"))[:8], x)

    def delivery_view(self, ids: list[str]) -> dict[str, dict]:
        self.expire_pending()
        out = {}
        for ref in ids:
            e = self.delivery.find(ref)
            if e:
                out[ref] = self.delivery.view(e)
        return out

    def expire_pending(self) -> None:
        for e in self.delivery.expired():
            # A message queued behind one held by a question waited on that question too: say so
            # (the page tells him it waited a day behind a question on the agent's screen).
            held = e.get("waited") or next((x.get("code") for x in self.delivery.pending(e["sid"])
                                            if x.get("code") in ("menu", "unsent_text")), None)
            self.set_delivery(e["turn_id"], FAILED, "expired",
                              reason="it waited 24 hours for the terminal and was not sent",
                              **({"waited": held} if held else {}))

    def fail_pending(self, sid: str, reason: str) -> None:
        for e in self.delivery.pending(sid):
            if not e.get("typed_at"):
                self.set_delivery(e["turn_id"], FAILED, "gone", reason=reason)
            else:
                self.set_delivery(e["turn_id"], DELIVERED, resumed=True)
            self._live_turns.discard(e["turn_id"])

    def _requeue_orphans(self, s: Any, fresh: bool = False) -> int:
        """Undelivered ledger messages for this session that no running queue holds (a
        restart, a crashed session): into its queue, oldest first. A message waiting out its
        background retry (_retry_gone) goes when it is due, or at once with a new send of his
        (fresh: the session was just reached, and order holds)."""
        n = 0
        now = time.time()
        for e in self.delivery.pending(s.session_id):
            if e["turn_id"] in self._live_turns:
                continue
            if e.get("retry_at"):
                if not fresh and e["retry_at"] > now:
                    self._arm_gone_retry(s.session_id, e["retry_at"] - now)
                    continue
                self.delivery.update(e["turn_id"], retry_at=None)
            self._live_turns.add(e["turn_id"])
            s.queue.put_nowait((e["turn_id"], e.get("text") or ""))
            n += 1
        if n:
            log.info("resumed %d undelivered message(s) for %s", n, s.session_id)
        return n

    RESUME_DELAYS = (1.0, 3.0, 10.0, 30.0, 60.0)
    RESUME_MAX_CRASHES = 6  # a bridge-owned (SDK) session that keeps failing to start

    # Background retry of his message to a session that was not there (the owner, Dec 12, about 5:24
    # Only class (a), proven never typed: a "gone" failure (the session or its
    # pane was gone before typing began, or its queue was dropped with it, or the bridge could
    # not reach or start it) of an entry with no typed_at and no entered_at. Never "not_taken",
    # "cleared", "not_seen" (its words may sit in the agent's box) or "expired". The same id and
    # turn are queued again, so it is never typed twice. Backoff 5 s, 15 s, 45 s, then every
    # 2 minutes; given up (failed, as before) once a try fails GONE_RETRY_FOR_S after he sent it:
    # words typed into an agent half an hour later are out of context.
    GONE_RETRY_S = (5.0, 15.0, 45.0, 120.0)
    GONE_RETRY_FOR_S = 30 * 60.0

    def _retry_gone(self, e: dict, reason: str | None) -> bool:
        """A "gone" failure of this entry: kept pending and tried again later (True), or let
        fail as before (False)."""
        if e["state"] not in (QUEUED, TYPING) or e.get("typed_at") or e.get("entered_at"):
            return False
        text = e.get("text") or ""
        if not text or _origin_of(None, text) != "him":
            return False  # only his messages; the fleet's fail as before
        now = time.time()
        sid, tid = e["sid"], e["turn_id"]
        if e.get("retry_at") and e["retry_at"] > now + 0.5:
            # Not its own try (another message's failure or a resume swept it): it keeps its turn.
            self._live_turns.discard(tid)
            self._arm_gone_retry(sid, e["retry_at"] - now)
            return True
        if now - float(e.get("created") or now) >= self.GONE_RETRY_FOR_S:
            log.info("gave up retrying message %s to %s after %d tries: %s",
                     e.get("id") or tid, sid[:8], e.get("gone_retries") or 0, reason)
            return False
        n = int(e.get("gone_retries") or 0)
        delay = self.GONE_RETRY_S[min(n, len(self.GONE_RETRY_S) - 1)]
        log.info("message %s to %s not typed (%s): trying again in %.0f s (try %d)",
                 e.get("id") or tid, sid[:8], reason, delay, n + 1)
        self._live_turns.discard(tid)
        self.set_delivery(tid, TYPING, "retrying", gone_retries=n + 1, retry_at=now + delay)
        self._arm_gone_retry(sid, delay)
        return True

    def _arm_gone_retry(self, sid: str, delay: float) -> None:
        due = time.time() + max(0.0, delay)
        cur = self._gone_tasks.get(sid)
        if cur and not cur[0].done():
            if cur[1] <= due + 0.5:
                return  # an earlier (or the same) try is already set
            cur[0].cancel()
        try:
            task = asyncio.get_running_loop().create_task(self._gone_retry_run(sid, delay))
        except RuntimeError:
            return  # no loop (a sync caller in tests): resume_pending arms it later
        self._gone_tasks[sid] = (task, due)

    async def _gone_retry_run(self, sid: str, delay: float) -> None:
        await asyncio.sleep(max(0.0, delay))
        if self._shutting_down:
            return
        now = time.time()
        due = [e for e in self.delivery.pending(sid) if e.get("retry_at") and e["retry_at"] <= now + 0.5]
        if not due:
            return
        for e in due:
            self.delivery.update(e["turn_id"], retry_at=None)
        self._resume_attempts.pop(sid, None)
        await self._resume_sid(sid, 0.0)

    def _schedule_resume(self, sid: str, delay: float | None = None) -> None:
        t = self._resume_tasks.get(sid)
        if t and not t.done():
            return
        n = self._resume_attempts.get(sid, 0)
        if delay is None:
            delay = self.RESUME_DELAYS[min(n, len(self.RESUME_DELAYS) - 1)]
        try:
            self._resume_tasks[sid] = asyncio.get_running_loop().create_task(self._resume_sid(sid, delay))
        except RuntimeError:
            pass  # no loop (a sync caller in tests): resume_pending picks it up later

    async def _resume_sid(self, sid: str, delay: float) -> None:
        await asyncio.sleep(delay)
        if self._shutting_down or not self.delivery.pending(sid):
            return
        n = self._resume_attempts[sid] = self._resume_attempts.get(sid, 0) + 1
        try:
            s = await self.attach(sid)
        except (NotFound, NotAttachable, OwnedElsewhere) as e:
            self.fail_pending(sid, e.message)
            return
        except Exception as e:  # noqa: BLE001 - try again later
            log.warning("resume %s: %r (attempt %d)", sid, e, n)
            if n >= self.RESUME_MAX_CRASHES * 4:
                self.fail_pending(sid, f"could not reach the session: {e}")
            else:
                self._schedule_resume(sid)
            return
        if not isinstance(s, RelaySession) and n > self.RESUME_MAX_CRASHES:
            self.fail_pending(sid, f"the session keeps stopping: {s.connect_error or 'unknown error'}")
            return
        self._requeue_orphans(s)

    async def resume_pending(self) -> None:
        """At startup: undelivered messages from before a restart, in order, per session."""
        self.expire_pending()
        for sid in dict.fromkeys(e["sid"] for e in self.delivery.pending()):
            self._schedule_resume(sid, delay=0.0)

    async def resume_hosted(self) -> list[str]:
        """At startup: start again the sessions this bridge was hosting when it stopped (a
        deploy), by conversation id. Nothing is sent into them. One a page already reopened
        is left as it is (attach returns the running one), one a terminal has since taken is
        no longer ours, and one that had already sat past the idle limit is not started: it
        rests until opened. Returns the ids started."""
        limit = self.idle_limit_seconds()
        started: list[str] = []
        for sid, e in self.hosted.to_resume():
            if self._shutting_down:
                break
            idle_for = max(0.0, time.time() - float(e.get("active_at") or 0))
            if limit > 0 and idle_for >= limit:
                self.hosted.release(sid, "idle")
                continue
            running = self.sessions.get(sid)
            if running and running.task and not running.task.done():
                continue  # a page reopened it first
            try:
                s = await self.attach(sid)
            except (NotFound, NotAttachable, OwnedElsewhere) as err:
                log.info("not resuming hosted %s: %s", sid, err.message)
                self.hosted.drop(sid)
                continue
            except Exception as err:  # noqa: BLE001 - it stays resting; opening it tries again
                log.warning("resume hosted %s: %r", sid, err)
                continue
            if isinstance(s, RelaySession) or s.session_id != sid:
                self.hosted.drop(sid)  # a terminal runs it now
                continue
            if not s.attached:
                s.idle_credit = idle_for  # the idle limit counts from its last real use
            started.append(sid)
        if started:
            log.info("resumed %d hosted session(s) after a restart: %s", len(started), started)
        return started

    async def control(self, sid: str, action: str, value: str | None = None, by: str = "") -> dict:
        """compact / clear / model / effort for a terminal-owned (relay) session."""
        sid = self.resolve(sid)
        s = self.sessions.get(sid)
        if not s or not s.task or s.task.done() or s.stop.is_set():
            s = await self.attach(sid)
        if not isinstance(s, RelaySession):
            raise BridgeError("controls work only on sessions running in a terminal (relay)")
        if action == "model":
            s.proc = await self.session_proc(sid)  # which claude process: its start time and pid
        # A clear gets the fleet's one start message (fleet/clearstart.py, F-082): marked on the
        # session's own Mac before /clear is typed, taken back when the clear is refused.
        mark = await self._clear_start(s, ["mark", s.session_id, "--path", "app", "--by",
                                           by or "the app", *(["--pane", s.pane] if s.pane else [])]
                                       ) if action == "clear" else {}
        try:
            detail = await s.control(action, value)
        except RuntimeError as e:
            if mark.get("id"):
                await self._clear_start(s, ["unmark", mark["id"], "--why", str(e)[:200]])
            raise BridgeError(str(e))
        if action == "clear":
            # /clear gives the pane a new session id at once: follow it now, so the page moves
            # to the new transcript and the next message goes to the same pane, on any Mac
            # (TideOS on bluemac, 2026-11-18: the next send got 404 "unknown session").
            t = asyncio.create_task(self._follow_clear(s))
            self._follow_tasks.add(t)
            t.add_done_callback(self._follow_tasks.discard)
        return {"session_id": sid, "action": action, "value": value, "detail": detail}

    async def _clear_start(self, s: RelaySession, args: list[str]) -> dict:
        """`fleet.py clear-start <args>` on the Mac that runs `s` (its JSON answer, {} on any
        failure: logged, and the clear itself goes on)."""
        machine = getattr(s, "machine", None) or self.machine
        target = None
        if getattr(s, "tail_factory", None) or machine != self.machine:
            target = getattr(s, "remote_target", None) or self.hosts_loader().get(machine)
            if not target:
                log.warning("clear start %s: %s is not in the hosts list", args[0], machine)
                return {}
        try:
            rc, out = await _clear_start_exec(target, machine, ["clear-start", *args], 20)
        except Exception as e:  # noqa: BLE001
            rc, out = 1, repr(e)
        for line in reversed((out or "").strip().splitlines()):
            try:
                d = json.loads(line)
            except ValueError:
                continue
            if isinstance(d, dict):
                log.info("clear start %s %s on %s: %s", args[0], s.session_id, machine, d)
                return d
        log.warning("clear start %s %s on %s failed (rc %s): %s", args[0], s.session_id, machine,
                    rc, (out or "")[-200:])
        return {}

    async def _follow_clear(self, s: RelaySession, wait: float = 30.0) -> bool:
        """After the bridge typed /clear into `s`'s pane: rebind it to the new session id
        there as soon as its Mac lists one (the rebound event moves the page)."""
        old = s.session_id
        deadline = self.clock() + wait
        while not self._shutting_down and s.session_id == old:
            try:
                if await s._rebind(wait=0):
                    return True
            except Exception as e:  # noqa: BLE001 - a slow Mac: look again
                log.info("follow clear %s: %r", old, e)
            if self.clock() >= deadline:
                log.info("follow clear %s: no new session id in pane %s yet", old, s.pane)
                return False
            await asyncio.sleep(1.0)
        return s.session_id != old

    async def session_proc(self, sid: str | None) -> dict | None:
        """{pid, started_at} of the live claude process for a session on this Mac, or None.
        The model menu uses it: a process keeps the /model list it started with."""
        if not sid:
            return None
        sid = self.resolve(sid)
        try:
            agents = await self.agents_fetcher()
        except Exception:  # noqa: BLE001  (no liveness: the menu just has no per-session view)
            return None
        for a in agents or []:
            if a.get("sessionId") == sid and isinstance(a.get("pid"), int):
                return {"pid": a["pid"], "started_at": a.get("startedAt")}
        return None

    async def interrupt(self, sid: str) -> bool:
        s = self.sessions.get(sid)
        if isinstance(s, RelaySession) and s.attached:
            return await s.interrupt()  # sends Escape to the pane, only mid-turn
        if not s or not s.attached or not s.client:
            raise BridgeError(f"session {sid} is not attached")
        if s.turn is None:
            return False
        s.turn.interrupted = True
        await asyncio.wait_for(s.client.interrupt(), timeout=10)
        return True

    # -- broadcast -----------------------------------------------------------------
    def subscribe(self, sid: str) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=2000)
        self.subscribers.setdefault(sid, set()).add(q)
        return q

    def open_turn(self, sid: str) -> dict | None:
        """What a stream that connects now has missed of the turn in progress (a client that
        switched away and back, reloaded or reconnected), else None."""
        s = self.sessions.get(self.resolve(sid))
        fn = getattr(s, "open_turn", None)
        try:
            return fn() if fn else None
        except Exception as e:  # noqa: BLE001 - a snapshot never breaks the stream
            log.warning("open_turn %s failed: %r", sid, e)
            return None

    def unsubscribe(self, sid: str, q: asyncio.Queue) -> None:
        subs = self.subscribers.get(sid)
        if subs:
            subs.discard(q)
            if not subs:
                self.subscribers.pop(sid, None)

    def broadcast(self, sid: str, event: dict) -> None:
        tid = str(event.get("turn_id") or "")
        if not (tid.startswith("auto-") and not self.subscribers.get(sid)):
            self.receipts.on_event(sid, event)  # unattended background turns are not tracked
        for tap in self.taps:
            try:
                tap(sid, event)
            except Exception as e:  # noqa: BLE001
                log.warning("event tap failed for %s: %r", sid[:8], e)
        targets = [sid] + [old for old in self.aliases if self.resolve(old) == sid]
        for t in targets:
            for q in list(self.subscribers.get(t, ())):
                try:
                    q.put_nowait(event)
                except asyncio.QueueFull:
                    log.warning("subscriber queue full for %s; dropping event", t)

    def broadcast_all(self, event: dict) -> int:
        """An event for every subscriber of every session (not tracked in the receipts)."""
        n = 0
        for subs in self.subscribers.values():
            for q in list(subs):
                try:
                    q.put_nowait(event)
                    n += 1
                except asyncio.QueueFull:
                    pass
        return n

    # -- graceful restart ------------------------------------------------------------
    @property
    def draining(self) -> bool:
        return time.monotonic() < self.draining_until

    def note_activity(self, client: str, recording: bool, voice: bool | None = None,
                      talk: bool | None = None) -> None:
        """A page reports voice activity (talking, sending, a reply playing) starting or
        stopping; drains wait for it. The last busy moment is kept per client. voice: the same
        without "waiting for a reply" (None: a page that does not say, taken as `recording`).
        talk: his open recording only (talking, transcribing, sending; None: taken as `voice`)."""
        now = time.monotonic()
        v = bool(recording) if voice is None else bool(voice)
        self.client_talk[client] = v if talk is None else bool(talk)
        was, last_voice = self.client_voice.get(client, (False, 0.0))
        if v or was:
            last_voice = now  # speaking now, or it was until just now
        if v:
            self._voice_since.setdefault(client, now)
        else:
            self._voice_since.pop(client, None)
        self.client_voice[client] = (v, last_voice)
        _, _, last_busy = self.client_activity.get(client, (False, 0.0, 0.0))
        if recording:
            last_busy = now
            self._rec_since.setdefault(client, now)
        else:
            if self.client_activity.get(client, (False,))[0]:
                last_busy = now  # it was busy until just now
            self._rec_since.pop(client, None)
            if client in self._stuck_logged:
                self._stuck_logged.discard(client)
                log.info("client %s stopped reporting recording after being treated as stuck", client)
        self.client_activity[client] = (bool(recording), now, last_busy)

    def stuck_clients(self) -> list[str]:
        """Clients that have reported recording without a break for longer than
        stuck_after_s (20 min): a stuck flag, so drains treat them as not recording."""
        now = time.monotonic()
        out = [c for c, (rec, ts, _) in self.client_activity.items()
               if rec and now - ts < 10 and now - self._rec_since.get(c, now) > self.stuck_after_s]
        for c in out:
            if c not in self._stuck_logged:
                self._stuck_logged.add(c)
                log.warning("client %s reported recording for %.0f min without a break: treated as "
                            "stuck, not recording, for deploys", c, (now - self._rec_since[c]) / 60)
        return out

    def recording_clients(self) -> list[str]:
        """Clients busy right now (heartbeat within 10 s), a stuck one (stuck_clients) aside."""
        now = time.monotonic()
        stuck = set(self.stuck_clients())
        return [c for c, (rec, ts, _) in self.client_activity.items()
                if rec and now - ts < 10 and c not in stuck]

    def quiet_for(self) -> float:
        """Seconds since any client was last busy (large if never); a stuck client is not busy."""
        now = time.monotonic()
        if self.recording_clients():
            return 0.0
        stuck = set(self.stuck_clients())
        last = max((lb for c, (_, _, lb) in self.client_activity.items() if c not in stuck), default=0.0)
        return now - last if last else 1e9

    def busy_sessions(self) -> list[str]:
        # A relay waiting on someone's unsent text (or a menu) is not "in flight": its
        # messages are on disk and resume after a restart, so it never holds a deploy.
        return [sid for sid, s in self.sessions.items()
                if getattr(s, "_trails", None)  # a reply still followed while a later message waits
                or ((s.turn is not None or not s.queue.empty()) and not getattr(s, "blocked", False))]

    def busy_for_restart(self) -> list[str]:
        """After his Update now: the turns a restart would cut. A relay agent runs in its own terminal
        and its transcript is on disk, so the restarted bridge follows its reply again and its turn in
        flight does not hold his press (Dec 16, 12:12 PM: a relay turn held his Update now for the
        whole 60 s drain). A relay message not yet typed into its terminal and an in-process turn
        still get their bounded wait."""
        return [sid for sid in self.busy_sessions()
                if not getattr(self.sessions.get(sid), "relay", False)
                or not self.sessions[sid].queue.empty()]

    def conversation_left(self) -> float:
        """Seconds left of the conversation window (0: none): he sent a message in the last
        convo_sent_s and the last voice moment of any page (talking, sending, a reply playing) was
        under convo_heard_s ago."""
        if not self.owner_sent_at or time.monotonic() - self.owner_sent_at > self.convo_sent_s:
            return 0.0
        return max(0.0, self.convo_heard_s - self.voice_quiet_for())

    async def wait_quiet(self, quiet: float, timeout: float) -> float:
        """Before draining: wait until no client has had voice activity for `quiet` s and
        no turn is in flight (up to `timeout`). Sends still work meanwhile."""
        t0 = time.monotonic()
        while time.monotonic() - t0 < timeout:
            if self.quiet_for() >= quiet and not self.busy_sessions() and not self.conversation_left():
                break
            await asyncio.sleep(1.0)
        return time.monotonic() - t0

    def _active(self) -> bool:
        return bool(self.busy_sessions() or self.recording_clients())

    async def wait_gap(self, timeout: float, settle: float | None = None) -> bool:
        """Wait for a gap: no page busy (recording, a hold, transcribing, sending, a reply
        playing) and no turn in flight, for `settle` s (default gap_settle_s, 20 s) since the
        last busy moment of any page, up to timeout. True if one came."""
        settle = self.gap_settle_s if settle is None else settle
        t0 = time.monotonic()
        since = None
        while time.monotonic() - t0 < timeout:
            if self._active() or self.conversation_left():  # a back-and-forth is no gap (Dec 12)
                since = None
            else:
                since = since or time.monotonic()
                # Since the last busy moment of any page too: a short burst between two polls,
                # or one that ended just before the wait began, still counts.
                if min(time.monotonic() - since, self.quiet_for()) >= settle:
                    return True
            await asyncio.sleep(0.25)
        return False

    def voice_clients(self) -> list[str]:
        """Pages speaking, recording or sending right now (heartbeat within 10 s): recording_clients
        without "waiting for a reply". One that has said so without a break for stuck_after_s is a
        stuck flag, as there."""
        now = time.monotonic()
        return [c for c, (v, _) in self.client_voice.items()
                if v and now - self.client_activity.get(c, (False, 0.0, 0.0))[1] < 10
                and now - self._voice_since.get(c, now) <= self.stuck_after_s]

    def talk_clients(self) -> list[str]:
        """Pages where he is recording right now (talking, holding, transcribing, sending; heartbeat
        within 10 s): no reply playing, no wait for one. A stuck flag aside, as recording_clients."""
        now = time.monotonic()
        stuck = set(self.stuck_clients())
        return [c for c, t in self.client_talk.items()
                if t and now - self.client_activity.get(c, (False, 0.0, 0.0))[1] < 10 and c not in stuck]

    # -- "Update now": a deploy waiting for his quiet gap, released by his press (the owner, Dec 9, 2026,
    def deploy_wait_event(self) -> dict:
        """The deploy_waiting event for a page: waiting, with the build's short id and why, or not."""
        w = self.deploy_wait
        if not w:
            return {"type": "deploy_waiting", "waiting": False}
        return {"type": "deploy_waiting", "waiting": True, "commit": w.get("commit") or "",
                "reason": w.get("reason") or "", "since": w["since"],
                **({"released": True} if self._deploy_release else {})}

    def _deploy_wait_begin(self, commit: str, reason: str, quiet: float) -> None:
        self.deploy_wait = {"commit": str(commit or "")[:12], "reason": str(reason or "")[:120],
                            "since": time.time(), "_t0": time.monotonic()}
        self._deploy_release = None
        n = self.broadcast_all(self.deploy_wait_event())
        log.info("deploy waiting for a quiet gap of %.0fs: %s %s; Update now shown on %d page streams",
                 quiet, commit or "?", reason or "", n)

    def _deploy_wait_end(self, outcome: str) -> None:
        w, rel = self.deploy_wait, self._deploy_release
        if not w:
            return
        self.deploy_wait = None
        self._deploy_release = None
        ev = {"type": "deploy_waiting", "waiting": False, "commit": w.get("commit") or "", "outcome": outcome}
        if rel:
            ev["released"] = {"by": rel["by"]}
        self.broadcast_all(ev)
        log.info("deploy wait over (%s) after %.0fs: %s%s", outcome, time.monotonic() - w["_t0"],
                 w.get("commit") or "?", f", released by {rel['by']}" if rel else "")

    def release_deploy_wait(self, by: str, why: str = "") -> dict:
        """His "Update now": the waiting deploy stops waiting for quiet and goes straight to its
        normal finish. Never under an open recording: if he is recording now, it goes the moment
        that recording ends (drain). Nothing waits: {"released": false, "waiting": false}."""
        w = self.deploy_wait
        if not w:
            log.info("Update now from %s: no deploy is waiting", by)
            return {"released": False, "waiting": False}
        waited = round(time.monotonic() - w["_t0"], 1)
        if self._deploy_release:
            return {"released": True, "already": True, "by": self._deploy_release["by"],
                    "commit": w.get("commit") or "", "waited_s": waited}
        self._deploy_release = {"by": str(by)[:80], "why": str(why or "")[:200], "at": time.monotonic()}
        rec = self.talk_clients()
        log.info("Update now: deploy %s released by %s after waiting %.0fs%s%s", w.get("commit") or "?", by, waited,
                 f" ({why})" if why else "", "; waits for the recording on %s to end" % rec if rec else "")
        return {"released": True, "by": self._deploy_release["by"], "commit": w.get("commit") or "",
                "waited_s": waited, "recording": bool(rec)}

    async def _unless_released(self, coro):
        """Run a quiet wait; stop it the moment his Update now releases the deploy.
        Returns (its result or None, released)."""
        task = asyncio.ensure_future(coro)
        try:
            while not task.done():
                if self._deploy_release:
                    task.cancel()
                    try:
                        await task
                    except asyncio.CancelledError:
                        pass
                    return None, True
                await asyncio.wait({task}, timeout=0.1)
            return task.result(), False
        finally:
            if not task.done():
                task.cancel()

    async def _release_after_recording(self, limit: float) -> int | None:
        """After a release: wait while he records (never restart under an open recording), up to
        limit. Returns the ms the recording deferred it, or None if it never ended in time."""
        t0 = time.monotonic()
        while self.talk_clients():
            if time.monotonic() - t0 >= limit:
                return None
            await asyncio.sleep(0.1)
        ms = int((time.monotonic() - t0) * 1000)
        if ms:
            log.info("Update now: the recording deferred the release by %d ms", ms)
        return ms

    def voice_quiet_for(self) -> float:
        """Seconds since any page last spoke, recorded or sent (large if never)."""
        if self.voice_clients():
            return 0.0
        now = time.monotonic()
        last = max((lv for c, (v, lv) in self.client_voice.items()
                    if not (v and now - self._voice_since.get(c, now) > self.stuck_after_s)), default=0.0)
        return now - last if last else 1e9

    def round_on(self) -> bool:
        """Is a Lightning round running (the synced setting rapidFire, the bolt)?"""
        from .settings import SettingsStore  # stdlib only
        try:
            return SettingsStore(Path(self.config_dir) / "settings.json").value("rapidFire") is True
        except Exception:  # noqa: BLE001 - a broken settings file: no round, the normal quiet wait
            return False

    def live_stop_open(self) -> bool:
        """Is he at a live Lightning round stop (an agent's own opening presented or answered just
        now, liveround.py stop_open)? The round gap waits it out (Dec 9: a deploy restarted the bridge
        in the middle of his first live round)."""
        from .liveround import stop_open
        try:
            return stop_open(Path(self.config_dir) / "live_round.json")
        except Exception:  # noqa: BLE001 - never blocks a deploy on its own error
            return False

    async def wait_round_gap(self, quiet: float, timeout: float) -> tuple[float, bool]:
        """Before draining, while a Lightning round runs (the owner, Dec 7): wait (up to `timeout`)
        for the next round_gap_s gap in which no page speaks, records or sends (voice_clients;
        waiting for a reply is no hold here, its turn in flight is) and no turn is in flight.
        A live stop in progress (an agent's own opening presented or answered just now,
        live_stop_open; Dec 9) is no gap either.
        The round is read again every second: once it is off, the normal quiet spell of `quiet`
        s applies (wait_quiet). Returns (seconds waited, True if a round gap was taken)."""
        t0 = time.monotonic()
        since = None
        checked, rnd, at_stop = -1.0, True, False
        while time.monotonic() - t0 < timeout:
            now = time.monotonic()
            if now - checked >= 1.0:
                rnd, checked = self.round_on(), now
                at_stop = rnd and self.live_stop_open()  # a live stop in progress is no gap
            if not rnd:
                since = None
                if self.quiet_for() >= quiet and not self.busy_sessions() and not self.conversation_left():
                    return now - t0, False
            elif at_stop or self.voice_clients() or self.busy_sessions():
                since = None
            else:
                since = since or now
                # Since the last voice moment of any page too: a burst between two polls counts.
                if min(now - since, self.voice_quiet_for()) >= self.round_gap_s:
                    return now - t0, True
            await asyncio.sleep(0.25)
        return time.monotonic() - t0, False

    async def drain(self, timeout: float = 30.0, hold: float = 120.0, quiet: float = 0.0,
                    quiet_timeout: float = 0.0, at_cap: str = "defer", gap_timeout: float = 1800.0,
                    commit: str = "", reason: str = "") -> dict:
        """The quiet wait below, shown on every page as "Update now" while it lasts (deploy_waiting;
        commit and reason: what waits, from scripts/deploy.sh). His press releases it
        (release_deploy_wait): the wait ends at once and the finish follows as if the quiet spell had
        come, except under an open recording (talk_clients), which it waits out first. The result
        then says "released": {"by", "after_recording_ms"}."""
        if quiet <= 0:
            return await self._drain(timeout, hold, quiet, quiet_timeout, at_cap, gap_timeout)
        self._deploy_wait_begin(commit, reason, quiet)
        outcome = "error"
        try:
            out = await self._drain(timeout, hold, quiet, quiet_timeout, at_cap, gap_timeout)
            outcome = "deferred" if out.get("deferred") else "released" if out.get("released") else "quiet"
            return out
        finally:
            self._deploy_wait_end(outcome)

    async def _drain(self, timeout: float = 30.0, hold: float = 120.0, quiet: float = 0.0,
                     quiet_timeout: float = 0.0, at_cap: str = "defer", gap_timeout: float = 1800.0) -> dict:
        """Optionally wait for a quiet spell first (no voice activity for `quiet` s, up to
        `quiet_timeout`), then refuse new sends, wait for in-flight turns to finish (up to
        timeout) and tell every subscriber the bridge is restarting. The refusal lapses
        after `hold` seconds in case the restart never comes.

        Never while the owner is recording or a reply is playing. If the quiet spell never
        comes (he is that active): at_cap="defer" (default) gives up and returns
        {"deferred": true}, so the deploy can be retried later and the coordinator told;
        at_cap="gap" waits (up to gap_timeout) for the next gap between his utterances
        and replies, then drains. If he starts again during the drain, it is undone and
        deferred too.

        While a Lightning round runs (round_on) the quiet spell is the round's short gap instead
        (wait_round_gap, the owner, Dec 7), and from then on means speaking, recording or
        sending (voice_clients): a page waiting for a reply holds nothing, its turn in flight does
        (busy_sessions). The result then says "round_gap": true. --now (quiet=0) is unchanged."""
        by_gap = False
        freed = False  # his Update now released the quiet wait (release_deploy_wait)
        q0 = time.monotonic()
        if quiet > 0 and self.round_on():
            got, freed = await self._unless_released(self.wait_round_gap(quiet, quiet_timeout))
            waited_quiet, by_gap = got if got else (time.monotonic() - q0, False)
        elif quiet > 0:
            got, freed = await self._unless_released(self.wait_quiet(quiet, quiet_timeout))
            waited_quiet = got if got is not None else time.monotonic() - q0
        else:
            waited_quiet = 0.0
        if quiet > 0 and not by_gap and not freed and (self.quiet_for() < quiet or self.busy_sessions()
                                                        or self.conversation_left()):
            gap = False
            if at_cap == "gap":
                gap, freed = await self._unless_released(self.wait_gap(gap_timeout))
            if not gap and not freed:
                log.info("drain deferred: still active after %.0fs", waited_quiet)
                return {"deferred": True, "quiet_wait_s": round(waited_quiet, 1),
                        "still_busy": self.busy_sessions(), "still_recording": self.recording_clients(),
                        "ignored_stuck": self.stuck_clients()}
        rel = None
        if freed:
            rel = dict(self._deploy_release or {})
            after = await self._release_after_recording(gap_timeout)
            if after is None:
                log.info("drain deferred: released, but he was still recording after %.0fs", gap_timeout)
                return {"deferred": True, "quiet_wait_s": round(time.monotonic() - q0, 1),
                        "still_busy": self.busy_sessions(), "still_recording": self.talk_clients(),
                        "ignored_stuck": self.stuck_clients(), "released": {"by": rel.get("by")}}
            rel = {"by": rel.get("by"), "after_recording_ms": after}
            waited_quiet = time.monotonic() - q0
        if quiet > 0:
            self._deploy_wait_end("released" if freed else "quiet")
        # After his release only his open recording holds the finish: a reply playing or a wait for
        # one does not (he pressed it himself), nor a relay agent's turn (busy_for_restart); an
        # in-process turn or an untyped relay message still gets its bounded wait.
        rec_now = self.talk_clients if freed else self.voice_clients if by_gap else self.recording_clients
        busy_now = self.busy_for_restart if freed else self.busy_sessions
        until = time.monotonic() + max(hold, timeout + 5)
        self.draining_until = until
        t0 = time.monotonic()
        released = 0
        # Wait for turns in flight and for the owner to finish what he is saying. While a page
        # records (talking, an open hands-free mic, a reply playing) his sends are NOT held:
        # the refusal is lifted at once and put back only when he stops (2026-12-06: a --now
        # deploy held his sends for a minute, "Not sent yet: the Mac is updating", then
        # deferred anyway, because an open hands-free mic counts as recording).
        while (busy_now() or rec_now()) and time.monotonic() - t0 < timeout:
            if rec_now():
                if self.draining_until:
                    self.undrain()
                    released += 1
                    log.info("drain: a page is recording, sends no longer held")
            elif not self.draining_until:
                self.draining_until = until
            await asyncio.sleep(0.25)
        if not rec_now() and not self.draining_until:
            self.draining_until = until
        if rec_now():
            self.undrain()  # he is talking or listening to a reply: never cut that off
            log.info("drain deferred: still recording after %.0fs", time.monotonic() - t0)
            return {"deferred": True, "quiet_wait_s": round(waited_quiet, 1), "waited_s": round(time.monotonic() - t0, 1),
                    "still_busy": self.busy_sessions(), "still_recording": rec_now(),
                    "ignored_stuck": self.stuck_clients(), "released_while_recording": released,
                    **({"released": rel} if rel else {})}
        busy = self.busy_sessions()
        for sid in list(self.subscribers):
            self.broadcast(sid, {"type": "restarting", "turn_in_flight": sid in busy})
        rec = rec_now()
        stuck = self.stuck_clients()
        log.info("drained in %.1fs; still busy: %s; still recording: %s; ignored as stuck: %s",
                 time.monotonic() - t0, busy, rec, stuck)
        return {"waited_s": round(time.monotonic() - t0, 1), "quiet_wait_s": round(waited_quiet, 1),
                "still_busy": busy, "still_recording": rec, "ignored_stuck": stuck,
                "released_while_recording": released, **({"round_gap": True} if by_gap else {}),
                **({"released": rel} if rel else {})}

    def undrain(self) -> None:
        self.draining_until = 0.0

    async def shutdown(self) -> None:
        self._shutting_down = True
        for t in self._resume_tasks.values():
            t.cancel()
        for t in list(self._follow_tasks):
            t.cancel()
        for sid in list(self.subscribers):
            self.broadcast(sid, {"type": "restarting", "turn_in_flight": sid in self.busy_sessions()})
        if self._reaper:
            self._reaper.cancel()
        if getattr(self, "_rename_runner", None):
            self._rename_runner.cancel()
        await asyncio.gather(*(self.detach(sid) for sid in list(self.sessions)),
                             return_exceptions=True)
