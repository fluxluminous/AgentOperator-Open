import asyncio, json, sys, httpx, websockets
# 2026-11-09 11:13 race: a (slow) tap while the detector is still warming up after a page
# load must bring the mic on: no "stale start", no tap-no-reaction pipeline reset, no
# hold-recorder stop. The detector library is delayed 6 s to stand in for the phone's
# 7 to 16 s warm-up.
URL = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8031/?mock=1"
DELAY = 6.0

class CDP:
    def __init__(s, ws): s.ws, s.i, s.pending, s.events = ws, 0, {}, []
    async def reader(s):
        async for m in s.ws:
            d = json.loads(m)
            if "id" in d and d["id"] in s.pending: s.pending.pop(d["id"]).set_result(d)
            elif d.get("method") == "Fetch.requestPaused": asyncio.create_task(s.hold(d["params"]))
            elif d.get("method"): s.events.append(d)
    async def hold(s, p):
        if "bundle.min.js" in p["request"]["url"] and "worklet" not in p["request"]["url"]:
            await asyncio.sleep(DELAY)
        await s.call("Fetch.continueRequest", requestId=p["requestId"])
    async def call(s, method, **params):
        s.i += 1; f = asyncio.get_running_loop().create_future(); s.pending[s.i] = f
        await s.ws.send(json.dumps({"id": s.i, "method": method, "params": params}))
        r = await asyncio.wait_for(f, 20)
        if "error" in r: raise RuntimeError(r["error"])
        return r.get("result", {})
    async def ev(s, expr):
        r = await s.call("Runtime.evaluate", expression=expr, awaitPromise=True, returnByValue=True)
        return r.get("result", {}).get("value")

async def main():
    tab = httpx.put("http://127.0.0.1:%s/json/new?about:blank" % __import__("os").environ.get("CDP_PORT", "9333")).json()
    async with websockets.connect(tab["webSocketDebuggerUrl"], max_size=None) as ws:
        c = CDP(ws); asyncio.create_task(c.reader())
        await c.call("Network.enable"); await c.call("Network.setCacheDisabled", cacheDisabled=True); await c.call("Page.enable"); await c.call("Runtime.enable")
        await c.call("Emulation.setDeviceMetricsOverride", width=390, height=844, deviceScaleFactor=3, mobile=True)
        await c.call("Emulation.setTouchEmulationEnabled", enabled=True, maxTouchPoints=5)
        await c.call("Page.navigate", url=URL); await asyncio.sleep(3)
        ok = True
        def check(name, cond, info):
            nonlocal ok; ok &= bool(cond); print(("PASS " if cond else "FAIL ") + name, "::", info, flush=True)
        # Mic granted before (so the page warms the mic at load), listening off, Off mode.
        await c.ev("localStorage.clear(); for (const [k,v] of [['micGranted',true],['listening',false],['standby',true]]) localStorage.setItem('fleetvoice.'+k, JSON.stringify(v)); true")
        keys = await c.ev("Object.keys(localStorage)")
        await c.call("Fetch.enable", patterns=[{"urlPattern": "*vendor/vad/bundle.min.js*"}])
        await c.call("Page.reload"); await asyncio.sleep(1.5)
        warming = await c.ev("!!__fv.vad.starting")
        check("warm-up in flight at tap", warming, f"starting={warming} keys={keys}")
        r = await c.ev("(()=>{const b=document.getElementById('micBtn').getBoundingClientRect();return [b.x+b.width/2,b.y+b.height/2]})()")
        x, y = r
        # A slow tap: 330 ms (the hold timer fires at 250 ms).
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": x, "y": y}])
        await asyncio.sleep(0.33)
        await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        on = False
        for _ in range(60):
            await asyncio.sleep(0.5)
            on = await c.ev("__fv.state.micOn && __fv.vad.running")
            if on: break
        log = await c.ev("(window.__clog||[]).slice()")
        lab = await c.ev("document.getElementById('micLabel').textContent")
        check("mic comes on after the warm-up", on, f"label={lab} log={log[-20:]}")
        check("no tap-no-reaction reset", "tap-no-reaction" not in log, log[-25:])
        check("no stale start / failure", not any(e in log for e in ("mic-warm-failed", "handsfree-start-retry", "handsfree-failed")), log[-25:])
        check("slow tap treated as a tap", "tap-slow" in log or "tap" in log, log[-25:])
        # Since bf70424 a tap never enters hands-free, and a tap while the mic is still coming up
        # gets an answer and changes nothing: the page came back Waiting for Hey, and stays so.
        st = await c.ev("[__fv.state.standby, __fv.state.voiceOff]")
        check("tap during the warm-up: still Waiting for Hey (never hands-free, never Mic off)", st == [True, False], f"standby, voiceOff = {st}")
        print("ALL PASS" if ok else "SOME FAILED")

asyncio.run(main())
