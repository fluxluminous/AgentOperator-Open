"""humanfiles: the fleet standard for files meant for a human (2026-11-29).

Why this exists: the owner wants the files he asked for (reports, plans, exports, media,
drafts awaiting his approval) apart from agent memory, state and logs, one folder per agent,
so he never wades through agent files to find his own.

Layout, under the human-files root (the Agent Outputs sync's source_root, by default
~/.agentoperator/for-owner; see outputs_sync.py):
    <root>/<AgentName>/INDEX.md        newest first: date · title · description · file
    <root>/<AgentName>/<file>          published files
    <root>/<AgentName>/drafts/<file>   awaiting the owner's approval
    ~/Agent Outputs -> <root>          a visible shortcut, made only when nothing is there
    ~/Agent Outputs/<AgentName> -> <root>/<AgentName>
                                       one link per agent when ~/Agent Outputs is a real
                                       folder (never replaced; a real folder of that name
                                       is left alone, and the result names the store path)
Every publish result says, checked on disk, where the owner opens the file (open_at).
An agent's folder is never doubled: an existing folder whose name matches the persona
ignoring case and non-alphanumerics is reused, and a name that differs entirely gets an
alias in ~/.agentoperator/fleet/human-folders.json ({"sketch2cnc": "SketchToCNC"}).

publish() is the one way in: it copies a file into the caller's own agent folder, never
overwrites (a clash gets "name 2.ext"), and adds the INDEX.md line under a lock through a
temp file and a rename. Agent files (memory, state, handoffs, logs, scratch) belong under
.agent/ in the agent's own project folder, never here.

Pure: block(), index_line(), add_entry(), free_name() and safe_agent() do no I/O beyond
free_name's existence checks. The owner's name is passed in (it lives in fleet settings).
"""

from __future__ import annotations

import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

import outputs_sync

INDEX = "INDEX.md"
DRAFTS = "drafts"
AGENT_DIR = ".agent"
SHORTCUT = "Agent Outputs"
# Never touched by the publishing process when a hub is set (hands_off, 2026-12-06).
ICLOUD = "Library/Mobile Documents"
HANDS_OFF = (SHORTCUT, ICLOUD)
LOCK = ".index.lock"
TITLE_MAX = 120
DESC_MAX = 300
RULE_HEADING = "## Human files (fleet standard)"
# Persona name -> existing folder name, for names that do not match (fleet state, per Mac).
ALIASES = outputs_sync.FLEET_STATE / "human-folders.json"

# OWNER is replaced by the owner's name from settings ("the owner" when none is set).
_BLOCK_TEMPLATE = (
    "## Human files (fleet standard)\n"
    "- Files for OWNER (finished exports, media, visuals, and drafts awaiting OWNER's "
    "approval) go only through the fleet `publish_file(path, title, description, draft)` tool "
    "or `fleet.py publish <file> <title> [description] [--draft]`. It copies the file into "
    "your own folder (OWNER opens it at `~/Agent Outputs/<your fleet name>/`), never "
    "overwrites, and adds a line to that folder's `INDEX.md`.\n"
    "- Publish only when OWNER asked for a file or must see what a conversation cannot carry: "
    "something visual, a file to open or pass on, or a draft awaiting approval. Anything a "
    "conversation covers (recommendations, summaries, status, findings, options) goes in your "
    "reply and notes for a later talk stay under `.agent/`; when unsure, do not publish, and "
    "offer the file in a few words instead.\n"
    "- Anything awaiting OWNER's approval is published with `draft=true` (`--draft`) and lands "
    "in `drafts/`; publish the approved version again without it.\n"
    "- Never put working files there. Your memory, state, handoffs, logs and scratch belong "
    "under `.agent/` in your own project folder; existing ones stay where they are (link "
    "them, never move them), and `HANDOFF.md` and `OPEN_LOOPS.md` stay at your folder root.\n"
)


def block(owner: str = "") -> str:
    """The CLAUDE.md block, naming the owner from settings ("the owner" when none is set)."""
    name = " ".join(str(owner or "").split()) or "the owner"
    return _BLOCK_TEMPLATE.replace("OWNER", name)


# ---------------------------------------------------------------- pure helpers

def one_line(v, n: int) -> str:
    return " ".join(str(v or "").split())[:n]


def safe_agent(name) -> str:
    """The agent's folder name, or ValueError: one path segment, no dot start, no control
    characters, at most 60 characters."""
    n = " ".join(str(name or "").split())
    if (not n or len(n) > 60 or n.startswith(".") or "/" in n or "\\" in n
            or any(ord(c) < 32 or ord(c) == 127 for c in n)):
        raise ValueError(f"'{n[:60]}' cannot be a folder name")
    return n


def safe_file_name(name) -> str:
    """A published file name from a source name, or ValueError. Leading dots are dropped (a
    dotfile is never synced); a secret-looking or build-artifact name is refused."""
    n = os.path.basename(str(name or "")).strip().lstrip(".").strip()
    if not n:
        raise ValueError("the file has no usable name")
    why = outputs_sync.name_reason(n, False)
    if why:
        raise ValueError(f"'{n[:80]}' is not published: {why}")
    return n


def free_name(folder, name: str) -> str:
    """name, or "stem 2.ext", "stem 3.ext" ... : the first that does not exist in folder."""
    d = Path(folder)
    if not os.path.lexists(d / name):
        return name
    stem, ext = outputs_sync.split_ext(name)
    n = 2
    while os.path.lexists(d / f"{stem} {n}{ext}"):
        n += 1
    return f"{stem} {n}{ext}"


def index_header(agent: str) -> str:
    return (f"# Files from {agent}\n\n"
            "Newest first: date · title · what it is · file. Drafts awaiting approval are in "
            "drafts/.\n\n")


def index_line(day: str, title: str, description: str, rel: str) -> str:
    parts = [day, one_line(title, TITLE_MAX)]
    if one_line(description, DESC_MAX):
        parts.append(one_line(description, DESC_MAX))
    parts.append(rel)
    return "- " + " · ".join(parts) + "\n"


def add_entry(text: str, agent: str, line: str) -> str:
    """INDEX.md text with line added as the newest entry: before the first "- " entry, or
    after the existing text when there is none (a new file gets the header). Every other
    byte is kept."""
    text = str(text or "")
    if not text.strip():
        return index_header(agent) + line
    lines = text.splitlines(keepends=True)
    for i, ln in enumerate(lines):
        if ln.startswith("- "):
            return "".join(lines[:i]) + line + "".join(lines[i:])
    sep = "" if text.endswith("\n\n") else "\n" if text.endswith("\n") else "\n\n"
    return text + sep + line


def indexed(text: str, rel: str) -> bool:
    return any(ln.rstrip("\r\n").endswith(" · " + rel) for ln in str(text or "").splitlines())


# ---------------------------------------------------------------- root and folders

def resolve_root(config_path=None) -> Path:
    """The human-files root: the Agent Outputs sync's source_root from its config on this
    Mac (AGENT_OUTPUTS_SYNC_CONFIG or ~/.agentoperator/fleet/outputs-sync.json), else
    outputs_sync.DEFAULT_ROOT. Refuses a root under ~/Documents, ~/Desktop or ~/Downloads."""
    cfg = Path(config_path or os.environ.get("AGENT_OUTPUTS_SYNC_CONFIG")
               or outputs_sync.DEFAULT_CONFIG).expanduser()
    raw = {}
    try:
        raw = json.loads(cfg.read_text())
    except (OSError, ValueError):
        pass
    src = (raw.get("source_root") if isinstance(raw, dict) else "") or outputs_sync.DEFAULT_ROOT
    root = Path(os.path.normpath(outputs_sync.expand(str(src))))
    home = str(Path.home())
    for d in outputs_sync.PRIVATE_DIRS:
        p = os.path.join(home, d)
        if str(root) == p or str(root).startswith(p + os.sep):
            raise ValueError(f"the human-files root must not be under ~/{d}")
    return root


def norm(name) -> str:
    """A name for matching: letters and digits only, case folded ("Sketch To CNC" and
    "sketchtocnc" match; "sketch2cnc" and "SketchToCNC" do not, so that needs an alias)."""
    return re.sub(r"[^0-9a-z]", "", str(name or "").casefold())


def load_aliases(path=None) -> dict:
    """{norm(persona name): folder name} from the alias file in fleet state on this Mac
    (ALIASES: {"sketch2cnc": "SketchToCNC"}), for a persona whose name differs from its
    existing folder. A missing or unreadable file, or a bad entry, is ignored."""
    try:
        raw = json.loads(Path(path or ALIASES).expanduser().read_text())
    except (OSError, ValueError):
        return {}
    out = {}
    for k, v in (raw.items() if isinstance(raw, dict) else []):
        if str(k).startswith("_"):
            continue  # "_comment" and the like
        try:
            out[norm(k)] = safe_agent(v)
        except ValueError:
            continue
    return out


def agent_folder(root, agent: str, aliases=None) -> Path:
    """The agent's folder under root, never a second one for the same agent: the alias
    for this persona when one is set, then the existing first-level folder whose name
    matches ignoring case and non-alphanumerics ("operator" keeps "Operator", "coinbot"
    keeps "CoinBot"; an exact case-insensitive match wins), else root/<agent> as given."""
    agent = safe_agent(agent)
    aliases = load_aliases() if aliases is None else aliases
    want = aliases.get(norm(agent)) or agent
    r = Path(root)
    try:
        dirs = sorted((e.name for e in os.scandir(r) if e.is_dir() and not e.name.startswith(".")))
    except FileNotFoundError:
        dirs = []
    for name in dirs:
        if name.casefold() == want.casefold():
            return r / name
    for name in dirs:
        if norm(name) and norm(name) == norm(want):
            return r / name
    return r / want


def leads_into_icloud(link, home=None) -> bool:
    """True when link is a symlink whose own target is in iCloud Drive (~/Library/Mobile
    Documents), judged from readlink alone. Following such a link (realpath, isdir, stat)
    from an agent's process (held responsible: tmux) raises the macOS dialog '"tmux" wants
    to access files managed by "iCloud Drive"' and the call blocks until someone answers it
    on that Mac (goldmac, Dec 9 2026: publish_file hung, and with it every later fleet
    tool of that session)."""
    try:
        t = os.readlink(link)
    except OSError:
        return False
    if t == "~" or t.startswith("~/"):
        t = os.path.normpath(str(home or Path.home())) + t[1:]
    return in_icloud(os.path.join(os.path.dirname(str(link)), t))


def in_icloud(path) -> bool:
    """True when path is in any home's Library/Mobile Documents (iCloud Drive), by name
    only, case ignored, no file system call."""
    t = os.path.normpath(str(path or "")) + os.sep
    return (os.sep + ICLOUD + os.sep).casefold() in t.casefold()


def ensure_shortcut(root, home=None, follow_icloud: bool = True) -> str:
    """~/Agent Outputs -> root. "created", "present" (already that link), or "left alone
    (<what is there>)": an existing file, folder or other link is never replaced.
    follow_icloud=False: a link into iCloud Drive is judged by readlink alone."""
    link = Path(home or Path.home()) / SHORTCUT
    if os.path.islink(link):
        if not follow_icloud and leads_into_icloud(link, home):
            return f"left alone (a link into iCloud Drive, not followed: {os.readlink(link)})"
        target = os.path.realpath(link)
        if target == os.path.realpath(root):
            return "present"
        return f"left alone (a link to {os.readlink(link)})"
    if os.path.lexists(link):
        return "left alone (a folder)" if link.is_dir() else "left alone (a file)"
    try:
        os.symlink(str(root), str(link))
    except FileExistsError:
        return "left alone (made by something else just now)"
    except OSError as e:
        return f"not made ({type(e).__name__})"
    return "created"


def _entry(folder, name: str):
    """The entry in folder named name ignoring case (macOS folders usually ignore case), or
    None."""
    try:
        for e in os.scandir(folder):
            if e.name.casefold() == name.casefold():
                return Path(folder) / e.name
    except OSError:
        return None
    return None


def _ensure_entry(base: Path, target: Path) -> str:
    """base/<target name> -> target. "created", "present", or "left alone (<what is
    there>)": an existing entry of that name is never replaced, moved or entered."""
    have = _entry(base, target.name)
    if have is not None:
        if os.path.islink(have):
            if os.path.realpath(have) == os.path.realpath(target):
                return "present"
            return f"left alone (a link to {os.readlink(have)})"
        return "left alone (a folder)" if have.is_dir() else "left alone (a file)"
    try:
        os.symlink(str(target), str(base / target.name))
    except FileExistsError:
        return "left alone (made by something else just now)"
    except OSError as e:
        return f"not made ({type(e).__name__})"
    return "created"


def ensure_entries(root, home=None) -> dict:
    """When ~/Agent Outputs is a real folder instead of the shortcut to root (bluemac,
    2026-11-30: made by hand before the first publish there), give it one entry per agent
    folder in root: a link <name> -> root/<name> where no entry of that name exists. Never
    deletes, moves or replaces anything in it, and never looks inside what is there.
    {agent folder name: "created" | "present" | "left alone (...)"}; {} when ~/Agent Outputs
    is the shortcut, another link, a file or missing."""
    base = Path(home or Path.home()) / SHORTCUT
    if os.path.islink(base) or not base.is_dir():
        return {}
    try:
        names = sorted(e.name for e in os.scandir(root)
                       if e.is_dir(follow_symlinks=False) and not e.name.startswith("."))
    except OSError:
        return {}
    return {n: _ensure_entry(base, Path(root) / n) for n in names}


def where_to_open(folder: Path, rel: str, home=None, owner: str = "",
                  follow_icloud: bool = True) -> tuple:
    """(the path the owner opens, a sentence for the agent saying where he finds the file).
    Checked on disk, so it is always true: ~/Agent Outputs/<agent>/<rel> when that path
    reaches the published file, else the file's own path in the store with the reason."""
    final = Path(folder) / rel
    who = one_line(owner, 40) or "the owner"
    base = Path(home or Path.home()) / SHORTCUT
    if not follow_icloud and leads_into_icloud(base, home):  # following can raise a dialog
        return str(final), (f"{base} leads into iCloud Drive, which this process does not "
                            f"open, so {who} finds it at {final}")
    entry = _entry(base, folder.name) if os.path.isdir(base) else None
    if entry is not None:
        seen = entry / rel
        if os.path.lexists(seen) and os.path.realpath(seen) == os.path.realpath(final):
            return str(seen), f"{who[0].upper() + who[1:]} finds it at {seen}"
    if entry is not None and not os.path.islink(base) and not os.path.islink(entry):
        why = (f"{entry} is a separate folder (left alone, not this agent's published "
               "files), so")
    elif os.path.lexists(base) and not os.path.isdir(base):
        why = f"{base} is not a folder, so"
    elif os.path.lexists(base):
        why = f"{base} does not reach this agent's folder, so"
    else:
        why = f"{base} could not be made, so"
    return str(final), f"{why} {who} finds it at {final}"


def _sha(path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _write_atomic(path: Path, text: str) -> None:
    real = path.resolve() if path.exists() else path
    mode = (real.stat().st_mode & 0o7777) if real.exists() else 0o644
    fd, tmp = tempfile.mkstemp(dir=str(real.parent), prefix=f".{real.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w") as f:
            f.write(text)
        os.chmod(tmp, mode)
        os.replace(tmp, real)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


# ---------------------------------------------------------------- publish

def hands_off(path, home=None) -> str:
    """With a hub set, the part of the home folder the publishing process never touches
    (2026-12-06): "~/Agent Outputs" or "~/Library/Mobile Documents" when path is one of them
    or under one (by name only, case ignored, no file system call), else "". On the hub
    ~/Agent Outputs leads into iCloud Drive, and an agent's own process (tmux, claude) may
    not hold the iCloud Drive grant: touching it can raise a macOS permission dialog."""
    home = os.path.normpath(str(home or Path.home()))
    p = str(path or "")
    if p == "~" or p.startswith("~/"):
        p = home + p[1:]
    p = os.path.normpath(os.path.join(home, p))
    for d in HANDS_OFF:
        base = os.path.join(home, d).casefold()
        if p.casefold() == base or p.casefold().startswith(base + os.sep):
            return "~/" + d
    return ""



def publish(src, agent: str, title: str, description: str = "", draft: bool = False,
            root=None, today: str = None, aliases=None, owner: str = "",
            shortcut: bool = True, hub_set: bool = False) -> dict:
    """Copy src into root/<agent>/ (drafts/ when draft) and add its INDEX.md line, newest
    first. {"ok": True, "path": final path, "file": relative name, "indexed": bool, ...} or
    {"ok": False, "error"}. Never overwrites: a clash gets "name 2.ext". The same bytes
    already at that name are not copied again (indexed if missing). A file already inside
    the agent's folder is indexed where it is. The caller establishes `agent`.
    shortcut=False leaves ~/Agent Outputs alone (on the hub, where it leads to the hub root,
    not to this store). hub_set=True (a hub is configured, so the hub says where the owner
    opens the file): ~/Agent Outputs and ~/Library/Mobile Documents are never touched, not
    even stat'ed (hands_off): no shortcut, no entries, and open_at is the store path."""
    try:
        root = Path(root) if root else resolve_root()
        agent = safe_agent(agent)
    except ValueError as e:
        return {"ok": False, "error": str(e)}
    title_ = one_line(title, TITLE_MAX)
    if not title_:
        return {"ok": False, "error": "a title is required"}
    p = Path(os.path.expanduser(str(src or "")))
    if not p.is_absolute():
        return {"ok": False, "error": "the path must be absolute"}
    home = str(Path.home())
    for d in outputs_sync.PRIVATE_DIRS:
        base = os.path.join(home, d)
        if str(p) == base or str(p).startswith(base + os.sep):
            return {"ok": False, "error": f"files under ~/{d} are not read (macOS may ask "
                                          "permission); write the file in your own folder first"}
    if hub_set:
        for what, where in (("files under", p), ("a human-files root under", root)):
            d = hands_off(where, home)
            if d:
                return {"ok": False, "error": f"{what} {d} are not touched here when a hub is "
                                              "set (macOS may ask permission); write the file "
                                              "in your own folder first"}
    if not p.is_file():
        return {"ok": False, "error": f"no such file: {p}" if not p.exists()
                else f"not a regular file: {p}"}
    folder = agent_folder(root, agent, aliases)
    today = today or time.strftime("%Y-%m-%d")
    try:
        folder.mkdir(parents=True, exist_ok=True)
    except OSError as e:
        return {"ok": False, "error": f"cannot make {folder} ({type(e).__name__})"}
    real_src = Path(os.path.realpath(p))
    real_folder = Path(os.path.realpath(folder))
    in_place = str(real_src).startswith(str(real_folder) + os.sep)
    out = {"agent": folder.name, "folder": str(folder), "draft": bool(draft)}
    with open(folder / LOCK, "w") as lf:
        fcntl.flock(lf, fcntl.LOCK_EX)
        idx = folder / INDEX
        try:
            before = idx.read_text(errors="replace") if idx.exists() else ""
        except OSError as e:
            return {"ok": False, "error": f"cannot read {INDEX} ({type(e).__name__})"}
        copied = None
        if in_place:
            rel = real_src.relative_to(real_folder).as_posix()
            if any(part.startswith(".") for part in rel.split("/")):
                return {"ok": False, "error": "a dotfile or a file in a dot folder is never "
                                              "shown to the owner"}
            if rel == INDEX:
                return {"ok": False, "error": f"{INDEX} itself is not published"}
            final, how = folder / rel, "indexed in place"
        else:
            try:
                name = safe_file_name(p.name)
            except ValueError as e:
                return {"ok": False, "error": str(e)}
            dest_dir = folder / DRAFTS if draft else folder
            try:
                dest_dir.mkdir(exist_ok=True)
            except OSError as e:
                return {"ok": False, "error": f"cannot make {dest_dir} ({type(e).__name__})"}
            same = dest_dir / name
            if same.is_file() and not same.is_symlink() and _sha(same) == _sha(p):
                final, how = same, "already there"
            else:
                final = dest_dir / free_name(dest_dir, name)
                fd, tmp = tempfile.mkstemp(dir=str(dest_dir), prefix=".publish.", suffix=".tmp")
                os.close(fd)
                try:
                    shutil.copy2(str(p), tmp)
                    os.link(tmp, final)  # fails rather than overwrite anything there
                except OSError as e:
                    return {"ok": False, "error": f"cannot copy into {dest_dir} "
                                                  f"({type(e).__name__})"}
                finally:
                    try:
                        os.unlink(tmp)
                    except OSError:
                        pass
                copied, how = final, "copied"
            rel = final.relative_to(folder).as_posix()
        added = False
        if not indexed(before, rel):
            try:
                _write_atomic(idx, add_entry(before, folder.name,
                                             index_line(today, title_, description, rel)))
                added = True
            except OSError as e:
                if copied:
                    try:
                        os.unlink(copied)
                    except OSError:
                        pass
                return {"ok": False, "error": f"cannot write {INDEX} ({type(e).__name__}); "
                                              "nothing was published"}
    out.update(ok=True, path=str(final), file=rel, action=how, indexed=added or indexed(before, rel))
    if not added:
        out["note"] = "INDEX.md already lists this file"
    cap = outputs_sync.DEFAULT_MAX_MB << 20
    try:
        if final.stat().st_size > cap:
            out["note"] = (f"over {outputs_sync.DEFAULT_MAX_MB} MB: the Drive sync may skip it")
    except OSError:
        pass
    if hub_set:
        # The hub's answer (to_hub) replaces this when the file reaches the hub; until then
        # the store path is where it is, said without looking at ~/Agent Outputs.
        who = one_line(owner, 40) or "the owner"
        out["open_at"], out["where"] = str(final), f"{who[0].upper() + who[1:]} finds it at {final}"
        return out
    # A link into iCloud Drive is followed only by a process already writing there (the hub's
    # receive, its root in iCloud Drive). From an agent's own process (tmux) following it can
    # raise a macOS dialog and block until answered (goldmac, Dec 9 2026).
    icloud_ok = in_icloud(root)
    if shortcut:
        out["shortcut"] = ensure_shortcut(root, follow_icloud=icloud_ok)
        entries = ensure_entries(root)
        if entries:
            out["entries"] = entries
    out["open_at"], out["where"] = where_to_open(folder, rel, owner=owner,
                                                 follow_icloud=icloud_ok)
    return out


# ---------------------------------------------------------------- the hub (2026-12-06)
#
# One home for published files: a folder on one Mac (bluemac's iCloud Drive "Agent Outputs",
# so it is on bluemac at once and iCloud carries it to his other devices). The owner, 2026-12-06:
# [the owner's words, omitted]
# .
# Every publish still lands in this Mac's store first (the fallback), then is delivered to
# the hub: on the hub by a child process, from any other Mac over the existing ssh
# (BatchMode, the file on stdin, `humanfiles.py receive` there doing the same publish into
# the hub root: own folder, drafts/, never overwriting, INDEX.md line). A delivery that
# fails is queued in PENDING and retried on the next publish from this Mac: no timer.
# The hub settings live in fleet/config.json "human_files" on each Mac (fleet.py _hub()).

HUB_TIMEOUT_S = 60
HUB_RETRY_MAX = 10
PENDING = outputs_sync.FLEET_STATE / "hub-pending.json"


def _run(*a, **k):
    """subprocess.run, a seam for tests (a faked ssh)."""
    return subprocess.run(*a, **k)


def _remote_path(p) -> str:
    """p for a remote sh command line: quoted, with a leading ~/ left to the remote $HOME."""
    import shlex
    p = str(p)
    if p == "~":
        return '"$HOME"'
    if p.startswith("~/"):
        return '"$HOME"/' + shlex.quote(p[2:])
    return shlex.quote(p)


def hub_command(hub: dict, args: dict) -> list:
    """The argv that runs `humanfiles.py receive <args JSON>` on the hub: a child process
    on the hub itself, else ssh (BatchMode, so it fails instead of asking)."""
    import shlex
    payload = json.dumps(args, separators=(",", ":"))
    if hub.get("local"):
        return [str(hub.get("python") or "python3"), os.path.expanduser(str(hub["script"])),
                "receive", payload]
    remote = (f"{shlex.quote(str(hub.get('python') or 'python3'))} "
              f"{_remote_path(hub['script'])} receive {shlex.quote(payload)}")
    return ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", str(hub["ssh"]), remote]


def deliver(src, agent: str, title: str, description: str, draft: bool, today: str,
            hub: dict, owner: str = "", run=None, timeout: float = HUB_TIMEOUT_S) -> dict:
    """Send one published file to the hub. {"ok": True, "path", "open_at", "where", ...}
    as the hub's publish answered, or {"ok": False, "error", "unreachable": bool}."""
    run = run or _run
    if hub.get("local"):
        timeout = min(timeout, 20)  # a local copy is quick; never hang a publish on the hub
    args = {"root": str(hub["root"]), "agent": agent, "name": os.path.basename(str(src)),
            "title": title, "description": description, "draft": bool(draft),
            "today": today, "owner": owner}
    try:
        with open(src, "rb") as f:
            r = run(hub_command(hub, args), stdin=f, capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return {"ok": False, "unreachable": True,
                "error": f"no answer from {hub.get('machine')} in {int(timeout)} s"}
    except OSError as e:
        return {"ok": False, "error": f"could not run the delivery ({type(e).__name__})"}
    out = r.stdout.decode(errors="replace") if isinstance(r.stdout, bytes) else str(r.stdout or "")
    err = r.stderr.decode(errors="replace") if isinstance(r.stderr, bytes) else str(r.stderr or "")
    if r.returncode == 255 and not hub.get("local"):
        return {"ok": False, "unreachable": True,
                "error": (err.strip().splitlines() or ["ssh failed"])[-1][:200]}
    lines = [ln for ln in out.strip().splitlines() if ln.strip()]
    try:
        res = json.loads(lines[-1]) if lines else {}
    except ValueError:
        res = {}
    if not isinstance(res, dict) or "ok" not in res:
        return {"ok": False, "error": (err.strip() or out.strip() or
                                       f"exit {r.returncode}")[-200:]}
    return res


def _pending_update(fn, path=None) -> list:
    """Apply fn to the pending list under a lock and write it back; returns the new list."""
    path = Path(path or PENDING)
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(str(path) + ".lock", "w") as lf:
        fcntl.flock(lf, fcntl.LOCK_EX)
        try:
            items = json.loads(path.read_text())
            items = items if isinstance(items, list) else []
        except (OSError, ValueError):
            items = []
        new = fn(items)
        if new != items or not path.exists():
            _write_atomic(path, json.dumps(new, indent=1) + "\n")
        return new


def _drop(src):
    return lambda xs: [x for x in xs if x.get("src") != src]


def to_hub(r: dict, title: str, description: str, today: str, hub: dict, owner: str = "",
           run=None, pending=None, timeout: float = HUB_TIMEOUT_S) -> dict:
    """After a store publish (r, ok): deliver it to the hub, then retry what earlier
    publishes from this Mac left pending (oldest first, up to HUB_RETRY_MAX, stopping at
    the first unreachable). Returns r with "hub" and a true "open_at" and "where"."""
    who = one_line(owner, 40) or "the owner"
    machine = str(hub.get("machine") or "the hub")
    src = r["path"]
    item = {"src": src, "agent": r["agent"], "title": one_line(title, TITLE_MAX),
            "description": one_line(description, DESC_MAX), "draft": bool(r.get("draft")),
            "today": today, "since": time.strftime("%Y-%m-%d %H:%M")}
    if hub.get("error"):
        # No usable hub (not in hosts.json, no hub_ssh): nothing can be sent, so the pending
        # retry below must not run either (deliver() needs hub["script"]; KeyError, 2026-12-06).
        d = {"ok": False, "unreachable": True, "error": hub["error"]}
    else:
        d = deliver(src, r["agent"], title, description, bool(r.get("draft")), today,
                    hub, owner, run, timeout)
    info = {"machine": machine, "delivered": bool(d.get("ok"))}
    if d.get("ok"):
        info["path"] = d.get("path")
        said = d.get("where") or f"{who} finds it at {d.get('path')}"
        r = dict(r, open_at=d.get("open_at") or d.get("path"), where=f"{said} on {machine}")
        _pending_update(_drop(src), pending)
    else:
        info["error"] = str(d.get("error") or "")[:200]
        _pending_update(lambda xs: _drop(src)(xs) + [item], pending)
        r = dict(r, where=f"{r.get('where')} on this Mac. It is not on {machine} yet "
                          f"({info['error']}); it stays here and goes to {machine} with the "
                          "next publish from this Mac")
    sent = []
    if d.get("ok") or not d.get("unreachable"):
        for x in _pending_update(lambda xs: xs, pending)[:HUB_RETRY_MAX]:
            xs = str(x.get("src") or "")
            if xs == src:
                continue
            if not os.path.isfile(xs):
                _pending_update(_drop(xs), pending)  # gone from the store: nothing to send
                continue
            dx = deliver(xs, x.get("agent") or r["agent"], x.get("title") or "",
                         x.get("description") or "", bool(x.get("draft")),
                         x.get("today") or today, hub, owner, run, timeout)
            if dx.get("ok"):
                sent.append(os.path.basename(xs))
                _pending_update(_drop(xs), pending)
            elif dx.get("unreachable"):
                break
    if sent:
        info["also_delivered"] = sent
    left = len(_pending_update(lambda xs: xs, pending))
    if left:
        info["pending"] = left
    return dict(r, hub=info)


def receive(stream, args: dict) -> dict:
    """On the hub: publish the bytes on stream into args["root"] exactly as publish() does
    (the agent's own folder, drafts/, never overwriting, INDEX.md), with ~/Agent Outputs
    led to that root here. Run by `humanfiles.py receive <args JSON>`."""
    root = os.path.expanduser(str(args.get("root") or ""))
    if not os.path.isabs(root):
        return {"ok": False, "error": "the hub root must be an absolute path"}
    try:
        name = safe_file_name(args.get("name"))
    except ValueError as e:
        return {"ok": False, "error": str(e)}
    tmpdir = tempfile.mkdtemp(prefix="hub-receive.")
    try:
        tmp = os.path.join(tmpdir, name)
        with open(tmp, "wb") as f:
            shutil.copyfileobj(stream, f, 1 << 20)
        return publish(tmp, args.get("agent"), args.get("title"), args.get("description") or "",
                       bool(args.get("draft")), root=root, today=args.get("today"),
                       owner=args.get("owner") or "")
    except OSError as e:
        return {"ok": False, "error": f"cannot receive the file ({type(e).__name__})"}
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


def main(argv=None) -> int:
    import sys
    argv = list(sys.argv[1:] if argv is None else argv)
    if len(argv) != 2 or argv[0] != "receive":
        print("usage: humanfiles.py receive '<args JSON>'  (file bytes on stdin)",
              file=sys.stderr)
        return 2
    try:
        args = json.loads(argv[1])
    except ValueError:
        args = None
    if not isinstance(args, dict):
        print(json.dumps({"ok": False, "error": "bad arguments"}))
        return 1
    r = receive(sys.stdin.buffer, args)
    print(json.dumps(r))
    return 0 if r.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
