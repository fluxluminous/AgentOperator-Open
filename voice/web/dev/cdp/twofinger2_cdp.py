import asyncio, json, sys, httpx, websockets
URL = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8020/?mock=1"
class CDP:
    def __init__(s, ws): s.ws, s.i, s.pending, s.events = ws, 0, {}, []
    async def reader(s):
        async for m in s.ws:
            d = json.loads(m)
            if "id" in d and d["id"] in s.pending: s.pending.pop(d["id"]).set_result(d)
            elif d.get("method"): s.events.append(d)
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
        await c.call("Emulation.setUserAgentOverride", userAgent="Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1")
        await c.call("Page.navigate", url=URL); await asyncio.sleep(3)
        stt = lambda: sum(1 for e in c.events if e["method"] == "Network.requestWillBeSent" and "/api/stt" in e["params"]["request"]["url"])
        ctx = lambda: sum(1 for e in c.events if e["method"] == "Runtime.consoleAPICalled")
        await c.ev("window.__ctx=0; document.addEventListener('contextmenu',()=>window.__ctx++); window.__sel=0; document.addEventListener('selectionchange',()=>{ if(String(getSelection())) window.__sel++; })")
        r = await c.ev("(()=>{const b=document.getElementById('micBtn').getBoundingClientRect();return [b.x+b.width/2,b.y+b.height/2]})()")
        x, y = r
        async def touch(ms, mid=None):
            await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": x, "y": y}])
            if mid:
                await asyncio.sleep(mid / 1000); m = await label(); await asyncio.sleep((ms - mid) / 1000)
            else:
                m = None; await asyncio.sleep(ms / 1000)
            await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
            await asyncio.sleep(1.5)
            return m
        async def label():
            return await c.ev("document.getElementById('micLabel').textContent + ' | on=' + __fv.state.micOn + ' | status=' + document.getElementById('statusText').textContent")
        ok = True
        def check(name, cond, info):
            nonlocal ok; ok &= bool(cond); print(("PASS " if cond else "FAIL ") + name, "::", info, flush=True)
        await c.ev("localStorage.clear(); true"); await c.call("Page.reload"); await asyncio.sleep(3)
        await c.ev("(()=>{const b=[...document.querySelectorAll('#sessionList button.session')].find(b=>b.getAttribute('aria-disabled')==='false'); b && b.click(); return !!b})()")
        await asyncio.sleep(2)
        await c.ev("""(()=>{ window.__chimes=[]; const f=__fv.cues.chime.bind(__fv.cues); __fv.cues.chime=(n)=>{__chimes.push(n); return f(n)};
           window.__sttText=null; const of=window.fetch; window.fetch=(u,o)=>{ if(String(u).includes('api/stt') && window.__sttText) return Promise.resolve(new Response(JSON.stringify({text: window.__sttText}),{headers:{'content-type':'application/json'}})); return of(u,o)}; return true})()""")
        r = await c.ev("(()=>{const b=document.getElementById('micBtn').getBoundingClientRect();return [b.x+b.width/2,b.y+b.height/2]})()")
        x, y = r
        def reqs(suffix): return [e for e in c.events if e["method"] == "Network.requestWillBeSent" and e["params"]["request"]["url"].split("?")[0].endswith(suffix)]
        async def hold(ms, dy=0, mid=None, during=None, dx=0):
            await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": x, "y": y}])
            got = None
            steps = 6
            for i in range(steps):
                await asyncio.sleep(ms / 1000 / steps)
                if dy or dx: await c.call("Input.dispatchTouchEvent", type="touchMove", touchPoints=[{"x": x + dx * (i + 1) / steps, "y": y + dy * (i + 1) / steps}])
                if mid is not None and i == mid: got = await c.ev(during)
            await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
            await asyncio.sleep(1.2)
            return got
        LBL = "[document.getElementById('micLabel').textContent, document.getElementById('micSub').textContent, document.getElementById('micBtn').dataset.gesture, document.getElementById('typeForm').classList.contains('drop-target'), !document.getElementById('cancelBtn').hidden]"
        for i in range(12): await c.ev("__fv.state.stream.onEvent({type:'turn_start',turn_id:'m%d'}); __fv.state.stream.onEvent({type:'turn_end',turn_id:'m%d',text:'Filler reply number %d that takes a couple of lines on the phone screen.'}); true" % (i, i, i))
        await asyncio.sleep(0.5)
        tr = await c.ev("(()=>{const t=document.getElementById('transcript'); t.scrollTop=t.scrollHeight; const b=t.getBoundingClientRect(); return [b.x+b.width/2, b.y+b.height*0.4]})()")
        await c.ev("__sttText='two finger test'; true")
        s0 = len(reqs('/send'))
        A = {"x": x, "y": y, "id": 1}
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[A])
        await asyncio.sleep(0.6)
        top0 = await c.ev("document.getElementById('transcript').scrollTop")
        B = {"x": tr[0], "y": tr[1], "id": 2}
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[A, B])
        for i in range(1, 11):
            await asyncio.sleep(0.03)
            await c.call("Input.dispatchTouchEvent", type="touchMove", touchPoints=[A, {"x": tr[0], "y": tr[1] + 25 * i, "id": 2}])
        mid = await c.ev(LBL)
        await c.call("Input.dispatchTouchEvent", type="touchMove", touchPoints=[A])
        await asyncio.sleep(0.5)
        top1 = await c.ev("document.getElementById('transcript').scrollTop")
        still = await c.ev("!!(__fv.state.hold && !__fv.state.hold.released)")
        # a second finger on the button itself
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[A, {"x": x + 20, "y": y, "id": 3}])
        await asyncio.sleep(0.2)
        await c.call("Input.dispatchTouchEvent", type="touchMove", touchPoints=[A])
        await asyncio.sleep(0.3)
        still2 = await c.ev("!!(__fv.state.hold && !__fv.state.hold.released)")
        await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        await asyncio.sleep(2.5)
        sent = len(reqs('/send')) - s0
        check("other finger on the transcript: hold untouched (no gesture, still holding)", still and mid[0] == "Holding" and not mid[2], [still, mid[:3]])
        print("INFO transcript scrolled by the other finger (Chrome emulation):", top0, "->", top1)
        check("a second finger on the button neither re-presses nor ends the hold", still2, still2)
        check("releasing the first finger sends once", sent == 1, sent)
        # pinch-like: second finger down, the hold finger moves a lot: not a swipe-cancel
        s0 = len(reqs('/send'))
        await c.ev("__sttText='pinch test'; true")
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[A])
        await asyncio.sleep(0.5)
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[A, {"x": x - 40, "y": y - 200, "id": 4}])
        for i in range(1, 8):
            await asyncio.sleep(0.03)
            await c.call("Input.dispatchTouchEvent", type="touchMove", touchPoints=[{"x": x + 12 * i, "y": y - 12 * i, "id": 1}, {"x": x - 40 - 10 * i, "y": y - 200 - 10 * i, "id": 4}])
        g = await c.ev(LBL)
        await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        await asyncio.sleep(2.5)
        check("two fingers moving (pinch): the hold finger's motion is not a swipe-cancel", g[2] in (None, "") and len(reqs('/send')) == s0 + 1, [g[:3], len(reqs('/send')) - s0])
        # the system takes the hold finger without pointer events: the hold still ends
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[A])
        await asyncio.sleep(0.6)
        held = await c.ev("!!(__fv.state.hold && !__fv.state.hold.released)")
        await c.ev("document.dispatchEvent(new TouchEvent('touchcancel', {touches: [], bubbles: true})); true")
        await asyncio.sleep(1.5)
        gone = await c.ev("!__fv.state.hold || __fv.state.hold.released")
        lbl = await c.ev("document.getElementById('micLabel').textContent")
        check("lost hold finger: the hold ends and the button resets", held and gone and lbl != "Release to cancel" and lbl != "Holding", [held, gone, lbl])
        await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        await asyncio.sleep(1)
        vp = await c.ev("document.querySelector('meta[name=viewport]').content")
        check("viewport forbids zoom", "user-scalable=no" in vp and "maximum-scale=1" in vp, vp)
        for name, dx, dy in (("swipe right", 120, 0), ("swipe left", -120, 0)):  # sideways is "confirm only", up cancels (2026-11-11)
            # its own words: the same voice text again within 4 s is blocked as a repeat (dupSend, 7aada79)
            await c.ev(f"__sttText='confirm only test, {name}'; true")
            s0 = len(reqs('/send'))
            m2 = await hold(900, dy=dy, dx=dx, mid=5, during=LBL)
            check(name + " sends confirm only", m2[2] == "quiet" and len(reqs('/send')) == s0 + 1, m2[:3])
        await c.ev("__fv.state.stream; true")
        mid = await hold(1200, dy=-90, mid=5, during="(()=>{const l=document.getElementById('micLabel').getBoundingClientRect(); const m=document.getElementById('micMeter').getBoundingClientRect(); return [Math.round(m.bottom), Math.round(l.top), document.getElementById('micLabel').textContent]})()")
        check("the meter never draws over the label (Cancel showing)", mid[0] <= mid[1], mid)
        errs = [e["params"]["exceptionDetails"].get("exception", {}).get("description") for e in c.events if e["method"] == "Runtime.exceptionThrown"]
        check("no page exceptions", not errs, errs[:2])
        print("ALL PASS" if ok else "SOME FAILED", flush=True)
asyncio.run(main())
