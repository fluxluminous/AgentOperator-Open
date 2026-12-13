"""The summary at the top of a permission card, in the agent's own words (the owner, 2026-12-07:
"a summary for things like this absolutely has to be an option").

When a paired device reads a permission prompt (GET /api/sessions/{id}/screen), the bridge
reads the end of the session's transcript once for that prompt (explain.transcript_tail, on
this Mac or over ssh), and the ends of its newest sub-agent transcripts
(<session>/subagents/agent-*.jsonl: a helper agent's command asks in the session's own pane,
and its tool call is written only there; 2026-12-07, an agent's card said [the owner's words, omitted]
), finds the one pending tool call that matches the pane (fleet/permsummary.py)
and puts "summary" on the view: {state: ready, said, source, tool, warning, risk, hint, none}.
A fast read is there on the first answer; a slow one (another Mac) answers "pending" at once
and a pane_prompt event ("summarized") tells the page to look again.

Rules (tests/test_permsummary.py):
- Information only: nothing here decides or answers anything, and the card's buttons and its
  details never wait for it.
- One transcript read per distinct prompt (session + fingerprint), never on a timer, never for
  an agent's read; remembered for the last KEEP prompts.
- No transcript (unreachable, nothing matches): the summary still carries what the pane shows
  (Claude's description under the header, the reason line under the command), and says plainly
  that no description is available rather than inventing one.
- Setting "permissionSummary" (global, default on). Off: no "summary" on the view; the card is
  exactly as before.
"""

from __future__ import annotations

import asyncio
import importlib.util
import logging
import shlex
import sys
from collections import OrderedDict
from pathlib import Path

from . import explain as explain_mod
from . import procs
from . import remote as remote_mod

log = logging.getLogger("fleetvoice.permsummary")

_FLEET = Path(__file__).resolve().parents[3] / "fleet"
_NAME = "agentoperator_fleet_permsummary"
ps = sys.modules.get(_NAME)
if ps is None:
    _spec = importlib.util.spec_from_file_location(_NAME, _FLEET / "permsummary.py")
    ps = importlib.util.module_from_spec(_spec)
    sys.modules[_NAME] = ps
    _spec.loader.exec_module(ps)

SETTING = "permissionSummary"
INLINE_WAIT = 1.5     # seconds the first read waits for the transcript before answering "pending"
KEEP = 100            # remembered prompts
SUBAGENTS = 8         # newest sub-agent transcripts read per prompt (a waiting one stops writing)
SUB_TAIL = 256 << 10  # bytes from the end of each
SUB_TIMEOUT = 15.0


def hint_of(pp):
    """The fleet's plain-words rules for a command (paneprompt), as (risk, hint)."""
    return lambda cmd: pp._hint(pp.describe_command(cmd))


def enabled(m) -> bool:
    try:
        from .settings import SettingsStore
        return SettingsStore(Path(m.config_dir) / "settings.json").value(SETTING) is not False
    except Exception:  # noqa: BLE001 - no settings: the default (on)
        return True


def wanted(v: dict) -> bool:
    return ps.summary(v, None) is not None and bool(v.get("fingerprint"))


def _newest_tails(folder: Path) -> bytes:
    """The ends of the newest SUBAGENTS sub-agent transcripts in folder, one after another."""
    try:
        files = sorted((p for p in folder.glob("agent-*.jsonl") if p.is_file()),
                       key=lambda p: p.stat().st_mtime, reverse=True)[:SUBAGENTS]
    except OSError:
        return b""
    out = []
    for p in files:
        try:
            with open(p, "rb") as f:
                f.seek(0, 2)
                f.seek(max(0, f.tell() - SUB_TAIL))
                out.append(f.read())
        except OSError:
            continue
    return b"\n".join(out)


def _remote_script(folder: str) -> str:
    q = shlex.quote(folder)
    return (f"cd {q} 2>/dev/null && ls -t 2>/dev/null | grep -E '^agent-.*[.]jsonl$' | head -n {int(SUBAGENTS)}"
            f" | while IFS= read -r f; do tail -c {int(SUB_TAIL)} \"$f\"; echo; done")


async def subagent_tails(m, sid: str) -> bytes:
    """The ends of the session's newest sub-agent transcripts (Claude Code keeps them beside the
    session's own: <project>/<session id>/subagents/agent-<id>.jsonl), on this Mac or over one
    ssh; b"" when there are none or they cannot be had."""
    info = (getattr(m, "remote_index", None) or {}).get(sid)
    try:
        if info and info.get("target") and info.get("home") and info.get("cwd"):
            main = remote_mod.remote_jsonl_path(info["home"], info["cwd"], sid)
            folder = main[:-len(".jsonl")] + "/subagents"
            p = await asyncio.create_subprocess_exec(
                *remote_mod.ssh_argv(info["target"], _remote_script(folder), remote_mod.remote_deadline(SUB_TIMEOUT)),
                stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
            out, _ = await procs.communicate(p, SUB_TIMEOUT)
            return out or b""
        finder = getattr(m, "relay_file_finder", None)
        if finder is None:
            return b""
        cwd = (getattr(m, "_cwd_by_sid", None) or {}).get(sid)

        def read() -> bytes:
            main = finder(sid, cwd)
            if not main:
                return b""
            main = Path(main)
            return _newest_tails(main.with_suffix("") / "subagents")
        return await asyncio.wait_for(asyncio.to_thread(read), SUB_TIMEOUT)
    except Exception:  # noqa: BLE001 - no sub-agents read: the main transcript alone
        return b""


class Summarizer:
    """Per prompt: {"task": the transcript read, "calls": its pending calls or None}."""

    def __init__(self, tail=None, subtail=None):
        self.tail = tail or explain_mod.transcript_tail
        self.subtail = subtail or subagent_tails
        self.jobs: OrderedDict = OrderedDict()

    async def _calls(self, m, sid: str):
        """The pending calls of the session's main thread and of its newest sub-agents, together:
        the card uses one only when exactly one of them all matches the pane."""
        async def safe(read):
            try:
                return await read(m, sid) or b""
            except Exception:  # noqa: BLE001 - no transcript: the pane alone
                return b""
        data, sub = await asyncio.gather(safe(self.tail), safe(self.subtail))
        if not data and not sub:
            return None
        calls = {}
        # A helper agent's call is marked "sub" (the explanation says a helper asked).
        for c in ps.pending_calls(data) + [dict(c, sub=True) for c in ps.pending_calls(sub, sidechains=True)]:
            calls.setdefault(c["id"], c)  # one call seen in both places counts once (the main thread's)
        return list(calls.values())

    def job(self, m, t, v: dict, notify=None) -> dict:
        """The one transcript read for this prompt (session + fingerprint), started the first time
        anyone asks for it: the summary and the explanation (explain.py, found_for) share it."""
        key = (t.sid, v["fingerprint"])
        job = self.jobs.get(key)
        if job is None:
            while len(self.jobs) >= KEEP:
                self.jobs.popitem(last=False)
            task = asyncio.ensure_future(self._calls(m, t.sid))
            job = self.jobs[key] = {"task": task, "told": False, "notify": lambda sid: None}

            def done(_f, sid=t.sid, job=job):
                if job.get("waiting"):
                    job["told"] = True
                    try:
                        job["notify"](sid)
                    except Exception:  # noqa: BLE001
                        pass
            task.add_done_callback(done)
        if notify is not None:
            job["notify"] = notify
        return job

    async def view(self, m, t, v: dict, hint, notify=lambda sid: None, wait: float | None = None) -> dict | None:
        """The view's "summary": ready (with what was found), or {"state": "pending"} while a
        slow transcript read is on its way. None when the view is not a permission prompt."""
        if not wanted(v):
            return None
        job = self.job(m, t, v, notify)
        task = job["task"]
        wait = INLINE_WAIT if wait is None else wait
        if not task.done():
            try:
                await asyncio.wait_for(asyncio.shield(task), wait)
            except asyncio.TimeoutError:
                job["waiting"] = True  # the page is told when it lands
                return {"state": "pending"}
            except Exception:  # noqa: BLE001
                pass
        try:
            calls = task.result()
        except Exception:  # noqa: BLE001
            calls = None
        out = ps.summary(v, calls, hint)
        return dict(out, state="ready") if out is not None else None


async def for_view(app_state, m, t, v: dict, pp, notify) -> dict | None:
    """The "summary" field of a /screen answer for a paired device. None: not a permission
    prompt, or the setting is off."""
    if not wanted(v) or not enabled(m):
        return None
    s = getattr(app_state, "summarizer", None)
    if s is None:
        s = app_state.summarizer = Summarizer()
    return await s.view(m, t, v, hint_of(pp), notify)


FOUND_WAIT = 16.0  # seconds the explanation waits for the transcript read (its own reads stop at 15)


async def found_for(app_state, m, t, v: dict, wait: float | None = None) -> dict:
    """What the explanation (explain.py) takes from the transcript for this prompt, from the
    summary's own read (one read per prompt, shared, never a second one): {"call": the one
    pending tool call that matches the pane (ps.pick; a helper agent's carries "sub": True) or
    None, "warning": Claude Code's reason line under the command, verbatim, or ""}. Never raises:
    with no transcript (unreachable, slow, nothing matches) the call is None."""
    out = {"call": None, "warning": ""}
    if not isinstance(v, dict) or not v.get("fingerprint"):
        return out
    try:
        s = getattr(app_state, "summarizer", None)
        if s is None:
            s = app_state.summarizer = Summarizer()
        job = s.job(m, t, v)
        calls = await asyncio.wait_for(asyncio.shield(job["task"]), FOUND_WAIT if wait is None else wait)
    except Exception:  # noqa: BLE001 - slow or failed: the pane alone
        calls = None
    call = ps.pick(calls, v) if calls else None
    inp = (call or {}).get("input") or {}
    cmd = str(inp.get("command") or "") if (call or {}).get("name") == "Bash" else ""
    try:
        out["warning"] = ps.warning(v, cmd, inp.get("description") or ((v.get("about") or {}).get("target")) or "")
    except Exception:  # noqa: BLE001
        out["warning"] = ""
    out["call"] = call
    return out
