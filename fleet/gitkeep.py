#!/usr/bin/env python3
"""The keep copy (L-309, layer 2, 2026-12-17): a copy of every fleet repository that only adds.

The owner's goal: the past of every git repository can always be got back, whatever happens
upstream. On ONE Mac, the keeper (a setting, `keeper` in ~/.agentoperator/fleet/git-keep.json,
never hardcoded), this keeps a bare copy of each repository the fleet uses under
~/.agentoperator/git-keep/<host>/<owner>/<repo>.git (outside every repository). Each run fetches
every branch, tag and note into its own run-stamped namespace,
refs/keep/<YYYYMMDD-HHMMSS>/{heads,tags,notes}/..., never with --prune. So a force push or a
deleted branch upstream never removes an old commit here: the older namespace still names it.
A run whose refs are exactly the previous run's drops its own new names again (nothing is lost:
the previous namespace names the same commits), so unchanged repositories add no refs.
The copies never collect garbage: gc.auto 0, gc.pruneExpire never, reflogs never expire.

Which repositories: what the fleet already knows, with no gh and no Keychain. The `origin` of
each persona folder (personas.json) on this Mac and on every Mac in hosts.json (read over
`ssh -o BatchMode=yes`; a Mac that does not answer is skipped and named in the log and status),
this checkout's own origin, plus `extra_repos` in the settings file. https GitHub URLs are
fetched over SSH instead. Git runs with BatchMode ssh, GIT_TERMINAL_PROMPT=0, no credential
helper, one attempt per repository per run, no retry loop: nothing can prompt.

A launchd job (com.superorchestrator.git-keep) runs it once a day at a quiet hour under
`nice -n 19`, installed by `gitkeep.py install` (fleet/install.sh and every deploy run it) only
on the keeper; on another Mac install removes a job left from an earlier keeper.

Status: ~/.agentoperator/git-keep/status.json (per repository: last good fetch, refs kept, size,
last error) and keep.log; `fleet.py git-keep` and a `fleet.py doctor` row print it.

Restore (docs/GIT-KEEP.md): `git -C <copy> for-each-ref refs/keep/ | grep <branch>`, then
`git -C <copy> branch restored-x <sha>` or fetch it from the copy into a working checkout:
`git fetch ~/.agentoperator/git-keep/github.com/o/r.git refs/keep/<stamp>/heads/x:refs/heads/x`.

  python3 fleet/gitkeep.py run                 one pass now (the daily job runs this)
  python3 fleet/gitkeep.py repos               the repositories a run would cover, and from where
  python3 fleet/gitkeep.py status              the short status
  python3 fleet/gitkeep.py setup --keeper NAME [--extra URL ...] [--hour H]
  python3 fleet/gitkeep.py install [--dry-run] the daily job, on the keeper only
"""

import fcntl
import json
import os
import platform
import re
import subprocess
import sys
import time
from pathlib import Path

LABEL = "com.superorchestrator.git-keep"
DEFAULT_HOUR, DEFAULT_MINUTE = 4, 17
FETCH_TIMEOUT_S = 1800
SSH_TIMEOUT_S = 40
SSH_OPTS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"]
KEEP_CONFIG = {
    "gc.auto": "0", "gc.autoDetach": "false", "gc.pruneExpire": "never",
    "gc.worktreePruneExpire": "never", "gc.reflogExpire": "never",
    "gc.reflogExpireUnreachable": "never", "core.logAllRefUpdates": "always",
    "receive.denyDeletes": "true", "receive.denyNonFastForwards": "true",
    "fetch.prune": "false", "fetch.pruneTags": "false", "maintenance.auto": "false",
}
REMOTE_ORIGINS = r'''
import json, os, subprocess
p = os.path.expanduser("~/.agentoperator/fleet/personas.json")
try:
    d = json.load(open(p))
except Exception:
    d = {}
cwds = sorted({v.get("cwd") for v in d.values() if isinstance(v, dict) and v.get("cwd")})
cwds.append(os.path.expanduser("~/code/AgentOperator"))
out = []
for c in cwds:
    try:
        r = subprocess.run(["git", "-C", c, "remote", "get-url", "origin"], capture_output=True,
                           text=True, timeout=5)
    except Exception:
        continue
    if r.returncode == 0 and r.stdout.strip():
        out.append(r.stdout.strip())
print(json.dumps(out))
'''


# ---- places and settings ----

def _home() -> Path:
    return Path(os.environ.get("AGENTOPERATOR_HOME") or str(Path.home() / ".agentoperator"))


def keep_root() -> Path:
    return Path(os.path.expanduser(os.environ.get("AO_GIT_KEEP_DIR") or str(_home() / "git-keep")))


def settings_path() -> Path:
    return _home() / "fleet" / "git-keep.json"


def _json(path: Path) -> dict:
    try:
        d = json.loads(path.read_text())
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def settings() -> dict:
    return _json(settings_path())


def this_machine() -> str:
    return platform.node().split(".")[0].lower()


def is_keeper() -> bool:
    k = str(settings().get("keeper") or "").strip().lower()
    return bool(k) and k == this_machine()


# ---- which repositories ----

def normalize(url: str, local_ok: bool) -> tuple:
    """(key, fetch_url) for an origin URL, or ("", why_skipped). SSH only for the network."""
    u = (url or "").strip()
    m = re.match(r"^https?://(?:[^@/]+@)?github\.com/([^/]+)/([^/]+?)(?:\.git)?/?$", u)
    if m:
        u = f"git@github.com:{m.group(1)}/{m.group(2)}.git"
    m = re.match(r"^(?:ssh://)?([\w.-]+)@([\w.-]+)(?::\d+)?[:/](.+?)(?:\.git)?/?$", u)
    if m:
        key = f"{m.group(2)}/{m.group(3).lstrip('/')}".lower()
        if u.startswith("git@github.com:") and not u.endswith(".git"):
            u += ".git"
        return key, u
    if u.startswith(("http://", "https://", "git://")):
        return "", "not an SSH URL (only SSH is used, so nothing can prompt)"
    path = u[7:] if u.startswith("file://") else u
    if path.startswith("/") and local_ok:
        if os.path.isdir(path):
            return "local" + re.sub(r"\.git/?$", "", path).lower(), path
        return "", "a local path that is not on this Mac"
    return "", "not a URL this tool reads"


def _git_origin(folder: str) -> str:
    try:
        r = subprocess.run(["git", "-C", folder, "remote", "get-url", "origin"],
                           capture_output=True, text=True, timeout=5)
    except (OSError, subprocess.SubprocessError):
        return ""
    return r.stdout.strip() if r.returncode == 0 else ""


def _remote_origins(target: str) -> tuple:
    """(origins, error) from one other Mac, read over ssh in batch mode (never prompts)."""
    try:
        r = subprocess.run(["ssh", *SSH_OPTS, target, "python3", "-"], input=REMOTE_ORIGINS,
                           capture_output=True, text=True, timeout=SSH_TIMEOUT_S,
                           env={**os.environ, "SSH_ASKPASS_REQUIRE": "never"})
    except subprocess.TimeoutExpired:
        return [], f"no answer in {SSH_TIMEOUT_S} s"
    except OSError as e:
        return [], str(e)
    if r.returncode != 0:
        return [], (r.stderr.strip().splitlines() or [f"ssh exit {r.returncode}"])[-1][:200]
    try:
        return [str(x) for x in json.loads(r.stdout.strip().splitlines()[-1])], ""
    except (ValueError, IndexError):
        return [], "answer did not read as a list"


def discover(log=print, use_hosts: bool = True) -> tuple:
    """({key: {"url", "from": [...]}}, {host: "ok N" | "skipped: why"}, [skipped urls])."""
    repos, hosts, skipped = {}, {}, []
    me = this_machine()

    def add(url, source, local_ok):
        key, val = normalize(url, local_ok)
        if not key:
            skipped.append({"url": url, "from": source, "why": val})
            return
        r = repos.setdefault(key, {"url": val, "from": []})
        if source not in r["from"]:
            r["from"].append(source)

    personas = _json(_home() / "fleet" / "personas.json")
    cwds = sorted({str(v.get("cwd")) for v in personas.values() if isinstance(v, dict) and v.get("cwd")})
    if use_hosts:  # this checkout's own origin (left out of the local-only runs tests make)
        cwds.append(str(Path(__file__).resolve().parents[1]))
    n = 0
    for c in cwds:
        o = _git_origin(c)
        if o:
            add(o, me, True)
            n += 1
    hosts[me] = f"ok, {n} origins"
    if use_hosts:
        for name, cfg in _json(_home() / "fleet" / "hosts.json").items():
            target = (cfg or {}).get("ssh") if isinstance(cfg, dict) else None
            if not target or str(name).lower() == me:
                continue
            origins, err = _remote_origins(target)
            if err:
                hosts[name] = f"skipped: {err}"
                log(f"host {name}: skipped ({err})")
                continue
            hosts[name] = f"ok, {len(origins)} origins"
            for o in origins:
                add(o, name, False)
    for url in settings().get("extra_repos") or []:
        add(str(url), "extra_repos", True)
    return repos, hosts, skipped


# ---- keeping one repository ----

def _env() -> dict:
    return {**os.environ, "GIT_TERMINAL_PROMPT": "0", "SSH_ASKPASS_REQUIRE": "never",
            "GIT_SSH_COMMAND": "ssh " + " ".join(SSH_OPTS), "GIT_ASKPASS": "/usr/bin/true"}


def _git(bare: Path, *args, timeout=60) -> subprocess.CompletedProcess:
    return subprocess.run(["git", "-C", str(bare), "-c", "credential.helper=", *args],
                          capture_output=True, text=True, timeout=timeout, env=_env())


def copy_path(key: str) -> Path:
    safe = re.sub(r"[^A-Za-z0-9._/-]", "_", key).strip("/").replace("..", "_")
    return keep_root() / f"{safe}.git"


def _ensure(bare: Path) -> None:
    if not (bare / "HEAD").exists():
        bare.mkdir(parents=True, exist_ok=True)
        subprocess.run(["git", "init", "--bare", "-q", str(bare)], check=True, capture_output=True,
                       timeout=30)
    for k, v in KEEP_CONFIG.items():
        _git(bare, "config", k, v)


def _refs(bare: Path, prefix: str) -> dict:
    r = _git(bare, "for-each-ref", "--format=%(objectname) %(refname)", prefix)
    out = {}
    for line in r.stdout.splitlines():
        sha, _, name = line.partition(" ")
        out[name] = sha
    return out


def _stamps(bare: Path) -> list:
    return sorted({n.split("/")[2] for n in _refs(bare, "refs/keep/") if n.count("/") >= 3})


def _new_stamp(bare: Path, now: float) -> str:
    base = time.strftime("%Y%m%d-%H%M%S", time.localtime(now))
    have, stamp, i = set(_stamps(bare)), base, 1
    while stamp in have:
        i += 1
        stamp = f"{base}-{i}"
    return stamp


def _size_kib(bare: Path) -> int:
    r = _git(bare, "count-objects", "-v")
    vals = dict(line.split(": ", 1) for line in r.stdout.splitlines() if ": " in line)
    try:
        return int(vals.get("size", 0)) + int(vals.get("size-pack", 0))
    except ValueError:
        return 0


def keep_one(key: str, url: str, now: float = None) -> dict:
    """One fetch of one repository into a new namespace. Returns its status fields."""
    now = now or time.time()
    bare = copy_path(key)
    res = {"url": url, "path": str(bare), "last_try": time.strftime("%Y-%m-%d %H:%M", time.localtime(now))}
    try:
        _ensure(bare)
        stamps_before = _stamps(bare)
        stamp = _new_stamp(bare, now)
        ns = f"refs/keep/{stamp}"
        r = _git(bare, "fetch", "--no-prune", "--no-tags", "--no-write-fetch-head", "--quiet", url,
                 f"+refs/heads/*:{ns}/heads/*", f"+refs/tags/*:{ns}/tags/*",
                 f"+refs/notes/*:{ns}/notes/*", timeout=FETCH_TIMEOUT_S)
        if r.returncode != 0:
            err = (r.stderr.strip().splitlines() or [f"git fetch exit {r.returncode}"])[-1]
            res["last_error"] = err[:300]
        else:
            res["last_error"] = ""
            res["last_good"] = res["last_try"]
        new = {n[len(ns) + 1:]: s for n, s in _refs(bare, ns + "/").items()}
        prev = stamps_before[-1] if stamps_before else ""
        old = {n[len(f"refs/keep/{prev}") + 1:]: s for n, s in _refs(bare, f"refs/keep/{prev}/").items()} if prev else {}
        if new and new == old:  # nothing changed upstream: the previous names already hold it
            subprocess.run(["git", "-C", str(bare), "update-ref", "--stdin"], text=True,
                           input="".join(f"delete {ns}/{n} {s}\n" for n, s in new.items()),
                           capture_output=True, timeout=120)
            res["changed"] = False
        else:
            res["changed"] = bool(new)
        res["refs_kept"] = len(_refs(bare, "refs/keep/"))
        res["runs_kept"] = len(_stamps(bare))
        res["size_kib"] = _size_kib(bare)
    except (OSError, subprocess.SubprocessError) as e:
        res["last_error"] = f"{type(e).__name__}: {e}"[:300]
    return res


# ---- a run ----

def _log_line(text: str) -> None:
    root = keep_root()
    root.mkdir(parents=True, exist_ok=True)
    with (root / "keep.log").open("a") as f:
        f.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {text}\n")


def run(use_hosts: bool = True, now: float = None, echo=print) -> dict:
    root = keep_root()
    root.mkdir(parents=True, exist_ok=True)
    lock = open(root / ".lock", "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        echo("git keep: another run is going; this one stops")
        return {}

    def log(t):
        _log_line(t)

    started = time.strftime("%Y-%m-%d %H:%M:%S")
    log(f"run start on {this_machine()}")
    repos, hosts, skipped = discover(log, use_hosts)
    for s in skipped:
        log(f"skipped {s['url']} from {s['from']}: {s['why']}")
    old = _json(root / "status.json").get("repos") or {}
    status_repos = dict(old)
    for key in sorted(repos):
        info = repos[key]
        res = keep_one(key, info["url"], now)
        prev = old.get(key) or {}
        if not res.get("last_good") and prev.get("last_good"):
            res["last_good"] = prev["last_good"]
        res["from"] = info["from"]
        status_repos[key] = res
        log(f"{key}: {'ok' if not res.get('last_error') else 'FAILED ' + res['last_error']}"
            f" refs {res.get('refs_kept', 0)} size {res.get('size_kib', 0)} KiB")
    status = {"keeper": this_machine(), "started": started,
              "finished": time.strftime("%Y-%m-%d %H:%M:%S"), "hosts": hosts,
              "skipped": skipped, "this_run": sorted(repos), "repos": status_repos}
    tmp = root / f"status.json.tmp.{os.getpid()}"
    tmp.write_text(json.dumps(status, indent=2) + "\n")
    os.replace(tmp, root / "status.json")
    log("run end")
    echo(status_text(status, long=True))
    return status


def status_text(status: dict = None, long: bool = False) -> str:
    st = status if status is not None else _json(keep_root() / "status.json")
    if not st:
        k = settings().get("keeper")
        return (f"git keep copy: none on this Mac (keeper: {k})" if k
                else "git keep copy: no keeper set (fleet/gitkeep.py setup --keeper NAME)")
    covered = st.get("this_run") or []
    repos = st.get("repos") or {}
    bad = [k for k in covered if (repos.get(k) or {}).get("last_error")]
    size = sum(int((repos.get(k) or {}).get("size_kib") or 0) for k in repos) / 1024
    down = [h for h, v in (st.get("hosts") or {}).items() if str(v).startswith("skipped")]
    line = (f"git keep copy: {len(covered) - len(bad)} of {len(covered)} repositories fetched at "
            f"{st.get('finished', '?')}, {size:.0f} MB kept under {keep_root()}"
            + (f"; FAILED: {', '.join(bad)}" if bad else "")
            + (f"; Macs not read: {', '.join(down)}" if down else ""))
    if not long:
        return line
    rows = [line]
    for k in sorted(repos):
        r = repos[k]
        rows.append(f"  {k}: last good {r.get('last_good') or 'never'}, refs {r.get('refs_kept', 0)}, "
                    f"{int(r.get('size_kib') or 0) // 1024} MB"
                    + (f", last error: {r['last_error']}" if r.get("last_error") else ""))
    for h, v in (st.get("hosts") or {}).items():
        rows.append(f"  Mac {h}: {v}")
    return "\n".join(rows)


# ---- setup and the daily job ----

def setup(keeper: str, extras: list, hour=None) -> str:
    s = settings()
    s["keeper"] = keeper.strip().lower()
    have = list(s.get("extra_repos") or [])
    s["extra_repos"] = have + [e for e in extras if e not in have]
    if hour is not None:
        s["hour"] = int(hour)
    p = settings_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(s, indent=2) + "\n")
    return f"git keep: settings saved in {p}"


def plist_text(python: str, script: str, hour: int, minute: int) -> str:
    path = f"{Path.home()}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>{LABEL}</string>
  <key>ProgramArguments</key><array><string>/usr/bin/nice</string><string>-n</string><string>19</string><string>{python}</string><string>{script}</string><string>run</string></array>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>{path}</string>
    <key>LANG</key><string>en_US.UTF-8</string>
  </dict>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>{hour}</integer><key>Minute</key><integer>{minute}</integer></dict>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
  <key>StandardOutPath</key><string>/tmp/{LABEL}.log</string>
  <key>StandardErrorPath</key><string>/tmp/{LABEL}.log</string>
</dict></plist>
"""


def install(dry: bool = False, agents_dir: Path = None, load: bool = True) -> str:
    agents_dir = agents_dir or (Path.home() / "Library" / "LaunchAgents")
    plist = agents_dir / f"{LABEL}.plist"
    if not is_keeper():
        if plist.exists():
            if dry:
                return f"git keep: would remove the daily job (this Mac is not the keeper)"
            if load:
                subprocess.run(["launchctl", "unload", str(plist)], capture_output=True, timeout=20)
            plist.unlink()
            return "git keep: daily job removed (this Mac is not the keeper)"
        return "git keep: not the keeper here, nothing to do"
    s = settings()
    text = plist_text(sys.executable, str(Path(__file__).resolve()),
                      int(s.get("hour", DEFAULT_HOUR)), int(s.get("minute", DEFAULT_MINUTE)))
    if plist.exists() and plist.read_text() == text:
        return "git keep: daily job already in place"
    if dry:
        return f"git keep: would write {plist} and load it"
    agents_dir.mkdir(parents=True, exist_ok=True)
    plist.write_text(text)
    if load:
        subprocess.run(["launchctl", "unload", str(plist)], capture_output=True, timeout=20)
        subprocess.run(["launchctl", "load", str(plist)], capture_output=True, timeout=20)
    return f"git keep: daily job installed ({int(s.get('hour', DEFAULT_HOUR)):02d}:{int(s.get('minute', DEFAULT_MINUTE)):02d})"


def main(args: list) -> int:
    cmd = args[0] if args else "status"
    if cmd == "run":
        run()
    elif cmd == "repos":
        repos, hosts, skipped = discover(lambda t: None, "--here" not in args)
        for k in sorted(repos):
            print(f"{k}  {repos[k]['url']}  from {', '.join(repos[k]['from'])}")
        for h, v in hosts.items():
            print(f"Mac {h}: {v}")
        for s in skipped:
            print(f"skipped {s['url']} ({s['from']}): {s['why']}")
    elif cmd == "status":
        print(status_text(long="--long" in args))
    elif cmd == "setup":
        keeper, extras, hour, i = "", [], None, 1
        while i < len(args):
            if args[i] == "--keeper" and i + 1 < len(args):
                keeper = args[i + 1]
                i += 1
            elif args[i] == "--extra" and i + 1 < len(args):
                extras.append(args[i + 1])
                i += 1
            elif args[i] == "--hour" and i + 1 < len(args):
                hour = args[i + 1]
                i += 1
            i += 1
        if not keeper:
            print("usage: gitkeep.py setup --keeper NAME [--extra URL ...] [--hour H]")
            return 2
        print(setup(keeper, extras, hour))
    elif cmd == "install":
        print(install(dry="--dry-run" in args))
    else:
        print(__doc__)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
