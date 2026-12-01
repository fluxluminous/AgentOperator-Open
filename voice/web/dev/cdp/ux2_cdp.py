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
        await c.ev("__fv.state.talkMuted = false; true")
        HLX = "(()=>{const r=document.querySelector('#transcript mark.speaking'); if(!r) return null; const q=r.getBoundingClientRect(); const b=document.getElementById('transcript').getBoundingClientRect(); return [r.textContent, q.top>=b.top-2 && q.bottom<=b.bottom+2, Math.round(document.getElementById('transcript').scrollTop)]})()"
        async def sample(max_s=30, during=None):
            seen, vis, k = [], [], 0
            while k < max_s * 10:
                k += 1
                await asyncio.sleep(0.1)
                if during and k == during[0]: await during[1]()
                h = await c.ev(HLX)
                if h and (not seen or seen[-1] != h[0]): seen.append(h[0])
                if h and k % 3 == 0: vis.append(h[1])
                if not await c.ev("__fv.queue.isActive") and k > 10: break
            return seen, vis
        for i in range(10): await reply(f"f{i}", [f"Filler message number {i}, long enough to take up a couple of lines on a phone screen."])
        idle = 0
        while idle < 10:
            await asyncio.sleep(0.25)
            idle = 0 if await c.ev("__fv.queue.isActive") else idle + 1
        # A) a finished reply: each sentence highlighted as it is spoken, in order, on screen
        S = ["The build passed on the second try.", "Two tests were flaky and I reran them.", "Should I open an issue for the flaky ones?"]
        await reply("a1", S)
        seen, vis = await sample()
        check("finished reply: each sentence highlighted in order as spoken", seen == S, seen)
        check("highlight stays on screen (allowing one sample mid smooth-scroll)", vis and vis.count(False) <= 1, vis)
        check("highlight cleared when speech ends (mark unwrapped, text intact)", await c.ev("!document.querySelector('mark.speaking')"), "")
        # B) a reply still streaming: highlight while live, survives the turn_end re-render
        L = ["First streamed sentence is here.", "Second one arrives while the first plays.", "Third and last one closes the turn."]
        await c.ev("""(()=>{const s=__fv.state.stream; s.onEvent({type:'turn_start',turn_id:'b1'}); s.onEvent({type:'delta',turn_id:'b1',text:%s}); s.onEvent({type:'sentence',turn_id:'b1',index:0,text:%s}); return true})()""" % (json.dumps(L[0]), json.dumps(L[0])))
        async def rest():
            await c.ev("""(()=>{const s=__fv.state.stream; %s.forEach((t,i)=>{ s.onEvent({type:'delta',turn_id:'b1',text:' '+t}); s.onEvent({type:'sentence',turn_id:'b1',index:i+1,text:t}); }); return true})()""" % json.dumps(L[1:]))
        async def end():
            await c.ev("""(()=>{const s=__fv.state.stream; s.onEvent({type:'turn_end',turn_id:'b1',text:%s}); return true})()""" % json.dumps(" ".join(L)))
        async def both():
            await rest(); await asyncio.sleep(0.3); await end()
        seen, vis = await sample(during=(4, both))
        check("streaming reply: highlighted while live and after the bubble is finalised", seen == L, seen)
        # C) the user scrolls away mid-speech: no auto-scroll; back to the bottom resumes
        Lg = [f"Long reply sentence number {i}, which keeps going for a while so the reply is tall." for i in range(8)]
        await reply("c1", Lg)
        await asyncio.sleep(1.2)
        mid = await c.ev("(()=>{const b=document.getElementById('transcript').getBoundingClientRect(); return [b.x+b.width/2, b.y+b.height*0.3]})()")
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": mid[0], "y": mid[1]}])
        for i in range(1, 11):
            await asyncio.sleep(0.03)
            await c.call("Input.dispatchTouchEvent", type="touchMove", touchPoints=[{"x": mid[0], "y": mid[1] + 40 * i}])
        await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        await asyncio.sleep(2)
        st0 = await c.ev("[document.getElementById('transcript').scrollTop, __fv.queue.isActive]")
        await asyncio.sleep(4)
        st1 = await c.ev("[document.getElementById('transcript').scrollTop, __fv.queue.isActive]")
        check("scrolled away: the transcript stays where he put it while speech goes on", st0[1] and st1[1] and abs(st0[0] - st1[0]) < 2, [st0, st1])
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": mid[0], "y": mid[1] + 300}])
        for i in range(1, 21):
            await asyncio.sleep(0.03)
            await c.call("Input.dispatchTouchEvent", type="touchMove", touchPoints=[{"x": mid[0], "y": mid[1] + 300 - 80 * i}])
        await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        await asyncio.sleep(0.5)
        await c.ev("(()=>{const t=document.getElementById('transcript'); t.dispatchEvent(new Event('touchstart')); t.scrollTop=t.scrollHeight; t.dispatchEvent(new Event('touchend')); return true})()")
        await asyncio.sleep(0.3)
        seen, vis = await sample()
        check("back at the bottom: following resumes, phrase on screen", vis and all(vis[1:]), [len(seen), vis])
        errs = [e["params"]["exceptionDetails"].get("exception", {}).get("description") for e in c.events if e["method"] == "Runtime.exceptionThrown"]
        check("no page exceptions", not errs, errs[:2])
        print("ALL PASS" if ok else "SOME FAILED", flush=True)
asyncio.run(main())
