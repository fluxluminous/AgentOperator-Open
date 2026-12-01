"""selfclear: a session asks the fleet to clear its own context, with the owner's permission.

Why this exists: sessions may clear their own context, but only with the owner's permission.
Otherwise /clear is typed by hand into each agent's pane; a session cannot type /clear into itself, so the fleet does it.

Flow (fleet.py glue, this file holds the pure decisions):
  1. request_clear (MCP or `fleet.py self-clear request`): the caller is the fleet-verified
     session itself, never a named one. Refused unless it is a persona in a pane the fleet
     verified as its own, with a current HANDOFF.md (Status PENDING, written in the last 15
     minutes, not one a fresh session already took). One pending request per agent.
  2. Permission: a standing allowance the owner granted for that agent (off by default; only
     the operator in a turn the owner started, or the owner at a terminal, can grant or revoke), else
     one approval card in the app for this single request (30 minutes; no answer is no).
  3. Execution on the persona's own Mac, after the turn ended: nothing running in the
     background, nothing unread in its fleet inbox, an empty input box, the handoff still
     PENDING. Then the native /clear is typed into that pane through the one pane typist.
     Not idle within 20 minutes: cancelled, and the agent is told. The SessionStart kick
     (handoff.py) then starts the fresh session on its handoff, once per handoff as always.

Pure: no I/O here.
"""

from __future__ import annotations

import re

HANDOFF_MAX_AGE_S = 15 * 60      # the handoff must be this fresh when the request is made
APPROVAL_TIMEOUT_S = 30 * 60     # the approval card waits this long; no answer is no
IDLE_WAIT_S = 20 * 60            # once permitted, the session must go idle within this
CONFIRM_S = 20.0                 # after typing, the new session id must show up within this
REASON_MAX = 200
NEXT_MAX = 200

TOOL_NOTE = ("Call request_clear as the LAST act of your turn, then stop: the fleet clears "
             "you only after the turn has ended. First write HANDOFF.md (Status: PENDING, "
             "Start: NOW or WAIT_FOR_OWNER, Written, Next action ...): the fresh session reads "
             "it and the fleet kicks it.")


def clean(text, n: int) -> str:
    s = " ".join(str(text or "").split())
    return s if len(s) <= n else s[:n - 3].rstrip() + "..."


def next_action(text: str) -> str:
    """The first non-empty line under '## Next action' in a handoff, or ''."""
    lines = str(text or "").splitlines()
    for i, ln in enumerate(lines):
        if re.match(r"^\s*#{1,6}\s*next action\b", ln, re.I):
            for nxt in lines[i + 1:]:
                if re.match(r"^\s*#{1,6}\s", nxt):
                    return ""
                s = nxt.strip().lstrip("-*> ").strip()
                if s:
                    return clean(s, NEXT_MAX)
            return ""
    return ""


def request_refusal(f: dict, now: float) -> str:
    """Why a request is refused ('' = accepted). f, the facts the fleet gathered:
      trust        the caller's sender trust ("verified" only when the fleet established it)
      persona      the caller's persona entry, or None
      pane         the pane verified as the caller's own ('' when none), pane_why its reason
      handoff      handoff.parse() of its HANDOFF.md, or None (no file or unreadable)
      mtime        the file's mtime
      digest       handoff.digest() of its text; kicked_hash: what the kick already used
      pending      this agent's request already open, or None
      tasks        names of session-only scheduled tasks it holds (a clear could stop them)"""
    if f.get("trust") != "verified" or not f.get("sid"):
        return ("the fleet could not establish which session is calling; only a session "
                "running in Claude Code on this Mac can ask to clear itself")
    p = f.get("persona")
    if not p:
        return "only a fleet persona can ask to clear itself (this session is not one)"
    if p.get("harness") == "codex":
        return "a codex persona has no /clear the fleet can type"
    if not f.get("pane"):
        return ("its terminal is not a tmux pane the fleet verified as its own"
                + (f" ({f['pane_why']})" if f.get("pane_why") else ""))
    h = f.get("handoff")
    if h is None:
        return ("there is no HANDOFF.md in its folder; write one first (Status: PENDING, "
                "Start, Written, Next action ...)")
    if h.get("status") != "PENDING":
        return (f"HANDOFF.md says Status: {h.get('status') or 'unreadable'}; write a current "
                "handoff with Status: PENDING first")
    age = now - float(f.get("mtime") or 0)
    if age > HANDOFF_MAX_AGE_S:
        return (f"HANDOFF.md was last written {int(age // 60)} minutes ago (at most "
                f"{HANDOFF_MAX_AGE_S // 60}); write a current handoff first")
    if f.get("kicked_hash") and f.get("kicked_hash") == f.get("digest"):
        return ("a fresh session already took this exact handoff, so the fleet would not "
                "start the next one on it; rewrite HANDOFF.md first")
    if f.get("pending"):
        return f"a clear is already pending for it ({f['pending'].get('state')})"
    if f.get("tasks"):
        return ("it holds scheduled tasks (" + "; ".join(f["tasks"]) + ") that a clear could "
                "stop; delete them first or ask the owner to clear it themselves")
    return ""


def idle_why(f: dict) -> str:
    """Why the session may not be cleared right now ('' = idle, type /clear). f:
      same_session  the request's session is still the live one in that persona
      ended         a Stop came after the request and no new turn started since
      record        Claude Code's own status for the process (idle / busy / shell / ...)
      background    background agents, shells or monitors its process still runs
      inbox         unread fleet inbox messages
      pane_state    fleet's pane read: ready, busy, typed, menu, unreadable
      handoff       the handoff status right now"""
    if not f.get("same_session"):
        return "its session was already replaced (cleared or restarted another way)"
    if f.get("handoff") != "PENDING":
        return f"HANDOFF.md is no longer PENDING ({f.get('handoff') or 'missing'})"
    if not f.get("ended"):
        return "its turn has not ended"
    if f.get("record") != "idle":
        return f"Claude Code reports it {f.get('record') or 'not running here'}"
    if f.get("background"):
        return "it still runs background work (" + "; ".join(f["background"]) + ")"
    if f.get("inbox"):
        return f"it has {f['inbox']} unread fleet message(s) to handle first"
    st = f.get("pane_state")
    if st != "ready":
        return {"busy": "it is mid-turn", "typed": "its input box has unsent text",
                "menu": "a menu or question is open in its terminal"}.get(
            st, "its terminal could not be read")
    return ""


def idle_final(f: dict) -> bool:
    """A reason that waiting cannot fix: the request ends now instead of at 20 minutes."""
    return not f.get("same_session") or f.get("handoff") != "PENDING"


def title(name: str) -> str:
    return f"let {name} clear its context"


def question(name: str, reason: str, nxt: str, machine: str) -> str:
    q = f"{name} on {machine} asks to clear its own context (a native /clear)."
    if reason:
        q += f" Reason: {reason}."
    q += f" Its handoff's next action: {nxt or '(none written)'}."
    q += " Allow clears it once, when it is idle."
    return q[:1000]
