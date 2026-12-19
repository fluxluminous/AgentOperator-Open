"""Stub bridge for link tests: the parts of the bridge's wire shapes that the link must carry,
without touching the live bridge. Run with the bridge venv:

    voice/bridge/.venv/bin/python voice/link/tests/stub_bridge.py 18010

Routes: GET /api/health, GET /api/sessions, POST /api/upload (multipart, echoes size and
sha256), GET /api/sse (3 server-sent events), WS /api/sessions/{sid}/stream (ping -> pong,
anything else echoed), GET /api/big?n=BYTES (a large body), POST /api/echo (the body back),
GET /api/whoami (the X-AO-Link-Device header the sidecar set, and any forwarded-address headers), and stand-ins for the bridge's
local-only routes: GET /api/admin/health and POST /api/admin/drain count every call, and
GET /api/hits reports the count (the link must keep it at zero).
"""

import asyncio
import hashlib
import sys

import uvicorn
from fastapi import FastAPI, File, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import Response, StreamingResponse

app = FastAPI()


@app.get("/api/health")
async def health():
    return {"bridge": "ok", "stub": True}


ADMIN_HITS = {"n": 0}


@app.get("/api/admin/health")
@app.post("/api/admin/drain")
async def admin():
    ADMIN_HITS["n"] += 1
    return {"admin": "reached"}


@app.get("/api/hits")
async def hits():
    return {"admin_hits": ADMIN_HITS["n"]}


@app.get("/api/whoami")
async def whoami(request: Request):
    h = request.headers
    return {
        "device": h.get("x-ao-link-device"),
        "scope": h.get("x-ao-link-scope"),
        "connection": h.get("connection"),
        # Address claims a device might forge; the sidecar must strip them all.
        "forwarded": [h.get(k) for k in ("x-forwarded-for", "x-real-ip", "forwarded") if h.get(k)],
    }


@app.post("/api/echo")
async def echo(request: Request):
    return Response(await request.body(), media_type="application/octet-stream")


@app.get("/api/sessions")
async def sessions():
    return [{"id": "stub-1", "name": "stub"}]


@app.post("/api/upload")
async def upload(session_id: str = "unsorted", file: UploadFile = File(...)):
    h = hashlib.sha256()
    n = 0
    while True:
        b = await file.read(1 << 20)
        if not b:
            break
        h.update(b)
        n += len(b)
    return {"name": file.filename, "size": n, "sha256": h.hexdigest(), "session": session_id}


@app.get("/api/sse")
async def sse():
    async def gen():
        for i in range(3):
            yield f"data: tick {i}\n\n"
            await asyncio.sleep(0.2)
    return StreamingResponse(gen(), media_type="text/event-stream")


@app.get("/api/big")
async def big(n: int = 1_000_000):
    return Response(b"x" * n, media_type="application/octet-stream")


@app.websocket("/api/sessions/{sid}/stream")
async def stream(ws: WebSocket, sid: str):
    await ws.accept()
    try:
        while True:
            msg = await ws.receive_text()
            if msg == "ping":
                await ws.send_json({"type": "pong"})
            else:
                await ws.send_json({"type": "echo", "sid": sid, "text": msg})
    except WebSocketDisconnect:
        pass


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=int(sys.argv[1] if len(sys.argv) > 1 else 18010), log_level="warning")
