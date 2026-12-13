# RETIRED 2026-11-12 (checks-tell-truth): tests echo cancellation OFF on headphones and a mic
# reopen on each route change. That was rolled back in 400f650 (2026-11-08 11:10 PM, see the
# comment at the audioRoute handler in app.js: echo cancellation stays on for every route until
# the headphone-volume fix is redone), and since bf70424 a cleared page starts in Mic off. Bring
# it back with that fix. Kept for reference; run.sh does not run it.
import asyncio, json, sys, httpx, websockets
URL =sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8020/?mock=1"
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
        await c.call("Page.addScriptToEvaluateOnNewDocument", source="""
          window.__gum=[]; window.__claims=[]; window.__routeAsks=0; window.__headphones=true;
          const og = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
          navigator.mediaDevices.getUserMedia = (c) => { window.__gum.push(JSON.stringify(c && c.audio)); return og(c); };
          window.__fvHold = { on:false, media:new Set(), streams:new Set(), ctxs:new Set(), paused:new Set(), tracks:new Set(), suspended:new Set(), waiting:[] };
          window.fvNative = { platform:'ios', shellVersion:'test', haptic(){}, keepAwake(){}, interrupted:false, handlesAudioInterruptions:false,
            _emit(type, d){ window.dispatchEvent(new CustomEvent('fvnative', {detail: Object.assign({type}, d||{})})); },
            claimAudio(r){ window.__claims.push(r); },
            reportRoute(){ window.__routeAsks++; setTimeout(()=>this._emit('audioRoute', {reason:'page asked', headphones: window.__headphones, outputs:[window.__headphones?'BluetoothA2DPOutput':'Speaker']}), 50); } };
        """)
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
        await asyncio.sleep(3)
        g = await c.ev("__gum")
        check("route asked at launch; warm mic opens without echo cancellation on headphones", (await c.ev("__routeAsks")) >= 1 and g and all('"echoCancellation":false' in x for x in g), g)
        check("no audio claim just for opening the app", (await c.ev("__claims.length")) == 0, await c.ev("__claims"))
        # hands-free on: claims once
        await tap(); await asyncio.sleep(2)
        await tap(); await asyncio.sleep(1)
        await tap(); await asyncio.sleep(2)
        check("listening claims the audio session once", (await c.ev("__claims")) == ["listening"], await c.ev("__claims"))
        # unplug: speaker route -> mic reopened with echo cancellation
        n = len(await c.ev("__gum"))
        await c.ev("fvNative._emit('audioRoute', {reason:'device gone', headphones:false, outputs:['Speaker']}); true")
        await asyncio.sleep(2.5)
        g = await c.ev("__gum")
        check("speaker route: mic reopened with echo cancellation", len(g) > n and '"echoCancellation":true' in g[-1], g[n:])
        # route change mid-utterance: waits for the utterance to end
        n = len(await c.ev("__gum"))
        await c.ev("__fv.state.seg = {lastSpeech: performance.now(), frames: [], token: 0, uid: 'x'}; fvNative._emit('audioRoute', {reason:'new device', headphones:true, outputs:['Headphones']}); true")
        await asyncio.sleep(1.5)
        during = len(await c.ev("__gum")) - n
        await c.ev("__fv.state.seg = null; true")
        await asyncio.sleep(3)
        g = await c.ev("__gum")
        check("mid-utterance: reopen waits until the utterance is over", during == 0 and len(g) > n and '"echoCancellation":false' in g[-1], [during, g[n:]])
        same = len(g)
        await c.ev("fvNative._emit('audioRoute', {reason:'override', headphones:true, outputs:['Headphones']}); true")
        await asyncio.sleep(2)
        check("same route again: no reopen", len(await c.ev("__gum")) == same, "")
        evs = await c.ev("window.__clog || []")
        check("route changes and reopens logged", "audio-route" in evs and "mic-reopen" in evs, sorted(set(evs))[:30])
        errs = [e["params"]["exceptionDetails"].get("exception", {}).get("description") for e in c.events if e["method"] == "Runtime.exceptionThrown"]
        check("no page exceptions", not errs, errs[:2])
        print("ALL PASS" if ok else "SOME FAILED", flush=True)
asyncio.run(main())
