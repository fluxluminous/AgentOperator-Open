// Injected by ios/scripts/simtest-actionbutton.sh into the web client (mock mode) inside the iOS
// shell in the simulator. Drives ActionTalk.swift through Capacitor.Plugins.ActionButton.press,
// the same function the Action button's intent calls (the simulator has no Action button and
// no Shortcuts runner): press meanings by spacing, the recording on disk, delivery by the page
// or natively (frozen page), auto send, the live path (hands-free mic running), Siri's list.
// Section M, the press cycle and its slots (ActionSlots.swift): presses before speech choose the
// slot, a press after speech sends to that slot's session, an action slot runs when the selection
// settles, the flashlight answers at once and again when passed over, skipped without the Shortcut.
// First phone test (2026-11-11), sections I to K: a start-only intent ends by itself at the end
// of speech, a second start stops and sends (quick: cancels), nothing said cancels, the cap ends
// it, the name is said and muted in the recording; away from the app (BACKGROUND-NOW <s> asks the
// runner to open another app): a press silences the reply being spoken at once and for good, the
// state sounds follow (listening, sending, thinking), the reply has exactly one speaker, and a
// recording still open when the app comes back ends at the end of speech and is sent.
// Section L, accidental presses: a recording of noise or a blip is thrown away, a quiet real
// sentence is sent at once, a one-word clip waits 3 s and a press takes it back.
// The simulator microphone is silent: ActionButton.simulate({levels}) gives the levels a voice
// would, and {pcm} the samples (real speech from the macOS voice, made by the runner: FV_SPEECH_B64).
// Output: "FVSELFTEST ..." lines through the shell's fvlog handler, then PASS or FAIL.
(async () => {
  const log = (s) => {
    const line = "FVSELFTEST " + s;
    try { window.webkit.messageHandlers.fvlog.postMessage(line); } catch { console.log(line); }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(200); } return null; };
  const fails = [];
  const check = (ok, msg) => { log((ok ? "ok   " : "fail ") + msg); if (!ok) fails.push(msg); };
  const mock = (path, body) => fetch(new URL(path, location.origin), body ? { method: "POST", body: JSON.stringify(body) } : {}).then((r) => r.json());
  try {
    // fv.actionButton is mounted a little after __fvBooted: wait for it too.
    const A = await until(() => window.__fvBooted && window.__fv?.actionButton && window.Capacitor?.Plugins?.ActionButton, 20000);
    check(Boolean(A), "page booted with the ActionButton plugin");
    if (!A) throw new Error("no plugin");
    const P = window.Capacitor.Plugins.PushToTalk;
    const fv = window.__fv;
    await mock("mock/delivery", { mode: "lifecycle", reset: true });
    await until(() => fv.state.sessions?.length, 10000);
    const s1 = fv.state.sessions.filter((s) => s.attachable !== false)[0];
    if (fv.state.activeId !== s1.session_id) await fv.selectSession(s1.session_id);
    await A.setSettings({ sid: s1.session_id, name: s1.name || "one", windowMs: 1500,
      agents: fv.state.sessions.map((s) => ({ sid: s.session_id, name: s.name || s.session_id, aliases: s.aliases || [] })) });
    // The slots and "Send when I stop talking" are the page's settings: it sends them to the app
    // again whenever its roster, pins or last speaker change (and when it is hidden), so they are
    // set in the page (fv.actionButton.set, as Settings does). Set only in the app, the page's
    // next sync put its own three default slots back in the middle of the run (first run, 2026-11-11).
    const pageSet = async (patch) => { fv.actionButton.set(patch); await sleep(300); return A.status(); };
    const { agentKey } = await import(new URL("actionslots.js", location.href).href); // evaluated script: no base for a relative import
    // One slot (the current agent) for sections A to L: press, speak, press. Section M checks the press cycle.
    const st0 = await pageSet({ endTalk: "press", slots: [{ kind: "current" }] });
    log("status " + JSON.stringify(st0));
    check(st0.supported === true && st0.intents === true, "supported, intents available");
    check(st0.slots === true && st0.slotList?.length === 1 && st0.slotList[0].kind === "current", "the shell has the press cycle and took the slot list");
    const events = [];
    A.addListener("action", (e) => events.push(e));
    const press = async () => (await A.press({ via: "test" })).result;
    const start = async () => (await A.press({ via: "start-intent", start: true })).result; // as "Start talking"
    const pending = async () => (await P.pending()).items;
    // The app's own telemetry (no words), kept here as it comes: ring.filter by name and time.
    const ring = [];
    const pull = async () => (ring.push(...((await A.events()).items || [])), ring);
    const seen = async (name, since, pred = () => true) => (await pull()).filter((e) => e.ev === name && e.t >= since && pred(e));
    const waitFor = (name, since, ms, pred) => until(async () => (await seen(name, since, pred))[0], ms);
    const SPEECH = -20, QUIET = -70;
    // A cue is logged once the audio queue has taken it: wait a moment for it, then count.
    const cueCount = async (since, cue) => { await waitFor("action-cue", since, 1500, (e) => e.cue === cue); await sleep(300); return (await seen("action-cue", since, (e) => e.cue === cue)).length; };
    // Stand-in microphone audio (16 kHz Int16): real speech made by the runner, noise made here.
    const bytesOf = (b64) => Uint8Array.from(atob(b64 || ""), (c) => c.charCodeAt(0));
    const b64Of = (u8) => { let o = ""; for (let i = 0; i < u8.length; i += 0x8000) o += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(o); };
    const i16 = (b64) => { const u = bytesOf(b64); return new Int16Array(u.buffer, 0, u.length >> 1); };
    const pcmOf = (parts) => { const n = parts.reduce((a, p) => a + p.length, 0); const o = new Int16Array(n); let at = 0; for (const p of parts) { o.set(p, at); at += p.length; } return b64Of(new Uint8Array(o.buffer)); };
    const silence = (sec) => new Int16Array(Math.round(sec * 16000));
    const scaled = (x, peakDb) => { let pk = 1; for (const v of x) pk = Math.max(pk, Math.abs(v)); const g = (32767 * Math.pow(10, peakDb / 20)) / pk; return x.map((v) => Math.round(v * g)); };
    const noise = (sec, rmsDb) => { // pink noise (Paul Kellet), scaled to the rms asked
      const n = Math.round(sec * 16000), f = new Float32Array(n); let b0 = 0, b1 = 0, b2 = 0, sum = 0;
      for (let i = 0; i < n; i++) { const w = Math.random() * 2 - 1; b0 = 0.99765 * b0 + w * 0.099046; b1 = 0.963 * b1 + w * 0.2965164; b2 = 0.57 * b2 + w * 1.0526913; f[i] = b0 + b1 + b2 + w * 0.1848; sum += f[i] * f[i]; }
      const g = (32767 * Math.pow(10, rmsDb / 20)) / Math.sqrt(sum / n);
      return Int16Array.from(f, (v) => Math.max(-32767, Math.min(32767, Math.round(v * g))));
    };
    const SENT = i16(window.FV_SPEECH_B64), YES = i16(window.FV_YES_B64);
    check(SENT.length > 16000 && YES.length > 4000, "real speech clips from the runner (" + SENT.length + ", " + YES.length + " samples)");
    const TALKING = pcmOf([SENT, silence(0.2), SENT, silence(0.2), SENT, silence(0.2), SENT, silence(0.2), SENT, silence(0.2), SENT]); // someone talking for 16 s
    // Sections A to K: a voice at the microphone, no undo hold (section L checks the guard).
    await A.simulate({ pcm: TALKING });
    await A.setSettings({ undoMs: 0 });

    // A. Start, then a slow second press: stop and send (the page is alive: it takes it).
    await mock("mock/stt", { text: "Action button test one." });
    let r = await press();
    check(r === "recording", "first press: recording (" + r + ")");
    const stA = await A.status();
    check(stA.recording && (stA.path === "intent" || stA.path === "live"), "recording, path " + stA.path);
    await sleep(2000);
    r = await press();
    check(r === "sent", "second press after the window: sent (" + r + ")");
    const goneA = await until(async () => (await pending()).length === 0, 10000);
    check(Boolean(goneA), "the page took the recording");

    // B. Double press: cancelled, nothing kept or sent (after the window: a press right after a send is ignored).
    await sleep(2000);
    const sendsBefore = (await mock("mock/sends")).length;
    r = await press();
    await sleep(500);
    const r2 = await press();
    check(r === "recording" && r2 === "cancelled", "double press: cancelled (" + r + ", " + r2 + ")");
    await sleep(800);
    check((await pending()).length === 0, "nothing kept on disk");

    // C. One slot: a third quick press starts over (the flashlight is a slot now: section M).
    await sleep(2000);
    const t = [await press()];
    await sleep(400);
    t.push(await press());
    await sleep(400);
    t.push(await press());
    await sleep(400);
    t.push(await press());
    check(t.join(",") === "recording,cancelled,recording,cancelled", "one slot, four quick presses: " + t.join(","));
    await sleep(2000);
    check((await mock("mock/sends")).filter((s) => !s.duplicate).length === sendsBefore, "no message sent by B or C");

    // D. A quick press right after a send is ignored (never a new recording).
    r = await press();
    await sleep(1800);
    const d2 = await press();
    await sleep(300);
    const d3 = await press();
    check(d2 === "sent" && d3 === "ignored", "after a send a quick press: ignored (" + d2 + ", " + d3 + ")");
    check(!(await A.status()).recording, "not recording");
    await until(async () => (await pending()).length === 0, 8000);

    // E. Page frozen: the app sends it itself, once, with message_id = the recording's uid.
    await sleep(2000);
    if (!(await P.status()).joined) await P.setEnabled({ on: true }); // no switch any more: as a paired button would
    await until(async () => (await P.status()).joined, 5000);
    await mock("mock/stt", { text: "Action button test frozen." });
    await P.simulate({ op: "deaf", seconds: 8 });
    r = await press();
    await sleep(1800);
    const e2 = await press();
    const sentE = await until(async () => (await pending()).find((i) => i.state === "sent" && i.source === "action"), 8000);
    check(r === "recording" && e2 === "sent" && Boolean(sentE), "frozen page: the app transcribed and sent it (" + (sentE?.state || "none") + ")");
    const sendsE = (await mock("mock/sends")).filter((s) => s.id === sentE?.uid);
    check(sendsE.length === 1 && /frozen/.test(sendsE[0]?.text || "") && sendsE[0].sid === s1.session_id, "bridge got one message with the recording's uid");
    await sleep(8200);
    document.dispatchEvent(new Event("visibilitychange"));
    await until(async () => (await pending()).length === 0, 6000);
    if ((await P.status()).joined) await P.setEnabled({ on: false }); // as the old switch turned off

    // F. Auto send on: a silent simulator mic hears no speech and gives up by itself.
    await pageSet({ endTalk: "pause" });
    await A.simulate({ levels: [[999999, QUIET]], pcm: "none" });
    events.length = 0;
    await sleep(2000);
    r = await press();
    const auto = await until(() => events.find((e) => e.auto), 11000);
    check(r === "recording" && auto?.auto === "no-speech", "auto send: nothing said, ended by itself (" + (auto?.auto || "none") + ")");
    await pageSet({ endTalk: "press" });
    await A.simulate({ levels: [], pcm: TALKING });

    // H. The Lock Screen control: its own intent (TalkControlIntent.perform, ActionTalkControl.swift)
    // drives the same machine, cues and recording.
    await mock("mock/stt", { text: "Control test." });
    const tap = () => A.press({ via: "control" });
    await sleep(2000);
    const h1 = await tap();
    check(h1.result === "recording" && !h1.error, "control tap: recording (" + h1.result + ")");
    await sleep(2000);
    const h2 = await tap();
    check(h2.result === "sent" && !h2.error, "control tap after the window: sent (" + h2.result + ")");
    await until(async () => (await pending()).length === 0, 10000);
    await sleep(2000);
    const h3 = await tap();
    await sleep(500);
    const h4 = await tap();
    check(h3.result === "recording" && h4.result === "cancelled", "control double tap: cancelled (" + h3.result + ", " + h4.result + ")");

    // I. Every recording ends (the stuck 5 min recording): "Start talking" by itself.
    await sleep(2000);
    await mock("mock/stt", { text: "Start talking test." });
    // 1. The owner speaks for 2 s after the name, then stops: sent at the end of speech (1.6 s of quiet).
    await A.simulate({ levels: [[1000, QUIET], [3000, SPEECH], [999999, QUIET]] });
    let mark = Date.now();
    r = await start();
    let end = await waitFor("action-end", mark, 9000);
    check(r === "recording" && end?.why === "speech-end" && end?.sent === true && end?.auto === true && end.ms > 4200 && end.ms < 6000,
      "I: Start talking ends by itself at the end of speech and is sent (" + JSON.stringify({ why: end?.why, sent: end?.sent, ms: end?.ms }) + ")");
    const cap1 = (await seen("action-capture", mark))[0] || {};
    const ann = (await seen("action-announce", mark))[0] || {};
    log("MEASURE start-to-capture " + cap1.startMs + " ms (path " + cap1.path + "), name at " + ann.atMs + " ms: " + JSON.stringify(ann));
    check(ann.how === "name" && ann.clipMs > 200, "I: the agent's name is said at the start, from its cached clip (" + ann.how + ", " + ann.clipMs + " ms)");
    check(cap1.startMs <= ann.atMs && cap1.startMs < 1500, "I: capture is running before the name starts (capture " + cap1.startMs + " ms, name " + ann.atMs + " ms)");
    const priv = /^(Headphones|Bluetooth|USBAudio)/.test(ann.out || "");
    check(priv ? end.mutedMs === 0 : Math.abs(end.mutedMs - ann.muteMs) <= 120 && ann.muteMs >= ann.clipMs,
      "I: the name is not in the recording: its " + ann.clipMs + " ms are silence there (muted " + end?.mutedMs + " ms, output " + ann.out + ")");
    check((await cueCount(mark, "action_sent")) === 1, "I: the sent cue played");
    await until(async () => (await pending()).length === 0, 10000);
    // 2. Still talking: a second start, later, stops and sends.
    await sleep(2000);
    await A.simulate({ levels: [[999999, SPEECH]] });
    mark = Date.now();
    r = await start();
    await sleep(2500);
    const again = await start();
    end = await waitFor("action-end", mark, 3000);
    check(r === "recording" && again === "sent" && end?.why === "second-press" && end?.sent === true, "I: a second Start talking stops and sends (" + again + ", " + end?.why + ")");
    await until(async () => (await pending()).length === 0, 10000);
    // 3. A quick second start cancels; a third quick one does nothing.
    await sleep(2000);
    mark = Date.now();
    const q = [await start()];
    await sleep(500);
    q.push(await start());
    await sleep(400);
    q.push(await start());
    end = await waitFor("action-end", mark, 3000);
    check(q.join(",") === "recording,cancelled,ignored" && end?.sent === false, "I: quick second start cancels, third ignored (" + q.join(",") + ")");
    check((await cueCount(mark, "action_cancelled")) === 1, "I: the cancelled cue played");
    // 4. Nothing said: cancelled after 8 s, with the cancel cue.
    await sleep(2000);
    await A.simulate({ levels: [[999999, QUIET]] });
    mark = Date.now();
    r = await start();
    end = await waitFor("action-end", mark, 11000);
    check(end?.why === "no-speech" && end?.sent === false && end.ms > 7500 && end.ms < 10200, "I: nothing said: cancelled by itself (" + JSON.stringify({ why: end?.why, ms: end?.ms }) + ")");
    check((await cueCount(mark, "action_cancelled")) === 1, "I: no speech: the cancelled cue played");
    // 5. The owner never stops talking: the cap ends it and sends (cap set to its 10 s minimum here; default 60 s).
    await sleep(2000);
    await A.setSettings({ autoCapSeconds: 10 });
    await A.simulate({ levels: [[300, QUIET], [999999, SPEECH]] });
    mark = Date.now();
    r = await start();
    end = await waitFor("action-end", mark, 14000);
    check(end?.why === "cap" && end?.sent === true && end.ms >= 10000 && end.ms < 12500, "I: the cap ends it and sends (" + JSON.stringify({ why: end?.why, ms: end?.ms }) + ")");
    check((await seen("action-watchdog", mark, (e) => e.why === "cap")).length === 1, "I: the watchdog logged it");
    await A.setSettings({ autoCapSeconds: 60 });
    await A.simulate({ levels: [] });
    await until(async () => (await pending()).length === 0, 10000);
    check(!(await A.status()).recording, "I: nothing left recording");

    // L. Accidental presses: is there a voice in it? (auto send off: the press ends each recording)
    await A.setSettings({ undoMs: 3000, ignoreAccidental: true });
    const offered = []; // when the app gives a recording out to be sent ("recording" event)
    P.addListener("ptt", (e) => { if (e?.type === "recording") offered.push({ uid: e.uid, at: Date.now() }); });
    const sendsL = async () => (await mock("mock/sends")).filter((x) => !x.duplicate).length;
    const guardCase = async (name, pcm, holdMs) => {
      await sleep(2200);
      // The end of speech detector is told the owner spoke (from 1 s on), so the second press sends and the
      // voice test judges the samples; without speech heard, a second press only cancels.
      await A.simulate({ pcm, levels: [[1000, QUIET], [999999, SPEECH]] });
      const before = await sendsL();
      const m0 = Date.now();
      const a = await press();
      await sleep(holdMs);
      const b = await press();
      const e = await waitFor("action-end", m0, 3000);
      const d = (await seen("action-discard", m0))[0];
      return { a, b, e: e || {}, d, before, m0 };
    };
    // 1. Eight seconds of workshop-like noise at -20 dBFS: thrown away, never transcribed or sent.
    let g = await guardCase("noise", pcmOf([noise(9, -20)]), 8000);
    await sleep(1500);
    check(g.a === "recording" && g.b === "cancelled" && g.d?.why === "low-speech" && g.e.sent === false && (await sendsL()) === g.before,
      "L: 8 s of noise at -20 dBFS: discarded, nothing sent (" + JSON.stringify({ result: g.b, why: g.d?.why, speechMs: g.d?.speechMs, clipMs: g.d?.clipMs }) + ")");
    check((await cueCount(g.m0, "action_cancelled")) === 1 && (await pending()).length === 0, "L: noise: the cancel cue, nothing kept");
    // 2. A 0.4 s blip.
    g = await guardCase("blip", pcmOf([silence(1.2), noise(0.4, -15), silence(2)]), 2200);
    await sleep(1500);
    check(g.b === "cancelled" && g.d?.why === "low-speech" && (await sendsL()) === g.before, "L: a 0.4 s blip: discarded (" + JSON.stringify({ why: g.d?.why, speechMs: g.d?.speechMs }) + ")");
    // 3. A real sentence, spoken quietly: kept and given out at once (no hold: zero added delay).
    // (Not quieter: in front the page sends it, and the page drops a hold under -55 dBFS rms as silence.)
    await mock("mock/stt", { text: "Check the build log please." });
    g = await guardCase("quiet", pcmOf([silence(0.9), scaled(SENT, -32), silence(3)]), 4200);
    const offQ = await until(() => offered.find((o) => o.at >= g.m0), 3000);
    check(g.b === "sent" && !g.d && g.e.sent === true && g.e.holdMs === 0 && g.e.speechMs >= 600, "L: a quiet real sentence (-32 dBFS peak): kept (" + JSON.stringify({ result: g.b, speechMs: g.e.speechMs, holdMs: g.e.holdMs }) + ")");
    log("MEASURE normal send: given out " + (offQ ? offQ.at - g.e.t : "?") + " ms after the stop (hold " + g.e.holdMs + " ms)");
    check(offQ && offQ.at - g.e.t < 300, "L: a normal send is not delayed by the guard (" + (offQ ? offQ.at - g.e.t : "?") + " ms from stop to given out)");
    await until(async () => (await pending()).length === 0, 10000);
    check((await sendsL()) === g.before + 1, "L: the sentence was sent once");
    // 4. One short word: doubtful, its send waits 3 s; a press in that time takes it back.
    await mock("mock/stt", { text: "Yes." });
    g = await guardCase("yes-undo", pcmOf([silence(0.9), YES, silence(2)]), 1900);
    check(g.b === "sent" && g.e.holdMs === 3000, "L: one short word: sent cue, held 3 s for an undo (" + JSON.stringify({ result: g.b, speechMs: g.e.speechMs, holdMs: g.e.holdMs }) + ")");
    await sleep(1200);
    const undone = await press();
    const dU = await waitFor("action-discard", g.m0, 2000, (e) => e.why === "undo");
    await sleep(3500);
    check(undone === "cancelled" && Boolean(dU) && (await sendsL()) === g.before && !offered.find((o) => o.at >= g.m0) && (await pending()).length === 0,
      "L: a press inside the 3 s takes it back: nothing sent (" + undone + ", " + (dU?.why || "none") + ")");
    check((await cueCount(g.m0, "action_cancelled")) === 1, "L: undo: the cancel cue");
    check(!(await A.status()).recording, "L: the undo press did not start a recording");
    // 5. The same, left alone: it goes out after the 3 s.
    g = await guardCase("yes-kept", pcmOf([silence(0.9), YES, silence(2)]), 1900);
    const offY = await until(() => offered.find((o) => o.at >= g.m0), 6000);
    log("MEASURE doubtful send: given out " + (offY ? offY.at - g.e.t : "?") + " ms after the stop");
    check(g.e.holdMs === 3000 && offY && offY.at - g.e.t >= 2900 && offY.at - g.e.t < 4000, "L: left alone it is sent after the 3 s (" + (offY ? offY.at - g.e.t : "?") + " ms)");
    await until(async () => (await pending()).length === 0, 10000);
    check((await sendsL()) === g.before + 1, "L: the word was sent once");
    await A.setSettings({ undoMs: 0 });
    await A.simulate({ levels: [], pcm: TALKING });
    await sleep(2000);

    // M. The press cycle (ActionSlots.swift): presses before the owner speaks choose, a press after sends.
    const s2 = fv.state.sessions.filter((s) => s.attachable !== false && s.session_id !== s1.session_id)[0];
    if (!s2) check(false, "M: needs a second session");
    else {
      const stM = await pageSet({ slots: [
        { kind: "current" }, { kind: "agent", key: agentKey(s2), name: s2.name || "two" },
        { kind: "stop" }, { kind: "flashlight" }] });
      check(stM.slotList?.map((x) => x.kind).join() === "current,agent,stop,flashlight", "M: four slots stored (" + stM.slotList?.map((x) => x.kind).join() + ")");
      const sc = async () => (await A.press({ via: "shortcut" })).result; // as the signed Shortcut's intent
      const sidsSent = async () => (await mock("mock/sends")).filter((x) => !x.duplicate).map((x) => x.sid);
      // 1. Press, press: slot 2. Speak. Press: sent to slot 2's session, the screen stays where it was.
      await mock("mock/stt", { text: "Cycle test for slot two." });
      const nM = (await sidsSent()).length;
      events.length = 0;
      let m0 = Date.now();
      const c1 = await sc();
      await sleep(450);
      const c2 = await sc();
      const stC = await A.status();
      const evC = events.filter((e) => e.slot).map((e) => e.slot + ":" + e.kind);
      check(c1 === "recording" && c2 === "recording" && /listening\(1\)/.test(stC.cycle) && stC.recording, "M: press, press before speech: slot 2 listens (" + c1 + ", " + c2 + ", " + stC.cycle + ")");
      check(evC.join() === "1:current,2:agent", "M: each press says its slot (" + evC.join() + ")");
      const dropM = (await seen("action-end", m0, (e) => e.why === "next-slot"))[0];
      check(dropM && dropM.sent === false && (await cueCount(m0, "action_cancelled")) === 0, "M: slot 1's recording was dropped quietly (no cancel cue)");
      await sleep(2200);
      check(/spoke\(1\)/.test((await A.status()).cycle), "M: he has spoken: the cycle knows");
      const c3 = await sc();
      check(c3 === "sent", "M: a press after speech: sent (" + c3 + ")");
      await until(async () => (await sidsSent()).length > nM, 10000);
      const toM = (await sidsSent()).slice(nM);
      check(toM.length === 1 && toM[0] === s2.session_id && fv.state.activeId === s1.session_id, "M: it went to slot 2's session, once; the screen did not move (" + toM.join() + ")");
      await until(async () => (await pending()).length === 0, 10000);
      // 1b. With "Send when I stop talking" on (on by default): two presses, the user speaks
      // for 2 s, then quiet: slot 2's recording ends by itself after the 2.5 s of quiet and goes to
      // slot 2's session. The cycle is idle again without a third press.
      await sleep(2000);
      await pageSet({ endTalk: "pause" });
      await A.simulate({ levels: [[1000, QUIET], [3000, SPEECH], [999999, QUIET]] });
      await mock("mock/stt", { text: "Cycle test, sent by itself." });
      const nA = (await sidsSent()).length;
      await sc();
      await sleep(450);
      m0 = Date.now();
      const cA = await sc();
      const endA = await waitFor("action-end", m0, 9000, (e) => e.why !== "next-slot");
      check(cA === "recording" && endA?.why === "speech-end" && endA?.sent === true && endA?.auto === true && endA.ms > 5000 && endA.ms < 6800,
        "M: auto send on: slot 2 ends by itself 2.5 s after he stops and is sent (" + JSON.stringify({ why: endA?.why, sent: endA?.sent, ms: endA?.ms }) + ")");
      await until(async () => (await sidsSent()).length > nA, 10000);
      const toA = (await sidsSent()).slice(nA);
      check(toA.length === 1 && toA[0] === s2.session_id && /idle/.test((await A.status()).cycle), "M: it went to slot 2's session, once; the cycle is idle (" + toA.join() + ")");
      await pageSet({ endTalk: "press" });
      await A.simulate({ levels: [], pcm: TALKING });
      await until(async () => (await pending()).length === 0, 10000);
      // 2. Three presses: the Stop action. No press for the settle time: it runs. Nothing recorded or sent.
      await sleep(2000);
      events.length = 0;
      m0 = Date.now();
      const a = [await sc()];
      await sleep(450);
      a.push(await sc());
      await sleep(450);
      a.push(await sc());
      const stA2 = await A.status();
      check(a.join() === "recording,recording,selected" && !stA2.recording && /pending\(2\)/.test(stA2.cycle), "M: third press: the action slot is selected, nothing records (" + a.join() + ", " + stA2.cycle + ")");
      const ran = await until(() => events.find((e) => e.type === "ran"), 3000);
      const ranAt = Date.now() - m0;
      check(ran?.kind === "stop" && ran.slot === 3 && /idle/.test((await A.status()).cycle), "M: no press for the settle time: Stop speaking ran (" + JSON.stringify(ran || {}) + ")");
      log("MEASURE action slot ran " + ranAt + " ms after the first press");
      check((await cueCount(m0, "action_sent")) === 1, "M: its confirmation sound played");
      // 3. Four presses: flashlight, answered at once. A fifth inside the settle time: flashlight again
      // (the torch goes back) and slot 1 listens. Then nothing said: cancelled by itself.
      await sleep(2000);
      events.length = 0;
      const f = [];
      for (let i = 0; i < 4; i++) { f.push(await sc()); await sleep(450); }
      const stF = await A.status();
      check(f.join() === "recording,recording,selected,flashlight" && /lit\(3\)/.test(stF.cycle) && !stF.recording, "M: fourth press: flashlight (" + f.join() + ", " + stF.cycle + ")");
      await A.simulate({ levels: [[999999, QUIET]], pcm: "" });
      const f5 = await sc();
      const stF5 = await A.status();
      check(f5 === "flashlight" && /listening\(0\)/.test(stF5.cycle) && stF5.recording, "M: fifth press inside the settle time: flashlight again, slot 1 listens (" + f5 + ", " + stF5.cycle + ")");
      check(!events.find((e) => e.type === "ran"), "M: the Stop action passed over never ran");
      const gaveUp = await until(() => events.find((e) => e.auto === "no-speech"), 11000);
      check(Boolean(gaveUp) && /idle/.test((await A.status()).cycle), "M: nothing said (auto send off): cancelled by itself (" + (gaveUp?.auto || "none") + ")");
      // 4. The flashlight kept: no press for the settle time, then a press starts at slot 1.
      await sleep(1000);
      const k = [];
      for (let i = 0; i < 4; i++) { k.push(await sc()); await sleep(450); }
      await sleep(1600);
      const k5 = await sc();
      check(k[3] === "flashlight" && k5 === "recording" && /listening\(0\)/.test((await A.status()).cycle), "M: flashlight left alone, then a press: slot 1, no second flashlight answer (" + k5 + ")");
      await sleep(450);
      // 5. Without the Shortcut (the app's own Talk button, the Lock Screen control): no flashlight slot.
      await A.press({ via: "talk-button" }); // slot 2
      await sleep(450);
      const n3 = (await A.press({ via: "talk-button" })).result; // Stop
      await sleep(450);
      const n4 = (await A.press({ via: "talk-button" })).result; // wraps to slot 1
      check(n3 === "selected" && n4 === "recording" && /listening\(0\)/.test((await A.status()).cycle), "M: no Shortcut: the flashlight slot is skipped (" + n3 + ", " + n4 + ")");
      // Leave nothing open: cycle on to the Stop action and let it settle.
      await sleep(300);
      for (let i = 0; i < 6 && !/pending/.test((await A.status()).cycle); i++) { await A.press({ via: "talk-button" }); await sleep(300); }
      await sleep(2200);
      check(!(await A.status()).recording && /idle/.test((await A.status()).cycle) && (await pending()).length === 0, "M: nothing left recording or on disk");
      await pageSet({ slots: [{ kind: "current" }] });
      await A.simulate({ levels: [], pcm: TALKING });
      await sleep(2000);
    }

    // G. Live path: hands-free has the native mic running; a press takes its frames.
    if (fv.enterHandsFree) {
      try { await fv.enterHandsFree(); } catch (e) { log("enterHandsFree: " + (e?.message || e)); }
      const AA = window.Capacitor.Plugins.AgentAudio;
      const live = await until(async () => { const s = await AA.status(); return s.running && s.input; }, 8000);
      check(Boolean(live), "hands-free: native mic running");
      await sleep(2000);
      r = await press();
      const stG = await A.status();
      check(r === "recording" && stG.path === "live", "press with the mic running: path " + stG.path);
      await sleep(1800);
      r = await press();
      check(r === "sent", "sent from the live path (" + r + ")");
      const s = await AA.status();
      check(s.running && s.input, "the page's mic still runs after it");
      try { await fv.leaveHandsFree?.(); } catch {}
      await until(async () => (await pending()).length === 0, 8000);
    }
    // J. Away from the app (another app in front; the same for a locked phone): BgVoice is
    // speaking a reply the page handed over. A press silences it at once; the stopped reply never
    // comes back; listening, sending and thinking sound in turn; the new reply has one speaker.
    const AA = window.Capacitor.Plugins.AgentAudio;
    const BG = window.Capacitor.Plugins.BgVoice;
    if (fv.bgLink && BG && window.FV_ACTION_AWAY !== 0) {
      const players = [];
      AA.addListener("player", (e) => { if (/^(bgv-|action-)/.test(String(e.id || ""))) players.push({ ...e, at: Date.now() }); });
      const speech = (since, type) => players.filter((e) => e.id === "bgv-speech" && e.at >= since && (!type || e.type === type));
      if (!(await P.status()).joined) await P.setEnabled({ on: true }); // no switch any more: as a paired button would
      await until(async () => (await P.status()).joined, 5000);
      await sleep(2000);
      await AA.conversation({ live: true, why: "selftest" });
      fv.state.quiet = false;
      fv.bgLink.forward = () => {}; // the page is frozen as far as replies go: the shell's stream has them
      fv.state.awaitingReply = true;
      const OLD = "act-old-" + Date.now();
      const LONG = [1, 2, 3, 4].map((i) => "Sentence " + i + " of the old reply, long enough that the shell is still speaking it when the button is pressed, and after.");
      // A reply of an earlier section still coming (G's, said after the owner's talk) would be playing at
      // the hide: since voice-survives-background the page keeps a playing reply and hands the owner's
      // turn over only when it ends. Wait for quiet first, then for the hand-over itself.
      const quietFor = async (ms, max) => { let since = 0; await until(() => { if (fv.queue.isActive) since = 0; else since ||= Date.now(); return since && Date.now() - since >= ms; }, max); };
      fv.stopThinking?.("test");
      await quietFor(4000, 30000);
      fv.startThinking();
      const clog0 = (window.__clogData || []).length;
      log("BACKGROUND-NOW 70");
      for (let i = 0; i < 120 && document.visibilityState !== "hidden"; i++) { log("waiting to be sent away " + i + " " + "-".repeat(200)); await sleep(1000); }
      const armedJ = await until(() => fv.state.bgArmed, 20000);
      const enterJ = (window.__clogData || []).slice(clog0).filter((e) => e.ev === "bg-enter" || e.ev === "bg-keep-speaking").map((e) => e.ev + (e.why ? ":" + e.why : ""));
      check(Boolean(armedJ), "J: away with his turn in flight: the page handed it to BgVoice (" + enterJ.join(",") + ")");
      await fetch("/mock/turn", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sid: s1.session_id, turn_id: OLD, sentences: LONG, delay_ms: 2500, gap_ms: 200 }) });
      const speaking = await until(() => speech(0, "rendering").length > 2, 25000);
      check(Boolean(speaking), "J: away: the shell (BgVoice) is speaking the old reply");
      await P.simulate({ op: "deaf", seconds: 25 }); // the page does not take the recording: the app sends it
      await A.setSettings({ autoSendPress: false, undoMs: 0 }); // the page sent its own settings when it went hidden
      await A.simulate({ levels: [[300, QUIET], [999999, SPEECH]] });
      await mock("mock/stt", { text: "Action button away test." });
      await sleep(1200);
      mark = Date.now();
      r = await press();
      const barge = await waitFor("voice-barge", mark, 3000);
      log("MEASURE press-to-silence " + barge?.ms + " ms (players paused: " + barge?.playing + ")");
      check(r === "recording" && barge?.playing >= 1 && barge.ms < 150, "J: the press silenced the speaking voice at once (" + barge?.ms + " ms, " + barge?.playing + " playing)");
      const annJ = (await seen("action-announce", mark))[0] || {};
      check(annJ.atMs >= barge?.ms, "J: the name is said only after the old voice is silent (silence " + barge?.ms + " ms, name " + annJ.atMs + " ms)");
      await sleep(3000);
      check(speech(mark + 400, "rendering").length === 0 && speech(mark, "ended").length === 0, "J: the old reply stays silent during the recording (" + speech(mark + 400, "rendering").length + " heartbeats)");
      check((await seen("action-sound", mark)).map((e) => e.loop).join(",") === "listening", "J: the listening sound while recording (" + (await seen("action-sound", mark)).map((e) => e.loop).join(",") + ")");
      const stopAt = Date.now();
      r = await press();
      const sentJ = await until(async () => (await pending()).find((i) => i.state === "sent" && i.source === "action"), 8000);
      check(r === "sent" && Boolean(sentJ), "J: second press: the app transcribed and sent it");
      const thinkJ = await until(async () => (await BG.status()).thinking === true, 6000);
      check(Boolean(thinkJ), "J: BgVoice took the new turn and plays the thinking sound");
      const loops = (await seen("action-sound", mark)).map((e) => e.loop).join(",");
      check(loops === "listening,sending,none", "J: state sounds in turn: listening, sending until sent, then thinking by the one speaker (" + loops + ")");
      const NEW = "act-new-" + Date.now();
      const SHORT = ["The new reply.", "Spoken once.", "By one voice."];
      await fetch("/mock/turn", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sid: s1.session_id, turn_id: NEW, sentences: SHORT, delay_ms: 2500, gap_ms: 200 }) });
      await until(() => speech(stopAt, "ended").length >= 3, 20000);
      await sleep(3500);
      const stJ = await A.status();
      const said = (await seen("action-reply", mark, (e) => e.spoken === true)).length;
      check(speech(stopAt, "ended").length === 3 && said === 0 && stJ.replyBusy === false,
        "J: the new reply was spoken by exactly one speaker, the old one never resumed (BgVoice sentences " + speech(stopAt, "ended").length + ", Action button speaker " + said + ")");
      const bst = await BG.status();
      check(bst.spoken.length === 3 && bst.spoken.every((k) => k.startsWith(NEW)), "J: BgVoice spoke the new turn only (" + bst.spoken.length + ")");

      // K. A recording still open when the app comes back: it ends at the end of speech and is sent.
      await P.simulate({ op: "deaf", seconds: 0 });
      await mock("mock/stt", { text: "Handoff test." });
      await A.simulate({ levels: [[1200, QUIET], [2700, SPEECH], [999999, QUIET]] });
      await A.setSettings({ autoSendPress: false }); // the page sent its own settings when it went hidden
      await sleep(1600);
      mark = Date.now();
      r = await press();
      check(r === "recording", "K: recording, away, auto send off (" + r + ")");
      await until(() => document.visibilityState === "visible", 60000, 100);
      const hand = await waitFor("action-handoff", mark, 5000);
      end = await waitFor("action-end", mark, 6000);
      check(Boolean(hand) && end?.why === "foreground-handoff" && end?.sent === true, "K: back in front: handed over, ended at the end of speech and sent (" + JSON.stringify({ why: end?.why, sent: end?.sent, ms: end?.ms }) + ")");
      const goneK = await until(async () => (await pending()).filter((i) => i.state !== "sent").length === 0, 10000);
      check(Boolean(goneK) && !(await A.status()).recording, "K: nothing orphaned");
      await A.simulate({ levels: [], pcm: "none" });
      fv.stopThinking?.("test");
      fv.state.awaitingReply = false;
      await AA.conversation({ live: false, why: "selftest" }).catch(() => {});
      if ((await P.status()).joined) await P.setEnabled({ on: false }); // as the old switch turned off
      await sleep(8500);
      document.dispatchEvent(new Event("visibilitychange"));
      await until(async () => (await pending()).length === 0, 6000);
    }
    const left = await pending();
    check(left.length === 0, "nothing left on disk (" + left.length + ")");
  } catch (e) {
    check(false, "error " + (e?.message || e));
  }
  log(fails.length ? "FAIL " + fails.length : "PASS");
})();
