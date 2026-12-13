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
        await c.ev("__fv.state.activeId || (()=>{const b=[...document.querySelectorAll('#sessionList button.session')].find(b=>b.getAttribute('aria-disabled')==='false'); b && b.click()})(); true")
        await asyncio.sleep(1.5)
        def tts(): return [json.loads(e["params"]["request"].get("postData") or "{}").get("text") for e in c.events
                           if e["method"] == "Network.requestWillBeSent" and e["params"]["request"]["url"].endswith("/api/tts")]
        def receipts(): return [json.loads(e["params"]["request"].get("postData") or "{}") for e in c.events
                                if e["method"] == "Network.requestWillBeSent" and e["params"]["request"]["url"].endswith("/receipts")]
        async def reply(tid, sents):
            await c.ev(f"""(()=>{{const s=__fv.state.stream; s.onEvent({{type:'turn_start',turn_id:'{tid}'}});
              {json.dumps(sents)}.forEach((t,i)=>{{ s.onEvent({{type:'delta',turn_id:'{tid}',text:(i?' ':'')+t}}); s.onEvent({{type:'sentence',turn_id:'{tid}',index:i,text:t}}); }});
              s.onEvent({{type:'turn_end',turn_id:'{tid}',text:{json.dumps(' '.join(sents))}}}); return true}})()""")
        async def quiet(max_s=20):
            for k in range(int(max_s * 4)):
                await asyncio.sleep(0.25)
                if not await c.ev("__fv.queue.isActive"): return
        await c.ev("__fv.state.talkMuted = false; true")
        await c.ev("""(()=>{ window.__sttText=null; const of=window.fetch; window.fetch=(u,o)=>{ if(String(u).includes('api/stt') && window.__sttText) return new Promise(r=>setTimeout(()=>r(new Response(JSON.stringify({text: window.__sttText}),{headers:{'content-type':'application/json'}})),600)); return of(u,o)}; return true})()""")
        await c.ev("__fv.enterHandsFree('test').then(()=>true,()=>true)")  # hands-free only on purpose since 2026-11-11 (a tap no longer enters it)
        for _ in range(60):  # its "Hands-free on." is spoken first
            if not await c.ev("__fv.queue.isActive"): break
            await asyncio.sleep(0.25)
        # The real detector runs on Chrome's fake microphone, whose beeps start and misfire
        # segments of their own inside the check's utterance (held_cdp, 2026-11-11). Mute it;
        # the check drives the detector's callbacks itself, unmuted just for that call.
        await c.ev("window.__fvNoVad = true; true")
        async def vad(call): await c.ev(f"(()=>{{ window.__fvNoVad=false; try {{ {call} }} finally {{ window.__fvNoVad=true }} return true }})()")
        on = await c.ev("__fv.state.micOn")
        await c.ev("__sttText='so I was saying that the build'; true"); await vad("__fv.vad.cb.onSpeechStart()"); # The fed frames count as voiced (lastVoicedAt): the live line pauses after 600 ms without speech (0206922).
        await c.ev("window.__feed=setInterval(()=>{ const s=__fv.state.seg; if(s) { for(let i=0;i<4;i++) s.frames.push(new Float32Array(512).map(()=>Math.random()*0.1-0.05)); __fv.state.lastVoicedAt=performance.now(); } }, 128); true")
        for k in range(60):
            await asyncio.sleep(0.2)
            if await c.ev("(document.getElementById('partialLine')||{}).textContent || ''"): break
        before = await c.ev("(document.getElementById('partialLine')||{}).textContent || ''")
        await c.ev("__sttText='so I was saying that the build passed and then more'; true")
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": x, "y": y}])
        samples = []
        for k in range(40):
            await asyncio.sleep(0.1)
            if k == 3: await c.ev("clearInterval(__feed); window.__feed=setInterval(()=>{ const h=__fv.state.hold; if(h) { for(let i=0;i<4;i++) h.frames.push(new Float32Array(512)); __fv.state.lastVoicedAt=performance.now(); } }, 128); true")
            samples.append(await c.ev("(document.getElementById('partialLine')||{}).textContent || ''"))
        held = await c.ev("!!(__fv.state.hold && __fv.state.hold.confirmed && __fv.state.hold.continued)")
        await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        await c.ev("clearInterval(__feed); true")
        blank = [i for i, s in enumerate(samples) if not s]
        check("hands-free listening with a live line before the hold", on and before, [on, before])
        check("hold mid-utterance: live line never blanks and keeps growing", held and not blank and samples[-1].endswith("and then more"), [held, blank, samples[0], samples[-1]])
        await asyncio.sleep(3)
        lines = await c.ev("[...document.querySelectorAll('#transcript .msg.user')].map(e=>e.className+':'+e.textContent).slice(-2)")
        check("one message, no stray live line after release", not any("partial" in l for l in lines), lines)
        errs = [e["params"]["exceptionDetails"].get("exception", {}).get("description") for e in c.events if e["method"] == "Runtime.exceptionThrown"]
        check("no page exceptions", not errs, errs[:2])
        print("ALL PASS" if ok else "SOME FAILED", flush=True)
asyncio.run(main())
