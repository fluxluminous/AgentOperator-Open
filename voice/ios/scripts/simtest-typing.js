// Injected by ios/scripts/simtest-native-audio.sh --typing into the web client (mock mode) inside
// the iOS shell in the simulator. Proves "typing lets go of the mic" (web/typingmic.js,
// AgentAudio.typing, 2026-11-11) on the real engines:
//  T1 Waiting for Hey: focus on the message field stops the duplex engine (no input in the app),
//     blur brings it back (same engine), wake listening back
//  T2 10 focus/blur cycles: zero new engines, zero rebuilds, no session re-activation; blur to
//     first frame at the page measured
//  T3 a live conversation from Mic off: focus lets go of the held call I/O, blur takes it back
//  T4 a reply playing when the field is focused keeps playing (moves to the output engine) and
//     ends; a reply arriving while typing plays output-only (no input)
//  T5 a press while typing takes the mic back (the shell ends typing, the page restores);
//     press to first chunk while typing and right after blur
//  T6 typing in a live conversation with the link hold ("always": the speaker too in the
//     simulator): the output engine renders silence, no input; blur back to the duplex
//  T7 the switch off: the shell ignores typing
// The simulator cannot show the keyboard's dictation working (no dictation, no real mic).
// Prints FVSELFTEST lines, then PASS or FAIL.
(async () => {
  const log = (s) => {
    const line = "FVSELFTEST " + s;
    try { window.webkit.messageHandlers.fvlog.postMessage(line); } catch { console.log(line); }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms, step = 20) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(step); } return null; };
  const med = (a) => { const b = a.filter((x) => x >= 0).sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : null; };
  const fails = [];
  const check = (ok, msg) => { log((ok ? "ok   " : "fail ") + msg); if (!ok) fails.push(msg); };
  try {
    if (!document.getElementById("sessionList")) return;
    const fv = await until(() => window.__fv, 20000);
    if (!fv) return log("FAIL no __fv (open with ?mock=1)");
    const tm = await until(() => window.__fvTyping, 5000);
    const ne = await import(new URL("native-engine.js", document.baseURI).href);
    const nm = ne.nativeMic;
    const P = window.Capacitor.Plugins.AgentAudio;
    log(`shell ${window.fvNative?.shellBuild} capture ${JSON.stringify(window.fvNative?.capture)} typingCapable ${ne.nativeTypingCapable()}`);
    const states = [];
    P.addListener("state", (e) => states.push(e));
    const field = document.getElementById("typeInput");
    const focus = () => field.focus();
    const blur = () => field.blur();
    await until(() => document.querySelector("#sessionList button.session"), 10000);
    document.querySelector("#sessionList button.session")?.click();
    await sleep(1500);
    await until(() => ne.nativeCore(), 5000);
    check(ne.nativeTypingCapable(), "the shell offers typing (fvNative.capture.typing, AgentAudio.typing)");
    const fresh = () => nm.running && performance.now() - nm.lastFrameAt < 300;
    const micOn = async () => { fv.voiceOn("selftest"); await fv.enterStandby("selftest").catch(() => {}); return until(fresh, 15000); };
    const micOff = async () => { await fv.voiceOff("selftest"); await until(() => !nm.held, 5000); await sleep(800); };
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
    // A quiet tone as a reply stand-in (the Mac output is muted during the run anyway).
    const tone = (sec) => {
      const n = Math.round(16000 * sec), b = new ArrayBuffer(44 + n * 2), v = new DataView(b);
      const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
      w(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); w(8, "WAVEfmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
      v.setUint32(24, 16000, true); v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, "data"); v.setUint32(40, n * 2, true);
      for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.sin(i / 8) * 600), true);
      return URL.createObjectURL(new Blob([b], { type: "audio/wav" }));
    };
    const el = new ne.HybridAudio();
    el.src = tone(4);
    el.volume = 0.05;
    const typingOn = () => until(async () => { const s = await P.status(); return s.typing ? s : null; }, 4000);
    const typingOff = () => until(async () => { const s = await P.status(); return !s.typing ? s : null; }, 4000);
    const inputOff = (s) => !(s.engine === "duplex" && s.running) && !s.capture;

    // T1. Waiting for Hey.
    await P.configure({ live: 10, hold: 0, typing: "on" });
    check(Boolean(await micOn()), "Waiting for Hey: frames flow");
    // The first cue builds the output engine on its own clock (before or after the first
    // capture): let it land before the baseline, so T1 counts only what focus and blur build.
    await sleep(2000);
    const a0 = await P.status();
    focus();
    const t1 = await typingOn();
    await sleep(400);
    const t1b = await P.status();
    check(Boolean(t1) && inputOff(t1b) && !fv.state.micOn, `focus: typing, the duplex engine stopped, no capture, wake off (engine ${t1b.engine}, running ${t1b.running}, capture ${t1b.capture}, micOn ${fv.state.micOn})`);
    check(/^Typing: mic released/.test(document.getElementById("micLabel").textContent), `the button says so ("${document.getElementById("micLabel").textContent}")`);
    let tb = performance.now();
    blur();
    const back1 = await until(fresh, 8000, 5);
    const blurMs = back1 ? Math.round(performance.now() - tb) : -1;
    const t1c = await P.status();
    check(Boolean(back1) && fv.state.micOn && fv.state.standby && !t1c.typing && t1c.engine === "duplex" && t1c.running, `blur: Waiting for Hey again on the duplex engine (${blurMs} ms to the first frame)`);
    check(t1c.builds === a0.builds && t1c.rebuilds === a0.rebuilds, `T1: same engines (${a0.builds} -> ${t1c.builds}), no rebuild (${a0.rebuilds} -> ${t1c.rebuilds})`);

    // T2. 10 cycles.
    await sleep(500);
    const c0 = await P.status();
    const blurs = [];
    for (let i = 0; i < 10; i++) {
      focus();
      await typingOn();
      await until(() => !nm.running, 3000);
      await sleep(300);
      tb = performance.now();
      blur();
      const ok = await until(() => nm.running && nm.lastFrameAt > tb, 8000, 5);
      blurs.push(ok ? Math.round(performance.now() - tb) : -1);
      await sleep(300);
    }
    const c1 = await P.status();
    log(`TYPING 10 focus/blur cycles: blur to first frame ms ${JSON.stringify(blurs)} median ${med(blurs)}; engines ${c0.builds} -> ${c1.builds}, rebuilds ${c0.rebuilds} -> ${c1.rebuilds}, duplex starts ${c0.duplexStarts} -> ${c1.duplexStarts}, activations ${c0.activations} -> ${c1.activations}, typing cycles ${c0.typingCycles} -> ${c1.typingCycles}`);
    check(blurs.every((x) => x > 0), "10 cycles: the mic came back every time");
    check(c1.builds === c0.builds && c1.rebuilds === c0.rebuilds && c1.activations === c0.activations, "10 cycles: zero new engines, zero rebuilds, no session re-activation");
    check(c1.duplexStarts - c0.duplexStarts === 10 && c1.typingCycles - c0.typingCycles === 10, `10 cycles: exactly one duplex start per blur (${c1.duplexStarts - c0.duplexStarts}) and one typing spell per focus (${c1.typingCycles - c0.typingCycles})`);

    // T3. A live conversation from Mic off.
    await micOff();
    await press();
    await sleep(600);
    const l1 = await P.status();
    check(l1.live && l1.engine === "duplex" && l1.running && !l1.capture, `a press from Mic off: conversation live, call I/O held (live ${l1.live}, running ${l1.running})`);
    focus();
    await typingOn();
    await sleep(400);
    const l2 = await P.status();
    check(l2.live && inputOff(l2), `focus in a live conversation: the held I/O lets go, still live (live ${l2.live}, engine ${l2.engine}, running ${l2.running})`);
    blur();
    await typingOff();
    await sleep(500);
    const l3 = await P.status();
    check(l3.live && l3.engine === "duplex" && l3.running && fv.state.voiceOff && l3.rebuilds === l1.rebuilds && l3.builds === l1.builds, `blur: the call I/O is held again, still Mic off, same engine (running ${l3.running}, engines ${l1.builds} -> ${l3.builds})`);

    // T4. A reply playing across focus; a reply arriving while typing.
    await micOn();
    let ended = false;
    el.onended = () => (ended = true);
    el.currentTime = 0;
    await el.play();
    await sleep(800);
    const r0 = await P.status();
    const pos0 = el.currentTime;
    focus();
    await typingOn();
    await sleep(600);
    const r1 = await P.status();
    const pos1 = el.currentTime;
    await sleep(600);
    const pos2 = el.currentTime;
    check(r1.engine === "output" && r1.running && !r1.input && !el.paused && pos2 > pos1 && pos1 > pos0, `focus during a reply: it keeps playing on the output engine, no input (engine ${r1.engine}, input ${r1.input}, position ${pos0.toFixed(2)} -> ${pos1.toFixed(2)} -> ${pos2.toFixed(2)})`);
    await until(() => ended, 6000);
    check(ended, "the reply played to its end while typing");
    const r2 = await P.status();
    check(inputOff(r2) && r2.typing, `after the reply, still typing, no input (engine ${r2.engine}, running ${r2.running})`);
    ended = false;
    el.currentTime = 0;
    await el.play();
    await sleep(500);
    const r3 = await P.status();
    check(r3.engine === "output" && r3.running && !r3.input && r3.typing, `a reply arriving while typing plays output-only, the mic is not taken back (engine ${r3.engine}, input ${r3.input})`);
    await until(() => ended, 6000);
    el.onended = null;
    check(r3.rebuilds === r0.rebuilds && r3.builds === r0.builds, `T4: no new engine, no rebuild (${r0.builds} -> ${r3.builds}, ${r0.rebuilds} -> ${r3.rebuilds})`);
    blur();
    await until(fresh, 8000);

    // T5. A press while typing; a press right after blur.
    const pw = [];
    for (let i = 0; i < 5; i++) {
      focus();
      await typingOn();
      await until(() => !nm.running, 3000);
      await sleep(300);
      const r = await press();
      pw.push(r);
      const s = await P.status();
      if (i === 0) check(!s.typing && !tm.active, `a press while typing ends it in the shell and the page (shell ${s.typing}, page ${Boolean(tm.active)})`);
      await until(fresh, 8000);
      blur();
      await sleep(500);
    }
    log(`MICSTART press while typing (mic released): page ${JSON.stringify(pw.map((c) => c.ms))} median ${med(pw.map((c) => c.ms))}; native ${JSON.stringify(pw.map((c) => c.native))} median ${med(pw.map((c) => c.native))}; paths ${[...new Set(pw.map((c) => c.path))]}`);
    check(pw.every((c) => c.ms > 0), "every press while typing got audio");
    const pb = [];
    for (let i = 0; i < 5; i++) {
      focus();
      await typingOn();
      await until(() => !nm.running, 3000);
      await sleep(300);
      blur();
      pb.push(await press());
      await sleep(500);
    }
    log(`MICSTART press at once after blur: page ${JSON.stringify(pb.map((c) => c.ms))} median ${med(pb.map((c) => c.ms))}; native ${JSON.stringify(pb.map((c) => c.native))}; paths ${[...new Set(pb.map((c) => c.path))]}`);
    check(pb.every((c) => c.ms > 0), "every press right after blur got audio");

    // T6. Typing in a live conversation with the link hold (the simulator speaker counts).
    await P.configure({ hold: -1 });
    await micOff();
    await press();
    await sleep(600);
    focus();
    await typingOn();
    await sleep(500);
    const h1 = await P.status();
    check(h1.holding && h1.engine === "output" && h1.running && !h1.input, `typing, live, hold: silence on the output engine keeps the link, no input (holding ${h1.holding}, engine ${h1.engine}, input ${h1.input})`);
    blur();
    await typingOff();
    await sleep(500);
    const h2 = await P.status();
    check(!h2.holding && h2.engine === "duplex" && h2.running && h2.rebuilds === h1.rebuilds, `blur: back to the held call I/O on the duplex engine (holding ${h2.holding}, engine ${h2.engine})`);
    await P.configure({ hold: 0 });

    // T7. The switch off.
    await P.configure({ typing: "off" });
    const o1 = await P.typing({ on: true, why: "selftest" });
    check(o1.typingOff === true && !o1.typing, "typing switch off: the shell ignores typing");
    await P.configure({ typing: "on" });

    const end = await P.status();
    log(`TYPING totals: engines ${a0.builds} -> ${end.builds}, rebuilds ${a0.rebuilds} -> ${end.rebuilds}, typing spells ${end.typingCycles}; states ${states.filter((s) => s.type === "typing").length} typing events`);
    check(end.rebuilds === a0.rebuilds, `the whole run: zero rebuilds (${a0.rebuilds} -> ${end.rebuilds})`);
    fv.voiceOn("selftest");
    log(fails.length ? `FAIL ${fails.length}: ${fails.join("; ")}` : "PASS");
  } catch (err) {
    log("fail exception " + (err?.stack || err));
    log(`FAIL exception`);
  }
})();
