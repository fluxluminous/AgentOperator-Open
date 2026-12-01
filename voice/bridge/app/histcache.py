"""History of a session on another Mac, kept here so a switch reads only what is new.

Message history is just text and small, so it is cached instead of loaded whole on every
switch. Before this, every switch to a session on another Mac read the last 3 MB of its transcript over
ssh (one long session: 2 MB, 11 to 14 s from workmac) and parsed it again.

Per session id: the end of its transcript as bytes (at most MAX_BYTES, cut at a line), the file
offset it reaches, and the parsed history for that offset. A read asks the other Mac for the
file's size and the bytes from 64 before our end: the 64 must equal our last 64 (else the file
was rewritten or replaced: read it again from scratch), the rest is appended. A file that shrank
is read again too. Kept in memory and on disk (this Mac only, 0600, under
~/.agentoperator/bridge-history-cache), at most MAX_TOTAL bytes in all, the least recently used
session dropped first. Keyed by session id only: a /clear (a new id) never sees the old one's.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import shlex
import time
from pathlib import Path

from . import site

log = logging.getLogger("fleetvoice.histcache")

CACHE_DIR = Path(os.environ.get("FLEETVOICE_HISTORY_CACHE")
                 or site.path("history_cache_dir", Path.home() / ".agentoperator" / "bridge-history-cache"))
MAX_BYTES = 3_000_000  # per session: what read_transcript needs for 50 messages, with room
MAX_TOTAL = 60_000_000  # all sessions together
FIRST_BYTES = 150_000  # a first read: the newest messages fast (about 10); extend() reads the older ones after
CHECK = 64  # bytes at our end the other Mac must still have, unchanged


def _script(path: str, start: int) -> str:
    """Remote: exit 3 if no file; else its size on one line, then its bytes from `start` (0-based)."""
    f = shlex.quote(path)
    return (f'f={f}; [ -f "$f" ] || exit 3; s=$(stat -f %z "$f") || exit 4; echo "$s"; '
            f'if [ "$s" -ge {int(start)} ]; then tail -c +{int(start) + 1} "$f"; fi')


class Entry:
    __slots__ = ("path", "buf", "end", "items", "items_end", "items_limit", "used")

    def __init__(self, path: str, buf: bytes = b"", end: int = 0):
        self.path = path
        self.buf = buf
        self.end = end  # file offset just past buf
        self.items: list[dict] | None = None
        self.items_end = -1
        self.items_limit = 0
        self.used = time.time()

    @property
    def start(self) -> int:
        """The file offset of the first kept byte (buf always covers [start, end))."""
        return self.end - len(self.buf)


class HistoryCache:
    def __init__(self, root: Path = CACHE_DIR, max_bytes: int = MAX_BYTES, max_total: int = MAX_TOTAL,
                 first_bytes: int = FIRST_BYTES):
        self.root = Path(root)
        self.max_bytes = max_bytes
        self.first_bytes = min(first_bytes, max_bytes)
        self.max_total = max_total
        self.mem: dict[str, Entry] = {}
        self.locks: dict[str, asyncio.Lock] = {}
        self.stats = {"full": 0, "delta": 0, "same": 0}

    # ---- disk
    def _files(self, sid: str) -> tuple[Path, Path]:
        safe = "".join(c for c in sid if c.isalnum() or c in "-_")[:80] or "x"
        return self.root / f"{safe}.tail", self.root / f"{safe}.json"

    def _load(self, sid: str) -> Entry | None:
        data, meta = self._files(sid)
        try:
            m = json.loads(meta.read_text())
            buf = data.read_bytes()
        except (OSError, ValueError):
            return None
        if len(buf) != m.get("len"):
            return None
        e = Entry(str(m.get("path") or ""), buf, int(m.get("end") or 0))
        e.used = float(m.get("used") or 0)
        return e

    def _save(self, sid: str, e: Entry) -> None:
        data, meta = self._files(sid)
        try:
            self.root.mkdir(parents=True, exist_ok=True)
            os.chmod(self.root, 0o700)
            for p, b in ((data, e.buf), (meta, json.dumps({"path": e.path, "end": e.end, "len": len(e.buf), "used": e.used}).encode())):
                tmp = p.with_suffix(p.suffix + ".tmp")
                fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                with os.fdopen(fd, "wb") as fh:
                    fh.write(b)
                os.replace(tmp, p)
        except OSError as ex:
            log.warning("history cache write failed: %r", ex)
        self._evict()

    def _evict(self) -> None:
        """Oldest-used sessions go first until all of them fit in max_total."""
        try:
            metas = []
            total = 0
            for meta in self.root.glob("*.json"):
                data = meta.with_suffix(".tail")
                try:
                    m = json.loads(meta.read_text())
                    size = data.stat().st_size + meta.stat().st_size
                except (OSError, ValueError):
                    size, m = 0, {}
                metas.append((float(m.get("used") or 0), meta, data, size))
                total += size
            for _, meta, data, size in sorted(metas):
                if total <= self.max_total:
                    break
                for p in (meta, data):
                    try:
                        p.unlink()
                    except OSError:
                        pass
                self.mem.pop(meta.stem, None)
                total -= size
        except OSError:
            pass

    def forget(self, sid: str) -> None:
        self.mem.pop(sid, None)
        for p in self._files(sid):
            try:
                p.unlink()
            except OSError:
                pass

    # ---- reading
    async def read(self, sid: str, target: str, path: str, ssh_run) -> Entry | None:
        """The session's cached transcript end, brought up to date. None: the Mac could not be read.
        ssh_run(target, script) -> (rc, bytes) | None (None: no answer)."""
        lock = self.locks.setdefault(sid, asyncio.Lock())
        async with lock:
            e = self.mem.get(sid)
            if e is None:
                e = await asyncio.to_thread(self._load, sid)
            if e is not None and e.path != path:
                e = None  # another file under this id (a moved project): start over
            got = None
            if e is not None and e.end > 0:
                k = min(CHECK, len(e.buf), e.end)
                start = e.end - k
                got = await ssh_run(target, _script(path, start))
                if got is None:
                    return None
                rc, out = got
                if rc == 3:
                    self.forget(sid)
                    return Entry(path)
                if rc == 0:
                    size, data = _split(out)
                    if size is not None and size >= e.end and data[:k] == e.buf[len(e.buf) - k:]:
                        new = data[k:]
                        if new:
                            self.stats["delta"] += 1
                            e.buf = _trim(e.buf + new, self.max_bytes)
                            e.end = start + len(data)
                        else:
                            self.stats["same"] += 1
                        return await self._keep(sid, e, changed=bool(new))
                    log.info("history %s: the file changed under the cache (size %s, ours %s): read again", sid[:8], size, e.end)
            # From scratch: the last first_bytes (a slow link: 2 MB took 14 to 60 s from workmac);
            # extend() fills in the rest up to max_bytes in the background.
            got = await ssh_run(target, _full_script(path, self.first_bytes))
            if got is None:
                return None
            rc, out = got
            if rc == 3:
                self.forget(sid)
                return Entry(path)
            if rc != 0:
                return None
            size, data = _split(out)
            if size is None:
                return None
            self.stats["full"] += 1
            start = max(0, size - self.first_bytes)
            e = Entry(path, b"", 0)
            e.end = start + len(data)
            e.buf = _trim(data, self.max_bytes) if start == 0 else _trim(_after_first_line(data), self.max_bytes)
            return await self._keep(sid, e, changed=True)

    async def extend(self, sid: str, target: str, ssh_run) -> bool:
        """Read the bytes before the kept ones, up to max_bytes in all (older history). The read
        runs outside the lock (it can take a while on a slow link); it is kept only if the entry
        did not change meanwhile and the bytes meet at a line. True if it grew."""
        e = self.mem.get(sid)
        if e is None or e.start <= 0 or len(e.buf) > self.max_bytes - self.first_bytes:  # read back already
            return False
        start, end, n = e.start, e.end, min(self.max_bytes - len(e.buf), e.start)
        f = shlex.quote(e.path)
        got = await ssh_run(target, f'f={f}; [ -f "$f" ] || exit 3; head -c {int(start)} "$f" | tail -c {int(n)}')
        if not got or got[0] != 0:
            return False
        chunk = got[1]
        async with self.locks.setdefault(sid, asyncio.Lock()):
            cur = self.mem.get(sid)
            if cur is not e or e.start != start or e.end != end or len(chunk) != n or not chunk.endswith(b"\n"):
                return False
            e.buf = (chunk if start - n == 0 else _after_first_line(chunk)) + e.buf
            self.stats["extend"] = self.stats.get("extend", 0) + 1
            await self._keep(sid, e, changed=True)
            return True

    async def _keep(self, sid: str, e: Entry, changed: bool) -> Entry:
        e.used = time.time()
        if changed:
            e.items = None
        self.mem[sid] = e
        await asyncio.to_thread(self._save, sid, e)
        return e


def _full_script(path: str, max_bytes: int) -> str:
    f = shlex.quote(path)
    return (f'f={f}; [ -f "$f" ] || exit 3; s=$(stat -f %z "$f") || exit 4; echo "$s"; '
            f'st=$(( s > {int(max_bytes)} ? s - {int(max_bytes)} : 0 )); tail -c +$((st + 1)) "$f"')


def _split(out: bytes) -> tuple[int | None, bytes]:
    head, sep, rest = out.partition(b"\n")
    try:
        return (int(head.strip()), rest) if sep else (None, b"")
    except ValueError:
        return None, b""


def _after_first_line(b: bytes) -> bytes:
    """A read that starts mid-file starts mid-line: from the next whole line."""
    i = b.find(b"\n")
    return b[i + 1:] if i >= 0 else b""


def _trim(b: bytes, max_bytes: int) -> bytes:
    if len(b) <= max_bytes:
        return b
    return _after_first_line(b[len(b) - max_bytes:])
