#!/usr/bin/env python3
"""Agent Outputs sync: copy files meant for a human, one way, from this Mac to another
Mac's Google Drive. Stdlib only; calls the system rsync and ssh.

Convention: an agent puts a file it wants the owner to see in
  ~/.agentoperator/for-owner/<AgentName>/...
and it appears in
  <remote_base>/<AgentName>/...   (workmac: My Drive/Agent Outputs/<AgentName>/)
Each first-level folder of the root is an agent; a new one is picked up with no config
edit. Files directly in the root are ignored (and reported by --status).

Ledger rules (the Drive side belongs to the owner once a file lands there):
- A ledger on this Mac records, per source file, the size, mtime and sha256 of the version
  last sent, when, and the destination name it was written as.
- Sent only when new (not in the ledger) or changed (hash differs; size and mtime are the
  cheap pre-check). A file whose ledger entry matches is never sent again, even if the
  Drive copy is gone: the owner's deletes, moves and renames stick.
- Changed file: the Drive copy we last wrote is still as we wrote it (same size, and same
  mtime or same sha256): replaced in place. Gone: the new version is written at that same
  name. Edited by the owner: never touched; the new version goes beside it as
  "name (agent update YYYY-MM-DD).ext" (" 2", " 3" on collisions).
- New file and something already sits at that name on the Drive (ledger lost, or the owner's own
  file): never overwritten; written beside the same way. If it is byte-for-byte our
  version already (a crashed run, a lost ledger), it is just recorded.
- Nothing is ever deleted or moved on either side; source files are never modified.
- Idle (nothing new or changed locally): no network at all. Otherwise one ssh call
  inspects every Drive path involved, then rsync (at most two calls) sends.
- Unreachable remote: exit 0, one log line at most once an hour. A lock stops overlaps.

  outputs_sync.py --local-dry-run   per-file action, contacting nothing
  outputs_sync.py --dry-run         per-file action after inspecting the remote (no copy)
  outputs_sync.py                   copy now (needs "enabled": true in the config)
  outputs_sync.py --status          last run, ledger size, last file sent, beside count
Flags: --config PATH (env AGENT_OUTPUTS_SYNC_CONFIG), --log PATH (env AGENT_OUTPUTS_SYNC_LOG),
--ledger PATH (or "ledger" in the config).
"""

from __future__ import annotations

import argparse
import fcntl
import fnmatch
import hashlib
import json
import os
import posixpath
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime
from pathlib import Path

FLEET_STATE = Path.home() / ".agentoperator" / "fleet"
DEFAULT_CONFIG = FLEET_STATE / "outputs-sync.json"
DEFAULT_LOG = FLEET_STATE / "outputs-sync.log"
DEFAULT_ROOT = "~/.agentoperator/for-owner"
LOG_CAP_BYTES = 2 * 1024 * 1024      # past this, the log moves to .log.1 (one old file kept)
QUIET_S = 3600                       # repeated warnings (unreachable, bad config): once an hour
RUN_DEADLINE_S = 240                 # whole run, so it ends before the next 5 minute tick
SSH_CONNECT_TIMEOUT_S = 5
DEFAULT_MAX_MB = 50
MTIME_SLACK_S = 1                    # remote mtime within this of the recorded one counts as equal
PRIVATE_DIRS = ("Documents", "Desktop", "Downloads")  # reading these can raise a macOS prompt

# Names, matched case-insensitively against each file or folder name.
SECRET_PATTERNS = ("*.env", ".env*", "*.pem", "*.key", "*.p12", "*.pfx", "*.keychain*",
                   "id_rsa*", "id_ed25519*", "id_ecdsa*", "*secret*", "*token*",
                   "*credential*", "*password*",
                   # Apple signing material (device ids, team ids, private keys)
                   "*.mobileprovision", "*.provisionprofile", "*.p8", "*.cer")
BUILD_DIRS = ("node_modules", "__pycache__", "venv", ".venv", "build", "dist", ".next",
              ".gradle", "DerivedData", ".tox", ".pytest_cache", ".mypy_cache")
BUILD_FILES = ("*.pyc", "*.pyo", "*.o", "*.class")

# Actions, as the dry runs print them.
A_NEW = "send new"
A_CHANGED = "send changed (replace in place, or write beside if the owner edited it)"
A_REPLACE = "replace in place"
A_RESEND = "send changed (Drive copy gone, written at the same name)"
A_BESIDE = "write beside (their edit kept)"
A_BESIDE_NEW = "write beside (a different file is already there)"
A_ADOPT = "record only (Drive already has this version)"
A_SKIP = "skip (already sent)"


class ConfigError(Exception):
    pass


# ---------------------------------------------------------------- config

def expand(p: str) -> str:
    return os.path.expanduser(os.path.expandvars(p))


def load_config(path: Path) -> dict:
    """Read and check the config. Raises ConfigError with one readable sentence."""
    try:
        raw = json.loads(Path(path).read_text())
    except FileNotFoundError:
        raise ConfigError(f"no config at {path}")
    except (OSError, ValueError) as e:
        raise ConfigError(f"config {path} is not readable JSON: {e}")
    if not isinstance(raw, dict):
        raise ConfigError("config must be a JSON object")
    cfg = {
        "enabled": raw.get("enabled") is True,
        "remote_host": str(raw.get("remote_host") or ""),
        "remote_base": str(raw.get("remote_base") or ""),
        "source_root": str(raw.get("source_root") or DEFAULT_ROOT),
        "ledger": str(raw.get("ledger") or ""),
        "max_file_mb": raw.get("max_file_mb", DEFAULT_MAX_MB),
        "excludes": raw.get("excludes") or [],
        "rsync": str(raw.get("rsync") or "/usr/bin/rsync"),
        "ssh": str(raw.get("ssh") or "ssh"),
        "timeout_s": raw.get("timeout_s", RUN_DEADLINE_S),
    }
    if not cfg["remote_base"]:
        raise ConfigError("remote_base is missing")
    if not isinstance(cfg["max_file_mb"], (int, float)) or cfg["max_file_mb"] <= 0:
        raise ConfigError("max_file_mb must be a positive number")
    if not isinstance(cfg["excludes"], list) or not all(isinstance(x, str) for x in cfg["excludes"]):
        raise ConfigError("excludes must be a list of name patterns")
    if not isinstance(cfg["timeout_s"], (int, float)) or cfg["timeout_s"] <= 0:
        raise ConfigError("timeout_s must be a positive number")
    root = os.path.normpath(expand(cfg["source_root"]))
    home = str(Path.home())
    for d in PRIVATE_DIRS:
        p = os.path.join(home, d)
        if root == p or root.startswith(p + os.sep):
            raise ConfigError(f"source_root must not be under ~/{d} (a background read there "
                              "can raise a macOS privacy prompt)")
    return cfg


def placeholder_base(cfg: dict) -> bool:
    return "ACCOUNT" in cfg["remote_base"]


# ---------------------------------------------------------------- exclusion rules

def _ci_match(name: str, patterns) -> bool:
    low = name.lower()
    return any(fnmatch.fnmatchcase(low, p.lower()) for p in patterns)


def name_reason(name: str, is_dir: bool, extra=()) -> str:
    """Why this file or folder name is skipped, or '' to keep it."""
    if any(ord(c) < 32 or ord(c) == 127 for c in name):
        return "control character in name"
    if _ci_match(name, SECRET_PATTERNS):
        return "secret-looking name"
    if name.startswith("."):
        return "dot folder" if is_dir else "dotfile"
    if is_dir and _ci_match(name, BUILD_DIRS):
        return "build or dependency folder"
    if not is_dir and _ci_match(name, BUILD_FILES):
        return "build artifact"
    if extra and _ci_match(name, extra):
        return "excluded by config"
    return ""


def human(n: float) -> str:
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.1f} {unit}"
        n /= 1024
    return f"{n:.1f} GB"


def when(ts: float) -> str:
    return datetime.fromtimestamp(ts).strftime("%Y-%m-%d %-I:%M %p")


def scan(source: str, max_bytes: int, extra=()) -> tuple:
    """Walk one folder without following symlinks. Returns (candidates, skipped):
    candidates [(rel, size, mtime)], skipped [(rel, reason)]. A skipped folder is listed
    once (with a trailing /) and not walked."""
    root = Path(expand(source))
    cands, skipped = [], []
    if os.path.lexists(root / ".git"):
        return [], [(".", "source is a code repo (holds .git)")]

    def walk(d: str, rel: str) -> None:
        try:
            with os.scandir(d) as it:
                entries = sorted(it, key=lambda e: e.name)
        except OSError as e:
            skipped.append((rel + "/" if rel else ".", f"unreadable ({e.strerror})"))
            return
        for e in entries:
            r = f"{rel}/{e.name}" if rel else e.name
            try:
                if e.is_symlink():
                    broken = not os.path.exists(e.path)
                    skipped.append((r, "broken symlink" if broken else "symlink (not followed)"))
                    continue
                if e.is_dir(follow_symlinks=False):
                    why = name_reason(e.name, True, extra)
                    if not why and os.path.lexists(os.path.join(e.path, ".git")):
                        why = "code repo (holds .git)"
                    if why:
                        skipped.append((r + "/", why))
                    else:
                        walk(e.path, r)
                    continue
                if not e.is_file(follow_symlinks=False):
                    skipped.append((r, "not a regular file (socket, device or pipe)"))
                    continue
                why = name_reason(e.name, False, extra)
                st = e.stat(follow_symlinks=False)
                if not why and st.st_size > max_bytes:
                    why = f"too large ({human(st.st_size)})"
                if why:
                    skipped.append((r, why))
                else:
                    cands.append((r, st.st_size, st.st_mtime))
            except OSError as err:
                skipped.append((r, f"unreadable ({err.strerror})"))

    walk(str(root), "")
    return cands, skipped


def scan_root(root: str, max_bytes: int, extra=()) -> tuple:
    """The for-owner root: each first-level folder is an agent. Returns (agents, files,
    skipped, loose): agents [name], files [(agent/rel, size, mtime)], skipped
    [(path, reason)], loose [names of files sitting directly in the root (ignored)]."""
    base = Path(expand(root))
    agents, files, skipped, loose = [], [], [], []
    try:
        with os.scandir(base) as it:
            entries = sorted(it, key=lambda e: e.name)
    except OSError as e:
        return [], [], [(".", f"source root unreadable ({e.strerror})")], []
    for e in entries:
        if e.is_symlink():
            skipped.append((e.name, "symlink (not followed)"))
            continue
        if e.is_dir(follow_symlinks=False):
            why = name_reason(e.name, True, extra)
            if why:
                skipped.append((e.name + "/", why))
                continue
            agents.append(e.name)
            c, s = scan(e.path, max_bytes, extra)
            files += [(f"{e.name}/{r}", sz, mt) for r, sz, mt in c]
            skipped += [(f"{e.name}/{r}" if r != "." else e.name + "/", why) for r, why in s]
        elif e.name.startswith("."):
            skipped.append((e.name, "dotfile"))
        else:
            loose.append(e.name)
            skipped.append((e.name, "directly in the root, not in an agent folder (ignored)"))
    return agents, files, skipped, loose


def _ci_glob(p: str) -> str:
    """An rsync pattern that matches case-insensitively: 'key' -> '[kK][eE][yY]'."""
    return "".join(f"[{c.lower()}{c.upper()}]" if c.isalpha() else c for c in p)


def rsync_filters(extra=(), max_bytes: int = DEFAULT_MAX_MB << 20) -> list:
    """The same rules as rsync arguments: a second layer under the Python file list."""
    args = ["--exclude=.*"]
    for p in SECRET_PATTERNS + BUILD_FILES + tuple(extra):
        args.append(f"--exclude={_ci_glob(p)}")
    for d in BUILD_DIRS:
        args += [f"--exclude={_ci_glob(d)}/", f"--exclude=**/{_ci_glob(d)}/**",
                 f"--exclude={_ci_glob(d)}/**"]
    args += ["--exclude=**/.*/**", "--exclude=.*/**", f"--max-size={int(max_bytes)}"]
    return args


def sha256(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def split_ext(name: str) -> tuple:
    """'report.final.pdf' -> ('report.final', '.pdf'); 'README' -> ('README', '')."""
    stem, dot, ext = name.rpartition(".")
    if not dot or not stem:
        return name, ""
    return stem, "." + ext


def beside_parts(rel: str, day: str) -> tuple:
    """'Op/a/report.pdf' -> ('Op/a/report (agent update 2026-11-25)', '.pdf')."""
    d, name = posixpath.split(rel)
    stem, ext = split_ext(name)
    pre = f"{stem} (agent update {day})"
    return (posixpath.join(d, pre) if d else pre), ext


def beside_name(rel: str, day: str, n: int = 1) -> str:
    """'Op/a/report.pdf' -> 'Op/a/report (agent update 2026-11-25).pdf'; n>1 gives
    'Op/a/report (agent update 2026-11-25) 2.pdf'. No extension: the suffix goes last."""
    pre, ext = beside_parts(rel, day)
    return f"{pre}{'' if n == 1 else f' {n}'}{ext}"


# The one remote inspection: for each path, its state and the first free "beside" name.
# p DEST OLD_SIZE OLD_MTIME CUR_SIZE CUR_MTIME BESIDE_PREFIX BESIDE_EXT prints
#   "<M|D|F size mtime hash> <n|=n>"
# M missing, D exists but is not a plain file, F a file (hash only when its size matches a
# version we know and its mtime does not, so the common case reads no file content).
# n: first free beside number; "=n": beside name n already holds the current version.
PROBE_FUNCS = r"""
near() { d=$(( $1 - $2 )); [ "$d" -le 1 ] && [ "$d" -ge -1 ]; }
p() {
  if [ -L "$1" ]; then r=D
  elif [ -f "$1" ]; then
    s=$(stat -f '%z %m' "$1" 2>/dev/null) || s="x x"
    z=${s% *}; m=${s#* }; h=-
    if { [ "$z" = "$2" ] && ! near "$m" "$3"; } || { [ "$z" = "$4" ] && ! near "$m" "$5"; }; then
      h=$(shasum -a 256 "$1" 2>/dev/null | cut -c1-64); [ -n "$h" ] || h=-
    fi
    r="F $z $m $h"
  elif [ -e "$1" ]; then r=D
  else r=M; fi
  n=1; c="$6$7"
  while [ -e "$c" ] || [ -L "$c" ]; do
    if [ -f "$c" ] && [ ! -L "$c" ] && [ "$(stat -f '%z' "$c" 2>/dev/null)" = "$4" ] \
       && near "$(stat -f '%m' "$c" 2>/dev/null || echo 0)" "$5"; then n="=$n"; break; fi
    n=$((n + 1)); c="$6 $n$7"
  done
  echo "$r $n"
}
"""


# ---------------------------------------------------------------- runner

class Runner:
    def __init__(self, cfg: dict, config_path: Path, log_path: Path, out=sys.stdout,
                 ledger_path=None):
        self.cfg = cfg
        self.config_path = Path(config_path)
        self.log_path = Path(log_path)
        self.state_path = self.log_path.with_name(self.log_path.stem + "-state.json")
        self.lock_path = self.log_path.with_name(self.log_path.stem + ".lock")
        lp = ledger_path or (cfg or {}).get("ledger") or ""
        self.ledger_path = (Path(expand(lp)) if lp else
                            self.log_path.with_name(self.log_path.stem + "-ledger.json"))
        self.out = out
        self.max_bytes = int(cfg["max_file_mb"] * 1024 * 1024) if cfg else DEFAULT_MAX_MB << 20

    # ------------------------------------------------------------ log + state
    def log(self, msg: str) -> None:
        try:
            self.log_path.parent.mkdir(parents=True, exist_ok=True)
            if self.log_path.exists() and self.log_path.stat().st_size > LOG_CAP_BYTES:
                os.replace(self.log_path, str(self.log_path) + ".1")
            stamp = datetime.now().strftime("%Y-%m-%d %I:%M:%S %p")
            with open(self.log_path, "a", encoding="utf-8") as f:
                f.write(f"{stamp} {msg}\n")
        except OSError:
            pass

    def _read_json(self, path: Path) -> dict:
        try:
            s = json.loads(path.read_text())
            return s if isinstance(s, dict) else {}
        except (OSError, ValueError):
            return {}

    def _write_json(self, path: Path, data: dict) -> None:
        """Atomic: write a temp file beside it, fsync, rename."""
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=str(path.parent))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=1, sort_keys=True, ensure_ascii=False)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    def state(self) -> dict:
        return self._read_json(self.state_path)

    def save_state(self, s: dict) -> None:
        try:
            self._write_json(self.state_path, s)
        except OSError:
            pass

    def log_quietly(self, key: str, msg: str) -> None:
        """Log msg at most once per QUIET_S for this key."""
        s = self.state()
        quiet = s.setdefault("quiet", {})
        if time.time() - float(quiet.get(key, 0)) >= QUIET_S:
            quiet[key] = time.time()
            self.save_state(s)
            self.log(msg)

    # ------------------------------------------------------------ ledger
    def load_ledger(self, quarantine: bool = False) -> dict:
        """{"files": {src: entry}, "beside_count": n, "last_sent": {...}}. Missing or
        corrupt reads as empty; that is safe because a file not in the ledger never
        overwrites anything on the Drive. With quarantine, a corrupt one is moved aside."""
        empty = {"version": 1, "files": {}, "beside_count": 0, "last_sent": None}
        try:
            raw = self.ledger_path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return empty
        except OSError:
            return empty
        try:
            led = json.loads(raw)
            if not isinstance(led, dict) or not isinstance(led.get("files"), dict):
                raise ValueError("not a ledger")
        except ValueError:
            if quarantine:
                aside = f"{self.ledger_path}.corrupt-{datetime.now().strftime('%Y%m%d-%H%M%S')}"
                try:
                    os.replace(self.ledger_path, aside)
                except OSError:
                    pass
                self.log(f"ledger unreadable, moved to {aside}; starting empty (nothing on the "
                         "Drive will be overwritten)")
            return empty
        led.setdefault("beside_count", 0)
        led.setdefault("last_sent", None)
        return led

    def save_ledger(self, led: dict) -> None:
        self._write_json(self.ledger_path, led)

    # ------------------------------------------------------------ remote paths
    def remote(self) -> bool:
        return bool(self.cfg["remote_host"])

    def base_path(self) -> str:
        """Remote base as the remote shell should see it: '~/x' becomes 'x' (ssh starts in
        the home folder), so it can be quoted. Locally it is expanded."""
        b = self.cfg["remote_base"].rstrip("/")
        if not self.remote():
            return expand(b)
        if b == "~":
            return "."
        return b[2:] if b.startswith("~/") else b

    def q(self, path: str) -> str:
        """Quote a path for the remote shell (the macOS rsync client passes remote paths
        and option values through to it as is). Local paths are not quoted."""
        return shlex.quote(path) if self.remote() else path

    def ssh_cmd(self) -> list:
        return [*shlex.split(self.cfg["ssh"]), "-o", "BatchMode=yes",
                "-o", f"ConnectTimeout={SSH_CONNECT_TIMEOUT_S}",
                "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2"]

    def rsync_cmd(self, stage: str, list_file: str, ignore_existing: bool, dry: bool = False) -> list:
        c = [self.cfg["rsync"], "--times", "--from0", f"--files-from={list_file}",
             "--partial-dir=.rsync-partial", "--timeout=60", "--no-motd",
             "--out-format=%n"]
        # Not -a: no owners, groups or permissions, no -l/-L (no symlinks at all), never
        # --delete, --remove-source-files, --backup or --update. Which names may be written
        # is decided by the ledger; --ignore-existing guards new names against a race.
        if dry:
            c.append("--dry-run")
        if ignore_existing:
            c.append("--ignore-existing")
        c += rsync_filters(self.cfg["excludes"], self.max_bytes)
        if self.remote():
            c += ["-e", " ".join(shlex.quote(a) for a in self.ssh_cmd())]
        dest = self.base_path() + "/"
        c += [stage.rstrip("/") + "/",
              f"{self.cfg['remote_host']}:{self.q(dest)}" if self.remote() else dest]
        return c

    # ------------------------------------------------------------ plan (local only)
    def plan_local(self, led: dict) -> tuple:
        """Scan the root and compare with the ledger, reading content only when size or
        mtime moved. Returns (work, unchanged, skipped, loose, agents, dirty):
        work [{"src","size","mtime","sha","entry"}] (entry None = new)."""
        agents, files, skipped, loose = scan_root(self.cfg["source_root"], self.max_bytes,
                                                  self.cfg["excludes"])
        root = Path(expand(self.cfg["source_root"]))
        work, unchanged, dirty = [], [], False
        for rel, size, mtime in files:
            e = led["files"].get(rel)
            if e and e.get("size") == size and mtime in (e.get("mtime"), e.get("seen_mtime")):
                unchanged.append(rel)
                continue
            try:
                h = sha256(str(root / rel))
            except OSError as err:
                skipped.append((rel, f"unreadable ({err.strerror})"))
                continue
            if e and e.get("sha256") == h:
                e["seen_mtime"] = mtime     # touched, same content: remember, never resend
                dirty = True
                unchanged.append(rel)
                continue
            work.append({"src": rel, "size": size, "mtime": mtime, "sha": h, "entry": e})
        return work, unchanged, skipped, loose, agents, dirty

    # ------------------------------------------------------------ inspect (one call)
    def probe(self, work: list, day: str, mkdir_agents=(), deadline: float = 0):
        """One shell run on the remote (ssh, script on stdin) that inspects every path in
        work. Returns (results, unreachable, error); results[i] is a dict or None."""
        base = self.base_path()
        lines = ["set +e", PROBE_FUNCS]
        if mkdir_agents:
            parent = posixpath.dirname(base) or "."
            lines.append(f"[ -d {shlex.quote(parent)} ] || {{ echo 'remote_base parent folder "
                         f"is missing' >&2; exit 3; }}")
            lines.append("mkdir -p " + " ".join(shlex.quote(f"{base}/{a}") for a in mkdir_agents)
                         + " || exit 4")
        for w in work:
            e = w["entry"]
            dest = e["dest"] if e else w["src"]
            pre, ext = beside_parts(w["src"], day)
            osz, omt = (str(e["size"]), str(int(e["mtime"]))) if e else ("-", "0")
            args = [f"{base}/{dest}", osz, omt, str(w["size"]), str(int(w["mtime"])),
                    f"{base}/{pre}", ext]
            lines.append("p " + " ".join(shlex.quote(a) for a in args))
        script = "\n".join(lines) + "\n"
        cmd = ([*self.ssh_cmd(), self.cfg["remote_host"], "/bin/sh -s"] if self.remote()
               else ["/bin/sh", "-s"])
        left = 60 if not deadline else max(5, deadline - time.time())
        try:
            r = subprocess.run(cmd, input=script, capture_output=True, text=True,
                               timeout=min(120, left))
        except subprocess.TimeoutExpired:
            return None, True, "inspection timed out"
        except OSError as e:
            return None, True, str(e)
        if self.remote() and r.returncode == 255:
            return None, True, (r.stderr.strip().splitlines() or ["ssh failed"])[-1]
        if r.returncode != 0:
            return None, False, (r.stderr.strip().splitlines() or [f"exit {r.returncode}"])[-1]
        out = r.stdout.splitlines()
        res = []
        for i in range(len(work)):
            res.append(self._parse_probe(out[i]) if i < len(out) else None)
        return res, False, ""

    @staticmethod
    def _parse_probe(line: str):
        parts = line.split()
        try:
            if parts[0] in ("M", "D") and len(parts) == 2:
                kind, rest = parts[0], parts[1]
                r = {"kind": kind}
            elif parts[0] == "F" and len(parts) == 5:
                r = {"kind": "F", "size": int(parts[1]), "mtime": int(parts[2]), "sha": parts[3]}
                rest = parts[4]
            else:
                return None
            r["adopt_beside"] = rest.startswith("=")
            r["n"] = int(rest.lstrip("="))
            return r
        except (ValueError, IndexError):
            return None

    @staticmethod
    def _matches(r: dict, size: int, mtime: float, sha: str) -> bool:
        return (r["kind"] == "F" and r["size"] == size
                and (abs(r["mtime"] - int(mtime)) <= MTIME_SLACK_S or r["sha"] == sha))

    def decide(self, w: dict, r: dict, day: str) -> tuple:
        """(action, dest). The heart of the ledger rules."""
        e = w["entry"]
        dest = e["dest"] if e else w["src"]
        if self._matches(r, w["size"], w["mtime"], w["sha"]):
            return A_ADOPT, dest                       # already there (crash, lost ledger)
        if e:
            if r["kind"] == "M":
                return A_RESEND, dest                  # removed there; new content, same name
            if self._matches(r, e["size"], e["mtime"], e["sha256"]):
                return A_REPLACE, dest                 # untouched since we wrote it
        elif r["kind"] == "M":
            return A_NEW, dest
        b = beside_name(w["src"], day, r["n"])
        if r["adopt_beside"]:
            return A_ADOPT, b
        return (A_BESIDE if e else A_BESIDE_NEW), b

    # ------------------------------------------------------------ dry runs
    def _header(self, kind: str) -> None:
        w = self.out.write
        w(f"Agent Outputs sync, {kind}, {when(time.time())}\n")
        w(f"config: {self.config_path}\n")
        w(f"source root: {self.cfg['source_root']} (each first-level folder is an agent)\n")
        w(f"destination: {self.cfg['remote_host'] or '(local)'}:{self.cfg['remote_base']}/<agent>/\n")
        w(f"ledger: {self.ledger_path}\n")
        w(f"max file size: {self.cfg['max_file_mb']} MB. Names, sizes and times only.\n\n")

    def _footer(self, rows: list, skipped: list) -> None:
        w = self.out.write
        for rel, why in skipped:
            w(f"   skip (excluded: {why})  {rel}\n")
        counts = {}
        for a, *_ in rows:
            counts[a] = counts.get(a, 0) + 1
        w("\nTOTAL: " + (", ".join(f"{n} {a}" for a, n in counts.items()) or "nothing to send")
          + f"; {len(skipped)} excluded\n")

    def local_dry_run(self) -> int:
        self._header("LOCAL dry run (nothing contacted, nothing copied)")
        led = self.load_ledger()
        work, unchanged, skipped, loose, agents, _ = self.plan_local(led)
        w = self.out.write
        w(f"agents: {', '.join(agents) or '(none)'}\n")
        rows = []
        for x in work:
            rows.append((A_CHANGED if x["entry"] else A_NEW + " (written beside if a file "
                         "is already at that name)", x["src"], x["size"], x["mtime"]))
        for rel in unchanged:
            rows.append((A_SKIP, rel, 0, 0))
        for a, rel, sz, mt in rows:
            meta = f"  ({human(sz)}, {when(mt)})" if sz or mt else ""
            w(f"   {a}  {rel}{meta}\n")
        self._footer(rows, skipped)
        return 0

    def remote_dry_run(self) -> int:
        self._header("REMOTE dry run (inspects the remote, copies nothing)")
        w = self.out.write
        led = self.load_ledger()
        work, unchanged, skipped, loose, agents, _ = self.plan_local(led)
        rows = [(A_SKIP, rel, 0, 0) for rel in unchanged]
        if work:
            day = datetime.now().strftime("%Y-%m-%d")
            res, unreachable, err = self.probe(work, day,
                                               deadline=time.time() + self.cfg["timeout_s"])
            if res is None:
                w(f"remote {'unreachable' if unreachable else 'error'}: {err}\n")
                return 0
            for x, r in zip(work, res):
                if r is None:
                    rows.append(("skip this run (could not inspect)", x["src"], 0, 0))
                    continue
                a, dest = self.decide(x, r, day)
                rows.append((a, x["src"] + (f"  ->  {dest}" if dest != x["src"] else ""),
                             x["size"], x["mtime"]))
        for a, rel, sz, mt in rows:
            meta = f"  ({human(sz)}, {when(mt)})" if sz or mt else ""
            w(f"   {a}  {rel}{meta}\n")
        self._footer(rows, skipped)
        return 0

    # ------------------------------------------------------------ copy
    def _run_rsync(self, cmd: list, deadline: float):
        """Returns (rc, transferred names, stderr). The macOS rsync escapes bytes it thinks
        unprintable in --out-format as '\\#ooo' (octal), so names are read as bytes and
        unescaped; a name that still does not match is simply not recorded (the next run
        finds our version on the Drive and records it without copying)."""
        left = max(5.0, deadline - time.time())
        try:
            r = subprocess.run(cmd, capture_output=True, timeout=left, stdin=subprocess.DEVNULL)
        except subprocess.TimeoutExpired:
            return 124, [], "timed out"       # nothing recorded: the next run re-inspects
        except OSError as e:
            return 127, [], str(e)
        files = []
        for ln in r.stdout.splitlines():
            ln = re.sub(rb"\\#([0-7]{3})", lambda m: bytes([int(m.group(1), 8)]), ln)
            name = ln.decode("utf-8", "replace")
            if name and not name.endswith("/"):
                files.append(name)
        return r.returncode, files, r.stderr.decode("utf-8", "replace").strip()

    def copy(self) -> int:
        start = time.time()
        deadline = start + self.cfg["timeout_s"]
        st = self.state()
        st["last_run"] = start
        self.save_state(st)
        if placeholder_base(self.cfg):
            self.log_quietly("placeholder", "not run: remote_base still has the ACCOUNT placeholder")
            return 0
        if not Path(expand(self.cfg["source_root"])).is_dir():
            self.log_quietly("missing-root", f"source root {self.cfg['source_root']} missing, skipped")
            self._finish(start, 0, 0, ok=True)
            return 0
        led = self.load_ledger(quarantine=True)
        work, _, _, _, _, dirty = self.plan_local(led)
        if dirty:
            self.save_ledger(led)
        if not work:                     # idle: no network at all
            self._finish(start, 0, 0, ok=True)
            return 0
        day = datetime.now().strftime("%Y-%m-%d")
        agents = sorted({x["src"].split("/", 1)[0] for x in work})
        res, unreachable, err = self.probe(work, day, mkdir_agents=agents, deadline=deadline)
        if unreachable:
            self.log_quietly("unreachable", f"remote {self.cfg['remote_host']} unreachable, waiting ({err})")
            st = self.state()
            st["last_result"] = "unreachable"
            self.save_state(st)
            return 0
        if res is None:
            self.log_quietly("prepare", f"could not inspect the destination: {err}")
            self._finish(start, 0, 0, ok=False)
            return 1
        # decide; a name chosen twice this run waits for the next run (which sees it taken)
        fresh, replace, used = [], [], set()
        n_adopt = 0
        root = Path(expand(self.cfg["source_root"]))
        for x, r in zip(work, res):
            if r is None:
                self.log(f"could not inspect {x['src']}; retried next run")
                continue
            a, dest = self.decide(x, r, day)
            if a == A_ADOPT:
                self._record(led, x, dest, adopted=True)
                n_adopt += 1
                continue
            if dest in used:
                continue
            used.add(dest)
            (replace if a == A_REPLACE else fresh).append((x, a, dest))
        if n_adopt:
            self.save_ledger(led)
        n_sent = n_bytes = 0
        ok = True
        for group, ign in ((fresh, True), (replace, False)):
            if not group or not ok:
                continue
            sent, b, ok = self._send(group, ign, root, led, deadline)
            n_sent += sent
            n_bytes += b
        self._finish(start, n_sent, n_bytes, ok=ok)
        return 0 if ok else 1

    def _send(self, group: list, ignore_existing: bool, root: Path, led: dict, deadline: float):
        """Stage copies under their destination names (source never touched), rsync them,
        and record only what rsync reports as transferred."""
        by_dest = {}
        with tempfile.TemporaryDirectory(prefix="outputs-sync-") as td:
            stage = os.path.join(td, "stage")
            for x, a, dest in group:
                dst = os.path.join(stage, dest)
                try:
                    os.makedirs(os.path.dirname(dst), exist_ok=True)
                    shutil.copy2(root / x["src"], dst)
                    stt = os.stat(dst)
                except OSError as err:
                    self.log(f"could not read {x['src']} ({err.strerror}); retried next run")
                    continue
                if stt.st_size != x["size"] or stt.st_mtime != x["mtime"]:
                    continue                         # changed while we looked; next run
                by_dest[dest] = (x, a)
            if not by_dest:
                return 0, 0, True
            lf = os.path.join(td, "list")
            Path(lf).write_bytes(b"".join(d.encode() + b"\0" for d in by_dest))
            rc, copied, err = self._run_rsync(self.rsync_cmd(stage, lf, ignore_existing), deadline)
        n = b = 0
        if rc in (0, 23, 24):
            for dest in copied:
                if dest not in by_dest:
                    continue
                x, a = by_dest[dest]
                self._record(led, x, dest)
                n += 1
                b += x["size"]
                if a in (A_BESIDE, A_BESIDE_NEW):
                    led["beside_count"] = led.get("beside_count", 0) + 1
                    why = "their edit kept" if a == A_BESIDE else "a different file was already there"
                    natural = x["entry"]["dest"] if x["entry"] else x["src"]
                    self.log(f"wrote beside {dest} ({why} at {natural})")
                elif a == A_REPLACE:
                    self.log(f"replaced {dest}")
                elif a == A_RESEND:
                    self.log(f"sent changed {dest} (the Drive copy had been removed)")
                else:
                    self.log(f"sent new {dest}")
            self.save_ledger(led)
        if rc == 255:
            self.log_quietly("unreachable", f"remote {self.cfg['remote_host']} unreachable mid-run, waiting")
            return n, b, False
        if rc != 0:
            self.log(f"rsync rc {rc}: {err.splitlines()[-1] if err else ''}")
            return n, b, False
        return n, b, True

    def _record(self, led: dict, x: dict, dest: str, adopted: bool = False) -> None:
        now = time.time()
        led["files"][x["src"]] = {"size": x["size"], "mtime": x["mtime"], "sha256": x["sha"],
                                  "sent_at": now, "dest": dest}
        if adopted:
            self.log(f"recorded {dest} (the Drive already had this version)")
        else:
            led["last_sent"] = {"src": x["src"], "dest": dest, "at": now}

    def _finish(self, start, n, b, ok) -> None:
        st = self.state()
        st["last_result"] = "ok" if ok else "error"
        if ok:
            st["last_success"] = time.time()
            st.get("quiet", {}).pop("unreachable", None)
        self.save_state(st)
        if n or not ok:
            self.log(f"run: sent {n} files ({human(b)}), "
                     f"{'ok' if ok else 'with errors'}, {time.time() - start:.1f} s")

    # ------------------------------------------------------------ status
    def status(self) -> int:
        w = self.out.write
        st = self.state()
        led = self.load_ledger()
        w(f"config: {self.config_path} ({'enabled' if self.cfg['enabled'] else 'NOT enabled'})\n")
        w(f"last run: {when(st['last_run']) if st.get('last_run') else 'never'}"
          f" ({st.get('last_result', 'n/a')})\n")
        w(f"last success: {when(st['last_success']) if st.get('last_success') else 'never'}\n")
        w(f"ledger: {len(led['files'])} files ({self.ledger_path})\n")
        ls = led.get("last_sent")
        if isinstance(ls, dict) and ls.get("dest"):
            w(f"last sent: {ls['dest']} at {when(ls.get('at', 0))}\n")
        else:
            w("last sent: none\n")
        w(f"written beside (their edit kept, or a different file already there): "
          f"{led.get('beside_count', 0)}\n")
        cutoff = time.time() - 86400
        n = 0
        for path in (str(self.log_path) + ".1", str(self.log_path)):
            try:
                for ln in Path(path).read_text(encoding="utf-8", errors="replace").splitlines():
                    parts = ln.split(" ", 4)
                    if len(parts) == 5 and parts[4].startswith(("sent ", "replaced ", "wrote beside ")):
                        try:
                            t = datetime.strptime(" ".join(parts[:3]), "%Y-%m-%d %I:%M:%S %p")
                        except ValueError:
                            continue
                        if t.timestamp() >= cutoff:
                            n += 1
            except OSError:
                pass
        w(f"files sent in the last day: {n}\n")
        if placeholder_base(self.cfg):
            w("remote_base still has the ACCOUNT placeholder; fill it in before enabling\n")
        root = Path(expand(self.cfg["source_root"]))
        if not root.is_dir():
            w(f"source root missing: {self.cfg['source_root']}\n")
        else:
            agents, _, _, loose = scan_root(str(root), self.max_bytes, self.cfg["excludes"])
            w(f"agents: {', '.join(agents) or '(none)'}\n")
            for name in loose:
                w(f"ignored (directly in the root, not in an agent folder): {name}\n")
        return 0


def _lock(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        os.close(fd)
        return None
    return fd


def main(argv=None, out=sys.stdout) -> int:
    ap = argparse.ArgumentParser(description="Copy files meant for a human, one way, to another Mac.")
    ap.add_argument("--config", default=os.environ.get("AGENT_OUTPUTS_SYNC_CONFIG") or str(DEFAULT_CONFIG))
    ap.add_argument("--log", default=os.environ.get("AGENT_OUTPUTS_SYNC_LOG") or str(DEFAULT_LOG))
    ap.add_argument("--ledger", default="", help="ledger file (default beside the log)")
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--dry-run", action="store_true", help="inspect the remote, copy nothing")
    g.add_argument("--local-dry-run", action="store_true", help="per-file actions, contact nothing")
    g.add_argument("--status", action="store_true")
    ap.add_argument("--scheduled", action="store_true", help="(dashboard heartbeat) quiet copy run")
    a = ap.parse_args(argv)
    log_path = Path(expand(a.log))
    try:
        cfg = load_config(Path(expand(a.config)))
    except ConfigError as e:
        if a.scheduled:
            Runner({"max_file_mb": DEFAULT_MAX_MB}, a.config, log_path).log_quietly("config", f"not run: {e}")
            return 0
        print(f"outputs_sync: {e}", file=sys.stderr)
        return 2
    r = Runner(cfg, Path(expand(a.config)), log_path, out=out, ledger_path=a.ledger or None)
    if a.local_dry_run:
        return r.local_dry_run()
    if a.status:
        return r.status()
    if a.dry_run:
        return r.remote_dry_run()
    if not cfg["enabled"]:
        if not a.scheduled:
            print("outputs_sync: the config does not have \"enabled\": true; nothing copied. "
                  "Review a --local-dry-run first.", file=sys.stderr)
        return 0
    fd = _lock(r.lock_path)
    if fd is None:
        return 0  # another run holds the lock
    try:
        return r.copy()
    finally:
        os.close(fd)


if __name__ == "__main__":
    sys.exit(main())
