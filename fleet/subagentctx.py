#!/usr/bin/env python3
"""Sub-agent context rule (the "150K rule", 2026-12-01).

Every step of a sub-agent rereads its whole history, so a sub-agent at 250K tokens costs far
more per step than a fresh one started from a short handoff. This PostToolUse hook watches
sub-agents only (hook input with an `agent_id`; main sessions keep the Stop hook's context
note in fleet.py). When a sub-agent's context passes the mark (default 150,000 tokens) it gets
ONE note, as additionalContext next to the result of the tool call that just finished: take
on no new work, write a handoff, end the reply with its path. A firmer note follows once at a
higher mark (default 190,000). Nothing is blocked or killed: PostToolUse runs after the tool
has finished, so a write or commit in progress is never cut off.

The parent session is told too: a small pending file is left for it, and its next tool call
(PostToolUse in the main session, often the Agent call itself returning) carries the line
"continue with a fresh agent, do not resume this one".

Runs on every tool call of every session, so it is kept tiny: standalone (stdlib only, run as
`python3 -I -S`), no network, no Keychain, no model calls, reads only the transcript's tail,
writes only when a note is given. Any error means silence and exit 0 (fail open).

OFF BY DEFAULT since 2026-12-06 (the owner, Dec 5: [the owner's words, omitted]; the code is
kept so it can be turned back on). It runs only when config.json says "enabled": true (globally
or for one session), and install.sh wires the hook only with AO_SUBAGENT_CAP=1.

Config: fleet/config.json {"subagent_context": {"enabled": true, "tokens": 150000,
"firm_tokens": 190000, "sessions": {"<parent session id, or a unique prefix of 8+ chars>":
{"tokens": 300000, "firm_tokens": 350000}}}}. A "sessions" entry sets marks (or "enabled":
false) for that one session's sub-agents and its parent note; missing or bad values in it fall
through to the global keys. Read on every call, so a change applies at once. Env still wins:
FLEET_SUBAGENT_CONTEXT=off turns it off, FLEET_SUBAGENT_CONTEXT_TOKENS / _FIRM_TOKENS set marks.
"""

import json
import os
import re
import sys
import time
from pathlib import Path

TOKENS = 150_000            # first note at or above this
FIRM_TOKENS = 190_000       # second, firmer note at or above this
TAIL_BYTES = 256 * 1024     # transcript tail read per check, never the whole file
STATE_TTL_S = 14 * 86400    # marker files older than this are pruned when a note is written
CONFIG = Path(__file__).resolve().parent / "config.json"
STATE_DIR = Path.home() / ".agentoperator" / "fleet" / "subagent-context"

NOTE = (
    "[fleet] This sub-agent's context is about {k} thousand tokens (the fleet mark is {mark}K). "
    "Every further step rereads all of it, so wrap up now: take on no new work, finish only the "
    "write or commit already in progress, then write a concise handoff (what is done, what is "
    "left, the exact next step, files touched) to the place your brief named, or else to "
    ".agent/handoffs/ in your repo, and end your reply now with the handoff path and the line "
    "\"continue in a fresh agent, do not resume this one\".")
FIRM = (
    "[fleet] This sub-agent's context is now about {k} thousand tokens, past the fleet's firm "
    "mark of {mark}K. Stop now: start nothing new, write the handoff (what is done, what is "
    "left, the exact next step, files touched) to the place your brief named or to "
    ".agent/handoffs/ in your repo if it is not written yet, and end your reply with its path "
    "and \"continue in a fresh agent, do not resume this one\".")
PARENT = (
    "[fleet] Sub-agent {who} passed {k} thousand tokens and was told to write a handoff and "
    "finish. When it returns, continue the remaining work with a fresh agent started from that "
    "handoff (its path is in the sub-agent's final reply); do not resume or message this one.")


def _safe(s: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]", "_", str(s))[:120]


def session_id(event: dict) -> str:
    """The parent session id: the event's session_id, else the transcript file name stem
    (<sid>.jsonl), or the folder above subagents/ when it is the sub-agent's own file."""
    sid = str(event.get("session_id") or "")
    if sid:
        return sid
    tp = str(event.get("transcript_path") or "")
    if "/subagents/" in tp:
        return os.path.basename(tp.split("/subagents/")[0])
    name = os.path.basename(tp)
    return name[:-len(".jsonl")] if name.endswith(".jsonl") else name


def _session_entry(c: dict, sid: str) -> dict:
    """The "sessions" entry for sid: exact id, else the longest key of 8+ chars it starts with."""
    sessions = c.get("sessions")
    if not sid or not isinstance(sessions, dict):
        return {}
    hit = sessions.get(sid)
    if hit is None:
        keys = [k for k in sessions if isinstance(k, str) and len(k) >= 8 and sid.startswith(k)]
        hit = sessions[max(keys, key=len)] if keys else None
    return hit if isinstance(hit, dict) else {}


def config(event: dict = None) -> dict:
    """{"enabled", "tokens", "firm"}: env, then the event's session entry under config.json
    "subagent_context" "sessions", then the global "subagent_context" keys, then defaults."""
    try:
        c = json.loads(CONFIG.read_text()).get("subagent_context") or {}
    except (OSError, ValueError, AttributeError):
        c = {}
    c = c if isinstance(c, dict) else {}
    s = _session_entry(c, session_id(event)) if isinstance(event, dict) else {}

    def num(env: str, key: str, default: int) -> int:
        for v in (os.environ.get(env), s.get(key), c.get(key)):
            try:
                if v not in (None, "") and int(float(v)) > 0:
                    return int(float(v))
            except (TypeError, ValueError):
                pass
        return default
    off = str(os.environ.get("FLEET_SUBAGENT_CONTEXT", "")).lower() in ("0", "off", "false", "no")
    # Off unless config.json turns it on (the owner, 2026-12-05: [the owner's words, omitted]).
    on = s["enabled"] if isinstance(s.get("enabled"), bool) else c.get("enabled", False)
    tokens = num("FLEET_SUBAGENT_CONTEXT_TOKENS", "tokens", TOKENS)
    firm = num("FLEET_SUBAGENT_CONTEXT_FIRM_TOKENS", "firm_tokens", FIRM_TOKENS)
    return {"enabled": not off and on is True, "tokens": tokens, "firm": max(firm, tokens)}


def agent_transcript(event: dict) -> str:
    """The sub-agent's own transcript: agent_transcript_path when the hook gives it, else
    <parent transcript without .jsonl>/subagents/agent-<id>.jsonl (the layout on disk)."""
    p = event.get("agent_transcript_path")
    if isinstance(p, str) and p:
        return os.path.expanduser(p)
    tp = str(event.get("transcript_path") or "")
    aid = str(event.get("agent_id") or "")
    if not tp or not aid:
        return ""
    if "/subagents/" in tp:
        return tp  # already the sub-agent's own file
    aid = aid[len("agent-"):] if aid.startswith("agent-") else aid
    base = tp[:-len(".jsonl")] if tp.endswith(".jsonl") else tp
    return os.path.join(os.path.expanduser(base), "subagents", f"agent-{aid}.jsonl")


def context_tokens(path: str, nbytes: int = TAIL_BYTES):
    """Current context of a transcript from its tail only: the newest assistant message's
    input + cache read + cache creation tokens (same formula as fleet.py _context_tail, but
    sub-agent lines are all isSidechain so none are skipped for it). None when not found."""
    try:
        with open(path, "rb") as f:
            f.seek(0, 2)
            f.seek(max(0, f.tell() - nbytes))
            chunk = f.read()
    except (OSError, TypeError, ValueError):
        return None
    for line in reversed(chunk.splitlines()):
        if b'"assistant"' not in line or b'"usage"' not in line:
            continue
        try:
            entry = json.loads(line)
        except ValueError:
            continue  # includes the partial first line of the tail
        if not isinstance(entry, dict) or entry.get("type") != "assistant":
            continue
        msg = entry.get("message") or {}
        usage = msg.get("usage") if isinstance(msg, dict) else None
        if not isinstance(usage, dict) or msg.get("model") == "<synthetic>":
            continue
        return sum(int(usage.get(k) or 0) for k in (
            "input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"))
    return None


def _claim(path: Path) -> bool:
    """Create path exclusively: True only for the one caller that made it (once-only, also
    across parallel tool calls)."""
    try:
        os.close(os.open(str(path), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644))
        return True
    except FileExistsError:
        return False


def _prune(now: float) -> None:
    try:
        for p in STATE_DIR.glob("*.l[12]"):
            if now - p.stat().st_mtime > STATE_TTL_S:
                p.unlink()
    except OSError:
        pass


def _who(event: dict, aid: str, transcript: str) -> str:
    """'"<description>" (<id>)' from the sub-agent's .meta.json when there is one."""
    desc = ""
    try:
        meta = json.loads(Path(transcript[:-len(".jsonl")] + ".meta.json").read_text())
        desc = str(meta.get("description") or "")[:80]
    except (OSError, ValueError, AttributeError, TypeError):
        pass
    kind = str(event.get("agent_type") or "")
    label = f'"{desc}"' if desc else (kind or "agent")
    return f"{label} ({aid})"


def subagent_note(event: dict, cfg: dict, now: float = None):
    """The note for a sub-agent's tool call, or None. Leaves the parent's pending note."""
    aid = str(event.get("agent_id") or "")
    path = agent_transcript(event)
    tokens = context_tokens(path) if path else None
    if tokens is None or tokens < cfg["tokens"]:
        return None
    now = time.time() if now is None else now
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    key = _safe(aid)
    first = _claim(STATE_DIR / f"{key}.l1")
    k = round(tokens / 1000)
    if tokens >= cfg["firm"]:
        text = FIRM.format(k=k, mark=round(cfg["firm"] / 1000)) if _claim(STATE_DIR / f"{key}.l2") else None
    else:
        text = NOTE.format(k=k, mark=round(cfg["tokens"] / 1000)) if first else None
    if first:
        sid = str(event.get("session_id") or "")
        if sid:
            d = STATE_DIR / "parent" / _safe(sid)
            d.mkdir(parents=True, exist_ok=True)
            (d / f"{key}.json").write_text(json.dumps(
                {"text": PARENT.format(who=_who(event, aid, path), k=k), "ts": now}))
        _prune(now)
    return text


def parent_note(event: dict):
    """Pending notes for a main session about its sub-agents, each delivered once, or None."""
    sid = str(event.get("session_id") or "")
    if not sid:
        return None
    d = STATE_DIR / "parent" / _safe(sid)
    try:
        files = sorted(d.glob("*.json"))
    except OSError:
        return None
    out = []
    for p in files:
        try:
            text = json.loads(p.read_text()).get("text")
            p.unlink()  # whoever unlinks it delivers it; a racing hook gets FileNotFoundError
        except (OSError, ValueError, AttributeError):
            continue
        if text:
            out.append(str(text))
    try:
        d.rmdir()
    except OSError:
        pass
    return "\n".join(out) or None


def handle(event: dict):
    """The hook output dict for one PostToolUse event, or None for silence."""
    if not isinstance(event, dict) or event.get("hook_event_name") not in ("PostToolUse", None):
        return None
    cfg = config(event)
    if not cfg["enabled"]:
        return None
    text = subagent_note(event, cfg) if event.get("agent_id") else parent_note(event)
    if not text:
        return None
    return {"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": text}}


def main() -> None:
    if os.environ.get("FLEET_NO_LOG"):
        return  # fleet's own helper sessions
    try:
        out = handle(json.load(sys.stdin))
        if out:
            sys.stdout.write(json.dumps(out))
    except Exception:  # noqa: BLE001  fail open: never break a session over this note
        pass


if __name__ == "__main__":
    main()
    sys.exit(0)
