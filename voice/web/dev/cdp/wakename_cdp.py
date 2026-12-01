"""The agent's name after "Hey <agent>": talking on after the name means the agent does not
announce itself; it announces itself only after a pause. A confirmation sound always marks that
the switch to that agent happened.

  1. keep talking, one breath with a comma pause: the wake tone while the user talks, no name said, every
     word after the name sent
  2. keep talking, the name as its own clip and the words in the next one (opened before the wake
     check came back): the wake tone, no name said, the words sent
  3. a pause after the name (the clip still open from the early check): the wake tone, then the name
     about the pause after it (not after the 2.5 s message pause), nothing sent
  4. a pause after a bare "Hey X" clip (the classic path): the name once
  5. the agent already on screen, keep talking: the wake tone, no name, the words sent
  6. the pause is a setting (wakeNamePauseSec, 1 s by default) with a slider in Settings

The clip is fed frame by frame in real time (__fv.openSeg / segFrames / closeSeg) with the real
detector muted (__fvNoVad), as wakecue_cdp.py. The mock STT answers wake checks after a phone round
trip and matches with the bridge's own matcher."""
import asyncio, json, os, sys, httpx, websockets
URL = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8031/?mock=1"
BASE = URL.split("/?")[0]
OP, RB = "44444444-aaaa-4bbb-8ccc-000000000004", "55555555-aaaa-4bbb-8ccc-000000000005"
RTT = 250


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
    tab = httpx.put("http://127.0.0.1:%s/json/new?about:blank" % os.environ.get("CDP_PORT", "9333")).json()
    async with websockets.connect(tab["webSocketDebuggerUrl"], max_size=None) as ws:
        c = CDP(ws); asyncio.create_task(c.reader())
        await c.call("Network.enable"); await c.call("Network.setCacheDisabled", cacheDisabled=True); await c.call("Page.enable"); await c.call("Runtime.enable")
        await c.call("Emulation.setDeviceMetricsOverride", width=390, height=844, deviceScaleFactor=3, mobile=True)
        await c.call("Page.navigate", url=URL); await asyncio.sleep(3)
        await c.ev("localStorage.clear(); true"); await c.call("Page.reload"); await asyncio.sleep(3)
        for _ in range(40):
            if await c.ev("!!(window.__fv && __fv.cues)"): break
            await asyncio.sleep(0.25)
        ok = True
        def check(name, cond, info=""):
            nonlocal ok; ok &= bool(cond); print(("PASS " if cond else "FAIL ") + name, "::", info, flush=True)
        async def wait_mic():
            for _ in range(40):
                await asyncio.sleep(0.25)
                if await c.ev("__fv.state.micOn && __fv.state.standby && !__fv.state.dict"): break
            await asyncio.sleep(0.5)
        def hear(text, delay=RTT): httpx.post(BASE + "/mock/stt", json={"text": text, "wakeDelayMs": delay})
        def reqs(suffix): return [e for e in c.events if e["method"] == "Network.requestWillBeSent" and e["params"]["request"]["url"].split("?")[0].endswith(suffix)]
        def sends(): return [(e["params"]["request"]["url"].split("/")[-2], json.loads(e["params"]["request"].get("postData") or "{}").get("text")) for e in reqs("/send")]
        def tts(): return [json.loads(e["params"]["request"].get("postData") or "{}").get("text") for e in reqs("/api/tts")]
        # The name lines of the roster, from the app's own blindname.js (nameLine): a spoken line is a
        # name exactly when it is one of these (the network log has text only), or a greeting.
        LINE = await c.ev('import(new URL("blindname.js", document.baseURI).href).then((m) => Object.fromEntries(__fv.state.sessions.map((s) => s.name || s.summary || "").filter(Boolean).map((n) => [n, m.nameLine(n)])))')
        def named(lines): return [t for t in lines if t and (t in LINE.values() or t.startswith("Hey, "))]
        await c.ev("window.__fvNoVad = true; true")
        # Every chime and every spoken line with the time it started (page clock).
        await c.ev("""(()=>{ window.__chimes=[]; const f=__fv.cues.chime.bind(__fv.cues); __fv.cues.chime=(n,o)=>{__chimes.push({n, open: !!__fv.state.seg, t: Date.now()}); return f(n,o)};
          window.__said=[]; const q=__fv.queue, e=q.enqueue.bind(q); q.enqueue=(text,v,m)=>{__said.push({text, name: !!m?.agentName, t: Date.now()}); return e(text,v,m)};
          __fv.state.talkMuted=false; return true})()""")
        await c.ev("__fv.state.stream && (__fv.state.stream.notifySend=()=>{}); true")
        names = lambda: c.ev("__chimes.map(x=>x.n)")
        clogs = lambda ev: c.ev("(window.__clogData||[]).filter(e=>e.ev===%s)" % json.dumps(ev))

        async def frames(ms, voiced=True):
            """Frames in real time (96 ms batches): the user's voice, or the quiet of a pause."""
            p = 0.95 if voiced else 0.02
            await c.ev("window.__talk && clearInterval(__talk); window.__talk = setInterval(()=>__fv.segFrames(96, %s), 96); true" % p)
            await asyncio.sleep(ms / 1000)
            await c.ev("clearInterval(__talk); true")

        async def fresh(sid):
            """On session sid, Waiting for Hey, nothing open, past the wake dedupe."""
            await c.ev("__fv.state.dict && document.getElementById('cancelBtn')?.click(); true")
            await asyncio.sleep(0.3)
            await c.ev("__fv.selectSession(%s).then(()=>true)" % json.dumps(sid))
            await c.ev("__fv.queue.flush(); __chimes.length=0; __said.length=0; true")
            await c.ev("__fv.enterStandby('test'); true"); await wait_mic()
            await asyncio.sleep(3.2)  # the same wake twice within 3 s is one wake

        await fresh(RB)
        check("6: the name pause is 1 s by default, with a slider in Settings",
              await c.ev("__fv.wakeCfg.namePauseSec === 1 && document.getElementById('wakeNamePause')?.value === '1' && /1 s/.test(document.getElementById('wakeNamePauseOut').textContent)"),
              await c.ev("[__fv.wakeCfg.namePauseSec, document.getElementById('wakeNamePause')?.value]"))

        # 1) "Hey operator, <comma pause> check the build and the tests" in one breath
        s0, t0 = len(sends()), len(tts())
        hear("Hey operator, check the build and the tests")
        await c.ev("__fv.openSeg()")
        await frames(700)            # "Hey operator"
        await frames(400, False)     # a comma pause, shorter than the name pause
        await frames(1500)           # the words
        await c.ev("__fv.closeSeg()")
        await asyncio.sleep(3.5)
        ch = await c.ev("__chimes")
        wk = [x for x in ch if x["n"] == "wake"]
        check("1: keep talking: one wake tone, while he was still talking", len(wk) == 1 and wk[0]["open"], ch)
        check("1: keep talking: no name said", named(tts()[t0:]) == [] and not await c.ev("__said.some(x=>x.name)"), [tts()[t0:], await c.ev("__said")])
        check("1: every word after the name sent, once, to the agent woken", sends()[s0:] == [(OP, "check the build and the tests")], sends()[s0:])
        dec = await clogs("wake-name")
        check("1: decided 'talking'", dec[-1:] and dec[-1]["decision"] == "talking", dec[-2:])
        await asyncio.sleep(5.5)  # the follow-up window closes

        # 2) "Hey operator" as its own clip, and the user goes straight on in the next one
        await fresh(RB)
        s0, t0 = len(sends()), len(tts())
        hear("Hey operator", delay=400)
        await c.ev("__fv.inject(1.0, {}); __fv.openSeg()")  # the name clip ended; the next clip opens at once
        await frames(500)
        hear("what did you find")  # the wake check has its answer; the rest of the breath is the message
        await frames(1300)
        await c.ev("__fv.closeSeg()")
        await asyncio.sleep(3.5)
        ch = await names()
        check("2: name clip then words: the wake tone", ch[:1] == ["wake"], ch)
        check("2: name clip then words: no name said", named(tts()[t0:]) == [] and not await c.ev("__said.some(x=>x.name)"), [tts()[t0:], await c.ev("__said")])
        check("2: the words sent to the agent woken", sends()[s0:] == [(OP, "what did you find")], sends()[s0:])
        await asyncio.sleep(5.5)

        # 3) "Hey operator" and a pause, the clip still open from the early check
        await fresh(RB)
        s0, t0 = len(sends()), len(tts())
        hear("Hey operator")
        await c.ev("__fv.openSeg()")
        await frames(600)
        name_end = await c.ev("Date.now()")
        await frames(2400, False)
        await asyncio.sleep(1.5)
        said = await c.ev("__said")
        ch = await c.ev("__chimes")
        nm = [x for x in said if x["name"]]
        check("3: a pause: the wake tone first, then the name once", [x["n"] for x in ch][:1] == ["wake"] and len(nm) == 1 and nm[0]["text"] == LINE["Agent Operator"] and ch[0]["t"] <= nm[0]["t"], [ch, said])
        after = nm[0]["t"] - name_end if nm else None
        check("3: the name comes about the pause after the name (not after the 2.5 s message pause)", after is not None and 700 <= after <= 2200, after)
        check("3: nothing sent, the message still open for him", len(sends()) == s0 and await c.ev("!!__fv.state.dict && __fv.state.dict.sid === %s" % json.dumps(OP)), sends()[s0:])
        dec = await clogs("wake-name")
        check("3: decided 'announce' while the clip was open", dec[-1:] and dec[-1]["decision"] == "announce" and dec[-1].get("early"), dec[-2:])

        # 4) the classic path: a bare "Hey AtlasBot" clip, then silence
        await fresh(OP)
        t0 = len(tts())
        hear("Hey atlas bot.")
        await c.ev("__fv.inject(1.2, {}); true")
        await asyncio.sleep(2.5)
        check("4: a bare clip and silence: the wake tone and the name once", (await names())[:1] == ["wake"] and named(tts()[t0:]) == [LINE["AtlasBot"]], [await names(), tts()[t0:]])

        # 5) the agent already on screen: the tone still says it took, no name, the words sent
        await fresh(OP)
        s0, t0 = len(sends()), len(tts())
        hear("Hey operator, what is open right now")
        await c.ev("__fv.openSeg()")
        await frames(700)
        await frames(300, False)
        await frames(1400)
        await c.ev("__fv.closeSeg()")
        await asyncio.sleep(3.5)
        ch = await names()
        check("5: same agent, keep talking: one wake tone", ch.count("wake") == 1, ch)
        check("5: same agent, keep talking: no name said", named(tts()[t0:]) == [] and not await c.ev("__said.some(x=>x.name)"), tts()[t0:])
        check("5: same agent: the words sent", sends()[s0:] == [(OP, "what is open right now")], sends()[s0:])
        w = await clogs("wake")
        check("5: logged as the same agent", w[-1:] and w[-1].get("same") is True, w[-1:])

        errs = [e for e in c.events if e["method"] == "Runtime.exceptionThrown"]
        check("no page exceptions", not errs, [e["params"]["exceptionDetails"].get("text") for e in errs][:2])
        print("ALL PASS" if ok else "SOME FAILED")

asyncio.run(main())
