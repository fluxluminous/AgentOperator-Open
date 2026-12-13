"""The outside-text guard: a PreToolUse hook for agents that read outside text.

The owner, 2026-12-12, 2:27 AM, on taking bypass away from the agents that read outside text so
they must ask before running commands: [the owner's words, omitted] 2:42 AM: "Safe by default is
right." Design: .agent/handoff/outside-text-permissions-design-2026-12-12.md (steps 1 and 2).

Loaded only through the fleet's guard settings file (guard-settings.json, passed with
`--settings` to a guarded agent's launch), never from ~/.claude/settings.json, so no other
session runs it. Claude Code's own mechanisms do the work: the agent runs in auto mode (its
classifier judges everything not listed here), and this hook answers Claude Code's documented
PreToolUse decision "ask" for the short list below, so Claude shows its own permission prompt,
which the fleet already carries to the phone as one press.

Asks before (whole command text, any position in a compound command, through wrappers such as
env, nice, timeout, xargs and `bash -c`):
  - reaching another Mac: ssh, scp, sftp, mosh, and rsync to a remote path
  - reading a stored secret: `security find-*`, `security dump-keychain`, `security export`,
    `secureShare get|env`
  - driving the screen: `fleet-helper acquire|click|type|key|drag`
  - osascript
Denies (Edit, Write, NotebookEdit): another project's .env file (a path outside the session's
folder whose name starts with ".env").

Every ask and every refusal is written to the fleet's guard log (LOG, one JSON line each: time,
agent, session, tool, what kind of step, the tool call's id; never the command or its arguments,
which could hold a secret), so asks a day can be measured (`fleet.py guard-log`). The same file
is passed for two more events: PostToolUse (`guardhook.py post`: a step it asked about ran, so
the answer was yes) and PermissionDenied (`guardhook.py denied`: auto mode's own check refused a
step).

A persona may carry "guard_allow": a list of command prefixes that never ask (its own known
scripts: a messaging agent's send script, the deploy script). The persona is found in the fleet registry
by session id, else by its folder.

Stdlib only, run with `python3 -I -S`. On anything unexpected it prints nothing and exits 0:
Claude Code then decides as it would with no hook (auto mode's classifier still judges).
"""
import json
import os
import re
import sys
import time

PERSONAS = os.path.expanduser("~/.agentoperator/fleet/personas.json")
LOG = os.path.expanduser("~/.agentoperator/fleet/guard-log.jsonl")

REMOTE = {"ssh", "scp", "sftp", "mosh"}
SCREEN_ACTIONS = {"acquire", "click", "type", "key", "drag"}
# Words that run the next word as the command (their own options are skipped).
WRAPPERS = {"env", "sudo", "nice", "nohup", "time", "command", "exec", "timeout", "gtimeout",
            "xargs", "caffeinate", "bash", "sh", "zsh", "eval", "then", "do", "else", "!"}
# Options of a wrapper that take a value as the next word.
VALUE_OPTS = {"-n", "-u", "-g", "-s", "-k", "-I", "-L", "-P", "-E", "-d", "-C", "-S"}
SPLIT = re.compile(r"\|\||&&|[;|&\n(){}`]|\$\(")
ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
DURATION = re.compile(r"^\d+(\.\d+)?[smhd]?$")

REASONS = {
    "remote": "This agent reads outside text, so it asks before reaching another Mac.",
    "secret": "This agent reads outside text, so it asks before reading a stored secret.",
    "screen": "This agent reads outside text, so it asks before using the screen.",
    "osascript": "This agent reads outside text, so it asks before running a Mac script.",
}
ENV_DENY = "This agent reads outside text, so it may not change another project's secrets file."
MARK = "reads outside text, so it asks before"  # in every ask reason: how a card knows the guard asked

# The phone card's line for a guard ask (fleet/permsummary.py guard_line): why it asks, in plain
# words for anyone, the same words as the New agent sheet's switch.
STEPS = {"remote": "reach another Mac", "secret": "read a stored password or key",
         "screen": "use your screen", "osascript": "run a script that controls this Mac"}


def card_line(kind: str) -> str:
    step = STEPS.get(kind)
    return (f"Why it asks: this agent reads email, messages or web pages from other people, "
            f"and it wants to {step}.") if step else ""


def kind_of_reason(text: str) -> str:
    """The kind of step a guard reason names, "" when the text holds none."""
    t = " ".join(str(text or "").split())
    return next((k for k, r in REASONS.items() if r in t), "")


def _words(segment: str) -> list:
    return [w.strip("'\"\\") for w in segment.split()]


def _command_words(words: list) -> list:
    """The words of the command a segment really runs, wrappers and assignments skipped."""
    i = 0
    while i < len(words):
        w = words[i]
        base = os.path.basename(w)
        if not w or ASSIGN.match(w):
            i += 1
        elif base in WRAPPERS:
            i += 1
            while i < len(words) and (words[i].startswith("-") or ASSIGN.match(words[i])
                                      or (base in ("timeout", "gtimeout") and DURATION.match(words[i]))):
                takes = words[i] in VALUE_OPTS
                i += 2 if takes else 1
        else:
            return words[i:]
    return []


def classify(command: str) -> str:
    """"" when the command may run, else the kind of step it asks about."""
    for segment in SPLIT.split(command or ""):
        words = _command_words(_words(segment))
        if not words:
            continue
        cmd = os.path.basename(words[0])
        args = words[1:]
        if cmd in REMOTE:
            return "remote"
        if cmd == "rsync" and any(re.match(r"^([\w.-]+@)?[\w.-]+:", a) or a.startswith("rsync://")
                                  for a in args if not a.startswith("-")):
            return "remote"
        if cmd == "security" and args and (args[0].startswith("find-")
                                           or args[0] in ("dump-keychain", "export")):
            return "secret"
        if cmd.lower() == "secureshare" and args and args[0] in ("get", "env"):
            return "secret"
        if cmd == "fleet-helper" and args and args[0] in SCREEN_ACTIONS:
            return "screen"
        if cmd == "osascript":
            return "osascript"
    return ""


def _normal(segment: str) -> str:
    return " ".join(_command_words(_words(segment)))


def allowed(command: str, allow: list) -> bool:
    """Every risky part of the command starts with one of the agent's own allowed prefixes."""
    prefixes = [" ".join(str(p).split()) for p in allow or [] if isinstance(p, str) and p.strip()]
    if not prefixes:
        return False
    for segment in SPLIT.split(command or ""):
        if classify(segment) and not any(_normal(segment).startswith(p) for p in prefixes):
            return False
    return True


def persona_entry(session_id: str, cwd: str, path: str = "") -> dict:
    """The fleet registry's entry for this session (by id, else by its folder), or {}."""
    path = path or PERSONAS
    try:
        with open(path) as f:
            reg = json.load(f)
    except (OSError, ValueError):
        return {}
    if not isinstance(reg, dict):
        return {}
    entry = reg.get(session_id) if session_id else None
    if not isinstance(entry, dict) and cwd:
        same = [e for e in reg.values() if isinstance(e, dict) and e.get("cwd") == cwd]
        entry = same[0] if len(same) == 1 else None
    return entry if isinstance(entry, dict) else {}


def persona_allow(session_id: str, cwd: str, path: str = "") -> list:
    allow = persona_entry(session_id, cwd, path).get("guard_allow")
    return allow if isinstance(allow, list) else []


def _outside(path: str, cwd: str) -> bool:
    if not cwd:
        return True
    p = os.path.realpath(os.path.expanduser(path))
    root = os.path.realpath(cwd)
    return not (p == root or p.startswith(root.rstrip("/") + "/"))


def judge(event: dict, personas_path: str = "") -> tuple:
    """(decision, kind) for one tool call: ("ask", kind), ("deny", "env_file") or ("", "")."""
    personas_path = personas_path or PERSONAS
    if not isinstance(event, dict):
        return "", ""
    tool = event.get("tool_name") or ""
    tin = event.get("tool_input") if isinstance(event.get("tool_input"), dict) else {}
    cwd = str(event.get("cwd") or "")
    if tool in ("Edit", "Write", "NotebookEdit", "MultiEdit"):
        path = str(tin.get("file_path") or tin.get("notebook_path") or "")
        if path and os.path.basename(path).startswith(".env") and _outside(path, cwd):
            return "deny", "env_file"
        return "", ""
    if tool != "Bash":
        return "", ""
    command = str(tin.get("command") or "")
    kind = classify(command)
    if not kind:
        return "", ""
    if allowed(command, persona_allow(str(event.get("session_id") or ""), cwd, personas_path)):
        return "", ""
    return "ask", kind


def decide(event: dict, personas_path: str = "") -> dict:
    """The hook's JSON answer for one PreToolUse event ({} = no decision)."""
    decision, kind = judge(event, personas_path)
    if decision == "deny":
        return _answer("deny", ENV_DENY)
    if decision == "ask":
        return _answer("ask", REASONS[kind])
    return {}


def row(event: dict, what: str, kind: str, personas_path: str = "") -> dict:
    """One guard log line: when, which agent, which tool, what kind of step, and what happened.
    Never the command, a path or any other argument."""
    sid = str(event.get("session_id") or "")
    entry = persona_entry(sid, str(event.get("cwd") or ""), personas_path)
    out = {"ts": round(time.time(), 3), "event": what, "kind": kind,
           "tool": str(event.get("tool_name") or "")[:60], "agent": str(entry.get("name") or "")[:60],
           "session": sid[:80]}
    if event.get("tool_use_id"):
        out["tool_use_id"] = str(event["tool_use_id"])[:80]
    return out


def write(line: dict, path: str = "") -> None:
    try:
        with open(path or LOG, "a") as f:
            f.write(json.dumps(line) + "\n")
    except OSError:
        pass


def after(event: dict, personas_path: str = "") -> dict:
    """PostToolUse: a step of the ask list ran (so it was allowed). {} for anything else."""
    decision, kind = judge(event, personas_path)
    return row(event, "ran", kind, personas_path) if decision == "ask" else {}


def blocked(event: dict, personas_path: str = "") -> dict:
    """PermissionDenied: auto mode's own check refused a step. Its reason is not kept (it can
    quote the command)."""
    tin = event.get("tool_input") if isinstance(event.get("tool_input"), dict) else {}
    kind = classify(str(tin.get("command") or "")) if event.get("tool_name") == "Bash" else ""
    return row(event, "blocked", kind or "other", personas_path)


def _answer(decision: str, reason: str) -> dict:
    return {"hookSpecificOutput": {"hookEventName": "PreToolUse",
                                   "permissionDecision": decision,
                                   "permissionDecisionReason": reason}}


def main(argv=None) -> int:
    mode = (sys.argv[1:] if argv is None else argv)[:1]
    mode = mode[0] if mode else "pre"
    try:
        event = json.load(sys.stdin)
        if not isinstance(event, dict):
            return 0
        if mode == "post":
            line = after(event)
            if line:
                write(line)
            return 0
        if mode == "denied":
            write(blocked(event))
            return 0
        decision, kind = judge(event)
        out = decide(event)
    except Exception:  # never stop a tool call by crashing: no answer, Claude decides
        return 0
    if out:
        sys.stdout.write(json.dumps(out))
        try:
            write(row(event, "ask" if decision == "ask" else "refused", kind))
        except Exception:  # noqa: BLE001  the log never changes the answer
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
