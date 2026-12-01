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
        await c.ev("__fv.state.talkMuted = false; __fv.state.stream.notifySend = () => {}; window.__cl=[]; true")
        PAD = "__fv.cues.ambientPlaying"
        async def ev(o): await c.ev("__fv.state.stream.onEvent(%s); true" % json.dumps(o))
        async def send(text):
            await c.ev("(()=>{const i=document.getElementById('typeInput'); i.value=%s; document.getElementById('typeForm').requestSubmit(); return true})()" % json.dumps(text))
            await asyncio.sleep(0.8)
        async def pad_for(s):
            vals = []
            for k in range(int(s * 4)):
                await asyncio.sleep(0.25); vals.append(await c.ev(PAD))
            return vals
        # 0) a background turn with nobody waiting: no pad
        await ev({"type": "turn_start", "turn_id": "bg0", "external": True, "source": "background", "followup": False})
        await asyncio.sleep(1)
        check("no thinking sound for a background turn the owner did not start", not await c.ev(PAD), "")
        await ev({"type": "turn_end", "turn_id": "bg0", "external": True, "text": ""})
        # 1) send: pad at once, through turn_start and tool calls with no prose
        await send("check the deploy please")
        p1 = await c.ev(PAD)
        await ev({"type": "status", "state": "waiting", "reason": "busy"})
        await asyncio.sleep(1.5)
        await ev({"type": "typed", "turn_id": "t1"})
        await ev({"type": "turn_start", "turn_id": "t1"})
        await ev({"type": "tool", "turn_id": "t1", "name": "Bash"})
        vals = await pad_for(2)
        check("pad from the send, through a busy wait, typed, turn_start and a tool call", p1 and all(vals), [p1, vals])
        # 2) a background report speaks during the wait: pad pauses, then comes back
        await ev({"type": "turn_start", "turn_id": "bg1", "external": True, "source": "background", "followup": True})
        await ev({"type": "delta", "turn_id": "bg1", "external": True, "text": "A sub agent finished its report."})
        await ev({"type": "sentence", "turn_id": "bg1", "external": True, "index": 0, "text": "A sub agent finished its report."})
        await ev({"type": "turn_end", "turn_id": "bg1", "external": True, "text": "A sub agent finished its report."})
        paused = False
        for k in range(40):
            await asyncio.sleep(0.1)
            if await c.ev("__fv.queue.isActive") and not await c.ev(PAD): paused = True; break
        for k in range(80):
            await asyncio.sleep(0.25)
            if not await c.ev("__fv.queue.isActive"): break
        await asyncio.sleep(0.8)
        check("other speech pauses the pad, and it comes back after", paused and await c.ev(PAD), paused)
        # 3) the answer's first sentence plays: pad stops for good
        await ev({"type": "delta", "turn_id": "t1", "text": "The deploy is live."})
        await ev({"type": "sentence", "turn_id": "t1", "index": 0, "text": "The deploy is live."})
        stopped_at_play = None
        for k in range(60):
            await asyncio.sleep(0.1)
            if await c.ev("__fv.queue.isActive"):
                await asyncio.sleep(0.2); stopped_at_play = not await c.ev(PAD); break
        await ev({"type": "turn_end", "turn_id": "t1", "text": "The deploy is live."})
        for k in range(80):
            await asyncio.sleep(0.25)
            if not await c.ev("__fv.queue.isActive"): break
        await asyncio.sleep(1)
        check("pad stops when the answer starts speaking, and stays off", stopped_at_play and not await c.ev(PAD), stopped_at_play)
        # 4) a turn that ends with no prose stops it; so does an older reply never restart it
        await send("one more thing")
        await ev({"type": "turn_start", "turn_id": "t2"})
        await asyncio.sleep(0.5)
        a = await c.ev(PAD)
        await ev({"type": "turn_end", "turn_id": "t2", "text": ""})
        await asyncio.sleep(0.6)
        check("a reply turn with no prose ends the wait", a and not await c.ev(PAD), a)
        # 5) older turn finishing while waiting on the newer one does not stop it
        await send("first question")
        await ev({"type": "turn_start", "turn_id": "t3"})
        await send("second question")
        await ev({"type": "turn_end", "turn_id": "t3", "text": ""})
        await asyncio.sleep(0.5)
        still = await c.ev(PAD)
        await ev({"type": "turn_start", "turn_id": "t4"})
        await ev({"type": "delta", "turn_id": "t4", "text": "Answer to the second."})
        await ev({"type": "sentence", "turn_id": "t4", "index": 0, "text": "Answer to the second."})
        await ev({"type": "turn_end", "turn_id": "t4", "text": "Answer to the second."})
        for k in range(60):
            await asyncio.sleep(0.25)
            if not await c.ev("__fv.queue.isActive") and k > 4: break
        check("an older turn ending does not end the wait for the newest message", still and not await c.ev(PAD), still)
        errs = [e["params"]["exceptionDetails"].get("exception", {}).get("description") for e in c.events if e["method"] == "Runtime.exceptionThrown"]
        check("no page exceptions", not errs, errs[:2])
        print("ALL PASS" if ok else "SOME FAILED", flush=True)
asyncio.run(main())
