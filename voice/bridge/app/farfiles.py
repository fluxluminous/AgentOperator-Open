"""Attachments for a session on another Mac (2026-12-10).

The bridge stores what the owner attaches on its own Mac (uploads.py) and the message names those
paths. A session on another Mac cannot Read them (Dec 10, 9:38 AM: ProChat on goldmac got a
redmac path, and ssh from goldmac to redmac is refused by design), so before the message
goes out the bridge copies the files to the session's own Mac and the message names the copies.

Route: the bridge's own ssh to that Mac (remote.ssh_argv: BatchMode, ConnectTimeout, the shared
ControlMaster), the same one that types into its tmux pane. One ssh per message: the files go
as one tar stream on ssh's stdin and the Mac unpacks them with its own /usr/bin/tar. No new
program, no scp, no new key; nothing that can show a dialog on either Mac.

Destination: <the session's folder>/.agent/uploads/<rel>, where <rel> is the path under the
bridge's uploads folder (<session>/<YYYY-MM-DD>/<file>), so it sits in the agent's own folder
(its Read tool needs no extra permission) and the page's thumbnails (web/attach.js uploadUrl,
which reads what follows "/uploads/") still find the bridge's copy. A .gitignore of "*" keeps the
folder out of the agent's git. When the folder is unknown or sits in a folder macOS guards
(Desktop, Documents, Downloads, iCloud and the like: a write there over ssh could be refused or
asked about), the copy goes to ~/.agentoperator/fleet/uploads/<rel> on that Mac instead.

A file over INLINE_MAX (a long video) is not copied in the send path: its frames are, and the
video itself follows in the background. When the copy fails or times out the message is never
dropped or held: it goes out with one plain line that the files are still on this Mac, the copy
is kept as pending (config/far-uploads-pending.json) and tried again in the background, and when
it lands the session gets one short note with the new paths. POST /api/uploads/redeliver tries
every pending copy again at once.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import shlex
import tarfile
import time
import uuid
from pathlib import Path
from typing import Any, Awaitable, Callable

from . import procs, reliabilitylog, sendorigin, site, uploads, videos
from . import remote as remote_mod

log = logging.getLogger("fleetvoice.farfiles")

INLINE_MAX = 30 * 1024 * 1024  # bytes per file copied in the send path (uploads.MAX_BYTES is 25 MB)
INLINE_TIMEOUT_MIN = 8.0  # seconds: a 1.5 MB screenshot over the tailnet takes well under one
INLINE_TIMEOUT_MAX = 30.0
BACKGROUND_TIMEOUT_MAX = 900.0
RETRY_DELAYS = (30.0, 120.0, 600.0)  # seconds before each background try
LOCATE_WAIT = 5.0  # seconds to ask the other Macs where an unknown session lives
PENDING_NAME = "far-uploads-pending.json"
FALLBACK = ".agentoperator/fleet/uploads"  # under that Mac's home
GUARDED = ("Desktop", "Documents", "Downloads", "Library", "Pictures", "Movies", "Music", "Public")

# copier(target, tar_path, script, timeout) -> (ok, detail): detail is the far folder's
# absolute path on success, the reason otherwise. Tests pass their own.
Copier = Callable[[str, str, str, float], Awaitable[tuple[bool, str]]]


# ---------- where the session lives ------------------------------------------------------------
def place(m: Any, sid: str) -> dict | None:
    """{machine, target, cwd, home} when session `sid` runs on another Mac, else None (this Mac,
    or not known). The fresh roster (remote_index) first, then the live relay, then the last
    place the bridge remembers for it."""
    sid = m.resolve(sid) if hasattr(m, "resolve") else sid
    here = getattr(m, "machine", None)
    hosts = _hosts(m)
    info = (getattr(m, "remote_index", None) or {}).get(sid)
    if info and info.get("machine") not in (None, here):
        return {"machine": info["machine"], "target": info.get("target") or hosts.get(info["machine"]),
                "cwd": info.get("cwd") or "", "home": info.get("home") or ""}
    s = (getattr(m, "sessions", None) or {}).get(sid)
    if s is not None:
        mach = getattr(s, "machine", None)
        if mach in (None, here):
            return None
        return {"machine": mach, "target": getattr(s, "remote_target", None) or hosts.get(mach),
                "cwd": getattr(s, "cwd", "") or "", "home": getattr(s, "remote_home", "") or ""}
    pl = (getattr(m, "remote_places", None) or {}).get(sid)
    if pl and pl.get("machine") not in (None, here) and pl["machine"] in hosts:
        return {"machine": pl["machine"], "target": hosts[pl["machine"]], "cwd": pl.get("cwd") or "", "home": ""}
    return None


def _hosts(m: Any) -> dict:
    try:
        return dict(m.hosts_loader() or {})
    except Exception:  # noqa: BLE001
        return {}


def _known_here(m: Any, sid: str) -> bool:
    s = (getattr(m, "sessions", None) or {}).get(sid)
    return s is not None and getattr(s, "machine", None) in (None, getattr(m, "machine", None))


async def locate(m: Any, sid: str) -> dict | None:
    """place(), after one bounded look at the other Macs when the session is not known at all
    (the same look attach() takes for an unknown session)."""
    p = place(m, sid)
    if p or _known_here(m, sid) or not _hosts(m) or not hasattr(m, "remote_rows"):
        return p
    try:
        await asyncio.wait_for(m.remote_rows(), LOCATE_WAIT)
    except Exception as e:  # noqa: BLE001  not found: today's behaviour (this Mac)
        log.info("attachments: could not ask the other Macs where %s is: %r", sid[:8], e)
    return place(m, sid)


# ---------- the far folder ----------------------------------------------------------------------
def guarded(path: str, home: str = "") -> bool:
    """A folder macOS guards (or iCloud, or another volume): never written to over ssh."""
    p = path.rstrip("/")
    if not p.startswith("/") or p.startswith("/Volumes/") or "Mobile Documents" in p:
        return True
    homes = [home.rstrip("/")] if home else []
    mm = re.match(r"^(/Users/[^/]+)", p)
    if mm:
        homes.append(mm.group(1))
    return any(p == f"{h}/{g}" or p.startswith(f"{h}/{g}/") for h in homes for g in GUARDED)


def base_dir(cwd: str, home: str) -> str:
    """The far uploads folder as a shell word: the session's own <cwd>/.agent/uploads, else
    <home>/.agentoperator/fleet/uploads ("$HOME/..." when the home is not known)."""
    if cwd and cwd.startswith("/") and cwd.rstrip("/") not in ("", home.rstrip("/")) and not guarded(cwd, home):
        return shlex.quote(cwd.rstrip("/") + "/.agent/uploads")
    if home and home.startswith("/"):
        return shlex.quote(home.rstrip("/") + "/" + FALLBACK)
    return '"$HOME"/' + FALLBACK


def copy_script(base_word: str) -> str:
    """Make the folder (with a .gitignore of "*" so the agent's git never sees it), unpack the tar
    from stdin into it, and print its absolute path."""
    return (f'b={base_word}; mkdir -p "$b" && {{ [ -f "$b/.gitignore" ] || printf "*\\n" > "$b/.gitignore"; }} '
            '&& /usr/bin/tar -xf - -C "$b" && printf "@@AT %s\\n" "$(cd "$b" && pwd -P)"')


def _root() -> str:
    return os.path.realpath(uploads.UPLOAD_ROOT)


def rel(path: str, root: str | None = None) -> str:
    return os.path.relpath(os.path.realpath(path), root or _root())


def members(paths: list[str], root: str | None = None) -> list[tuple[str, str]]:
    """(local file, name in the tar) for each attachment and, for a video, its frames folder."""
    root = root or _root()
    out: list[tuple[str, str]] = []
    for p in paths:
        out.append((p, rel(p, root)))
        fd = videos.frames_dir(Path(p))
        if fd.is_dir():
            for f in sorted(fd.iterdir()):
                if f.is_file():
                    out.append((str(f), rel(str(f), root)))
    return out


def build_tar(items: list[tuple[str, str]], out: Path) -> int:
    """Write the tar; returns the bytes of the files in it."""
    total = 0
    out.parent.mkdir(parents=True, exist_ok=True)
    with tarfile.open(out, "w", format=tarfile.PAX_FORMAT) as t:
        for src, name in items:
            t.add(src, arcname=name, recursive=False)
            total += os.path.getsize(src)
    return total


def _outbox() -> Path:
    return Path(_root()) / ".outbox"


def inline_timeout(n: int) -> float:
    return max(INLINE_TIMEOUT_MIN, min(INLINE_TIMEOUT_MAX, INLINE_TIMEOUT_MIN + n / (2 * 1024 * 1024)))


def background_timeout(n: int) -> float:
    return max(60.0, min(BACKGROUND_TIMEOUT_MAX, 60.0 + n / (1024 * 1024)))


async def ssh_copy(target: str, tar_path: str, script: str, timeout: float) -> tuple[bool, str]:
    """The tar on ssh's stdin, unpacked by the far Mac (remote.ssh_argv: BatchMode, short connect
    timeout, the shared ControlMaster). (True, far folder) or (False, reason)."""
    try:
        with open(tar_path, "rb") as f:
            p = await asyncio.create_subprocess_exec(
                *remote_mod.ssh_argv(target, script, remote_mod.remote_deadline(timeout)),
                stdin=f, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        out, err = await procs.communicate(p, timeout)
    except asyncio.TimeoutError:
        return False, f"timed out after {timeout:.0f} s"
    except OSError as e:
        return False, str(e)[:160]
    text = out.decode("utf-8", "replace")
    mm = re.search(r"^@@AT (/.+)$", text, re.M)
    if p.returncode == 0 and mm:
        return True, mm.group(1).strip()
    why = (err.decode("utf-8", "replace").strip() or text.strip() or f"ssh exit {p.returncode}").splitlines()
    return False, (why[-1] if why else f"ssh exit {p.returncode}")[:160]


async def copy(where: dict, items: list[tuple[str, str]], timeout: float | None = None,
               copier: Copier | None = None) -> tuple[bool, str, int, int]:
    """Copy these (local file, name) items to the session's Mac in one go; timeout None scales
    with the size (inline_timeout). (ok, far folder or reason, bytes, ms)."""
    t0 = time.monotonic()
    if not where.get("target"):
        return False, f"{where.get('machine')} is not in the hosts list", 0, 0
    tar = _outbox() / f"{uuid.uuid4().hex}.tar"
    try:
        try:
            n = await asyncio.to_thread(build_tar, items, tar)
        except OSError as e:
            return False, f"could not pack the files: {e}"[:160], 0, int((time.monotonic() - t0) * 1000)
        script = copy_script(base_dir(where.get("cwd") or "", where.get("home") or ""))
        ok, detail = await (copier or ssh_copy)(where["target"], str(tar), script,
                                                inline_timeout(n) if timeout is None else timeout)
        return ok, detail, n, int((time.monotonic() - t0) * 1000)
    finally:
        try:
            tar.unlink()
        except OSError:
            pass


# ---------- the message -------------------------------------------------------------------------
class Delivery:
    """What the message needs: local path prefix -> far path prefix, and a notice line."""

    def __init__(self) -> None:
        self.swaps: list[tuple[str, str]] = []
        self.notice = ""

    def apply(self, text: str) -> str:
        """The far paths in place of this Mac's, and the notice just before the attach line (the
        page finds the attach line only at the end of his message: web/attach.js ATTACH_RE)."""
        for a, b in self.swaps:
            text = text.replace(a, b)
        if self.notice:
            i = text.find(uploads.attach_prefix())
            text = (text[:i] + self.notice + "\n" + text[i:]) if i >= 0 else (text + "\n" + self.notice)
        return text


def _swaps(paths: list[str], far: str, root: str) -> list[tuple[str, str]]:
    out = []
    for p in paths:
        out.append((p, f"{far}/{rel(p, root)}"))
        fd = videos.frames_dir(Path(p))
        if fd.is_dir():
            out.append((str(fd) + "/", f"{far}/{rel(str(fd), root)}/"))
    return out


def _mb(n: int) -> str:
    return f"{n / (1024 * 1024):.1f} MB"


async def deliver(m: Any, sid: str, paths: list[str], copier: Copier | None = None,
                  config_dir: Path | None = None) -> Delivery:
    """Before a message with attachments goes to `sid`: copy them to its Mac when that is not
    this one. Never raises; the message always goes out (see the module note)."""
    d = Delivery()
    if not paths:
        return d
    try:
        where = await locate(m, sid)
    except Exception as e:  # noqa: BLE001
        log.warning("attachments: locate %s failed: %r", sid[:8], e)
        where = None
    if not where:
        return d  # this Mac: the paths are Readable as they are
    root = _root()
    sid = m.resolve(sid) if hasattr(m, "resolve") else sid
    # A long video: its frames now (they are what the session reads), the file itself after.
    big = [p for p in paths if _size(p) > INLINE_MAX]
    items = [x for x in members(paths, root) if x[0] not in big]
    ok, detail, n, ms = await copy(where, items, None, copier)
    _event(sid, where["machine"], ok, n, ms, len(paths), None if ok else detail)
    one = len(paths) == 1
    if ok:
        d.swaps = _swaps(paths, detail, root)
        if big:
            names = " ".join(f"{detail}/{rel(p, root)}" for p in big)
            d.notice = (f"(Note from the bridge: the video frames are on this Mac; the video file itself is "
                        f"still copying here and will be at {names} in a few minutes.)")
            _add_pending(m, config_dir, {"sid": sid, "machine": where["machine"], "where": where,
                                         "paths": big, "announce": False, "at": time.time(), "tries": 0})
        return d
    here = getattr(m, "machine", None) or remote_mod.this_machine()
    d.notice = (f"(Note from the bridge: the attached {'file' if one else 'files'} could not be copied to "
                f"{where['machine']} ({detail}), so {'it is' if one else 'they are'} still only on {here} at the "
                f"{'path' if one else 'paths'} below. The bridge keeps trying and sends you the new "
                f"{'path' if one else 'paths'} when {'it arrives' if one else 'they arrive'}.)")
    _add_pending(m, config_dir, {"sid": sid, "machine": where["machine"], "where": where, "paths": paths,
                                 "announce": True, "at": time.time(), "tries": 0})
    return d


def _size(p: str) -> int:
    try:
        return os.path.getsize(p)
    except OSError:
        return 0


def _event(sid: str, machine: str, ok: bool, n: int, ms: int, files: int, why: str | None) -> None:
    log.info("attachments: %s", json.dumps({"sid": sid[:8], "to": machine, "ok": ok, "files": files,
                                            "bytes": n, "ms": ms, **({"why": why} if why else {})}))
    reliabilitylog.note("attach-copy" if ok else "attach-copy-failed", sid=sid[:8], to=machine,
                        files=files, bytes=n, ms=ms, **({"why": why[:80]} if why else {}))


# ---------- pending copies, tried again -----------------------------------------------------------
_pending_lock: asyncio.Lock | None = None
_tasks: set = set()


def _pending_path(m: Any, config_dir: Path | None) -> Path:
    base = config_dir or getattr(m, "config_dir", None) or (Path(__file__).resolve().parent.parent / "config")
    return Path(base) / PENDING_NAME


def load_pending(path: Path) -> list[dict]:
    try:
        d = json.loads(path.read_text())
        return [x for x in d if isinstance(x, dict)] if isinstance(d, list) else []
    except (OSError, ValueError):
        return []


def _save_pending(path: Path, items: list[dict]) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(items, indent=1))
        os.replace(tmp, path)
    except OSError as e:
        log.warning("attachments: could not save pending copies: %r", e)


def _add_pending(m: Any, config_dir: Path | None, rec: dict) -> None:
    rec = {**rec, "id": uuid.uuid4().hex[:10]}
    path = _pending_path(m, config_dir)
    _save_pending(path, [*load_pending(path), rec])
    _spawn(retry_loop(m, rec["id"], path))


def _spawn(coro) -> None:
    try:
        t = asyncio.get_running_loop().create_task(coro)
    except RuntimeError:  # no loop: kept as pending, tried by /api/uploads/redeliver
        coro.close()
        return
    _tasks.add(t)
    t.add_done_callback(_tasks.discard)


async def retry_loop(m: Any, rid: str, path: Path, delays: tuple[float, ...] = RETRY_DELAYS,
                     copier: Copier | None = None) -> None:
    for wait in delays:
        await asyncio.sleep(wait)
        if await retry_one(m, rid, path, copier) is not False:
            return


async def retry_one(m: Any, rid: str, path: Path, copier: Copier | None = None) -> bool | None:
    """Try one pending copy again. True when it landed (and the session was told, if it should
    be), False when it failed again, None when it is no longer pending."""
    global _pending_lock
    _pending_lock = _pending_lock or asyncio.Lock()
    async with _pending_lock:
        rec = next((x for x in load_pending(path) if x.get("id") == rid), None)
        if rec is None:
            return None
        paths = [p for p in rec.get("paths") or [] if os.path.isfile(p)]
        if not paths:
            _drop(path, rid)
            return None
        where = place(m, rec["sid"]) or rec.get("where") or {}
        if where.get("machine") != rec.get("machine"):  # moved again: copy to where it is now
            log.info("attachments: %s moved from %s to %s", rec["sid"][:8], rec.get("machine"), where.get("machine"))
        if not where:
            _drop(path, rid)
            return None
        total = sum(_size(p) for p in paths)
        ok, detail, n, ms = await copy(where, members(paths), background_timeout(total), copier)
        _event(rec["sid"], where.get("machine") or "?", ok, n, ms, len(paths), None if ok else detail)
        if not ok:
            items = load_pending(path)
            for x in items:
                if x.get("id") == rid:
                    x["tries"] = int(x.get("tries") or 0) + 1
                    x["last_error"] = detail
            _save_pending(path, items)
            return False
        _drop(path, rid)
    if rec.get("announce"):
        root = _root()
        far = " ".join(f"{detail}/{rel(p, root)}" for p in paths)
        text = (f"(Note from the bridge: the {'file' if len(paths) == 1 else 'files'} {site.owner_name()} attached earlier "
                f"that could not be copied then {'is' if len(paths) == 1 else 'are'} on this Mac now; "
                f"read with the Read tool: {far})")
        try:
            with sendorigin.internal("attached files arrived note"):  # never his words (sendorigin.py)
                await m.send(rec["sid"], text)
        except Exception as e:  # noqa: BLE001
            log.warning("attachments: could not tell %s the files arrived: %r", rec["sid"][:8], e)
    return True


def _drop(path: Path, rid: str) -> None:
    _save_pending(path, [x for x in load_pending(path) if x.get("id") != rid])


async def redeliver(m: Any, config_dir: Path | None = None, copier: Copier | None = None) -> dict:
    """Every pending copy, tried once now: {"landed": n, "failed": n, "left": n}."""
    path = _pending_path(m, config_dir)
    landed = failed = 0
    for rec in load_pending(path):
        r = await retry_one(m, rec.get("id"), path, copier)
        landed += r is True
        failed += r is False
    return {"landed": landed, "failed": failed, "left": len(load_pending(path))}
