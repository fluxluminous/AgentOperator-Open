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
    SCR = "/private/tmp/claude-501/-Users-redmac--agentoperator-operator/0c38e754-0000-ccc4-f29e-c60029dee120/scratchpad"
    tab = httpx.put("http://127.0.0.1:%s/json/new?about:blank" % __import__("os").environ.get("CDP_PORT", "9333")).json()
    async with websockets.connect(tab["webSocketDebuggerUrl"], max_size=None) as ws:
        c = CDP(ws); asyncio.create_task(c.reader())
        await c.call("Network.enable"); await c.call("Network.setCacheDisabled", cacheDisabled=True); await c.call("Page.enable"); await c.call("Runtime.enable")
        await c.call("Emulation.setDeviceMetricsOverride", width=390, height=844, deviceScaleFactor=3, mobile=True)
        await c.call("Page.navigate", url=URL); await asyncio.sleep(3)
        ok = True
        def check(name, cond, info=""):
            nonlocal ok; ok &= bool(cond); print(("PASS " if cond else "FAIL ") + name, "::", info, flush=True)
        def tts(): return [json.loads(e["params"]["request"].get("postData") or "{}").get("text") for e in c.events
                           if e["method"] == "Network.requestWillBeSent" and e["params"]["request"]["url"].endswith("/api/tts")]
        await c.ev("localStorage.clear(); true"); await c.call("Page.reload"); await asyncio.sleep(3)
        await c.ev("(()=>{const b=[...document.querySelectorAll('#sessionList button.session')].find(b=>b.getAttribute('aria-disabled')==='false'); b && b.click(); return !!b})()"); await asyncio.sleep(2)
        # three unheard replies in the receipts; he touched the app just now, talk-back on
        await c.ev("""(()=>{ const now=Date.now()/1000; const mk=(id,ago,t)=>({turn_id:id,sentences:1,texts:[t],heard:0,muted:false,ended:true,ts:now-ago});
          const rec=[mk('u3',10,'Third unheard.'),mk('u1',300,'First unheard.'),mk('u2',100,'Second unheard.')];
          const f=window.fetch; window.fetch=(u,x)=>String(u).endsWith('/receipts')&&(!x||!x.method||x.method==='GET')?Promise.resolve(new Response(JSON.stringify(rec),{headers:{'content-type':'application/json'}})):f(u,x);
          document.querySelectorAll('#transcript .msg').forEach(m=>m.remove()); localStorage.setItem('fleetvoice.lastTouchAt', String(Date.now())); __fv.state.talkMuted=false; __fv.state.voiceOff=false; __fv.state.quiet=false; return true})()""")
        n0 = len(tts())
        await c.ev("__fv.checkUnheard('test'); true")
        for _ in range(60):
            await asyncio.sleep(0.5)
            if len(tts()) - n0 >= 4 and not await c.ev("__fv.queue.isActive"): break
        got = tts()[n0:]
        # Casey, 2026-11-11: nothing of his since these replies, so none is [the owner's words, omitted]: no preface.
        check("unheard autoplay chains all 3 in order with no preface, no tap", got == ["First unheard.", "Second unheard.", "Third unheard."], got)
        def ttsv(): return [json.loads(e["params"]["request"].get("postData") or "{}") for e in c.events
                            if e["method"] == "Network.requestWillBeSent" and e["params"]["request"]["url"].endswith("/api/tts")]
        # A run (long press on play) over an earlier unheard reply, his message, and the reply to it.
        async def run_case(bubbles):
            await c.ev("""(()=>{ const sid=__fv.state.activeId; __fv.state.voiceBy[sid]={voice:'am_preface',speed:1.1};
              const t=document.getElementById('transcript'); t.querySelectorAll('.msg').forEach(m=>m.remove()); const now=Date.now(); const out=[];
              for (const [role,text,ago] of %s) { const el=document.createElement('div'); el.className='msg '+role+(role==='assistant'?' unplayed':'');
                el.textContent=text; if(role==='assistant') el.dataset.ts=String(now-ago*1000); else __fv.readStore._load(sid).sent = now-ago*1000; t.appendChild(el); out.push(el); }
              window.__runFirst=out.find(e=>e.classList.contains('assistant')); return true})()""" % json.dumps(bubbles))
            n = len(ttsv())
            await c.ev("__fv.playRunFrom(window.__runFirst); true")
            for _ in range(40):
                await asyncio.sleep(0.5)
                if len(ttsv()) > n and not await c.ev("__fv.queue.isActive"): break
            return ttsv()[n:]
        got = await run_case([["assistant", "Older answer.", 300], ["user", "newest question", 100], ["assistant", "Newest answer.", 50]])
        check("run: From earlier, earlier reply, To your latest, reply (one clip each)", [g["text"] for g in got] == ["From earlier: Older answer.", "To your latest: Newest answer."], got)
        check("run: the prefaces are in the session's own voice", got and all(g.get("voice") == "am_preface" for g in got), got)
        check("run: no preface shown in the transcript", not await c.ev("[...document.querySelectorAll('#transcript .msg')].some(m=>/From earlier|To your latest/.test(m.textContent))"), "")
        got = await run_case([["user", "newest question", 100], ["assistant", "Only the newest answer.", 50]])
        check("run: only the reply to his latest: no preface", [g["text"] for g in got] == ["Only the newest answer."], got)
        got = await run_case([["user", "older question", 900], ["assistant", "Answer one.", 300], ["assistant", "Answer two.", 200]])
        check("run: two replies and nothing of his since: no preface", [g["text"] for g in got] == ["Answer one.", "Answer two."], got)
        print("ALL PASS" if ok else "SOME FAILED")
asyncio.run(main())
