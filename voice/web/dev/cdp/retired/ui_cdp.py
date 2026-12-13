# RETIRED 2026-11-12 (checks-tell-truth): tests the speed cluster, #voiceToggle and #speedRange,
# removed when voice and speed moved into the session menu (4ea9462) and the transport bar came
# (7925ec3). Covered now by web/tests/transport.check.mjs and voicepicker.check.mjs. Kept for
# reference; run.sh does not run it.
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
        S = ["The build passed on the second try.", "Two tests were flaky and I reran them.", "Should I open an issue for the flaky ones?"]
        await reply("u1", S); await quiet()
        await reply("u2", ["Second reply, a little longer so the bubble is taller than one line, to see the column hold."]); await quiet()
        # ---- item 1: replay button in the right column, same column as the pinned cluster
        geo = await c.ev("""(()=>{const t=document.getElementById('transcript').getBoundingClientRect();
           return [...document.querySelectorAll('#transcript .msg.assistant .replay-btn')].map(b=>{const r=b.getBoundingClientRect(); return {cx:Math.round(r.x+r.width/2), right:Math.round(r.right), tr:Math.round(t.right), w:Math.round(r.width), vis:getComputedStyle(b).visibility}})})()""")
        check("each reply bubble has a play button in the right column", len(geo) >= 2 and all(g["right"] <= g["tr"] and g["cx"] > g["tr"] - 60 for g in geo), geo)
        xs = {g["cx"] for g in geo}
        check("all play buttons share one column", len(xs) == 1, xs)
        n0 = len(tts())
        r = await c.ev("(()=>{const b=document.querySelector('#transcript .msg.assistant[data-turn-id=u1] .replay-btn'); b.scrollIntoView({block:'center'}); const q=b.getBoundingClientRect(); return [q.x+q.width/2,q.y+q.height/2]})()")
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": r[0], "y": r[1]}])
        await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        await asyncio.sleep(1.0)
        cl = await c.ev("""(()=>{const k=document.getElementById('speakCtl'); if(!k||k.hidden) return null; const r=k.getBoundingClientRect(); const s=k.querySelector('.sc-stop').getBoundingClientRect(); return {cx:Math.round(r.x+r.width/2), stopcx:Math.round(s.x+s.width/2), rate:k.querySelector('.sc-rate').textContent}})()""")
        col = (await c.ev("(()=>{const r=document.querySelector('#transcript .msg.assistant[data-turn-id=u2] .replay-btn').getBoundingClientRect(); return Math.round(r.x+r.width/2)})()"))
        check("playing: cluster sits in the same column as the buttons", cl and abs(cl["cx"] - col) <= 3, [cl, col])
        playing = await c.ev("__fv.queue.isActive")
        check("tap on a bubble button starts the replay", playing and len(tts()) > n0, playing)
        await c.ev("document.querySelector('#speakCtl .sc-stop').click(); true")
        await asyncio.sleep(0.5)
        check("the cluster stop button stops it", not await c.ev("__fv.queue.isActive"), "")
        # ---- item 2: temporary speed starts from the configured speed
        await c.ev("__fv.state.voiceBy[__fv.state.activeId] = {...__fv.state.voiceBy[__fv.state.activeId], voice:(__fv.state.voiceBy[__fv.state.activeId]||{}).voice, speed:1.3}; true")
        await c.ev("document.querySelector('#transcript .msg.assistant[data-turn-id=u1] .replay-btn').click(); true")
        await asyncio.sleep(1.0)
        lab = lambda: c.ev("document.querySelector('#speakCtl .sc-rate').textContent")
        check("cluster shows the configured 1.3x", await lab() == "1.3x", await lab())
        pr = lambda: c.ev("Math.round(__fv.queue.audio.playbackRate*100)/100")
        await c.ev("document.querySelector('#speakCtl .sc-fast').click(); true")
        check("plus steps from 1.3x", await lab() == "1.55x", await lab())
        await c.ev("document.querySelector('#speakCtl .sc-slow').click(); document.querySelector('#speakCtl .sc-slow').click(); true")
        check("minus steps from there", await lab() == "1.05x", await lab())
        await c.ev("__fv.queue.flush(); true"); await asyncio.sleep(0.3)
        # live change of the setting while nothing is touched
        await c.ev("document.querySelector('#transcript .msg.assistant[data-turn-id=u2] .replay-btn').click(); true")
        await asyncio.sleep(1.0)
        check("a new reply starts at the configured 1.3x", await lab() == "1.3x", await lab())
        await c.ev("(()=>{const id=__fv.state.activeId; __fv.state.voiceBy[id]={...__fv.state.voiceBy[id], speed:1.6}; return true})()")
        await c.ev("__fv.queue.flush(); true"); await asyncio.sleep(0.3)
        await c.ev("document.querySelector('#transcript .msg.assistant[data-turn-id=u1] .replay-btn').click(); true")
        await asyncio.sleep(1.0)
        check("a speed changed meanwhile is read live (1.6x)", await lab() == "1.6x", await lab())
        await c.ev("__fv.queue.flush(); true"); await asyncio.sleep(0.3)
        await c.ev("document.querySelector('#transcript .msg.assistant[data-turn-id=u2] .replay-btn').click(); true")
        await asyncio.sleep(1.0)
        # the setting changes in the panel while this (already synthesized at 1.6x) reply plays
        await c.ev("(()=>{const r=document.getElementById('speedRange'); r.value='1.9'; r.dispatchEvent(new Event('input',{bubbles:true})); return true})()")
        await asyncio.sleep(0.3)
        pb = await pr()
        check("panel change while playing: cluster 1.9x, audio at 1.9/1.6", await lab() == "1.9x" and abs(pb - 1.19) < 0.02, [await lab(), pb])
        await c.ev("(()=>{const r=document.getElementById('speedRange'); r.value='1.6'; r.dispatchEvent(new Event('input',{bubbles:true})); return true})()")
        await c.ev("__fv.queue.flush(); true"); await asyncio.sleep(0.3)
        await c.ev("document.querySelector('#transcript .msg.assistant[data-turn-id=u1] .replay-btn').click(); true")
        await asyncio.sleep(1.0)
        # slide on the Voice and speed bar
        bx = await c.ev("(()=>{const b=document.getElementById('voiceToggle').getBoundingClientRect(); return [b.x+b.width/2,b.y+b.height/2]})()")
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": bx[0], "y": bx[1]}])
        for i in range(1, 6):
            await asyncio.sleep(0.04)
            await c.call("Input.dispatchTouchEvent", type="touchMove", touchPoints=[{"x": bx[0] + 15 * i, "y": bx[1]}])
        await asyncio.sleep(0.2)
        mid = await c.ev("document.getElementById('voiceCurrent').textContent")
        check("slide starts from the configured speed (1.6 + 0.75 = 2.35x, 75 px)", mid.startswith("2.35x") and abs(await pr() - 2.35 / 1.6) < 0.02, [mid, await pr()])
        await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        await asyncio.sleep(0.5)
        aft = await c.ev("document.getElementById('voiceCurrent').textContent")
        check("release shows the configured speed again", "1.6" in aft, aft)
        check("and the cluster is back at 1.6x", await lab() == "1.6x", await lab())
        await c.ev("__fv.queue.flush(); true")
        await c.ev("(()=>{const r=document.getElementById('speedRange'); r.value='1.1'; r.dispatchEvent(new Event('input',{bubbles:true})); return true})()"); await asyncio.sleep(0.6)  # the mock keeps it
        # ---- panel change while a reply plays: live, no "Hi Casey" sample
        await reply("u3", ["First sentence of a longer reply.", "Second sentence of the longer reply.", "Third sentence of the longer reply.", "Fourth sentence of the longer reply."])
        await asyncio.sleep(0.4)
        def ttsall(): return [json.loads(e["params"]["request"].get("postData") or "{}") for e in c.events
                              if e["method"] == "Network.requestWillBeSent" and e["params"]["request"]["url"].endswith("/api/tts")]
        t0 = len(ttsall())
        newv = await c.ev("(()=>{const sel=document.getElementById('voiceSelect'); const cur=sel.value; const o=[...sel.options].find(o=>o.value!==cur); sel.value=o.value; sel.dispatchEvent(new Event('change',{bubbles:true})); return o.value})()")
        await asyncio.sleep(0.6)
        after = ttsall()[t0:]
        check("voice change while playing: no preview sample", not any("Hi Casey" in x.get("text", "") for x in after), [x.get("text") for x in after])
        check("playback keeps going", await c.ev("__fv.queue.isActive"), "")
        check("upcoming sentences refetched in the new voice", any(x.get("voice") == newv for x in after) , [(x.get("text", "")[:12], x.get("voice")) for x in after])
        await quiet()
        n_after = len(ttsall())
        await c.ev("document.getElementById('previewBtn').click(); true"); await asyncio.sleep(0.8)
        check("with nothing playing the preview sample plays", any("Hi Casey" in x.get("text", "") for x in ttsall()[n_after:]), "")
        await quiet()
        # ---- discard bar above the mic button (overlay), mic button width constant
        await c.ev("__fv.state.micOn = true; __fv.state.voiceOff = false; true")
        M = "(()=>{const m=document.getElementById('micBtn').getBoundingClientRect(), t=document.getElementById('transcript').getBoundingClientRect(), b=document.getElementById('cancelBtn'), r=b.getBoundingClientRect(); return {mw:Math.round(m.width*10)/10, mh:Math.round(m.height), ty:Math.round(t.top), th:Math.round(t.height), show:b.classList.contains('show'), text:b.textContent, bh:Math.round(r.height), bb:Math.round(r.bottom), mt:Math.round(m.top)}})()"
        idle = await c.ev(M)
        await c.ev("__fv.state.seg = {lastSpeech: performance.now()}; __fv.renderCancel(); true"); await asyncio.sleep(0.4)
        sp = await c.ev(M)
        check("speech: bar reads 'Listening, tap to discard', tall enough, just above the mic", sp["show"] and sp["text"] == "Listening, tap to discard" and sp["bh"] >= 44 and sp["bb"] <= sp["mt"], sp)
        await c.ev("__fv.renderCountdown(1500); true"); await asyncio.sleep(0.4)
        cd = await c.ev(M)
        check("countdown: 'Sending in 2, tap to cancel'", cd["show"] and cd["text"] == "Sending in 2, tap to cancel", cd["text"])
        await c.ev("__fv.renderCountdown(600); true")
        check("countdown: ... then 1", (await c.ev(M))["text"] == "Sending in 1, tap to cancel", "")
        check("mic button width and the transcript layout never change", len({idle["mw"], sp["mw"], cd["mw"]}) == 1 and idle["mh"] == sp["mh"] == cd["mh"] and idle["th"] == sp["th"] == cd["th"] and idle["ty"] == cd["ty"], [idle, sp, cd])
        r = await c.ev("(()=>{const b=document.getElementById('cancelBtn').getBoundingClientRect(); return [b.x+b.width/2,b.y+b.height/2]})()")
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": r[0], "y": r[1]}])
        await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        await asyncio.sleep(0.5)
        after = await c.ev(M)
        check("tap during the countdown discards the utterance and the bar slides away", not after["show"] and await c.ev("__fv.state.seg === null"), after)
        await c.ev("__fv.state.seg = {lastSpeech: performance.now()}; __fv.renderCancel(); true"); await asyncio.sleep(0.4)
        r = await c.ev("(()=>{const b=document.getElementById('cancelBtn').getBoundingClientRect(); return [b.x+b.width/2,b.y+b.height/2]})()")
        await c.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": r[0], "y": r[1]}])
        await c.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
        await asyncio.sleep(0.5)
        after = await c.ev(M)
        check("tap during speech discards it", not after["show"] and await c.ev("__fv.state.seg === null") and after["mw"] == idle["mw"], after)
        await c.ev("__fv.state.micOn = false; true")
        # ---- only the active session speaks: others are held, a chip, urgent breaks through once
        sess = await c.ev("(()=>{const a=__fv.state.activeId; const o=__fv.state.sessions.find(s=>s.session_id!==a&&s.attachable!==false); return [a,o.session_id,o.name]})()")
        act, oth, othname = sess
        n0 = len(ttsall())
        await c.ev(f"__fv.otherSessionReply({{sid:{json.dumps(oth)}, turn_id:'bg1', index:0, text:'The export finished with no errors.'}}); __fv.otherSessionReply({{sid:{json.dumps(oth)}, turn_id:'bg1', index:1, text:'Second held sentence.'}}); true")
        await asyncio.sleep(1.0)
        chip = await c.ev("(()=>{const c=document.querySelector('#heldChips .held-chip'); if(!c) return null; const r=c.getBoundingClientRect(); return {text:c.textContent, h:Math.round(r.height), top:Math.round(r.top)}})()")
        check("non-active reply: held, not spoken", len(ttsall()) == n0 and not await c.ev("__fv.queue.isActive"), len(ttsall()) - n0)
        check("chip shows '<name> has something' and the first sentence", chip and "has something" in chip["text"] and "The export finished" in chip["text"] and chip["h"] >= 44, chip)
        # priority 3 while NOT hands-free: chime and banner, never speech
        await c.ev("__fv.state.micOn = false; true")
        n4 = len(ttsall())
        await c.ev(f"__fv.otherSessionReply({{sid:{json.dumps(oth)}, turn_id:'bg3', index:0, text:'Not hands-free alert.', priority:3}}); true")
        await asyncio.sleep(0.8)
        check("priority 3 outside hands-free: banner, no speech", len(ttsall()) == n4 and await c.ev("(()=>{const b=document.getElementById('alertBanner'); return !!b && !b.hidden})()"), len(ttsall()) - n4)
        await c.ev("__fv.state.micOn = true; __fv.state.micHealth = 'ok'; true")
        n0 = len(ttsall())
        await c.ev(f"__fv.otherSessionReply({{sid:{json.dumps(oth)}, turn_id:'bg2', index:0, text:'Urgent: the build is down.', priority:3}}); __fv.otherSessionReply({{sid:{json.dumps(oth)}, turn_id:'bg2', index:1, text:'More about the build.', priority:3}}); true")
        await asyncio.sleep(1.2)
        sp = [x.get("text") for x in ttsall()[n0:]]
        check("urgent breaks through once (its first sentence only)", sp == ["Urgent: the build is down."], sp)
        check("priority 3 shows a banner", await c.ev("(()=>{const b=document.getElementById('alertBanner'); return !!b && !b.hidden && b.textContent.includes('build is down')})()"), "")
        await quiet()
        # priority 0 leaves no chip; 1 is a silent chip; 2 chimes but never speaks
        n2 = len(ttsall())
        await c.ev(f"__fv.otherSessionReply({{sid:{json.dumps(oth)}, turn_id:'p0', text:'log only', priority:0}}); __fv.otherSessionReply({{sid:{json.dumps(oth)}, turn_id:'p2', text:'A question that blocks me.', priority:2}}); true")
        await asyncio.sleep(0.8)
        held = await c.ev(f"(__fv.state.sessionHeld[{json.dumps(oth)}]||[]).map(x=>x.text)")
        check("priority 0 is not held; priority 2 is held silently", "log only" not in held and "A question that blocks me." in held and len(ttsall()) == n2, held)
        n1 = len(ttsall())
        await c.ev("document.querySelector('#heldChips .held-chip').click(); true")
        await asyncio.sleep(1.5); await quiet(30)
        sp = [x.get("text") for x in ttsall()[n1:]]
        check("tap switches there and plays the held batch, no preface", await c.ev("__fv.state.activeId") == oth and not any("From earlier" in (x or "") for x in sp) and "The export finished with no errors." in sp and "Second held sentence." in sp and "More about the build." in sp and "Urgent: the build is down." not in sp, sp)
        check("chip is gone after the batch", await c.ev("!document.querySelector('#heldChips .held-chip')"), "")
        await quiet(10)
        # ---- markdown in reply bubbles; speech keeps the plain sentences
        MD = "Here is the scale.\n\n| Level | Meaning |\n|---|---|\n| 0 | log **only** |\n| 3 | break through |\n\n- first `item`\n- second item\n\n1. one\n2. two"
        n3 = len(ttsall())
        await c.ev(f"""(()=>{{const s=__fv.state.stream; s.onEvent({{type:'turn_start',turn_id:'md1'}}); s.onEvent({{type:'sentence',turn_id:'md1',index:0,text:'Here is the scale.'}}); s.onEvent({{type:'turn_end',turn_id:'md1',text:{json.dumps(MD)}}}); return true}})()""")
        await quiet()
        dom = await c.ev("(()=>{const m=document.querySelector('#transcript .msg.assistant[data-turn-id=md1]'); return {table:m.querySelectorAll('table th').length, rows:m.querySelectorAll('tbody tr').length, strong:!!m.querySelector('td strong'), ul:m.querySelectorAll('ul li').length, ol:m.querySelectorAll('ol li').length, code:!!m.querySelector('li code'), raw:m.textContent.includes('**')||m.textContent.includes('|---')}})()")
        check("bubble renders table, bold, bullets, numbered list, inline code", dom == {"table": 2, "rows": 2, "strong": True, "ul": 2, "ol": 2, "code": True, "raw": False}, dom)
        check("speech reads the plain sentence", [x.get("text") for x in ttsall()[n3:]] == ["Here is the scale."], [x.get("text") for x in ttsall()[n3:]])
        await c.ev("document.querySelector('#transcript .msg.assistant[data-turn-id=md1] .replay-btn').click(); true")
        await asyncio.sleep(0.6); await quiet(15)
        check("after a replay the formatting is back", await c.ev("!!document.querySelector('#transcript .msg.assistant[data-turn-id=md1] table')"), "")
        # ---- header: no "voice ok", the usage pill is never clipped
        await c.ev("document.getElementById('quotaPill').textContent='7d 32% \u00b7 ctx 26%'; true")
        hd = await c.ev("(()=>{const p=document.getElementById('quotaPill'), h=document.getElementById('health'), r=p.getBoundingClientRect(); return {clip:p.scrollWidth>p.clientWidth+1, right:Math.round(r.right), vw:innerWidth, hidden:h.hidden || getComputedStyle(h).display==='none', htext:h.textContent}})()")
        check("usage pill shows both percentages in full on the phone", not hd["clip"] and hd["right"] <= hd["vw"], hd)
        check("healthy voice service shows nothing in the header", hd["hidden"] and hd["htext"] == "", hd)
        # ---- switch commands: each phrasing connects; the client says "<name> speaking." in that session's voice, sends nothing
        tgt = await c.ev("(()=>{const s=__fv.state.sessions.find(s=>s.session_id!==__fv.state.activeId && s.attachable!==false); return [s.session_id, s.name]})()")
        other = await c.ev(f"__fv.state.sessions.find(s=>s.session_id!=={json.dumps(tgt[0])}&&s.attachable!==false).name")
        def sends(): return [e for e in c.events if e["method"] == "Network.requestWillBeSent" and e["params"]["request"]["url"].endswith("/send")]
        def ttsreq(): return [json.loads(e["params"]["request"].get("postData") or "{}") for e in c.events
                              if e["method"] == "Network.requestWillBeSent" and e["params"]["request"]["url"].endswith("/api/tts")]
        async def say(text):
            await c.ev(f"(()=>{{const i=document.getElementById('typeInput'); i.value={json.dumps(text)}; document.getElementById('typeForm').requestSubmit(); return true}})()")
            await asyncio.sleep(1.8)
        want_voice = await c.ev(f"__fv.state.voiceBy[{json.dumps(tgt[0])}]?.voice || __fv.state.sessions.find(s=>s.session_id==={json.dumps(tgt[0])}).voice")
        for phrase in ["back to X", "connect me to X", "put X on the line", "get me X", "switch to X", "talk to X", "go to X", "talk to the operator X", "switch to my X"]:
            if "operator" in phrase: continue
            await say("switch to " + other)
            n0, t0 = len(sends()), len(ttsreq())
            text = phrase.replace("X", tgt[1])
            await say(text)
            now = await c.ev("__fv.state.activeId")
            spoke = [x for x in ttsreq()[t0:] if "speaking" in x.get("text", "")]
            check(f"'{text}' switches to the session", now == tgt[0], now)
            check(f"'{text}' speaks '<name> speaking.' in its voice, sends nothing", len(spoke) == 1 and tgt[1] in spoke[0]["text"] and spoke[0].get("voice") == want_voice and len(sends()) == n0, [spoke, want_voice])
        # ---- reload_now from the bridge: waits for a 3 s gap, then reloads (last: it resets the page)
        await c.ev("window.__marker = 1; true")
        await c.ev("__fv.state.stream.onEvent({type:'speak_dummy'}); true")
        await reply("rl1", ["A reply that is playing while the reload request arrives, so it must wait."]); await asyncio.sleep(0.5)
        await c.ev("__fv.state.stream.onEvent({type:'reload_now'}); true")
        await asyncio.sleep(1.0)
        check("reload_now waits while a reply is playing", await c.ev("window.__marker === 1"), "")
        gone = False
        for k in range(100):
            await asyncio.sleep(0.25)
            try: m = await c.ev("window.__marker === 1")
            except Exception: m = False
            if m is False or m is None: gone = True; break
        check("then reloads within seconds of the gap (not 2 minutes)", gone, k)
        errs = [e["params"]["exceptionDetails"].get("exception", {}).get("description") for e in c.events if e["method"] == "Runtime.exceptionThrown"]
        check("no page exceptions", not errs, errs[:2])
        print("ALL PASS" if ok else "SOME FAILED", flush=True)
asyncio.run(main())
