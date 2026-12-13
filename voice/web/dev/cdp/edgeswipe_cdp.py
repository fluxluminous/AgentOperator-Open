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
        await c.call("Page.enable"); await c.call("Runtime.enable"); await c.call("Network.enable"); await c.call("Network.setCacheDisabled", cacheDisabled=True)
        ok = True
        def check(name, cond):
            nonlocal ok
            print(("PASS " if cond else "FAIL ") + name); ok = ok and bool(cond)
        for w in (375, 390):
            await c.call("Emulation.setDeviceMetricsOverride", width=w, height=844, deviceScaleFactor=2, mobile=True)
            await c.call("Emulation.setTouchEmulationEnabled", enabled=True, maxTouchPoints=5)
            await c.call("Page.navigate", url=URL); await asyncio.sleep(3)
            names = await c.ev("[...document.querySelectorAll('#sessionList button')].map(b=>b.textContent.slice(0,30))")
            print("roster", names)
            await c.ev("document.getElementById('activeName').textContent='Very Long Agent Name Here on 🖥 graymac'")
            r = await c.ev("(()=>{const q=s=>document.querySelector(s).getBoundingClientRect();const n=q('#activeName'),t=q('.topbar');return {nameW:n.width,nameH:n.height,top:t.height,sw:document.documentElement.scrollWidth,bar:[...document.querySelectorAll('.topbar > *')].filter(e=>!e.hidden&&e.offsetParent).map(e=>e.id+':'+Math.round(e.getBoundingClientRect().right))}})()")
            print(w, r)
            check(f"{w}: no horizontal scroll", r["sw"] <= w)
            check(f"{w}: name has room", r["nameW"] >= w*0.4)
            shot = await c.call("Page.captureScreenshot", format="png")
            import base64; open(f"/private/tmp/claude-501/-Users-redmac--agentoperator-operator/0c38e754-0000-ccc4-f29e-c60029dee120/scratchpad/header_{w}.png","wb").write(base64.b64decode(shot["data"]))
            st = await c.ev("(()=>{const s=document.getElementById('status').getBoundingClientRect(),m=document.getElementById('micBtn').getBoundingClientRect();return [s.bottom<=m.top, s.top>400]})()")
            check(f"{w}: status pill sits above mic", st == [True, True])
        async def swipe(x0, x1, y=400):
            await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": x0, "y": y}])
            for i in range(1, 7):
                await c.call("Input.dispatchTouchEvent", type="touchMove", touchPoints=[{"x": x0 + (x1-x0)*i/6, "y": y}]); await asyncio.sleep(0.02)
            await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[]); await asyncio.sleep(1)
        active = lambda: c.ev("document.getElementById('activeName').textContent")
        order = await c.ev("[...document.querySelectorAll('#sessionList li button')].map(b=>b.textContent)")
        if len(order) >= 2:
            await c.ev("document.querySelector('#sessionList li button').click()"); await asyncio.sleep(1)
            SP = "/private/tmp/claude-501/-Users-redmac--agentoperator-operator/0c38e754-0000-ccc4-f29e-c60029dee120/scratchpad"
            async def drag(x0, x1, y=400, steps=8, pause=0.03, release=True, shot=None):
                await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": x0, "y": y}])
                for i in range(1, steps + 1):
                    await c.call("Input.dispatchTouchEvent", type="touchMove", touchPoints=[{"x": x0 + (x1-x0)*i/steps, "y": y}]); await asyncio.sleep(pause)
                await asyncio.sleep(0.15)
                info = await c.ev("(()=>{const t=document.getElementById('transcript'),p=document.querySelector('.swipe-pane'),l=document.querySelector('.swipe-line'),g=document.querySelector('.swipe-name');const tx=e=>e?new DOMMatrix(getComputedStyle(e).transform).m41:null;return {t:tx(t),p:tx(p),l:tx(l),paneText:p?p.textContent.slice(0,80):null,rows:p?p.querySelectorAll('.msg').length:0,ghost:g?g.textContent:null,gop:g?+getComputedStyle(g).opacity:null,nop:+getComputedStyle(document.getElementById('activeName')).opacity}})()")
                if shot:
                    import base64; open(f"{SP}/{shot}", "wb").write(base64.b64decode((await c.call("Page.captureScreenshot", format="png"))["data"]))
                if release:
                    await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[]); await asyncio.sleep(1)
                return info
            await c.ev("document.querySelector('#sessionList li button').click()"); await asyncio.sleep(1)
            a0 = await active()
            r = await drag(382, 252, release=False, shot="carousel_mid_next.png")
            print("mid-drag next", r)
            check("drag: transcript translates with the finger (-130)", r["t"] is not None and abs(r["t"] + 130) < 6)
            check("drag: neighbor pane one page right, sliding in", r["p"] is not None and abs(r["p"] - (390 - 130)) < 6)
            check("drag: divider at the current page edge", r["l"] is not None and abs(r["l"] - (390 - 130)) < 6)
            check("drag: neighbor shows real turns", r["rows"] > 0 and r["paneText"])
            check("drag: header cross-fades", r["ghost"] and 0.2 < r["gop"] < 0.5 and r["nop"] < 0.8)
            await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[]); await asyncio.sleep(1)
            check("slow 130 px drag (33 percent, no flick) goes back", await active() == a0)
            check("transforms cleaned after snap back", await c.ev("document.getElementById('transcript').style.transform===''&&!document.querySelector('.swipe-pane')"))
            r = await drag(8, 100, release=False, shot="carousel_mid_prev_end.png")
            check("end of roster: resisted offset (rubber band)", r["t"] is not None and 0 < r["t"] < 40 and r["p"] is None)
            await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[]); await asyncio.sleep(0.6)
            r = await drag(382, 200, release=False, steps=6, pause=0.05, shot="carousel_mid_next2.png")
            await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[]); await asyncio.sleep(1.2)
            check("past 35 percent completes the switch", await active() != a0)
            check("cover pane gone after load", await c.ev("!document.querySelector('.swipe-pane')&&!document.querySelector('.main.swiping')"))
            await swipe(8, 150); check("flick back", await active() == a0)
            await c.ev("window.scrollTo(0,0)")
            a0 = await active()
            await swipe(8, 150); check("left-edge swipe at first row stays (rubber band)", await active() == a0)
            await swipe(382, 230); a1 = await active(); check("right-edge swipe goes next", a1 != a0)
            await swipe(8, 150); check("left-edge swipe goes back", await active() == a0)
            await swipe(100, 250); check("swipe from inside does nothing", await active() == a0)
        else:
            print("SKIP switching: roster has", len(order))
        print("ALL PASS" if ok else "SOME FAILED")
asyncio.run(main())
