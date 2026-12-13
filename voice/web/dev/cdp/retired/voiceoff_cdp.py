# RETIRED 2026-11-12 (checks-tell-truth): tests "slide left on the mic for voice off" (b8a7749).
# Since bf70424 Mic off is a tap (three states) and since 0d8d01c sideways sends "confirm only".
# Covered now by web/tests/micbutton.check.mjs (Mic off, survives a reload, asks for no mic,
# "voice off" by command). Kept for reference; run.sh does not run it.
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
        async def hold(ms, dy=0, mid=None, during=None, dx=0, steps=6):
            await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": x, "y": y}])
            got = None
            for i in range(steps):
                await asyncio.sleep(ms / 1000 / steps)
                if dy or dx: await c.call("Input.dispatchTouchEvent", type="touchMove", touchPoints=[{"x": x + dx * (i + 1) / steps, "y": y + dy * (i + 1) / steps}])
                if mid is not None and i == mid: got = await c.ev(during)
            await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
            await asyncio.sleep(1.2)
            return got
        LBL = "[document.getElementById('micLabel').textContent, document.getElementById('micSub').textContent, document.getElementById('micBtn').dataset.gesture, document.getElementById('typeForm').classList.contains('drop-target'), !document.getElementById('cancelBtn').hidden]"
        def tts(): return [json.loads(e["params"]["request"].get("postData") or "{}").get("text") for e in c.events
                           if e["method"] == "Network.requestWillBeSent" and e["params"]["request"]["url"].endswith("/api/tts")]
        await c.ev("__fv.state.talkMuted=false; __fv.state.stream.notifySend=()=>{}; true")
        async def ev(o): await c.ev("__fv.state.stream.onEvent(%s); true" % json.dumps(o))
        S = "[document.getElementById('micLabel').textContent, document.getElementById('micSub').textContent, document.body.classList.contains('voice-off'), !!__fv.vad.running, (__fv.vad.stream? __fv.vad.stream.getAudioTracks().map(t=>t.readyState).join(','):'none'), document.getElementById('micBtn').dataset.sliding]"
        warm0 = await c.ev(S)
        # 1) slide left during a press: track + label, release -> voice off, mic fully released
        s0 = len(reqs('/send'))
        mid = await hold(1000, dx=-140, mid=5, during=S + ".concat([getComputedStyle(document.getElementById('micBtn')).getPropertyValue('--slide')])", steps=7)
        await asyncio.sleep(1)
        off = await c.ev(S)
        check("slide left shows the track and 'Release for voice off'", mid[0] == "Release for voice off" and mid[5] == "true", mid)
        check("released: voice off, grey button, mic fully released, nothing sent", off[2] and off[0] == "Voice off" and not off[3] and off[4] in ("none", "ended") and len(reqs('/send')) == s0, [off, warm0[3:5]])
        lay = await c.ev("(()=>{const m=document.getElementById('micBtn').getBoundingClientRect(); const r=document.querySelector('.mic-row').getBoundingClientRect(); const t=document.getElementById('muteBtn'); return [Math.round(m.width), Math.round(r.width), getComputedStyle(t).display]})()")
        check("voice off takes the whole row (talk-back button hidden)", lay[2] == "none" and lay[0] >= lay[1] - 2, lay)
        # 2) a reply while off: not spoken, no sounds
        n0 = len(tts())
        await c.ev("__chimes.length=0; true")
        await ev({"type": "turn_start", "turn_id": "v1"}); await ev({"type": "delta", "turn_id": "v1", "text": "Reply while off."}); await ev({"type": "sentence", "turn_id": "v1", "index": 0, "text": "Reply while off."}); await ev({"type": "turn_end", "turn_id": "v1", "text": "Reply while off."})
        await asyncio.sleep(1.5)
        check("while off: nothing spoken, no sounds", tts()[n0:] == [] and (await c.ev("__chimes.length")) == 0, [tts()[n0:], await c.ev("__chimes.slice()")])
        # 3) persists across a reload, no mic opened
        await c.call("Page.reload"); await asyncio.sleep(4)
        await c.ev("(()=>{const b=[...document.querySelectorAll('#sessionList button.session')].find(b=>b.getAttribute('aria-disabled')==='false'); b && b.click(); return true})()")
        await asyncio.sleep(2)
        r = await c.ev(S)
        check("after a reload: still off, mic not opened", r[2] and r[0] == "Voice off" and not r[3], r)
        r2 = await c.ev("(()=>{const b=document.getElementById('micBtn').getBoundingClientRect();return [b.x+b.width/2,b.y+b.height/2]})()")
        x2, y2 = r2
        # 4) tap: voice on, idle (not listening), warm mic back
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": x2, "y": y2}])
        await asyncio.sleep(0.08)
        await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        await asyncio.sleep(3)
        on = await c.ev(S + ".concat([__fv.state.micOn])")
        lay2 = await c.ev("getComputedStyle(document.getElementById('muteBtn')).display")
        check("voice on: the talk-back button is back", lay2 != "none", lay2)
        check("tap: voice on, back to the idle mic (not listening)", not on[2] and not on[6] and on[0] != "Voice off", on)
        sp = [t for t in tts() if "Reply while off." in t or "From earlier" in t]
        check("the reply held while off is spoken, no preface (nothing of his since)", sp[-1:] == ["Reply while off."] and not any("From earlier" in t for t in sp), sp)
        # 5) voice command
        await c.ev("(()=>{const i=document.getElementById('typeInput'); i.value='voice off'; document.getElementById('typeForm').requestSubmit(); return true})()")
        await asyncio.sleep(1.5)
        vc = await c.ev(S)
        check("'voice off' by command", vc[2] and vc[0] == "Voice off", vc)
        errs = [e["params"]["exceptionDetails"].get("exception", {}).get("description") for e in c.events if e["method"] == "Runtime.exceptionThrown"]
        check("no page exceptions", not errs, errs[:2])
        print("ALL PASS" if ok else "SOME FAILED", flush=True)
asyncio.run(main())
