"""Back from another app with the native audio engine (2026-11-09 15:14 freeze).

The page runs with a fake shell (window.fvNative + Capacitor.Plugins.AgentAudio) that
behaves like AgentAudio.swift: capture frames, players that end, starts refused in the
background. The incident order is replayed: hands-free on, hidden, interrupted, capture
stopped "background", the page frozen 22 s (the timer gap), visible while the app is not
active yet (the shell holds starts and plays), a reply clip queued, then the app becomes
active (audioResumed, appActive). Checks: no mic start while hidden, the mic comes back with
one start, the reply plays once, voiceMode stays hands-free. Second run: a shell that never
answers (the old freeze): the stalled reply is kicked at 8 s and plays through WebKit.
"""
import asyncio, json, sys, httpx, websockets

URL = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8031/?mock=1"

FAKE = r"""
(() => {
  let vis = "visible";
  Object.defineProperty(Document.prototype, "visibilityState", { get: () => vis, configurable: true });
  Object.defineProperty(Document.prototype, "hidden", { get: () => vis !== "visible", configurable: true });
  window.__setVis = (v) => { vis = v; document.dispatchEvent(new Event("visibilitychange")); };
  const L = {};
  const F = window.__fake = { calls: [], captureMode: "ok", playMode: "ok", resumeMode: "ok", waiters: [], plays: [], ended: [], slots: {}, frameTimer: null };
  const fire = F.fire = (n, d) => (L[n] || []).forEach((f) => { try { f(d); } catch (e) { console.warn(e); } });
  const silence = btoa(String.fromCharCode(...new Uint8Array(512 * 2 * 3)));
  let seq = 0;
  F.startFrames = () => { if (F.frameTimer) return; F.frameTimer = setInterval(() => fire("frames", { seq: ++seq, t: Date.now(), n: 1536, pcm: silence }), 96); };
  F.stopFrames = () => { clearInterval(F.frameTimer); F.frameTimer = null; };
  const never = () => new Promise(() => {});
  const schedEnd = (id) => { F.plays.push(id); clearTimeout(F.slots[id]); F.slots[id] = setTimeout(() => { F.ended.push(id); fire("player", { id, type: "ended" }); }, 400); };
  F.release = () => F.waiters.splice(0).forEach((f) => f());
  const P = {
    addListener: (n, f) => { (L[n] ||= []).push(f); return Promise.resolve({ remove() {} }); },
    captureStart() {
      F.calls.push(["captureStart", vis]);
      if (F.captureMode === "background") return Promise.reject(Object.assign(new Error("app in background: the mic starts when it is open"), { code: "EBACKGROUND" }));
      if (F.captureMode === "hang") return never();
      if (F.captureMode === "fail") return Promise.reject(Object.assign(new Error("microphone did not start"), { code: "ESTART" }));
      const go = () => { F.startFrames(); fire("state", { type: "captureStarted", why: "capture start", ms: 5 }); return { sampleRate: 16000 }; };
      if (F.captureMode === "wait") return new Promise((ok) => F.waiters.push(() => ok(go())));
      return Promise.resolve(go());
    },
    captureStop() { F.calls.push(["captureStop", vis]); F.stopFrames(); return Promise.resolve(); },
    restart() { F.calls.push(["restart", vis]); return Promise.resolve({}); },
    resume({ why }) {
      F.calls.push(["resume", why]);
      if (F.resumeMode === "hang") return never();
      F.playMode = "ok";
      return Promise.resolve({ rebuilt: ["engine", "players"] });
    },
    setOwner({ native }) { F.calls.push(["setOwner", native]); return Promise.resolve({}); },
    load() { return Promise.resolve({ duration: 0.4 }); },
    play({ id }) {
      F.calls.push(["play", id]);
      if (F.playMode === "hang") return never();
      if (F.playMode === "wait") return new Promise((ok) => F.waiters.push(() => { schedEnd(id); ok({ duration: 0.4 }); }));
      schedEnd(id);
      return Promise.resolve({ duration: 0.4 });
    },
    pause: () => Promise.resolve({ time: 0 }),
    stop: ({ id }) => { clearTimeout(F.slots[id]); return Promise.resolve(); },
    seek: () => Promise.resolve({}), setRate: () => Promise.resolve(), setVolume: () => Promise.resolve(),
    position: () => Promise.resolve({}), status: () => Promise.resolve({}),
  };
  window.Capacitor = { Plugins: { AgentAudio: P } };
  window.__fvHold = { on: false, media: new Set(), paused: new Set(), streams: new Set(), tracks: new Set(), ctxs: new Set(), suspended: new Set(), waiting: [] };
  window.fvNative = {
    platform: "ios", shellBuild: 0, capture: { native: true, version: 1, frameSamples: 512, sampleRate: 16000 },
    interrupted: false, handlesAudioInterruptions: false, haptic() {}, claimAudio() {}, reportRoute() {}, keepAwake() {},
    _emit(type, detail) {
      const d = Object.assign({ type }, detail || {});
      window.dispatchEvent(new CustomEvent("fvnative", { detail: d }));
      if (type === "audioInterrupted") this._hold(true); else if (type === "audioResumed") this._release();
    },
    _hold() { const h = window.__fvHold; this.interrupted = true; h.on = true; for (const el of h.media) if (!el.paused && !el.ended) { el.pause(); h.paused.add(el); } },
    _release() { const h = window.__fvHold; if (!h.on) return; h.on = false; this.interrupted = false; for (const el of h.paused) el.play().catch(() => {}); h.waiting.splice(0).forEach((f) => f()); h.paused.clear(); },
  };
})();
"""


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
        r = await asyncio.wait_for(f, 30)
        if "error" in r: raise RuntimeError(r["error"])
        return r.get("result", {})
    async def ev(s, expr):
        r = await s.call("Runtime.evaluate", expression=expr, awaitPromise=True, returnByValue=True)
        if r.get("exceptionDetails"): return "EXC " + json.dumps(r["exceptionDetails"])[:300]
        return r.get("result", {}).get("value")


ok = True
def check(name, cond, info=""):
    global ok
    ok &= bool(cond)
    print(("PASS " if cond else "FAIL ") + name, "::", info, flush=True)


async def wait_for(c, expr, secs):
    for _ in range(int(secs * 4)):
        if await c.ev(expr): return True
        await asyncio.sleep(0.25)
    return False


async def setup(c):
    await c.call("Page.navigate", url=URL); await asyncio.sleep(4)
    # A phone that has used the mic before: since bf70424 a first launch starts in Mic off.
    await c.ev("localStorage.clear(); localStorage.setItem('fleetvoice.micGranted', 'true'); true"); await c.call("Page.reload"); await asyncio.sleep(4)
    await c.ev("(()=>{const b=[...document.querySelectorAll('#sessionList button.session')].find(b=>b.getAttribute('aria-disabled')==='false'); b && b.click(); return !!b})()")
    await asyncio.sleep(2)
    await c.ev("__fv.startHandsFree().catch(e => String(e)); true")
    on = await wait_for(c, "__fv.state.micOn === true", 25)
    return on


async def go_away(c, freeze_s=22):
    await c.ev("""(() => { __setVis("hidden");
      __fake.fire("state", { type: "interrupted" }); __fake.fire("state", { type: "captureStopped", why: "background" });
      __fake.stopFrames(); fvNative._emit("audioInterrupted", { reason: 0 }); __fake.captureMode = "background"; return true })()""")
    await asyncio.sleep(6)  # checkMic and the mic watchdog run while hidden
    await c.call("Page.setWebLifecycleState", state="frozen")
    await asyncio.sleep(freeze_s)
    await c.call("Page.setWebLifecycleState", state="active")
    await asyncio.sleep(2)  # still hidden: the timer gap is noticed here (freeze-recovered)


async def scenario_fixed(c):
    print("== shell defers until active, then resumes")
    check("hands-free on (native frames)", await setup(c), await c.ev("JSON.stringify({on: __fv.state.micOn, calls: __fake.calls.length})"))
    await go_away(c)
    hidden_starts = await c.ev("__fake.calls.filter(x => x[0] === 'captureStart' && x[1] === 'hidden').length")
    check("no mic start while hidden (15:13:49 and 15:13:53 had two refused)", hidden_starts == 0, hidden_starts)
    # Visible, app not active yet: the shell holds capture starts and plays.
    await c.ev("""(() => { __fake.captureMode = "wait"; __fake.playMode = "wait"; window.__mark = __fake.calls.length; __setVis("visible");
      const fl = __fv.queue.flush.bind(__fv.queue); __fv.queue.flush = (...a) => { (window.__flush ||= []).push(new Error().stack.split(String.fromCharCode(10)).slice(2, 6).join(" | ")); return fl(...a); };
      const oe = __fv.queue.onError; __fv.queue.onError = (e, it) => { (window.__err ||= []).push(String(e && e.message || e)); return oe(e, it); };
      window.__c0 = window.__clog.length;
      const od = __fv.queue.onDone; __fv.queue.onDone = (it, heard) => { (window.__done ||= []).push([it && it.text, heard]); return od(it, heard); };
      __fv.queue.enqueue("Here is the reply you were waiting for.", {}, { sid: __fv.state.activeId, turn_id: "t-away", index: 0 }); return true })()""")
    await asyncio.sleep(1.5)
    modes = await c.ev("JSON.stringify(window.__clog.filter(e => e === 'state'))")
    # The app becomes active: the shell resumes and answers what waited.
    await c.ev("""(() => { __fake.fire("state", { type: "audioResumed", reason: "scene active", rebuilt: ["session", "engine", "capture", "players"], running: true, input: true, playing: 1 });
      fvNative._emit("audioResumed", { reason: "app active" }); fvNative._emit("appActive", { reason: "app active", activate_ms: 3 });
      __fake.playMode = "ok"; __fake.captureMode = "ok"; __fake.release(); setTimeout(() => __fake.release(), 600); return true })()""")
    back = await wait_for(c, "__fv.state.micOn === true && performance.now() - (__fv.state.lastRawFrameAt || 0) < 1500", 20)
    check("mic back on with frames after the app is active", back,
          await c.ev("JSON.stringify({on: __fv.state.micOn, err: __fv.state.micError, rec: __fv.state.recovering, clog: window.__clog.slice(-25)})"))
    starts = await c.ev("__fake.calls.slice(window.__mark).filter(x => x[0] === 'captureStart').length")
    check("one mic start after the return", starts == 1, await c.ev("JSON.stringify(__fake.calls.slice(window.__mark))"))
    played = await wait_for(c, "__fake.ended.length >= 1 && !__fv.queue.isActive", 10)
    check("the queued reply played and ended once", played and await c.ev("JSON.stringify(window.__done || [])") == '[["Here is the reply you were waiting for.",true]]',
          await c.ev("JSON.stringify({done: window.__done, err: window.__err, clog: window.__clog.slice(window.__c0), plays: __fake.plays, ended: __fake.ended, active: __fv.queue.isActive})"))
    stalls = await c.ev("window.__clog.filter(e => e === 'play-stalled').length")
    check("no play-stalled", stalls == 0, stalls)
    vm = await c.ev("JSON.stringify((window.__clog || []).filter(e => /resume|mic-|native-/.test(e)).slice(-20))")
    check("resume logged", "native-audio-resumed" in (await c.ev("JSON.stringify(window.__clog)")), vm)
    hold = await c.ev("document.body.innerText.includes('hold') ? 'n/a' : 'ok'")
    mode = await c.ev("__fv.state.voiceOff ? 'off' : __fv.state.micOn ? 'handsfree' : 'hold'")
    check("voiceMode hands-free after the return", mode == "handsfree", mode)


async def scenario_hung(c):
    print("== shell never answers (the old freeze): kick then WebKit")
    check("hands-free on (native frames)", await setup(c), "")
    await go_away(c, freeze_s=2)
    await c.ev("""(() => { __fake.captureMode = "hang"; __fake.playMode = "hang"; __fake.resumeMode = "hang"; __setVis("visible");
      window.__t0 = Date.now(); __fv.queue.enqueue("This reply must still be heard.", {}, { sid: __fv.state.activeId, turn_id: "t-hung", index: 0 }); return true })()""")
    kicked = await wait_for(c, "window.__clog.includes('native-audio-kick')", 14)
    check("stalled reply kicked", kicked, await c.ev("JSON.stringify({ms: Date.now() - __t0, clog: window.__clog.filter(e => /stall|kick|fallback/.test(e))})"))
    done = await wait_for(c, "!__fv.queue.isActive", 25)  # WebKit takes over at the 20 s fallback
    check("the reply played through WebKit and the queue moved on", done and "native-audio-fallback" in await c.ev("JSON.stringify(window.__clog)"),
          await c.ev("JSON.stringify({ms: Date.now() - __t0, active: __fv.queue.isActive, clog: window.__clog.filter(e => /stall|kick|fallback|speech-failed/.test(e))})"))
    n = await c.ev("window.__clog.filter(e => e === 'play-stalled').length")
    # Since 2026-11-10 the 8 s kick does not force a rebuild while a capture start is still
    # running (slow, not hung), so WebKit takes over at the 20 s fallback: about 4 stall reports.
    check("play-stalled stopped counting (old code: 27 in 135 s)", n <= 5, n)


async def scenario_autoresume(c):
    print("== mic fails to start after the return: resumes by itself, no 'Mic failed' early")
    check("hands-free on (native frames)", await setup(c), "")
    await go_away(c, freeze_s=22)
    await c.ev("""(() => { __fake.captureMode = "fail"; window.__c1 = window.__clog.length; __setVis("visible"); fvNative._emit("appActive", { reason: "app active" }); return true })()""")
    labels = []
    for _ in range(16):
        await asyncio.sleep(0.5)
        labels.append(await c.ev("document.getElementById('micLabel').textContent"))
    check("no 'Mic failed, tap to retry' in the first seconds after the return", not any("failed" in (l or "").lower() for l in labels), sorted(set(labels)))
    await c.ev("__fake.captureMode = 'ok'; true")
    back = await wait_for(c, "__fv.state.micOn === true && performance.now() - (__fv.state.lastRawFrameAt || 0) < 1500", 30)
    check("hands-free came back by itself", back, await c.ev("JSON.stringify(window.__clog.slice(window.__c1).filter(e => /mic-|handsfree|resume/.test(e)))"))
    check("mic-auto-attempt logged", "mic-auto-attempt" in await c.ev("JSON.stringify(window.__clog.slice(window.__c1))"), "")
    check("no Resume listening button", not await c.ev("!!document.getElementById('resumeListening')"), "")


async def main():
    for fn in (scenario_fixed, scenario_hung, scenario_autoresume):
        tab = httpx.put("http://127.0.0.1:%s/json/new?about:blank" % __import__("os").environ.get("CDP_PORT", "9333")).json()
        async with websockets.connect(tab["webSocketDebuggerUrl"], max_size=None) as ws:
            c = CDP(ws); asyncio.create_task(c.reader())
            await c.call("Page.enable"); await c.call("Runtime.enable"); await c.call("Network.enable")
            await c.call("Network.setCacheDisabled", cacheDisabled=True)
            await c.call("Page.addScriptToEvaluateOnNewDocument", source=FAKE)
            await c.call("Emulation.setDeviceMetricsOverride", width=390, height=844, deviceScaleFactor=3, mobile=True)
            await fn(c)
        httpx.get(f"http://127.0.0.1:{__import__('os').environ.get('CDP_PORT', '9333')}/json/close/{tab['id']}")
    print("ALL PASS" if ok else "SOME FAILED")


asyncio.run(main())
