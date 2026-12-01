// Injected by ios/scripts/simtest-buttonlink.sh into the web client (mock mode) inside the iOS
// shell in the simulator, with FV_BLE_FAKE=buttons (FakeButtonRadio: a button like the expected
// Pryme SMART and an unknown one), FV_PTT_SIM=1 (a simulated Push to Talk channel) and
// FV_BUTTON_AUTOALLOW=1 (the simulator's Allow dialog has no one to tap it). Everything else is
// the real code: the lab engine, ButtonLinkEngine, ButtonLink (host, plugin), PushToTalkLink's
// capture and delivery, buttonmap.js, buttonlab.js, app.js.
// Output: "FVSELFTEST ..." lines through the shell's fvlog handler, then PASS or FAIL.
(async () => {
  const log = (s) => {
    const line = "FVSELFTEST " + s;
    try { window.webkit.messageHandlers.fvlog.postMessage(line); } catch { console.log(line); }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(150); } return null; };
  const fails = [];
  const check = (ok, msg) => { log((ok ? "ok   " : "fail ") + msg); if (!ok) fails.push(msg); };
  const mock = (path, body) => fetch(new URL(path, location.origin), body ? { method: "POST", body: JSON.stringify(body) } : {}).then((r) => r.json());
  const PRYME = "00000000-0000-0000-0000-0000000B0771";
  const MYSTERY = "00000000-0000-0000-0000-0000000B0772";
  const VC = "6E400003-B5A3-F393-E0A9-E50E24DCCA9E";
  try {
    const B = await until(() => window.__fvBooted && window.__fv?.buttonLab && window.Capacitor?.Plugins?.ButtonLink, 20000);
    check(Boolean(B), "page booted with the ButtonLink plugin, Talk buttons mounted");
    if (!B) throw new Error("no plugin");
    const fv = window.__fv;
    // A voice at the (silent) simulator microphone for the whole run: the sentence, over and over.
    const one = atob(window.FV_SPEECH_B64 || "");
    await window.Capacitor.Plugins.ActionButton?.simulate?.({ pcm: btoa(one.repeat(Math.ceil(1920000 / Math.max(1, one.length)))) });
    const PTT = window.Capacitor.Plugins.PushToTalk;
    if (window.FV_OUTSIDE) { // OUTSIDE_CAPTURE=ptt: chosen as Settings does (seventeenth build)
      const sel = document.getElementById("outsideCaptureSel");
      if (sel) { sel.value = window.FV_OUTSIDE; sel.dispatchEvent(new Event("change")); }
      await sleep(800);
      const oc = await window.Capacitor.Plugins.AgentAudio?.alwaysOn?.({ why: "selftest" }).catch(() => null);
      check(oc?.mode === window.FV_OUTSIDE, "outside capture set to " + window.FV_OUTSIDE);
    }
    const LAB = window.Capacitor.Plugins.BLELab;
    const bev = [], pev = [], aev = [], fev = [], lev = [];
    B.addListener("button", (e) => bev.push(e));
    B.addListener("action", (e) => aev.push(e));
    B.addListener("failed", (e) => fev.push(e));
    B.addListener("learn", (e) => lev.push(e));
    PTT.addListener("ptt", (e) => pev.push(e));
    const st0 = await B.status();
    log("status " + JSON.stringify(st0).slice(0, 300));
    check(st0.supported === true && st0.devices.length === 0 && st0.radio === "not started", "no button yet, radio not started at launch");

    await mock("mock/delivery", { mode: "lifecycle", reset: true });
    await until(() => fv.state.sessions?.length, 10000);
    const s1 = fv.state.sessions.filter((s) => s.attachable !== false)[0];
    if (fv.state.activeId !== s1.session_id) await fv.selectSession(s1.session_id);

    // 1. A scan in the lab: suggestions and a "Use as my button" on the row; nothing connected.
    const sc = await LAB.run({ op: "scan", args: { seconds: 1.5 }, agent: "The owner", source: "owner" });
    check(sc.ok && (sc.data.devices || []).some((d) => d.name === "PTT-M1A2B"), "lab scan finds PTT-M1A2B");
    const sug = await until(async () => { const s = await B.status(); return s.suggested.some((x) => x.id === PRYME) ? s : null; }, 4000);
    check(Boolean(sug) && sug.devices.length === 0, "suggested as a talk button, not connected");
    await window.__fv.bleLab?.refresh?.();
    // 2. Use as my button (the phone's Allow is auto-answered in this selftest only).
    const u = await B.use({ id: PRYME, name: "" });
    check(u.ok === true, "Use as my button: allowed");
    const conn = await until(async () => { const s = await B.status(); const d = s.devices[0]; return d?.connected && d.subscribed.includes("FFE1") ? d : null; }, 5000);
    check(Boolean(conn) && conn.confidence === "confirmed", "connected, subscribed to FFE1, profile confirmed (tested on a real unit): " + JSON.stringify(conn || {}).slice(0, 200));
    const box = await until(() => document.getElementById("btnLab"), 3000);
    check(Boolean(box) && /PTT-M1A2B: Connected, recognised/.test(box.textContent) && !/untested/.test(box.textContent), "lab screen lists it: " + (box?.textContent || "").slice(0, 120));
    const mapSec = await until(() => { fv.buttonMap?.refresh?.(); return /PTT-M1A2B/.test(document.getElementById("buttonsSection")?.textContent || ""); }, 4000);
    check(Boolean(mapSec), "Settings > Bluetooth buttons shows it with its mapping");

    // 2b. No switch: pairing joined lock screen talk by itself; Settings shows a line, no toggle.
    check(Boolean(await until(async () => (await PTT.status()).joined, 5000)), "button paired: lock screen talk joined by itself");
    check(!document.getElementById("lockTalkToggle") && /Lock screen talk is on/.test(document.getElementById("lockTalkSection")?.textContent || ""),
          "Settings: no switch, a line: " + (document.getElementById("lockTalkSection")?.textContent || "").slice(0, 100));
    // 3. App in front: the page's own hold path (joined or not, 2026-11-12).
    bev.length = 0;
    await B.simulate({ op: "send", hex: "01" });
    await sleep(900);
    await B.simulate({ op: "send", hex: "00" });
    await until(() => bev.length >= 2, 3000);
    check(bev.map((e) => e.phase).join(",") === "down,up" && bev[0].button === "ptt", "in front: down and up reach the page (" + JSON.stringify(bev.map((e) => e.phase)) + ")");
    check(!pev.some((e) => e.type === "begin"), "in front: no Push to Talk transmission");
    check(!aev.some((e) => e.action === "stop"), "app in front: the app sends no stop at the down; the page pauses, or stops at a hold (the single tap rule)");

    // 4. Page frozen (selftest: deaf), joined: a Push to Talk transmission; the page takes the
    // recording when it is back.
    await mock("mock/stt", { text: "Button test message one." });
    await PTT.simulate({ op: "deaf", seconds: 4 }); // a frozen page hears nothing: checked through the plugin
    pev.length = 0; bev.length = 0;
    await B.simulate({ op: "send", hex: "01" });
    check(Boolean(await until(async () => (await PTT.status()).transmitting, 3000)), "page frozen: the button down began a transmission");
    await sleep(2500); // past the cue's cap (1.5 s after the activation) even if the simulator's mic stays silent
    await B.simulate({ op: "send", hex: "00" });
    const rec = await until(async () => (await PTT.pending()).items.find((i) => i.source === "ble" && i.state !== "recording" && i.ms > 0), 4000);
    check(Boolean(rec) && rec.ms > 600, "button up: recorded " + (rec?.ms || 0) + " ms");
    // The listening cue (2026-11-16, twelfth build): not at the down, but once the session is
    // active, the recording has a real sample (iOS let go of the mic) and the route has been
    // quiet 250 ms (the simulated channel activates 150 ms after the begin); at most 1.5 s after
    // the activation; kept out of the recording; the player's answer and the vibration logged.
    const lc = (await B.status()).listenCue || {};
    check((lc.how === "live" && lc.micAfterActiveMs >= 0 && lc.afterActiveMs >= 240) || (lc.how === "cap" && lc.micAfterActiveMs === -1),
          "listening cue after the hand-over and the microphone, not at the down: " + JSON.stringify(lc));
    check(lc.afterActiveMs <= 1600 && lc.waitMs < 2500, "within the cap (" + lc.afterActiveMs + " ms after the activation)");
    check(lc.playerVolume > 0 && lc.playerVolume <= 1 && lc.cueMs >= 250 && lc.cueMs <= 450 && lc.muteMs === lc.cueMs + 250,
          "the cue is 250 to 450 ms (ptt_listen: 130 ms lead + listen_start, 97d41ab) (" + lc.cueMs + "), the player fallback's level follows the system volume, and the recording is kept silent for the cue plus 250 ms (" + lc.muteMs + ")");
    check(lc.session && lc.session.cat === "PlayAndRecord" && typeof lc.session.inputMuted === "boolean" && lc.session.haptics === true,
          "the moment is logged: session, route, mic mute, haptics allowed: " + JSON.stringify(lc.session || null));
    check(Boolean(lc.result) && ["played", "engine"].includes(lc.result.verdict) && lc.result.ok === true,
          "the player's answer is logged and it ran: " + JSON.stringify(lc.result || null));
    check(Boolean(lc.result) && ["engine", "capture", "player"].includes(lc.result.how) && typeof lc.result.nodeVolume === "number"
          && typeof lc.result.ducking === "string" && typeof lc.result.inputMuted === "boolean" && typeof lc.result.route === "string",
          "listen-cue-out says how, node volume, ducking, input mute and route");
    check(lc.result?.how !== "engine" || lc.result.nodeVolume === 1, "on VoiceCore's engine at full node volume");
    const muted = (await PTT.status()).lastMutedMs;
    check(muted >= lc.cueMs && muted <= lc.muteMs + 40, "the cue never lands in the recording: " + muted + " ms written as silence (cue " + lc.cueMs + " ms)");
    check(bev.length === 0, "the page got no raw button events (Push to Talk had it)");
    await sleep(2600); // deaf over: the page is back (sent natively meanwhile; it shows it on its next look)
    document.dispatchEvent(new Event("visibilitychange"));
    check(Boolean(await until(async () => !(await PTT.pending()).items.some((i) => i.uid === rec?.uid), 10000)), "the page took the recording");

    // 4b. The phone's background case: the recording on an engine of its
    // own (VoiceCore not capturing). The cue plays on that engine's node at full volume.
    await mock("mock/stt", { text: "Button test message one b." });
    await PTT.simulate({ op: "ownEngine", seconds: 1 });
    await PTT.simulate({ op: "deaf", seconds: 4 });
    await B.simulate({ op: "send", hex: "01" });
    check(Boolean(await until(async () => (await PTT.status()).transmitting, 3000)), "own engine: the button down began a transmission");
    await sleep(2500);
    const during2 = await PTT.status(); // the cue (280 ms) is long over: only the listening loop plays now
    await B.simulate({ op: "send", hex: "00" });
    const after2 = await until(async () => { const s = await PTT.status(); return s.transmitting ? null : s; }, 3000);
    const rec2 = await until(async () => (await PTT.pending()).items.find((i) => i.source === "ble" && i.uid !== rec?.uid && i.state !== "recording" && i.ms > 0), 4000);
    await PTT.simulate({ op: "ownEngine", seconds: 0 });
    check(Boolean(rec2) && rec2.ms > 600, "own engine: recorded " + (rec2?.ms || 0) + " ms");
    const lc2 = (await B.status()).listenCue || {};
    check(lc2.result?.how === "capture" && lc2.result.verdict === "played" && lc2.result.nodeVolume === 1 && lc2.result.positionMs > 0,
          "own engine: the cue played on the capture engine's node at full volume: " + JSON.stringify(lc2.result || null));
    const muted2 = (await PTT.status()).lastMutedMs;
    check(muted2 >= lc2.cueMs && muted2 <= lc2.muteMs + 40, "own engine: the cue kept out of the recording (" + muted2 + " ms silent)");
    // Fifteenth build: the listening loop after the cue, only once the mic is live,
    // until the release; the recording in "standard" mode has the user's voice.
    check(during2.cueMode === "standard", "cue mode is standard with no lockCueMode set (page and native defaults) (" + during2.cueMode + ")");
    check(lc2.how === "live" && lc2.micAfterActiveMs >= 0 && lc2.result?.listenLoop === true,
          "listening loop scheduled with the cue, after the capture went live (gate " + lc2.how + ", mic " + lc2.micAfterActiveMs + " ms after the activation, loop " + lc2.result?.listenLoop + ")");
    check(during2.listenLoop === true, "the listening loop still plays 2.5 s into the press");
    check(Boolean(after2) && after2.listenLoop === false, "the release stops the listening loop");
    check(Boolean(after2) && after2.lastPeakDb > -60 && after2.lastSpeechMs > 300,
          "standard mode, own engine: the recording is not silent (peak " + after2?.lastPeakDb + " dBFS, voiced " + after2?.lastSpeechMs + " ms)");
    await sleep(2600);
    document.dispatchEvent(new Event("visibilitychange"));
    check(Boolean(await until(async () => !(await PTT.pending()).items.some((i) => i.uid === rec2?.uid), 10000)), "own engine: the page took the recording");

    // 4c. VoiceCore's input stalls during the press (a seen case): its watchdog must not
    // restart its engine while the transmission records on its own; afterwards it works again.
    const AA = window.Capacitor.Plugins.AgentAudio;
    const stall = (what) => window.webkit.messageHandlers.fvlog.postMessage("simulate:" + what);
    fv.voiceOn("selftest"); // VoiceCore capturing (Waiting for Hey), as when a phone had the app's mic on
    const a0 = (await until(async () => { const s = await AA.status(); return s.capture && s.running ? s : null; }, 15000)) || (await AA.status());
    check(a0.capture === true && a0.running === true, "4c: VoiceCore is capturing before the press (capture " + a0.capture + ", running " + a0.running + ")");
    log("voicecore before 4c " + JSON.stringify({ capture: a0.capture, owned: a0.owned, running: a0.running, engine: a0.engine, restarts: a0.coreRestarts, rebuilds: a0.rebuilds }));
    await mock("mock/stt", { text: "Button test message one c." });
    await PTT.simulate({ op: "ownEngine", seconds: 1 });
    await PTT.simulate({ op: "deaf", seconds: 9 });
    await B.simulate({ op: "send", hex: "01" });
    check(Boolean(await until(async () => (await PTT.status()).transmitting, 3000)), "4c: the button down began a transmission");
    await sleep(1000);
    stall("stall:5");
    await sleep(4800);
    const a1 = await AA.status();
    check(a1.externalCapture === true, "4c: during the press VoiceCore knows the transmission records on its own engine (watchdog paused)");
    const s4c = await PTT.status();
    await B.simulate({ op: "send", hex: "00" });
    await PTT.simulate({ op: "ownEngine", seconds: 0 });
    check(a1.coreRestarts === a0.coreRestarts && a1.rebuilds === a0.rebuilds && a1.stallStep === 0,
          "4c: no VoiceCore restart or rebuild during the press (restarts " + a0.coreRestarts + " -> " + a1.coreRestarts + ", rebuilds " + a0.rebuilds + " -> " + a1.rebuilds + ", step " + a1.stallStep + ")");
    check(s4c.listenLoop === true, "4c: the listening loop kept playing through the stall");
    const rec4c = await until(async () => (await PTT.pending()).items.find((i) => i.source === "ble" && i.uid !== rec2?.uid && i.state !== "recording" && i.ms > 0), 4000);
    check(Boolean(rec4c) && rec4c.ms > 5000, "4c: the whole press recorded (" + (rec4c?.ms || 0) + " ms)");
    await sleep(300);
    check((await AA.status()).externalCapture === false, "4c: after the release the watchdog is on again");
    await sleep(1700);
    // Control: the same stall with no press restarts it (the watchdog is on again).
    const a2 = await AA.status();
    stall("stall:4");
    const a3 = await until(async () => { const s = await AA.status(); return s.coreRestarts > a2.coreRestarts || s.rebuilds > a2.rebuilds ? s : null; }, 6000);
    check(Boolean(a3), "4c control: with no press the same stall does restart VoiceCore (capture " + a0.capture + ", restarts " + a2.coreRestarts + " -> " + (a3?.coreRestarts ?? "none") + ")");
    await sleep(3000);
    document.dispatchEvent(new Event("visibilitychange"));
    await until(async () => !(await PTT.pending()).items.some((i) => i.uid === rec4c?.uid), 10000);
    await fv.voiceOff("selftest");
    await sleep(1000);

    // 4d. iOS holds the input past the cue's cap (the cue goes at the cap, the mic still muted):
    // the listening loop waits for the input, then plays until the release.
    await mock("mock/stt", { text: "Button test message one d." });
    await PTT.simulate({ op: "ownEngine", seconds: 1 });
    await PTT.simulate({ op: "deaf", seconds: 9 });
    await PTT.simulate({ op: "inputMuted", seconds: 3 });
    await B.simulate({ op: "send", hex: "01" });
    check(Boolean(await until(async () => (await PTT.status()).transmitting, 3000)), "4d: the button down began a transmission");
    await sleep(2400);
    const m1 = await PTT.status();
    const lc4 = (await B.status()).listenCue || {};
    await sleep(1400);
    const m2 = await PTT.status();
    await B.simulate({ op: "send", hex: "00" });
    const m3 = await until(async () => { const s = await PTT.status(); return s.transmitting ? null : s; }, 3000);
    await PTT.simulate({ op: "ownEngine", seconds: 0 });
    check(lc4.how === "cap" && lc4.result?.listenLoop === false, "4d: the cue went at the cap with the mic held, without the loop (" + lc4.how + ", loop " + lc4.result?.listenLoop + ")");
    check(m1.listenLoop === false, "4d: no listening loop while iOS holds the input (2.4 s)");
    check(m2.listenLoop === true, "4d: the loop started once the input was given (3.8 s)");
    check(Boolean(m3) && m3.listenLoop === false, "4d: the release stops it");
    await sleep(2000);
    document.dispatchEvent(new Event("visibilitychange"));
    await until(async () => (await PTT.pending()).items.length === 0, 10000);

    // 4e. A button's Cancel during the press: the transmission ends unsent and the loop stops.
    await PTT.simulate({ op: "ownEngine", seconds: 1 });
    await PTT.simulate({ op: "deaf", seconds: 6 });
    await B.simulate({ op: "send", hex: "01" });
    await until(async () => (await PTT.status()).transmitting, 3000);
    await sleep(2000);
    const e1 = await PTT.status();
    const acted = await B.dictation({ do: "cancel" });
    const e2 = await until(async () => { const s = await PTT.status(); return s.transmitting ? null : s; }, 3000);
    await B.simulate({ op: "send", hex: "00" });
    await PTT.simulate({ op: "ownEngine", seconds: 0 });
    check(e1.listenLoop === true && acted.acted === "ptt", "4e: loop on before the cancel, the cancel acted on the transmission (" + acted.acted + ")");
    check(Boolean(e2) && e2.listenLoop === false, "4e: the cancel stops the listening loop");
    await sleep(1500);
    check((await PTT.pending()).items.length === 0, "4e: nothing kept");

    // 4f. A press with no voice (a quiet room): dropped as silence, the nothing-heard thud
    // (btn_nothing, as the page's "silent hold"), not the cancel sound; the loop stops.
    const A = window.Capacitor.Plugins.ActionButton;
    const noise = new Int16Array(16000 * 8);
    for (let i = 0; i < noise.length; i++) noise[i] = Math.round((Math.random() * 2 - 1) * 100); // about -50 dBFS
    let bin = ""; const nb = new Uint8Array(noise.buffer); for (let i = 0; i < nb.length; i++) bin += String.fromCharCode(nb[i]);
    await A.simulate({ pcm: btoa(bin) });
    await A.events?.();
    await PTT.simulate({ op: "ownEngine", seconds: 1 });
    await PTT.simulate({ op: "deaf", seconds: 6 });
    await B.simulate({ op: "send", hex: "01" });
    await until(async () => (await PTT.status()).transmitting, 3000);
    await sleep(2200);
    const f1 = await PTT.status();
    const tRel = Date.now();
    await B.simulate({ op: "send", hex: "00" });
    const f2 = await until(async () => { const s = await PTT.status(); return s.transmitting ? null : s; }, 3000);
    await PTT.simulate({ op: "ownEngine", seconds: 0 });
    await sleep(1200);
    const evs = ((await A.events?.())?.items || []).filter((e) => e.ev === "action-cue" && e.t >= tRel - 50);
    check(f1.listenLoop === true && Boolean(f2) && f2.listenLoop === false, "4f: loop on during the silent press, off after the release");
    check(evs.some((e) => e.cue === "btn_nothing") && !evs.some((e) => e.cue === "action_cancelled"),
          "4f: the nothing-heard thud, not the cancel sound (" + evs.map((e) => e.cue).join(",") + ", voiced " + f2?.lastSpeechMs + " ms)");
    check((await PTT.pending()).items.length === 0, "4f: nothing kept");
    await A.simulate({ pcm: btoa(one.repeat(Math.ceil(1920000 / Math.max(1, one.length)))) });

    // 5. Quick press (in front: the page's path): nothing kept.
    pev.length = 0;
    await B.simulate({ op: "send", hex: "01" });
    await sleep(150);
    await B.simulate({ op: "send", hex: "00" });
    await sleep(1500);
    check(!pev.some((e) => e.type === "recording") && (await PTT.pending()).items.length === 0, "a 150 ms press: nothing recorded or kept (" + pev.map((e) => e.type).join(",") + ")");

    // 5b. Multi-press (switch on, app in front): a double press picks the first pinned agent (the
    // mock bridge never had pins, so the operator was pinned on first run); more presses than
    // pins: "no such agent"; the taps keep no recording.
    const mp = await until(async () => { const s = await B.status(); return s.multipress?.pins > 0 ? s : null; }, 8000);
    check(Boolean(mp), "multi-press: the page sent its pins to the app " + JSON.stringify(mp?.multipress || (await B.status()).multipress || null));
    const lcBefore = (await B.status()).listenCue || {}; // the long press's cue: taps must add none
    const sev = [];
    B.addListener("select", (e) => sev.push(e));
    const press = async () => { await B.simulate({ op: "send", hex: "01" }); await sleep(80); await B.simulate({ op: "send", hex: "00" }); await sleep(150); };
    // 5b (9e4709d, build 15b): a double press swaps to the agent talked to before and back,
    // decided by the app (in the simulator the app reads as inactive: the page-frozen path).
    // In the simulator the app decides natively; its kept selection is applied on the next wake.
    const two = fv.state.sessions.filter((s) => s.attachable !== false).slice(0, 2);
    check(two.length === 2, "two agents to swap between (" + two.length + ")");
    const [sA, sB] = two;
    await fv.selectSession(sB.session_id);
    await fv.selectSession(sA.session_id);
    check(Boolean(await until(async () => (await B.status()).multipress?.plan >= 1, 3000)), "the app takes press plans (plan 1)");
    await sleep(800); // the page's setPins with recent [A, B]
    const selNew = async (prevAt) => until(async () => { const s = (await B.status()).selection; return s && s.at !== prevAt ? s : null; }, 3000);
    await PTT.simulate({ op: "deaf", seconds: 15 }); // the page suspended: the app decides every press count
    const at1 = (await B.status()).selection?.at;
    let tPress = Date.now();
    await press(); await press();
    const sw1 = await selNew(at1);
    const pk1 = (await B.status()).lastPick || {};
    check(sw1?.sid === sB.session_id, "double press, page away: swapped to the previous agent (" + (sw1?.name || "none") + ", " + Math.round((Date.now() - tPress)) + " ms)");
    check(["clip", "beeps"].includes(pk1.confirm), "not muted: said by name or beeps (" + pk1.confirm + ")");
    await sleep(600);
    await press(); await press();
    const sw2 = await selNew(sw1?.at);
    check(sw2?.sid === sA.session_id, "double press again: swapped back (" + (sw2?.name || "none") + ")");
    const A2 = window.Capacitor.Plugins.ActionButton;
    await A2.setSettings({ talkBack: false });
    await sleep(600);
    await press(); await press();
    const sw3 = await selNew(sw2?.at);
    const pk3 = (await B.status()).lastPick || {};
    check(sw3?.sid === sB.session_id && pk3.confirm === "muted", "talk-back muted: it still swaps, a vibration and no voice (" + pk3.confirm + ")");
    await A2.setSettings({ talkBack: true });
    // A single press still starts a talk at the down, not after the 450 ms window.
    await PTT.simulate({ op: "deaf", seconds: 5 });
    await sleep(700);
    tPress = Date.now();
    await B.simulate({ op: "send", hex: "01" });
    await until(async () => (await PTT.status()).transmitting, 3000);
    const startMs = Date.now() - tPress;
    await sleep(1200);
    await B.simulate({ op: "send", hex: "00" });
    check(startMs < 450, "single press: the talk starts at the down (" + startMs + " ms), not after the press window");
    const toB = await until(async () => (await PTT.pending()).items.find((i) => i.source === "ble" && i.state !== "recording"), 4000);
    check(!toB || toB.sid === sB.session_id, "after the swap the talk goes to the new agent (" + (toB?.sid === sB.session_id ? sB.name : toB?.sid) + ")");
    await sleep(4500);
    document.dispatchEvent(new Event("visibilitychange"));
    await until(async () => (await PTT.pending()).items.length === 0, 8000);
    await fv.buttonMap?.refresh?.(); // what a wake does
    const sel = (await B.status()).selection;
    check(Boolean(await until(() => fv.state.activeId === sel?.sid, 3000)), "the screen switched to it (on wake)");
    const lcSwap = (await B.status()).listenCue || {}; // the talk above had its cue: taps must add none
    const at0 = (await B.status()).selection?.at;
    for (let i = 0; i < (mp?.multipress?.pins || 1) + 2; i++) await press();
    await sleep(900);
    check((await B.status()).selection?.at === at0, "more presses than pins: no such agent, selection unchanged");
    const lq = (await B.status()).listenCue || {};
    // Taps either begin a transmission (dropped at the release) or, once the page's grammar is
    // in, never begin one (the last cue is still the long press's): no new cue either way.
    check((lq.how === "dropped" && lq.why === "released") || (lq.seq !== undefined && lq.seq === lcSwap.seq),
          "quick presses: no listening cue (" + JSON.stringify({ how: lq.how, why: lq.why, seq: lq.seq, before: lcSwap.seq }) + ")");
    await sleep(1200);
    check((await PTT.pending()).items.length === 0, "the taps kept no recording");
    if (fv.state.activeId !== s1.session_id) await fv.selectSession(s1.session_id);

    // 6. Frozen page, silent send, then disconnect mid-press keeps the words.
    await mock("mock/stt", { text: "Button test message two." });
    fv.buttonMap && (await B.setMap({ map: { target: "screen", devices: { [PRYME]: { name: "PTT-M1A2B", buttons: { ptt: { press: null, hold: "quiet" } } } } }, talkTo: { mode: "screen", sid: s1.session_id, name: "" } }));
    await PTT.simulate({ op: "deaf", seconds: 8 });
    pev.length = 0;
    await B.simulate({ op: "send", hex: "01" });
    await sleep(1500);
    await B.simulate({ op: "vanish" });
    const sent = await until(async () => (await PTT.pending()).items.find((i) => i.state === "sent"), 9000);
    check(Boolean(sent), "link lost mid-press, page frozen: the words were kept and sent natively");
    check(sent?.quiet === true, "and marked silent send (confirm only): quiet=" + sent?.quiet);
    const sends = (await mock("mock/sends")).filter((s) => s.id === sent?.uid);
    check(sends.length === 1 && /two/.test(sends[0].text), "one message to the bridge");
    await B.simulate({ op: "reappear" });
    check(Boolean(await until(async () => (await B.status()).devices[0]?.subscribed.includes("FFE1"), 5000)), "it came back: reconnected and subscribed");
    await sleep(8000);
    document.dispatchEvent(new Event("visibilitychange"));
    await until(async () => (await PTT.pending()).items.length === 0, 6000);
    fv.buttonMap?.refresh?.(); // the page's map goes back to the app

    // 7. Side keys away from the page (2026-11-19): a reply speaking, the page frozen. Right held
    // 1.6 s: the app steps the speed twice (0.6 s, 1.4 s) through NowPlaying.sideAct, which
    // hands it to the reply's owner (the page here): 2 steps of 0.5x. Right pressed: a sentence on.
    {
      fv.buttonMap?.refresh?.();
      await sleep(600);
      await B.setMap({ map: fv.buttonMap.map, talkTo: { mode: "screen", sid: s1.session_id, name: "" } });
      // One item per sentence, as a live reply arrives (speak() queues what it gets as one clip).
      const turn = "side-sim-" + Date.now();
      for (let k = 0; k < 10; k++) fv.speak(`Side key sentence ${k + 1} is here and it is long enough to be heard for a while.`, s1.session_id, { force: true, turn_id: turn, index: k });
      const speaking = await until(() => fv.queue.audible && fv.queue.playing, 15000);
      check(Boolean(speaking), "7: a long reply is speaking");
      await sleep(400);
      const n0 = Number((/sentence (\d+)/.exec(fv.queue.playing?.text || "") || [])[1]);
      const base = fv.state.tempSpeed ?? 1;
      await PTT.simulate({ op: "deaf", seconds: 6 });
      bev.length = 0;
      await B.simulate({ op: "send", hex: "08" });
      await sleep(1650);
      await B.simulate({ op: "send", hex: "00" });
      const sp = await until(() => (fv.state.tempSpeed === base + 1 ? fv.state.tempSpeed : null), 4000);
      check(sp === base + 1, "7: page frozen, Right held 1.6 s: the app stepped twice, the reply at " + fv.state.tempSpeed + "x");
      check(bev.length === 0, "7: natively (no raw button events reached the page)");
      const nb = Number((/sentence (\d+)/.exec(fv.queue.playing?.text || "") || [])[1]);
      await B.simulate({ op: "send", hex: "08" });
      await sleep(150);
      await B.simulate({ op: "send", hex: "00" });
      const n1 = await until(() => { const n = Number((/sentence (\d+)/.exec(fv.queue.playing?.text || "") || [])[1]); return n > nb ? n : null; }, 4000);
      check(Boolean(n1) && fv.state.tempSpeed === base + 1, "7: Right pressed: a sentence on (" + n0 + " -> " + nb + " -> " + n1 + "), the speed kept");
      const rs = (await B.status()).lastSide || null;
      log("side " + JSON.stringify(rs));
      await sleep(6200);
      fv.stopPlayback?.();
      document.dispatchEvent(new Event("visibilitychange"));
    }

    // 8. Learn an unknown button.
    const u2 = await B.use({ id: MYSTERY, name: "" });
    check(u2.ok, "Mystery Btn allowed");
    check(Boolean(await until(async () => (await B.status()).devices.find((d) => d.id === MYSTERY)?.connected, 5000)), "Mystery Btn connected, not recognised");
    // "connected" shows a few ms before its services are found, and learnStart needs the services
    // (not_connected until then): try again for up to 3 s, as a user would.
    const ls = (await until(async () => { const r = await B.learnStart({ id: MYSTERY, presses: 3 }); return r.ok ? r : null; }, 3000)) || {};
    check(ls.ok, "learn started");
    await sleep(300);
    for (let i = 0; i < 3; i++) {
      await B.simulate({ op: "send", id: MYSTERY, char: VC, hex: "AA01" });
      await sleep(600);
      await B.simulate({ op: "send", id: MYSTERY, char: VC, hex: "AA00" });
      await sleep(500);
    }
    const done = await until(() => lev.find((e) => e.phase === "done"), 4000);
    check(done?.press === "AA01" && done?.release === "AA00", "learned AA01 / AA00");
    const d2 = (await B.status()).devices.find((d) => d.id === MYSTERY);
    check(d2?.confidence === "learned" && d2.buttons.length === 1, "saved as a learned profile");
    check(Boolean(await until(() => /Mystery Btn/.test(document.getElementById("buttonsSection")?.textContent || ""), 3000)), "the mapping shows it");
    await B.forget({ id: MYSTERY });
    await B.forget({ id: PRYME });
    check((await B.status()).devices.length === 0, "forget both");
    check(Boolean(await until(async () => !(await PTT.status()).joined, 5000)), "no button left: lock screen talk left by itself");
  } catch (e) {
    check(false, "error " + (e?.message || e));
  }
  log(fails.length ? "FAIL " + fails.length : "PASS");
})();
