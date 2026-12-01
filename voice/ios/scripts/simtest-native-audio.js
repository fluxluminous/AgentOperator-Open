// Injected by ios/scripts/simtest-native-audio.sh into the web client (mock mode) inside the
// iOS shell in the simulator. Checks the native audio path (AgentAudio.swift +
// web/native-engine.js): the detector runs on native frames, replies and cues play natively,
// and nothing in the page touches WebKit audio (no getUserMedia, no <audio>.play(), no
// AudioContext), so WebKit never changes the audio session category.
// Output: "FVSELFTEST ..." lines through the shell's fvlog handler, then PASS or FAIL.
(() => {
  const counts = { gum: 0, mediaPlay: 0, ctx: 0 };
  const md = navigator.mediaDevices;
  if (md && md.getUserMedia) {
    const g = md.getUserMedia.bind(md);
    md.getUserMedia = (c) => { counts.gum++; return g(c); };
  }
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () { counts.mediaPlay++; this.muted = true; return play.call(this); };
  for (const n of ["AudioContext", "webkitAudioContext"]) {
    const B = window[n];
    if (B) window[n] = class extends B { constructor(...a) { counts.ctx++; super(...a); } };
  }
  window.__fvCounts = counts;
})();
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
    const P = window.Capacitor?.Plugins?.AgentAudio;
    check(Boolean(window.fvNative?.capture?.native && P), "fvNative.capture and Capacitor.Plugins.AgentAudio present");
    if (!P) return log("FAIL");
    const routes = [];
    window.addEventListener("fvnative", (e) => { if (e.detail?.type === "audioRoute") routes.push(e.detail); });
    const states = [];
    P.addListener("state", (e) => states.push(e));
    const stats = [];
    P.addListener("stats", (e) => stats.push(e));
    let frames = 0, samples = 0, peak = 0;
    const t0 = Date.now();
    const lat = [];
    P.addListener("frames", (e) => { frames++; samples += e.n; lat.push(Date.now() - e.t); });

    // 1. capture: the detector (warm mic) on native frames
    let det = 0;
    const origOnFrame = fv.vad.cb.onFrame;
    fv.vad.cb.onFrame = (f, p) => { det++; for (let i = 0; i < f.length; i += 16) peak = Math.max(peak, Math.abs(f[i])); return origOnFrame(f, p); };
    await fv.vad.start();
    await sleep(4000);
    const st = await P.status();
    log(`status ${JSON.stringify(st)}`);
    check(fv.vad.running && fv.vad._nativeOn, "detector running on the native mic");
    check(det > 60, `detector frames in 4 s: ${det} (about 125 expected), events ${frames}, peak ${peak.toFixed(4)}`);
    check(fv.vad.contextState() === "running" && fv.vad.stream.getAudioTracks()[0].readyState === "live", "contextState running, track live");

    // 2. hold recorder shares the mic
    await fv.ptt.start();
    await sleep(1000);
    const pcm = await fv.ptt.stop();
    check(pcm.length > 12000 && pcm.length < 24000, `hold recorder got ${pcm.length} samples for 1 s`);
    await fv.ptt.release();

    // 3. playback: reply sentences through the speech queue (mock TTS), natively
    const played = [];
    const prevDone = fv.queue.onDone;
    fv.queue.onDone = (item, heard) => { played.push(heard); prevDone(item, heard); };
    const tq = Date.now();
    fv.queue.enqueue("This is the first sentence of the test.", { voice: "af_heart", speed: 1 }, {});
    fv.queue.enqueue("And this is the second one.", { voice: "af_heart", speed: 1 }, {});
    await until(() => fv.queue.audio && !fv.queue.audio.paused, 5000);
    await sleep(300);
    const a = fv.queue.audio;
    check(a && a.constructor && a.constructor.name === "HybridAudio", `queue element is ${a?.constructor?.name}`);
    const mid = a?.currentTime;
    fv.queue.setRate(1.5);
    await until(() => played.length >= 2, 20000);
    check(played.length === 2 && played.every(Boolean), `two sentences played to the end natively (${JSON.stringify(played)}, ${Date.now() - tq} ms, currentTime mid ${mid?.toFixed?.(2)})`);

    // pause / resume / seek on one clip
    fv.queue.enqueue("Pause test sentence that is a little bit longer than the others are.", { voice: "af_heart", speed: 1 }, {});
    await sleep(900);
    fv.queue.pause();
    const p1 = fv.queue.audio.currentTime;
    await sleep(600);
    const p2 = fv.queue.audio.currentTime;
    check(fv.queue.audio.paused && Math.abs(p2 - p1) < 0.01, `pause holds position (${p1.toFixed(2)} -> ${p2.toFixed(2)})`);
    const pos = await P.position({ id: fv.queue.audio._id });
    check(Math.abs(pos.time - p1) < 0.25, `native position matches (${pos.time.toFixed(2)} vs ${p1.toFixed(2)})`);
    fv.queue.resume();
    await until(() => played.length >= 3, 20000);
    check(played.length === 3 && played[2], "resumed clip ended");

    // 3b. a real Kokoro MP3 (web/dev/tts-sample.mp3, if present; the mock serves WAV)
    const mp3 = await fetch("dev/tts-sample.mp3").then((r) => (r.ok ? r.blob() : null)).catch(() => null);
    if (mp3) {
      const el = new (await import(new URL("native-engine.js", document.baseURI).href)).HybridAudio();
      el.src = URL.createObjectURL(mp3);
      el.volume = 0.1;
      let endedAt = 0;
      el.onended = () => (endedAt = Date.now());
      const tm = Date.now();
      await el.play();
      await until(() => endedAt, 15000);
      check(endedAt && Math.abs((endedAt - tm) / 1000 - el.duration) < 0.6, `MP3 decoded and played natively (duration ${el.duration?.toFixed?.(2)} s, took ${((endedAt - tm) / 1000).toFixed(2)} s)`);
    } else log("skip MP3 check (no dev/tts-sample.mp3)");

    // 4. cues: chime and the wait pad, natively
    await fv.cues.chime("received");
    await fv.cues.startAmbient();
    await sleep(1500);
    check(fv.cues.ambientPlaying && fv.cues.pad && !fv.cues.pad.paused, "wait pad playing");
    fv.cues.stopAmbient(300);
    await sleep(800);
    check(fv.cues.pad.paused, "wait pad stopped");

    // 5. background hand-off: playing clip moves to WebKit and back
    fv.queue.enqueue("Background hand-off sentence, long enough to switch in the middle of it.", { voice: "af_heart", speed: 1 }, {});
    await sleep(800);
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    await sleep(700);
    const bg = fv.queue.audio._backend;
    const st2 = await P.status();
    // Since 2026-11-11 (background voice) a hidden page hands its replies to the shell (BgVoice)
    // and the shell keeps the I/O; nothing goes to WebKit's <audio> any more.
    const bgv = await window.Capacitor.Plugins.BgVoice?.status?.().catch(() => null);
    check(bg !== "webkit" && st2.owned && st2.running, `hidden: native keeps the I/O, nothing handed to WebKit (clip on ${bg}, native owned=${st2.owned}, running=${st2.running}, BgVoice armed=${bgv?.armed})`);
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    await sleep(1500);
    const st3 = await P.status();
    check(st3.owned && st3.input, `visible again: native owned=${st3.owned}, capture=${st3.input}, clip on ${fv.queue.audio._backend}`);
    await until(() => played.length >= 4, 20000);
    const mediaPlaysInBg = window.__fvCounts.mediaPlay;
    await sleep(3000);

    // 6. WebKit never asked for the mic or played in the foreground; session untouched
    const c = window.__fvCounts;
    check(c.gum === 0, `getUserMedia calls: ${c.gum}`);
    check(c.ctx === 0, `AudioContexts created: ${c.ctx}`);
    check(mediaPlaysInBg === 0 && c.mediaPlay === 0, `<audio>.play() calls: ${c.mediaPlay} (WebKit never plays; hidden replies go to BgVoice)`);
    const catChanges = routes.filter((r) => r.reason === "category change");
    log(`route events ${routes.length}: ${routes.map((r) => `${r.reason}[${(r.inputs || []).join("+")}]${String(r.category).replace("AVAudioSessionCategory", "")}/${String(r.mode).replace("AVAudioSessionMode", "")}`).join(", ")}`);
    lat.sort((x, y) => x - y);
    log(`bridge latency native->page ms: median ${lat[lat.length >> 1]}, p95 ${lat[Math.floor(lat.length * 0.95)]}, max ${lat[lat.length - 1]} (${lat.length} events)`);
    log(`native stats: ${stats.map((x) => JSON.stringify(x)).join(" | ")}`);
    log(`states: ${states.map((s) => s.type + (s.why ? "(" + s.why + ")" : "")).join(", ")}`);
    const fin = await P.status();
    log(`final status ${JSON.stringify(fin)}; ${frames} frame events, ${samples} samples in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    check(catChanges.length <= 2, `category changes while native: ${catChanges.length} (the hand-off may cause up to 2)`);
    log(fails.length ? `FAIL ${fails.length}: ${fails.join("; ")}` : "PASS");
  } catch (err) {
    log("FAIL exception " + (err && (err.message + " code=" + err.code + " " + err.stack) || err));
  }
})();
