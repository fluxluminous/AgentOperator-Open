#!/usr/bin/env python3
"""Hard step cap for sub-agents of any type (F-152, 2026-12-12).

The owner wants helpers kept from running away on steps by code, not by instruction ([the owner's words, omitted]
). Our own helper types already stop at `maxTurns`
(lean-builder and lean-helper 60, big-builder 100); the built-in general type had no cap and
ran 110 to 130 steps. This PreToolUse hook, wired in the repo's `.claude/settings.json`, counts
the tool calls of every sub-agent and, past the limit, denies each further call except a Write
or Edit to a path under `.agent/handoff/`, so the helper can still write its handoff.

Facts it relies on (Claude Code hooks reference, code.claude.com/docs/en/hooks.md, read
2026-12-12): PreToolUse fires for a sub-agent's tool calls with the common input fields
`agent_id` and `agent_type`; the main session's calls carry no `agent_id` (unless it is an
in-process teammate); `hookSpecificOutput.permissionDecision: "deny"` blocks the call and
`permissionDecisionReason` is shown to the model.

It counts steps only. It says nothing about context size (the context note was switched off
on 2026-12-02 at the owner's request and must not come back through here).

Limit: the number in fleet/stepcap.limit next to this file (default 120). The hook input does
not carry the brief, so there is no per-job marker. Count: one byte appended per call to
$TMPDIR/ao-stepcap/<session>-<agent_id> (O_APPEND, so parallel calls count right); the file's
size is the count. Files older than two days are pruned when a new sub-agent starts.

Stdlib only, run as `python3 -I -S`, no network, never prompts. Any error: print nothing and
exit 0, so Claude Code decides as it would with no hook (fail open).
"""
import json
import os
import re
import sys
import time

DEFAULT_LIMIT = 120
LIMIT_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "stepcap.limit")
STATE_DIR = os.path.join(os.environ.get("TMPDIR") or "/tmp", "ao-stepcap")
LOG = os.path.expanduser("~/.agentoperator/fleet/stepcap-log.jsonl")
PRUNE_AGE = 2 * 86400
SAFE = re.compile(r"[^A-Za-z0-9_.-]")


def limit():
    try:
        with open(LIMIT_FILE) as f:
            n = int(f.read().strip())
        return n if n > 0 else DEFAULT_LIMIT
    except Exception:
        return DEFAULT_LIMIT


def handoff_write(event):
    if event.get("tool_name") not in ("Write", "Edit"):
        return False
    path = str((event.get("tool_input") or {}).get("file_path") or "")
    parts = os.path.normpath(path).split(os.sep)
    return any(a == ".agent" and b == "handoff" for a, b in zip(parts, parts[1:])) \
        and ".." not in path.split("/")


def prune(now):
    try:
        for name in os.listdir(STATE_DIR):
            p = os.path.join(STATE_DIR, name)
            if now - os.path.getmtime(p) > PRUNE_AGE:
                os.remove(p)
    except Exception:
        pass


def log_refusal(event, n, cap):
    target = LOG if os.path.isdir(os.path.dirname(LOG)) else os.path.join(STATE_DIR, "log.jsonl")
    row = {"time": time.strftime("%Y-%m-%d %I:%M:%S %p"), "session": event.get("session_id"),
           "agent_id": event.get("agent_id"), "agent_type": event.get("agent_type"),
           "steps": n, "limit": cap, "tool": event.get("tool_name")}
    try:
        with open(target, "a") as f:
            f.write(json.dumps(row) + "\n")
    except Exception:
        pass


def decide(event):
    """The hook's JSON answer for one PreToolUse event, or None (no decision)."""
    aid = str(event.get("agent_id") or "")
    if event.get("hook_event_name") != "PreToolUse" or not aid:
        return None
    os.makedirs(STATE_DIR, exist_ok=True)
    key = SAFE.sub("_", f"{event.get('session_id') or 'nosession'}-{aid}")[:200]
    path = os.path.join(STATE_DIR, key)
    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
    try:
        os.write(fd, b".")
        n = os.fstat(fd).st_size
    finally:
        os.close(fd)
    if n == 1:
        prune(time.time())
    cap = limit()
    if n <= cap or handoff_write(event):
        return None
    try:
        os.close(os.open(path + ".refused", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
        log_refusal(event, n, cap)
    except FileExistsError:
        pass
    return {"hookSpecificOutput": {
        "hookEventName": "PreToolUse", "permissionDecision": "deny",
        "permissionDecisionReason": f"Step budget reached ({cap}). Write your handoff and "
                                    "report what is done and what is left."}}


def main():
    try:
        out = decide(json.loads(sys.stdin.read() or "{}"))
        if out:
            sys.stdout.write(json.dumps(out))
    except Exception:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
