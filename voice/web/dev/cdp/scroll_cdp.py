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
        pick = "(()=>{const b=[...document.querySelectorAll('#sessionList button.session')].find(b=>b.getAttribute('aria-disabled')==='false'); b && b.click(); return !!b})()"
        await c.ev("localStorage.clear(); true"); await c.call("Page.reload"); await asyncio.sleep(3)
        await c.ev(pick); await asyncio.sleep(2)
        await c.ev("__fv.state.talkMuted = false; true")
        sents = [f"Sentence number {i} of the long reply says a fair amount of words so that it wraps over a few lines." for i in range(1, 13)]
        await c.ev(f"""(()=>{{const s=__fv.state.stream, tid='long1'; s.onEvent({{type:'turn_start',turn_id:tid}});
          {json.dumps(sents)}.forEach((t,i)=>{{ s.onEvent({{type:'delta',turn_id:tid,text:(i?' ':'')+t}}); s.onEvent({{type:'sentence',turn_id:tid,index:i,text:t}}); }});
          s.onEvent({{type:'turn_end',turn_id:tid,text:{json.dumps(' '.join(sents))}}}); return true}})()""")
        # sample geometry every 200 ms while it plays
        JS = """(()=>{const t=document.getElementById('transcript'), b=t.getBoundingClientRect(), vv=window.visualViewport;
          const bot=Math.min(b.bottom, vv? vv.offsetTop+vv.height : b.bottom);
          const m=document.querySelector('#transcript mark.speaking'), msg=document.querySelector('#transcript .msg.assistant[data-turn-id=long1]');
          const r=m&&m.getBoundingClientRect(), mr=msg&&msg.getBoundingClientRect();
          return {st:t.scrollTop, max:t.scrollHeight-t.clientHeight, top:b.top, bot, mark: r?[r.top,r.bottom]:null, msg: mr?[mr.top,mr.bottom]:null, act:__fv.queue.isActive, txt: m? m.textContent.slice(9,20):null}})()"""
        samples = []
        started = False
        for k in range(400):
            await asyncio.sleep(0.2)
            s = await c.ev(JS)
            if s["act"]: started = True
            if started and not s["act"]: break
            if started: samples.append(s)
        check("playback ran", len(samples) > 20, len(samples))
        isbad = lambda s: s["mark"] and (s["mark"][0] < s["top"] - 1 or s["mark"][1] > s["bot"] + 1)
        run = worst = 0  # a smooth follow scroll takes under a second: more than 4 samples (0.8 s) in a row is a bug
        for s in samples:
            run = run + 1 if isbad(s) else 0; worst = max(worst, run)
        bad = [s for s in samples if isbad(s)]
        check("spoken sentence stays in view", worst <= 4, [(s["txt"], s["mark"], s["top"], s["bot"]) for s in bad[:3]])
        # the final sentence: scrolling never goes up while it is spoken
        last = [s for s in samples if s["txt"] and s["txt"].startswith("number 12")]
        ups = [(a["st"], b["st"]) for a, b in zip(last, last[1:]) if b["st"] < a["st"] - 2]
        check("no upward scroll during the last sentence", not ups, ups[:3])
        check("last sentence bottom visible while spoken", last and all(s["mark"][1] <= s["bot"] + 1 for s in last), last[-1:] )
        tailbad = [s for s in last[3:] if s["msg"] and s["msg"][1] > s["bot"] + 1]
        check("bubble bottom stays visible during the last sentence", not tailbad, [(s["msg"], s["bot"]) for s in tailbad[:2]])
        await asyncio.sleep(1.2)
        e = await c.ev(JS.replace("mark.speaking", "mark.speaking"))
        fin = await c.ev("""(()=>{const T=document.getElementById('transcript'), t=T.getBoundingClientRect(); const m=document.querySelector('#transcript .msg.assistant[data-turn-id=long1]').getBoundingClientRect();
          const ctl=document.querySelector('#transcript .msg.assistant[data-turn-id=long1] > .replay-btn'); const cr=ctl&&ctl.getBoundingClientRect();
          return {tb:t.bottom, mb:m.bottom, cb: cr?cr.bottom:null, st:T.scrollTop, max:T.scrollHeight-T.clientHeight}})()""")
        check("at playback end the bubble bottom is inside the transcript", fin["mb"] <= fin["tb"] + 1, fin)
        import base64
        shot = await c.call("Page.captureScreenshot", format="png")
        open(SCR + "/scroll_end_390.png", "wb").write(base64.b64decode(shot["data"]))
        print("ALL PASS" if ok else "SOME FAILED")
asyncio.run(main())
