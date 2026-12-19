"""bgwork: background work a session left running, and whether each piece is a SERVER (runs
until someone stops it) or a JOB (will finish by itself).

Why this exists (2026-12-07): 2DBot's approved self clear was never typed, because a dev server
it had started the day before (`npm run alley`) counted as "background work still running" and
the fleet waited for it to end, which a server never does. A native /clear leaves such a server
running (it outlived the owner's manual clear). The owner, 2026-12-07 about 6:25 PM, to
"Yeah, that sounds fine."

How a server is told from a job (classify, first match wins; when unsure it is a JOB, so the
clear waits instead of stranding work):
  1. a background sub-agent or a monitor: a job (they end by themselves or by their timeout)
  2. a watcher command (--watch, tail -f, watchexec, fswatch, nodemon, tsc -w): a server
  3. a job-shaped command (tests, builds, installs, git, deploys, uploads, sleep, until-loops):
     a job, even when it also listens on a port (a test may start a server of its own)
  4. it listens on a TCP port (seen with lsof on its own processes): a server
  5. a server-shaped command (npm run dev/start/serve, vite, http.server, uvicorn ...): a server
  6. it has run longer than any job would (server_after, 6 hours by default): a server
  7. anything else: a job

The process side (observe): Claude Code runs each background shell as a child of the claude
process with its stdout in .../tasks/<task id>.output, so the task id links a transcript entry
to its live processes. Three reads, all on this user's own processes, nothing that prompts:
`ps -A`, then `lsof -a -p <pids> -d 1` (stdout), `-iTCP -sTCP:LISTEN` (ports), `-d cwd`.

Pure except observe(), whose runner is injectable for tests.
"""

from __future__ import annotations

import re
import subprocess
import time

SERVER_AFTER_S = 6 * 3600   # a command running this long, with no job shape, is a server
JOB_WAIT_S = 20 * 60        # an approved clear waits at most this long for jobs to finish
                            # (Dec 19, 2026: 60 silent minutes on a dead task; his approval now
                            # carries over to the next request instead, fleet._self_clear_carry)
LSOF = "/usr/sbin/lsof"
NOTE_MAX = 8                # items listed in a note

_TASK_OUT = re.compile(r"/tasks/([A-Za-z0-9_-]+)\.output$")
_EVAL = re.compile(r"\beval '((?:[^']|'\\'')*)'")

_WATCH = re.compile(r"(--watch\b|\btail\s+-[a-zA-Z]*[fF]\b|\bwatchexec\b|\bfswatch\b|\bnodemon\b"
                    r"|\bwatchman\b|\btsc\b[^|;&]*\s-w\b|^\s*watch\s)")
_JOB = re.compile(
    r"(\bpytest\b|\bunittest\b|\bjest\b|\bvitest\b|\bmocha\b|\bplaywright\s+test\b"
    r"|\b(npm|yarn|pnpm|bun)\s+(run\s+)?(test|build|lint|typecheck|check|ci|install|i|add)\b"
    r"|\b(go|cargo|swift)\s+(test|build)\b|\bxcodebuild\b|\bgradlew?\b|\bmvn\b|\bmake\b"
    r"|\b(pip3?|uv\s+pip)\s+install\b|\bbrew\s+(install|upgrade|update)\b|\bpoetry\s+install\b"
    r"|\bgit\s+(push|pull|fetch|clone|commit|rebase|merge|gc|lfs|submodule)\b"
    r"|\bdeploy|\bvercel\b|\brsync\b|\bscp\b|\bcurl\b|\bwget\b|\bupload|\bdownload"
    r"|\bgh\s+(run|pr|release|api)\b|\baws\s+s3\b|\bsleep\s+\d|\buntil\b"
    r"|\bclaude\s+(-p|--print)\b|\bgitnexus\s+analyze\b|\bffmpeg\b|\btar\s|\bzip\s|\bkicad-cli\b"
    r"|\bsmoke\.py\b|\b\w+\.check\.mjs\b|\btests?/)", re.I)
_SERVER = re.compile(
    r"(\b(npm|yarn|pnpm|bun)\s+(run\s+)?(dev|start|serve|preview|server)\b"
    r"|\bnpx\s+(serve|http-server|live-server)\b|\bvite\b(?!\s+build)|\bnext\s+(dev|start)\b"
    r"|\bhttp\.server\b|\bhttp-server\b|\blive-server\b|\buvicorn\b|\bgunicorn\b|\bflask\s+run\b"
    r"|\bmanage\.py\s+runserver\b|\brails\s+s(erver)?\b"
    r"|\b(jekyll|hugo|mkdocs|astro|eleventy)\s+(serve|server|dev)\b"
    r"|\bwebpack(-dev-server|\s+serve)\b|\bngrok\b|\bcaffeinate\b|\bollama\s+serve\b"
    r"|\bdocker[- ]compose\s+up\b(?![^|;&]*\s-d\b)|\bfleet\.py\s+dashboard\b|\bstorybook\b"
    r"|\bexpo\s+start\b|\bjupyter\b)", re.I)


def settings(cfg: dict) -> tuple:
    """(job_wait_s, server_after_s) from fleet/config.json "clear": {"job_wait_minutes": 20,
    "server_after_hours": 6}; bad or missing values keep the defaults."""
    c = (cfg or {}).get("clear") if isinstance(cfg, dict) else None
    c = c if isinstance(c, dict) else {}

    def num(key, scale, default):
        try:
            v = float(c.get(key))
            return v * scale if v > 0 else default
        except (TypeError, ValueError):
            return default
    return num("job_wait_minutes", 60, JOB_WAIT_S), num("server_after_hours", 3600, SERVER_AFTER_S)


def command_of(shell_line: str) -> str:
    """The user's command inside Claude Code's wrapper (`zsh -c source ... eval '<cmd>' ...`)."""
    m = _EVAL.search(shell_line or "")
    return m.group(1).replace("'\\''", "'") if m else (shell_line or "")


def hours(s: float) -> str:
    s = max(0.0, float(s))
    if s < 3600:
        return f"{max(1, round(s / 60))} minutes"
    h = s / 3600
    return f"{round(h)} hours" if h >= 2 else "1 hour" if h < 1.5 else "2 hours"


def classify(item, now: float, server_after_s: float = SERVER_AFTER_S) -> dict:
    """{"class": "server"|"job", "why"} for one piece of running work. item: a dict with kind
    (command/agent/monitor), command, started (epoch s), ports (list, or None when unknown),
    or a plain string (an unknown thing: a job)."""
    if not isinstance(item, dict):
        return {"class": "job", "why": "the fleet cannot tell what it is, so it waits for it"}
    kind = item.get("kind") or "command"
    if kind == "agent":
        return {"class": "job", "why": "a background sub-agent, which ends by itself"}
    if kind == "monitor":
        return {"class": "job", "why": "a monitor, which ends by itself or at its timeout"}
    if kind != "command":
        return {"class": "job", "why": f"a {kind}, which the fleet treats as a job"}
    cmd = " ".join(str(item.get("command") or "").split())
    m = _WATCH.search(cmd)
    if m:
        return {"class": "server", "why": f"a watcher ({m.group(0).strip()}), which runs until stopped"}
    m = _JOB.search(cmd)
    if m:
        return {"class": "job", "why": f"its command looks like a job ({m.group(0).strip()})"}
    ports = item.get("ports") or []
    if ports:
        return {"class": "server", "why": "it listens on TCP port " + ", ".join(str(p) for p in ports)}
    m = _SERVER.search(cmd)
    if m:
        return {"class": "server", "why": f"its command looks like a server ({m.group(0).strip()})"}
    started = item.get("started")
    if isinstance(started, (int, float)) and now - started >= server_after_s:
        return {"class": "server", "why": f"it has run {hours(now - started)}, far longer than a job runs"}
    return {"class": "job", "why": "nothing shows it is a server, so it is treated as a job"}


def label(item) -> str:
    """'npm run alley, task id bynp1d0jd' (a plain string stays as it is)."""
    if not isinstance(item, dict):
        return str(item)
    return f"{item.get('name') or item.get('kind') or 'work'}, task id {item.get('id')}"


def split(items) -> tuple:
    """(jobs, servers) of classified items; anything without a class counts as a job."""
    jobs, servers = [], []
    for x in items or []:
        (servers if isinstance(x, dict) and x.get("class") == "server" else jobs).append(x)
    return jobs, servers


def describe(item: dict, now: float) -> str:
    """One factual line: what, which class and why, since when, where, how to reach it."""
    cmd = " ".join(str(item.get("command") or item.get("name") or "?").split())
    cmd = cmd if len(cmd) <= 120 else cmd[:117] + "..."
    out = f"`{cmd}`: a {item.get('class') or 'job'}"
    if item.get("why"):
        out += f" ({item['why']})"
    started = item.get("started")
    if isinstance(started, (int, float)) and started > 0:
        out += (", started " + time.strftime("%b %-d at %-I:%M %p", time.localtime(started))
                + f", {hours(now - started)} ago")
    if item.get("ports") and "port" not in str(item.get("why") or ""):
        out += ", listening on port " + ", ".join(str(p) for p in item["ports"])
    if item.get("cwd"):
        out += f", in {item['cwd']}"
    if item.get("pid"):
        out += f", pid {item['pid']}"
    if item.get("output"):
        out += f", output in {item['output']}"
    if item.get("id"):
        out += f", task id {item['id']}"
    return out


def compact(item: dict) -> dict:
    """What is kept in a request or a mark (JSON, small)."""
    keep = ("id", "kind", "name", "command", "class", "why", "started", "ports", "pid", "cwd", "output")
    out = {k: item.get(k) for k in keep if item.get(k) not in (None, "", [])}
    if isinstance(out.get("command"), str) and len(out["command"]) > 300:
        out["command"] = out["command"][:297] + "..."
    return out


# ------------------------------------------------------------------ the process side

def _run(argv: list) -> str:
    try:
        return subprocess.run(argv, capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.TimeoutExpired):
        return ""


def etime_s(s: str):
    """ps etime '[[dd-]hh:]mm:ss' in seconds, or None."""
    m = re.match(r"^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$", s or "")
    if not m:
        return None
    d, h, mi, se = (int(x) if x else 0 for x in m.groups())
    return ((d * 24 + h) * 60 + mi) * 60 + se


def parse_ps(text: str) -> dict:
    """{pid: (ppid, etime_s, command)} from `ps -A -ww -o pid=,ppid=,etime=,command=`."""
    out = {}
    for ln in (text or "").splitlines():
        a = ln.split(None, 3)
        if len(a) >= 3 and a[0].isdigit() and a[1].isdigit():
            out[int(a[0])] = (int(a[1]), etime_s(a[2]), a[3] if len(a) > 3 else "")
    return out


def parse_lsof(text: str) -> dict:
    """{pid: [names]} from `lsof -F pn` output."""
    out, pid = {}, None
    for ln in (text or "").splitlines():
        if ln.startswith("p") and ln[1:].isdigit():
            pid = int(ln[1:])
            out.setdefault(pid, [])
        elif ln.startswith("n") and pid is not None:
            out[pid].append(ln[1:])
    return out


def _port(name: str):
    m = re.search(r":(\d+)$", (name or "").split("->")[0].strip())
    return int(m.group(1)) if m else None


def observe(claude_pid, run=None) -> dict:
    """The background shells alive under this claude process right now:
    {"ok": bool, "shells": {task id: {pid, pids, command, age_s, ports, cwd, output}}}.
    ok False: ps could not be read or the claude process is gone (nothing is known).
    complete True: every background shell alive under it is in "shells" (it has no child
    processes, or lsof answered for them), so a command task missing from "shells" has
    ended (merge(..., finished_unseen=True); PromoBot, 2026-12-09)."""
    run = run or _run
    try:
        root = int(claude_pid)
    except (TypeError, ValueError):
        return {"ok": False, "shells": {}}
    procs = parse_ps(run(["ps", "-A", "-ww", "-o", "pid=,ppid=,etime=,command="]))
    if root not in procs:
        return {"ok": False, "shells": {}}
    kids: dict = {}
    for pid, (ppid, _e, _c) in procs.items():
        kids.setdefault(ppid, []).append(pid)
    desc, todo = [], list(kids.get(root, []))
    while todo:
        p = todo.pop()
        desc.append(p)
        todo.extend(kids.get(p, []))
    if not desc:
        return {"ok": True, "complete": True, "shells": {}}
    plist = ",".join(str(p) for p in sorted(desc))
    stdout = parse_lsof(run([LSOF, "-nP", "-a", "-p", plist, "-d", "1", "-F", "pn"]))
    complete = bool(stdout)  # lsof gave nothing for live processes: it could not be read
    holder = {}  # pid -> (task id, output path)
    for pid, names in stdout.items():
        for n in names:
            m = _TASK_OUT.search(n)
            if m:
                holder[pid] = (m.group(1), n)
    shells: dict = {}
    for pid, (tid, path) in holder.items():
        if holder.get(procs[pid][0], (None,))[0] == tid:
            continue  # its parent holds the same task: not the top of that task
        pids, todo = [], [pid]
        while todo:
            p = todo.pop()
            pids.append(p)
            todo.extend(kids.get(p, []))
        top = procs[pid]
        shells[tid] = {"id": tid, "pid": pid, "pids": sorted(pids), "output": path,
                       "command": command_of(top[2])[:500], "age_s": top[1],
                       "ports": [], "cwd": ""}
    if not shells:
        return {"ok": True, "complete": complete, "shells": {}}
    every = ",".join(str(p) for s in shells.values() for p in s["pids"])
    listen = parse_lsof(run([LSOF, "-nP", "-a", "-p", every, "-iTCP", "-sTCP:LISTEN", "-F", "pn"]))
    cwds = parse_lsof(run([LSOF, "-nP", "-a", "-p", every, "-d", "cwd", "-F", "pn"]))
    for s in shells.values():
        ports = sorted({p for pid in s["pids"] for p in map(_port, listen.get(pid, [])) if p})
        s["ports"] = ports
        lead = next((pid for pid in s["pids"] if listen.get(pid)), s["pids"][-1])
        s["cwd"] = (cwds.get(lead) or cwds.get(s["pid"]) or [""])[0]
    return {"ok": True, "complete": complete, "shells": shells}


def merge(held: list, seen: dict, now: float, server_after_s: float = SERVER_AFTER_S,
          finished_unseen: bool = False) -> list:
    """Each piece of background work the conversation started and has not ended (holds.scan's
    "background"), joined to its live processes by task id and classified.
    finished_unseen: the process tree was read completely (observe's "complete"), so a
    background command with no live process has ended and is left out. The transcript alone
    cannot say so: Claude Code writes a task's end into it only when a later turn reads the
    result, and a killed task may never get one (PromoBot, Dec 9: its download was killed
    at 4:59 AM, the fleet held its approved clear for it from 6:07 AM)."""
    out = []
    for b in held or []:
        s = (seen or {}).get(str(b.get("id"))) or {}
        if finished_unseen and not s and (b.get("kind") or "command") == "command":
            continue
        item = {"id": b.get("id"), "kind": b.get("kind") or "command", "name": b.get("name"),
                "command": b.get("command") or s.get("command") or "",
                "started": b.get("started"), "output": b.get("output") or s.get("output") or "",
                "ports": s.get("ports") if s else None, "pid": s.get("pid"),
                "cwd": s.get("cwd") or "", "seen": bool(s)}
        if item["started"] is None and s.get("age_s") is not None:
            item["started"] = now - s["age_s"]
        item.update(classify(item, now, server_after_s))
        out.append(item)
    return out


def from_shells(seen: dict, now: float, server_after_s: float = SERVER_AFTER_S) -> list:
    """Every live background shell of the process, classified (no transcript needed)."""
    out = []
    for s in (seen or {}).values():
        item = {"id": s.get("id"), "kind": "command", "name": "", "command": s.get("command") or "",
                "started": (now - s["age_s"]) if s.get("age_s") is not None else None,
                "output": s.get("output") or "", "ports": s.get("ports") or [], "pid": s.get("pid"),
                "cwd": s.get("cwd") or "", "seen": True}
        item.update(classify(item, now, server_after_s))
        out.append(item)
    out.sort(key=lambda x: (x.get("started") or 0, str(x.get("id"))))
    return out
