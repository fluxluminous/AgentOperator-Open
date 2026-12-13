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
        await c.ev("__fv.enterHandsFree('test').then(()=>true,()=>true)")  # hands-free only on purpose since 2026-11-11 (a tap no longer enters it)
        for _ in range(60):  # its "Hands-free on." is spoken first
            if not await c.ev("__fv.queue.isActive"): break
            await asyncio.sleep(0.25)
        # The real detector runs on Chrome's fake microphone, whose beeps start and misfire
        # segments of their own inside the check's utterance (held_cdp, 2026-11-11). Mute it;
        # the check drives the detector's callbacks itself, unmuted just for that call.
        await c.ev("window.__fvNoVad = true; true")
        async def vad(call): await c.ev(f"(()=>{{ window.__fvNoVad=false; try {{ {call} }} finally {{ window.__fvNoVad=true }} return true }})()")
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
        async def net(offline):
            await c.call("Network.emulateNetworkConditions", offline=offline, latency=0, downloadThroughput=-1, uploadThroughput=-1)
        def resp(suffix): return [e for e in c.events if e["method"] == "Network.responseReceived" and e["params"]["response"]["url"].split("?")[0].endswith(suffix)]
        def sends(): return [e for e in c.events if e["method"] == "Network.requestWillBeSent" and e["params"]["request"]["url"].endswith("/send")]
        # 1) link drops mid-utterance
        await vad("__fv.vad.cb.onSpeechStart()")
        await net(True)
        await vad("__fv.vad.cb.onSpeechEnd(new Float32Array(16000*2).fill(0.05), {speechMs: 1500, meanProb: 0.95, frames: 60})")
        await asyncio.sleep(3)
        # The link banner under the header says it (W7, 2026-11-11; it was the header chip #netPill).
        st = await c.ev("[(()=>{const b=document.getElementById('linkBanner'); return !!b && !b.hidden && /^(Reconnecting|Can't reach the Mac\\. Retrying)$/.test(b.textContent)})(), document.querySelectorAll('.toast').length, __fv.state.utterancePipeline, document.getElementById('linkBanner').textContent]")
        s0 = len(sends())
        await net(False)
        for k in range(60):
            await asyncio.sleep(0.25)
            if len(resp('/send')) > 0: break
        await asyncio.sleep(1.5)
        st2 = await c.ev("[!document.getElementById('linkBanner').hidden, document.querySelectorAll('.toast').length]")
        ok_send = len([e for e in resp('/send') if e["params"]["response"]["status"] == 202])
        check("offline mid-utterance: kept and retried, the link banner says so, no error toast", st[0] and st[1] == 0 and st[2] >= 1, st)
        check("back online: transcribed and sent exactly once, banner gone", ok_send == 1 and not st2[0] and st2[1] == 0, [ok_send, st2])
        await wait_quiet()
        # 2) link drops mid-reply
        n0 = len(tts())
        await reply("r9", ["Sentence one of the reply.", "Sentence two arrives.", "Sentence three closes it."])
        for k in range(40):
            await asyncio.sleep(0.1)
            if await c.ev("__fv.queue.playing && __fv.queue.playing.text") == "Sentence one of the reply.": break
        await net(True)
        await asyncio.sleep(3)
        await net(False)
        await asyncio.sleep(1); await wait_quiet(30); await asyncio.sleep(3)
        print("STATE", await c.ev("[__fv.queue.isActive, __fv.queue.items.length, __fv.queue.playing && __fv.queue.playing.text]"))
        ok_tts = [json.loads(e["params"]["request"].get("postData") or "{}").get("text") for e in c.events if e["method"] == "Network.requestWillBeSent" and e["params"]["request"]["url"].endswith("/api/tts")][n0:]
        played_order = [t for t in ok_tts if t and t.startswith("Sentence")]
        heard = sorted(set(sum([x.get("heard") or [] for x in [json.loads(e["params"]["request"].get("postData") or "{}") for e in c.events if e["method"] == "Network.requestWillBeSent" and e["params"]["request"]["url"].endswith("/receipts")] if x.get("turn_id") == "r9"], [])))
        check("offline mid-reply: sentences retried and played in order after the link returns", heard == [0, 1, 2], [heard, played_order[-6:]])
        errs = [e["params"]["exceptionDetails"].get("exception", {}).get("description") for e in c.events if e["method"] == "Runtime.exceptionThrown"]
        check("no page exceptions", not errs, errs[:2])
        print("ALL PASS" if ok else "SOME FAILED", flush=True)
asyncio.run(main())
