"""A permission prompt explained in plain words, next to the card (the owner, 2026-12-04).

When a paired device is shown a permission prompt (GET /api/sessions/{id}/screen), the bridge
starts one fresh helper for it in the background (`fleet.py explain`: a claude -p in the
triage agent's shape and model, fleet/explain.py) and answers at once. The view carries
"explain": {"state": "pending"} until the helper is done, then {"state": "ready", what, why,
risk, say}; the page fills the card in, and a pane_prompt event ("explained") tells it to look.

Rules (tests/test_explain.py):
- Never in the way: the card, its risk line and Allow / Deny come from the pane as before and
  never wait for this. A failed or slow helper leaves the card as it is ("failed").
- On demand only: started by a paired device's read of the screen, never by an agent's read,
  never on a timer. One run per distinct prompt (session + fingerprint), never retried after
  it ran; at most RATE_MAX starts a minute on this Mac and one at a time.
- Only a clean permission prompt of a known kind (paneprompt describe), never one that could
  not be read (unclear), a secret, a plan or a trust prompt.
- What it reads is untrusted and what it says is advice: plain text, capped, shown and spoken
  as an explanation, never used to decide or answer anything.
- Setting "explainPrompts" (global, default on). Off: nothing is started.
"""

from __future__ import annotations

import asyncio
import importlib.util
import json
import logging
import sys
import time
from collections import OrderedDict, deque
from pathlib import Path

from . import procs
from . import remote as remote_mod

log = logging.getLogger("fleetvoice.explain")

_FLEET = Path(__file__).resolve().parents[3] / "fleet"
FLEET_PY = _FLEET / "fleet.py"
_NAME = "agentoperator_fleet_explain"
ex = sys.modules.get(_NAME)
if ex is None:
    _spec = importlib.util.spec_from_file_location(_NAME, _FLEET / "explain.py")
    ex = importlib.util.module_from_spec(_spec)
    sys.modules[_NAME] = ex
    _spec.loader.exec_module(ex)

SETTING = "explainPrompts"
RATE_MAX, RATE_WINDOW = 4, 60.0   # helper starts on this Mac per minute
RUN_TIMEOUT = 45.0                # the whole fleet.py run (its claude -p has 35 s)
RUN_SLACK = 5.0                   # past that, the bridge stops waiting whatever the runner does
TAIL_BYTES = 512 << 10            # of the session's transcript, for what led to the prompt
TAIL_TIMEOUT = 15.0
KEEP = 100                        # remembered prompts (so none is explained twice)


def wanted(v: dict) -> bool:
    """A prompt worth explaining: a clean permission dialog of a known kind, or one whose kind
    the pane could not show (kind "": a long command pushed the dialog's header off the top; the
    transcript's matching call says what it is, found_for). Never a trust, plan or development
    channels prompt, a secret, or one that could not be read."""
    about = v.get("about") or {}
    return bool(v.get("kind") == "choice" and v.get("gate") and not v.get("unclear") and not v.get("secret")
                and v.get("options") and v.get("fingerprint") and about.get("what")
                and (about.get("kind") in ex.KINDS or about.get("kind") == ""))


async def run_fleet(req: dict) -> dict:
    """fleet.py explain on this Mac: the request on stdin, one JSON line back."""
    p = await asyncio.create_subprocess_exec(
        sys.executable, str(FLEET_PY), "explain",
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    out, _ = await procs.communicate(p, RUN_TIMEOUT, json.dumps(req).encode())
    for line in reversed((out or b"").decode(errors="replace").strip().splitlines()):
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if isinstance(d, dict):
            return d
    return {"ok": False, "error": "no answer"}


async def transcript_tail(m, sid: str) -> bytes:
    """The end of the session's transcript, on this Mac or another; b"" when it cannot be had."""
    info = (getattr(m, "remote_index", None) or {}).get(sid)
    try:
        if info and info.get("target") and info.get("home") and info.get("cwd"):
            path = remote_mod.remote_jsonl_path(info["home"], info["cwd"], sid)
            return await asyncio.wait_for(remote_mod.remote_tail_bytes(info["target"], path, TAIL_BYTES), TAIL_TIMEOUT)
        finder = getattr(m, "relay_file_finder", None)
        if finder is None:
            return b""
        cwd = (getattr(m, "_cwd_by_sid", None) or {}).get(sid)

        def read() -> bytes:
            p = finder(sid, cwd)
            if not p:
                return b""
            with open(p, "rb") as f:
                f.seek(0, 2)
                f.seek(max(0, f.tell() - TAIL_BYTES))
                return f.read()
        return await asyncio.wait_for(asyncio.to_thread(read), TAIL_TIMEOUT)
    except Exception:  # noqa: BLE001 - no context is fine: the helper says it could not tell why
        return b""


def request(name: str, machine: str, v: dict, ctx: dict, cwd: str, found: dict | None = None) -> dict:
    """The helper's request. found: permsummary.found_for's {call, warning}: the pending tool call
    the pane was matched to fills in what the pane could not show (its header, description and
    command start, cut off by a long command), and Claude Code's own warning goes along."""
    found = found if isinstance(found, dict) else {}
    call = found.get("call") if isinstance(found.get("call"), dict) else None
    about = ex.about_from_call(v.get("about") or {}, call, [x for x in v.get("context") or [] if x != v.get("question")])
    return {"name": name, "machine": machine, "cwd": cwd or ctx.get("cwd") or "",
            "about": about,
            "question": v.get("question") or "",
            "options": [o.get("label") or "" for o in v.get("options") or []],
            "warning": str(found.get("warning") or ""),
            "helper": bool(call and call.get("sub")),
            "context": {"asked": ctx.get("asked") or "", "steps": ctx.get("steps") or []}}


async def _no_found() -> dict:
    return {}


class Explainer:
    """Per prompt: {"state": pending | ready | failed | skipped, "exp": {...}}."""

    def __init__(self, runner=None, now=time.monotonic, rate_max: int = RATE_MAX):
        self.runner = runner or run_fleet
        self.now = now
        self.rate_max = rate_max
        self.jobs: OrderedDict = OrderedDict()
        self.starts: deque = deque()
        self._lock: asyncio.Lock | None = None
        self.tasks: set = set()

    def public(self, key) -> dict | None:
        j = self.jobs.get(key)
        if not j:
            return None
        if j["state"] == "ready":
            e = j["exp"]
            # speak: what the voice says for this stop (the owner, 2026-12-10), the description's first
            # sentences; say: the older short "wants to ..." phrase, kept for old pages.
            return {"state": "ready", "what": e["what"], "why": e["why"], "risk": e["risk"], "say": ex.spoken(e),
                    "speak": ex.speak(e, bool(j.get("warned")))}
        return {"state": j["state"]}

    def _prune(self) -> None:
        # Only the oldest beyond KEEP go: never by age, so a prompt left waiting for hours is
        # still explained once (an age limit restarted the helper every half hour while he looked).
        while len(self.jobs) > KEEP:
            self.jobs.popitem(last=False)

    def _rate_ok(self) -> bool:
        t = self.now()
        while self.starts and t - self.starts[0] > RATE_WINDOW:
            self.starts.popleft()
        if len(self.starts) >= self.rate_max:
            return False
        self.starts.append(t)
        return True

    def start(self, m, t, v: dict, notify=lambda sid: None, found=None) -> dict | None:
        """The prompt's explanation as it stands; starts the helper the first time it is asked
        for (or again only when it was skipped for the rate, never after it ran).
        found: an async callable giving permsummary.found_for's {call, warning} for this prompt
        (awaited inside the run, never by the caller: the card is never held for it)."""
        if not wanted(v):
            return None
        key = (t.sid, v["fingerprint"])
        j = self.jobs.get(key)
        if j and j["state"] != "skipped":
            return self.public(key)
        self._prune()
        if not self._rate_ok():
            self.jobs[key] = {"state": "skipped", "at": self.now()}
            return self.public(key)
        self.jobs[key] = {"state": "pending", "at": self.now()}
        task = asyncio.ensure_future(self._run(m, t, v, key, notify, found or _no_found))
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return self.public(key)

    async def _run(self, m, t, v: dict, key, notify, found=_no_found) -> None:
        if self._lock is None:
            self._lock = asyncio.Lock()
        state, exp, warned = "failed", None, False
        try:
            async with self._lock:  # one helper at a time on this Mac
                # The transcript read for the context and the summary's read for the matching call
                # side by side (the call is how a prompt whose header was cut off is known).
                async def safe_found():
                    try:
                        return await found() or {}
                    except Exception:  # noqa: BLE001 - no call: the pane alone
                        return {}
                tail, fd = await asyncio.gather(transcript_tail(m, t.sid), safe_found())
                ctx = ex.context_from_jsonl(tail)
                cwd = (getattr(m, "_cwd_by_sid", None) or {}).get(t.sid) or \
                    ((getattr(m, "remote_index", None) or {}).get(t.sid) or {}).get("cwd") or ""
                req = request(t.name or t.sid[:8], t.machine, v, ctx, cwd, fd)
                warned = bool(req.get("warning"))
                res = await asyncio.wait_for(self.runner(req), RUN_TIMEOUT + RUN_SLACK)
            exp = ex.clean_output(res) if isinstance(res, dict) and res.get("ok") else None
            state = "ready" if exp else "failed"
            if not exp:
                log.info("explain %s: no explanation (%s)", t.sid[:8], (res or {}).get("error") if isinstance(res, dict) else "?")
        except Exception as e:  # noqa: BLE001 - the card stays as it is
            log.info("explain %s failed: %s", t.sid[:8], type(e).__name__)
        j = self.jobs.get(key)
        if j is not None:
            j.update(state=state, exp=exp, warned=warned)
        try:
            notify(t.sid)
        except Exception:  # noqa: BLE001
            pass


def enabled(m) -> bool:
    try:
        from .settings import SettingsStore
        return SettingsStore(Path(m.config_dir) / "settings.json").value(SETTING) is not False
    except Exception:  # noqa: BLE001 - no settings: the default (on)
        return True


def for_view(app_state, m, t, v: dict, notify, found=None) -> dict | None:
    """The "explain" field of a /screen answer for a paired device, starting the helper when
    this prompt has none yet. None: nothing to explain, or the setting is off.
    found: async () -> permsummary.found_for(...) for this prompt (paneprompts.screen)."""
    if not wanted(v) or not enabled(m):
        return None
    e = getattr(app_state, "explainer", None)
    if e is None:
        e = app_state.explainer = Explainer()
    return e.start(m, t, v, notify, found)
