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
        await c.ev("__fv.enterHandsFree('test').then(() => true)"); await asyncio.sleep(3)  # hands-free on (fake mic); a tap never enters it since 2026-11-11
        for _ in range(60):  # its "Hands-free on." is spoken first
            if not await c.ev("__fv.queue.isActive"): break
            await asyncio.sleep(0.25)
        # The real detector runs on Chrome's fake microphone, whose beeps start and misfire
        # segments of their own: one landing in a case below ends (or opens) the utterance the
        # check is driving, so a reply is released early or held late (2026-11-11 bisect: the
        # flake was in every commit, from before the delivery work). Mute it; the check drives
        # the detector's callbacks itself, unmuted just for that call.
        await c.ev("window.__fvNoVad = true; true")
        async def vad(call): await c.ev(f"(()=>{{ window.__fvNoVad=false; try {{ {call} }} finally {{ window.__fvNoVad=true }} return true }})()")
        async def turn_done(max_s=20):  # the mock answers every send: wait for that reply to finish
            for k in range(int(max_s * 4)):
                await asyncio.sleep(0.25)
                if not await c.ev("__fv.state.awaitingReply || !!__fv.state.currentTurn || __fv.queue.isActive"): return
        def tts(): return [json.loads(e["params"]["request"].get("postData") or "{}").get("text") for e in c.events
                           if e["method"] == "Network.requestWillBeSent" and e["params"]["request"]["url"].endswith("/api/tts")]
        def receipts(): return [json.loads(e["params"]["request"].get("postData") or "{}") for e in c.events
                                if e["method"] == "Network.requestWillBeSent" and e["params"]["request"]["url"].endswith("/receipts")]
        async def reply(tid, sents):
            await c.ev(f"""(()=>{{const s=__fv.state.stream; s.onEvent({{type:'turn_start',turn_id:'{tid}'}});
              {json.dumps(sents)}.forEach((t,i)=>{{ s.onEvent({{type:'delta',turn_id:'{tid}',text:t+' '}}); s.onEvent({{type:'sentence',turn_id:'{tid}',index:i,text:t}}); }});
              s.onEvent({{type:'turn_end',turn_id:'{tid}',text:{json.dumps(' '.join(sents))}}}); return true}})()""")
        async def wait_quiet(max_s=20):
            for k in range(int(max_s * 4)):
                await asyncio.sleep(0.25)
                if not await c.ev("__fv.queue.isActive"): return
        # 1) a reply lands while Casey is mid-utterance (hands-free)
        await c.ev("window.__sttText='ok thanks, next question'; true"); await vad("__fv.vad.cb.onSpeechStart()")
        n0 = len(tts())
        await reply("h1", ["The build passed.", "Two tests were flaky."])
        await asyncio.sleep(1.5)
        shown = await c.ev("[...document.querySelectorAll('#transcript .msg.assistant')].map(e=>e.textContent).join('|')")
        check("reply during dictation: shown at once, not spoken", len(tts()) == n0 and "The build passed." in shown, [len(tts()) - n0])
        n1 = len(tts())
        await vad("__fv.vad.cb.onSpeechEnd(new Float32Array(16000))")  # utterance ends -> sent
        await asyncio.sleep(1.0)
        await turn_done()
        played = tts()[n1:]
        # Casey, 2026-11-12 12:42: a reply that came while he was recording was never said (the
        # caught-up marker, 8b61f68, skipped it once his send moved past it). Held while he talks,
        # then said after his message, led by "From earlier:", each sentence once, before the
        # reply to his message (that one "To your latest:" if it starts while they play).
        check("after the utterance is sent: 'From earlier:' then the held reply, in order", played[:2] == ["From earlier: The build passed.", "Two tests were flaky."], played)
        check("the held reply is said exactly once", sum(1 for p in played if p.endswith("The build passed.")) == 1 and played.count("Two tests were flaky.") == 1, played)
        check("then the reply to his message", played[2:3] in (["To your latest: Sure, I can help with that."], ["Sure, I can help with that."]) and len(played) >= 3, played)
        await asyncio.sleep(1.2)
        rec = [r for r in receipts() if r.get("turn_id") == "h1"]
        heard = sorted(set(sum((r.get("heard") or [] for r in rec), [])))
        check("held sentences reported heard once played", heard == [0, 1], rec)
        # 2) two replies held, then the utterance is cancelled: one lead-in, both replies in order
        await wait_quiet()
        n0 = len(tts())
        await vad("__fv.vad.cb.onSpeechStart()")
        await reply("h2", ["First reply."])
        await reply("h3", ["Second reply.", "With two sentences."])
        await asyncio.sleep(0.8)
        held_n = await c.ev("__fv.state.held.length")
        await c.ev("document.getElementById('cancelBtn').click(); true")
        await asyncio.sleep(0.5); await wait_quiet()
        played = tts()[n0:]
        check("two held replies after Cancel: both in order, no preface (nothing of his since)", held_n == 3 and played == ["First reply.", "Second reply.", "With two sentences."], played)
        # 3) during a hold, then swipe down to the text field
        await wait_quiet()
        n0 = len(tts())
        await c.ev("window.__sttText='draft this for later'; true")
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": x, "y": y}])
        await asyncio.sleep(0.5)
        await reply("h4", ["Held during a hold."])
        await asyncio.sleep(0.5)
        during = len(tts()) - n0
        for i in range(4):
            await c.call("Input.dispatchTouchEvent", type="touchMove", touchPoints=[{"x": x, "y": y + 25 * (i + 1)}])
            await asyncio.sleep(0.05)
        await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        await asyncio.sleep(1.5); await wait_quiet()
        played = tts()[n0:]
        fv = await c.ev("document.getElementById('typeInput').value")
        check("reply during a hold plays after the swipe-to-text", during == 0 and played == ["Held during a hold."] and fv == "draft this for later", [during, played, fv])
        # 4) normal reply when not talking still plays straight away, no lead-in
        await wait_quiet(); n0 = len(tts())
        await reply("h5", ["Plain reply."])
        await asyncio.sleep(1.5)
        check("reply while not talking plays at once without a lead-in", tts()[n0:n0 + 1] == ["Plain reply."], tts()[n0:])
        errs = [e["params"]["exceptionDetails"].get("exception", {}).get("description") for e in c.events if e["method"] == "Runtime.exceptionThrown"]
        check("no page exceptions", not errs, errs[:2])
        print("ALL PASS" if ok else "SOME FAILED", flush=True)
asyncio.run(main())
