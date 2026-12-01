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
        await c.ev("__fv.state.talkMuted = false; __fv.state.stream.notifySend=()=>{}; window.__played=[]; const _op=__fv.queue.onPlay; __fv.queue.onPlay=(it)=>{__played.push(it&&it.text); return _op(it)}; true")
        S = ["Sentence one is first.", "Sentence two comes next.", "Sentence three is here.", "Sentence four is longer than the rest of them.", "Sentence five ends it."]
        await reply("s1", S)
        for k in range(100):
            await asyncio.sleep(0.1)
            if (await c.ev("__played.slice(-1)[0]||''")) == S[2]: break
        r = await c.ev("(()=>{const b=document.querySelector('#transcript .msg.assistant[data-turn-id=s1]').getBoundingClientRect(); return [b.x+b.width/2, b.y+b.height/2]})()")
        x0, y0 = r
        # right: ahead 2, paused, highlight on the target; release plays from there
        cur = await c.ev("__played.slice(-1)[0]||''"); ci = S.index(cur)
        await c.ev("__played.length=0; true")
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": x0 - 60, "y": y0}])
        for i in range(1, 9):
            await asyncio.sleep(0.04)
            await c.call("Input.dispatchTouchEvent", type="touchMove", touchPoints=[{"x": x0 - 60 + 10 * i, "y": y0}])
        await asyncio.sleep(0.3)
        mid = await c.ev("[(document.getElementById('scrubBadge')||{}).textContent, (document.querySelector('mark.speaking')||{}).textContent, __fv.queue.audio.paused]")
        await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        await asyncio.sleep(2.5)
        got = await c.ev("__played.slice()")
        tgt = min(len(S) - 1, ci + 2)
        check("slide right: ahead 2, paused, highlight on the target; release plays from there", mid[0] == f"ahead {tgt - ci}" and mid[1] == S[tgt] and mid[2] and got[:1] == [S[tgt]], [cur, mid, got[:3]])
        await c.ev("__played.length=0; true")
        await reply("s2", S)
        for k in range(100):
            await asyncio.sleep(0.1)
            if (await c.ev("__played.slice(-1)[0]||''")) == S[3]: break
        r = await c.ev("(()=>{const b=document.querySelector('#transcript .msg.assistant[data-turn-id=s2]').getBoundingClientRect(); return [b.x+b.width/2, b.y+b.height/2]})()")
        x0, y0 = r
        # left: back two sentences, paused, highlight on the target, release resumes there
        for k in range(100):
            await asyncio.sleep(0.1)
            cur = await c.ev("__played.slice(-1)[0]||''")
            if cur in (S[3], S[4]): break
        cur = await c.ev("__played.slice(-1)[0]||''")
        ci = S.index(cur)
        await c.ev("__played.length=0; true")
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": x0 + 60, "y": y0}])
        for i in range(1, 9):
            await asyncio.sleep(0.04)
            await c.call("Input.dispatchTouchEvent", type="touchMove", touchPoints=[{"x": x0 + 60 - 10 * i, "y": y0}])
        await asyncio.sleep(0.3)
        mid = await c.ev("[(document.getElementById('scrubBadge')||{}).textContent, (document.querySelector('mark.speaking')||{}).textContent, __fv.queue.audio.paused]")
        await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        await asyncio.sleep(2.5)
        got = await c.ev("__played.slice()")
        check("slide left: back 2, paused, highlight on the target; release plays from there", mid[0] == "back 2" and mid[1] == S[ci - 2] and mid[2] and got[:1] == [S[ci - 2]], [cur, mid, got[:3]])
        # vertical first: a scroll, no shuttle
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": x0, "y": y0}])
        for i in range(1, 6):
            await asyncio.sleep(0.03)
            await c.call("Input.dispatchTouchEvent", type="touchMove", touchPoints=[{"x": x0 + 4 * i, "y": y0 + 15 * i}])
        b = await c.ev("(document.getElementById('scrubBadge')||{hidden:true}).hidden")
        await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        check("vertical first is a scroll (no shuttle)", b, b)
        errs = [e["params"]["exceptionDetails"].get("exception", {}).get("description") for e in c.events if e["method"] == "Runtime.exceptionThrown"]
        check("no page exceptions", not errs, errs[:2])
        print("ALL PASS" if ok else "SOME FAILED", flush=True)
asyncio.run(main())
