"""Gzip for the web client's own text files (the page, its ES modules and styles).

The page is about 180 unbundled modules, 3.3 MB, and every web update gives them a new /v/<hash>/
URL, so the phone downloads all of it again after each deploy. Gzipped it is roughly a quarter.
Each file is compressed once per version (by path and ETag) on a worker thread, so the event loop
that carries the audio and the streams never runs zlib. API routes, websockets, /native and
anything that is not js, mjs, css or html pass through untouched. The bytes the page gets after
decoding are the same.

At most MAX_AT_ONCE of these requests read their file (and compress it) at the same time; the
rest wait their turn. Dec 9, 7:26 PM: right after a restart (cold cache) a page asked for ~190
modules at once, each read held a file open next to its connection, and the bridge passed its
open-file limit and answered 24 modules 500 (procs.py raise_open_file_limit).
"""

from __future__ import annotations

import asyncio
import gzip
from collections import OrderedDict
from contextlib import contextmanager

SUFFIXES = (".js", ".mjs", ".css", ".html")
MIN_SIZE = 1024
LEVEL = 6
CACHE_BYTES = 8 * 1024 * 1024  # compressed bytes kept; a whole page is under 1 MB
MAX_AT_ONCE = 16  # page files read and compressed at the same time; the rest queue


def eligible(scope) -> bool:
    if scope.get("type") != "http" or scope.get("method") not in ("GET", "HEAD"):
        return False
    path = scope.get("path") or ""
    if path.startswith(("/api/", "/native/")):
        return False
    if path in ("/", "/index.html"):
        return True
    return path.endswith(SUFFIXES)


def accepts_gzip(scope) -> bool:
    for k, v in scope.get("headers") or []:
        if k == b"accept-encoding" and b"gzip" in v.lower():
            return True
    return False


class StaticGzip:
    def __init__(self, app, cache_bytes: int = CACHE_BYTES, max_at_once: int = MAX_AT_ONCE):
        self.app = app
        self.max_at_once = max_at_once
        self._gate: asyncio.Semaphore | None = None
        self.active = 0  # requests past the gate now (tests read it)
        self.peak = 0
        self.cache: OrderedDict[tuple, bytes] = OrderedDict()
        self.cache_bytes = cache_bytes
        self.size = 0

    def _get(self, key):
        v = self.cache.get(key)
        if v is not None:
            self.cache.move_to_end(key)
        return v

    def _put(self, key, data: bytes) -> None:
        if len(data) > self.cache_bytes:
            return
        old = self.cache.pop(key, None)
        if old is not None:
            self.size -= len(old)
        self.cache[key] = data
        self.size += len(data)
        while self.size > self.cache_bytes and self.cache:
            _, v = self.cache.popitem(last=False)
            self.size -= len(v)

    async def __call__(self, scope, receive, send):
        if not eligible(scope):
            await self.app(scope, receive, send)
            return
        if self._gate is None:
            self._gate = asyncio.Semaphore(self.max_at_once)
        if not accepts_gzip(scope):
            async with self._gate:
                with self._count():
                    await self.app(scope, receive, send)
            return
        # Read and compress inside the gate; the answer goes out after it, so a slow client never
        # holds a place in the queue.
        async with self._gate:
            with self._count():
                out = await self._gzipped(scope, receive, send)
        for msg in out:
            await send(msg)

    @contextmanager
    def _count(self):
        self.active += 1
        self.peak = max(self.peak, self.active)
        try:
            yield
        finally:
            self.active -= 1

    async def _gzipped(self, scope, receive, send) -> list[dict]:
        """The answer's messages, read (and compressed) but not yet sent."""
        # The body must come as body messages to be compressed, never as a path to send.
        ext = scope.get("extensions") or {}
        if "http.response.pathsend" in ext:
            scope = {**scope, "extensions": {k: v for k, v in ext.items() if k != "http.response.pathsend"}}
        start = None
        chunks: list[bytes] = []

        async def capture(msg):
            nonlocal start
            if msg["type"] == "http.response.start":
                start = msg
            elif msg["type"] == "http.response.body":
                chunks.append(msg.get("body", b""))
            else:
                await send(msg)

        await self.app(scope, receive, capture)
        if start is None:
            return []
        body = b"".join(chunks)
        headers = [(k, v) for k, v in start.get("headers") or []]
        names = {k.lower() for k, _ in headers}
        if start.get("status") != 200 or b"content-encoding" in names or len(body) < MIN_SIZE:
            return [start, {"type": "http.response.body", "body": body}]
        etag = next((v for k, v in headers if k.lower() == b"etag"), None)
        key = (scope.get("path"), etag) if etag else None
        gz = self._get(key) if key else None
        if gz is None:
            gz = await asyncio.to_thread(gzip.compress, body, LEVEL, mtime=0)
            if key:
                self._put(key, gz)
        out = [(k, v) for k, v in headers if k.lower() not in (b"content-length", b"vary")]
        vary = [v for k, v in headers if k.lower() == b"vary"]
        out.append((b"vary", b", ".join(vary + [b"Accept-Encoding"])))
        out.append((b"content-encoding", b"gzip"))
        out.append((b"content-length", str(len(gz)).encode()))
        return [{**start, "headers": out},
                {"type": "http.response.body", "body": b"" if scope.get("method") == "HEAD" else gz}]
