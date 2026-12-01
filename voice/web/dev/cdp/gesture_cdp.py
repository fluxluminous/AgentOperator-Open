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
        async def hold(ms, dy=0, mid=None, during=None):
            await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": x, "y": y}])
            got = None
            steps = 6
            for i in range(steps):
                await asyncio.sleep(ms / 1000 / steps)
                if dy: await c.call("Input.dispatchTouchEvent", type="touchMove", touchPoints=[{"x": x, "y": y + dy * (i + 1) / steps}])
                if mid is not None and i == mid: got = await c.ev(during)
            await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
            await asyncio.sleep(1.2)
            return got
        LBL = "[document.getElementById('micLabel').textContent, document.getElementById('micSub').textContent, document.getElementById('micBtn').dataset.gesture, document.getElementById('typeForm').classList.contains('drop-target'), !document.getElementById('cancelBtn').hidden]"
        # 1) plain hold, with partial transcript during a long hold, hint on first holds
        s0, n0 = len(reqs('/send')), len(reqs('/api/stt'))
        mid = await hold(6000, mid=4, during=LBL + ".concat([document.getElementById('partialLine')?.textContent || null])")
        lines = await c.ev("[...document.querySelectorAll('#transcript .msg.user')].map(e=>e.className+':'+e.textContent).slice(-2)")
        check("hold shows Holding + swipe hint + Cancel button", mid[0] == "Holding" and "Down: text" in mid[1] and mid[4], mid[:5])  # the hint since bf70424
        check("live partial transcript shown while holding", mid[5], mid[5])
        check("partial replaced by the final transcript on release", not any("partial" in l for l in lines) and len(reqs('/api/stt')) - n0 >= 2, lines)
        # 2) swipe up cancels
        s0, n0 = len(reqs('/send')), len(reqs('/api/stt'))
        mid = await hold(900, dy=-90, mid=5, during=LBL)
        last = await c.ev("document.getElementById('statusFlash').textContent")  # momentary, never a transcript line
        check("swipe up: red 'Release to cancel', nothing sent, cancel sound", mid[0] == "Release to cancel" and mid[2] == "cancel" and len(reqs('/send')) == s0 and len(reqs('/api/stt')) == n0 and (await c.ev("__chimes.slice(-1)[0]")) == "cancel" and "Cancelled" in last, [mid[:3], last])
        # 3) swipe down puts the words into the text field
        await c.ev("window.__sttText='Ask AtlasBot about the overdue list'; document.getElementById('typeInput').value=''; true")
        s0 = len(reqs('/send'))
        mid = await hold(900, dy=+90, mid=5, during=LBL)
        f = await c.ev("[document.getElementById('typeInput').value, document.activeElement && document.activeElement.id, document.getElementById('typeForm').classList.contains('drop-target')]")
        check("swipe down: field highlighted, text placed in field and focused, nothing sent", mid[0] == "Release for text" and mid[3] and f == ["Ask AtlasBot about the overdue list", "typeInput", False] and len(reqs('/send')) == s0, [mid[:4], f])
        # 4) spoken cancel phrase at the end drops the utterance
        await c.ev("window.__sttText='Tell TrailBot the quote is fine. Scratch that.'; true")
        s0 = len(reqs('/send')); await c.ev("__chimes.length=0; true")
        await hold(900)
        last = await c.ev("document.getElementById('statusFlash').textContent")  # momentary, never a transcript line
        # (the release's own stop cue, listen_stop, sounds first since e7f4a79)
        check("'scratch that' at the end: dropped, cancel sound, not sent", len(reqs('/send')) == s0 and "Cancelled" in last and [x for x in (await c.ev("__chimes")) if x != "listen_stop"] == ["cancel"], [last, len(reqs('/send')) - s0, await c.ev("__chimes")])
        # 5) Cancel button during a hold
        await c.ev("window.__sttText='this should never be sent'; true")
        s0 = len(reqs('/send'))
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": x, "y": y}])
        await asyncio.sleep(0.6)
        vis = await c.ev("!document.getElementById('cancelBtn').classList.contains('show')")  # a hold has its swipe hints in the mic button, no bar
        await c.ev("document.getElementById('cancelBtn').click(); true")
        await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        await asyncio.sleep(1.2)
        msgs = await c.ev("[...document.querySelectorAll('#transcript .msg.user')].map(e=>e.textContent).join('|')")
        check("Cancel button during a hold drops it", vis and len(reqs('/send')) == s0 and "never be sent" not in msgs and await c.ev("!document.getElementById('cancelBtn').classList.contains('show')"), vis)
        # 6) without a swipe it still sends
        await c.ev("window.__sttText='What is on the bake list'; true")
        s0 = len(reqs('/send'))
        await hold(900, dy=20)
        check("small movement, release: sends as before", len(reqs('/send')) == s0 + 1, len(reqs('/send')) - s0)
        geo = await c.ev("[document.documentElement.scrollWidth, innerWidth]")
        check("no horizontal scroll at 390 px", geo[0] <= geo[1], geo)
        errs = [e["params"]["exceptionDetails"].get("exception", {}).get("description") for e in c.events if e["method"] == "Runtime.exceptionThrown"]
        check("no page exceptions", not errs, errs[:2])
        print("ALL PASS" if ok else "SOME FAILED", flush=True)
asyncio.run(main())
