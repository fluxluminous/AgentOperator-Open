"""Live end-to-end smoke test against a running bridge (./run.sh).

Creates a scratch session, attaches, sends two turns, prints sentence events
with timestamps relative to each send, and checks the session id is stable.
"""
import asyncio
import json
import subprocess
import sys
import time

import httpx
import websockets

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8010"
WS = BASE.replace("http", "ws", 1)
PROMPT1 = ("Reply with exactly these two sentences and nothing else: "
           "The quick brown fox jumps over the lazy dog. Then the dog went home.")
SMOKE_SESSION = "blue check"  # the one scratch session kept for smoke tests
PROMPT2 = "Now reply with exactly one short sentence saying what animal jumped."


async def turn(http, ws, sid, text):
    t0 = time.monotonic()
    r = await http.post(f"/api/sessions/{sid}/send", json={"text": text})
    r.raise_for_status()
    turn_id = r.json()["turn_id"]
    print(f"  send -> 202 turn_id={turn_id} in {time.monotonic() - t0:.2f}s")
    first = None
    while True:
        ev = json.loads(await asyncio.wait_for(ws.recv(), timeout=180))
        dt = time.monotonic() - t0
        if ev.get("turn_id") not in (None, turn_id):
            continue
        if ev["type"] == "sentence":
            first = first or dt
            print(f"  [{dt:6.2f}s] sentence {ev['index']}: {ev['text']!r}")
        elif ev["type"] == "tool":
            print(f"  [{dt:6.2f}s] tool {ev['name']}")
        elif ev["type"] == "error":
            print(f"  [{dt:6.2f}s] ERROR {ev['message']}")
        elif ev["type"] == "turn_end":
            print(f"  [{dt:6.2f}s] turn_end session_id={ev.get('session_id')} text={ev['text']!r}")
            return first, dt, ev.get("session_id")


async def main():
    async with httpx.AsyncClient(base_url=BASE, timeout=120) as http:
        # One named scratch session for every smoke test (simtest.sh uses it too);
        # created only if it does not exist yet.
        roster = (await http.get("/api/sessions")).json()
        s = next((x for x in roster if (x.get("name") or "").lower() == SMOKE_SESSION), None)
        if not s:
            s = (await http.post("/api/sessions", json={"name": SMOKE_SESSION})).json()
            print(f"created {s['session_id']} cwd={s['cwd']}")
        sid = s["session_id"]
        print(f"using scratch session {SMOKE_SESSION!r} {sid}")
        async with websockets.connect(f"{WS}/api/sessions/{sid}/stream") as ws:
            t0 = time.monotonic()
            r = await http.post(f"/api/sessions/{sid}/attach")
            print(f"attach -> {r.status_code} in {time.monotonic() - t0:.2f}s {r.json()}")
            agents = json.loads(subprocess.run(["claude", "agents", "--json"],
                                               capture_output=True, text=True).stdout or "[]")
            mine = [a for a in agents if a.get("sessionId") == sid]
            print(f"claude agents entry for our session: {mine}")
            print("turn 1:")
            f1, e1, sid1 = await turn(http, ws, sid, PROMPT1)
            print("turn 2:")
            f2, e2, sid2 = await turn(http, ws, sid, PROMPT2)
        roster = (await http.get("/api/sessions")).json()
        row = next((x for x in roster if x["session_id"] == sid), None)
        print(f"roster row: owner={row and row['owner']} attached={row and row['attached']} name={row and row['name']}")
        tr = (await http.get(f"/api/sessions/{sid}/transcript?limit=10")).json()
        print(f"transcript: {[(m['role'], m['text'][:40]) for m in tr]}")
        await http.post(f"/api/sessions/{sid}/detach")
        print("\nSUMMARY")
        print(f"turn 1: first sentence {f1:.2f}s, turn_end {e1:.2f}s")
        print(f"turn 2: first sentence {f2:.2f}s, turn_end {e2:.2f}s")
        ok = sid1 == sid2 == sid
        print(f"session id stable across turns: {ok} ({sid1}, {sid2})")
        sys.exit(0 if ok and f1 and f2 else 1)


asyncio.run(main())
