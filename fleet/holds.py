"""holds: work a session holds that a restart would stop (its scheduled tasks, background
shells, monitors and background agents), read from the conversation's own transcript.

Why this exists (2026-11-12, Sketch2CNC): a restart typed /exit into a session that held a
session-only scheduled task ("FABCO watch", every 2 hours). It had been created on Nov 5 by an
earlier process of the same conversation and was carried over by a resume, so a look at
"what this process did" missed it. Claude Code answered /exit with "Background work is
running ... 1. Exit and stop tasks" (Enter there stops them). So restart now asks first:

- Scheduled tasks: the WHOLE conversation counts. A task is held when a session-only
  CronCreate succeeded anywhere in the transcript, no CronDelete removed it, and it has not
  expired (recurring: 7 days after creation, or what its result says; one-shot: its fire
  time has not passed). Claude Code restores exactly these on --resume (its docs, and seen
  in a throwaway session on 2.1.322), which is how the Nov 5 task reached the Nov 7 process.
- Background shells, monitors and agents: only those started by the CURRENT process (since
  it started), not finished (a task-notification with an end status) and not stopped
  (TaskStop / KillShell). They are this process's children; a resume does not restart them.
  When the process start time is unknown, the whole history counts (refuse rather than guess).

No I/O beyond reading the transcript files it is given.
"""

from __future__ import annotations

import json
import re
import time
from datetime import datetime
from pathlib import Path

PROJECTS = Path.home() / ".claude" / "projects"
EXPIRE_DAYS = 7  # recurring session-only tasks (Claude Code's "seven-day expiry")
ENDED = {"completed", "failed", "killed", "stopped", "cancelled", "canceled", "error"}
# Only lines holding one of these are parsed (transcripts run to 100+ MB), plus the results
# of tool calls already seen (a result row does not name its tool).
_KEYS = ("CronCreate", "CronDelete", "backgroundTaskId", "async_launched", "<task-notification>",
         "TaskStop", "KillShell", "KillBash", "Monitor", "in background with ID", "run_in_background")
# A background sub-agent at work writes its own transcript (<sid>/subagents/agent-<id>.jsonl)
# at every step; one whose file has not changed for this long is not running (a tool call may
# run 10 minutes at most, so a live one never stays quiet this long).
AGENT_QUIET_S = 20 * 60
_RESULT_OF = re.compile(r'"tool_use_id":\s*"([^"]+)"')
_SKIP_ROWS = {"api-request", "api-request-blob", "api-request-shape", "attachment"}
_NOTE = re.compile(r"<task-id>([^<]+)</task-id>(?:(?!<task-notification>).)*?<status>([a-z_]+)</status>", re.S)
_NOTE_TOOL = re.compile(r"<tool-use-id>([^<]+)</tool-use-id>(?:(?!<task-notification>).)*?<status>([a-z_]+)</status>", re.S)
_BG_TEXT = re.compile(r"in background with ID: ([A-Za-z0-9_-]+)")
_JOB_TEXT = re.compile(r"\bjob ([0-9a-f]{6,})|\btask ([0-9a-f]{6,})")
_OUT_TEXT = re.compile(r"Output is being written to: (\S+?\.output)")
_EXPIRES = re.compile(r"Auto-expires after (\d+) days?")


def transcripts(sid: str, root: Path = PROJECTS) -> list[Path]:
    """Every transcript file of this conversation: <id>.jsonl in any project folder (a
    resume from another folder writes under that folder's name) and its sub-agents' files
    (<id>/subagents/*.jsonl; a sub-agent can schedule or start work too). A resume keeps the
    id and appends to the same file; one that minted a new id copied the history into it."""
    if not re.match(r"^[0-9a-fA-F-]{36}$", sid or ""):
        return []
    root = Path(root)
    return sorted(root.glob(f"*/{sid}.jsonl")) + sorted(root.glob(f"*/{sid}/subagents/*.jsonl"))


def agent_quiet_s(aid: str, paths, now: float) -> float | None:
    """Seconds since background sub-agent aid last wrote its own transcript, from the
    subagents/agent-<aid>.jsonl among paths; None when there is no such file (unknown)."""
    for p in paths or []:
        p = Path(p)
        if p.name == f"agent-{aid}.jsonl" and p.parent.name == "subagents":
            try:
                return max(0.0, now - p.stat().st_mtime)
            except OSError:
                return None
    return None


def _ts(s) -> float | None:
    if not isinstance(s, str) or not s:
        return None
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(b.get("text", "") for b in content if isinstance(b, dict) and isinstance(b.get("text"), str))
    return ""


def name_of(prompt: str) -> str:
    """'FABCO watch (see memory ...): 1) Search Gmail ...' gives 'FABCO watch'."""
    s = " ".join((prompt or "").split())
    s = re.split(r"[:(\n.;]| - | — ", s, maxsplit=1)[0].strip()
    if len(s) > 40:
        s = s[:40].rsplit(" ", 1)[0].rstrip(",") + "..."
    return s or "unnamed"


def schedule_of(human: str, cron: str = "") -> str:
    """'Every 2 hours at :17' gives 'every 2 hours'."""
    s = re.sub(r"\s+at\s+:\d\d$", "", (human or cron or "").strip())
    return s[:1].lower() + s[1:] if s else "on a schedule"


def scan(paths, now: float, since: float | None = None) -> dict:
    """{"tasks": [...], "background": [...], "unreadable": [paths]} held right now.
    now: wall clock seconds. since: when the current process started (None: unknown)."""
    uses: dict[str, tuple[str, dict]] = {}
    crons: dict[str, dict] = {}
    deleted: set[str] = set()
    bg: dict[str, dict] = {}
    ended_ids: set[str] = set()
    ended_tools: set[str] = set()
    bad = []
    for path in paths:
        try:
            f = open(path, encoding="utf-8", errors="replace")
        except OSError:
            bad.append(str(path))
            continue
        with f:
            for ln in f:
                if not any(k in ln for k in _KEYS) and not (
                        '"tool_result"' in ln and any(u in uses for u in _RESULT_OF.findall(ln))):
                    continue
                try:
                    d = json.loads(ln)
                except ValueError:
                    continue
                # A task's end that arrived while the session was busy is kept as an
                # "attachment" row of type queued_command (Dec 19, 2026: TheCurator's
                # "Curator batch 1" ended Dec 12 that way, was never read as ended, and held
                # its approved clear for 60 minutes). Its end counts; other attachments do not.
                if not isinstance(d, dict) or (d.get("type") in _SKIP_ROWS and not (
                        d.get("type") == "attachment" and "<task-notification>" in ln
                        and isinstance(d.get("attachment"), dict)
                        and d["attachment"].get("type") == "queued_command")):
                    continue
                if "<task-notification>" in ln:
                    for m in _NOTE.finditer(ln):
                        if m.group(2) in ENDED:
                            ended_ids.add(m.group(1).strip())
                    for m in _NOTE_TOOL.finditer(ln):
                        if m.group(2) in ENDED:
                            ended_tools.add(m.group(1).strip())
                content = (d.get("message") or {}).get("content") if isinstance(d.get("message"), dict) else None
                if not isinstance(content, list):
                    continue
                ts = _ts(d.get("timestamp"))
                tur = d.get("toolUseResult") if isinstance(d.get("toolUseResult"), dict) else {}
                for b in content:
                    if not isinstance(b, dict):
                        continue
                    if b.get("type") == "tool_use" and isinstance(b.get("id"), str):
                        uses[b["id"]] = (str(b.get("name") or ""), b.get("input") if isinstance(b.get("input"), dict) else {})
                        continue
                    if b.get("type") != "tool_result" or not isinstance(b.get("tool_use_id"), str):
                        continue
                    tool, inp = uses.get(b["tool_use_id"], ("", {}))  # unknown: its result still says what it started
                    text, err = _text(b.get("content")), bool(b.get("is_error"))
                    if tool == "CronCreate" and not err:
                        m = _JOB_TEXT.search(text)
                        jid = str(tur.get("id") or (m and (m.group(1) or m.group(2))) or "")
                        durable = tur.get("durable", inp.get("durable"))
                        if durable is None:
                            durable = "Session-only" not in text
                        if not jid or durable:
                            continue
                        rec = crons.setdefault(jid, {"id": jid})
                        recurring = tur.get("recurring", inp.get("recurring", True))
                        e = _EXPIRES.search(text)
                        rec.update(recurring=bool(recurring), prompt=str(inp.get("prompt") or ""),
                                   human=str(tur.get("humanSchedule") or ""), cron=str(inp.get("cron") or ""),
                                   days=int(e.group(1)) if e else rec.get("days", EXPIRE_DAYS))
                        if ts is not None:
                            rec["created"] = min(ts, rec.get("created", ts))
                        if isinstance(tur.get("nextFireAt"), (int, float)):
                            rec["fire"] = tur["nextFireAt"] / 1000.0
                    elif tool == "CronDelete":
                        jid = str(inp.get("id") or tur.get("id") or "")
                        if jid and (not err or "not found" in text.lower() or "no job" in text.lower()):
                            deleted.add(jid)
                    elif tool in ("TaskStop", "KillShell", "KillBash"):
                        tid = str(inp.get("task_id") or inp.get("shell_id") or inp.get("id") or tur.get("task_id") or "")
                        # "No task found": Claude Code no longer has it, so it has ended
                        # (PromoBot, Dec 9: its TaskStop of a download killed long before).
                        if tid and (not err or "no task found" in text.lower()):
                            ended_ids.add(tid)
                    else:
                        tid, kind = "", ""
                        if tur.get("backgroundTaskId"):
                            tid, kind = str(tur["backgroundTaskId"]), "command"
                        elif tur.get("isAsync") and tur.get("agentId"):
                            tid, kind = str(tur["agentId"]), "agent"
                        elif tool == "Monitor" and not err:
                            tid = str(tur.get("taskId") or tur.get("task_id") or tur.get("id") or b["tool_use_id"])
                            kind = "monitor"
                        elif inp.get("run_in_background") and _BG_TEXT.search(text):
                            tid, kind = _BG_TEXT.search(text).group(1), "command"
                        if not tid or err:
                            continue
                        rec = bg.setdefault(tid, {"id": tid, "kind": kind, "tool_use_id": b["tool_use_id"],
                                                  "label": str(inp.get("description") or tur.get("description")
                                                               or inp.get("command") or tool)})
                        # Kept for bgwork (2026-12-07): the command classifies it, the output
                        # path (.../tasks/<id>.output) is what its live processes hold.
                        if inp.get("command") and not rec.get("command"):
                            rec["command"] = str(inp["command"])[:500]
                        out = tur.get("backgroundOutputPath") or (_OUT_TEXT.search(text) or [None, None])[1]
                        if out and not rec.get("output"):
                            rec["output"] = str(out)
                        if ts is not None:
                            rec["started"] = min(ts, rec.get("started", ts))
                        if isinstance(tur.get("timeoutMs"), (int, float)) and not tur.get("persistent"):
                            rec["timeout"] = tur["timeoutMs"] / 1000.0  # a monitor ends by itself
    tasks = []
    for jid, c in crons.items():
        if jid in deleted:
            continue
        created = c.get("created")
        if not c["recurring"] and c.get("fire") is not None:
            if c["fire"] <= now:
                continue  # a one-shot whose time has passed: fired (or missed), then gone
        elif created is not None and now >= created + c["days"] * 86400:
            continue  # expired (a one-shot with no known fire time gets the same bound)
        sched = schedule_of(c["human"], c["cron"])
        if not c["recurring"] and c.get("fire") is not None:
            sched = "once, " + time.strftime("%b %-d at %-I:%M %p", time.localtime(c["fire"]))
        tasks.append({"id": jid, "name": name_of(c["prompt"]), "schedule": sched,
                      "recurring": c["recurring"], "created": created})
    background = []
    for tid, r in bg.items():
        if tid in ended_ids or r["tool_use_id"] in ended_tools:
            continue
        if since is not None and (r.get("started") is None or r["started"] < since):
            continue  # started by an earlier process: it ended with that process
        if r.get("timeout") and r.get("started") is not None and now >= r["started"] + r["timeout"]:
            continue
        quiet = agent_quiet_s(tid, paths, now) if r["kind"] == "agent" else None
        if quiet is not None and quiet >= AGENT_QUIET_S:
            continue  # its own transcript has not moved in a long while: it is not running
        background.append({"id": tid, "kind": r["kind"], "name": name_of(r["label"]), "started": r.get("started"),
                           "command": r.get("command") or "", "output": r.get("output") or ""})
    tasks.sort(key=lambda t: (t["created"] or 0, t["id"]))
    background.sort(key=lambda t: (t["started"] or 0, t["id"]))
    return {"tasks": tasks, "background": background, "unreadable": bad}


def _n(items: list, one: str, many: str) -> str:
    return f"a {one}" if len(items) == 1 else f"{len(items)} {many}"


def refusal(held: dict) -> str:
    """'Not restarted: it is running a scheduled task (FABCO watch, every 2 hours) that a
    restart would stop.' ('' when it holds nothing)."""
    parts = []
    t = held.get("tasks") or []
    if t:
        parts.append(_n(t, "scheduled task", "scheduled tasks") + " ("
                     + "; ".join(f"{x['name']}, {x['schedule']}" for x in t) + ")")
    b = held.get("background") or []
    if b:
        kinds = {x["kind"] for x in b}
        word = {"command": ("background command", "background commands"),
                "agent": ("background agent", "background agents"),
                "monitor": ("monitor", "monitors")}.get(kinds.pop() if len(kinds) == 1 else "", ("background task", "background tasks"))
        parts.append(_n(b, *word) + " (" + "; ".join(x["name"] for x in b) + ")")
    if held.get("unreadable") and not parts:
        return "Not restarted: its conversation history could not be read, so it may hold work a restart would stop."
    if not parts:
        return ""
    return f"Not restarted: it is running {' and '.join(parts)} that a restart would stop."


def check(sid: str, now: float, since: float | None, root: Path = PROJECTS) -> dict:
    """scan() of this conversation's transcripts, plus "why" (the refusal, or '')."""
    held = scan(transcripts(sid, root), now, since)
    return {**held, "why": refusal(held)}
