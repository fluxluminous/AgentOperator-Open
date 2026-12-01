// Injected by ios/scripts/simtest-oneaudio.sh (build 18, 2026-11-19): one audio owner, one session
// configuration. The app is armed (always-on mic live), then the brief's sequence: 10 presses in
// front, the app to the background (the run script opens Settings), 10 presses there, 3 quick taps,
// back, mute, unmute, a reply spoken and a replay, AirPods presses (remote commands) and an audio
// lock change. VoiceCore counts every session configuration change and engine rebuild with its
// reason (status: sessionChanges, configUnexpected, engineRebuilds, rebuildsUnexpected); expected:
// none after arming except mute and unmute (and the lock change, deliberate).
// Nothing here is heard: the run script mutes the Mac. Output: FVSELFTEST lines, then PASS or FAIL.
(async () => {
  const log = (s) => {
    const line = "FVSELFTEST " + s;
    try { window.webkit.messageHandlers.fvlog.postMessage(line); } catch { console.log(line); }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms, step = 200) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(step); } return null; };
  const fails = [];
  const check = (ok, msg) => { log((ok ? "ok   " : "fail ") + msg); if (!ok) fails.push(msg); };
  const mark = (name) => log("mark " + name);
  const mock = (path, body) => fetch(new URL(path, location.origin), body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}).then((r) => r.json());
  const PRYME = "00000000-0000-0000-0000-0000000B0771";
  try {
    const B = await until(() => window.__fvBooted && window.__fv && window.Capacitor?.Plugins?.ButtonLink && window.Capacitor?.Plugins?.AgentAudio, 30000);
    check(Boolean(B), "page booted with the ButtonLink and AgentAudio plugins");
    if (!B) throw new Error("no plugin");
    const P = window.Capacitor.Plugins;
    const BL = P.ButtonLink, PTT = P.PushToTalk, AB = P.ActionButton, AA = P.AgentAudio, LAB = P.BLELab, NP = P.NowPlaying;
    const fv = window.__fv;
    check(window.fvNative?.capture?.oneOwner === true && window.fvNative?.capture?.audioLock === true, "the shell says oneOwner and audioLock");
    const one = atob(window.FV_SPEECH_B64 || "");
    const speech = btoa(one.repeat(Math.ceil(1920000 * 3 / Math.max(1, one.length))));
    await AB.simulate({ pcm: speech });
    const down = () => BL.simulate({ op: "send", hex: "01" });
    const up = () => BL.simulate({ op: "send", hex: "00" });
    const counts = async () => { const s = await AA.status(); return { c: s.sessionChanges, u: s.configUnexpected, r: s.engineRebuilds, ru: s.rebuildsUnexpected, b: s.engineBuilds, shape: s.shapeNow, want: s.shape, armed: s.audioArmed, lock: s.lock, app: s.appActive, reasons: s.configReasons }; };
    const same = (a, b) => a.c === b.c && a.r === b.r && a.u === 0 && a.ru === 0 && b.u === 0 && b.ru === 0;
    const fmt = (x) => JSON.stringify({ c: x.c, u: x.u, r: x.r, ru: x.ru, b: x.b, shape: x.shape, lock: x.lock });

    await mock("mock/delivery", { mode: "lifecycle", reset: true, deliver_ms: 300 });
    await until(() => fv.state.sessions?.length, 10000);
    const s1 = fv.state.sessions.filter((s) => s.attachable !== false)[0];
    if (fv.state.activeId !== s1.session_id) await fv.selectSession(s1.session_id);
    const sc = await LAB.run({ op: "scan", args: { seconds: 1.5 }, agent: "The owner", source: "owner" });
    check(sc.ok, "lab scan");
    await until(async () => (await BL.status()).suggested.some((x) => x.id === PRYME), 4000);
    check((await BL.use({ id: PRYME, name: "" })).ok === true, "Use as my button");
    check(Boolean(await until(async () => { const d = (await BL.status()).devices[0]; return d?.connected && d.subscribed.includes("FFE1") ? d : null; }, 15000)), "the button is connected");
    check(Boolean(await until(async () => (await PTT.status()).joined, 10000)), "lock screen talk joined (the fallback is ready)");

    // A. Armed.
    mark("A armed");
    const live = await until(async () => { const s = await AA.alwaysOn({ why: "selftest" }); return s.phase === "live" ? s : null; }, 25000, 500);
    check(Boolean(live) && live.lock === "call" && Array.isArray(live.locks) && live.locks.length === 5, "A: the always-on mic is live, lock call, five locks offered (" + JSON.stringify(live && { phase: live.phase, lock: live.lock, n: live.locks?.length }) + ")");
    const a0 = await counts();
    check(a0.armed === true && a0.shape === a0.want && /playAndRecord\/voiceChat\/\[speaker,hfp,a2dp,mix\]\+vp/.test(a0.shape), "A: armed, the session is the call lock's one configuration (" + fmt(a0) + ")");
    check(a0.u === 0 && a0.ru === 0, "A: nothing unexpected while arming (" + JSON.stringify(a0.reasons) + ")");
    const st0 = await AA.status();
    check(st0.duplexVP === true && st0.running === true && st0.input === true && st0.standbyInput === true, "A: one duplex engine with voice processing, input running for the always-on mic");

    // B. 10 presses in front (the page records on the same engine and session).
    mark("B front presses");
    for (let i = 0; i < 10; i++) { await down(); await sleep(700 + (i % 3) * 400); await up(); await sleep(900); }
    await sleep(1500);
    const b0 = await counts();
    check(same(b0, a0), "B: 10 presses in front: no configuration change, no rebuild (" + fmt(b0) + ")");

    // C. The app to the background; 10 presses and 3 quick taps there.
    mark("C background");
    log("BACKGROUND-NOW 45");
    const bgState = (await until(async () => { const st = await AA.status(); return st.appActive === false ? st : null; }, 20000, 500)) || (await AA.status());
    await sleep(1500);
    for (let i = 0; i < 10; i++) { await down(); await sleep(800); await up(); await sleep(1000); }
    for (let i = 0; i < 3; i++) { await down(); await sleep(120); await up(); await sleep(700); }
    const c0 = await counts();
    log("background presses ran with appActive=" + c0.app + " (at the start: " + bgState.appActive + ")");
    check(same(c0, a0), "C: background, 10 presses and 3 quick taps: no configuration change, no rebuild (" + fmt(c0) + ")");
    await until(async () => (await AA.status()).appActive === true, 60000, 1000);
    await sleep(2000);
    const c1 = await counts();
    check(same(c1, a0), "C: back in front: no configuration change, no rebuild (" + fmt(c1) + ")");
    check(bgState.appActive === false, "C: the presses ran with the app in the background (appActive false at their start)");

    // D. Mute, unmute.
    mark("D mute");
    const m = await AA.alwaysOn({ muted: true, why: "selftest mute" });
    const d0 = await until(async () => { const s = await counts(); return s.c === a0.c + 1 ? s : null; }, 5000);
    check(Boolean(d0) && /^playback\/default\/\[mix\]$/.test(d0.shape) && d0.u === 0, "D: muted: one change, to the plain playback session (" + (d0 ? fmt(d0) : "none") + ")");
    const sm = await AA.status();
    check(sm.sessionMuted === true && sm.input === false && sm.standbyInput === false && sm.engine !== "duplex", "D: muted: no input, the duplex engine gone (" + JSON.stringify({ input: sm.input, engine: sm.engine }) + ")");
    check(m.muted === true, "D: the always-on mic says muted");
    mark("D unmute");
    await AA.alwaysOn({ muted: false, why: "selftest unmute" });
    const back = await until(async () => { const s = await AA.alwaysOn({ why: "selftest" }); return s.phase === "live" ? s : null; }, 25000, 500);
    const d1 = await counts();
    check(Boolean(back) && d1.c === a0.c + 2 && d1.r === a0.r + 1 && d1.u === 0 && d1.ru === 0 && d1.shape === a0.shape,
      "D: unmuted: live again, mute and unmute made exactly two changes and one rebuild (" + fmt(d1) + ")");

    // E. A reply spoken and a replay (on the one engine).
    mark("E reply");
    const wav = (() => { const n = 16000; const h = new ArrayBuffer(44 + n * 2); const v = new DataView(h); const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
      w(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); w(8, "WAVE"); w(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
      v.setUint32(24, 16000, true); v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, "data"); v.setUint32(40, n * 2, true);
      for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.sin(i / 8) * 3000), true);
      let b = ""; const u = new Uint8Array(h); for (let i = 0; i < u.length; i++) b += String.fromCharCode(u[i]); return btoa(b); })();
    await AA.load({ key: "selftest-reply", data: wav });
    await AA.play({ id: "selftest-reply", key: "selftest-reply", at: 0, rate: 1, volume: 1, loop: false });
    await sleep(1600);
    await AA.play({ id: "selftest-reply", key: "selftest-reply", at: 0, rate: 1, volume: 1, loop: false }); // the replay
    await sleep(1600);
    const e0 = await counts();
    check(e0.c === d1.c && e0.r === d1.r && e0.u === 0, "E: a reply and a replay: no change (" + fmt(e0) + ")");
    check((await AA.status()).engine === "duplex", "E: they played on the duplex engine (the one that records)");

    // F. AirPods presses (remote commands): one press talks, the next sends; two and three are the button's.
    mark("F stems");
    const n0 = (await mock("mock/sends")).length;
    const r1 = await NP.simulate({ cmd: "toggle", system: true });
    const capt = await until(async () => ((await AA.status()).capture ? true : null), 2000, 100);
    await sleep(2500);
    const r2 = await NP.simulate({ cmd: "toggle", system: true });
    const stopped = await until(async () => (!(await AA.status()).capture ? true : null), 3000, 100);
    check(r1.result === "success" && r2.result === "success", "F: the two AirPods presses were taken");
    check(Boolean(capt) && Boolean(stopped), "F: one press started the button's talk (the page recorded), the next ended it");
    const sent = await until(async () => ((await mock("mock/sends")).length > n0 ? true : null), 15000);
    log("F: the toggled talk " + (sent ? "was sent" : "was not sent (the page's own press rules decide; a reply was speaking at the press)"));
    await NP.simulate({ cmd: "next", system: true });
    await sleep(2500);
    await NP.simulate({ cmd: "previous", system: true });
    await sleep(2500);
    const f0 = await counts();
    check(f0.c === d1.c && f0.r === d1.r && f0.u === 0, "F: AirPods presses: no change (" + fmt(f0) + ")");

    // G. An audio lock change: one deliberate change, one rebuild (voice processing off), then back.
    mark("G lock");
    await AA.alwaysOn({ lock: "music", why: "selftest lock" });
    const g0 = await until(async () => { const s = await counts(); return s.lock === "music" && s.shape === s.want && s.c === f0.c + 1 ? s : null; }, 8000);
    check(Boolean(g0) && /playAndRecord\/default\/\[speaker,a2dp,mix\]$/.test(g0.shape) && g0.u === 0, "G: music: one change to playAndRecord/default, no HFP (" + (g0 ? fmt(g0) : fmt(await counts())) + ")");
    const g1 = await until(async () => { const s = await AA.status(); return s.duplexVP === false && s.running && s.input ? s : null; }, 8000);
    check(Boolean(g1) && (await counts()).r === f0.r + 1 && (await counts()).ru === 0, "G: the engine rebuilt once without voice processing, input running");
    for (let i = 0; i < 3; i++) { await down(); await sleep(800); await up(); await sleep(900); }
    const g2 = await counts();
    check(g2.c === f0.c + 1 && g2.r === f0.r + 1 && g2.u === 0, "G: 3 presses in music mode: no change (" + fmt(g2) + ")");
    await AA.alwaysOn({ lock: "call", why: "selftest lock back" });
    await until(async () => (await counts()).lock === "call", 8000);
    await sleep(2000);
    const g3 = await counts();
    check(g3.u === 0 && g3.ru === 0 && g3.shape === a0.shape, "G: back to call, nothing unexpected (" + fmt(g3) + ")");
    log("reasons " + JSON.stringify(g3.reasons));
    await PTT.setEnabled({ on: false });
  } catch (e) {
    check(false, "error " + (e?.message || e));
  }
  log(fails.length ? "FAIL " + fails.length : "PASS");
})();
