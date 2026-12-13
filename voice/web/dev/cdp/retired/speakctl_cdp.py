# RETIRED 2026-11-12 (checks-tell-truth): tests #speakCtl (stop/next beside the speaking bubble),
# removed for the one transport bar (7925ec3; transport.check.mjs asserts it is gone). Covered
# now by web/tests/transport.check.mjs. Kept for reference; run.sh does not run it.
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
        S = ["First reply sentence one.", "First reply sentence two.", "First reply sentence three.", "First reply sentence four."]
        T = ["Second reply here.", "Second reply ends."]
        await reply("a1", S)
        for k in range(100):
            await asyncio.sleep(0.1)
            if (await c.ev("__played.slice(-1)[0]||''")) == S[0]: break
        await reply("a2", T)
        await asyncio.sleep(0.3)
        CTL = "(()=>{const c=document.getElementById('speakCtl'); if(!c || c.hidden) return null; const r=c.getBoundingClientRect(); const box=document.getElementById('transcript').getBoundingClientRect(); const near=[...document.querySelectorAll('#transcript .msg.assistant')].find(b=>{const q=b.getBoundingClientRect(); return Math.abs((q.top+q.height/2)-(r.top+r.height/2))<4 || (q.top<box.top+8 && r.top<=box.top+9) || (q.bottom>box.bottom-8 && r.bottom>=box.bottom-9)}); return [near && near.dataset.turnId, c.querySelector('.sc-rate').textContent, !c.querySelector('.sc-next').disabled, __fv.queue.audio.playbackRate, Math.round(r.width), [...c.querySelectorAll('button')].filter(b=>1).every(b=>b.getBoundingClientRect().height>=44), r.left>=box.right-r.width-8, !c.closest('.msg')]})()"
        c1 = await c.ev(CTL)
        check("controls pinned outside the bubble at the right edge, beside the speaking reply, 44 px targets, next shown", c1 and c1[0] == "a1" and c1[1] == "1.0x" and c1[2] and c1[5] and c1[6] and c1[7], c1)
        await c.ev("document.getElementById('transcript').scrollTop = 0; true")
        await asyncio.sleep(0.3)
        cs = await c.ev("(()=>{const c=document.getElementById('speakCtl'); const r=c.getBoundingClientRect(); const box=document.getElementById('transcript').getBoundingClientRect(); return [!c.hidden, r.top>=box.top-1, r.bottom<=box.bottom+1]})()")
        check("scrolled away: still visible, docked inside the transcript area", all(cs), cs)
        await c.ev("const t=document.getElementById('transcript'); t.scrollTop=t.scrollHeight; true")
        await asyncio.sleep(0.3)
        await c.ev("document.querySelector('#speakCtl .sc-fast').click(); document.querySelector('#speakCtl .sc-fast').click(); true")
        await asyncio.sleep(0.2)
        c2 = await c.ev(CTL)
        check("faster twice: 1.5x shown and applied", c2[1] == "1.5x" and c2[3] == 1.5, c2)
        await c.ev("__played.length=0; document.querySelector('#speakCtl .sc-next').click(); true")
        for k in range(60):
            await asyncio.sleep(0.1)
            if (await c.ev("__played.slice(-1)[0]||''")) == T[0]: break
        got = await c.ev("__played.slice()")
        c3 = await c.ev(CTL)
        check("next: the rest of the first reply skipped, the second plays at the configured speed", got[:1] == [T[0]] and not any(x in got for x in S[2:]) and c3 and c3[1] == "1.0x" and c3[3] == 1 and not c3[2], [got, c3])
        for k in range(80):
            await asyncio.sleep(0.25)
            if not await c.ev("__fv.queue.isActive"): break
        await asyncio.sleep(0.5)
        check("controls gone when playback ends", (await c.ev(CTL)) is None, "")
        errs = [e["params"]["exceptionDetails"].get("exception", {}).get("description") for e in c.events if e["method"] == "Runtime.exceptionThrown"]
        check("no page exceptions", not errs, errs[:2])
        print("ALL PASS" if ok else "SOME FAILED", flush=True)
asyncio.run(main())
