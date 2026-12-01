// Injected by ios/scripts/simtest-native-audio.sh --micrecovery into the web client (mock mode)
// inside the iOS shell in the simulator. Proves VoiceCore's mic recovery (AgentAudio.swift,
// MicRecoveryPure.swift):
//  (a) a silent mic (buffers flowing, every sample zero): restart of the same engine, sound
//      back = recovered with no rebuild; a long one: restart, exactly one rebuild, then it says
//      it gave up (the simulator's mic is the phone's, so no phone-mic step), no rebuild loop,
//      every frame still reaches the page; the page's own rebuild request is not "alive";
//  (b) an interruption that never ends: the mic comes back by itself (2 s check) with no
//      rebuild and the page's hold released; a press after one starts at once; when iOS refuses
//      the session the start is answered at once with "another app or a call has the audio";
//      a route change ends it too.
// Prints FVSELFTEST lines, then PASS or FAIL.
(async () => {
  const log = (s) => {
    const line = "FVSELFTEST " + s;
    try { window.webkit.messageHandlers.fvlog.postMessage(line); } catch { console.log(line); }
  };
  const simulate = (what) => window.webkit.messageHandlers.fvlog.postMessage("simulate:" + what);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms, step = 50) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(step); } return null; };
  const fails = [];
  const check = (ok, msg) => { log((ok ? "ok   " : "fail ") + msg); if (!ok) fails.push(msg); };
  try {
    if (!document.getElementById("sessionList")) return;
    const fv = await until(() => window.__fv, 20000);
    if (!fv) return log("FAIL no __fv (open with ?mock=1)");
    const ne = await import(new URL("native-engine.js", document.baseURI).href);
    const nm = ne.nativeMic;
    const P = window.Capacitor.Plugins.AgentAudio;
    const states = [];
    P.addListener("state", (e) => states.push({ ...e, at: performance.now() }));
    const seqs = [];
    const frameTimes = [];
    const realDeliver = nm._deliver;
    nm._deliver = function (e) { seqs.push(e.seq); frameTimes.push(performance.now()); return realDeliver.call(nm, e); };
    const seqGaps = (from = 0) => { const s = seqs.slice(from); let g = 0, dup = 0; for (let i = 1; i < s.length; i++) { if (s[i] > s[i - 1] + 1) g += s[i] - s[i - 1] - 1; if (s[i] <= s[i - 1]) dup++; } return { gaps: g, dup, n: s.length }; };
    const silentSteps = (from) => states.filter((e) => e.type === "silentInput" && e.at >= from).map((e) => e.step);
    await until(() => document.querySelector("#sessionList button.session"), 10000);
    document.querySelector("#sessionList button.session")?.click();
    await sleep(1500);
    await until(() => ne.nativeCore(), 5000);
    await P.configure({ live: 0 }); // the idle policy alone (no call hold between turns)
    const st0 = await P.status();
    log(`shell ${window.fvNative?.shellBuild} core ${st0.core} silentGuard ${st0.silentGuard} (off by default in the simulator)`);
    check(st0.silentGuard === false, "the silent-mic guard is off by default in the simulator");

    const press = async () => {
      const t0 = performance.now();
      await fv.ptt.start();
      const ok = await until(() => fv.ptt.chunks.length > 0, 15000, 5);
      const ms = ok ? Math.round(performance.now() - t0) : -1;
      await fv.ptt.stop();
      await fv.ptt.release();
      return ms;
    };
    const micOff = async () => { await fv.voiceOff("selftest"); await until(() => !nm.held, 5000); await sleep(800); };
    const micOn = async () => { fv.voiceOn("selftest"); return until(() => nm.running && performance.now() - nm.lastFrameAt < 300, 15000); };
    const flowing = () => frameTimes.length > 0 && performance.now() - frameTimes[frameTimes.length - 1] < 300;

    // (a) Silent mic.
    simulate("silentGuard:on");
    await micOn();
    await sleep(2500);
    const a0 = await P.status();
    check(a0.silentGuard && a0.silentStep === 0, `guard on, sound flowing: no episode (step ${a0.silentStep})`);
    let t0 = performance.now();
    let q = seqs.length;
    simulate("zero:5");
    await until(() => silentSteps(t0).includes("recovered"), 15000, 100);
    await sleep(1000);
    let a1 = await P.status();
    let g = seqGaps(q);
    const steps1 = silentSteps(t0);
    log(`SILENT 5 s: steps ${JSON.stringify(steps1)}; engines ${a0.builds} -> ${a1.builds}, rebuilds ${a0.rebuilds} -> ${a1.rebuilds}, restarts ${a0.coreRestarts} -> ${a1.coreRestarts}; seq gaps ${g.gaps} dup ${g.dup}`);
    check(steps1[0] === "restart" && steps1.includes("recovered") && !steps1.includes("rebuild"), "5 s of zeros: restart of the same engine, then recovered, no rebuild");
    check(a1.rebuilds === a0.rebuilds && a1.builds === a0.builds && a1.coreRestarts >= a0.coreRestarts + 1, "5 s of zeros: same engine, restarted");
    check(g.gaps === 0 && g.dup === 0 && flowing(), "5 s of zeros: frames kept flowing to the page, none lost");
    const restartEv = states.filter((e) => e.type === "engineRestarted" && e.at >= t0).map((e) => e.why);
    check(restartEv.some((w) => /silent input/.test(w || "")), `the page was told: engineRestarted why ${JSON.stringify(restartEv)}`);

    // The page's own rebuild request during zeros is not answered "alive".
    await sleep(2000);
    t0 = performance.now();
    simulate("zero:6");
    await sleep(4800);
    const pr = await P.restart({ why: "selftest" });
    log(`page restart during zeros: verdict ${pr.verdict}`);
    check(pr.verdict === "silent" || pr.verdict === "recovering", `page asks during zeros: "${pr.verdict}" (not alive)`);
    await until(() => silentSteps(t0).includes("recovered"), 15000, 100);
    await sleep(1500);

    // A long one: restart, one rebuild, gave up; no loop.
    const b0 = await P.status();
    t0 = performance.now();
    q = seqs.length;
    simulate("zero:30");
    await sleep(31000);
    await until(() => silentSteps(t0).includes("recovered"), 8000, 100);
    await sleep(1000);
    const b1 = await P.status();
    g = seqGaps(q);
    const steps2 = silentSteps(t0);
    log(`SILENT 30 s: steps ${JSON.stringify(steps2)}; engines ${b0.builds} -> ${b1.builds}, rebuilds ${b0.rebuilds} -> ${b1.rebuilds} (${b1.lastRebuild}); seq gaps ${g.gaps} dup ${g.dup}; running ${b1.running}`);
    // The 6 s episode above restarted only, so a rebuild is allowed here (one a minute).
    check(steps2.filter((s) => s === "rebuild").length <= 1 && b1.rebuilds - b0.rebuilds <= 1, "30 s of zeros: at most one rebuild (no loop)");
    check(steps2.includes("gaveUp"), "30 s of zeros on the phone's own mic: it says it gave up (stalled), no phone-mic step");
    check(!steps2.includes("phoneMic"), "already the phone's mic: no fallback step");
    check(steps2.includes("recovered") && b1.running && flowing(), "sound back: recovered, capture running");
    check(g.dup === 0, `every frame reached the page once (seq gaps ${g.gaps} across the rebuild)`);
    simulate("silentGuard:off");
    await sleep(500);

    // (b) Interruption with no end.
    const c0 = await P.status();
    t0 = performance.now();
    simulate("interruptionBegan");
    await sleep(400);
    const held = window.fvNative.interrupted;
    const back = await until(() => frameTimes.length && frameTimes[frameTimes.length - 1] > t0 + 600 && flowing(), 10000);
    const c1 = await P.status();
    log(`NO-END interruption, capture on: frames back ${back ? Math.round(performance.now() - t0) : -1} ms; held ${held} -> ${window.fvNative.interrupted}; rebuilds ${c0.rebuilds} -> ${c1.rebuilds}; interrupted ${c1.interrupted}`);
    check(!!back && !c1.interrupted, "interruption with no end, mic on: back by itself (2 s check)");
    check(c1.rebuilds === c0.rebuilds && c1.builds === c0.builds, "same engine, no rebuild");
    check(held && !window.fvNative.interrupted, "the page's hold was set and released");

    await micOff();
    simulate("interruptionBegan");
    await sleep(1000);
    const pm = await press();
    const c2 = await P.status();
    log(`NO-END interruption, Mic off, press 1 s later: ${pm} ms; interrupted ${c2.interrupted}`);
    check(pm > 0 && pm < 3000 && !c2.interrupted, `a press after an interruption with no end starts at once (${pm} ms)`);

    // iOS refuses to give the session back (a call): the start is answered at once.
    simulate("refuseActivation:on");
    simulate("interruptionBegan");
    await sleep(800);
    t0 = performance.now();
    const r = await P.captureStart().then((x) => ({ ok: true, x }), (e) => ({ ok: false, code: e.code, msg: String(e.message || e) }));
    const rms = Math.round(performance.now() - t0);
    log(`NO-END refused: captureStart answered in ${rms} ms: ${JSON.stringify(r)}`);
    check(!r.ok && r.code === "EINTERRUPTED" && /interrupt/.test(r.msg) && rms < 2000, "refused: the start is answered at once, in words the page has (another app or a call has the audio)");
    await sleep(2500); // the 2 s check is refused too
    const c3 = await P.status();
    check(c3.interrupted === true, "still interrupted while iOS refuses");
    // The other app lets go; a route change notices it.
    simulate("refuseActivation:off");
    t0 = performance.now();
    simulate("routeChange");
    const c4 = await until(async () => { const s = await P.status(); return !s.interrupted && s.running ? s : null; }, 6000, 100);
    log(`NO-END refused then let go: running again ${c4 ? Math.round(performance.now() - t0) : -1} ms after the route change`);
    check(!!c4, "the other app let go: back by itself (route change or the 2 s check)");
    await P.captureStop({ why: "selftest" });
    await sleep(500);
    const c5 = await P.status();
    check(c5.rebuilds === c0.rebuilds, `interruption checks made no rebuild (${c0.rebuilds} -> ${c5.rebuilds})`);
    log(`states ${states.slice(-30).map((s) => s.type + (s.why ? "(" + s.why + ")" : s.step ? "(" + s.step + ")" : "")).join(", ")}`);
    await P.configure({ live: 10 });
    fv.voiceOn("selftest");
    log(fails.length ? `FAIL ${fails.length}: ${fails.join("; ")}` : "PASS");
  } catch (err) {
    log("fail exception " + (err?.stack || err));
    log(`FAIL exception`);
  }
})();
