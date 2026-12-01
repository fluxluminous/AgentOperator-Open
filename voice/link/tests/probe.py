"""Probes for the link end-to-end test (run with the bridge venv's python).

    probe.py ws BASE SID           WebSocket: send "ping", expect {"type":"pong"} (5 s)
    probe.py echo BASE SID         WebSocket: send text, expect the stub's echo
    probe.py upload BASE FILE      multipart upload; prints size and sha256 the server saw
    probe.py sse BASE              read 3 server-sent events
    probe.py latency URL N         median and p90 of N small GETs (one keep-alive client)
    probe.py fresh URL N           median of N GETs, each on a new TCP connection
    probe.py raw BASE FILE         send FILE's bytes on one connection, print everything that
                                   comes back (for the two-requests-on-one-stream checks)

AO_LINK_TOKEN: when set, every request carries it as x-ao-link-token (the iPhone proxy's
gate; the Rust test client has no gate).
"""

import asyncio
import hashlib
import json
import statistics
import sys
import time

import os
import socket
from urllib.parse import urlparse

import httpx
import websockets

TOKEN = os.environ.get("AO_LINK_TOKEN")
HEADERS = {"x-ao-link-token": TOKEN} if TOKEN else {}


def raw(base, path):
    """Write the file's bytes as they are; read until the other side closes (10 s)."""
    u = urlparse(base)
    data = open(path, "rb").read().replace(b"__HOST__", f"{u.hostname}:{u.port}".encode())
    if TOKEN:
        data = data.replace(b"__TOKEN__", TOKEN.encode())
    s = socket.create_connection((u.hostname, u.port), timeout=10)
    s.sendall(data)
    out = b""
    try:
        while True:
            b = s.recv(65536)
            if not b:
                break
            out += b
    except socket.timeout:
        out += b"\n[timeout]"
    sys.stdout.write(out.decode("latin-1"))


async def ws_ping(base, sid, text="ping", want="pong"):
    url = base.replace("http://", "ws://") + f"/api/sessions/{sid}/stream"
    async with websockets.connect(url, open_timeout=10, additional_headers=HEADERS) as ws:
        await ws.send(text)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=5))
            if msg.get("type") == want:
                print(f"ws ok: got {want}")
                return
        raise SystemExit(f"ws: no {want}")


def upload(base, path):
    data = open(path, "rb").read()
    want = hashlib.sha256(data).hexdigest()
    r = httpx.post(base + "/api/upload", params={"session_id": "linktest"}, headers=HEADERS,
                   files={"file": ("blob.bin", data, "application/octet-stream")}, timeout=60)
    r.raise_for_status()
    got = r.json()
    ok = got["size"] == len(data) and got["sha256"] == want
    print(f"upload {'ok' if ok else 'MISMATCH'}: {got['size']} bytes")
    if not ok:
        raise SystemExit(1)


def sse(base):
    n = 0
    with httpx.stream("GET", base + "/api/sse", timeout=10, headers=HEADERS) as r:
        for line in r.iter_lines():
            if line.startswith("data:"):
                n += 1
    print(f"sse {'ok' if n == 3 else 'FAIL'}: {n} events")
    if n != 3:
        raise SystemExit(1)


def latency(url, n, fresh=False):
    ts = []
    c = httpx.Client(timeout=10, headers=HEADERS)
    c.get(url)  # warm
    for _ in range(int(n)):
        if fresh:
            c.close()
            c = httpx.Client(timeout=10, headers=HEADERS)
        t = time.perf_counter()
        c.get(url).raise_for_status()
        ts.append((time.perf_counter() - t) * 1000)
    ts.sort()
    print(f"median {statistics.median(ts):.1f} ms, p90 {ts[int(len(ts) * 0.9) - 1]:.1f} ms, n={len(ts)}")


if __name__ == "__main__":
    cmd, *a = sys.argv[1:]
    if cmd == "ws":
        asyncio.run(ws_ping(a[0], a[1]))
    elif cmd == "echo":
        asyncio.run(ws_ping(a[0], a[1], text="hello through the link", want="echo"))
    elif cmd == "upload":
        upload(a[0], a[1])
    elif cmd == "sse":
        sse(a[0])
    elif cmd == "latency":
        latency(a[0], a[1])
    elif cmd == "fresh":
        latency(a[0], a[1], fresh=True)
    elif cmd == "raw":
        raw(a[0], a[1])
    else:
        raise SystemExit(__doc__)
