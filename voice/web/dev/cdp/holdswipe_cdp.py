"""Hold-to-record swipes in every listening mode (2026-11-10, Casey: [the owner's words, omitted]
).

The cause on the phone was a finger iOS never ended (no pointerup or pointercancel): it stayed
in the "fingers down" set, every later hold counted as two fingers and its swipes were ignored.
Each case here starts with such a phantom finger (a pointerdown with no end), then uses real
touch input (Input.dispatchTouchEvent) on the mic button, from each mode:
  cold (Mic off: the hold itself starts capture), hold (warm mic, not listening),
  wake (Waiting for Hey), hands-free.
  hold + swipe up    -> nothing sent, nothing transcribed into the field, cancel chime, mode kept
  hold + swipe right -> sent once, "confirm only" (2026-11-11, later: sideways used to cancel)
  hold + swipe left  -> the same
  hold + swipe down  -> the words in the text field, unsent
  hold + release     -> sent once
Plus: a held recording inside an open wake message is not sent by the 2.5 s pause while the
finger is down; a cancelled hold leaves no follow-up window."""
import asyncio, json, sys, httpx, websockets
URL = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8031/?mock=1"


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


MODE = "(__fv.state.voiceOff ? (__fv.vad.running ? 'off-warm' : 'cold') : !__fv.state.micOn ? 'hold' : __fv.state.standby ? 'wake' : 'handsfree')"


async def main():
    tab = httpx.put("http://127.0.0.1:%s/json/new?about:blank" % __import__("os").environ.get("CDP_PORT", "9333")).json()
    async with websockets.connect(tab["webSocketDebuggerUrl"], max_size=None) as ws:
        c = CDP(ws); asyncio.create_task(c.reader())
        await c.call("Network.enable"); await c.call("Network.setCacheDisabled", cacheDisabled=True); await c.call("Page.enable"); await c.call("Runtime.enable")
        await c.call("Emulation.setDeviceMetricsOverride", width=390, height=844, deviceScaleFactor=3, mobile=True)
        await c.call("Emulation.setTouchEmulationEnabled", enabled=True, maxTouchPoints=5)
        await c.call("Emulation.setUserAgentOverride", userAgent="Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1")
        await c.call("Page.navigate", url=URL); await asyncio.sleep(3)
        await c.ev("localStorage.clear(); true"); await c.call("Page.reload"); await asyncio.sleep(3)
        await c.ev("(()=>{const b=[...document.querySelectorAll('#sessionList button.session')].find(b=>b.getAttribute('aria-disabled')==='false'); b && b.click(); return !!b})()")
        await asyncio.sleep(2)
        await c.ev("""(()=>{ window.__chimes=[]; const f=__fv.cues.chime.bind(__fv.cues); __fv.cues.chime=(n,o)=>{__chimes.push(n); return f(n,o)};
           window.__sttText=null; const of=window.fetch; window.fetch=(u,o)=>{ if(String(u).includes('api/stt') && window.__sttText) return Promise.resolve(new Response(JSON.stringify({text: window.__sttText}),{headers:{'content-type':'application/json'}})); return of(u,o)}; return true})()""")
        x, y = await c.ev("(()=>{const b=document.getElementById('micBtn').getBoundingClientRect();return [b.x+b.width/2,b.y+b.height/2]})()")

        def reqs(suffix): return [e for e in c.events if e["method"] == "Network.requestWillBeSent" and e["params"]["request"]["url"].split("?")[0].endswith(suffix)]
        async def until(expr, secs=8):
            # a condition with a generous deadline instead of a fixed sleep (a loaded Mac)
            for _ in range(int(secs * 10)):
                if await c.ev(expr): return True
                await asyncio.sleep(0.1)
            return False
        async def sends_reach(n, secs=8):
            for _ in range(int(secs * 10)):
                if len(reqs("/send")) >= n: break
                await asyncio.sleep(0.1)
            await asyncio.sleep(0.5)  # and no second one
        # After a hold: the mode it leaves. Since d7d130c (Casey, 2026-11-12) a hold on the mic
        # turns hands-free off first, quietly: from hands-free a hold ends Waiting for Hey.
        def after_hold(m): return "wake" if m == "handsfree" else m
        ok = True
        def check(name, cond, info):
            nonlocal ok; ok &= bool(cond); print(("PASS " if cond else "FAIL ") + name, "::", info, flush=True)

        async def phantom():
            # A finger iOS never ended: pointerdown on the page, no pointerup or pointercancel.
            await c.ev("document.getElementById('transcript').dispatchEvent(new PointerEvent('pointerdown',{pointerId:777,pointerType:'touch',isPrimary:false,bubbles:true,clientX:50,clientY:200})); __fvDown.size")

        async def hold(ms, dx=0, dy=0, probe=None):
            await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": x, "y": y}])
            got = None; steps = 6
            for i in range(steps):
                await asyncio.sleep(ms / 1000 / steps)
                if dx or dy: await c.call("Input.dispatchTouchEvent", type="touchMove", touchPoints=[{"x": x + dx * (i + 1) / steps, "y": y + dy * (i + 1) / steps}])
                if probe and i == steps - 2: got = await c.ev(probe)
            await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
            await asyncio.sleep(1.5)
            return got

        async def set_mode(m):
            if m == "cold":  # Mic off: the mic released, the hold itself starts capture (the push-to-talk recorder)
                await c.ev("(async()=>{ await __fv.voiceOff('test'); return true})()")
            elif m == "hold":  # warm mic, not listening (a mic on its way back)
                await c.ev("(async()=>{ if(__fv.state.voiceOff) __fv.voiceOn('test'); if(!__fv.state.micOn) await __fv.startHandsFree(); await new Promise(r=>setTimeout(r,800)); await __fv.exitStandby('test',{to:'off'}); return true})()")
            elif m == "wake":
                await c.ev("(async()=>{ if(__fv.state.voiceOff) __fv.voiceOn('test'); if(!__fv.state.micOn) await __fv.startHandsFree(); await new Promise(r=>setTimeout(r,800)); if(!__fv.state.standby) await __fv.enterStandby('test'); return true})()")
            elif m == "handsfree":
                await c.ev("(async()=>{ if(__fv.state.voiceOff) __fv.voiceOn('test'); if(!__fv.state.micOn) await __fv.startHandsFree(); await new Promise(r=>setTimeout(r,800)); await __fv.enterHandsFree('test'); return true})()")
            await asyncio.sleep(1.2)
            return await c.ev(MODE)

        LBL = "[document.getElementById('micLabel').textContent, document.getElementById('micBtn').dataset.gesture, document.getElementById('typeForm').classList.contains('drop-target')]"
        modes = []
        for m in ("cold", "hold", "wake", "handsfree"):
            got = await set_mode(m)
            if m == "cold" and got == "hold" and not await c.ev("__fv.vad.running"): got = "cold"
            if got != m:
                print(f"SKIP mode {m}: could not reach it in the mock (got {got})", flush=True)
                continue
            modes.append(m)
            # swipe up cancels
            for name, dx, dy in (("up", 0, -90),):
                await phantom()
                await c.ev("window.__sttText='this must never be sent'; document.getElementById('typeInput').value=''; __chimes.length=0; true")
                s0, n0 = len(reqs("/send")), len(reqs("/api/stt"))
                mid = await hold(1200, dx=dx, dy=dy, probe=LBL)
                await asyncio.sleep(0.5)
                after = await c.ev(f"[{MODE}, document.getElementById('typeInput').value, !!__fv.state.followUp, !!__fv.state.dict, !!__fv.state.hold]")
                check(f"{m}: hold + swipe {name} (phantom finger down): nothing sent, nothing in the field, cancel cue, mode kept",
                      mid and mid[0] == "Release to cancel" and mid[1] == "cancel" and len(reqs("/send")) == s0 and len(reqs("/api/stt")) == n0
                      and "cancel" in await c.ev("__chimes.slice()") and after == [after_hold(m), "", False, False, False], [mid, after, len(reqs("/send")) - s0])
            # swipe right or left: sent, confirm only
            for name, dx in (("right", 120), ("left", -120)):
                await phantom()
                # a different text each time: the same voice text to the same session within 2 min
                # is blocked as a repeat (dupSend, 7aada79)
                await c.ev(f"window.__sttText='Send this but do not read the reply, {m} {name}'; true")
                s0 = len(reqs("/send"))
                mid = await hold(1200, dx=dx, probe=LBL)
                await sends_reach(s0 + 1)
                await until(f"{MODE} === '{after_hold(m)}'")
                check(f"{m}: hold + swipe {name} (phantom finger down): sent once, confirm only, mode kept",
                      mid and mid[0] == "Release: confirm only" and mid[1] == "quiet" and len(reqs("/send")) == s0 + 1 and await c.ev(MODE) == after_hold(m), [mid, len(reqs("/send")) - s0, await c.ev(MODE)])
            # swipe down: into the field, unsent
            await phantom()
            await c.ev("window.__sttText='Put this in the field'; document.getElementById('typeInput').value=''; true")
            s0 = len(reqs("/send"))
            mid = await hold(1200, dy=90, probe=LBL)
            # The field has focus: typing lets go of the mic (typingmic.js, 2026-11-11), so the mode
            # reads 'hold' (mic off) until the field loses focus, then comes back the way it was.
            await until("document.getElementById('typeInput').value && document.activeElement?.id === 'typeInput' && !__fv.state.micOn")
            f = await c.ev(f"[document.getElementById('typeInput').value, document.activeElement && document.activeElement.id, {MODE}]")
            check(f"{m}: hold + swipe down (phantom finger down): text in the field and focused, the mic let go while typing, not sent",
                  mid and mid[0] == "Release for text" and mid[2] and f == ["Put this in the field", "typeInput", "cold" if m == "cold" else "hold"] and len(reqs("/send")) == s0, [mid, f])
            await c.ev("document.getElementById('typeInput').value=''; document.activeElement?.blur?.(); true")
            back = await until(f"{MODE} === '{after_hold(m)}'", 10)
            check(f"{m}: the field let go: the mic back the way it was", back, await c.ev(MODE))
            # release in place: sent once. From the mode again: the field's focus and blur above
            # restore the mic by its own rules (typingmic.js), which need not be this test's mode.
            await set_mode(m)
            await phantom()
            await c.ev(f"window.__sttText='What is the board status, asked from {m}'; true")
            s0 = len(reqs("/send"))
            await hold(1200)
            await sends_reach(s0 + 1)
            await until(f"{MODE} === '{after_hold(m)}'")
            check(f"{m}: hold + release (phantom finger down): sent once", len(reqs("/send")) == s0 + 1 and await c.ev(MODE) == after_hold(m), [len(reqs("/send")) - s0, await c.ev(MODE)])
        check("all four modes exercised", modes == ["cold", "hold", "wake", "handsfree"], modes)

        # A real second finger still blocks the swipe (the design: the hand shifting for the other thumb).
        await set_mode("handsfree")
        await c.ev("window.__sttText='Two finger hold'; __chimes.length=0; true")
        s0 = len(reqs("/send"))
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": x, "y": y, "id": 1}, {"x": 60, "y": 300, "id": 2}])
        for i in range(6):
            await asyncio.sleep(0.2)
            await c.call("Input.dispatchTouchEvent", type="touchMove", touchPoints=[{"x": x, "y": y - 15 * (i + 1), "id": 1}, {"x": 60, "y": 300 + 10 * i, "id": 2}])
        g = await c.ev("document.getElementById('micBtn').dataset.gesture")
        await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        await asyncio.sleep(1.8)
        check("two real fingers: the hold finger's movement is not a swipe, release sends", g == "" and len(reqs("/send")) == s0 + 1, [g, len(reqs("/send")) - s0])

        # pause-to-send: an open wake message is not sent by silence while the finger is down
        await set_mode("wake")
        await c.ev("(async()=>{ await fetch('/mock/stt',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:'Hey fit bot, check the export'})}); window.__sttText=null; return true})()")
        s0 = len(reqs("/send"))
        await c.ev("__fv.inject(1.5, {endedAt: Date.now() + 5000})")  # the pause counts from the open
        await c.ev("(async()=>{ for (let i=0;i<60 && !(__fv.state.dict && __fv.state.activeId===__fv.state.dict.sid);i++) await new Promise(r=>setTimeout(r,25)); await new Promise(r=>setTimeout(r,300)); return true})()")
        dict_open = await c.ev("!!__fv.state.dict && __fv.state.dict.policy.name")
        x, y = await c.ev("(()=>{const b=document.getElementById('micBtn').getBoundingClientRect();return [b.x+b.width/2,b.y+b.height/2]})()")
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": x, "y": y}])
        await asyncio.sleep(4.5)  # well past the 2.5 s pause, silent, finger down
        mid = len(reqs("/send")) - s0
        await c.ev("window.__sttText='and the weight too'; true")
        await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        await asyncio.sleep(5)
        sent = [json.loads(e["params"]["request"].get("postData") or "{}").get("text") for e in reqs("/send")[s0:]]
        check("wake message + silent hold past the pause: nothing sent while the finger is down; sent once, whole, after release",
              dict_open == "pause" and mid == 0 and len(sent) == 1 and "weight" in (sent[0] or ""), [dict_open, mid, sent])
        # a cancelled hold inside the follow-up window: the window closes, nothing opens
        await asyncio.sleep(0.2)
        fu_before = await c.ev("!!__fv.state.followUp")
        s0 = len(reqs("/send"))
        await c.ev("window.__sttText='never send this follow up'; true")
        await hold(1000, dy=-90)  # up cancels (sideways sends "confirm only" since 0d8d01c)
        await asyncio.sleep(0.5)
        st = await c.ev(f"[!!__fv.state.followUp, !!__fv.state.dict, {MODE}]")
        await c.ev("__fv.inject(1.2)")
        await asyncio.sleep(2.5)
        st2 = await c.ev("!!__fv.state.dict && __fv.state.dict.kind")
        check("cancelled hold: no follow-up window left, later speech opens no follow-up, nothing sent",
              st == [False, False, "wake"] and not st2 and len(reqs("/send")) == s0, [fu_before, st, st2, len(reqs("/send")) - s0])

        await c.ev("fetch('/mock/stt',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:null})}).then(()=>true)")  # the mock keeps it for the next script
        errs = [e["params"]["exceptionDetails"].get("exception", {}).get("description") for e in c.events if e["method"] == "Runtime.exceptionThrown"]
        check("no page exceptions", not errs, errs[:2])
        print("ALL PASS" if ok else "SOME FAILED", flush=True)
asyncio.run(main())
