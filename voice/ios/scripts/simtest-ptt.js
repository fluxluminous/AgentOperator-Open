// Injected by ios/scripts/simtest-ptt.sh into the web client (mock mode) inside the iOS shell
// in the simulator, with FV_PTT_SIM=1 (the simulator has no PushToTalk, so a simulated channel
// stands in for the system; everything after it is the real code: capture, file, delivery).
// Checks: the switch shows and joins; a transmission with the page alive is taken by the page;
// with the page "frozen" the app sends it itself (same message id) and the page shows it later
// without a second message; a recording for another session is sent by the app; off leaves.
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
    const P = await until(() => window.__fvBooted && window.__fv && window.Capacitor?.Plugins?.PushToTalk, 20000);
    check(Boolean(P), "page booted with the PushToTalk plugin");
    if (!P) throw new Error("no plugin");
    const fv = window.__fv;
    // Room noise at the (silent) simulator microphone: a capture of pure zeros is now dead and
    // restarted (PTTPress), so every check but the dead one (H) gets a little sound.
    const AB = window.Capacitor.Plugins.ActionButton;
    const noise = btoa("\x10\x00\xf0\xff".repeat(480000)); // 60 s of +-16, 16 kHz Int16
    const zeros = btoa("\x00".repeat(1920000)); // 60 s of digital silence: a dead (muted) input
    const setNoise = (on) => AB?.simulate?.({ pcm: on ? noise : zeros });
    await setNoise(true);
    await mock("mock/delivery", { mode: "lifecycle", reset: true });
    await mock("mock/stt", { text: "Lock screen test message number one." });
    const st0 = await P.status();
    log("status " + JSON.stringify(st0));
    check(st0.supported === true && st0.enabled === false, "supported (simulated), off by default");
    // A session open, as when the owner uses it.
    await until(() => fv.state.sessions?.length, 10000);
    const sessions = fv.state.sessions.filter((s) => s.attachable !== false);
    const s1 = sessions[0], s2 = sessions[1];
    if (fv.state.activeId !== s1.session_id) await fv.selectSession(s1.session_id);
    await until(() => fv.state.activeId === s1.session_id, 5000);
    const sec = await until(() => document.getElementById("lockTalkSection"), 8000);
    check(Boolean(sec) && !document.getElementById("lockTalkToggle") && /pair a Bluetooth button/.test(sec?.textContent || ""), "Settings: no switch, a line (no button yet)");
    const events = [];
    P.addListener("ptt", (e) => events.push(e));
    await P.setEnabled({ on: true, sid: s1.session_id, name: s1.name || "" }); // what the old switch did (no button in this check)
    const joined = await until(async () => (await P.status()).joined, 5000);
    check(Boolean(joined), "switch on: channel joined");
    const stOn = await P.status();
    log("status " + JSON.stringify(stOn));
    check(stOn.sid === s1.session_id, "target is the open session");

    // A. Page alive: the page takes the recording and sends it the normal way.
    await P.simulate({ op: "begin" });
    const began = await until(() => events.find((e) => e.type === "begin"), 3000);
    check(Boolean(began), "begin event (source " + (began?.source || "?") + ")");
    await sleep(1600);
    await P.simulate({ op: "end" });
    const rec = await until(() => events.find((e) => e.type === "recording"), 4000);
    check(Boolean(rec) && rec.ms > 600, "recorded " + (rec?.ms || 0) + " ms to disk");
    const uidA = rec?.uid;
    const gone = await until(async () => !(await P.pending()).items.some((i) => i.uid === uidA), 10000);
    check(Boolean(gone), "page took it (claim, done)");
    check(fv.state.handledUids?.has?.(uidA), "the page's own utterance path handled it (uid " + uidA + ")");
    const sendsA = (await mock("mock/sends")).filter((s) => s.id === uidA);
    log("page path sends: " + JSON.stringify(sendsA.map((s) => ({ dup: s.duplicate, text: s.text }))) + " (none if the simulator mic was silent: a silent hold is dropped)");
    check(sendsA.filter((s) => !s.duplicate).length <= 1, "at most one message for it");
    // One stable route: the agent stays the channel's speaker, so the session never goes idle
    // (the simulated channel deactivates 0.1 s after an end when nobody is the speaker).
    await sleep(600);
    const stHold = await P.status();
    check(stHold.holdS === 600 && stHold.holding === true && stHold.sessionLive === true,
      "after the transmission the agent is kept as the speaker and the session stays active (" + JSON.stringify({ h: stHold.holding, live: stHold.sessionLive, s: stHold.holdS }) + ")");

    // B. Page frozen: the app sends it itself, then the page shows it once.
    await mock("mock/stt", { text: "Lock screen test message number two." });
    events.length = 0;
    await P.simulate({ op: "deaf", seconds: 9 });
    // The owner's button under the kept speaker (talk(), as ButtonLink): the speaker is cleared first,
    // then the transmission asked for, and the capture waits for its own activation.
    await P.talk({ on: true });
    await sleep(1600);
    await P.talk({ on: false });
    const sentB = await until(async () => (await P.pending()).items.find((i) => i.state === "sent"), 8000);
    check(Boolean(sentB), "frozen page: the app transcribed and sent it (" + (sentB?.state || "none") + ")");
    const uidB = sentB?.uid;
    const sendsB = (await mock("mock/sends")).filter((s) => s.id === uidB);
    check(sendsB.length === 1 && !sendsB[0].duplicate && sendsB[0].text === "Lock screen test message number two." && sendsB[0].sid === s1.session_id,
      "bridge got one message with message_id = the recording's uid");
    check(events.length === 0, "nothing reached the frozen page");
    await sleep(9500 - 1600);
    document.dispatchEvent(new Event("visibilitychange")); // back in front
    const shown = await until(async () => !(await P.pending()).items.some((i) => i.uid === uidB), 6000);
    check(Boolean(shown), "page showed it and the app forgot it");
    const bubble = await until(() => [...document.querySelectorAll("#transcript .msg.user")].find((b) => /number two/.test(b.textContent)), 4000);
    check(Boolean(bubble), "his bubble is in the transcript");
    const sendsB2 = (await mock("mock/sends")).filter((s) => s.id === uidB);
    check(sendsB2.filter((s) => !s.duplicate).length === 1, "still one message (the page's post was a duplicate: " + sendsB2.length + " posts)");

    // C. Another session targeted while this one is open: the app sends it there.
    if (s2) {
      await mock("mock/stt", { text: "Lock screen test message number three." });
      await P.setTarget({ sid: s2.session_id, name: s2.name || "two" });
      await P.talk({ on: true });
      await sleep(1200);
      await P.talk({ on: false });
      const sendsC = await until(async () => { const l = (await mock("mock/sends")).filter((s) => s.sid === s2.session_id && !s.duplicate && /three/.test(s.text)); return l.length ? l : null; }, 8000);
      await sleep(1500);
      const sendsC2 = (await mock("mock/sends")).filter((s) => s.sid === s2.session_id && !s.duplicate && /three/.test(s.text));
      check(Boolean(sendsC) && sendsC2.length === 1, "another session's recording went to that session, once");
      await until(async () => (await P.pending()).items.length === 0, 6000);
      await P.setTarget({ sid: s1.session_id, name: s1.name || "one" });
    }

    // E. Hands-free on (AgentAudio's engine has the mic): the transmission takes its frames.
    if (fv.enterHandsFree) {
      await mock("mock/stt", { text: "Lock screen test message number four." });
      try { await fv.enterHandsFree(); } catch (e) { log("enterHandsFree: " + (e?.message || e)); }
      const AA = window.Capacitor.Plugins.AgentAudio;
      const live = await until(async () => { const s = await AA.status(); return s.running && s.input && s.capture; }, 8000);
      check(Boolean(live), "hands-free: native mic running");
      events.length = 0;
      await P.talk({ on: true });
      await sleep(1600);
      await P.talk({ on: false });
      const recE = await until(() => events.find((e) => e.type === "recording"), 4000);
      check(Boolean(recE) && recE.ms > 600, "recorded from the running mic's frames: " + (recE?.ms || 0) + " ms (console says capture=frames)");
      await until(async () => (await P.pending()).items.length === 0, 8000);
      const st = await AA.status();
      check(st.running && st.input, "the page's mic still runs after the transmission");
      try { await fv.leaveHandsFree?.(); } catch {}
    }

    // G. A press iOS begins itself (Lock Screen Talk) under the kept speaker: the speaker is
    // cleared at the begin; the simulated channel keeps the session and sends no activation,
    // so the capture starts 2.5 s in (Apple's full duplex case), never at the begin.
    await mock("mock/stt", { text: "Lock screen test message number six." });
    await sleep(800);
    const stG0 = await P.status();
    check(stG0.holding === true && stG0.sessionLive === true, "G: the agent is kept again after the button's press");
    events.length = 0;
    await P.simulate({ op: "begin" });
    await sleep(1500);
    const pendG = (await P.pending()).items.find((i) => i.state === "recording");
    check(!pendG, "G: no capture 1.5 s into a begin under the speaker with no hand-over");
    await sleep(2500);
    await P.simulate({ op: "end" });
    const recG = await until(() => events.find((e) => e.type === "recording"), 4000);
    check(Boolean(recG) && recG.ms > 900 && recG.ms < 2200, "G: recorded from 2.5 s in: " + (recG?.ms || 0) + " ms");
    await until(async () => (await P.pending()).items.length === 0, 8000);

    // H. Dead capture (the silent simulator mic): restarted once within the same press.
    await mock("mock/stt", { text: "Lock screen test message number seven." });
    await sleep(800);
    await setNoise(false);
    events.length = 0;
    await P.talk({ on: true });
    const begins = () => events.filter((e) => e.type === "begin");
    const two = await until(() => (begins().length >= 2 ? true : null), 6000);
    const firstUid = begins()[0]?.uid;
    check(Boolean(two), "H: a dead capture restarts the transmission in the same press (" + begins().length + " begins)");
    check(events.some((e) => e.type === "end" && e.uid === firstUid && e.kept === false), "H: the silent first transmission is dropped quietly");
    await setNoise(true);
    await sleep(2500);
    await P.talk({ on: false });
    await until(async () => (await P.pending()).items.length === 0, 8000);
    await sleep(800);
    const stH = await P.status();
    check(stH.holding === false, "H: after a restart the speaker is no longer kept (until the next join or setting)");

    // F. Hold off (lockTalkHoldSec 0): the speaker is let go and the session goes idle after
    // each transmission, as before; a transmission still records (its own activation).
    if (typeof P.setHold === "function") {
      await P.setHold({ seconds: 0 });
      const idle = await until(async () => { const s = await P.status(); return !s.holding && !s.sessionLive; }, 3000);
      check(Boolean(idle), "hold off: the speaker is cleared and the session goes idle");
      await mock("mock/stt", { text: "Lock screen test message number five." });
      events.length = 0;
      await P.simulate({ op: "begin" });
      await sleep(1400);
      await P.simulate({ op: "end" });
      const recF = await until(() => events.find((e) => e.type === "recording"), 4000);
      check(Boolean(recF) && recF.ms > 600, "hold off: recorded after its own activation: " + (recF?.ms || 0) + " ms");
      await sleep(600);
      const stF = await P.status();
      check(!stF.holding && !stF.sessionLive, "hold off: idle again after the transmission");
      await until(async () => (await P.pending()).items.length === 0, 8000);
      await P.setHold({ seconds: 600 });
    }

    // D. Off: leaves the channel.
    await P.setEnabled({ on: false });
    const left = await until(async () => { const s = await P.status(); return !s.joined && !s.enabled; }, 5000);
    check(Boolean(left), "switch off: channel left");
    const pend = (await P.pending()).items;
    check(pend.length === 0, "nothing left on disk (" + pend.length + ")");
  } catch (e) {
    check(false, "error " + (e?.message || e));
  }
  log(fails.length ? "FAIL " + fails.length : "PASS");
})();
