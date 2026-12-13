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
        await c.ev("""(()=>{ window.__sttText='hello there from hands free'; const of=window.fetch; window.fetch=(u,o)=>{ if(String(u).includes('api/stt') && window.__sttText) return Promise.resolve(new Response(JSON.stringify({text: window.__sttText}),{headers:{'content-type':'application/json'}})); return of(u,o)}; __fv.state.stream.notifySend=()=>{}; return true})()""")
        await c.ev("__fv.enterHandsFree('test').then(()=>true,()=>true)")  # hands-free only on purpose since 2026-11-11 (a tap no longer enters it)
        for _ in range(60):  # its "Hands-free on." is spoken first
            if not await c.ev("__fv.queue.isActive"): break
            await asyncio.sleep(0.25)
        # The real detector runs on Chrome's fake microphone, whose beeps start and misfire
        # segments of their own inside the check's utterance (held_cdp, 2026-11-11). Mute it;
        # the check drives the detector's callbacks itself, unmuted just for that call.
        await c.ev("window.__fvNoVad = true; true")
        async def vad(call): await c.ev(f"(()=>{{ window.__fvNoVad=false; try {{ {call} }} finally {{ window.__fvNoVad=true }} return true }})()")
        await c.ev("__fv.state.talkMuted=false; true")
        async def ev(o): await c.ev("__fv.state.stream.onEvent(%s); true" % json.dumps(o))
        def played(): return [e for e in c.events if e["method"] == "Runtime.consoleAPICalled"]
        await c.ev("window.__played=[]; const _op=__fv.queue.onPlay; __fv.queue.onPlay=(it)=>{__played.push(it&&it.text); return _op(it)}; true")
        async def reply(tid, sents):
            await ev({"type": "turn_start", "turn_id": tid})
            for i, s in enumerate(sents):
                await ev({"type": "delta", "turn_id": tid, "text": (" " if i else "") + s})
                await ev({"type": "sentence", "turn_id": tid, "index": i, "text": s})
        async def wait_playing(text, s=15):
            for k in range(s * 10):
                await asyncio.sleep(0.1)
                if (await c.ev("__played.slice(-1)[0] || ''")) == text: return True
        async def idle():
            n = 0
            while n < 8:
                await asyncio.sleep(0.25); n = 0 if await c.ev("__fv.queue.isActive") else n + 1
        pcm = "new Float32Array(16000*1.5).map(()=>Math.random()*0.02-0.01)"
        async def barge_then(text, stats):
            # The barge gate (bargegate.js, its own tests) needs voice-like frames; the check's
            # speech has none, so it passes the gate itself: this check is about the resume.
            await c.ev("__sttText=%s; true" % json.dumps(text)); await vad("__fv.vad.cb.onSpeechStart(); __fv.vad.cb.onSpeechRealStart(); __fv.bargeIn()")
            await asyncio.sleep(0.4)
            paused = not await c.ev("__fv.queue.isActive")
            await vad("__fv.vad.cb.onSpeechEnd(%s, %s)" % (pcm, json.dumps(stats)))
            return paused
        S = ["First sentence of the long reply.", "Second sentence is the one we cut.", "Third sentence follows.", "Fourth and last."]
        # 1) noise barge: resumes from the cut sentence
        await reply("r1", S[:3])
        await wait_playing(S[1])
        await c.ev("__played.length=0; true")
        paused = await barge_then("Music something", {"speechMs": 450, "meanProb": 0.7, "frames": 40})
        await ev({"type": "delta", "turn_id": "r1", "text": " " + S[3]}); await ev({"type": "sentence", "turn_id": "r1", "index": 3, "text": S[3]})
        await ev({"type": "turn_end", "turn_id": "r1", "text": " ".join(S)})
        await asyncio.sleep(1.5); await idle()
        got = await c.ev("__played.slice()")
        check("noise talked over a reply: paused, then resumed from the cut sentence", paused and got == S[1:], [paused, got])
        # 2) empty transcript: resumes too
        await reply("r2", ["Alpha sentence here.", "Beta sentence here.", "Gamma sentence here."])
        await wait_playing("Beta sentence here.")
        await c.ev("__played.length=0; true")
        await barge_then(" ", {"speechMs": 900, "meanProb": 0.9, "frames": 50})
        await ev({"type": "turn_end", "turn_id": "r2", "text": "Alpha sentence here. Beta sentence here. Gamma sentence here."})
        await asyncio.sleep(1.5); await idle()
        got = await c.ev("__played.slice()")
        check("empty transcript: resumes", got == ["Beta sentence here.", "Gamma sentence here."], got)
        # 3) a real utterance: stops for good
        await reply("r3", ["One more reply starts.", "It would go on.", "And on."])
        await wait_playing("It would go on.")
        await c.ev("__played.length=0; true")
        await barge_then("Okay stop there, I have a different question about the build.", {"speechMs": 2400, "meanProb": 0.95, "frames": 90})
        await ev({"type": "turn_end", "turn_id": "r3", "text": "One more reply starts. It would go on. And on."})
        await asyncio.sleep(2.5)
        got = await c.ev("__played.slice()")
        sends = [e for e in c.events if e["method"] == "Network.requestWillBeSent" and e["params"]["request"]["url"].endswith("/send")]
        check("a real sent utterance stops the reply for good", "It would go on." not in got and "And on." not in got and sends, [got, len(sends)])
        # 4) Cancel button during the utterance: resumes
        await reply("r4", ["Delta one.", "Delta two is cut.", "Delta three."])
        await wait_playing("Delta two is cut.")
        await c.ev("__played.length=0; __sttText='whatever'; true"); await vad("__fv.vad.cb.onSpeechStart(); __fv.vad.cb.onSpeechRealStart(); __fv.bargeIn()")
        await asyncio.sleep(0.4)
        await c.ev("document.getElementById('cancelBtn').click(); true")
        await ev({"type": "turn_end", "turn_id": "r4", "text": "Delta one. Delta two is cut. Delta three."})
        await asyncio.sleep(2.5); await idle()
        got = await c.ev("__played.slice()")
        check("cancelled utterance: resumes", got == ["Delta two is cut.", "Delta three."], got)
        errs = [e["params"]["exceptionDetails"].get("exception", {}).get("description") for e in c.events if e["method"] == "Runtime.exceptionThrown"]
        check("no page exceptions", not errs, errs[:2])
        print("ALL PASS" if ok else "SOME FAILED", flush=True)
asyncio.run(main())
