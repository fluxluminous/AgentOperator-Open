"""move: carry one fleet session to another Mac in hosts.json and bring it up there on the
same conversation, under the same name, with Remote Control (fleet.py move).

What a session is, and what this carries (each checked by --plan first):
- its project folder, copied whole (untracked and ignored files too) with rsync -a; nothing
  is excluded and nothing is ever deleted on either side;
- its Claude conversation: ~/.claude/projects/<encoded folder>/ (every transcript, the
  sub-agent folders, memory/), plus ~/.claude/{file-history,session-env,uploads}/<id>.
  The folder name is the folder path with every character outside [A-Za-z0-9] made "-",
  and the home folder differs per Mac, so it is re-encoded for the new path. Verified by
  experiment (2026-12-04): a transcript made on redmac, copied to bluemac under the new
  name, resumed there by id from the new folder, kept its id and its memory of the talk;
- fleet state: the persona entry (or, for a session another launcher started, its launch
  line, re-pointed at the new home), undelivered inbox, and the name-keyed extras
  (keep-long, human-files folder, handoff kick). The source keeps a record in moved.json,
  and fleet messages by name to a moved session go on to its new Mac.

Order: plan, copy while it runs, stop it the safe way (restart.graceful_exit: only at an
empty prompt with no turn and no background work), copy again, verify (file count and an
rsync checksum pass), register it there, start it there with that Mac's own `fleet.py
restart` (its tmux server was born in the GUI login, so the pane can read the Keychain),
check it came up, then mark the old folder. If the start there fails, it is started again
here and the answer says so. If it stops there at a question before it starts (Claude's
folder trust question), nothing is pressed: the persona there is marked "start_wait" with its
pane, the question is his prompt card on the phone, and the move ends "waiting_for_owner"
(no deadline, no rollback; `fleet.py move <name> --undo` brings it back). Every step can run
again; a run that stopped half way is picked up by running the same command again. moved.json
carries the phase (moving, starting, waiting, done, failed, undone) for the app's one row.

Pure parts (encode, map, scan text, refusal rules, plan building, dialog reading) are tested
in tests/test_move.py; everything that touches another Mac goes through Ops.
"""

from __future__ import annotations

import json
import os
import re
import shlex
import subprocess
import time
from pathlib import Path

SSH_OPTS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8"]
CLAUDE_PER_SESSION = ("file-history", "session-env", "uploads")
SKIP_SCAN = {"node_modules", ".git", ".venv", "venv", "Pods", "build", "DerivedData", ".expo", "dist",
             ".next", "__pycache__", ".worktrees", "Project Files"}
TEXT_EXT = {".md", ".json", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".py", ".sh", ".command", ".plist",
            ".yaml", ".yml", ".toml", ".cfg", ".ini", ".txt", ".zsh", ".env"}
SCAN_FILES = 3000
SCAN_BYTES = 400_000
MAX_ENCODED = 200  # Claude shortens longer folder names with a hash; not handled, refused
MARKER = "MOVED_TO_{host}.md"


# --------------------------------------------------------------------------- pure parts
def encode_project(path: str) -> str | None:
    """Claude Code's folder name under ~/.claude/projects for a working folder, or None for
    a path so long Claude shortens it (not handled)."""
    enc = re.sub(r"[^A-Za-z0-9]", "-", str(path or "").rstrip("/"))
    return enc if enc and len(enc) <= MAX_ENCODED else None


def map_home(path: str, src_home: str, dst_home: str) -> str | None:
    """The same place under the other Mac's home folder; None when it is not under home."""
    p = os.path.normpath(str(path or ""))
    s = os.path.normpath(src_home)
    if p == s:
        return os.path.normpath(dst_home)
    if not p.startswith(s + "/"):
        return None
    return os.path.normpath(dst_home) + p[len(s):]


def map_line(line: str, src_home: str, dst_home: str) -> str:
    """A launch line with this Mac's home folder replaced by the other's."""
    s = os.path.normpath(src_home)
    return re.sub(re.escape(s) + r"(?=/|\b)", os.path.normpath(dst_home), line or "")


def path_dirs(line: str) -> list:
    """Folders a launch line puts on PATH ("PATH=a:b:$PATH claude ..."), $PATH left out."""
    out = []
    for m in re.finditer(r"(?:^|\s)PATH=(\S+)", line or ""):
        out += [d for d in m.group(1).strip("'\"").split(":") if d and d not in ("$PATH", "${PATH}")]
    return out


_SECRET = re.compile(r"secureShare\s+(?:get|env)\s+([A-Za-z][A-Za-z0-9_.-]*)")


def scan_text(text: str, src_home: str, src_machine: str) -> dict:
    """What one text file says that ties it to this Mac: its home path, a tailnet name of
    this Mac (clients wired to it), secureShare secret names."""
    return {"home": os.path.normpath(src_home) + "/" in (text or ""),
            "tailnet": bool(re.search(rf"\b{re.escape(src_machine)}\.[a-z0-9-]+\.ts\.net\b", text or "", re.I)),
            "secrets": sorted(set(_SECRET.findall(text or "")))}


def quiesce_refusal(st: dict, stop_background: bool = False) -> str:
    """Why the session may not be stopped for a move now ('' when it may). st: prompt
    ("empty" | "typed" | "none" | "unknown"), busy (True | False | None), held (why, '' for
    nothing), running (a claude process in its pane)."""
    if not st.get("running"):
        return ""
    p = st.get("prompt")
    if p == "typed":
        return "its input box has unsent text"
    if p == "none":
        return "it is showing a menu or a question"
    if p != "empty":
        return "its terminal could not be read"
    if st.get("busy") is None:
        return st.get("busy_why") or "could not check whether it is working"
    if st.get("busy"):
        return "it is in the middle of a turn"
    if st.get("held") and not stop_background:
        return f"{st['held']} (pass --stop-background only if the session agreed to stop it)"
    return ""


# Blocker codes a person may accept with --accept CODE (he decided that part stays behind).
ACCEPTABLE = {"launchd", "tailnet", "ios_signing", "chrome", "source_launcher", "helpers", "readers",
              "worktrees", "secrets", "path_missing", "mcp_missing"}


def _owner() -> str:
    """The owner's name from settings (ownername.py), "the owner" when none is set."""
    try:
        import ownername
        return ownername.called("the owner")
    except ImportError:  # pragma: no cover
        return "the owner"


def build_plan(src: dict, dst: dict, accept=(), stop_background: bool = False) -> dict:
    """Everything a move would do, the inventory, and what stands in the way. src and dst are
    facts gathered on each Mac (see gather_source / Ops.target_facts); nothing here does I/O."""
    accept = set(accept or ()) & ACCEPTABLE  # a taken folder, a busy session: never acceptable
    blockers, warnings = [], []

    def block(code, why):
        (warnings if code in accept else blockers).append(
            {"code": code, "why": why + (" (accepted)" if code in accept else "")})

    host, me = dst.get("host"), src.get("machine")
    if dst.get("error"):
        block("target", f"{host} could not be read: {dst['error']}")
    if not src.get("sid"):
        block("session", src.get("why") or "no such session here")
    if src.get("why_not"):
        block("session", src["why_not"])
    if not src.get("dst_cwd"):
        block("path", "its folder is not under this Mac's home folder, so its place there is unknown")
    if src.get("project") and not src.get("dst_project"):
        block("path", "its folder path is too long for Claude's project folder name")
    if src.get("skip_why"):
        block("skip", src["skip_why"])
    if not src.get("has_conversation"):
        block("conversation", "its transcript is not on this Mac (it never had a turn)")
    if dst.get("folder_exists") and not dst.get("folder_ours"):
        block("target_folder", f"{dst.get('cwd')} already exists on {host}; it is never overwritten "
                               "or renamed. Pass --to <another path> to put it elsewhere")
    if dst.get("conversation_exists") and not dst.get("folder_ours"):
        block("target_conversation", f"{host} already has this conversation's transcript")
    if dst.get("name_taken"):
        block("name", f"{host} already has a session named {src.get('name')}")
    if dst.get("tmux_up") is False:
        block("tmux", f"{host} has no tmux server; a pane started over ssh could not read its "
                      "Keychain. Start one in its GUI login first (its fleet-revive job)")
    if dst.get("claude") is False:
        block("claude", f"{host} has no claude in ~/.local/bin")
    if dst.get("free_kb") is not None and src.get("size_kb") and dst["free_kb"] < 2 * src["size_kb"]:
        block("disk", f"{host} has {dst['free_kb'] // 1048576} GB free for {src['size_kb'] // 1048576} GB")
    missing = [d for d in dst.get("path_missing") or []]
    if missing:
        block("path_missing", "its launch line puts folders on PATH that do not exist on "
                              f"{host}: {', '.join(missing)}")
    if dst.get("mcp_missing"):
        block("mcp_missing", f"MCP servers in .mcp.json whose program is not on {host}: "
                             + ", ".join(dst["mcp_missing"]))
    sec = dst.get("secrets_missing")
    if sec:
        block("secrets", f"secrets it names are not in {host}'s secureShare: {', '.join(sec)}")
    elif sec is None and src.get("secrets"):
        warnings.append({"code": "secrets", "why": "it names secrets ("
                         + ", ".join(src["secrets"]) + f") that could not be checked on {host}"})
    for code, key, text in (
            ("launchd", "launchd", "launchd jobs here run from its folder and stay on " + str(me)),
            ("tailnet", "tailnet", f"files name {me}'s tailnet address (clients wired to it)"),
            ("ios_signing", "ios_signing", "Xcode projects with a signing team; the identity is in "
                                           f"{me}'s Keychain"),
            ("chrome", "chrome", f"it uses Claude in Chrome on {me}; check {host} may run it"),
            ("helpers", "helpers", "processes outside its pane run from its folder"),
            ("readers", "readers", "other agents here name its folder"),
            ("worktrees", "worktrees", "git worktrees outside its folder point into it"),
            ("source_launcher", "source_launcher", f"{me}'s launcher would start it again at boot "
                                                   "(remove it there first)")):
        if src.get(key):
            v = src[key]
            block(code, text + (": " + ", ".join(map(str, v[:8])) if isinstance(v, list) else ""))
    if dst.get("trusted") is False:
        warnings.append({"code": "trust", "why": f"Claude on {host} has not trusted {dst.get('cwd')} yet: the "
                         "start there stops at \"Is this a project you trust?\". The move never answers it: it "
                         f"shows as the session's prompt card on {_owner()}'s phone, and his press answers it"})
    if src.get("no_remote"):
        warnings.append({"code": "no_remote", "why": "its git repository has no remote: the folder here "
                                                     f"and the copy on {host} are its only copies"})
    if src.get("venv"):
        warnings.append({"code": "venv", "why": "a Python venv in the folder has this Mac's paths "
                                                "baked in; recreate it there"})
    if src.get("home_paths"):
        warnings.append({"code": "home_paths", "why": f"{len(src['home_paths'])} files name "
                         f"{src.get('home')}: " + ", ".join(src["home_paths"][:8])})
    if src.get("written_outside"):
        warnings.append({"code": "sibling_writes", "why": "it wrote files outside its folder "
                         "(not carried): " + ", ".join(src["written_outside"][:8])})
    if src.get("kind") == "recorded":
        warnings.append({"code": "no_revive", "why": f"another launcher started it; on {host} "
                         "fleet restarts it, but nothing starts it after a reboot there"})
    if src.get("owner_org") and dst.get("org") and not dst["org"].startswith(src["owner_org"][:8]):
        warnings.append({"code": "account", "why": f"{host} is signed in to another Claude "
                         "organisation; the resume asks to copy the session to it"})
    if src.get("held") and stop_background:
        warnings.append({"code": "background", "why": f"{src['held']} (it will be stopped)"})
    refusal = quiesce_refusal(src.get("state") or {}, stop_background)
    if refusal:
        blockers.append({"code": "busy", "why": f"not now: {refusal}"})
    steps = [
        f"copy {src.get('cwd')} ({_gb(src.get('size_kb'))}, {src.get('files')} files) to "
        f"{host}:{dst.get('cwd')} while it runs (rsync -a, "
        f"{'nothing else' if src.get('skip') else 'nothing'} excluded, nothing deleted)",
        *([f"NOT copied, as asked (--skip): " + ", ".join(f"{x['path']} ({_gb(x['kb'])})" for x in src["skip"])
           + "; they stay only here"] if src.get("skip") else []),
        f"copy ~/.claude/projects/{src.get('project')} ({_gb(src.get('project_kb'))}) to "
        f"{host}:~/.claude/projects/{src.get('dst_project')}",
        "stop it here with /exit at an empty prompt" if (src.get("state") or {}).get("running")
        else "it is not running here",
        "copy both again, plus ~/.claude/{file-history,session-env,uploads}/<id>",
        "verify: file counts and an rsync checksum pass show no difference",
        f"register it on {host} ({'launch line re-pointed' if src.get('kind') == 'recorded' else 'persona'}"
        f", {src.get('permission') or 'same mode'}), carry its inbox and name-keyed settings",
        f"start it on {host} with fleet.py restart there; check Remote Control, account, fleet list",
        f"on failure: start it again here on {me}",
        f"mark {src.get('cwd')} with {MARKER.format(host=host)} and keep its record in moved.json",
    ]
    return {"session": src.get("name"), "session_id": src.get("sid"), "from": me, "to": host,
            "from_cwd": src.get("cwd"), "to_cwd": dst.get("cwd"), "can": not blockers,
            "blockers": blockers, "warnings": warnings, "steps": steps,
            "inventory": {k: src.get(k) for k in ("kind", "permission", "size_kb", "files", "project_kb",
                                                  "extra_claude", "mcp", "secrets", "descendants",
                                                  "launch_path", "skip")}}


def _gb(kb) -> str:
    return f"{(kb or 0) / 1048576:.2f} GB"


# What he hears before a move, one short phrase per thing that stays behind or needs a look.
HEADS = {"chrome": "Claude in Chrome stays here", "launchd": "its launchd jobs stay here",
         "tailnet": "clients wired to this Mac stay pointed here", "ios_signing": "iOS signing stays here",
         "helpers": "its helper processes stay here", "readers": "other agents still point at the old folder",
         "worktrees": "outside worktrees stay here", "secrets": "some secrets are missing there",
         "path_missing": "folders on its PATH are missing there", "mcp_missing": "some MCP programs are missing there",
         "source_launcher": "this Mac's launcher would start it again here",
         "no_remote": "its repo has no git remote", "trust": "you will be asked to trust its folder there",
         "secrets_unchecked": "its secrets could not be checked there"}


def heads_up(plan: dict) -> list:
    """The things in a plan he should hear before it moves: blockers someone accepted, and the
    warnings that change what he will see (no git remote, the trust question). Codes, in order."""
    out = []
    for w in plan.get("warnings") or []:
        code = w.get("code")
        if code == "secrets" and "could not be checked" in str(w.get("why")):
            code = "secrets_unchecked"
        if code in HEADS and ("(accepted)" in str(w.get("why")) or code in ("no_remote", "trust", "secrets_unchecked")):
            if code not in out:
                out.append(code)
    return out


def heads_up_text(name: str, host: str, codes: list) -> str:
    """One line for his phone, before anything is stopped."""
    return f"Moving {name} to {host}. Heads up: " + "; ".join(HEADS[c] for c in codes if c in HEADS) + "."


def verify_report(lines: list) -> dict:
    """{missing, different} from an itemized rsync checksum dry run (changed_lines): what is not
    on the new side at all, and what is there but differs. Empty lists: the copy matches."""
    missing, different = [], []
    for ln in lines or []:
        flags, _, path = ln.partition(" ")
        if not path:
            continue
        (missing if "+++++++" in flags else different).append(path.strip())
    return {"missing": missing, "different": different}


def no_git_remote(folder: str) -> bool:
    """True when the folder is a git repository with no remote (its only copies are on disk)."""
    git = Path(folder, ".git")
    if not git.exists():
        return False
    r = _run(["git", "-C", folder, "remote"], timeout=20)
    return r.returncode == 0 and not r.stdout.strip()


_ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07")
_DIALOGS = (("keep_1m", re.compile(r"Keep 1M", re.I)),
            ("copy_continue", re.compile(r"Copy to .* and continue", re.I)))


def known_dialog(screen: str) -> tuple | None:
    """(label, option number) for the two start-up dialogs a move may meet and answers: the
    autocompact notice ("Keep 1M") and "This session belongs to another account" ("Copy to
    ... and continue"). None for anything else (then the move stops and reports it)."""
    for ln in (screen or "").splitlines():
        ln = _ANSI.sub("", ln)
        m = re.match(r"^\s*(?:❯\s*)?(\d)\.\s+(.*)$", ln)
        if not m:
            continue
        for label, rx in _DIALOGS:
            if rx.search(m.group(2)):
                return label, m.group(1)
    return None


def marker_text(name: str, sid: str, me: str, host: str, dst_cwd: str, when: str, skipped=()) -> str:
    kept = (f"Not copied (--skip), still only here: {', '.join(skipped)}.\n\n" if skipped else "")
    return kept + (f"# Moved to {host}\n\n{name} (conversation {sid}) moved from {me} to {host} on {when}.\n"
            f"It lives at {host}:{dst_cwd} now. This folder is a stale copy: do not work in it or "
            "start a session here.\n\nTo bring it back: on {host}, `fleet.py move {name} {me}`.\n"
            .replace("{host}", host).replace("{name}", name).replace("{me}", me))


# --------------------------------------------------------------------------- source facts
def _run(argv, timeout=120, **kw) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(argv, capture_output=True, text=True, timeout=timeout, **kw)
    except (OSError, subprocess.TimeoutExpired) as e:
        return subprocess.CompletedProcess(argv, 1, "", str(e))


def size_and_count(path: str) -> tuple:
    du = _run(["nice", "-n", "19", "du", "-sk", path], timeout=900)
    kb = int(du.stdout.split()[0]) if du.stdout.split() and du.stdout.split()[0].isdigit() else 0
    return kb, count_files(path)


def count_files(path: str, skip=()) -> int:
    """Files and folders under path, the --skip paths (and what is in them) left out."""
    cut = {os.path.normpath(os.path.join(path, r)) for r in skip}
    n = 0
    for root, dirs, files in os.walk(path):
        dirs[:] = [d for d in dirs if os.path.join(root, d) not in cut]
        n += len(dirs) + len([f for f in files if os.path.join(root, f) not in cut])
    return n


def skip_paths(folder: str, wanted) -> tuple:
    """([relative paths], why) for --skip: each must name something inside the folder."""
    out = []
    for w in wanted or ():
        rel = os.path.normpath(w.strip().strip("/"))
        full = os.path.normpath(os.path.join(folder, rel))
        if not w.strip() or rel in (".", "") or rel.startswith("..") or os.path.isabs(w.strip()) \
                or not full.startswith(folder.rstrip("/") + "/"):
            return [], f"--skip {w!r} is not a path inside {folder}"
        if not os.path.lexists(full):
            return [], f"--skip {w!r}: no such path in {folder}"
        out.append(rel)
    return sorted(set(out)), ""


def scan_folder(folder: str, src_home: str, machine: str) -> dict:
    """Text files near the top of the folder (heavy and generated folders skipped, bounded)."""
    out = {"home_paths": [], "tailnet": [], "secrets": set(), "ios_signing": [], "venv": False, "mcp": {}}
    seen = 0
    for root, dirs, files in os.walk(folder):
        rel = os.path.relpath(root, folder)
        if rel.count(os.sep) >= 4:
            dirs[:] = []
        dirs[:] = [d for d in dirs if d not in SKIP_SCAN]
        if os.path.exists(os.path.join(root, "pyvenv.cfg")):
            out["venv"] = True
        if root.endswith(".xcodeproj"):
            pbx = os.path.join(root, "project.pbxproj")
            try:
                if "DEVELOPMENT_TEAM" in Path(pbx).read_text(errors="ignore"):
                    out["ios_signing"].append(os.path.relpath(root, folder))
            except OSError:
                pass
            dirs[:] = []
            continue
        for f in files:
            if seen >= SCAN_FILES:
                break
            p = os.path.join(root, f)
            if Path(f).suffix.lower() not in TEXT_EXT and f not in (".mcp.json", ".env"):
                continue
            try:
                if os.path.getsize(p) > SCAN_BYTES:
                    continue
                text = Path(p).read_text(errors="ignore")
            except OSError:
                continue
            seen += 1
            r = scan_text(text, src_home, machine)
            relp = os.path.relpath(p, folder)
            if r["home"]:
                out["home_paths"].append(relp)
            if r["tailnet"]:
                out["tailnet"].append(relp)
            out["secrets"].update(r["secrets"])
    out["venv"] = out["venv"] or os.path.exists(os.path.join(folder, ".venv", "pyvenv.cfg"))
    try:
        mcp = json.loads(Path(folder, ".mcp.json").read_text()).get("mcpServers") or {}
        out["mcp"] = {k: (v or {}).get("command", "") for k, v in mcp.items() if isinstance(v, dict)}
    except (OSError, ValueError, AttributeError):
        pass
    out["secrets"] = sorted(out["secrets"])
    return out


def outside_worktrees(folder: str) -> list:
    """Git worktrees of the folder's repository that live outside the folder."""
    out = []
    for g in Path(folder, ".git", "worktrees").glob("*/gitdir"):
        try:
            wt = os.path.dirname(g.read_text().strip())
        except OSError:
            continue
        if not (wt + "/").startswith(folder.rstrip("/") + "/"):
            out.append(wt)
    return sorted(out)


def launchd_refs(folder: str, agents_dir: Path = None) -> list:
    d = agents_dir or Path.home() / "Library" / "LaunchAgents"
    out = []
    for p in sorted(d.glob("*.plist")):
        try:
            if folder.rstrip("/") + "/" in p.read_text(errors="ignore") + "/" or \
                    f">{folder.rstrip('/')}<" in p.read_text(errors="ignore"):
                out.append(p.stem)
        except OSError:
            pass
    return out


def helper_procs(folder: str, exclude: set, procs: list) -> list:
    """Processes (pid, ppid, cmd) outside the session's own tree whose command names the folder."""
    return [f"{pid} {c[:80]}" for pid, _, c in procs
            if pid not in exclude and folder.rstrip("/") + "/" in c + "/" and "fleet.py move" not in c]


def descendants(pid: int, procs: list) -> list:
    kids = {}
    cmd = {}
    for p, pp, c in procs:
        kids.setdefault(pp, []).append(p)
        cmd[p] = c
    out, todo = [], list(kids.get(pid, []))
    while todo:
        p = todo.pop()
        out.append(p)
        todo += kids.get(p, [])
    return [(p, cmd.get(p, "")) for p in out]


def readers(folder: str, own_name: str, personas: dict) -> list:
    """Other personas on this Mac whose notes name the folder."""
    out = []
    for e in personas.values():
        if not isinstance(e, dict) or e.get("name") == own_name or not e.get("cwd"):
            continue
        if os.path.normpath(e["cwd"]) == os.path.normpath(folder):
            continue
        home = str(Path.home())
        forms = {folder, "~" + folder[len(home):] if folder.startswith(home + "/") else folder}
        for f in ("CLAUDE.md", "HANDOFF.md", "OPEN_LOOPS.md"):
            try:
                text = Path(e["cwd"], f).read_text(errors="ignore")
                if any(x in text for x in forms):
                    out.append(e.get("name"))
                    break
            except OSError:
                pass
    return sorted(set(out))


_CHROME = re.compile(r'"type":"tool_use","id":"[^"]*","name":"mcp__claude-in-chrome__')


def uses_chrome(project_dir: str, tail: int = 5_000_000, max_files: int = 300) -> bool:
    """A Claude in Chrome tool was called in any conversation of this folder (sub-agents too).
    Only real calls count: every transcript lists the tool names it could use."""
    files = sorted(Path(project_dir).glob("*.jsonl")) + sorted(Path(project_dir).glob("*/subagents/*.jsonl"))
    for f in files[:max_files]:
        try:
            with open(f, "rb") as h:
                h.seek(max(0, f.stat().st_size - tail))
                if _CHROME.search(h.read().decode("utf-8", "ignore")):
                    return True
        except OSError:
            continue
    return False


def transcript_signals(path: str, folder: str, home: str, tail: int = 20_000_000) -> dict:
    """From the transcript's end: does it use Claude in Chrome, which folders outside its own
    did it write to, which organisation owns it."""
    out = {"chrome": False, "written_outside": [], "owner_org": ""}
    try:
        with open(path, "rb") as f:
            head = f.read(4000).decode("utf-8", "ignore")
            f.seek(max(0, os.path.getsize(path) - tail))
            text = f.read().decode("utf-8", "ignore")
    except OSError:
        return out
    m = re.search(r'"session-owner".*?"organizationUuid":"([0-9a-f-]+)"', head)
    out["owner_org"] = m.group(1) if m else ""
    out["chrome"] = bool(_CHROME.search(text))
    dirs = set()
    for m in re.finditer(r'"name":"(?:Write|Edit|NotebookEdit)","input":\{"file_path":"([^"]+)"', text):
        p = m.group(1)
        carried = os.path.join(home, ".claude", "projects", encode_project(folder) or "-") + "/"
        if p.startswith(home + "/") and not p.startswith((folder.rstrip("/") + "/", carried)):
            dirs.add(os.path.dirname(p))
    out["written_outside"] = sorted(dirs)
    return out


# --------------------------------------------------------------------------- the other Mac
_PROBE = r"""
import base64, json, os, sys, subprocess, glob
a = json.loads(base64.b64decode(sys.argv[1])); H = os.path.expanduser("~"); out = {"home": H}
cwd = a["cwd"].replace("{HOME}", H); out["cwd"] = cwd
out["folder_exists"] = os.path.exists(cwd)
out["folder_ours"] = os.path.exists(os.path.join(cwd, a["ours_marker"]))
proj = os.path.join(H, ".claude", "projects", a["project"]) if a.get("project") else ""
out["conversation_exists"] = bool(proj) and os.path.exists(os.path.join(proj, a["sid"] + ".jsonl"))
try:
    reg = json.load(open(os.path.join(H, ".agentoperator/fleet/personas.json")))
except Exception:
    reg = {}
out["name_taken"] = any(str(e.get("name", "")).casefold() == a["name"].casefold() and s != a["sid"]
                        for s, e in reg.items() if isinstance(e, dict))
out["registered"] = a["sid"] in reg
tm = next((t for t in ("/opt/homebrew/bin/tmux", "/usr/local/bin/tmux") if os.path.exists(t)), "")
out["tmux"] = tm
out["tmux_up"] = bool(tm) and subprocess.run([tm, "ls"], capture_output=True).returncode == 0
out["claude"] = os.path.exists(os.path.join(H, ".local/bin/claude"))
st = os.statvfs(H); out["free_kb"] = st.f_bavail * st.f_frsize // 1024
out["path_missing"] = [d for d in a.get("path_dirs", [])
                       if not os.path.isdir(os.path.expanduser(d.replace("$HOME", H).replace("{HOME}", H)))]
def found(c):
    if not c: return True
    if os.path.isabs(c): return os.path.exists(c)
    return any(os.path.exists(os.path.join(d, c)) for d in
               [os.path.join(H, ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"])
out["mcp_missing"] = [k for k, c in a.get("mcp", {}).items() if not found(c)]
try:  # read only: has Claude on that Mac been told to trust this folder?
    pj = (json.load(open(os.path.join(H, ".claude.json"))).get("projects") or {}).get(cwd) or {}
    out["trusted"] = bool(pj.get("hasTrustDialogAccepted"))
except Exception:
    out["trusted"] = None
print(json.dumps(out))
"""

_REGISTER = r"""
import base64, json, os, sys, time
a = json.loads(base64.b64decode(sys.argv[1]))
sys.path.insert(0, os.path.expanduser(a["fleet_dir"]))
import fleet as F, restart as R
H = os.path.expanduser("~")
def fix(v):
    return json.loads(json.dumps(v).replace("{HOME}", H))
a = fix(a)
sid, entry = a["sid"], a["entry"]
if a.get("undo"):
    F._edit_personas(lambda r: r.pop(sid, None) if (r.get(sid) or {}).get("moved_from") else None)
    if a.get("record"):
        recs = R.load_records(F.LAUNCH_RECORDS)
        if (recs.get(a["record"]["tmux"]) or {}).get("moved_from"):
            recs.pop(a["record"]["tmux"]); R.save_records(F.LAUNCH_RECORDS, recs)
    print(json.dumps({"undone": True})); sys.exit(0)
F._edit_personas(lambda r: r.__setitem__(sid, {**(r.get(sid) or {}), **entry}))
if a.get("record"):
    recs = R.load_records(F.LAUNCH_RECORDS); recs[a["record"]["tmux"]] = a["record"]
    R.save_records(F.LAUNCH_RECORDS, recs)
F.INBOX_DIR.mkdir(parents=True, exist_ok=True)
if a.get("inbox"):
    with (F.INBOX_DIR / f"{sid}.jsonl").open("a") as f:
        f.write(a["inbox"])
name = entry["name"]
mk = os.path.join(a.get("cwd") or "", a.get("marker") or "-")
if a.get("marker") and os.path.isfile(mk):  # it is coming back: the old marker goes to .agent/moves
    os.makedirs(os.path.join(a["cwd"], ".agent", "moves"), exist_ok=True)
    os.rename(mk, os.path.join(a["cwd"], ".agent", "moves", time.strftime("%Y%m%d-%H%M%S-") + a["marker"]))
mv = F._json_file(F.FLEET_DIR / "moved.json")
if sid in mv:
    mv[sid]["returned"] = int(time.time()); F._save_json(F.FLEET_DIR / "moved.json", mv)
if a.get("keep_long"):
    d = F._json_file(F.FLEET_DIR / "keep-long.json"); p = d.setdefault("personas", [])
    if name not in p: p.append(name); F._save_json(F.FLEET_DIR / "keep-long.json", d)
for fn, val in (("human-folders.json", a.get("human_folder")), ("handoff-kicks.json", a.get("handoff_kick"))):
    if val:
        d = F._json_file(F.FLEET_DIR / fn)
        if name not in d: d[name] = val; F._save_json(F.FLEET_DIR / fn, d)
print(json.dumps({"registered": name, "session_id": sid}))
"""

# The target's fleet is older and did not mark the start's question itself: mark its persona
# "start_wait" there (the same shape fleet.py _start_wait_mark writes), so the bridge lists the
# session with its pane and the prompt card shows. Writes nothing else; presses nothing.
_MARK_WAIT = r"""
import base64, json, os, sys, time
a = json.loads(base64.b64decode(sys.argv[1]))
sys.path.insert(0, os.path.expanduser(a["fleet_dir"]))
import fleet as F
mark = {"since": int(time.time()), "pane": a["pane"], "what": a.get("what") or "", "by": "move"}
def apply(r):
    e = r.get(a["sid"])
    if isinstance(e, dict):
        e["pane"] = a["pane"]; e["start_wait"] = mark
F._edit_personas(apply)
print(json.dumps({"marked": True}))
"""

# For --undo: the target's start mark (its pane) and its tmux. Reads only.
_START_WAIT_INFO = r"""
import base64, json, os, sys
a = json.loads(base64.b64decode(sys.argv[1])); H = os.path.expanduser("~")
try:
    e = (json.load(open(os.path.join(H, ".agentoperator/fleet/personas.json"))).get(a["sid"]) or {})
except Exception:
    e = {}
w = e.get("start_wait") if isinstance(e.get("start_wait"), dict) else {}
tm = next((t for t in ("/opt/homebrew/bin/tmux", "/usr/local/bin/tmux") if os.path.exists(t)), "")
print(json.dumps({"pane": w.get("pane") or e.get("pane") or "", "tmux": tm, "registered": bool(e)}))
"""

_VERIFY = r"""
import base64, json, os, sys, glob, subprocess
a = json.loads(base64.b64decode(sys.argv[1])); H = os.path.expanduser("~"); out = {"rc": False, "pids": []}
for f in glob.glob(os.path.join(H, ".claude/sessions/*.json")):
    try: r = json.load(open(f))
    except Exception: continue
    if r.get("sessionId") in a["sids"]:
        out["pids"].append(r.get("pid")); out["rc"] = out["rc"] or bool(r.get("bridgeSessionId"))
        out["session_id"] = r.get("sessionId")
print(json.dumps(out))
"""

# The account the target's panes use: `claude auth status --json` inside the target's tmux
# server, run by the target's own fleet._tmux_job_output (detached `run-shell -b`, output to
# a file). Never a plain `tmux run-shell`: a client killed by a timeout while its job runs
# crashes tmux 3.6a and every session on that Mac (2026-12-04, LESSONS). A target whose
# fleet.py lacks the helper is reported, never checked the unsafe way.
_ACCOUNT = r"""
import base64, json, os, shlex, sys
a = json.loads(base64.b64decode(sys.argv[1]))
sys.path.insert(0, os.path.expanduser(a["fleet_dir"]))
import fleet as F
job = getattr(F, "_tmux_job_output", None)
if job is None:
    print(json.dumps({"error": "fleet.py there has no _tmux_job_output; update it first"})); sys.exit(0)
binary = F._find_bin("claude") or os.path.expanduser("~/.local/bin/claude")
try:
    text = job(f"env -u {F.AUTH_ENV_VAR} {shlex.quote(binary)} auth status --json", a.get("timeout", 30))
except Exception as e:
    print(json.dumps({"error": type(e).__name__})); sys.exit(0)
i, j = text.find("{"), text.rfind("}")
try:
    st = json.loads(text[i:j + 1]) if 0 <= i < j else {}
except ValueError:
    st = {}
print(json.dumps({"org": str(st.get("storedLoginOrganizationUuid") or ""), "logged_in": bool(st.get("loggedIn"))}))
"""


class Ops:
    """Everything a move does to the other Mac (ssh, rsync), and local reads it needs."""

    def __init__(self, host: str, ssh: str, fleet_path: str = "~/code/AgentOperator/fleet/fleet.py", log=None):
        self.host, self.ssh_target, self.fleet_path = host, ssh, fleet_path
        self.log = log or (lambda s: None)

    def ssh(self, cmd: str, timeout: int = 120, stdin: str = None) -> subprocess.CompletedProcess:
        try:
            kw = {"input": stdin} if stdin is not None else {"stdin": subprocess.DEVNULL}
            return subprocess.run(["ssh", *SSH_OPTS, self.ssh_target, cmd], capture_output=True,
                                  text=True, timeout=timeout, **kw)
        except (OSError, subprocess.TimeoutExpired) as e:
            return subprocess.CompletedProcess([], 255, "", str(e))

    def py(self, code: str, arg: dict, timeout: int = 60) -> dict:
        """Run a short Python program on the other Mac (code on stdin, arg as base64 JSON)."""
        import base64
        b = base64.b64encode(json.dumps(arg).encode()).decode()
        r = self.ssh(f"zsh -lc 'python3 - {b}'", timeout, stdin=code)
        try:
            return json.loads(r.stdout.strip().splitlines()[-1])
        except (ValueError, IndexError):
            return {"error": (r.stderr or r.stdout).strip()[-300:] or f"exit {r.returncode}"}

    def home(self) -> str:
        r = self.ssh('printf %s "$HOME"', 30)
        return r.stdout.strip() if r.returncode == 0 and r.stdout.startswith("/") else ""

    def rsync(self, src: str, dst: str, dry_checksum: bool = False, skip=()) -> subprocess.CompletedProcess:
        """src (local, trailing /) to host:dst. Never --delete. Dry checksum: list differences.
        skip: paths inside src the person named with --skip (anchored, so only that one)."""
        argv = ["nice", "-n", "19", "rsync", "-a", "-e", "ssh " + " ".join(SSH_OPTS)]
        argv += [f"--exclude=/{r}" for r in skip]
        if dry_checksum:
            argv += ["-c", "-n", "-i"]
        argv += [src, f"{self.ssh_target}:{dst}"]
        self.log(("check " if dry_checksum else "copy ") + src)
        return _run(argv, timeout=6 * 3600)

    def remote_count(self, path: str, skip=()) -> int:
        cut = "".join(f" -not -path {shlex.quote(path + '/' + r)} -not -path {shlex.quote(path + '/' + r + '/*')}"
                      for r in skip)
        r = self.ssh(f"find {shlex.quote(path)} -mindepth 1{cut} | wc -l", 900)
        return int(r.stdout.strip()) if r.stdout.strip().isdigit() else -1

    def secureshare_names(self) -> set | None:
        r = self.ssh("zsh -lc 'secureShare list'", 60)
        return {ln.split("\t")[0] for ln in r.stdout.splitlines() if ln.strip()} if r.returncode == 0 else None

    def fleet(self, args: list, timeout: int = 200) -> dict:
        cmd = "python3 " + self.fleet_path + " " + " ".join(shlex.quote(a) for a in args)
        r = self.ssh(f"zsh -lc {shlex.quote(cmd)}", timeout)
        try:
            return json.loads(r.stdout.strip().splitlines()[-1])
        except (ValueError, IndexError):
            return {"error": (r.stderr or r.stdout).strip()[-300:] or f"exit {r.returncode}"}

    def tmux(self, tm: str, *args: str) -> str:
        if "run-shell" in args:  # see _ACCOUNT: never through a client that a timeout may kill
            raise ValueError("Ops.tmux never runs run-shell; use the target's fleet._tmux_job_output")
        return self.ssh(" ".join(shlex.quote(a) for a in (tm, *args)), 30).stdout


def changed_lines(rsync_out: str) -> list:
    """Items an itemized checksum dry run would still change (directory time stamps aside)."""
    out = []
    for ln in (rsync_out or "").splitlines():
        ln = ln.rstrip()
        if not ln or ln.startswith(("sending", "sent ", "total size", "building")):
            continue
        if re.match(r"^\.d", ln) or ln.endswith("/") and not ln.startswith((">f", "<f", "cd")):
            continue
        out.append(ln)
    return out
