"""Listening sound on "Hey <agent>" in Off: the open clip is wake-checked early (wakeprobe.js), so
the sound and "Message to X" come while the user is still talking; no sound on no match or a near miss;
the words right after the name are never lost; the whole clip decides the rest (another name, no
name, a bare wake, an opener).

The clip is fed frame by frame in real time (__fv.openSeg / segFrames / closeSeg) with the real
detector muted (__fvNoVad). The mock STT hears what POST /mock/stt says, answers wake checks
after wakeDelayMs (a phone round trip), and matches with the bridge's own matcher."""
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
        for _ in range(40):  # the page's dev handle (a slow boot under load)
            if await c.ev("!!(window.__fv && __fv.cues)"): break
            await asyncio.sleep(0.25)
        ok = True
        def check(name, cond, info=""):
            nonlocal ok; ok &= bool(cond); print(("PASS " if cond else "FAIL ") + name, "::", info, flush=True)
        async def wait_mic():
            """Off with the mic really on (the fake mic can take a few seconds to start)."""
            for _ in range(40):
                await asyncio.sleep(0.25)
                if await c.ev("__fv.state.micOn && __fv.state.standby"): break
            await asyncio.sleep(0.5)
        def hear(text, near=False): httpx.post(BASE + "/mock/stt", json={"text": text, "near": near, "wakeDelayMs": RTT})
        def reqs(suffix): return [e for e in c.events if e["method"] == "Network.requestWillBeSent" and e["params"]["request"]["url"].split("?")[0].endswith(suffix)]
        def sends(): return [(e["params"]["request"]["url"].split("/")[-2], json.loads(e["params"]["request"].get("postData") or "{}").get("text")) for e in reqs("/send")]
        def tts(): return [json.loads(e["params"]["request"].get("postData") or "{}").get("text") for e in reqs("/api/tts")]
        await c.ev("window.__fvNoVad = true; true")
        # Every chime with when it played and how much of the open clip had been heard by then.
        await c.ev("""(()=>{ window.__chimes=[]; const f=__fv.cues.chime.bind(__fv.cues); __fv.cues.chime=(n,o)=>{const e=__fv.state.seg?.early; __chimes.push({n, open: !!__fv.state.seg, probes: e ? e.probes : null, sinceCheckMs: e && e.sentAt ? Math.round(performance.now() - e.sentAt) : null, sinceOpenMs: e ? Math.round(performance.now() - e.t0) : null}); return f(n,o)}; __fv.state.talkMuted=false; return true})()""")
        await c.ev("(()=>{const b=[...document.querySelectorAll('#sessionList button.session')].find(b=>b.getAttribute('aria-disabled')==='false'); b && b.click(); return !!b})()")
        await asyncio.sleep(1.5)
        await c.ev("__fv.state.stream && (__fv.state.stream.notifySend=()=>{}); true")
        await c.ev("__fv.enterStandby('test'); true"); await wait_mic()
        S = "[document.getElementById('micLabel').textContent, !!__fv.state.dict, __fv.state.activeId, __fv.state.standby, !!__fv.state.seg, __fv.state.convo]"
        names = lambda: c.ev("__chimes.map(x=>x.n)")

        async def talk(ms):
            """The user keeps talking for ms: frames arrive in real time (96 ms batches)."""
            await c.ev("window.__talk && clearInterval(__talk); window.__talk = setInterval(()=>__fv.segFrames(96), 96); true")
            await asyncio.sleep(ms / 1000)
            await c.ev("clearInterval(__talk); true")

        async def clip(first, final=None, before_ms=2600, after_ms=1500, near=False):
            """One clip in Off: the transcriber hears `first` while it is open and `final` for the
            whole clip. Returns the mic state while it was still open."""
            hear(first, near)
            await c.ev("__chimes.length=0; __fv.openSeg()")
            await talk(before_ms)
            during = await c.ev(S) + [await names()]  # [..., chimes while still open]
            if final is not None: hear(final, near)
            await talk(after_ms)  # the words right after the name, while the sound plays
            await c.ev("__fv.closeSeg()")
            return during

        # 1) "Hey operator, check the build and the tests": sound while talking, one message
        s0, n0 = len(sends()), len(reqs("/api/stt"))
        during = await clip("Hey operator, check the build and the tests")
        ch = await c.ev("__chimes")
        wake = [x for x in ch if x["n"] == "wake"]
        check("early: listening sound while the clip is still open", len(wake) == 1 and wake[0]["open"], ch)
        w = wake[0] if wake else {}
        check("early: 'Message to Agent Operator' shown while he is still talking", during[0] == "Message to Agent Operator" and during[1] and during[4], during)
        check("early: the first check that can match plays the sound one round trip later (%d ms mock rtt)" % RTT,
              w.get("probes") == 1 and w.get("sinceCheckMs") is not None and RTT <= w["sinceCheckMs"] <= RTT + 250, w)
        await asyncio.sleep(3.5)
        check("early: words after the name all sent, once, on the pause", sends()[s0:] == [(OP, "check the build and the tests")], sends()[s0:])
        check("early: one listening sound, then the soft sent tick (no second wake tone)", await names() == ["wake", "received"], await names())
        probes = len(reqs("/api/stt")) - n0 - 1
        check("early: 1 to 3 early checks plus one transcription of the whole clip", 1 <= probes <= 3, probes)
        await asyncio.sleep(5.5)  # follow-up window closes

        # 2) no match: no sound, nothing opened or sent, a bounded number of checks
        s0, n0 = len(sends()), len(reqs("/api/stt"))
        during = await clip("I was talking about the poster colours with the design team", before_ms=3000, after_ms=800)
        await asyncio.sleep(1.5)
        n = len(reqs("/api/stt")) - n0
        check("no match: no sound, no 'Message to', nothing sent", await names() == [] and not during[1] and during[0] == "Waiting for Hey" and len(sends()) == s0 and not (await c.ev("!!__fv.state.dict")), [await names(), during, sends()[s0:]])
        check("no match: early checks stop by 3.5 s of clip (at most 8, plus the end check)", 2 <= n <= 9, n)

        # 3) near miss with two plausible targets: no listening sound; the 'Which one?' path at the end
        s0 = len(sends())
        during = await clip("Hey this bot", before_ms=1600, after_ms=300, near=True)
        await asyncio.sleep(1.5)
        miss = await c.ev("[...document.querySelectorAll('.wake-miss')].map(e=>e.textContent).join('|')")
        check("near miss: no listening sound and nothing opened while the clip is open", during[6] == [] and not during[1], during)
        check("near miss: left to the existing end-of-clip safety net (one plausible target: fuzzy wake), nothing sent",
              len(sends()) == s0 and (await names())[:1] in (["wake"], ["cancel"]), [await names(), miss])
        await c.ev("document.getElementById('cancelBtn')?.click(); true"); await asyncio.sleep(0.5)
        await c.ev("document.querySelectorAll('.wake-miss').forEach(e=>e.remove()); __fv.state.pendingSwitch=null; true")

        # 4) the whole clip names someone else: that wake wins, the early one is dropped quietly
        await asyncio.sleep(3.2)  # past the wake dedupe
        s0 = len(sends())
        await clip("Hey operator, add", "Hey AtlasBot, add the new arrivals")
        await asyncio.sleep(3.5)
        st = await c.ev(S)
        check("another name in the whole clip: switched, sent there only", sends()[s0:] == [(RB, "add the new arrivals")] and st[2] == RB, [sends()[s0:], st])
        await asyncio.sleep(5.5)

        # 5) early match not confirmed by the whole clip: nothing sent from Off, shown with Send
        await asyncio.sleep(3.2)
        s0 = len(sends())
        await clip("Hey operator, the", "Hey there, I said the operator is fine")
        await asyncio.sleep(3.5)
        body = await c.ev("document.getElementById('transcript').textContent")
        check("unconfirmed early wake: nothing sent, words kept on screen with Send", len(sends()) == s0 and "Not sent" in body and "the operator is fine" in body and not (await c.ev("!!__fv.state.dict")), [sends()[s0:], body[-160:]])

        # 6) bare "Hey operator" and a pause: listening sound early, then the greeting, nothing sent.
        # The name is voiced, then quiet (speech after the name means the user is talking on,
        # and then the name is not said; wakename_cdp.py has the cases).
        await asyncio.sleep(3.2)
        s0, t0 = len(sends()), len(tts())
        await c.ev("__fv.selectSession(%s); true" % json.dumps(RB)); await asyncio.sleep(1)
        hear("Hey operator")
        await c.ev("__chimes.length=0; __fv.openSeg()")
        await talk(600)
        await c.ev("window.__talk = setInterval(()=>__fv.segFrames(96, 0.02), 96); true")  # the pause
        await asyncio.sleep(1.4)
        during = await c.ev(S) + [await names()]
        await asyncio.sleep(1.0)
        await c.ev("clearInterval(__talk); __fv.state.seg && __fv.closeSeg(); true")
        await asyncio.sleep(1.5)
        st = await c.ev(S)
        check("bare wake: sound while open, then the greeting; dictation stays open, nothing sent",
              (await names())[:1] == ["wake"] and during[1] and len(tts()) > t0 and st[1] and len(sends()) == s0, [await names(), tts()[t0:], st])
        await c.ev("document.getElementById('cancelBtn')?.click(); true")
        await asyncio.sleep(1)
        if await c.ev("!!__fv.state.dict"): await c.ev("__fv.state.dict && (__fv.state.dict.finishing='x', null); true")

        # 7) opener: "Hey operator, let's talk" becomes a conversation, nothing sent
        await c.call("Page.reload"); await asyncio.sleep(3)
        for _ in range(40):
            if await c.ev("!!(window.__fv && __fv.cues)"): break
            await asyncio.sleep(0.25)
        await c.ev("window.__fvNoVad = true; true")
        await c.ev("""(()=>{ window.__chimes=[]; const f=__fv.cues.chime.bind(__fv.cues); __fv.cues.chime=(n,o)=>{__chimes.push({n}); return f(n,o)}; return true})()""")
        await c.ev("__fv.enterStandby('test'); true"); await wait_mic()
        s0 = len(sends())
        await clip("Hey operator, let's talk")
        await asyncio.sleep(1.5)
        st = await c.ev(S)
        check("opener after an early wake: conversation, nothing sent", st[5] and not st[1] and not st[3] and len(sends()) == s0, [st, sends()[s0:]])

        # 8) hands-free (the conversation above): a name first is plain text to the session on screen,
        # word for word (no relay without "Hey Command"); "Hey Command, tell X ..." relays
        async def say(text):
            hear(text)
            await c.ev("__fv.inject(1.6, {}); true")
            await asyncio.sleep(1.8)
        await c.ev("__fv.selectSession(%s); true" % json.dumps(OP)); await asyncio.sleep(1)
        s0 = len(sends())
        await say("Atlas bot. The spring issue is out.")
        st = await c.ev(S)
        new = sends()[s0:]
        check("hands-free 'Atlas bot. The spring issue is out.': plain text to the session on screen", new == [(OP, "Atlas bot. The spring issue is out.")] and st[2] == OP, [new, st[2]])
        s0 = len(sends())
        await say("Hey Command, tell AtlasBot the spring issue is out.")
        st = await c.ev(S)
        new = sends()[s0:]
        check("hands-free 'Hey Command, tell AtlasBot ...': relayed to AtlasBot, screen stays", len(new) == 1 and new[0][0] == RB and new[0][1].endswith("the spring issue is out.") and st[2] == OP, [new, st[2]])
        s0 = len(sends())
        await say("AtlasBot is down, can you check?")
        check("hands-free 'AtlasBot is down, ...': plain text to the session on screen", sends()[s0:] == [(OP, "AtlasBot is down, can you check?")], sends()[s0:])
        s0 = len(sends())
        await say("Operator, what's open?")
        check("hands-free 'Operator, what's open?' on the operator: sent there word for word", sends()[s0:] == [(OP, "Operator, what's open?")], sends()[s0:])

        errs = [e for e in c.events if e["method"] == "Runtime.exceptionThrown"]
        check("no page exceptions", not errs, [e["params"]["exceptionDetails"].get("text") for e in errs][:2])
        print("ALL PASS" if ok else "SOME FAILED")

asyncio.run(main())
