"""Answer a terminal prompt, or clear unsent text, from the app (no terminal needed).

A session's tmux pane sometimes asks something only a person can answer: a permission
prompt, a folder-trust prompt, a plan approval, a multi-choice question. Until now the app
could only say "X's terminal is showing a menu". These endpoints let a paired device see
what the pane asks and answer it:

  GET  /api/sessions/{id}/screen       what the pane shows, as plain data (fleet/paneprompt.py)
  POST /api/sessions/{id}/answer       {fingerprint, choice: n} or {fingerprint, key: enter|escape}
  POST /api/sessions/{id}/clear-input  {fingerprint}: clear typed-but-unsent text

Rules, each enforced here and tested (tests/test_paneprompts.py):
- A paired device only (Authorization: Device <token>, devices.py). 401 otherwise.
- Never automatic: nothing in the bridge calls these; only a request from a paired device.
- Never a stale answer: the caller sends the fingerprint of the prompt it showed; the pane is
  read again under the pane lock and the keys go out only if it still shows that prompt.
  Then the pane is read once more to confirm the answer was taken.
- Every prompt is his to answer from the phone (2026-12-09; before, sign-ins, secrets and
  unsure menus said "at the Mac"): view["phone"] says how. A sign-in menu or option ("Change
  login") is answered by his tap. A menu not read for sure is answered with his keys (/keys:
  Up, Down, Enter, Esc, a digit, typed text), never by a guessed tap. A password or code is
  typed in a masked field (/secret). needs_mac and at_mac still mark what an agent never answers.
- Never a guess: an unnumbered menu the parser is not sure of (unsure: a row that may be a
  wrapped label, options off screen, nothing drawn under it yet) is refused by /answer. Arrow keys
  move the highlight; the pane is read again right before Enter, and Enter goes only with the
  highlight on exactly the row and words he tapped (on_option).
- His keys: /keys is a paired device's only (an agent's key is refused), one key per request,
  only while the terminal still shows the prompt he saw.
- Owner only: a gate, a known owner-only screen (menuscreens.py) or a menu with an at_mac
  option is never answered by an agent (owner_only).
- Clear only typed text, only the exact text the user was shown (its fingerprint), with the
  CLI's own line-kill keys (Ctrl+U, Ctrl+K), never while a menu is up.
- Every answer and clear is logged to the fleet approvals log: device, session, prompt
  fingerprint, chosen option label. Never the pane text.
- Rate limited per device.

Sessions on other Macs go through the same ssh tmux the relay uses (remote.RemoteTmux).
"""

from __future__ import annotations

import asyncio
import hmac
import importlib.util
import json
import logging
import os
import re
import shlex
import sys
import time
import unicodedata
from collections import Counter, deque
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, SecretStr

from . import devices
from . import explain as explain_mod
from . import permsummary as summary_mod
from . import panesend as ps
from . import procs as procs_mod
from . import relay as relay_mod
from . import remote as remote_mod
from . import site
from .relay import RelaySession

log = logging.getLogger("fleetvoice.paneprompts")

_SRC = Path(__file__).resolve().parents[3] / "fleet" / "paneprompt.py"
_NAME = "agentoperator_fleet_paneprompt"
pp = sys.modules.get(_NAME)
if pp is None:
    _spec = importlib.util.spec_from_file_location(_NAME, _SRC)
    pp = importlib.util.module_from_spec(_spec)
    sys.modules[_NAME] = pp
    _spec.loader.exec_module(pp)
pp.use_panesend(sys.modules.get("agentoperator_fleet_panesend") or ps)

ACTION_LOG = Path.home() / ".agentoperator" / "fleet" / "approvals.jsonl"
# Agents on this Mac (fleet MCP answer_terminal_prompt) prove they run here by reading this
# file (0600, made by the bridge): "Authorization: Agent <key>". A phone cannot read it, and a
# local process could type into tmux anyway; the key keeps agents on the same guarded path.
AGENT_KEY = Path.home() / ".agentoperator" / "fleet" / "bridge-agent.key"
RATE_MAX, RATE_WINDOW = 12, 60.0   # actions per device per minute
SETTLE_S = 6.0                     # how long a pane gets to show that it took a key
STEP_S = 0.15
MAX_CLEAR_KEYS = 80
MAX_TEXT = 500                     # a typed answer: one line, at most this long


class Refused(Exception):
    def __init__(self, status: int, detail: str, **extra):
        self.status, self.detail, self.extra = status, detail, extra


def _refusal(e: Refused) -> JSONResponse:
    return JSONResponse(status_code=e.status, content={"detail": e.detail, **e.extra})


def log_action(row: dict) -> None:
    """One line in the fleet approvals log. Never pane text, never a token."""
    try:
        ACTION_LOG.parent.mkdir(parents=True, exist_ok=True)
        with ACTION_LOG.open("a") as f:
            f.write(json.dumps({"ts": time.time(), "answered_via": "app", **row}) + "\n")
    except OSError:
        log.warning("could not write %s", ACTION_LOG)


class RateLimit:
    def __init__(self, n: int = RATE_MAX, window: float = RATE_WINDOW, now=time.monotonic):
        self.n, self.window, self.now = n, window, now
        self.hits: dict[str, deque] = {}

    def ok(self, key: str) -> bool:
        q = self.hits.setdefault(key, deque())
        t = self.now()
        while q and t - q[0] > self.window:
            q.popleft()
        if len(q) >= self.n:
            return False
        q.append(t)
        return True


def limiter(request: Request) -> RateLimit:
    rl = getattr(request.app.state, "action_rate", None)
    if rl is None:
        rl = request.app.state.action_rate = RateLimit()
    return rl


def agent_key(create: bool = True) -> str:
    """This Mac's agent key (made on first use, owner-only), or "" if it cannot be had."""
    try:
        k = AGENT_KEY.read_text().strip()
        if k:
            return k
    except OSError:
        pass
    if not create:
        return ""
    import secrets
    k = secrets.token_urlsafe(32)
    try:
        AGENT_KEY.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(AGENT_KEY, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(k + "\n")
    except FileExistsError:
        return agent_key(create=False)
    except OSError:
        return ""
    return k


def _agent(request: Request, by: str | None) -> dict | None:
    """An agent on this Mac: the key from AGENT_KEY and who it is ("agent:<name>")."""
    h = request.headers.get("authorization") or ""
    if h[:6].lower() != "agent ":
        return None
    have = agent_key(create=False)
    if not have or not hmac.compare_digest(h[6:].strip(), have):
        return None
    who = str(by or "").strip()[:80]
    if not who.startswith("agent:") or len(who) < 7:
        raise Refused(400, "say who is asking: by = agent:<your session id or persona>")
    return {"id": who, "name": who, "agent": True}


def gate(request: Request, limited: bool = True, by: str | None = None) -> dict:
    """The paired device (or agent on this Mac) making this request, or Refused (401 unpaired,
    429 too fast)."""
    dev = (devices.require_device(request) if getattr(request.app.state, "devices", None) else None) or _agent(request, by)
    if not dev:
        raise Refused(401, "this device is not paired")
    if limited and not limiter(request).ok(dev["id"]):
        raise Refused(429, "too many actions from this device; wait a minute")
    return dev


# --------------------------------------------------------------------------
# Which pane
# --------------------------------------------------------------------------
class Target:
    def __init__(self, sid: str, tmux, pane: str, name: str | None, machine: str, local: bool):
        self.sid, self.tmux, self.pane, self.name, self.machine, self.local = sid, tmux, pane, name, machine, local


def _row_name(m, sid: str) -> str | None:
    return next((r.get("name") for r in getattr(m, "_last_rows", []) if r.get("session_id") == sid), None)


async def _left_here(m, s: RelaySession) -> bool:
    """A relay on this Mac whose session is no longer here: the fleet moved it to another Mac
    (moved.json; the move keeps its id, so the old relay still holds it), or tmux no longer
    lists its pane. Its pane is then never read: TheCurator, moved to goldmac 2026-12-08,
    sat at the folder trust question there while the old relay's dead pane here read as
    nothing, so the app said "blocked and needs you" with no card."""
    if s.tail_factory is not None or (s.machine or m.machine) != m.machine:
        return False
    rec = m._move_record(s.session_id) if hasattr(m, "_move_record") else {}
    if rec.get("to") and rec["to"] != m.machine:
        return True
    return await relay_mod.pane_state(s.tmux, s.pane) == relay_mod.GONE


async def locate(m, sid: str) -> Target:
    """The tmux pane a session runs in, on this Mac or another."""
    sid = m.resolve(sid)
    s = m.sessions.get(sid)
    if isinstance(s, RelaySession) and s.pane and s.task and not s.task.done() and not await _left_here(m, s):
        return Target(sid, s.tmux, s.pane, _row_name(m, sid) or s.name, s.machine or m.machine,
                      s.tail_factory is None)
    if sid not in m.remote_index and m.hosts_loader():
        await m.remote_rows()
    info = m.remote_index.get(sid)
    if info:
        return Target(sid, remote_mod.RemoteTmux(info["target"]), info["pane"],
                      _row_name(m, sid) or info.get("name"), info["machine"], False)
    try:
        agents = await m.agents_fetcher()
    except Exception:  # noqa: BLE001
        agents = []
    pane = (await m.relay_panes(agents)).get(sid)
    name = _row_name(m, sid) or next((a.get("name") for a in agents if a.get("sessionId") == sid), None)
    if not pane:  # not live: a persona's pane may still be there (a stopped session's shell)
        for p in m.persona_loader():
            if p.get("session_id") == sid and p.get("pane") and await m.tmux.alive(p["pane"]):
                pane, name = p["pane"], name or p.get("name")
    if not pane and m.hosts_loader():
        # Not known anywhere yet: a session that stopped at a question a moment ago on another
        # Mac (its alert came before the next probe of that Mac). Ask the Macs now, once.
        await m.refresh_remote(wait=4.0, force=True)
        await m.remote_rows()
        info = m.remote_index.get(sid)
        if info:
            return Target(sid, remote_mod.RemoteTmux(info["target"]), info["pane"],
                          _row_name(m, sid) or info.get("name"), info["machine"], False)
    if not pane:
        raise Refused(409, "this session is not running in a terminal", code="no_pane")
    return Target(sid, m.tmux, pane, name, m.machine, True)


def _whose(m, sid: str, typed: str) -> str | None:
    """Whose unsent text is in the box: "ours" (exactly a message of his that the bridge
    typed and is still sending; the bridge presses Enter on it itself, so the page asks
    nothing) or "other" (typed at the Mac, by another sender, or ours with more added)."""
    if not typed:
        return None
    for e in m.delivery.pending(sid):
        text = " ".join((e.get("text") or "").split())
        if e.get("typed_at") and text and ps.is_exactly(typed, text):
            return "ours"
    return "other"


_WIDTHS: dict = {}   # (machine, pane) -> (when, its width)
WIDTH_TTL_S = 60.0


async def pane_width(t: Target) -> int:
    """The pane's width in cells (tmux #{pane_width}), kept a minute; 0 when unknown. Read only
    to tell a wrapped menu label from the next option (paneprompt._wrapped)."""
    key = (t.machine, t.pane)
    hit = _WIDTHS.get(key)
    if hit and time.monotonic() - hit[0] < WIDTH_TTL_S:
        return hit[1]
    run = getattr(t.tmux, "_run", None)
    if run is None:
        return 0
    try:
        rc, out = await run("display-message", "-p", "-t", t.pane, "#{pane_width}")
    except Exception:  # noqa: BLE001 - unknown width: the parser falls back to the screen
        return 0
    w = int(out.strip()) if rc == 0 and out.strip().isdigit() else 0
    _WIDTHS[key] = (time.monotonic(), w)
    if len(_WIDTHS) > 200:
        _WIDTHS.pop(next(iter(_WIDTHS)))
    return w


async def read_screen(m, t: Target) -> dict:
    screen = await t.tmux.capture(t.pane)
    v = pp.read(screen, pane_width=await pane_width(t) if pp.MARK in (screen or "") else 0)
    scrub(t, v)  # a password he typed here lately, if the terminal shows it, is masked first
    unsure = v.get("unsure") or ""
    choice = v["kind"] == "choice" and bool(v["options"])
    asks = v["state"] == "none"
    secret_text = bool(v["secret"]) and not choice
    # needs_mac / mac_why keep their meaning for agents (fleet MCP): a password, a sign-in or a
    # menu not read for sure is never answered by an agent. The owner answers every one of them from
    # the phone (2026-12-09,
    # phone says how. choice: tap an option (sign-in
    # menus and their sign-in options too); keys: the screen's own lines and Up, Down, Enter, Esc,
    # a digit or typed text (a menu not read for sure, a screen with no options); "" when nothing
    # can be sent from the phone yet (a password or code: see /secret).
    v.update(session_id=t.sid, name=proper_name(m, t), machine=t.machine,
             whose=_whose(m, t.sid, v["typed"]),
             needs_mac=bool(v["secret"] or unsure),
             mac_why="secret" if v["secret"] else (f"unsure_{unsure}" if unsure else ""),
             mac_say=(v.get("mac_say") if v["secret"] else pp.screens.mac_say(f"unsure_{unsure}") if unsure else "") or "",
             can_answer=choice and not unsure,
             can_keys=asks,
             can_cancel=v["state"] == "none" and bool(v.get("cancel")) and not secret_text and not unsure,
             can_clear=v["state"] == "typed", at=int(time.time() * 1000))
    v["phone"] = ("" if not asks else "secret" if secret_text else "choice" if v["can_answer"] else "keys")
    v["esc_exits"] = esc_exits(v)
    # A sign-in link the terminal shows (Claude Code's /login: "Use the url below to sign in"), so
    # he can open it on the phone and paste the code it gives back into the password field.
    v["links"] = links(screen) if secret_text else []
    # The same prompt while the screen around it moves on (a text prompt's fingerprint is its
    # last 12 lines): the card keeps it closed, announced once, and his typing in it, by this.
    v["prompt_key"] = prompt_key(v)
    return v


def prompt_key(v: dict) -> str:
    """The same prompt while the screen around it moves on: a menu's fingerprint; for a text prompt
    (a password or code) its own last line, where its fingerprint is its last 12 lines. Closed
    cards (needsyou.js), the announcement (app.js) and menuwatch all key on this."""
    if v.get("kind") == "choice" or v.get("state") != "none":
        return v.get("fingerprint") or ""
    return pp.fingerprint("ask", next((x for x in reversed(v.get("lines") or []) if x.strip()), ""))


_OSC8 = re.compile(r"\x1b\]8;[^;\x07\x1b]*;(https://[^\x07\x1b\s]{8,2000})(?:\x07|\x1b\\)")


def links(screen: str) -> list[str]:
    """The https links the pane draws as terminal hyperlinks (OSC 8), at most 2, in order."""
    out: list[str] = []
    for mo in _OSC8.finditer(screen or ""):
        if mo.group(1) not in out:
            out.append(mo.group(1))
    return out[:2]


def _bad_name(name) -> bool:
    """A session title that is no name: the first prompt it was given ("[fleet] You have 1 unread
    fleet inbox message; ..."), a bracketed tag, or nothing."""
    s = str(name or "").strip()
    return not s or s.startswith("[") or len(s) > 60


def _hidden_row(m, sid: str) -> bool:
    """The session is one of the fleet's hidden agents (the operator's support agent)."""
    return any(r.get("session_id") == sid and r.get("hidden_agent") for r in getattr(m, "_last_rows", []) or [])


def _operator_caller(m, who: str) -> bool:
    """The agent asking ("agent:<persona or session id>") is the operator. As with every agent-key
    call, the name is the caller's own word; the key proves only that it is an agent on this Mac."""
    from .wake import _is_operator
    ref = str(who or "").removeprefix("agent:").strip()
    if not ref:
        return False
    if ref.casefold() == "operator":
        return True
    return any(r.get("session_id") == ref and _is_operator(r) for r in getattr(m, "_last_rows", []) or [])


def proper_name(m, t: Target) -> str:
    """The agent's proper name for the card: its name, else its persona's, else "An agent".
    Never a title that begins "[fleet]" (the owner, 2026-12-09: the card was titled
    """
    if not _bad_name(t.name):
        return str(t.name).strip()
    row = next((r for r in getattr(m, "_last_rows", []) if r.get("session_id") == t.sid), {}) or {}
    for cand in (row.get("persona"), row.get("name")):
        if not _bad_name(cand):
            return str(cand).strip()
    try:
        for p in m.persona_loader() or []:
            if p.get("session_id") == t.sid and not _bad_name(p.get("name")):
                return str(p["name"]).strip()
    except Exception:  # noqa: BLE001 - no personas file: the plain fallback
        pass
    return "An agent"


PLAIN_MENU_SETTING = "menuCardPlain"


def plain_menu_on(m) -> bool:
    """The plain menu card (setting menuCardPlain, global, off by default until the owner approves
    the look): a menu card shows the screen's own title and lines as text, not the monospace dump."""
    try:
        from .settings import SettingsStore
        return SettingsStore(Path(m.config_dir) / "settings.json").value(PLAIN_MENU_SETTING) is True
    except Exception:  # noqa: BLE001 - no settings: the default (off)
        return False


async def _lock(t: Target):
    if not t.local:
        return None
    lock = await asyncio.to_thread(ps.lock_acquire, t.pane, 5.0, relay_mod.PANE_LOCK_DIR)
    if lock is None:
        raise Refused(409, "a message is being typed into this terminal; try again in a moment", code="typing")
    return lock


async def _settle(m, t: Target, done, timeout: float = SETTLE_S) -> dict:
    """Read the pane until done(view) is true or the time is up; the last view."""
    deadline = time.monotonic() + timeout
    v = await read_screen(m, t)
    while not done(v) and time.monotonic() < deadline:
        await asyncio.sleep(STEP_S)
        v = await read_screen(m, t)
    return v


# --------------------------------------------------------------------------
# The actions
# --------------------------------------------------------------------------
def said(before: list[str], after: dict | None) -> str | None:
    """What the terminal printed in answer, if anything: the newest "⎿ ..." line that was not
    on screen before (e.g. "Set model to Opus 5.5 for this session only")."""
    if not after:
        return None
    seen = Counter(x.strip() for x in before)
    new = []
    for ln in after.get("lines") or []:
        s = ln.strip()
        if seen[s] > 0:
            seen[s] -= 1
        elif s.startswith("⎿"):
            new.append(s.lstrip("⎿").strip())
    return (new[-1][:200] or None) if new else None


def clean_text(text) -> str:
    """A typed answer as one plain line, or Refused."""
    s = " ".join(str(text or "").split())
    if not s or len(s) > MAX_TEXT or any(unicodedata.category(c).startswith("C") for c in s):
        raise Refused(400, f"an answer is one line of plain text, 1 to {MAX_TEXT} characters")
    return s


async def answer(m, t: Target, fingerprint: str, choice: int | None, key: str | None,
                 text: str | None = None, agent: bool = False, stand_in: bool = False) -> dict:
    """Send the keys that pick `choice` (or one plain key, or `text` typed into the menu's
    free-text option) if the pane still shows the prompt with this fingerprint.
    stand_in: the agent is the operator at its hidden support agent's terminal (nobody else
    sees it): it may answer a permission, trust or plan question there, but never Claude's
    one-time bypass warning, a password or sign-in, or a menu not read for sure.
    {taken, label, key, said, screen}."""
    if (choice is None) == (key is None):
        raise Refused(400, "send a choice or a key, not both")
    if key is not None and key not in ("enter", "escape"):
        raise Refused(400, "key must be enter or escape")
    if text is not None:
        if choice is None:
            raise Refused(400, "text goes with the choice that takes text")
        text = clean_text(text)
    lock = await _lock(t)
    try:
        v = await read_screen(m, t)
        if not fingerprint or v["fingerprint"] != fingerprint:
            raise Refused(409, "the terminal no longer shows that prompt", code="changed", screen=v)
        if agent and (v["secret"] or v.get("unsure")):
            raise Refused(403, f"only {site.owner_name()} answers this one (a password, a sign-in, or a menu not read for sure)",
                          code="needs_mac", screen=v)
        if v.get("unsure"):
            # Never a guess at which row a tap means: he answers it with the keys (/keys).
            raise Refused(403, "this menu could not be read for sure: answer it with the keys", code="needs_keys", screen=v)
        if v["secret"] and v["kind"] != "choice":
            # A password or code is typed, never picked (/secret).
            raise Refused(403, "this asks for a password or code", code="needs_secret", screen=v)
        if stand_in and (v.get("about") or {}).get("kind") == "bypass_mode":
            # Claude's one-time bypass warning is the person's own yes, even at the hidden agent.
            raise Refused(403, f"only {site.owner_name()} accepts Claude's bypass warning", code="human_only", screen=v)
        if agent and (((v.get("gate") or v.get("owner_only")) and not stand_in) or v["state"] == "typed"):
            # A permission, trust or plan gate, or his own unsent text: his call, never an agent's.
            raise Refused(403, f"only {site.owner_name()} answers this one (a permission, trust or plan prompt, or his own text)",
                          code="human_only", screen=v)
        before = v["lines"]
        out = await (_type_answer(m, t, v, choice, text, agent) if text is not None else _answer(m, t, v, choice, key, agent))
        out["screen_id"] = v.get("screen_id")
        if out["taken"]:
            out["screen"] = await _steady(m, t, out["screen"])
        out["said"] = said(before, out.get("screen")) if out["taken"] else None
        return out
    finally:
        ps.lock_release(lock)


async def _steady(m, t: Target, v: dict, timeout: float = 2.0) -> dict:
    """The screen once it stops changing (two reads alike), so the card shows the next prompt
    and the terminal's answer line, not a frame caught mid-redraw (seen live: a stale line)."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        await asyncio.sleep(STEP_S)
        nxt = await read_screen(m, t)
        if nxt["fingerprint"] == v["fingerprint"] and nxt["lines"] == v["lines"]:
            return nxt
        v = nxt
    return v


async def _answer(m, t: Target, v: dict, choice: int | None, key: str | None, agent: bool = False) -> dict:
    fp = v["fingerprint"]
    same = lambda x: x["fingerprint"] == fp  # noqa: E731
    if key is not None:
        if v["state"] == "empty" or v["state"] == "unknown":
            raise Refused(409, "there is nothing to answer", code="changed", screen=v)
        if key == "escape" and v["state"] != "none":
            raise Refused(409, "Escape is only for a menu or a question", code="changed", screen=v)
        await t.tmux.send_key(t.pane, "Enter" if key == "enter" else "Escape")
        after = await _settle(m, t, lambda x: not same(x))
        return {"taken": not same(after), "label": None, "key": key, "screen": after}
    if v["kind"] != "choice":
        raise Refused(409, "the terminal is not showing options", code="changed", screen=v)
    opt = pp.option_for(v, choice)
    if opt is None:
        raise Refused(400, "no such option", screen=v)
    if opt.get("at_mac") and agent:
        # A sign-in option: the owner's tap only (since 2026-12-09 he picks it from the phone too).
        raise Refused(403, f"only {site.owner_name()} picks this option (it signs in)", code="needs_mac", screen=v)
    if opt.get("free_text"):
        raise Refused(400, "this option takes text: send it with the answer", code="needs_text", screen=v)
    if opt.get("toggle"):
        # A switch ("Also scan shell history  on") is set with Space, not picked: Enter on it is no
        # answer the card offers (Dec 9, "Teach auto mode": the card shows it as a switch).
        raise Refused(400, "this row is a switch, not an answer", code="toggle", screen=v)
    label = opt["label"]
    for _ in range(len(v["options"]) + 3):
        k = pp.first_key(v, opt)
        at = pp.selected_index(v)
        if k == "Enter":
            # Read the pane once more right before Enter: Enter goes only with the highlight on
            # exactly the option he tapped (its row and its words) on the same prompt (2026-12-07).
            v = await read_screen(m, t)
            if not on_option(v, fp, opt):
                return {"taken": False, "label": label, "key": None, "screen": v}
        await t.tmux.send_key(t.pane, k)
        after = await _settle(m, t, lambda x: not same(x) or (k != "Enter" and pp.selected_index(x) != at))
        if not same(after):
            # A digit or Enter that changed the screen picked the option. An arrow never picks:
            # the screen changed under it (answered at the Mac, a redraw), so nothing was chosen.
            return {"taken": k not in ("Up", "Down"), "label": label, "key": k, "screen": after}
        v = after
        if k.isdigit():
            # The digit only moved the highlight (some menus): Enter confirms it, but
            # only with the highlight seen on the chosen option.
            if not on_option(v, fp, opt):
                return {"taken": False, "label": label, "key": k, "screen": v}
            await t.tmux.send_key(t.pane, "Enter")
            after = await _settle(m, t, lambda x: not same(x))
            return {"taken": not same(after), "label": label, "key": k, "screen": after}
        if k == "Enter" or pp.selected_index(v) == at:
            return {"taken": False, "label": label, "key": k, "screen": v}  # the key did nothing
    return {"taken": False, "label": label, "key": None, "screen": v}


def on_option(v: dict, fp: str, opt: dict) -> bool:
    """Is the highlight on exactly `opt` (same row, same words) of the prompt with fingerprint fp?"""
    if v.get("fingerprint") != fp or v.get("kind") != "choice":
        return False
    cur = next((o for o in v.get("options") or [] if o.get("selected")), None)
    return bool(cur and cur["index"] == opt["index"]
                and " ".join(str(cur["label"]).split()) == " ".join(str(opt["label"]).split()))


async def _type_answer(m, t: Target, v: dict, choice: int, text: str, agent: bool = False) -> dict:
    """The free-text option ("Type something."): highlight it (its digit, or arrows), see it
    highlighted, type the text, see the text in its row, then Enter, and see the menu go.
    Live on 2.1.322: the digit only highlights the field; typed text replaces the label."""
    if v["kind"] != "choice":
        raise Refused(409, "the terminal is not showing options", code="changed", screen=v)
    opt = pp.option_for(v, choice)
    if opt is None:
        raise Refused(400, "no such option", screen=v)
    if not opt.get("free_text"):
        raise Refused(400, "this option does not take text", code="no_text", screen=v)
    if opt.get("at_mac") and agent:
        raise Refused(403, f"only {site.owner_name()} picks this option (it signs in)", code="needs_mac", screen=v)
    fp, idx, label = v["fingerprint"], opt["index"], opt["label"]
    question = v["question"]
    here = lambda x: x["kind"] == "choice" and x["question"] == question  # noqa: E731
    for _ in range(len(v["options"]) + 2):
        if pp.selected_index(v) == idx:
            break
        k = str(opt["n"]) if v.get("numbered") and opt["n"] is not None and 1 <= opt["n"] <= 9 else (
            "Down" if idx > (pp.selected_index(v) or 0) else "Up")
        at = pp.selected_index(v)
        await t.tmux.send_key(t.pane, k)
        v = await _settle(m, t, lambda x: x["fingerprint"] != fp or pp.selected_index(x) != at)
        if v["fingerprint"] != fp:
            return {"taken": False, "label": label, "key": k, "screen": v}  # something else answered it
        if pp.selected_index(v) == at:
            return {"taken": False, "label": label, "key": k, "screen": v}
    if pp.selected_index(v) != idx:
        return {"taken": False, "label": label, "key": None, "screen": v}
    await t.tmux.send_text(t.pane, text)
    want = " ".join(text.split())[:24]
    shown = lambda x: here(x) and any(  # noqa: E731
        o["index"] == idx and " ".join(o["label"].split()).startswith(want) for o in x["options"])
    v = await _settle(m, t, lambda x: shown(x) or not here(x))
    if not shown(v):
        return {"taken": False, "label": label, "key": "text", "screen": v}
    typed_fp = v["fingerprint"]
    await t.tmux.send_key(t.pane, "Enter")
    after = await _settle(m, t, lambda x: x["fingerprint"] != typed_fp)
    return {"taken": after["fingerprint"] != typed_fp, "label": text, "key": "text", "screen": after}

# His keys (2026-12-09): any prompt the reader finds, he can always act on from the phone, also
# one it could not read for sure. One key at a time, each only while the terminal still shows the
# prompt he saw (its fingerprint, or its prompt_key while the screen around it moves on).
KEYS = {"up": "Up", "down": "Down", "enter": "Enter", "escape": "Escape", "tab": "Tab",
        **{str(d): str(d) for d in range(10)}}
MAX_KEY_TEXT = 200


async def _type_literal(t: Target, text: str) -> None:
    """Text as keystrokes (send-keys -l), as if typed: a menu takes a typed digit or word, where
    a paste may be ignored. Never for a password (see /secret)."""
    fn = getattr(t.tmux, "send_literal", None)
    if fn is not None:
        return await fn(t.pane, text)
    rc, _ = await t.tmux._run("send-keys", "-t", t.pane, "-l", "--", text)
    if rc != 0:
        raise RuntimeError(f"tmux send-keys to {t.pane} failed")


_ESC_EXIT = re.compile(r"\besc(?:ape)?\s+to\s+exit\b", re.I)
_EXIT_OPT = re.compile(r"^exit\b", re.I)


def esc_exits(v: dict) -> bool:
    """Does Esc quit the agent on this screen? Its footer says "Esc to exit" (the account menu:
    Esc there means Exit Claude Code), or no footer is drawn yet and an option is "Exit ...", the
    same menu half drawn (review fix, 2026-12-09). Then Esc is no plain key on his pad, and /keys
    presses it only with confirm."""
    if v.get("kind") != "choice" or v.get("state") != "none":
        return False
    footer = str(v.get("footer") or "")
    if footer:
        return bool(_ESC_EXIT.search(footer))
    return any(_EXIT_OPT.match(str(o.get("label") or "").strip()) for o in v.get("options") or [])


def _same_prompt(v: dict, fingerprint: str) -> bool:
    return bool(fingerprint) and fingerprint in (v.get("fingerprint"), v.get("prompt_key"))


async def press(m, t: Target, fingerprint: str, key: str | None, text: str | None, confirm: bool = False) -> dict:
    """One key (KEYS) or typed text without Enter into the prompt he saw. {sent, key, said, screen}.
    A bare Esc where Esc quits the agent (esc_exits) goes only with confirm."""
    if (key is None) == (text is None):
        raise Refused(400, "send a key or text, not both")
    if key is not None and key not in KEYS:
        raise Refused(400, "key must be up, down, enter, escape, tab or a digit")
    if text is not None:
        text = clean_text(text)
        if len(text) > MAX_KEY_TEXT:
            raise Refused(400, f"at most {MAX_KEY_TEXT} characters at a time")
    lock = await _lock(t)
    try:
        v = await read_screen(m, t)
        if v["state"] != "none":
            raise Refused(409, "the terminal is not asking anything now", code="changed", screen=v)
        if not _same_prompt(v, fingerprint):
            raise Refused(409, "the terminal no longer shows that prompt", code="changed", screen=v)
        if text is not None and v["secret"] and v["kind"] != "choice":
            raise Refused(403, "a password or code is never typed in the clear here", code="needs_secret", screen=v)
        if key == "escape" and v.get("esc_exits") and not confirm:
            raise Refused(409, "Esc on this screen exits this agent; send confirm to press it", code="esc_exits", screen=v)
        if key is not None:
            await t.tmux.send_key(t.pane, KEYS[key])
        else:
            await _type_literal(t, text)
        fp0, at0 = v["fingerprint"], pp.selected_index(v)
        after = await _settle(m, t, lambda x: x["fingerprint"] != fp0 or pp.selected_index(x) != at0, 1.5)
        after = await _steady(m, t, after)
        return {"sent": True, "key": key or "text", "said": said(v["lines"], after), "screen": after,
                "screen_id": v.get("screen_id")}
    finally:
        ps.lock_release(lock)


# --------------------------------------------------------------------------
# A password or code, typed on the phone (2026-12-09, step two)
# --------------------------------------------------------------------------
# The value goes from the request straight into the pane:
# into tmux through stdin (never an argument, so never in a process list or an ssh command line),
# pasted, the buffer deleted, then Enter. It is never logged, stored, put in an event or the
# approvals log, never sent to an agent or a model. A terminal that echoes what is typed would show
# it on screen: every later read of that pane, for SCRUB_S, has it masked (scrub), so it never
# reaches a card, an agent's terminal_prompt or the explain helper. Only a salted hash is kept
# for that, in memory.
MAX_SECRET = 1024
SCRUB_S = 600.0
_SCRUB: dict = {}  # (machine, pane) -> [(until, salt, digest, length)]


class Secretless(Exception):
    """A failure whose message never holds the value."""


def _secret_ok(value: str) -> bool:
    return 0 < len(value) <= MAX_SECRET and not any(unicodedata.category(c).startswith("C") for c in value)


def _hash(salt: bytes, s: str) -> bytes:
    import hashlib
    return hashlib.sha256(salt + s.encode("utf-8", "surrogatepass")).digest()


def remember_scrub(t: Target, value: str, now: float | None = None) -> None:
    import secrets as _s
    now = time.time() if now is None else now
    salt = _s.token_bytes(16)
    key = (t.machine, t.pane)
    keep = [x for x in _SCRUB.get(key, []) if x[0] > now][-4:]
    keep.append((now + SCRUB_S, salt, _hash(salt, value), len(value)))
    _SCRUB[key] = keep


def _mask(s: str, marks: list, hit: set | None = None) -> str:
    """s with every place a mark's value shows replaced by bullets; `hit` collects the marks found."""
    if not isinstance(s, str) or not s:
        return s
    for j, (_, salt, digest, n) in enumerate(marks):
        if n > len(s) or n < 1:
            continue
        i = 0
        while i <= len(s) - n:
            if _hash(salt, s[i:i + n]) == digest:
                s = s[:i] + "•" * n + s[i + n:]
                i += n
                if hit is not None:
                    hit.add(j)
            else:
                i += 1
    return s


def scrub(t: Target, v: dict, now: float | None = None) -> dict:
    """Mask a secret typed into this pane lately wherever the screen read shows it. A mark lasts
    SCRUB_S after the last read that still found its value on screen (review fix, 2026-12-09:
    before, 10 minutes from the paste, so an echo still on screen after that came back). Where
    anything was masked, the fingerprint is made again from the masked read: the one paneprompt
    made from the raw screen was a hash of text that held the value."""
    now = time.time() if now is None else now
    key = (t.machine, t.pane)
    marks = [x for x in _SCRUB.get(key, []) if x[0] > now]
    if not marks:
        _SCRUB.pop(key, None)
        return v
    hit: set = set()
    for k in ("typed", "question", "title", "ask", "footer", "mac_say"):
        if isinstance(v.get(k), str):
            v[k] = _mask(v[k], marks, hit)
    for k in ("lines", "context", "body"):
        if isinstance(v.get(k), list):
            v[k] = [_mask(x, marks, hit) for x in v[k]]
    for o in v.get("options") or []:
        for k in ("label", "detail", "mac_say"):
            if isinstance(o.get(k), str):
                o[k] = _mask(o[k], marks, hit)
    if isinstance(v.get("about"), dict):
        v["about"] = {k: _mask(x, marks, hit) if isinstance(x, str) else x for k, x in v["about"].items()}
    # Still on screen: it stays masked for SCRUB_S more.
    _SCRUB[key] = [(now + SCRUB_S, *x[1:]) if j in hit else x for j, x in enumerate(marks)]
    if hit:
        v["fingerprint"] = _masked_fingerprint(v)
    return v


def _masked_fingerprint(v: dict) -> str:
    """paneprompt's fingerprint recipe, over the masked read."""
    if v.get("state") == "typed":
        return pp.fingerprint("typed", v.get("typed") or "")
    if v.get("kind") == "choice":
        return pp.fingerprint("choice", *(v.get("context") or []),
                              *(f"{o.get('n')}|{o.get('label')}" for o in v.get("options") or []))
    return pp.fingerprint("text", *(v.get("lines") or [])[-12:])


async def _paste_secret(t: Target, value: str) -> None:
    """The value into the pane through tmux's stdin, as one paste; the buffer is deleted after."""
    fn = getattr(t.tmux, "send_secret", None)
    if fn is not None:
        return await fn(t.pane, value)
    import uuid
    buf = f"ao-s-{uuid.uuid4().hex[:12]}"
    data = value.encode("utf-8")
    target = getattr(t.tmux, "target", None)
    if target and isinstance(t.tmux, remote_mod.RemoteTmux):
        script = (f"tmux load-buffer -b {buf} - && tmux paste-buffer -p -d -b {buf} -t {shlex.quote(t.pane)}"
                  f" || {{ tmux delete-buffer -b {buf} 2>/dev/null; exit 1; }}")
        argv = remote_mod.ssh_argv(target, script, remote_mod.remote_deadline(10))
    else:
        argv = None
    pasted = False  # paste-buffer -d deleted the buffer; until then it may hold the value
    try:
        if argv is not None:
            p = await asyncio.create_subprocess_exec(*argv, stdin=asyncio.subprocess.PIPE,
                                                     stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
            await procs_mod.communicate(p, 10, data)
            if p.returncode != 0:
                raise Secretless("the other Mac's terminal did not take it")
            pasted = True
            return
        p = await asyncio.create_subprocess_exec(t.tmux.bin, "load-buffer", "-b", buf, "-", stdin=asyncio.subprocess.PIPE,
                                                 stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
        await procs_mod.communicate(p, 5, data)
        if p.returncode != 0:
            raise Secretless("the terminal did not take it")
        rc, _ = await t.tmux._run("paste-buffer", "-p", "-d", "-b", buf, "-t", t.pane)
        if rc != 0:
            raise Secretless("the terminal did not take it")
        pasted = True
    except asyncio.TimeoutError:
        raise Secretless("the terminal did not answer in time") from None
    except OSError:
        raise Secretless("the terminal could not be reached") from None
    finally:
        del data
        if not pasted:
            # Always, also after a timeout or a cancel part way (review fix, 2026-12-09): the named
            # buffer may hold the value. Deleting one that is not there is harmless.
            await _drop_buffer(t, buf)


async def _drop_buffer(t: Target, buf: str) -> None:
    """Delete tmux buffer `buf` (this Mac's tmux, or the other Mac's over ssh); never raises."""
    try:
        await asyncio.shield(t.tmux._run("delete-buffer", "-b", buf))
    except BaseException:  # noqa: BLE001 - best effort; a cancel of the caller still goes on
        log.warning("could not delete a password buffer on %s", t.machine)


async def send_secret(m, t: Target, fingerprint: str, value: str) -> dict:
    """Type a password or code into the prompt he saw, then Enter. {taken, screen}."""
    if not _secret_ok(value):
        raise Refused(400, f"a password or code is 1 to {MAX_SECRET} characters, one line")
    lock = await _lock(t)
    try:
        v = await read_screen(m, t)
        if v["state"] != "none" or not _same_prompt(v, fingerprint):
            raise Refused(409, "the terminal no longer shows that prompt", code="changed", screen=v)
        if v.get("phone") != "secret":
            raise Refused(409, "the terminal is not asking for a password or code", code="changed", screen=v)
        remember_scrub(t, value)  # before it can reach the screen
        await _paste_secret(t, value)
        # Read the pane again before Enter (review fix, 2026-12-09): Enter goes only if the pane
        # still asks for that password or code. If the prompt went meanwhile and Claude's own input
        # box took the paste, Enter would send it to the model: the box is cleared instead.
        await asyncio.sleep(STEP_S)
        pasted = await _steady(m, t, await read_screen(m, t), timeout=1.0)
        if not still_asking(pasted, v):
            if pasted["state"] == "typed":
                pasted = await _kill_typed(m, t, pasted)
            return {"taken": False, "sent": False, "detail": "not sent: the terminal was no longer asking for it",
                    "cleared": pasted["state"] != "typed", "screen": pasted}
        await t.tmux.send_key(t.pane, "Enter")
        key0 = pasted["prompt_key"]
        after = await _settle(m, t, lambda x: x.get("prompt_key") != key0 or x["state"] != "none")
        after = await _steady(m, t, after)
        return {"taken": after.get("prompt_key") != key0 or after["state"] != "none", "sent": True, "screen": after}
    finally:
        ps.lock_release(lock)


def still_asking(now: dict, before: dict) -> bool:
    """After the paste: the pane still shows the password or code prompt it showed before (its own
    ask line, maybe with the masked value echoed after it), and Claude's input box holds nothing."""
    if now.get("state") != "none" or now.get("kind") == "choice":
        return False
    if now.get("phone") == "secret" and now.get("prompt_key") == before.get("prompt_key"):
        return True
    ask = str(before.get("ask") or "").strip()
    last = next((x.strip() for x in reversed(now.get("lines") or []) if x.strip()), "")
    return bool(ask) and last.startswith(ask) and set(last[len(ask):].strip()) <= {"•", "*"}


async def _kill_typed(m, t: Target, v: dict) -> dict:
    """Clear the text in Claude's input box with the CLI's own line-kill keys (Ctrl+U, then
    Ctrl+K for text after the cursor); stops on an empty box, a menu, or keys that do nothing."""
    key, stalls = "C-u", 0
    for _ in range(MAX_CLEAR_KEYS):
        before = v["typed"]
        await t.tmux.send_key(t.pane, key)
        v = await _settle(m, t, lambda x: x["state"] != "typed" or x["typed"] != before, 1.0)
        if v["state"] != "typed":
            break  # empty: done. A menu appeared: stop, never press keys into it.
        if v["typed"] == before:
            stalls += 1
            if stalls >= 3:
                break
            key = "C-k" if key == "C-u" else "C-u"  # text after the cursor: kill to line end
        else:
            stalls, key = 0, "C-u"
    return v


async def clear_input(m, t: Target, fingerprint: str) -> dict:
    """Clear the unsent text the user was shown. {cleared, chars, screen}."""
    lock = await _lock(t)
    try:
        v = await read_screen(m, t)
        if v["state"] != "typed":
            raise Refused(409, "there is no unsent text to clear", code="changed", screen=v)
        if not fingerprint or v["fingerprint"] != fingerprint:
            raise Refused(409, "the text in the terminal changed", code="changed", screen=v)
        chars = len(v["typed"])
        v = await _kill_typed(m, t, v)
        return {"cleared": v["state"] == "empty", "chars": chars, "screen": v}
    finally:
        ps.lock_release(lock)


# --------------------------------------------------------------------------
# The phone notification's Allow and Deny (2026-12-01)
# --------------------------------------------------------------------------
# The iPhone shell (PhoneAlerts.swift) reads /screen for a prompt alert and, when this says
# so, posts its own notification with two buttons. Each button is one real option of the
# prompt, answered through /answer with the fingerprint, exactly as the card does. Only a
# plain permission prompt gets buttons: one option that is just "Yes" and one that starts
# with "No". Anything else ("always allow", plan and trust prompts, a menu that could not be
# read, options off screen, a secret) is left to the card in the app.
NOTICE_KINDS = {"command", "edit", "create", "write", "read", "fetch", "search", "tool"}
_ALLOW = re.compile(r"^yes[.!]?$", re.I)
_DENY = re.compile(r"^no\b", re.I)
NOTICE_DETAIL = 200
NOTICE_BODY = 600


def _short(text: str, n: int) -> str:
    s = " ".join(str(text or "").split())
    return s if len(s) <= n else s[:n - 3].rstrip() + "..."


def _choice(v: dict, o: dict) -> int:
    """The card's choice number for an option (needsyou.js): its digit, else its place."""
    return o["n"] if v.get("numbered") and o.get("n") is not None else o["index"] + 1


def notice(v: dict, here: str = "") -> dict | None:
    """{title, body, allow, deny, fingerprint} for the phone's own notification, or None.
    `here`: this bridge's Mac (another Mac is named in the title)."""
    about = v.get("about") or {}
    if (v.get("kind") != "choice" or not v.get("can_answer") or v.get("secret") or not v.get("gate")
            or v.get("unclear") or v.get("hidden") or about.get("kind") not in NOTICE_KINDS
            or not about.get("what") or not v.get("fingerprint")):
        return None
    opts = [o for o in v.get("options") or [] if not o.get("free_text")]
    allow = [o for o in opts if _ALLOW.match(" ".join(str(o.get("label") or "").split()))]
    deny = [o for o in opts if _DENY.match(str(o.get("label") or "").strip())]
    if len(allow) != 1 or len(deny) != 1:
        return None
    name = v.get("name") or str(v.get("session_id") or "")[:8] or "An agent"
    machine = v.get("machine") or ""
    who = name if not machine or machine == here else f"{name} on {machine}"
    what = about["what"]
    lines = [what[:1].upper() + what[1:]]
    detail = _short(about.get("command") or about.get("target") or "", NOTICE_DETAIL)
    if detail and detail not in what:
        lines.append(detail)
    if about.get("hint"):
        lines.append(_short(about["hint"], 160))
    return {"title": f"{who} needs your permission", "body": "\n".join(lines)[:NOTICE_BODY],
            "allow": _choice(v, allow[0]), "deny": _choice(v, deny[0]),
            "allow_label": allow[0]["label"], "deny_label": deny[0]["label"],
            "fingerprint": v["fingerprint"]}


# --------------------------------------------------------------------------
# Routes
# --------------------------------------------------------------------------
router = APIRouter()


class AnswerReq(BaseModel):
    fingerprint: str
    choice: int | None = None
    key: str | None = None
    text: str | None = None  # for the menu's free-text option ("Type something.")
    by: str | None = None    # an agent: "agent:<session id or persona>"
    via: str | None = None   # "notification": a button on the phone's notification (logged only)


class KeysReq(BaseModel):
    fingerprint: str
    key: str | None = None   # up | down | enter | escape | tab | 0-9
    text: str | None = None  # typed as keystrokes, no Enter
    confirm: bool = False    # Esc where Esc exits this agent (esc_exits): only with this set


class SecretReq(BaseModel):
    fingerprint: str
    secret: SecretStr  # never in a repr, a log line or an error


class ClearReq(BaseModel):
    fingerprint: str


def _mgr(request: Request):
    return request.app.state.mgr


def _notify(m, sid: str, what: str) -> None:
    if what == "answered":  # his answer: the next prompt there is new (menuwatch.py, Dec 15)
        mw = getattr(m, "__dict__", {}).get("menu_watch")
        if mw is not None:
            mw.answered(sid)
    m.broadcast(sid, {"type": "pane_prompt", "session_id": sid, "event": what})


@router.get("/api/sessions/{sid}/screen")
async def screen(sid: str, request: Request, by: str | None = None):
    """What the session's terminal is asking, as plain data (never ANSI)."""
    try:
        dev = gate(request, limited=False, by=by)
        m = _mgr(request)
        t = await locate(m, sid)
        v = await read_screen(m, t)
        v["notice"] = notice(v, m.machine)
        v["plain_menu"] = plain_menu_on(m)
    except Refused as e:
        return _refusal(e)
    if not dev.get("agent"):
        # A plain-words explanation by a fresh helper (explain.py): started for a device's
        # look only, never waited for; "pending" now, filled in on a later read. It takes the
        # summary's transcript read (the matching tool call), so a prompt whose header a long
        # command pushed off the pane is explained too (the owner, 2026-12-10).
        st = request.app.state
        try:
            v["explain"] = explain_mod.for_view(st, m, t, v, lambda s: _notify(m, s, "explained"),
                                                lambda v=dict(v): summary_mod.found_for(st, m, t, v))
        except Exception:  # noqa: BLE001 - the card never depends on it
            log.exception("explain")
            v["explain"] = None
        # The agent's own description of what it asks, and Claude Code's reason line, at the
        # top of the card (permsummary.py; setting permissionSummary). Never in the way.
        try:
            v["summary"] = await summary_mod.for_view(request.app.state, m, t, v, pp, lambda s: _notify(m, s, "summarized"))
        except Exception:  # noqa: BLE001 - the card never depends on it
            log.exception("summary")
            v["summary"] = None
    return JSONResponse(v, headers={"Cache-Control": "no-store"})


@router.post("/api/sessions/{sid}/answer")
async def answer_route(sid: str, req: AnswerReq, request: Request):
    m = _mgr(request)
    row = {"kind": "pane_answer", "session": sid, "fingerprint": req.fingerprint[:40]}
    if req.via == "notification":
        row["via"] = "notification"
    try:
        dev = gate(request, by=req.by)
        row["device"] = {"id": dev["id"], "name": dev["name"]}
        t = await locate(m, sid)
        row.update(session=t.sid, name=t.name, machine=t.machine, pane=t.pane)
        # The operator stands in for the owner at its hidden support agent's terminal (nobody else
        # sees it): it may answer a permission, trust or plan question there (answer: stand_in).
        stand_in = bool(dev.get("agent")) and _hidden_row(m, t.sid) and _operator_caller(m, dev["id"])
        out = await answer(m, t, req.fingerprint, req.choice, req.key, req.text,
                           agent=bool(dev.get("agent")), stand_in=stand_in)
    except Refused as e:
        if e.status != 401:
            log_action({**row, "outcome": e.extra.get("code") or "refused", "detail": e.detail})
        return _refusal(e)
    except RuntimeError as e:  # tmux could not send the key
        log_action({**row, "outcome": "error", "detail": str(e)[:200]})
        return JSONResponse(status_code=502, content={"detail": "could not reach the terminal"})
    typed = out["key"] == "text"  # his words are not logged, only how many
    log_action({**row, "outcome": "taken" if out["taken"] else "not_taken", "screen_id": out.get("screen_id"),
                "choice": "(typed answer)" if typed else (out["label"] or "")[:160] or None, "key": out["key"],
                **({"chars": len(out["label"] or "")} if typed else {})})
    log.info("pane answer %s by %s: %s", t.sid, dev["id"], "taken" if out["taken"] else "not taken")
    _notify(m, t.sid, "answered")
    return out


@router.post("/api/sessions/{sid}/keys")
async def keys_route(sid: str, req: KeysReq, request: Request):
    """His keys into a prompt (2026-12-09). A paired device only: an agent is refused, so every
    press here is his own tap in the app."""
    m = _mgr(request)
    row = {"kind": "pane_keys", "session": sid, "fingerprint": req.fingerprint[:40]}
    try:
        dev = gate(request)
        if dev.get("agent"):
            raise Refused(403, f"only {site.owner_name()} presses keys here", code="human_only")
        row["device"] = {"id": dev["id"], "name": dev["name"]}
        t = await locate(m, sid)
        row.update(session=t.sid, name=t.name, machine=t.machine, pane=t.pane)
        out = await press(m, t, req.fingerprint, req.key, req.text, confirm=req.confirm)
    except Refused as e:
        if e.status != 401:
            log_action({**row, "outcome": e.extra.get("code") or "refused", "detail": e.detail})
        return _refusal(e)
    except RuntimeError as e:
        log_action({**row, "outcome": "error", "detail": str(e)[:200]})
        return JSONResponse(status_code=502, content={"detail": "could not reach the terminal"})
    # The key's name, or only how many characters he typed: never the text.
    log_action({**row, "outcome": "sent", "screen_id": out.get("screen_id"), "key": req.key or "text",
                **({"chars": len(req.text or "")} if req.text is not None else {})})
    _notify(m, t.sid, "answered")
    return out


async def _secret_req(request: Request) -> SecretReq | None:
    """The /secret body, or None. Parsed here, not by FastAPI: its automatic 422 for a bad body
    (a missing fingerprint) quotes the whole input back, the password with it (review fix,
    2026-12-09). The parse error itself is dropped unread: pydantic's text quotes the input too."""
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001 - not JSON: the plain refusal
        return None
    try:
        return SecretReq.model_validate(body) if isinstance(body, dict) else None
    except Exception:  # noqa: BLE001 - never logged, never returned
        return None
    finally:
        del body


@router.post("/api/sessions/{sid}/secret")
async def secret_route(sid: str, request: Request):
    """A password or code he typed on the phone, into the prompt he saw (2026-12-09). A paired
    device only; an agent is refused. The value is in no log row, no event, no answer and no error."""
    req = await _secret_req(request)
    if req is None:
        return JSONResponse(status_code=422, content={"detail": "send the prompt's fingerprint and the password or code"})
    m = _mgr(request)
    row = {"kind": "pane_secret", "session": sid, "fingerprint": req.fingerprint[:40]}
    try:
        dev = gate(request)
        if dev.get("agent"):
            raise Refused(403, f"only {site.owner_name()} types a password here", code="human_only")
        row["device"] = {"id": dev["id"], "name": dev["name"]}
        t = await locate(m, sid)
        row.update(session=t.sid, name=t.name, machine=t.machine, pane=t.pane)
        out = await send_secret(m, t, req.fingerprint, req.secret.get_secret_value())
    except Refused as e:
        if e.status != 401:
            log_action({**row, "outcome": e.extra.get("code") or "refused", "detail": e.detail})
        return _refusal(e)
    except (Secretless, RuntimeError):
        log_action({**row, "outcome": "error", "detail": "could not reach the terminal"})
        return JSONResponse(status_code=502, content={"detail": "could not reach the terminal"})
    outcome = "taken" if out["taken"] else "not_sent" if out.get("sent") is False else "not_taken"
    log_action({**row, "outcome": outcome})
    log.info("pane secret %s by %s: %s", t.sid, dev["id"], outcome)
    _notify(m, t.sid, "answered")
    return out


@router.post("/api/sessions/{sid}/clear-input")
async def clear_route(sid: str, req: ClearReq, request: Request):
    m = _mgr(request)
    row = {"kind": "pane_clear", "session": sid, "fingerprint": req.fingerprint[:40]}
    try:
        dev = gate(request)  # a paired device only: an agent never clears his text
        row["device"] = {"id": dev["id"], "name": dev["name"]}
        t = await locate(m, sid)
        row.update(session=t.sid, name=t.name, machine=t.machine, pane=t.pane)
        out = await clear_input(m, t, req.fingerprint)
    except Refused as e:
        if e.status != 401:
            log_action({**row, "outcome": e.extra.get("code") or "refused", "detail": e.detail})
        return _refusal(e)
    except RuntimeError as e:
        log_action({**row, "outcome": "error", "detail": str(e)[:200]})
        return JSONResponse(status_code=502, content={"detail": "could not reach the terminal"})
    log_action({**row, "outcome": "cleared" if out["cleared"] else "not_cleared", "chars": out["chars"]})
    _notify(m, t.sid, "cleared")
    return out
