// Injected by ios/scripts/simtest-native-audio.sh --background: hands-free on, then the app
// goes to the background (the shell script opens another app when this logs BACKGROUND-NOW
// and brings this one back after FV_AWAY seconds), several times. Checks that the capture
// kept running while away (native frame counter, every frame reached the page in order,
// none lost, the detector saw them all) on shells with fvNative.capture.background, and
// that older shells still hand off as before. Also measures mic start times: a warm press
// (engine running), a cold press (engine torn down) and the first frame after a return.
(async () => {
  const log = (s) => {
    const line = "FVSELFTEST " + s;
    try { window.webkit.messageHandlers.fvlog.postMessage(line); } catch { console.log(line); }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(50); } return null; };
  const fails = [];
  const check = (ok, msg) => { log((ok ? "ok   " : "fail ") + msg); if (!ok) fails.push(msg); };
  const med = (a) => { const b = [...a].sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : null; };
  try {
    if (!document.getElementById("sessionList")) return;
    const fv = await until(() => window.__fv, 20000);
    if (!fv) return log("FAIL no __fv (open with ?mock=1)");
    const ne = await import(new URL("native-engine.js", document.baseURI).href);
    const nm = ne.nativeMic;
    const P = window.Capacitor.Plugins.AgentAudio;
    const capable = window.fvNative?.capture?.background === true;
    log(`shell ${window.fvNative?.shellBuild} capture ${JSON.stringify(window.fvNative?.capture)} capable=${capable}`);
    const states = [];
    P.addListener("state", (e) => states.push(e.type + (e.why ? `(${e.why})` : "")));
    await until(() => document.querySelector("#sessionList button.session"), 10000);
    document.querySelector("#sessionList button.session")?.click();
    await sleep(1500);

    // ---- mic start time (simulator) ----
    const firstChunk = async () => { const t0 = performance.now(); await fv.ptt.start(); const ok = await until(() => fv.ptt.chunks.length > 0, 15000); return ok ? Math.round(performance.now() - t0) : -1; };
    await until(() => nm.running && performance.now() - nm.lastFrameAt < 500, 15000); // the boot warm-up
    const warm = [];
    for (let i = 0; i < 5; i++) { warm.push(await firstChunk()); await fv.ptt.stop(); await fv.ptt.release(); await sleep(300); }
    const cold = [];
    for (let i = 0; i < 3; i++) {
      await fv.vad.pause().catch(() => {}); // the warm mic lets go: the engine is torn down
      await until(() => !nm.held, 3000);
      await sleep(1500);
      const was = nm.running || nm.held;
      cold.push(was ? -2 : await firstChunk()); // -2: something re-warmed the mic, not a cold press
      if (was) await fv.ptt.start();
      await fv.ptt.stop(); await fv.ptt.release();
      await sleep(300);
    }
    log(`MICSTART warm press to first frame ms ${JSON.stringify(warm)} median ${med(warm)}; cold ${JSON.stringify(cold)} median ${med(cold)}`);

    await fv.startHandsFree().catch((e) => log("handsfree err " + e));
    check(await until(() => fv.state.micOn && performance.now() - (fv.state.lastRawFrameAt || 0) < 1000, 20000), "hands-free on with native frames");

    // "30d": while hidden the page ignores live frames, as a page WebKit froze would: every
    // frame of the away time must then come from the shell's backlog on return.
    const away = (window.FV_AWAY_LIST || "5,30,120").split(",");
    for (const item of away) {
      const sec = parseInt(item, 10);
      const frozen = /d$/.test(item);
      // Every frame the page gets (live or drained), by its seq.
      const seqs = [];
      const hook = nm._deliver ? "_deliver" : "_onFrames"; // older web: no backlog drain
      const realDeliver = nm[hook];
      nm[hook] = function (e) { seqs.push(e.seq); return realDeliver.call(nm, e); };
      const st0 = await P.status();
      const fc0 = fv.state.frameCount;
      const drops0 = fv.vad.nativeDrops || 0;
      const vis = [];
      const onVis = () => vis.push([document.visibilityState, performance.now()]);
      document.addEventListener("visibilitychange", onVis);
      const t0 = performance.now();
      log(`BACKGROUND-NOW ${sec}`);
      await until(() => vis.some((v) => v[0] === "hidden"), 20000);
      const hiddenAt = performance.now();
      const realOnFrames = nm._onFrames;
      if (frozen) nm._onFrames = (e) => { if (document.visibilityState !== "visible" && !nm.draining) return; return realOnFrames.call(nm, e); };
      const keptNow = ne.nativeKeepsCapture?.() ?? false;
      await until(() => vis.at(-1)?.[0] === "visible", (sec + 60) * 1000);
      const visibleAt = vis.at(-1)?.[1] || performance.now();
      nm._onFrames = realOnFrames;
      // First frame after the return (kept: frames never stopped; handed off: a rebuild).
      const lastBefore = seqs.length;
      const firstAfter = await until(() => nm.lastFrameAt > visibleAt && seqs.length > lastBefore ? performance.now() : null, 20000);
      await sleep(4000); // drain and detector catch-up
      const st1 = await P.status();
      document.removeEventListener("visibilitychange", onVis);
      nm[hook] = realDeliver;
      const gaps = seqs.slice(1).reduce((n, s, i) => n + (s - seqs[i] - 1), 0);
      const dup = seqs.length - new Set(seqs).size;
      const ordered = seqs.every((s, i) => i === 0 || s > seqs[i - 1]);
      const hiddenMs = Math.round(visibleAt - hiddenAt);
      const capturedMs = Math.round(((seqs.at(-1) || 0) - (seqs[0] || 0) + 1) * 1536 / 16); // native events carry about 3 frames (1536 samples) each
      const nativeFrames = (st1.frames ?? 0) - (st0.frames ?? 0);
      const detector = fv.state.frameCount - fc0;
      log(`away ${item}: kept=${keptNow} hidden ${hiddenMs} ms, page got ${seqs.length} events seq ${seqs[0]}..${seqs.at(-1)} gaps ${gaps} dup ${dup} ordered ${ordered}; native frames ${nativeFrames}; detector frames ${detector}, drops ${(fv.vad.nativeDrops || 0) - drops0}; first frame after return ${firstAfter ? Math.round(firstAfter - visibleAt) : "none"} ms; status ${JSON.stringify({ running: st1.running, capture: st1.capture, owned: st1.owned, keep: st1.keep, restarts: st1.restarts })}`);
      const bgRet = (window.__clogData || []).filter((e) => e.ev === "native-bg-return").at(-1);
      log(`native-bg-return ${JSON.stringify(bgRet || null)}`);
      const ret = (window.__clog || []).filter((e) => /native-bg|resume-mic|native-capture|native-engine-restart|cut-/.test(e));
      log(`clog ${ret.slice(-12).join(",")}`);
      if (capable) {
        check(keptNow, `away ${sec}s: capture kept at the hide`);
        check(gaps === 0 && dup === 0 && ordered, `away ${sec}s: every frame reached the page once, in order`);
        check(nativeFrames >= (hiddenMs / 1000) * 31.25 * 0.9, `away ${sec}s: native kept capturing while away (${nativeFrames} frames in ${hiddenMs} ms)`);
        check((fv.vad.nativeDrops || 0) - drops0 === 0, `away ${sec}s: the detector dropped nothing`);
        check(st1.running && st1.capture && st1.owned, `away ${sec}s: engine still running after the return`);
      } else {
        check(!keptNow, `away ${sec}s: old shell, not kept (hand-off as before)`);
        check(Boolean(firstAfter), `away ${sec}s: old shell, frames back after the return`);
      }
      await sleep(2000);
    }
    log("states " + states.slice(-30).join(", "));
    log(fails.length ? "FAIL " + fails.join("; ") : "PASS");
  } catch (err) {
    log("FAIL exception " + (err?.stack || err));
  }
})();
