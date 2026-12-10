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
- Never a secret: a prompt that asks for a password, token, code or a sign-in is reported
  with needs_mac and is refused by /answer.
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
import sys
import time
import unicodedata
from collections import Counter, deque
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from . import devices
from . import panesend as ps
from . import relay as relay_mod
from . import remote as remote_mod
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


async def locate(m, sid: str) -> Target:
    """The tmux pane a session runs in, on this Mac or another."""
    sid = m.resolve(sid)
    s = m.sessions.get(sid)
    if isinstance(s, RelaySession) and s.pane and s.task and not s.task.done():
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
    if not pane:
        raise Refused(409, "this session is not running in a terminal", code="no_pane")
    return Target(sid, m.tmux, pane, name, m.machine, True)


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


def _whose(m, sid: str, typed: str) -> str | None:
    """Whose unsent text is in the box: "ours" (exactly a message of the owner's that the bridge
    typed and is still sending; the bridge presses Enter on it itself, so the page asks
    nothing) or "other" (typed at the Mac, by another sender, or ours with more added)."""
    if not typed:
        return None
    for e in m.delivery.pending(sid):
        text = " ".join((e.get("text") or "").split())
        if e.get("typed_at") and text and ps.is_exactly(typed, text):
            return "ours"
    return "other"


async def read_screen(m, t: Target) -> dict:
    screen = await t.tmux.capture(t.pane)
    v = pp.read(screen)
    v.update(session_id=t.sid, name=t.name or t.sid[:8], machine=t.machine,
             whose=_whose(m, t.sid, v["typed"]),
             needs_mac=bool(v["secret"]),
             can_answer=v["kind"] == "choice" and not v["secret"],
             can_cancel=v["state"] == "none" and bool(v.get("cancel")) and not v["secret"],
             can_clear=v["state"] == "typed", at=int(time.time() * 1000))
    return v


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
        if v["secret"]:
            raise Refused(403, "this needs you at the Mac", code="needs_mac", screen=v)
        if agent and (v.get("gate") or v["state"] == "typed"):
            # A permission, trust or plan gate, or the owner's own unsent text: their call, never an agent's.
            raise Refused(403, "only the owner answers this one (a permission, trust or plan prompt, or their own text)",
                          code="human_only", screen=v)
        if stand_in and (v.get("about") or {}).get("kind") == "bypass_mode":
            # Claude's one-time bypass warning is the person's own yes, even at the hidden agent.
            raise Refused(403, "only the owner accepts Claude's bypass warning", code="human_only", screen=v)
        before = v["lines"]
        out = await (_type_answer(m, t, v, choice, text) if text is not None else _answer(m, t, v, choice, key))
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


async def _answer(m, t: Target, v: dict, choice: int | None, key: str | None) -> dict:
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
    if opt.get("free_text"):
        raise Refused(400, "this option takes text: send it with the answer", code="needs_text", screen=v)
    label = opt["label"]
    for _ in range(len(v["options"]) + 3):
        k = pp.first_key(v, opt)
        at = pp.selected_index(v)
        await t.tmux.send_key(t.pane, k)
        after = await _settle(m, t, lambda x: not same(x) or (k != "Enter" and pp.selected_index(x) != at))
        if not same(after):
            return {"taken": True, "label": label, "key": k, "screen": after}
        v = after
        if k.isdigit():
            # The digit only moved the highlight (some menus): Enter confirms it, but
            # only with the highlight seen on the chosen option.
            if pp.selected_index(v) != opt["index"]:
                return {"taken": False, "label": label, "key": k, "screen": v}
            await t.tmux.send_key(t.pane, "Enter")
            after = await _settle(m, t, lambda x: not same(x))
            return {"taken": not same(after), "label": label, "key": k, "screen": after}
        if k == "Enter" or pp.selected_index(v) == at:
            return {"taken": False, "label": label, "key": k, "screen": v}  # the key did nothing
    return {"taken": False, "label": label, "key": None, "screen": v}


async def _type_answer(m, t: Target, v: dict, choice: int, text: str) -> dict:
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
        return {"cleared": v["state"] == "empty", "chars": chars, "screen": v}
    finally:
        ps.lock_release(lock)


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


class ClearReq(BaseModel):
    fingerprint: str


def _mgr(request: Request):
    return request.app.state.mgr


def _notify(m, sid: str, what: str) -> None:
    m.broadcast(sid, {"type": "pane_prompt", "session_id": sid, "event": what})


@router.get("/api/sessions/{sid}/screen")
async def screen(sid: str, request: Request, by: str | None = None):
    """What the session's terminal is asking, as plain data (never ANSI)."""
    try:
        gate(request, limited=False, by=by)
        m = _mgr(request)
        v = await read_screen(m, await locate(m, sid))
    except Refused as e:
        return _refusal(e)
    return JSONResponse(v, headers={"Cache-Control": "no-store"})


@router.post("/api/sessions/{sid}/answer")
async def answer_route(sid: str, req: AnswerReq, request: Request):
    m = _mgr(request)
    row = {"kind": "pane_answer", "session": sid, "fingerprint": req.fingerprint[:40]}
    try:
        dev = gate(request, by=req.by)
        row["device"] = {"id": dev["id"], "name": dev["name"]}
        t = await locate(m, sid)
        row.update(session=t.sid, name=t.name, machine=t.machine, pane=t.pane)
        # The operator stands in for the owner at its hidden support agent's terminal (nobody else
        # sees it): it may answer a permission, trust or plan question there. Secrets still need the Mac.
        stand_in = bool(dev.get("agent")) and _hidden_row(m, t.sid) and _operator_caller(m, dev["id"])
        out = await answer(m, t, req.fingerprint, req.choice, req.key, req.text,
                           agent=bool(dev.get("agent")) and not stand_in, stand_in=stand_in)
    except Refused as e:
        if e.status != 401:
            log_action({**row, "outcome": e.extra.get("code") or "refused", "detail": e.detail})
        return _refusal(e)
    except RuntimeError as e:  # tmux could not send the key
        log_action({**row, "outcome": "error", "detail": str(e)[:200]})
        return JSONResponse(status_code=502, content={"detail": "could not reach the terminal"})
    typed = out["key"] == "text"  # the owner's words are not logged, only how many
    log_action({**row, "outcome": "taken" if out["taken"] else "not_taken",
                "choice": "(typed answer)" if typed else (out["label"] or "")[:160] or None, "key": out["key"],
                **({"chars": len(out["label"] or "")} if typed else {})})
    log.info("pane answer %s by %s: %s", t.sid, dev["id"], "taken" if out["taken"] else "not taken")
    _notify(m, t.sid, "answered")
    return out


@router.post("/api/sessions/{sid}/clear-input")
async def clear_route(sid: str, req: ClearReq, request: Request):
    m = _mgr(request)
    row = {"kind": "pane_clear", "session": sid, "fingerprint": req.fingerprint[:40]}
    try:
        dev = gate(request)  # a paired device only: an agent never clears the owner's text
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
