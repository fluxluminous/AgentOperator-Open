"""humanfiles: the fleet standard for files meant for a human.

Why this exists: files the owner asked for (reports, plans, exports, media, drafts awaiting
approval) are kept apart from agent memory, state and logs, one folder per agent, so the
owner never wades through agent files to find them.

Layout, under the human-files root (the Agent Outputs sync's source_root, by default
~/.agentoperator/for-owner; see outputs_sync.py):
    <root>/<AgentName>/INDEX.md        newest first: date · title · description · file
    <root>/<AgentName>/<file>          published files
    <root>/<AgentName>/drafts/<file>   awaiting the owner's approval
    ~/Agent Outputs -> <root>          a visible shortcut, made only when nothing is there
An agent's folder is never doubled: an existing folder whose name matches the persona
ignoring case and non-alphanumerics is reused, and a name that differs entirely gets an
alias in ~/.agentoperator/fleet/human-folders.json ({"designbot": "DesignBot"}).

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
import tempfile
import time
from pathlib import Path

import outputs_sync

INDEX = "INDEX.md"
DRAFTS = "drafts"
AGENT_DIR = ".agent"
SHORTCUT = "Agent Outputs"
LOCK = ".index.lock"
TITLE_MAX = 120
DESC_MAX = 300
RULE_HEADING = "## Human files (fleet standard)"
# Persona name -> existing folder name, for names that do not match (fleet state, per Mac).
ALIASES = outputs_sync.FLEET_STATE / "human-folders.json"

# OWNER is replaced by the owner's name from settings ("the owner" when none is set).
_BLOCK_TEMPLATE = (
    "## Human files (fleet standard)\n"
    "- Files for OWNER (finished reports, plans, exports, media, and drafts awaiting OWNER's "
    "approval) go only through the fleet `publish_file(path, title, description, draft)` tool "
    "or `fleet.py publish <file> <title> [description] [--draft]`. It copies the file into "
    "your own folder (OWNER opens it at `~/Agent Outputs/<your fleet name>/`), never "
    "overwrites, and adds a line to that folder's `INDEX.md`.\n"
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
    """A name for matching: letters and digits only, case folded ("Design-Bot" and
    "designbot" match; "designbot" and "DesignBot" do not, so that needs an alias)."""
    return re.sub(r"[^0-9a-z]", "", str(name or "").casefold())


def load_aliases(path=None) -> dict:
    """{norm(persona name): folder name} from the alias file in fleet state on this Mac
    (ALIASES: {"designbot": "DesignBot"}), for a persona whose name differs from its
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
    matches ignoring case and non-alphanumerics ("operator" keeps "Operator", "mabelbot"
    keeps "MabelBot"; an exact case-insensitive match wins), else root/<agent> as given."""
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


def ensure_shortcut(root, home=None) -> str:
    """~/Agent Outputs -> root. "created", "present" (already that link), or "left alone
    (<what is there>)": an existing file, folder or other link is never replaced."""
    link = Path(home or Path.home()) / SHORTCUT
    if os.path.islink(link):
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

def publish(src, agent: str, title: str, description: str = "", draft: bool = False,
            root=None, today: str = None, aliases=None) -> dict:
    """Copy src into root/<agent>/ (drafts/ when draft) and add its INDEX.md line, newest
    first. {"ok": True, "path": final path, "file": relative name, "indexed": bool, ...} or
    {"ok": False, "error"}. Never overwrites: a clash gets "name 2.ext". The same bytes
    already at that name are not copied again (indexed if missing). A file already inside
    the agent's folder is indexed where it is. The caller establishes `agent`."""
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
    out["shortcut"] = ensure_shortcut(root)
    return out
