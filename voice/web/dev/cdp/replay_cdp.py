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
        S = ["The build passed on the second try.", "Two tests were flaky and I reran them.", "Should I open an issue for the flaky ones?"]
        # His question first: the reply below is its own turn, whatever the mock session's
        # history ends with ("say that again" reads the last reply across its messages).
        await c.ev("__fv.addMessage('user', 'How did the build go?'); true")
        await reply("r1", S)
        await quiet()
        has_btn = await c.ev("!!document.querySelector('#transcript .msg.assistant[data-turn-id=r1] .replay-btn')")
        check("each reply has a replay button", has_btn, has_btn)
        # 1) replay button reads the whole message, with the sentence highlighted
        n0 = len(tts())
        r = await c.ev("(()=>{const b=document.querySelector('#transcript .msg.assistant[data-turn-id=r1] .replay-btn'); b.scrollIntoView({block:'center'}); const q=b.getBoundingClientRect(); return [q.x+q.width/2,q.y+q.height/2]})()")
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": r[0], "y": r[1]}])
        await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        lit = None
        for k in range(40):
            await asyncio.sleep(0.1)
            lit = await c.ev("(document.querySelector('#transcript mark.speaking')||{}).textContent || null")
            if lit: break
        await quiet()
        check("replay icon reads the whole message, sentence highlighted", tts()[n0:] == S and lit in S, [tts()[n0:], lit])
        await asyncio.sleep(0.8)
        heard = sorted(set(sum([x.get("heard") or [] for x in receipts() if x.get("turn_id") == "r1"], [])))
        check("replayed sentences update receipts as heard", heard == [0, 1, 2], heard)
        # 2) tap stops it
        n0 = len(tts())
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": r[0], "y": r[1]}])
        await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        await asyncio.sleep(0.3)
        rect = await c.ev("(()=>{const m=document.querySelector('#transcript .msg.assistant[data-turn-id=r1]'); m.scrollIntoView({block:'center'}); const b=m.getBoundingClientRect(); return [b.x+20,b.y+12]})()")
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": rect[0], "y": rect[1]}])
        await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        # Since taptoggle.js (Casey, 2026-11-11) a quick tap on the text pauses what is speaking.
        for k in range(40):
            await asyncio.sleep(0.1)
            if await c.ev("__fv.tpFacts().paused"): break
        check("a tap on the text pauses a replay", await c.ev("__fv.tpFacts().paused"), await c.ev("JSON.stringify(__fv.tpFacts())"))
        await c.ev("document.querySelector('#transport .tp-stop').click(); true")
        await quiet()
        # 3) long-press on a word, drag to another word, release: read from there
        def word_pt(word):
            return f"""(()=>{{const m=document.querySelector('#transcript .msg.assistant[data-turn-id=r1]'); const box=m.querySelector('.mtext')||m;
                const w=document.createTreeWalker(box, NodeFilter.SHOW_TEXT); for(let n=w.nextNode();n;n=w.nextNode()){{const i=n.textContent.indexOf({json.dumps(word)});
                if(i>=0){{const r=document.createRange(); r.setStart(n,i+1); r.setEnd(n,i+2); const q=r.getBoundingClientRect(); return [q.x+q.width/2, q.y+q.height/2];}}}} return null}})()"""
        p1 = await c.ev(word_pt("flaky"))
        n0 = len(tts())
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": p1[0], "y": p1[1]}])
        await asyncio.sleep(0.6)
        caret = await c.ev("(()=>{const c=document.getElementById('readCaret'); return c && !c.hidden ? [Math.round(parseFloat(c.style.left)), Math.round(parseFloat(c.style.top))] : null})()")
        p2 = await c.ev(word_pt("reran"))
        for i in range(1, 5):
            await c.call("Input.dispatchTouchEvent", type="touchMove", touchPoints=[{"x": p1[0] + (p2[0] - p1[0]) * i / 4, "y": p1[1] + (p2[1] - p1[1]) * i / 4}])
            await asyncio.sleep(0.05)
        caret2 = await c.ev("(()=>{const c=document.getElementById('readCaret'); return c && !c.hidden ? [Math.round(parseFloat(c.style.left)), Math.round(parseFloat(c.style.top))] : null})()")
        sel = await c.ev("String(getSelection())")
        await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        await asyncio.sleep(0.4); await quiet()
        got = tts()[n0:]
        check("long-press shows a caret that follows the drag (snapped to words), no text selection", caret and caret2 and caret != caret2 and sel == "", [caret, caret2, sel])
        check("release reads from the chosen word to the end", got == ["reran them.", S[2]], got)
        # 4) voice commands
        n0 = len(tts())
        await c.ev("(()=>{const i=document.getElementById('typeInput'); i.value='Hey Command, repeat the last sentence'; document.getElementById('typeForm').requestSubmit(); return true})()")
        await asyncio.sleep(0.5); await quiet()
        check("'repeat the last sentence' reads only the final sentence", tts()[n0:] == [S[2]], tts()[n0:])
        await reply("r2", ["Second part of the answer."])  # a later message of the same turn (no user message between)
        await quiet()
        n0 = len(tts())
        await c.ev("(()=>{const i=document.getElementById('typeInput'); i.value='Hey Command, say that again'; document.getElementById('typeForm').requestSubmit(); return true})()")
        await asyncio.sleep(0.5); await quiet()
        check("'say that again' replays the last reply from the start, across its messages", tts()[n0:] == S + ["Second part of the answer."], tts()[n0:])
        sends = [e for e in c.events if e["method"] == "Network.requestWillBeSent" and e["params"]["request"]["url"].endswith("/send")]
        check("commands not sent to the session", len(sends) == 0, len(sends))
        errs = [e["params"]["exceptionDetails"].get("exception", {}).get("description") for e in c.events if e["method"] == "Runtime.exceptionThrown"]
        check("no page exceptions", not errs, errs[:2])
        print("ALL PASS" if ok else "SOME FAILED", flush=True)
asyncio.run(main())
