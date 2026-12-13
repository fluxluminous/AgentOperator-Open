"""Sessions on the fleet's other Macs, reached over ssh the way fleet.py does it.

Machines come from ~/.agentoperator/fleet/hosts.json ({name: {"ssh": target}}). One ssh
call per machine (`probe`) returns its live Claude sessions, tmux panes, process tree,
persona registry and $HOME; ssh connections are multiplexed (ControlMaster) so later
calls are quick. Relay to a remote session types with `tmux send-keys` over ssh and
streams the remote JSONL with `tail -F` over one long-lived ssh.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import platform
import re
import shlex
import time
from datetime import datetime, timezone
from pathlib import Path

from . import outofusage as _outofusage, procs, site
from .clearhold import parse as parse_selfclear
from .macplaces import NET_SECTION as _NET_SECTION, parse_net as _parse_net
from .relay import Tmux
from .transcript import _iso_ms

log = logging.getLogger("fleetvoice.remote")

HOME = Path.home()
HOSTS = HOME / ".agentoperator" / "fleet" / "hosts.json"
SSH_OPTS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-o", "ServerAliveInterval=15",
            "-o", "ControlMaster=auto", "-o", f"ControlPath={HOME}/.ssh/fv-%C", "-o", "ControlPersist=120"]
# Login shells on the other Macs do not always have ~/.local/bin (claude) on PATH.
PRELUDE = 'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; '


# Default emoji per machine, from voice/config/site.json "machine_emoji" (personal, gitignored).
DEFAULT_EMOJI: dict[str, str] = {str(k): str(v) for k, v in (site.SITE.get("machine_emoji") or {}).items()}


def _machines_cfg(config_dir: Path) -> dict:
    try:
        d = json.loads((Path(config_dir) / "machines.json").read_text())
        return d if isinstance(d, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def machine_emoji(config_dir: Path) -> dict[str, str]:
    """{machine: emoji}; config/machines.json {"emoji": {...}} overrides the defaults."""
    out = dict(DEFAULT_EMOJI)
    out.update({k: str(v) for k, v in (_machines_cfg(config_dir).get("emoji") or {}).items()})
    return out


def machine_display(config_dir: Path) -> dict[str, str]:
    """{machine: display name}; defaults to the machine name."""
    return {k: str(v) for k, v in (_machines_cfg(config_dir).get("display") or {}).items() if str(v).strip()}


def set_machine(config_dir: Path, machine: str, display: str | None = None, emoji: str | None = None,
                reset: bool = False) -> dict:
    """Update (or reset) one machine's display name and emoji in config/machines.json."""
    path = Path(config_dir) / "machines.json"
    cfg = _machines_cfg(config_dir)
    em = dict(cfg.get("emoji") or {})
    dn = dict(cfg.get("display") or {})
    if reset:
        em.pop(machine, None)
        dn.pop(machine, None)
    else:
        if emoji is not None:
            emoji = emoji.strip()[:16]
            if emoji and emoji != DEFAULT_EMOJI.get(machine):
                em[machine] = emoji
            else:
                em.pop(machine, None)
        if display is not None:
            display = " ".join(display.split())[:40]
            if display and display != machine:
                dn[machine] = display
            else:
                dn.pop(machine, None)
    cfg["emoji"], cfg["display"] = em, dn
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(cfg, indent=2, ensure_ascii=False))
    os.replace(tmp, path)
    return cfg


def this_machine() -> str:
    return platform.node().split(".")[0].lower()


def load_hosts(path: Path = HOSTS) -> dict[str, str]:
    try:
        d = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError):
        return {}
    return {name: e["ssh"] for name, e in d.items()
            if isinstance(e, dict) and e.get("ssh") and name != this_machine()}


# Remote deadline. Killing the local ssh on a timeout does NOT stop the remote command: with
# no tty it gets no hangup, and `A=$(claude agents --json)` never writes, so it never sees
# SIGPIPE. On bluemac (2026-11-13/14) `claude agents --json` blocked in a Keychain lookup
# (SecItemCopyMatching waiting on securityd) and 1,691 of them piled up, one per poll.
# This perl watchdog (macOS has no `timeout`) runs the command in its own process group and
# kills the whole group (TERM, then KILL) at the deadline, whether or not ssh is still there.
# The child gets its own group from both sides (child and parent call setpgid, so there is no
# moment where it is still in ours), and a group is signalled only when it is the child's own:
# its pgid equals its pid, is above 1, and is not the watchdog's own group. Otherwise only the
# child itself is signalled (2026-11-19: never a group that is not its own).
WATCHDOG = ('$t=shift; $me=getpgrp(0); $p=fork; defined $p or exit 125; '
            'if(!$p){setpgrp(0,0); exec @ARGV; exit 127} '
            'setpgrp($p,$p); '
            'sub who{my $g=getpgrp($p); ($p>1 && $g==$p && $g!=$me && $g>1) ? -$p : $p} '
            '$SIG{ALRM}=sub{my $w=who(); kill "TERM",$w; sleep 2; kill "KILL",$w; exit 124}; '
            'alarm $t; waitpid($p,0); exit($? & 127 ? 128+($? & 127) : $? >> 8)')


def remote_command(script: str, deadline: float | None = None) -> str:
    """The command line ssh runs remotely: a login zsh, under the watchdog when `deadline` (s)."""
    cmd = "zsh -lc " + shlex.quote(PRELUDE + script)
    if deadline is None:
        return cmd
    return f"/usr/bin/perl -e {shlex.quote(WATCHDOG)} {max(1, math.ceil(deadline))} {cmd}"


def ssh_argv(target: str, script: str, deadline: float | None = None) -> list[str]:
    """`deadline` (s) bounds the remote side; leave it None only for deliberately long-lived
    commands (the `tail -F` stream), which the caller kills and which then die on SIGPIPE."""
    return ["ssh", *SSH_OPTS, target, remote_command(script, deadline)]


def remote_deadline(timeout: float) -> float:
    """The remote side outlives the local timeout by a little, so a slow but healthy reply
    still arrives, and never by much."""
    return timeout + 2


async def ssh(target: str, script: str, timeout: float = 10,
              deadline: float | None = None) -> tuple[int, str]:
    """Run a script on another Mac. `timeout` bounds the wait here; `deadline` (default: a
    little past timeout) bounds the remote side. Pass a longer deadline for a fleet action
    that should still finish there after we stop waiting (a restart, a new session)."""
    try:
        p = await asyncio.create_subprocess_exec(*ssh_argv(target, script, deadline or remote_deadline(timeout)),
                                                 stdin=asyncio.subprocess.DEVNULL,
                                                 stdout=asyncio.subprocess.PIPE,
                                                 stderr=asyncio.subprocess.PIPE)
        out, err = await procs.communicate(p, timeout)  # killed, reaped and closed on a timeout or cancel
    except asyncio.TimeoutError:
        return 124, "ssh timeout"
    except OSError as e:
        return 1, str(e)
    text = out.decode("utf-8", "replace")
    if p.returncode != 0 and not text.strip():
        text = err.decode("utf-8", "replace")
    return p.returncode or 0, text


# @@HIM: his newest turn per session (the "My latest interaction" sort). Only the last `window`
# bytes of each transcript are read: an agent that writes more than that after his message (browser
# and video work, Dec 9, 2026: PromoBot wrote over 4 MB in six minutes) hides it from this tail.
# The bridge keeps every time it has seen (himmarks.py), so the probe only has to catch a turn once,
# and a session it never found gets one deeper look (deep_him_script) instead of a bigger window here.
HIM_WINDOW = 4000000
HIM_DEEP_WINDOW = 64000000
HIM_DEEP_MAX_SIDS = 8  # sessions per deeper look on one Mac
_SID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f-]{27}$")


def _him_section(sids_expr: str, window: int) -> str:
    return ('echo "@@HIM"; for s in ' + sids_expr + '; do '
            f'for f in ~/.claude/projects/*/$s.jsonl(N); do t=$(tail -c {int(window)} "$f" | grep -E \'"turnOrigin":"(human|sdk)"|"kind":"(channel|human)"\' '
            '| grep -vE \'"tool_result"|"isSidechain":true|"turnOrigin":"(scheduled|task_notification|system)"|\\[fleet\' '
            '| tail -1 | grep -oE \'"timestamp":"[^"]+"\' | tail -1); [ -n "$t" ] && echo "$s $t"; done; done 2>/dev/null; ')


def deep_him_script(sids: list[str], window: int = HIM_DEEP_WINDOW) -> str:
    """The deeper one-time look for sessions the probe never found his turn in: the same filter
    over the last `window` bytes, then the remote clock. Only well-formed session ids go in."""
    ok = [s for s in sids if _SID_RE.match(str(s))][:HIM_DEEP_MAX_SIDS]
    return _him_section(" ".join(ok) or "none", window) + 'echo "@@NOW"; date +%s'


# The live sessions come from Claude's own per-process records (~/.claude/sessions/<pid>.json,
# @@SESSIONS) and the process start times (@@STARTS), the same records `claude agents --json`
# reads. Starting the claude CLI reads the login keychain (about 2 `security` runs per call,
# measured 2026-11-18), and this probe runs every 10 s per Mac per bridge; bluemac's securityd
# kept crashing and each crash brought back the keychain password dialog. Reading the files
# needs no keychain. `claude agents --json` (@@AGENTS) stays only as the fallback for a Mac
# whose Claude Code has no sessions folder, and runs at most once per 10 minutes per Mac:
# its output is kept in ~/.cache/agentoperator/agents.json there and reused until then
# (a failed run keeps the last good output and still waits the 10 minutes).
# @@MTIMES is each live session's transcript mtime (its real last activity; `startedAt` is
# only when the process started) and @@NOW the remote clock, to correct for skew.
PROBE = ('if [ -d ~/.claude/sessions ]; then A=$(cat ~/.claude/sessions/*.json(N) /dev/null 2>/dev/null); '
         'echo "@@SESSIONS"; printf "%s\n" "$A"; echo "@@STARTS"; TZ=UTC ps -A -o pid=,lstart=; '
         'else C=~/.cache/agentoperator; F=($C/agents.json(Nmm-10)); if (( ! $#F )); then mkdir -p $C; '
         'claude agents --json >$C/agents.tmp.$$ 2>/dev/null; if [ -s $C/agents.tmp.$$ ]; then '
         'mv -f $C/agents.tmp.$$ $C/agents.json; else rm -f $C/agents.tmp.$$; touch $C/agents.json; fi; fi; '
         'A=$(cat $C/agents.json 2>/dev/null); echo "@@AGENTS"; printf "%s\n" "$A"; fi; '
         'echo "@@MTIMES"; for s in $(printf "%s" "$A" | grep -oE "[0-9a-f]{8}-[0-9a-f-]{27}"); do '
         'for f in ~/.claude/projects/*/$s.jsonl(N); do stat -f "%m %N" "$f"; done; done 2>/dev/null; '
         + _him_section('$(printf "%s" "$A" | grep -oE "[0-9a-f]{8}-[0-9a-f-]{27}")', HIM_WINDOW)
         # an agent that cannot work now: its newest reply is the usage-limit or sign-in line (outofusage.py)
         + _outofusage.PROBE_SECTION +
         'echo "@@NOW"; date +%s; '
         'echo "@@NAMESRC"; grep -HoE \'"nameSource":"[a-z]+"\' ~/.claude/sessions/*.json(N) /dev/null 2>/dev/null; '
         'echo "@@RC"; grep -c \'"bridgeSessionId":"[^"]\' ~/.claude/sessions/*.json(N) /dev/null 2>/dev/null; '
         'echo "@@PANES"; tmux list-panes -a -F "#{pane_pid}\t#{pane_id}\t#{automatic-rename}\t#{window_name}\t#{session_name}" 2>/dev/null; '
         'echo "@@PS"; ps -A -o pid=,ppid=; '
         'echo "@@PERSONAS"; cat ~/.agentoperator/fleet/personas.json 2>/dev/null; echo; '
         # open self clears: an approved one that waits shows on its row (clearhold.py, Dec 9)
         'echo "@@SELFCLEAR"; cat ~/.agentoperator/fleet/self-clear.json 2>/dev/null; echo; '
         # where the Mac is (macplaces.py, Dec 10): gateway, its ARP entry and the tailnet address;
         # kernel table reads only, never the Wi-Fi name or Location (those prompt)
         + _NET_SECTION +
         'echo "@@HOME"; echo "$HOME"')


SKEW_TOLERANCE = 5.0  # seconds; a smaller remote-vs-local clock gap is left alone

_START_FMT = "%a %b %d %H:%M:%S %Y"  # `ps -o lstart` and Claude's "procStart", both in UTC here
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")


def _start_epoch(text: str) -> float | None:
    try:
        return datetime.strptime(" ".join(text.split()), _START_FMT).replace(tzinfo=timezone.utc).timestamp()
    except (TypeError, ValueError):
        return None


def parse_starts(lines: list[str]) -> dict[int, float | None]:
    """{pid: start time (epoch s, None if unreadable)} for every running process, from
    `TZ=UTC ps -A -o pid=,lstart=`."""
    out: dict[int, float | None] = {}
    for line in lines:
        pid, _, rest = line.strip().partition(" ")
        if pid.isdigit():
            out[int(pid)] = _start_epoch(rest)
    return out


def parse_records(text: str) -> list[dict]:
    """The JSON objects in the concatenated ~/.claude/sessions/*.json files (written without
    a trailing newline, so they arrive back to back). A damaged file is skipped."""
    dec = json.JSONDecoder()
    out: list[dict] = []
    i = text.find("{")
    while 0 <= i < len(text):
        try:
            obj, end = dec.raw_decode(text, i)
        except json.JSONDecodeError:
            i = text.find("{", i + 1)
            continue
        if isinstance(obj, dict):
            out.append(obj)
        i = text.find("{", end)
    return out


# pilesum.SUMMARY_ROOT's last part. A `claude -p` writes its per-process record with kind
# "interactive" (seen 2026-12-05, entrypoint "sdk-cli"), so the kind alone does not keep it out.
SUMMARY_DIR = "ao-pile-summary"
# The daily audit's own `claude -p` (voice/scripts/daily_audit.py AUDIT_DIR), once a day at 8 AM.
AUDIT_DIR = "ao-daily-audit"
HIDDEN_DIRS = (SUMMARY_DIR, AUDIT_DIR)


def summary_call(cwd) -> bool:
    """A process working in a pile summary's folder (pilesum.py run_claude) or the daily audit's
    (daily_audit.py), on this Mac or another: never a session."""
    parts = str(cwd or "").replace("\\", "/").split("/")
    return any(d in parts for d in HIDDEN_DIRS)


def agents_from_records(records: list[dict], starts: dict[int, float | None]) -> list[dict]:
    """What `claude agents --json` prints, built from the same per-process records, without
    starting the claude CLI (which reads the keychain). Mirrors Claude Code 2.1.323's
    printAgentsJson for these records: running processes only (a record whose process start
    differs is a reused pid), interactive and background kinds, parked jobs left out, status
    reported as idle / waiting / busy, oldest first."""
    out: list[dict] = []
    seen: set[int] = set()
    for r in records:
        pid = r.get("pid")
        if not isinstance(pid, int) or isinstance(pid, bool) or pid in seen or pid not in starts:
            continue
        want = _start_epoch(r["procStart"]) if isinstance(r.get("procStart"), str) else None
        have = starts[pid]
        if want is not None and have is not None and abs(want - have) > 1:
            continue
        kind = r.get("kind")
        if kind not in ("interactive", "bg") or r.get("parkedJobId") is not None:
            continue
        if summary_call(r.get("cwd")):
            continue  # a pile summary's own `claude -p` (pilesum.py): never a session, on any Mac
        seen.add(pid)
        a: dict = {"pid": pid, "cwd": r.get("cwd"), "kind": "background" if kind == "bg" else "interactive",
                   "startedAt": r.get("startedAt")}
        if r.get("sessionId"):
            a["sessionId"] = r["sessionId"]
        name = _CONTROL.sub("", r["name"]).strip() if isinstance(r.get("name"), str) else ""
        if name:
            a["name"] = name
        status = r.get("status")
        if status:
            a["status"] = status if status in ("idle", "waiting") else "busy"
            if status == "waiting" and r.get("waitingFor"):
                a["waitingFor"] = r["waitingFor"]
        if r.get("nameSource"):
            a["nameSource"] = r["nameSource"]
        out.append(a)
    out.sort(key=lambda a: a["startedAt"] if isinstance(a["startedAt"], (int, float)) else 0)
    return out


# Is a session busy? A relay asks this every 2 s while it waits for a turn to end, the stop
# button and rename ask it too. It used to run `claude agents --json` over ssh, which reads
# the login keychain: about 130 runs a minute on bluemac until securityd crashed (2026-11-25,
# 6:20 PM) and the keychain came back locked. This reads the same per-process records
# instead (no keychain). @@NOSESSIONS: that Mac has no sessions folder; the caller then
# falls back to the CLI, rarely (AgentsCache).
AGENTS_PROBE = ('if [ -d ~/.claude/sessions ]; then echo "@@SESSIONS"; '
                'cat ~/.claude/sessions/*.json(N) /dev/null 2>/dev/null; echo; '
                'echo "@@STARTS"; TZ=UTC ps -A -o pid=,lstart=; else echo "@@NOSESSIONS"; fi')


def parse_agents_probe(out: str) -> list[dict] | None:
    """The live sessions from AGENTS_PROBE's output, or None when that Mac has no sessions
    folder (or the output is not the probe's)."""
    if "@@SESSIONS" not in out or "@@STARTS" not in out:
        return None
    recs, _, starts = out.partition("@@SESSIONS")[2].partition("@@STARTS")
    return agents_from_records(parse_records(recs), parse_starts(starts.splitlines()))


def _sections(out: str) -> dict[str, list[str]]:
    sec: dict[str, list[str]] = {}
    cur = None
    for line in out.splitlines():
        if line.startswith("@@") and line[2:].isalpha():
            cur = line[2:]
            sec[cur] = []
        elif cur:
            sec[cur].append(line)
    return sec


def _skew(sec: dict, now: float) -> float:
    """This Mac's clock minus the remote one (s), from @@NOW; 0 within SKEW_TOLERANCE."""
    try:
        skew = now - float((sec.get("NOW") or [""])[0].strip())
    except ValueError:
        return 0.0
    return 0.0 if abs(skew) < SKEW_TOLERANCE else skew  # ssh latency, not a clock difference


def parse_him(lines: list[str], skew: float) -> dict[str, int]:
    """@@HIM lines "<sid> \"timestamp\":\"<iso>\"": his newest turn per session, epoch ms on
    this Mac's clock (the remote clock corrected like mtimes)."""
    him: dict[str, int] = {}
    for line in lines:
        sid, _, rest = line.strip().partition(" ")
        m = re.search(r'"timestamp":"([^"]+)"', rest)
        t = _iso_ms(m.group(1)) if m else None
        if sid and t:
            him[sid] = max(him.get(sid, 0), t + int(skew * 1000))
    return him


async def deep_him(target: str, sids: list[str], timeout: float = 30) -> dict[str, int] | None:
    """The one-time deeper look (deep_him_script) on another Mac: {sid: his newest turn ms} for
    the sessions where it found one, or None when the Mac did not answer (look again later)."""
    rc, out = await ssh(target, deep_him_script(sids), timeout=timeout)
    if "@@HIM" not in out or "@@NOW" not in out:
        return None
    sec = _sections(out)
    return parse_him(sec.get("HIM", []), _skew(sec, time.time()))


def parse_probe(machine: str, out: str) -> dict:
    """Split the probe's sections (pure, unit tested)."""
    sec = _sections(out)
    if "AGENTS" in sec:  # the fallback: `claude agents --json` ran there
        try:
            agents = json.loads("\n".join(sec["AGENTS"]) or "[]")
        except json.JSONDecodeError:
            agents = []
    else:
        agents = agents_from_records(parse_records("\n".join(sec.get("SESSIONS", []))),
                                     parse_starts(sec.get("STARTS", [])))
    panes, windows = {}, {}
    from .relay import launch_name
    for line in sec.get("PANES", []):
        parts = line.split("\t", 4)
        if len(parts) >= 4 and parts[0].isdigit():
            panes[int(parts[0])] = parts[1]
            n = launch_name(parts[2], parts[3], parts[4] if len(parts) > 4 else "")
            if n:
                windows[parts[1]] = n
    parents = {}
    for line in sec.get("PS", []):
        a = line.split()
        if len(a) == 2 and a[0].isdigit() and a[1].isdigit():
            parents[int(a[0])] = int(a[1])
    try:
        reg = json.loads("\n".join(sec.get("PERSONAS", [])) or "{}")
        from .relay import persona_view
        personas = [persona_view(k, v) for k, v in reg.items() if isinstance(v, dict)]
    except (json.JSONDecodeError, AttributeError):
        reg, personas = {}, []
    from .claudeapp import parse_rc_counts
    home = (sec.get("HOME") or [""])[0].strip()
    now = time.time()
    skew = _skew(sec, now)
    mtimes: dict[str, int] = {}
    for line in sec.get("MTIMES", []):
        t, _, path = line.strip().partition(" ")
        sid = path.rsplit("/", 1)[-1].removesuffix(".jsonl")
        if t.isdigit() and sid:
            mtimes[sid] = max(mtimes.get(sid, 0), int((int(t) + skew) * 1000))
    him = parse_him(sec.get("HIM", []), skew)
    # @@NAMESRC: ".../sessions/<pid>.json:\"nameSource\":\"user\"": whether a human set the name
    # in Claude ("user") or it is Claude's auto name ("derived"); `claude agents` leaves it out.
    src: dict[int, str] = {}
    for line in sec.get("NAMESRC", []):
        m = re.search(r'/(\d+)\.json:"nameSource":"([a-z]+)"', line)
        if m:
            src[int(m.group(1))] = m.group(2)
    for a in agents if isinstance(agents, list) else []:
        if isinstance(a, dict) and a.get("pid") in src and not a.get("nameSource"):
            a["nameSource"] = src[a["pid"]]
    return {"machine": machine, "ok": True, "agents": [a for a in agents if isinstance(a, dict)],
            "panes": panes, "windows": windows, "parents": parents, "personas": personas,
            # the persona registry and which processes hold Remote Control (claudeapp.py)
            "registry": reg if isinstance(reg, dict) else {}, "rc": parse_rc_counts(sec.get("RC", [])),
            "home": home, "mtimes": mtimes, "him": him, "skew": skew, "ts": now,
            "selfclear": parse_selfclear("\n".join(sec.get("SELFCLEAR", []))),
            # out of usage or signed out, by session, and the quota cache's resets (outofusage.py)
            "out": _outofusage.parse_out(sec.get("OUT", []), skew),
            "quota": _outofusage.parse_quota("\n".join(sec.get("QUOTA", [])), skew),
            # gateway address already hashed (macplaces.prehash); absent from an older probe
            **({"net": _parse_net(sec["NET"])} if "NET" in sec else {})}


async def probe(machine: str, target: str, timeout: float = 8) -> dict:
    rc, out = await ssh(target, PROBE, timeout=timeout)
    if "@@SESSIONS" not in out and "@@AGENTS" not in out:
        return {"machine": machine, "ok": False, "error": out.strip()[-200:] or f"ssh exit {rc}",
                "agents": [], "ts": time.time()}
    return parse_probe(machine, out)


class RemoteTmux(Tmux):
    """tmux on another Mac, over ssh."""

    def __init__(self, target: str):
        super().__init__("tmux")
        self.target = target

    async def _run(self, *args: str, timeout: float = 8) -> tuple[int, str]:
        return await ssh(self.target, "tmux " + " ".join(shlex.quote(a) for a in args), timeout=timeout)


def remote_jsonl_path(home: str, cwd: str, session_id: str) -> str:
    from .transcript import project_slug
    return f"{home.rstrip('/')}/.claude/projects/{project_slug(cwd)}/{session_id}.jsonl"


class RemoteJsonlTail:
    """Streams new lines of a remote JSONL (`tail -F` over one ssh); same read_new()
    interface as relay.JsonlTail. Start it before typing so nothing is missed.

    The ssh dies whenever the other Mac drops off the network (sleep, Wi-Fi, a dead
    ControlMaster). It is then reopened, with backoff, from the byte it stopped at, so
    lines written meanwhile still arrive, once each. Before 2026-11-17 the reader just
    returned on EOF: bluemac was unreachable for 16 minutes and TideOS's follower read an
    empty stream from then on, so no reply reached the app (it sat on "Working")."""

    RETRY_FIRST = 1.0  # seconds before the first reopen attempt
    RETRY_MAX = 30.0  # seconds between reopen attempts, at most

    def __init__(self, target: str, path: str):
        self.target = target
        self.path = path
        self.proc = None
        self.reader = None
        self.buf: list[dict] = []
        self.last_growth = time.monotonic()
        self.offset: int | None = None  # bytes of the file consumed (whole lines only)
        self.reopens = 0
        self.closed = False

    async def start(self, timeout: float = 10) -> None:
        await self._spawn(timeout)
        self.reader = asyncio.create_task(self._read())

    async def _spawn(self, timeout: float = 10) -> None:
        """Start `tail` at self.offset (the end of the file the first time; the end too if
        the file is now shorter, ie replaced)."""
        q = shlex.quote(self.path)
        o = "" if self.offset is None else str(int(self.offset))
        script = (f'f={q}; s=$(wc -c < "$f" 2>/dev/null | tr -d " "); s=${{s:-0}}; o={o}; '
                  f'if [ -z "$o" ] || [ "$s" -lt "$o" ]; then o=$s; fi; '
                  f'echo "@@READY $o"; exec tail -c +$((o+1)) -F "$f" 2>/dev/null')
        proc = await asyncio.create_subprocess_exec(*ssh_argv(self.target, script),
                                                    stdout=asyncio.subprocess.PIPE,
                                                    stderr=asyncio.subprocess.DEVNULL)
        try:
            line = await asyncio.wait_for(proc.stdout.readline(), timeout=timeout)
            if not line.startswith(b"@@READY"):
                raise RuntimeError(f"remote tail did not start: {line[:120]!r}")
            self.offset = int(line.split()[1])
        except BaseException:
            await self._kill(proc)
            raise
        self.proc = proc

    async def _read(self) -> None:
        pending = b""
        while not self.closed:
            # Chunks, not readline: the offset stays exact and a huge line cannot overrun.
            chunk = await self.proc.stdout.read(1 << 16) if self.proc else b""
            if chunk:
                pending += chunk
                *lines, pending = pending.split(b"\n")
                for line in lines:
                    self.offset += len(line) + 1
                    self.last_growth = time.monotonic()
                    try:
                        rec = json.loads(line)
                    except (json.JSONDecodeError, UnicodeDecodeError):
                        continue
                    if isinstance(rec, dict):
                        self.buf.append(rec)
                continue
            # EOF: the ssh ended. A partial last line is read again whole after the reopen.
            pending = b""
            await self._reopen()

    async def _reopen(self) -> None:
        old, self.proc = self.proc, None
        if old is not None:
            await self._kill(old)
        log.warning("remote tail %s:%s lost at byte %s; reopening", self.target, self.path, self.offset)
        delay = self.RETRY_FIRST
        while not self.closed:
            await asyncio.sleep(delay)
            if self.closed:
                return
            try:
                await self._spawn()
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001 - the Mac is still away: try again later
                log.info("remote tail %s: reopen failed (%r); next try in %.0fs", self.target, e, delay)
                delay = min(self.RETRY_MAX, delay * 2)
                continue
            self.reopens += 1
            log.info("remote tail %s:%s reopened at byte %s", self.target, self.path, self.offset)
            return

    @staticmethod
    async def _kill(proc) -> None:
        await procs.reap(proc, wait=3)  # also closes our ends of its pipes

    def read_new(self, cap: int = 0) -> list[dict]:
        out, self.buf = self.buf, []
        return out

    async def close(self) -> None:
        self.closed = True
        if self.reader:
            self.reader.cancel()
        if self.proc:
            await self._kill(self.proc)


def on_local_clock(items: list[dict], skew: float) -> list[dict]:
    """History items of another Mac with "at": each item's time (ms) on this Mac's clock (its
    "ts" plus the measured skew, see parse_probe). The page orders and shows times by "at";
    "ts" stays as written (a reply's identity for read state). No skew: no "at"."""
    if not skew:
        return items
    out = []
    for it in items:
        ts = it.get("ts")
        try:
            ms = int(datetime.fromisoformat(str(ts).replace("Z", "+00:00")).timestamp() * 1000)
        except (TypeError, ValueError):
            out.append(it)
            continue
        out.append({**it, "at": ms + int(skew * 1000)})
    return out


async def remote_history_bytes(target: str, path: str, max_bytes: int = 3_000_000,
                               timeout: float = 30, tries: int = 2) -> bytes | None:
    """Last max_bytes of a remote transcript, b"" when the file is not there (a session with no
    history yet), None when the Mac could not be read (ssh down, timed out, a dead
    ControlMaster after the other Mac rebooted). One more try after a failure that came fast (a
    stale shared connection fails at once and the next ssh opens a fresh one); a read that ran
    out of time is not tried again (a slow link stays slow: a 2 MB tail of TIDEOS took 14 s).

    2026-11-19, TIDEOS on bluemac: one read timed out during a short network drop and the
    bridge answered an empty history, so the app showed "No history yet." over hours of
    conversation and redrew his recent messages under it out of order."""
    script = f"f={shlex.quote(path)}; [ -f \"$f\" ] || exit 3; tail -c {int(max_bytes)} \"$f\""
    got = await ssh_bytes(target, script, timeout=timeout, tries=tries)
    if got is None:
        return None
    rc, out = got
    return out if rc == 0 else b"" if rc == 3 else None


async def ssh_bytes(target: str, script: str, timeout: float = 30, tries: int = 2,
                    ok_codes: tuple[int, ...] = (0, 3)) -> tuple[int, bytes] | None:
    """Run a script on another Mac for its output as bytes: (exit code, stdout), or None when
    the Mac could not be read. A failure that came fast (a dead shared connection) is tried once
    more; one that ran out of time is not (see remote_history_bytes)."""
    rc, out = 255, b""
    for _ in range(max(1, tries)):
        try:
            p = await asyncio.create_subprocess_exec(
                *ssh_argv(target, script, remote_deadline(timeout)),
                stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        except OSError:
            return None
        try:
            out, _ = await procs.communicate(p, timeout)
        except asyncio.TimeoutError:
            return None
        rc = p.returncode
        if rc in ok_codes:
            return rc, out
    return None


async def remote_tail_bytes(target: str, path: str, max_bytes: int = 3_000_000) -> bytes:
    """Last max_bytes of a remote file (for transcript history)."""
    try:
        p = await asyncio.create_subprocess_exec(
            *ssh_argv(target, f"tail -c {int(max_bytes)} {shlex.quote(path)}", remote_deadline(20)),
            stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    except OSError:
        return b""
    try:
        out, _ = await procs.communicate(p, 20)
        return out
    except asyncio.TimeoutError:
        return b""


# ---------------------------------------------------------------- auto-update status per Mac
# Each Mac's fleet/updater.py writes this file; the app shows one line per machine.
UPDATE_STATUS = ".agentoperator/fleet/update-status.json"
UPDATE_FIELDS = ("commit", "subject", "updated_at", "checked_at", "ok", "state", "message", "note", "voice")


def parse_update_status(text: str) -> dict:
    """The updater's status file, trimmed to what the app shows; {} when absent or unreadable."""
    try:
        d = json.loads(text or "{}")
    except json.JSONDecodeError:
        return {}
    if not isinstance(d, dict):
        return {}
    out = {k: d[k] for k in UPDATE_FIELDS if k in d}
    if isinstance(out.get("voice"), dict):
        out["voice"] = {k: out["voice"].get(k) for k in ("state", "commit", "at", "message")}
    return out


def local_update_status(home: Path = HOME) -> dict:
    try:
        return parse_update_status((home / UPDATE_STATUS).read_text())
    except OSError:
        return {}


async def remote_update_status(target: str, timeout: float = 8) -> dict:
    """One machine's updater status over ssh; {"unreachable": True} when ssh fails."""
    rc, out = await ssh(target, f"cat ~/{UPDATE_STATUS} 2>/dev/null; true", timeout=timeout)
    if rc != 0:
        return {"unreachable": True}
    return parse_update_status(out.strip() or "{}")
