"""Size cap and archive for the bridge's own launchd logs (logs/bridge.out.log and logs/bridge.err.log).

launchd opens StandardOutPath and StandardErrorPath for the bridge (append mode) and never rotates
them; by Dec 8 they were 213 MB and 47 MB, and Spotlight re-read them on every write. The plist is
left alone: the bridge itself, once a minute, renames a file past CAP to a rotated piece named by
the rotation time (bridge.out.log.20261208-101500) and points its own fd 1 or 2 at a fresh file at
the same path (os.dup2), so nothing written is lost and no restart is needed.

Nothing is ever discarded (the owner, Dec 8: [the owner's words, omitted]
). Rotated pieces stay plain while they
are younger than KEEP (by the time in their name); an older piece is gzip-compressed into
logs/archive/ under the same name plus .gz and only then removed. Archives are never deleted.
A piece past BIG (a file that grew before the cap existed) is split once: lines older than KEEP go
to one archive, the rest stay plain as pieces of at most CAP. That work runs in a child process at
nice 19 (`tidy`), one piece at a time, never on the event loop.

Only when the fd still writes to that very file (same device and inode): a test run, a dev run
with a terminal, or a file someone else moved is never touched. Readers use `readable()`: the
plain pieces, oldest first, then the live file.
"""
from __future__ import annotations

import asyncio
import gzip
import logging
import os
import re
import sys
import time
from pathlib import Path

log = logging.getLogger("fleetvoice.logcap")

CAP = 20 * 1024 * 1024
BIG = 2 * CAP
KEEP = 2 * 86400
OUT_MARGIN = 3 * 3600  # bridge.out.log: the alerts poll's since= is a lower bound on a line's time
CHECK_EVERY = 60.0
ARCHIVE = "archive"
STAMP = "%Y%m%d-%H%M%S"
NAMES = ("bridge.out.log", "bridge.err.log")
_PIECE = re.compile(r"^(?P<base>.+\.log)\.(?P<stamp>\d{8}-\d{6})(?:-(?P<seq>\d{2,}|dup\d+))?$")
_LEGACY = re.compile(r"^(?P<base>.+\.log)\.\d+$")  # the first version's .1 .2 .3
_ERR_TS = re.compile(rb"^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})")
_SINCE = re.compile(rb"/api/alerts\?since=(\d{10})(?:\.\d+)?[ &]")
_CHUNK = 1 << 20


def stamp(t: float) -> str:
    return time.strftime(STAMP, time.localtime(t))


def piece_time(p: Path) -> float | None:
    m = _PIECE.match(Path(p).name)
    return time.mktime(time.strptime(m["stamp"], STAMP)) if m else None


def pieces(logs_dir: Path, name: str) -> list[Path]:
    """The plain rotated pieces of one log, oldest first (the names sort by time)."""
    out = []
    for p in Path(logs_dir).glob(f"{name}.*"):
        m = _PIECE.match(p.name)
        if m and m["base"] == name and p.is_file():
            out.append(p)
    return sorted(out, key=lambda p: p.name)


def readable(logs_dir: Path, name: str) -> list[Path]:
    """What a reader opens for one log, in time order: the plain pieces, then the live file."""
    live = Path(logs_dir) / name
    return pieces(logs_dir, name) + ([live] if live.exists() else [])


def _free(path: Path) -> Path:
    """path, or path with -dupN before any .gz, so nothing is ever overwritten."""
    if not path.exists() and not path.is_symlink():
        return path
    stem, ext = (path.name[:-3], ".gz") if path.name.endswith(".gz") else (path.name, "")
    n = 1
    while True:
        q = path.with_name(f"{stem}-dup{n}{ext}")
        if not q.exists():
            return q
        n += 1


def archive_dir(logs_dir: Path) -> Path:
    d = Path(logs_dir) / ARCHIVE
    d.mkdir(parents=True, exist_ok=True)
    marker = d / ".metadata_never_index"  # Spotlight: skip this folder; harmless if ignored
    if not marker.exists():
        marker.touch()
    return d


class Capped:
    """One log file written through fd (1 or 2) at path."""

    def __init__(self, fd: int, path: Path, cap: int = CAP, clock=time.time):
        self.fd, self.path, self.cap, self.clock = fd, Path(path), cap, clock
        self._adopt_legacy()

    def _adopt_legacy(self) -> None:
        """Rename the first version's .1 .2 .3 to the time-named form (by their mtime)."""
        for p in self.path.parent.glob(f"{self.path.name}.*"):
            m = _LEGACY.match(p.name)
            if m and m["base"] == self.path.name and p.is_file():
                try:
                    os.replace(p, _free(self.path.with_name(f"{self.path.name}.{stamp(p.stat().st_mtime)}")))
                except OSError as e:
                    log.warning("log cap: could not rename %s: %s", p.name, e)

    def _same_file(self) -> bool:
        try:
            a, b = os.fstat(self.fd), os.stat(self.path)
        except OSError:
            return False
        return (a.st_dev, a.st_ino) == (b.st_dev, b.st_ino)

    def _size(self) -> int | None:
        if not self._same_file():
            return None
        try:
            return os.fstat(self.fd).st_size
        except OSError:
            return None

    def check(self) -> bool:
        """Rotate if due. True when it rotated."""
        size = self._size()
        if size is None or size <= self.cap:
            return False
        return self.rotate()

    def rotate(self) -> bool:
        dest = _free(self.path.with_name(f"{self.path.name}.{stamp(self.clock())}"))
        try:
            os.replace(self.path, dest)  # writes until the dup2 still land in dest: same inode
            new = os.open(self.path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
        except OSError as e:
            log.warning("log cap: could not rotate %s: %s", self.path.name, e)
            return False
        try:
            for s in (sys.stdout, sys.stderr):
                try:
                    s.flush()
                except Exception:
                    pass
            os.dup2(new, self.fd)
        finally:
            os.close(new)
        log.info("log cap: %s rotated to %s (cap %d MB)", self.path.name, dest.name, self.cap >> 20)
        return True


def for_bridge(logs_dir: Path, clock=time.time) -> list[Capped]:
    return [Capped(1, Path(logs_dir) / NAMES[0], clock=clock), Capped(2, Path(logs_dir) / NAMES[1], clock=clock)]


# ---- the child's work (tidy): split big pieces, archive old ones ------------------------------


def _boundary(path: Path, name: str, cutoff: float) -> tuple[int, float | None]:
    """Byte offset where lines stop being older than cutoff, and the time of the last old line.
    Errs toward keeping more readable. (0, None) when there is no evidence: keep it all."""
    best, best_t = 0, None
    with open(path, "rb") as f:
        off = 0
        if name == "bridge.err.log":
            # Python logging lines carry a local timestamp; tracebacks and uvicorn lines do not.
            # Cut at the start of the last stamped line before cutoff: that entry stays readable.
            # The archive is named by the stamp before the cut (its last entry).
            edge = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(cutoff)).encode()
            prev = last = None
            for ln in f:
                m = _ERR_TS.match(ln)
                if m:
                    if m[1] >= edge:
                        break
                    best, prev, last = off, last, m[1]
                off += len(ln)
            end = prev or last
            if end:
                best_t = time.mktime(time.strptime(end.decode(), "%Y-%m-%d %H:%M:%S"))
        elif name == "bridge.out.log":
            # Access lines carry no time. The phone's alerts poll sends since=<the newest alert's
            # time>; a value first shows up seconds after that alert. Cut where the newest value at
            # least OUT_MARGIN before cutoff first appears: every line before it is older than cutoff.
            limit = cutoff - OUT_MARGIN
            for ln in f:
                m = _SINCE.search(ln)
                if m:
                    s = float(m[1])
                    if s > cutoff:
                        break
                    if s <= limit and (best_t is None or s > best_t):
                        best, best_t = off, s
                off += len(ln)
    return best, best_t


def _drain(src, dst, until: int | None = None) -> None:
    """Copy src from its position to `until` (or to its end, again while it still grows)."""
    while True:
        n = _CHUNK if until is None else min(_CHUNK, until - src.tell())
        if n <= 0:
            return
        b = src.read(n)
        if not b:
            return
        dst.write(b)


def _close_part(fh, part: Path, final: Path) -> Path:
    fh.flush()
    os.fsync(fh.fileno())
    fh.close()
    final = _free(final)
    os.replace(part, final)
    return final


def archive_piece(piece: Path, logs_dir: Path) -> Path:
    """gzip one plain piece into archive/<its name>.gz, then remove the plain piece."""
    adir = archive_dir(logs_dir)
    part = adir / f".{piece.name}.gz.part"
    with open(piece, "rb") as src:
        out = open(part, "wb")
        with gzip.GzipFile(filename=piece.name, mode="wb", compresslevel=6, fileobj=out, mtime=int(piece.stat().st_mtime)) as gz:
            _drain(src, gz)
            _drain(src, gz)  # a child that kept the old fd may still have appended
        final = _close_part(out, part, adir / f"{piece.name}.gz")
    os.unlink(piece)
    return final


def split_piece(piece: Path, logs_dir: Path, now: float, cap: int = CAP, keep: float = KEEP) -> list[Path]:
    """The one-time split of a piece past BIG: lines older than keep to one archive (named by the
    time of its last line), the rest to plain pieces of at most cap named <piece>-01, -02..."""
    m = _PIECE.match(piece.name)
    name, st = m["base"], m["stamp"]
    cut, cut_t = _boundary(piece, name, now - keep)
    made, parts = [], []
    with open(piece, "rb") as src:
        if cut > 0:
            adir = archive_dir(logs_dir)
            part = adir / f".{name}.{stamp(cut_t)}-00.gz.part"
            out = open(part, "wb")
            with gzip.GzipFile(filename=f"{name}.{stamp(cut_t)}", mode="wb", compresslevel=6, fileobj=out) as gz:
                _drain(src, gz, until=cut)
            parts.append((out, part, adir / f"{name}.{stamp(cut_t)}-00.gz"))
        seq = 0
        while True:
            seq += 1
            part = Path(logs_dir) / f".{name}.{st}-{seq:02d}.part"
            out = open(part, "wb")
            written = 0
            for ln in iter(src.readline, b""):
                out.write(ln)
                written += len(ln)
                if written >= cap:
                    break
            more = src.read(1)
            if not more:
                _drain(src, out)  # a late append by a child holding the old fd
            parts.append((out, part, Path(logs_dir) / f"{name}.{st}-{seq:02d}"))
            if not more:
                break
            src.seek(-1, os.SEEK_CUR)
    for out, part, final in parts:  # every copy is complete before any is named or the piece goes
        made.append(_close_part(out, part, final))
    os.unlink(piece)
    return made


def due(logs_dir: Path, name: str, now: float, keep: float = KEEP, big: int = BIG) -> list[Path]:
    """Pieces that need work: past big (split) or older than keep (archive). Cheap: stat only."""
    out = []
    for p in pieces(logs_dir, name):
        try:
            if p.stat().st_size > big or now - (piece_time(p) or now) > keep:
                out.append(p)
        except OSError:
            pass
    return out


def tidy(logs_dir: Path, names=NAMES, now: float | None = None, cap: int = CAP, keep: float = KEEP,
         big: int = BIG) -> list[str]:
    """Split or archive every due piece, one at a time. Returns what it did, one line each."""
    logs_dir = Path(logs_dir)
    for p in logs_dir.glob(".*.part"):  # a copy a killed run left; the data is still in its piece
        p.unlink()
    adir = logs_dir / ARCHIVE
    if adir.is_dir():
        for p in adir.glob(".*.part"):
            p.unlink()
    did = []
    for name in names:
        for p in due(logs_dir, name, time.time() if now is None else now, keep, big):
            t = time.time() if now is None else now
            if p.stat().st_size > big:
                made = split_piece(p, logs_dir, t, cap, keep)
                did.append(f"split {p.name} into {', '.join(q.name for q in made)}")
            else:
                did.append(f"archived {p.name} as {archive_piece(p, logs_dir).name}")
    return did


async def _run_tidy(logs_dir: Path, now: float | None = None) -> None:
    from . import procs
    when = [] if now is None else [repr(now)]
    proc = await asyncio.create_subprocess_exec(
        "/usr/bin/nice", "-n", "19", sys.executable, "-I", os.path.abspath(__file__), "tidy", str(logs_dir), *when,
        stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    out, err = await procs.communicate(proc, 3600)
    for line in (out or b"").decode(errors="replace").splitlines():
        log.info("log cap: %s", line)
    if proc.returncode:
        log.warning("log cap: tidy exited %s: %s", proc.returncode, (err or b"").decode(errors="replace")[-400:])


async def watch(logs_dir: Path, every: float = CHECK_EVERY) -> None:
    """Check both logs once a minute, for the life of the bridge."""
    files = for_bridge(logs_dir)
    worker = None
    while True:
        await asyncio.sleep(every)
        for f in files:
            try:
                f.check()
            except Exception:  # never take the bridge down over a log file
                log.exception("log cap: check failed for %s", f.path.name)
        if worker is None or worker.done():
            try:
                if any(due(logs_dir, n, time.time()) for n in NAMES):
                    worker = asyncio.create_task(_run_tidy(Path(logs_dir)))
            except Exception:
                log.exception("log cap: tidy could not start")


if __name__ == "__main__":  # the child: python -I logcap.py tidy <logs dir> [now, for tests]
    if len(sys.argv) in (3, 4) and sys.argv[1] == "tidy":
        for line in tidy(Path(sys.argv[2]), now=float(sys.argv[3]) if len(sys.argv) == 4 else None):
            print(line, flush=True)
    else:
        sys.exit("usage: logcap.py tidy <logs dir> [now]")
