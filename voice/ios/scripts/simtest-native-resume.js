// Injected by ios/scripts/simtest-native-audio.sh --resume: a real background and foreground
// of the app in the simulator (another app opened, then this one again) with hands-free on,
// as on 2026-11-09 15:13 to 15:14 (the app froze on return). The shell script switches apps
// when this logs BACKGROUND-NOW. Checks: the app answers after the return, the mic frames
// come back, a reply queued on return plays natively to the end, no play-stalled.
(async () => {
  const log = (s) => {
    const line = "FVSELFTEST " + s;
    try { window.webkit.messageHandlers.fvlog.postMessage(line); } catch { console.log(line); }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(200); } return null; };
  const fails = [];
  const check = (ok, msg) => { log((ok ? "ok   " : "fail ") + msg); if (!ok) fails.push(msg); };
  try {
    if (!document.getElementById("sessionList")) return;
    const fv = await until(() => window.__fv, 20000);
    if (!fv) return log("FAIL no __fv (open with ?mock=1)");
    const P = window.Capacitor.Plugins.AgentAudio;
    const states = [];
    P.addListener("state", (e) => states.push(e.type + (e.why ? `(${e.why})` : "") + (e.rebuilt ? `[${e.rebuilt}]` : "")));
    await until(() => document.querySelector("#sessionList button.session"), 10000);
    document.querySelector("#sessionList button.session")?.click();
    await sleep(1500);
    await fv.startHandsFree().catch((e) => log("handsfree err " + e));
    check(await until(() => fv.state.micOn && performance.now() - (fv.state.lastRawFrameAt || 0) < 1000, 20000), "hands-free on with native frames");
    const vis = [];
    document.addEventListener("visibilitychange", () => vis.push(document.visibilityState));
    log("BACKGROUND-NOW");
    check(await until(() => vis.includes("hidden"), 20000), "went to the background");
    check(await until(() => vis.at(-1) === "visible", 40000), "came back");
    const t0 = Date.now();
    const c0 = (window.__clog || []).length;
    const errs = [];
    const oe = fv.queue.onError;
    fv.queue.onError = (e, it) => { errs.push(String(e?.message || e)); return oe(e, it); };
    const pl = [];
    P.addListener("player", (e) => pl.push(e.id + ":" + e.type));
    let done = null;
    const od = fv.queue.onDone;
    fv.queue.onDone = (it, heard) => { if (it?.text?.startsWith("Welcome back")) done = heard; return od(it, heard); };
    fv.queue.enqueue("Welcome back, this reply was waiting for you.", {}, { sid: fv.state.activeId, turn_id: "sim-away", index: 0 });
    check(await until(() => done !== null, 20000) && done === true, `queued reply played to the end (${done}, ${Date.now() - t0} ms)`);
    check(await until(() => fv.state.micOn && performance.now() - (fv.state.lastRawFrameAt || 0) < 1000, 20000), `mic frames back (${Date.now() - t0} ms)`);
    const st = await Promise.race([P.status(), sleep(3000).then(() => ({ timeout: true }))]);
    log("status " + JSON.stringify(st));
    check(!st.timeout && !st.hung && st.appActive === true, "native audio answers and the app is active");
    const clog = window.__clog || [];
    check(!clog.includes("play-stalled"), "no play-stalled");
    log("states " + states.join(", "));
    log("after return: errs " + JSON.stringify(errs) + " player " + pl.join(",") + " clog " + (window.__clog || []).slice(c0).join(","));
    log("clog " + clog.filter((e) => /native|resume|mic-|stall|capture|lifecycle|app-active/.test(e)).slice(-40).join(","));
    log(fails.length ? "FAIL " + fails.join("; ") : "PASS");
  } catch (err) {
    log("FAIL exception " + (err?.stack || err));
  }
})();
