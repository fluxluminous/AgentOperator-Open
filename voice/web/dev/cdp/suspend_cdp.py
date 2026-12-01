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
        async def tap():
            await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": x, "y": y}])
            await asyncio.sleep(0.08)
            await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        await c.ev("""(()=>{window.__streams=[]; const g=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); navigator.mediaDevices.getUserMedia=async (c)=>{const s=await g(c); window.__streams.push(s); return s}; return true})()""")
        await c.ev("__fv.state.activeId || (()=>{const b=[...document.querySelectorAll('#sessionList button.session')].find(b=>b.getAttribute('aria-disabled')==='false'); b && b.click()})(); true")
        await asyncio.sleep(1.5)
        # Labels since bf70424 (the three-state mic): listening for Hey is "Waiting for Hey"; while
        # the mic comes back the label says so in one of these words.
        ON = "Waiting for Hey"
        COMING = ("Resuming audio...", "Still connecting the mic...", "Starting microphone...", "Starting...", "Reconnecting the microphone")
        LBL = "[document.getElementById('micLabel').textContent, __fv.state.micOn, __fv.vad.stream && __fv.vad.stream.getAudioTracks()[0].readyState, __fv.vad.contextState(), Math.round(performance.now()-__fv.state.lastFrameAt)]"
        async def lock_and_wake(gum_delay_ms=0, gum_fail=False):
            # what hours in a pocket do: track ended, context suspended, timers frozen
            await c.ev(f"""(()=>{{ __fv.vad.stream.getAudioTracks().forEach(t=>t.stop()); __fv.vad.vad._audioContext.suspend();
                const real=navigator.mediaDevices.__real || navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); navigator.mediaDevices.__real=real;
                navigator.mediaDevices.getUserMedia=(c)=> {str(gum_fail).lower()} ? Promise.reject(new Error('Could not start audio source'))
                   : new Promise(r=>setTimeout(()=>r(real(c)), {gum_delay_ms}));
                const RD=Date.now; const off=3*3600*1000; Date.now=()=>RD()+off; return true}})()""")
        # 1) was listening, locked for hours, slow mic on return: comes back listening by itself
        await tap(); await asyncio.sleep(3)
        before = await c.ev(LBL)
        await lock_and_wake(gum_delay_ms=7000)
        await asyncio.sleep(2)
        mid = await c.ev(LBL)
        for k in range(40):
            await asyncio.sleep(0.5)
            st = await c.ev(LBL)
            if st[0] == ON and st[2] == "live": break
        check("listening before the lock, after waking it rebuilds and is listening again (slow mic waited for)", before[0] == ON and mid[0] in COMING and st[0] == ON and st[2] == "live" and st[4] < 500, [before, mid, st])
        # 2) off (warm) when locked; a tap during recovery is queued and honoured
        await tap(); await asyncio.sleep(1)
        await c.ev("Date.now = (()=>{const RD=Date.__orig||Date.prototype.constructor.now; return Date.now})(); true")
        await lock_and_wake(gum_delay_ms=6000)
        await asyncio.sleep(1.5)
        await tap()
        await asyncio.sleep(0.5)
        queued = await c.ev(LBL)
        for k in range(40):
            await asyncio.sleep(0.5)
            st = await c.ev(LBL)
            if st[0] == ON: break
        print("CLOG2", await c.ev("(window.__clog||[]).slice(-25)"))
        check("a tap during recovery is queued and honoured", queued[0] in COMING and st[0] == ON and st[1] is True, [queued, st])
        # 3) the mic cannot come back: the label says it is reconnecting (by itself; "Mic failed,
        # tap to retry" only after 3 minutes since 2fca17d), and a tap then works. No tap first:
        # since bf70424 a tap from Waiting for Hey is Mic off, which would not be a failure.
        await lock_and_wake(gum_fail=True)
        for k in range(40):
            await asyncio.sleep(0.5)
            st = await c.ev(LBL)
            if st[0] == "Reconnecting the microphone": break
        await c.ev("navigator.mediaDevices.getUserMedia = navigator.mediaDevices.__real; true")
        await tap()
        for k in range(40):
            await asyncio.sleep(0.5)
            st2 = await c.ev(LBL)
            if st2[0] == ON: break
        live = await c.ev("[window.__streams.filter(s=>s.getAudioTracks().some(t=>t.readyState==='live')).length, window.__streams.length, !!__fv.vad.vad, __fv.vad.running, __fv.vad.stream && __fv.vad.stream.getAudioTracks()[0].readyState, (__fv.vad.stream===window.__streams[window.__streams.length-1])]")
        print("LIVE", live)
        check("only one live mic stream after all that (no leaked detector)", live[0] == 1, live)
        check("mic will not come back: 'Reconnecting the microphone', then a tap brings it back", st[0] == "Reconnecting the microphone" and st2[0] == ON, [st, st2])
        errs = [e["params"]["exceptionDetails"].get("exception", {}).get("description") for e in c.events if e["method"] == "Runtime.exceptionThrown"]
        check("no page exceptions", not errs, errs[:2])
        print("ALL PASS" if ok else "SOME FAILED", flush=True)
asyncio.run(main())
