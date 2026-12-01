"""Connected-client registry: which shell build and web version each device runs.

Clients send {"type":"hello","shellBuild","webVersion","ua"} on WebSocket connect; the bridge
keys them by ip+ua, keeps them in memory and in logs/clients.json."""
from __future__ import annotations

import json
import os
import time
from pathlib import Path

MAX_CLIENTS = 50


class ClientRegistry:
    def __init__(self, path: Path):
        self.path = path
        self.clients: dict[str, dict] = {}
        # (ip, session id) -> {"n": open streams, "lastSeen"}: which session each device's
        # streams watch (pttpush: only a stream on the reply's own session will speak it).
        # In memory only: nothing is connected at startup.
        self.streams: dict[tuple[str, str], dict] = {}
        try:
            self.clients = json.loads(path.read_text())
            for c in self.clients.values():
                c["connected"] = False  # nothing is connected at startup
                c["sockets"] = 0
        except (OSError, ValueError):
            self.clients = {}

    @staticmethod
    def key(ip: str | None, ua: str | None) -> str:
        return f"{ip or '?'}|{(ua or '')[:300]}"

    def _save(self) -> None:
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.clients, indent=1))
            os.replace(tmp, self.path)
        except OSError:
            pass

    def _entry(self, ip, ua) -> dict:
        k = self.key(ip, ua)
        e = self.clients.get(k)
        if e is None:
            e = {"ip": ip, "ua": (ua or "")[:300], "shellBuild": None, "webVersion": None,
                 "lastSeen": 0.0, "connected": False, "sockets": 0}
            self.clients[k] = e
            if len(self.clients) > MAX_CLIENTS:
                oldest = min(self.clients, key=lambda x: self.clients[x].get("lastSeen", 0))
                self.clients.pop(oldest, None)
        return e

    def _stream(self, ip, sid, delta: int = 0) -> None:
        if not ip or not sid:
            return
        k = (ip, sid)
        s = self.streams.get(k)
        if s is None:
            if delta < 0:
                return
            s = self.streams[k] = {"n": 0, "lastSeen": 0.0}
        s["n"] = max(0, s["n"] + delta)
        s["lastSeen"] = time.time()
        if s["n"] == 0 and delta < 0:
            self.streams.pop(k, None)

    def connect(self, ip, ua, sid: str | None = None) -> None:
        self._stream(ip, sid, +1)
        e = self._entry(ip, ua)
        e["sockets"] = e.get("sockets", 0) + 1
        e["connected"] = True
        e["lastSeen"] = time.time()
        self._save()

    def hello(self, ip, ua, msg: dict) -> None:
        e = self._entry(ip, ua)
        sb = msg.get("shellBuild")
        e["shellBuild"] = int(sb) if isinstance(sb, (int, float)) and not isinstance(sb, bool) else None
        wv = msg.get("webVersion")
        e["webVersion"] = str(wv)[:64] if wv else None
        e["lastSeen"] = time.time()
        self._save()

    def touch(self, ip, ua, sid: str | None = None) -> None:
        self._entry(ip, ua)["lastSeen"] = time.time()
        if (ip, sid) in self.streams:
            self._stream(ip, sid)

    def disconnect(self, ip, ua, sid: str | None = None) -> None:
        self._stream(ip, sid, -1)
        e = self._entry(ip, ua)
        e["sockets"] = max(0, e.get("sockets", 1) - 1)
        e["connected"] = e["sockets"] > 0
        e["lastSeen"] = time.time()
        self._save()

    def snapshot(self, latest_build: int | None) -> list[dict]:
        out = []
        for e in sorted(self.clients.values(), key=lambda c: -c.get("lastSeen", 0)):
            sb = e.get("shellBuild")
            up = None if (latest_build is None or sb is None) else sb >= latest_build
            out.append({**{k: v for k, v in e.items() if k != "sockets"}, "upToDate": up})
        return out


def latest_ota(native_dir: Path) -> dict | None:
    try:
        return json.loads((native_dir / "latest.json").read_text())
    except (OSError, ValueError):
        return None
