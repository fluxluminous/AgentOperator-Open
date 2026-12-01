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
    SCR = __import__("os").environ.get("SHOTS", "")  # a folder for the screenshot (none by default)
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
        sid = await c.ev("__fv.state.activeId")
        await c.ev(f"localStorage.setItem('fleetvoice.read.{sid}', JSON.stringify({{baseline:0,keys:[]}})); true")
        await c.call("Page.reload"); await asyncio.sleep(3.5)
        await c.ev(pick); await asyncio.sleep(1.2)
        n = await c.ev("document.querySelectorAll('#transcript .msg.assistant[data-shown]').length")
        check("history replies were shown unread after reload", n >= 1, n)
        await c.ev("""(()=>{ const w = (k)=>Array.from({length:25},(_, i)=>'word'+k+i).join(' ');
           const a = __fv.addMessage('assistant', 'Read reply: ' + w('r'), Date.now()); __fv.markRead(a, 'tapped');
           __fv.addMessage('assistant', 'Unread reply with a long body to read: ' + w('u'), Date.now()); __fv.refreshUnread('test'); return true })()""")
        await asyncio.sleep(0.3)
        await c.ev("(()=>{const t=document.getElementById('transcript'); t.scrollTop=t.scrollHeight; return 1})()")
        await asyncio.sleep(3)
        p0 = await c.ev("(()=>{const e=[...document.querySelectorAll('#transcript .msg.assistant.unplayed')].pop(); return e && __fv.readDwell.progress(e.dataset.rk)})()")
        check("armed rule: nothing dwells before he scrolls himself", p0 == 0, p0)
        # The owner's own scroll arms the dwell: the owner scrolls up, then back down to the newest reply themselves.
        # The old nudge set scrollTop to scrollHeight-5, which at the very bottom moves nothing, so
        # no scroll event came and nothing armed (since 681bb95 only a scroll that moves the view
        # is the owner's). A small scroll that stays near the action is not enough either: the view ends
        # the owner's hold and puts itself back, which is not their scroll.
        scroll = "(top)=>{const t=document.getElementById('transcript'); t.dispatchEvent(new WheelEvent('wheel',{deltaY: top ? 40 : -40})); t.scrollTop = top ? t.scrollHeight : 0; return 1}"
        await c.ev(f"({scroll})(false)"); await asyncio.sleep(0.8)
        await c.ev(f"({scroll})(true)")
        for _ in range(30):  # until it is armed (the wheel's scroll lands), then let it dwell
            await asyncio.sleep(0.1)
            if await c.ev("__fv.view.armed"): break
        await asyncio.sleep(3)
        p = await c.ev("(()=>{const e=[...document.querySelectorAll('#transcript .msg.assistant.unplayed')].pop(); return e && __fv.readDwell.progress(e.dataset.rk)})()")
        check("mid progress grows", p and 0.1 < p < 0.9, p)
        import base64
        if SCR:
            shot = await c.call("Page.captureScreenshot", format="png")
            open(SCR + "/unread_read_390.png", "wb").write(base64.b64decode(shot["data"]))
        await c.ev("(()=>{const t=document.getElementById('transcript'); t.scrollTop=0; t.dispatchEvent(new WheelEvent('wheel',{deltaY:-10})); return 1})()"); await asyncio.sleep(1.5)
        p2 = await c.ev("(()=>{const e=[...document.querySelectorAll('#transcript .msg.assistant')].pop(); return __fv.readDwell.progress(e.dataset.rk)})()")
        check("progress holds off screen", p2 is not None and abs(p2 - p) < 0.2, (p, p2))
        await c.ev("(()=>{const t=document.getElementById('transcript'); t.scrollTop=t.scrollHeight; t.dispatchEvent(new WheelEvent('wheel',{deltaY:10})); return 1})()")
        for i in range(60):
            await asyncio.sleep(1)
            if i % 6 == 5: await c.ev("(()=>{const t=document.getElementById('transcript'); t.scrollTop=(t.scrollTop>10?0:t.scrollHeight); t.dispatchEvent(new WheelEvent('wheel',{deltaY:10})); return 1})()")
            if not await c.ev("document.querySelectorAll('#transcript .msg.assistant.unplayed').length"): break
        n = await c.ev("document.querySelectorAll('#transcript .msg.assistant.unplayed').length")
        check("dwell marks everything read", n == 0, n)
        pulse = await c.ev("[...document.querySelectorAll('#transcript .msg.assistant:not(.unplayed) > .replay-btn')].every(b=>getComputedStyle(b).animationName==='none')")
        check("read play buttons do not pulse", pulse)
        await c.call("Page.reload"); await asyncio.sleep(3.5)
        await c.ev(pick); await asyncio.sleep(1.5)
        n = await c.ev("document.querySelectorAll('#transcript .msg.assistant.unplayed').length")
        check("read state survives reload", n == 0, n)
        print("ALL PASS" if ok else "SOME FAILED")
asyncio.run(main())
