"""Wake words: wake listening (the mic button's "Waiting for Hey"), wake match and no-match, text after the wake phrase, pause
to send (2.5 s), follow-up window, end phrase as an early send, silence prompt (manual policy),
cancel, reload survival, tap, voice commands, hands-free wake.

Utterances are injected (__fv.inject) with the real detector muted (__fvNoVad), and the mock
STT is told what it "hears" (POST /mock/stt); the mock matches wake phrases with the
bridge's own matcher (bridge/app/wake.py)."""
import asyncio, json, sys, httpx, websockets
URL = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8031/?mock=1"
BASE = URL.split("/?")[0]
WAIT, HF = "Waiting for Hey", "Hands-free"  # the mic button's names ("Mic off", "Waiting for Hey", "Hands-free")
OP, RB = "44444444-aaaa-4bbb-8ccc-000000000004", "55555555-aaaa-4bbb-8ccc-000000000005"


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
        await c.call("Page.navigate", url=URL); await asyncio.sleep(3)
        await c.ev("localStorage.clear(); true"); await c.call("Page.reload"); await asyncio.sleep(3)
        ok = True
        def check(name, cond, info=""):
            nonlocal ok; ok &= bool(cond); print(("PASS " if cond else "FAIL ") + name, "::", info, flush=True)
        def hear(text): httpx.post(BASE + "/mock/stt", json={"text": text})
        def reqs(suffix): return [e for e in c.events if e["method"] == "Network.requestWillBeSent" and e["params"]["request"]["url"].split("?")[0].endswith(suffix)]
        def sends(): return [(e["params"]["request"]["url"].split("/")[-2], json.loads(e["params"]["request"].get("postData") or "{}").get("text")) for e in reqs("/send")]
        def tts(): return [json.loads(e["params"]["request"].get("postData") or "{}").get("text") for e in reqs("/api/tts")]
        async def setup():
            # Muted only from here: a segment the real detector opened on the fake mic before
            # this (after a reload) would show "Still listening" once hands-free is on.
            await c.ev("window.__fvNoVad = true; __fv.state.seg = null; true")
            await c.ev("""(()=>{ window.__chimes=[]; const f=__fv.cues.chime.bind(__fv.cues); __fv.cues.chime=(n,o)=>{__chimes.push(n); return f(n,o)}; __fv.state.talkMuted=false; return true})()""")
            await c.ev("(()=>{const b=[...document.querySelectorAll('#sessionList button.session')].find(b=>b.getAttribute('aria-disabled')==='false'); b && b.click(); return !!b})()")
            await asyncio.sleep(1.5)
            await c.ev("__fv.state.stream && (__fv.state.stream.notifySend=()=>{}); true")
        async def inject(text, sec=1.2, **stats):
            hear(text)
            await c.ev("__fv.inject(%s, %s); true" % (sec, json.dumps(stats)))
            await asyncio.sleep(1.2)
        async def typed(text):
            await c.ev("(()=>{const i=document.getElementById('typeInput'); i.value=%s; document.getElementById('typeForm').requestSubmit(); return true})()" % json.dumps(text))
            await asyncio.sleep(1.2)
        S = "[document.getElementById('micLabel').textContent, document.getElementById('micBtn').dataset.standby, document.getElementById('statusText').textContent, !!__fv.state.dict, __fv.state.activeId, __fv.state.micOn, __fv.state.standby]"
        await setup()
        hear("")

        # 1) enter standby by voice command
        await c.ev("__fv.enterStandby('test'); true")
        for _ in range(150):  # until the mic is up (a loaded Mac starts it late), 15 s at most
            await asyncio.sleep(0.1)
            st = await c.ev(S)
            if st[0] == WAIT and st[5]: break
        await asyncio.sleep(0.3)
        st = await c.ev(S)
        check("Waiting for Hey listens for wake phrases: dim indicator, pill says the same", st[0] == WAIT and st[1] == "true" and st[2] == WAIT and st[5] and st[6], st)
        tg = await c.ev("__fv.currentWakeTargets().map(t=>t.label)")
        check("wake targets from the roster, operator first", tg[:1] == ["Operator"] and "AtlasBot" in tg, tg)

        # 2) no match: nothing sent, nothing spoken, no text shown
        s0, t0, n0 = len(sends()), len(tts()), len(reqs("/api/stt"))
        await c.ev("__chimes.length=0; true")
        await inject("I was talking about the poster colours")
        body = await c.ev("document.getElementById('transcript').textContent")
        check("no match: one wake check, nothing sent or spoken, nothing shown", len(reqs("/api/stt")) == n0 + 1 and len(sends()) == s0 and len(tts()) == t0
              and "poster" not in body and (await c.ev("__chimes.length")) == 0 and (await c.ev(S))[0] == WAIT, [len(reqs("/api/stt")) - n0, sends()[s0:], tts()[t0:]])

        # 3) the gate: too short or weak never reaches the bridge; a long clip is checked once (its first seconds)
        n0 = len(reqs("/api/stt"))
        await inject("Hey AtlasBot", sec=0.3)
        await inject("Hey AtlasBot", sec=1.2, meanProb=0.4)
        check("gate: short and weak clips are not checked", len(reqs("/api/stt")) == n0 and not (await c.ev("!!__fv.state.dict")), len(reqs("/api/stt")) - n0)
        await inject("I was telling them a long story about the trail map and the river loop", sec=6)
        check("gate: a long clip without a wake phrase: one check of its start, nothing opened", len(reqs("/api/stt")) == n0 + 1 and not (await c.ev("!!__fv.state.dict")) and len(sends()) == s0, len(reqs("/api/stt")) - n0)

        # 4) wake match: tone, switch, dictation window; nothing spoken
        t0 = len(tts())
        await inject("Hey atlas bot.")
        await asyncio.sleep(1)
        st = await c.ev(S)
        check("'Hey atlas bot': wake tone, switched to AtlasBot, dictation open, only its name spoken (blindname.js)",
              "wake" in (await c.ev("__chimes.slice()")) and st[4] == RB and st[3] and st[0] == "Message to AtlasBot" and tts()[t0:] == [(await c.ev('import(new URL("blindname.js", document.baseURI).href).then((m) => Object.fromEntries(__fv.state.sessions.map((s) => s.name || s.summary || "").filter(Boolean).map((n) => [n, m.nameLine(n)])))'))["AtlasBot"]], [st, await c.ev("__chimes.slice()"), tts()[t0:]])

        # 5) a short pause does not send; parts accumulate live; 2.5 s of silence sends the whole message
        s0 = len(sends())
        await asyncio.sleep(2)  # the greeting plays out
        await inject("Check the word count")
        await inject("and the survey data.")  # about 1.2 s later: shorter than the send pause
        draft = await c.ev("(document.getElementById('wakeDraft')||{}).textContent")
        check("dictation spans short pauses and shows the parts live", len(sends()) == s0 and draft == "Check the word count and the survey data.", [draft, sends()[s0:]])
        await c.ev("__chimes.length=0; true")
        await asyncio.sleep(2.5)
        st = await c.ev(S + ".concat([__fv.state.followUp && __fv.state.followUp.sid])")
        check("2.5 s of silence sends one message to AtlasBot, soft tick, follow-up window open",
              sends()[s0:] == [(RB, "Check the word count and the survey data.")] and not st[3] and st[7] == RB and st[0] == "Follow-up to AtlasBot?" and "received" in (await c.ev("__chimes.slice()")), [sends()[s0:], st, await c.ev("__chimes.slice()")])
        # 5b) speaking again within 5 s of the tick: a follow-up to the same agent, same pause rule
        await inject("And the sources.")
        st = await c.ev(S)
        check("follow-up within the window: a message to AtlasBot opens", st[3] and st[0] == "Follow-up to AtlasBot", st)
        await asyncio.sleep(3)
        check("follow-up sent to AtlasBot on the pause", sends()[s0:] == [(RB, "Check the word count and the survey data."), (RB, "And the sources.")], sends()[s0:])
        await asyncio.sleep(5.5)
        st = await c.ev(S + ".concat([!!__fv.state.followUp])")
        check("after the window: back to Waiting for Hey, no follow-up", st[0] == WAIT and not st[3] and not st[7], st)
        await inject("I wonder where the map scans went")
        await asyncio.sleep(1)
        check("after the window, speech without a wake phrase sends nothing", len(sends()) == s0 + 2 and not (await c.ev("!!__fv.state.dict")), sends()[s0:])

        # 6) text after the wake phrase starts the message; a closing phrase sends at once and is not sent
        s0 = len(sends())
        await inject("Hey operator, what's open, that's all.")
        await asyncio.sleep(0.3)  # well before the 2.5 s pause
        check("'Hey operator, what's open, that's all' sends \"what's open\" to the operator at once", sends()[s0:] == [(OP, "what's open")], sends()[s0:])
        await asyncio.sleep(6)  # let the follow-up window close
        # 6b) a long first breath: "Hey AtlasBot, <more than 4 s>" wakes and every word is the message
        s0, n0 = len(sends()), len(reqs("/api/stt"))
        await inject("Hey AtlasBot, look at last week's overdue list and tell me how it compares with this one", sec=6)
        await asyncio.sleep(3)
        check("long first breath: prefix check, whole clip, sent whole on the pause", sends()[s0:] == [(RB, "look at last week's overdue list and tell me how it compares with this one")] and len(reqs("/api/stt")) == n0 + 2, [sends()[s0:], len(reqs("/api/stt")) - n0])
        await asyncio.sleep(6)

        # 7) manual policy (the seam for a "send it" mode): long silence asks "Send or cancel?"; "cancel" drops it
        MANUAL = "__fv.state.dict && (__fv.state.dict.policy = {name: 'manual', pauseMs: 0, followUpMs: 0, decide: () => 'wait'}); true"
        await c.ev("__fv.wakeCfg.silenceSec = 2; true")
        s0, t0 = len(sends()), len(tts())
        await asyncio.sleep(3.2)  # past the 3 s dedupe for the operator
        await inject("Hey AtlasBot")
        await c.ev(MANUAL)
        await inject("remind me to relabel shelf four")
        await asyncio.sleep(3.5)
        lab = await c.ev(S)
        check("silence: asks 'Send or cancel?' by voice", "Send it, or cancel?" in tts()[t0:] and lab[0] == "Send or cancel?", [tts()[t0:], lab])
        await inject("Cancel.", sec=0.6)
        await asyncio.sleep(1)
        body = await c.ev("document.getElementById('statusFlash').textContent")  # a momentary confirmation, not a transcript line
        st = await c.ev(S)
        check("answer 'cancel': nothing sent, back to standby", len(sends()) == s0 and "Cancelled" in body and st[0] == WAIT, [sends()[s0:], st, body])

        # 8) "never mind" during dictation drops it
        await c.ev("__fv.wakeCfg.silenceSec = 20; true")
        s0 = len(sends())
        await asyncio.sleep(3.2)
        await inject("Hey operator")
        await inject("draft a long note about the spring issue")
        await inject("Never mind.", sec=0.7)
        await asyncio.sleep(1)
        st = await c.ev(S)
        check("'never mind' cancels the message", len(sends()) == s0 and not st[3] and st[0] == WAIT, [sends()[s0:], st])

        # 9) no answer to the prompt: the words wait in the text field, unsent
        await c.ev("__fv.wakeCfg.silenceSec = 2; true")
        s0 = len(sends())
        await asyncio.sleep(3.2)
        await inject("Hey operator")
        await c.ev(MANUAL)
        await inject("note one")
        await asyncio.sleep(10)
        field = await c.ev("document.getElementById('typeInput').value")
        check("no answer: kept in the text field, not sent", len(sends()) == s0 and field == "note one" and (await c.ev(S))[0] == WAIT, [field, sends()[s0:]])
        await c.ev("document.getElementById('typeInput').value=''; __fv.wakeCfg.silenceSec = 20; true")

        # 10) a tap toggles Mic off and Waiting for Hey
        async def tap():
            # The button's keyboard activation runs the same tap logic. A CDP touch can take
            # over 250 ms under load and become a hold (fake-mic audio sent as a message).
            hear("")
            await c.ev("document.getElementById('micBtn').click(); true")
            await asyncio.sleep(0.8)
        # A tap toggles Mic off and Waiting for Hey and never enters hands-free.
        await tap()
        st = await c.ev(S); off = await c.ev("__fv.state.voiceOff")
        check("tap in Waiting for Hey: Mic off, the mic released, not hands-free", st[0] == "Mic off" and off and not st[5], [st, off])
        await tap()
        st = await c.ev(S); off = await c.ev("__fv.state.voiceOff")
        check("tap in Mic off: back to Waiting for Hey, mic on", st[0] == WAIT and not off and st[5] and st[6], [st, off])
        s0 = len(sends())

        # 11) survives a reload
        await c.call("Page.reload"); await asyncio.sleep(5)
        await setup()
        st = await c.ev(S)
        check("standby survives a reload", st[0] == WAIT and st[5] and st[6], st)

        # 12) voice commands between Waiting for Hey and hands-free (after "Hey Command")
        await typed("Hey Command, hands-free")
        await asyncio.sleep(1)
        st = await c.ev(S)
        check("'hands-free' leaves Waiting for Hey, keeps listening", st[0] == HF and not st[6] and st[5], st)
        await typed("Hey Command, stop hands-free")
        await asyncio.sleep(2)
        st = await c.ev(S)
        check("'stop hands-free' returns to Waiting for Hey, mic still listening for wake phrases", st[0] == WAIT and st[6] and st[5], st)
        await typed("standby listening")
        await asyncio.sleep(1)
        check("'standby listening' is no longer a command (sent as text)", (await c.ev(S))[0] == WAIT and sends()[-1][1] == "standby listening", sends()[-1:])
        await typed("Hey Command, hands-free")
        await asyncio.sleep(1)

        # 13) hands-free honours a wake phrase: switch, stay hands-free, text after the name is the first message
        s0 = len(sends())
        await c.ev("__chimes.length=0; true")
        await asyncio.sleep(3.2)
        await inject("Hey AtlasBot, what did you find?")
        await asyncio.sleep(1)
        st = await c.ev(S)
        check("hands-free wake + text: tone, switched, stays hands-free, text sent to the new session only", st[4] == RB and st[5] and not st[6] and not st[3] and st[0] == HF and sends()[s0:] == [(RB, "what did you find?")] and "wake" in await c.ev("__chimes"), [st, sends()[s0:]])
        s0 = len(sends())
        await inject("Hey operator")
        await asyncio.sleep(1)
        st = await c.ev(S)
        check("hands-free 'Hey operator' from a bot returns to the operator, nothing sent", st[4] == OP and st[5] and not st[6] and not st[3] and len(sends()) == s0, [st, sends()[s0:]])
        await asyncio.sleep(3.2)
        await inject("Hey AtlasBot, let's talk")
        await asyncio.sleep(1)
        st = await c.ev(S + ".concat([__fv.state.convo])")
        check("hands-free wake + opener: switched, nothing sent, still plain hands-free", st[4] == RB and st[5] and not st[6] and not st[7] and len(sends()) == s0, [st, sends()[s0:]])
        await inject("I told him hey operator what is up with the build")
        await asyncio.sleep(1)
        st = await c.ev(S)
        check("wake phrase mid-sentence is ordinary text: sent to the current session, no switch", st[4] == RB and sends()[s0:] == [(RB, "I told him hey operator what is up with the build")], [st, sends()[s0:]])
        s0 = len(sends())
        await inject("Hey operator, how is the build", meanProb=0.3)
        await asyncio.sleep(1)
        st = await c.ev(S)
        check("weak detector evidence: the wake phrase is ordinary text, no switch", st[4] == RB and sends()[s0:] == [(RB, "Hey operator, how is the build")], [st, sends()[s0:]])
        s0 = len(sends())
        await asyncio.sleep(3.2)
        await inject("Hey operator, what's open")
        await asyncio.sleep(1)
        st = await c.ev(S)
        check("hands-free wake + text to the operator: sent there, still hands-free", st[4] == OP and st[5] and sends()[s0:] == [(OP, "what's open")], [st, sends()[s0:]])

        # 14) conversation: "Hey X, let's talk" from standby -> hands-free that stays on
        C = S + ".concat([__fv.state.convo])"
        await c.ev("__fv.enterStandby('test'); true")
        await asyncio.sleep(2)
        s0 = len(sends())
        await asyncio.sleep(3.2)
        await inject("Hey operator, let's talk.")
        await asyncio.sleep(1.5)
        st = await c.ev(C)
        check("'Hey operator, let's talk': switched, hands-free conversation, nothing sent", st[4] == OP and st[5] and not st[6] and st[7] and not st[3] and st[0] == HF and len(sends()) == s0, [st, sends()[s0:]])
        await inject("How is the build going?")
        await asyncio.sleep(1)
        await inject("And the tests?")
        await asyncio.sleep(1)
        check("in the conversation every utterance is sent (no end phrase)", [t for _, t in sends()[s0:]] == ["How is the build going?", "And the tests?"], sends()[s0:])
        await inject("That's all for now.", sec=1)
        await asyncio.sleep(1.5)
        st = await c.ev(C)
        check("'that's all for now' returns to standby listening, not sent", st[0] == WAIT and st[6] and not st[7] and len(sends()) == s0 + 2, [st, sends()[s0 + 2:]])
        # opener with a first message, then "standby" (not voice off)
        await asyncio.sleep(3.2)
        await inject("Hey AtlasBot, let's talk, what did you find?", sec=2.5)
        await asyncio.sleep(1.5)
        st = await c.ev(C)
        check("'Hey AtlasBot, let's talk, what did you find?': conversation, first message sent", st[4] == RB and st[7] and sends()[-1] == (RB, "what did you find?"), [st, sends()[-1:]])
        await inject("Standby.", sec=0.6)
        await asyncio.sleep(1.5)
        st = await c.ev(C + ".concat([document.body.classList.contains('voice-off')])")
        check("'standby' in a conversation goes to standby listening (not voice off)", st[0] == WAIT and st[6] and not st[7], st)
        # without an opener: still the single-message window
        await asyncio.sleep(3.2)
        await inject("Hey AtlasBot, add the new arrivals")
        await asyncio.sleep(2.5)
        st = await c.ev(C)
        check("without an opener: one message on the pause, no conversation", sends()[-1] == (RB, "add the new arrivals") and not st[7], [st, sends()[-1:]])
        await asyncio.sleep(5.5)  # the follow-up window closes

        # 15) control words only as the final words; "over" + 2 s silence in hands-free -> standby
        await asyncio.sleep(3.2)
        await inject("Hey operator, let's talk.")
        await asyncio.sleep(1.5)
        s0 = len(sends())
        await inject("Put the server on standby later today please")
        await asyncio.sleep(1)
        st = await c.ev(C)
        check("'standby' mid-sentence is ordinary text: sent, conversation goes on", sends()[s0:] == [(OP, "Put the server on standby later today please")] and st[7] and st[0] == HF, [sends()[s0:], st])
        await inject("Check the logs, that's all for now.", sec=2)
        await asyncio.sleep(1.5)
        st = await c.ev(C)
        check("'..., that's all for now' sends the words before it, then standby", sends()[s0 + 1:] == [(OP, "Check the logs")] and st[0] == WAIT and not st[7], [sends()[s0 + 1:], st])
        await typed("Hey Command, hands-free")
        await asyncio.sleep(1.5)
        s0 = len(sends())
        await inject("Game over is the title")
        await asyncio.sleep(3)
        st = await c.ev(C)
        check("'over' mid-sentence: sent as is, still hands-free", sends()[s0:] == [(OP, "Game over is the title")] and st[0] == HF, [sends()[s0:], st])
        await inject("Check the deploy, over.")
        await asyncio.sleep(0.3)
        await inject("and the tests")
        await asyncio.sleep(3)
        st = await c.ev(C)
        check("'over' then more speech within 2 s: stays hands-free", sends()[s0 + 1:] == [(OP, "Check the deploy"), (OP, "and the tests")] and st[0] == HF, [sends()[s0 + 1:], st])
        await inject("That is everything, over.")
        await asyncio.sleep(3.5)
        st = await c.ev(C)
        check("'over' then 2 s of silence: sent, back to standby", sends()[-1] == (OP, "That is everything") and st[0] == WAIT, [sends()[-1:], st])

        # 16) Settings: phrases listed, end phrases editable
        await c.ev("document.getElementById('settingsBtn').click(); true")
        await asyncio.sleep(1)
        sset = await c.ev("[document.getElementById('wakePhraseList').textContent, document.getElementById('endPhrases').value, document.getElementById('wakeSilenceOut').textContent, document.getElementById('leavePhrases').value, document.getElementById('wakeSendPauseOut').textContent]")
        check("Settings: wake phrases, end phrases, silence, leave phrases, send pause", "Hey Operator" in sset[0] and "Hey AtlasBot" in sset[0] and sset[1] == "send it, over, that's all, end message" and sset[2] == "20 s" and sset[3] == "standby, that's all for now" and sset[4] == "2.5 s", sset)
        hear(None)  # back to the mock's own lines for the other checks
        errs = [e["params"]["exceptionDetails"].get("exception", {}).get("description") for e in c.events if e["method"] == "Runtime.exceptionThrown"]
        check("no page exceptions", not errs, errs[:2])
        print("ALL PASS" if ok else "SOME FAILED", flush=True)
asyncio.run(main())
