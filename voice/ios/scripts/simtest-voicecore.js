// Injected by ios/scripts/simtest-native-audio.sh --voicecore into the web client (mock mode)
// inside the iOS shell in the simulator. Proves the VoiceCore owner (AgentAudio.swift):
//  (a) 20 capture start/stop cycles from Mic off and 10 reply play/stop cycles during capture
//      make zero rebuilds (no new engine, no rebuild, no restart while playing);
//  (b) press to first buffer: warm, from Mic off (paused engine), after 60 s idle, and for the
//      idle policies stop and release (cold);
//  (c) a simulated interruption, configuration change, input stall (short and long), media
//      reset and a background/foreground cycle recover, with every frame reaching the page;
//  (d) the old-behavior switch (localStorage fleetvoice.voiceCore = "off", page reload) runs
//      the legacy engine, and removing it brings VoiceCore back.
// The page reloads twice (phases in sessionStorage). Prints FVSELFTEST lines, then PASS or FAIL.
(async () => {
  const log = (s) => {
    const line = "FVSELFTEST " + s;
    try { window.webkit.messageHandlers.fvlog.postMessage(line); } catch { console.log(line); }
  };
  const simulate = (what) => window.webkit.messageHandlers.fvlog.postMessage("simulate:" + what);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms, step = 50) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(step); } return null; };
  const med = (a) => { const b = a.filter((x) => x >= 0).sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : null; };
  const SS = sessionStorage;
  const phase = SS.getItem("vc.phase") || "1";
  const fails = JSON.parse(SS.getItem("vc.fails") || "[]");
  const check = (ok, msg) => { log((ok ? "ok   " : "fail ") + `[${phase}] ` + msg); if (!ok) { fails.push(msg); SS.setItem("vc.fails", JSON.stringify(fails)); } };
  const finish = () => { SS.removeItem("vc.phase"); SS.removeItem("vc.fails"); SS.removeItem("vc.step"); localStorage.removeItem("fleetvoice.voiceCore"); log(fails.length ? `FAIL ${fails.length}: ${fails.join("; ")}` : "PASS"); };
  try {
    if (!document.getElementById("sessionList")) return;
    const fv = await until(() => window.__fv, 20000);
    if (!fv) return log("FAIL no __fv (open with ?mock=1)");
    const ne = await import(new URL("native-engine.js", document.baseURI).href);
    const nm = ne.nativeMic;
    const P = window.Capacitor.Plugins.AgentAudio;
    log(`phase ${phase} shell ${window.fvNative?.shellBuild} capture ${JSON.stringify(window.fvNative?.capture)}`);
    const states = [];
    P.addListener("state", (e) => states.push(e));
    const stats = [];
    P.addListener("stats", (e) => stats.push({ ...e, at: performance.now() }));
    const rebuildStates = () => states.filter((e) => e.type === "engineRestarted" && !e.same).length;
    const restartStates = () => states.filter((e) => e.type === "engineRestarted").length;
    // Every frame the page gets, by seq, and when.
    const seqs = [];
    const frameTimes = [];
    const realDeliver = nm._deliver;
    nm._deliver = function (e) { seqs.push(e.seq); frameTimes.push(performance.now()); return realDeliver.call(nm, e); };
    const seqGaps = (from = 0) => { const s = seqs.slice(from); let g = 0, dup = 0; for (let i = 1; i < s.length; i++) { if (s[i] > s[i - 1] + 1) g += s[i] - s[i - 1] - 1; if (s[i] <= s[i - 1]) dup++; } return { gaps: g, dup, n: s.length }; };
    const maxFrameGap = (from) => { let m = 0; for (let i = Math.max(1, from); i < frameTimes.length; i++) m = Math.max(m, frameTimes[i] - frameTimes[i - 1]); return Math.round(m); };
    await until(() => document.querySelector("#sessionList button.session"), 10000);
    document.querySelector("#sessionList button.session")?.click();
    await sleep(1500);
    await until(() => ne.nativeCore(), 5000);
    const st0 = await P.status();
    log(`core ${JSON.stringify(ne.nativeCore())} status ${JSON.stringify({ core: st0.core, idle: st0.idle, engine: st0.engine, running: st0.running, builds: st0.builds, rebuilds: st0.rebuilds, vp: st0.vp })}`);

    // A press from Mic off: the hold recorder asks for the mic; ms to its first chunk (page).
    const press = async () => {
      const t0 = performance.now();
      await fv.ptt.start();
      const ok = await until(() => fv.ptt.chunks.length > 0, 15000, 5);
      const ms = ok ? Math.round(performance.now() - t0) : -1;
      await fv.ptt.stop();
      await fv.ptt.release();
      const st = await P.status();
      return { ms, native: st.lastPress?.ms ?? null, path: st.lastPress?.path ?? "?" };
    };
    const micOff = async () => {
      await fv.voiceOff("selftest");
      await until(() => !nm.held, 5000);
      await sleep(800);
    };
    const micOn = async () => {
      fv.voiceOn("selftest");
      return until(() => nm.running && performance.now() - nm.lastFrameAt < 300, 15000);
    };
    // A 1.5 s quiet tone as a reply stand-in (the Mac output is muted during the run anyway).
    const toneUrl = (() => {
      const n = 16000 * 1.5, b = new ArrayBuffer(44 + n * 2), v = new DataView(b);
      const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
      w(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); w(8, "WAVEfmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
      v.setUint32(24, 16000, true); v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, "data"); v.setUint32(40, n * 2, true);
      for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.sin(i / 8) * 600), true);
      return URL.createObjectURL(new Blob([b], { type: "audio/wav" }));
    })();
    const el = new ne.HybridAudio();
    el.src = toneUrl;
    el.volume = 0.05;

    const step = SS.getItem("vc.step");
    if (phase === "1" && step) {
      // The shell's foreground probe reloaded the page after a return (it does that when the
      // bridge link is not open within 10 s; the mock link can be slow): pick up from there.
      const before = JSON.parse(SS.getItem("vc.before") || "{}");
      log(`page reloaded by the shell during ${step}; engines ${before.builds} -> ${st0.builds}, rebuilds ${before.rebuilds} -> ${st0.rebuilds}`);
      check(st0.rebuilds === before.rebuilds, `${step}: no rebuild across the return (page reloaded by the shell)`);
      if (step === "bg2") {
        await micOff();
        const ret = await press();
        const b3 = await P.status();
        log(`MICSTART press after a return and a page reload (Mic off): page ${ret.ms} ms, native ${ret.native} ms (${ret.path}); engines ${before.builds} -> ${b3.builds}`);
        check(ret.ms > 0 && b3.rebuilds === before.rebuilds, "return from background: press works, no rebuild");
      }
      SS.removeItem("vc.step");
      localStorage.setItem("fleetvoice.voiceCore", "off");
      SS.setItem("vc.phase", "2");
      log("reloading with fleetvoice.voiceCore = off");
      await sleep(500);
      location.reload();
      return;
    }

    if (phase === "1") {
      check(st0.core === "voicecore", `VoiceCore is the default (core ${st0.core})`);
      check(st0.liveMinutes === 10, `conversation live is on by default (${st0.liveMinutes} min)`);
      await P.configure({ live: 0 }); // the idle policy alone first (no conversation hold)
      await micOn();
      // (b) warm presses: Waiting for Hey, engine running, the hold joins the live capture.
      const warm = [];
      for (let i = 0; i < 5; i++) { warm.push((await press()).ms); await sleep(300); }
      log(`MICSTART warm (mic on) press to first chunk ms ${JSON.stringify(warm)} median ${med(warm)}`);

      // (a) 20 capture start/stop cycles from Mic off.
      await micOff();
      const s1 = await P.status();
      // Mic off stops the input at once. A sound still playing at that moment (the Mic off cue,
      // since build 5's web) moves playback to the output engine, which is already built: no new
      // engine, no rebuild. With nothing playing the duplex engine is kept, stopped.
      const offOk = !s1.capture && (s1.engine === "duplex" ? !s1.running : s1.engine === "output");
      check(offOk, `Mic off: capture stopped, engine kept (engine ${s1.engine}, running ${s1.running}, input ${s1.input}, capture ${s1.capture}, builds ${s1.builds}, rebuilds ${s1.rebuilds}, idle ${s1.idle})`);
      const r1 = rebuildStates();
      const cyc = [];
      for (let i = 0; i < 20; i++) { cyc.push(await press()); await sleep(250); }
      const s2 = await P.status();
      log(`MICSTART Mic off (pause) press: page ${JSON.stringify(cyc.map((c) => c.ms))} median ${med(cyc.map((c) => c.ms))}; native press-to-first-buffer ${JSON.stringify(cyc.map((c) => c.native))} median ${med(cyc.map((c) => c.native))}; paths ${[...new Set(cyc.map((c) => c.path))]}`);
      check(cyc.every((c) => c.ms > 0), "20 presses from Mic off all got audio");
      check(s2.activations === s1.activations, `20 presses: no session re-activation (the route re-pick behind speaker blips): ${s1.activations} -> ${s2.activations}`);
      check(s2.builds === s1.builds && s2.rebuilds === s1.rebuilds && rebuildStates() === r1, `20 capture start/stop cycles: zero rebuilds (engines made ${s1.builds} -> ${s2.builds}, rebuilds ${s1.rebuilds} -> ${s2.rebuilds}, duplex starts ${s1.duplexStarts} -> ${s2.duplexStarts})`);
      check(!s2.running, `after the last release the mic is off (running ${s2.running})`);

      // (a) 10 reply play/stop cycles during capture.
      await micOn();
      // A clean stats window: from the next native stats event (every 10 s) on.
      const nStats = stats.length;
      await until(() => stats.length > nStats, 12000, 100);
      const s3 = await P.status();
      const rs3 = restartStates();
      const f3 = frameTimes.length;
      const q3 = seqs.length;
      for (let i = 0; i < 10; i++) {
        el.currentTime = 0;
        await el.play();
        await sleep(500);
        el.pause();
        await sleep(200);
      }
      let ended = false;
      el.onended = () => (ended = true);
      el.currentTime = 0;
      await el.play();
      await until(() => ended, 5000);
      el.onended = null;
      const s4 = await P.status();
      const g = seqGaps(q3);
      // Audio iOS did not deliver (the input timeline, native stats every 10 s) vs page delay.
      const nAfter = stats.length;
      await until(() => stats.length > nAfter, 12000, 100); // covers the end of the cycles
      const tl = stats.slice(nStats + 1);
      const tlGapMs = tl.reduce((n, x) => n + (x.gapMs || 0), 0);
      check(s4.builds === s3.builds && s4.rebuilds === s3.rebuilds && restartStates() === rs3 && s4.duplexStarts === s3.duplexStarts,
        `10 reply play/stop cycles during capture: zero rebuilds, zero restarts (engines ${s3.builds} -> ${s4.builds}, rebuilds ${s3.rebuilds} -> ${s4.rebuilds}, restarts ${rs3} -> ${restartStates()}, starts ${s3.duplexStarts} -> ${s4.duplexStarts})`);
      check(ended, "a reply played to its end during capture");
      check(tlGapMs === 0 && g.gaps === 0, `capture never paused during playback (input timeline gaps ${tlGapMs} ms over ${tl.length} stats, seq gaps ${g.gaps}, ${g.n} events; longest page arrival gap ${maxFrameGap(f3)} ms)`);

      // Mic off with a reply playing: the output engine plays it (no indicator); a press moves
      // the reply to the duplex engine and back (a switch, no rebuild).
      await micOff();
      el.currentTime = 0;
      ended = false;
      el.onended = () => (ended = true);
      await el.play();
      await sleep(200);
      const s5 = await P.status();
      check(s5.engine === "output" && s5.running && !s5.input, `Mic off + reply: output engine plays, no input (engine ${s5.engine}, input ${s5.input})`);
      const sw = await press();
      const s6 = await P.status();
      await until(() => ended, 5000);
      el.onended = null;
      const s6b = await P.status();
      log(`MICSTART Mic off with a reply playing (switch): page ${sw.ms} ms, native ${sw.native} ms (${sw.path})`);
      check(sw.ms > 0 && ended, `press during a Mic-off reply got audio, the reply still ended (${sw.ms} ms, ended ${ended})`);
      check(s6.engine === "output" && s6.rebuilds === s5.rebuilds && s6b.builds === s5.builds, `after the release the reply went back to the output engine, no rebuild (engine ${s6.engine}, rebuilds ${s5.rebuilds} -> ${s6.rebuilds}, engines ${s5.builds} -> ${s6b.builds})`);

      // (b) 60 s idle in Mic off, then a press.
      await sleep(60000);
      const s7 = await P.status();
      const idle60 = await press();
      log(`MICSTART after 60 s Mic off: page ${idle60.ms} ms, native ${idle60.native} ms (${idle60.path}); output engine paused after 20 s idle: ${!s7.running}`);
      check(idle60.ms > 0 && (await P.status()).builds === s7.builds, "press after 60 s idle: audio, same engine");

      // (b) idle policies stop and release, for comparison.
      for (const idle of ["stop", "release"]) {
        await P.configure({ idle });
        await micOff();
        const r = [];
        for (let i = 0; i < 3; i++) { r.push(await press()); await sleep(800); }
        log(`MICSTART idle=${idle}: page ${JSON.stringify(r.map((c) => c.ms))} median ${med(r.map((c) => c.ms))}; native ${JSON.stringify(r.map((c) => c.native))} median ${med(r.map((c) => c.native))}; paths ${[...new Set(r.map((c) => c.path))]}`);
        check(r.every((c) => c.ms > 0), `idle=${idle}: every press got audio`);
      }
      await P.configure({ idle: "pause" });

      // Conversation live (call parity): after a press from Mic off the voice-chat I/O keeps
      // running between turns and while hidden; choosing Mic off ends it at once.
      await P.configure({ live: 10 });
      await micOn();
      await micOff();
      const l0 = await P.status();
      const micRunning = (x) => x.engine === "duplex" && x.running; // a cue may play on the output engine
      check(!l0.live && !micRunning(l0), `Mic off chosen: no conversation, mic off (live ${l0.live}, engine ${l0.engine}, running ${l0.running})`);
      const lp = await press();
      await sleep(600);
      const l1 = await P.status();
      check(l1.live && l1.running && l1.engine === "duplex" && !l1.capture, `after a press from Mic off the conversation is live: I/O held between turns (live ${l1.live}, running ${l1.running}, engine ${l1.engine}, capture ${l1.capture})`);
      const warmLive = [];
      for (let i = 0; i < 5; i++) { const r = await press(); warmLive.push(r); await sleep(300); }
      log(`MICSTART during a live conversation (Mic off between turns): first ${lp.ms} ms (${lp.path}); then page ${JSON.stringify(warmLive.map((c) => c.ms))}, native ${JSON.stringify(warmLive.map((c) => c.native))}, paths ${[...new Set(warmLive.map((c) => c.path))]}`);
      check(warmLive.every((c) => c.path === "warm"), "presses during a live conversation are warm (no start at all)");
      log("BACKGROUND-NOW 8");
      await until(() => document.visibilityState === "hidden", 20000);
      await sleep(3000);
      const l2 = await P.status();
      await until(() => document.visibilityState === "visible", 60000);
      await sleep(1500);
      const l3 = await P.status();
      check(l2.owned && l2.running && l2.keep && l2.live, `hidden during a live conversation: native keeps the call-like I/O, no WebKit hand-off (owned ${l2.owned}, running ${l2.running}, keep ${l2.keep}, live ${l2.live})`);
      check(l3.rebuilds === l1.rebuilds && l3.builds === l1.builds, `the return needed no rebuild (engines ${l1.builds} -> ${l3.builds})`);
      fv.voiceOn("selftest");
      await sleep(800);
      await micOff();
      const l4 = await P.status();
      check(!l4.live && !micRunning(l4), `Mic off ends the conversation: mic off at once (live ${l4.live}, engine ${l4.engine}, running ${l4.running})`);

      // (c) recovery with capture on (Waiting for Hey).
      await micOn();
      await sleep(1000);
      const recover = async (what, waitMs, expectRebuild) => {
        const a = await P.status();
        const q = seqs.length;
        const t0 = performance.now();
        simulate(what);
        await sleep(300);
        const back = await until(() => frameTimes.length > 0 && frameTimes[frameTimes.length - 1] > t0 + 250 && nm.lastFrameAt > performance.now() - 200, waitMs);
        const ms = back ? Math.round(performance.now() - t0) : -1;
        await sleep(1500);
        const b = await P.status();
        const g2 = seqGaps(q);
        log(`RECOVER ${what}: frames back ${ms} ms after; engines ${a.builds} -> ${b.builds}, rebuilds ${a.rebuilds} -> ${b.rebuilds} (${b.lastRebuild}), restarts ${a.coreRestarts} -> ${b.coreRestarts}; seq gaps ${g2.gaps} dup ${g2.dup}; running ${b.running}`);
        check(ms > 0 && b.running, `${what}: capture recovered (${ms} ms)`);
        check(g2.gaps === 0 && g2.dup === 0, `${what}: no frame lost between the shell and the page`);
        check(expectRebuild ? b.rebuilds === a.rebuilds + 1 : b.rebuilds === a.rebuilds && b.builds === a.builds, `${what}: ${expectRebuild ? "exactly one rebuild, with a reason" : "same engine, no rebuild"}`);
        return b;
      };
      await recover("interruption", 8000, false);
      await recover("configChange", 5000, false);
      await recover("stall:3", 8000, false);
      await sleep(2500);
      const lr = await recover("stall:10", 20000, true);
      check(/no input/.test(lr.lastRebuild), `long stall rebuild reason: "${lr.lastRebuild}"`);
      await sleep(2500);
      const mr = await recover("mediaReset", 8000, true);
      check(/media/.test(mr.lastRebuild), `media reset rebuild reason: "${mr.lastRebuild}"`);

      // (c) background/foreground: hands-free (kept through the background), then Mic off
      // (handed to WebKit), then a press right after the return.
      await fv.startHandsFree().catch((e) => log("handsfree err " + e));
      await until(() => fv.state.micOn, 10000);
      await sleep(1500);
      const b0 = await P.status();
      const qb = seqs.length;
      SS.setItem("vc.step", "bg1");
      SS.setItem("vc.before", JSON.stringify({ builds: b0.builds, rebuilds: b0.rebuilds }));
      log("BACKGROUND-NOW 10");
      await until(() => document.visibilityState === "hidden", 20000);
      await until(() => document.visibilityState === "visible", 60000);
      await sleep(4000);
      const b1 = await P.status();
      const gb = seqGaps(qb);
      log(`BG hands-free away 10 s: engines ${b0.builds} -> ${b1.builds}, rebuilds ${b0.rebuilds} -> ${b1.rebuilds}, starts ${b0.duplexStarts} -> ${b1.duplexStarts}; events ${gb.n}, seq gaps ${gb.gaps}; running ${b1.running}`);
      check(b1.running && b1.builds === b0.builds && b1.rebuilds === b0.rebuilds && gb.gaps === 0, "background with hands-free: same engine, every frame kept");
      await fv.leaveHandsFree?.("selftest");
      await micOff();
      const b2 = await P.status();
      SS.setItem("vc.step", "bg2");
      SS.setItem("vc.before", JSON.stringify({ builds: b2.builds, rebuilds: b2.rebuilds }));
      log("BACKGROUND-NOW 10");
      await until(() => document.visibilityState === "hidden", 20000);
      await until(() => document.visibilityState === "visible", 60000);
      await sleep(1200);
      const ret = await press();
      const b3 = await P.status();
      log(`MICSTART press 1.2 s after a return (Mic off, handed off): page ${ret.ms} ms, native ${ret.native} ms (${ret.path}); engines ${b2.builds} -> ${b3.builds}, rebuilds ${b2.rebuilds} -> ${b3.rebuilds}`);
      check(ret.ms > 0 && b3.builds === b2.builds && b3.rebuilds === b2.rebuilds, "return from background: press works on the same engine (no rebuild)");

      SS.removeItem("vc.step");

      // Headset rules (AirPods handoff 2026-11-11). Render heartbeat while a reply plays.
      await micOn();
      const players = [];
      P.addListener("player", (e) => players.push(e));
      el.currentTime = 0;
      await el.play();
      await sleep(800);
      const beats = players.filter((e) => e.type === "rendering" && e.id === el._id);
      check(beats.length >= 1 && el._renderAt > 0 && el.audible, `render heartbeat while playing (${beats.length} beats, frames ${beats.map((b) => b.frames).join(",")}, port ${beats[0]?.port})`);
      // A headset that turns into the speaker unasked: playback pauses, the page holds.
      simulate("headsetLost");
      await sleep(800);
      const g1 = await P.status();
      check(el.paused && window.fvNative.interrupted && g1.routeHeld, `headset lost: the reply paused, the page holds (paused ${el.paused}, held ${window.fvNative.interrupted}, routeHeld ${g1.routeHeld})`);
      const direct = await P.play({ id: "vc-direct", key: toneUrl, at: 0, rate: 1, volume: 0.05, loop: false }).catch((e) => ({ err: String(e.message || e) }));
      check(direct.held === true, `a play on the speaker after the headset left is held, not started (${JSON.stringify(direct)})`);
      await P.stop({ id: "vc-direct" }).catch(() => {});
      let ended2 = false;
      el.onended = () => (ended2 = true);
      const pending = el.play(); // waits for the hold
      await sleep(500);
      check(!ended2 && el._backend === null, "a new play waits while held");
      window.fvNative._release(); // a tap: the speaker is the user's choice
      await pending.catch(() => {});
      await until(() => ended2, 6000);
      check(ended2, "after a tap the reply plays (speaker chosen)");
      simulate("headsetLost");
      await sleep(500);
      const h1 = window.fvNative.interrupted;
      simulate("headsetBack");
      await sleep(500);
      check(h1 && !window.fvNative.interrupted, `headset back: the hold is released by itself (held ${h1} -> ${window.fvNative.interrupted})`);
      el.onended = null;
      // Link hold with the mic off ("always" also holds on the simulator's speaker).
      await P.configure({ hold: -1, live: 0 }); // the silent hold is for when no conversation is live
      await micOff();
      await sleep(500);
      const k1 = await P.status();
      check(k1.holding && k1.engine === "output" && k1.running && !k1.input, `Mic off with hold: the output engine keeps the link busy, no input (holding ${k1.holding}, engine ${k1.engine}, running ${k1.running})`);
      const kp = await press();
      const k2 = await P.status();
      check(kp.ms > 0 && k2.holding && k2.rebuilds === k1.rebuilds, `press from a held link works and holding resumes after (${kp.ms} ms, ${kp.path}, holding ${k2.holding})`);
      log("BACKGROUND-NOW 8");
      await until(() => document.visibilityState === "hidden", 20000);
      await sleep(3000);
      const k3 = await P.status();
      await until(() => document.visibilityState === "visible", 60000);
      check(k3.holding && k3.running && !k3.owned, `hidden (handed to WebKit): the link is still held (holding ${k3.holding}, running ${k3.running}, owned ${k3.owned})`);
      await P.configure({ hold: 0, live: 10 });
      log(`states ${states.slice(-40).map((s) => s.type + (s.why ? "(" + s.why + ")" : "")).join(", ")}`);
      // (d) the old-behavior switch.
      localStorage.setItem("fleetvoice.voiceCore", "off");
      SS.setItem("vc.phase", "2");
      log("reloading with fleetvoice.voiceCore = off");
      await sleep(500);
      location.reload();
      return;
    }

    if (phase === "2") {
      check(st0.core === "legacy" && ne.nativeCore()?.core === "legacy", `switch off: legacy core (status ${st0.core}, configure ${ne.nativeCore()?.core})`);
      await micOn();
      await micOff();
      const a = await P.status();
      const r = [];
      for (let i = 0; i < 3; i++) { r.push(await press()); await sleep(500); }
      const b = await P.status();
      log(`MICSTART legacy Mic off press: page ${JSON.stringify(r.map((c) => c.ms))}; engines made ${a.builds} -> ${b.builds}`);
      check(r.every((c) => c.ms > 0), "legacy: presses get audio");
      check(b.builds >= a.builds + 3, `legacy: every press builds a new engine, as before (${a.builds} -> ${b.builds})`);
      await micOn();
      el.currentTime = 0;
      let ended = false;
      el.onended = () => (ended = true);
      await el.play();
      await until(() => ended, 5000);
      check(ended, "legacy: playback works");
      localStorage.removeItem("fleetvoice.voiceCore");
      localStorage.setItem("fleetvoice.voiceCore", "on");
      SS.setItem("vc.phase", "3");
      log("reloading with the switch back on");
      await sleep(500);
      location.reload();
      return;
    }

    if (phase === "3") {
      check(st0.core === "voicecore", `switch back on: VoiceCore again (${st0.core})`);
      await P.configure({ live: 10, hold: 0 });
      await micOn();
      await micOff();
      const p = await press();
      check(p.ms > 0, `VoiceCore again: a press gets audio (${p.ms} ms, ${p.path})`);
      fv.voiceOn("selftest");
      finish();
    }
  } catch (err) {
    log("fail exception " + (err?.stack || err));
    fails.push("exception");
    finish();
  }
})();
