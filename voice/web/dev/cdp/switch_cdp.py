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
        A = await c.ev("__fv.state.activeId")
        B = await c.ev("__fv.state.sessions.find(s=>s.session_id!==%s && !(s.attachable===false))?.session_id" % json.dumps(A))
        async def switch(sid):
            await c.ev("__fv.selectSession(%s); true" % json.dumps(sid)); await asyncio.sleep(1.5)
        # A: send, thinking, streaming reply starting to play
        await send("check the deploy please")
        await ev({"type": "turn_start", "turn_id": "a1"})
        await asyncio.sleep(0.5)
        check("pad on while A thinks", await c.ev(PAD), "")
        n0 = len(tts())
        await ev({"type": "sentence", "turn_id": "a1", "index": 0, "text": "First sentence from A."})
        await asyncio.sleep(0.2)
        await switch(B)
        check("switch to B: pad stopped", not await c.ev(PAD) and not await c.ev("__fv.state.stream && 0") , "")
        check("switch to B: A speech flushed", not await c.ev("__fv.queue.isActive"), "")
        # A's rest arrives through the other-session feed
        n1 = len(tts())
        await c.ev("__fv.otherSessionReply({sid:%s, turn_id:'a1', index:1, text:'Second sentence from A.', priority:1}); true" % json.dumps(A))
        await asyncio.sleep(1.5)
        check("A's late reply not spoken in B", len(tts()) == n1 and not await c.ev("__fv.queue.isActive"), len(tts()) - n1)
        held = await c.ev("(__fv.state.sessionHeld[%s]||[]).length" % json.dumps(A))
        check("A's reply held (chip)", held >= 1 and await c.ev("!!document.querySelector('.held-chip')"), held)
        check("no pad in B", not await c.ev(PAD), "")
        # an item already queued for A is dropped at playback time
        await c.ev("__fv.queue.enqueue('stale A line', {}, {sid:%s, turn_id:'a2', index:0}); true" % json.dumps(A))
        await asyncio.sleep(1.5)
        check("queued A item dropped at playback and held", not await c.ev("__fv.queue.isActive") and await c.ev("__fv.state.sessionHeld[%s].some(x=>x.text==='stale A line')" % json.dumps(A)), "")
        # send in A then switch before the send returns: no pad in B
        n2 = len(tts())
        await switch(A)
        await asyncio.sleep(2)
        check("back in A: held replies offered (no preface) and list consumed", len(tts()) - n2 >= 1 and not any("From earlier" in (t or "") for t in tts()[n2:]) and not await c.ev("(__fv.state.sessionHeld[%s]||[]).length" % json.dumps(A)), len(tts()) - n2)
        # away rule on entering: not touched for 10 minutes, so held replies wait (pending), not spoken
        await switch(B); await asyncio.sleep(1)
        await c.ev("__fv.otherSessionReply({sid:%s, turn_id:'a9', index:0, text:'Away line from A.', priority:1}); localStorage.setItem('fleetvoice.lastTouchAt','0'); true" % json.dumps(A))
        await asyncio.sleep(1)
        n3 = len(tts())
        await switch(A); await asyncio.sleep(2)
        check("enter A while away: held reply waits, not spoken", len(tts()) == n3 and await c.ev("!!__fv.state.pendingUnheard"), len(tts()) - n3)
        await asyncio.sleep(1.5)
        await c.ev("__fv.queue.flush(); true")
        await c.ev("(()=>{const o=__fv.state.stream; const f=window.fetch; window.fetch=(u,x)=>String(u).includes('/send')?new Promise(r=>setTimeout(()=>r(f(u,x)),800)):f(u,x); return true})()")
        await c.ev("(()=>{const i=document.getElementById('typeInput'); i.value='slow send'; document.getElementById('typeForm').requestSubmit(); return true})()")
        await asyncio.sleep(0.2)
        await switch(B)
        await asyncio.sleep(1.5)
        check("send in flight while switching: no pad in B", not await c.ev(PAD), "")
        errs = [e["params"]["exceptionDetails"].get("exception", {}).get("description") for e in c.events if e["method"] == "Runtime.exceptionThrown"]
        check("no page exceptions", not errs, errs[:2])
        print("ALL PASS" if ok else "SOME FAILED", flush=True)
asyncio.run(main())
