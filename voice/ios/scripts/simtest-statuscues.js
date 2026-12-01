// Injected by ios/scripts/simtest-statuscues.sh into the web client (mock mode) inside the iOS
// shell in the simulator, with FV_PTT_SIM=1 (a simulated Push to Talk channel). The page is made
// deaf (as frozen behind the lock screen), so the app sends each recording itself and plays the
// page's status sounds natively (ActionTalk.swift StatusCues). Checks, per meaning, against the
// page's own rules: the sending ticks from release, delivered (received), failed for good
// (send_failed), the first failed post (send_retry), a confirm-only send (shh), the thinking pad
// after delivered, mute and the wait sounds switch, a message held by the terminal, empty words,
// and the hidden page's hand-over played once per message. Nothing here is heard: the run script
// mutes the Mac. Output: "FVSELFTEST ..." lines, then PASS or FAIL.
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
    const ready = await until(() => window.__fvBooted && window.__fv && window.Capacitor?.Plugins?.PushToTalk && window.Capacitor?.Plugins?.BgVoice, 45000);
    check(Boolean(ready), "page booted with the PushToTalk and BgVoice plugins");
    if (!ready) throw new Error("no plugin");
    const P = window.Capacitor.Plugins.PushToTalk;
    const fv = window.__fv;
    const BG = window.Capacitor.Plugins.BgVoice;
    const AB = window.Capacitor.Plugins.ActionButton;
    check((await BG.status()).statusCues === true, "the shell says it plays status cues (the page hands them over when hidden)");
    await AB?.simulate?.({ pcm: btoa("\x10\x00\xf0\xff".repeat(480000)) }); // room noise: a live capture
    await mock("mock/delivery", { mode: "lifecycle", reset: true, deliver_ms: 300 });
    await until(() => fv.state.sessions?.length, 10000);
    const s1 = fv.state.sessions.filter((s) => s.attachable !== false)[0];
    if (fv.state.activeId !== s1.session_id) await fv.selectSession(s1.session_id);
    await P.setEnabled({ on: true, sid: s1.session_id, name: s1.name || "" });
    check(Boolean(await until(async () => (await P.status()).joined, 5000)), "channel joined");
    const set = (d) => AB.setSettings({ waitSounds: true, talkBack: true, ...d });
    const cues = async (t0) => (await BG.statusCues()).log.filter((e) => e.t >= t0);
    const played = (l, cue) => l.filter((e) => e.cue === cue && e.played);
    /** One recording with the page deaf: talk for ms, then wait until the app is done with it. */
    async function press({ text, quiet = false, ms = 1400, deaf = 14 } = {}) {
      await mock("mock/stt", { text });
      await P.simulate({ op: "deaf", seconds: deaf });
      const t0 = Date.now();
      await P.talk({ on: true });
      if (quiet) await P.simulate({ op: "quiet" });
      await sleep(ms);
      await P.talk({ on: false });
      return t0;
    }
    const settle = async () => { await until(async () => !(await BG.statusCues()).ticking, 15000); };

    // A. A message sent from the lock screen: ticks from release, then received, then the pad.
    await set({});
    let t0 = await press({ text: "Status check one." });
    let l = await until(async () => { const x = await cues(t0); return played(x, "received").length ? x : null; }, 10000);
    check(Boolean(l), "A: delivered: received played (" + JSON.stringify((l || []).map((e) => e.cue || e.loop)) + ")");
    const tickA = (l || []).find((e) => e.cue === "sending");
    check(Boolean(tickA) && tickA.played && tickA.i === 0, "A: the first sending tick played before delivered (" + JSON.stringify(tickA || {}) + ")");
    check(played(l || [], "received").length === 1, "A: received once");
    const padA = await until(async () => (await cues(t0)).find((e) => e.loop === "thinking" && e.played), 3000);
    check(Boolean(padA), "A: the thinking pad starts after delivered");
    const stA = await BG.statusCues();
    check(stA.output === true && stA.ticking === false, "A: on the live Push to Talk session, ticks over");
    const itemA = (await P.pending()).items.find((i) => i.state === "sent");
    check(Boolean(itemA) && (itemA.cued || []).includes("received"), "A: the app's record says received sounded (the page will not play it again): " + JSON.stringify(itemA?.cued || null));
    // The page back in front: the app's own sounds stop.
    await sleep(14000);
    document.dispatchEvent(new Event("visibilitychange")); await P.hello(); // back in front
    const stA2 = await until(async () => { const s = await BG.statusCues(); return !s.thinking && !s.ticking ? s : null; }, 6000);
    check(Boolean(stA2), "A: the page in front again: the pad stops (" + JSON.stringify((stA2?.log || []).slice(-1)) + ")");
    await until(async () => (await P.pending()).items.length === 0, 8000);

    // B. Talk-back muted: no ticks and no pad; received still plays (as the page in front).
    await set({ talkBack: false });
    t0 = await press({ text: "Status check two." });
    l = await until(async () => { const x = await cues(t0); return x.some((e) => e.cue === "received") ? x : null; }, 10000);
    check(played(l || [], "received").length === 1, "B: muted: received plays (the page plays it muted too)");
    check(Boolean(l) && !played(l, "sending").length, "B: muted: no sending tick (the first one waits for its turn, silently)");
    await sleep(800);
    check(!(await cues(t0)).some((e) => e.loop === "thinking" && e.played), "B: muted: no thinking pad");
    await settle();

    // C. Wait sounds off: no ticks, no received, no pad.
    await set({ waitSounds: false });
    t0 = await press({ text: "Status check three." });
    l = await until(async () => { const x = await cues(t0); return x.some((e) => e.cue === "received") ? x : null; }, 10000);
    check(Boolean(l) && !played(l, "received").length && !played(l, "sending").length, "C: wait sounds off: received and ticks silent (" + JSON.stringify((l || []).map((e) => [e.cue || e.loop, e.played, e.why])) + ")");
    await sleep(800);
    check(!(await cues(t0)).some((e) => e.loop === "thinking" && e.played), "C: wait sounds off: no thinking pad");

    // D. Failed for good (the session is gone: 404): send_failed, even with wait sounds off.
    await mock("mock/delivery", { fail: "404", fail_count: 1 });
    t0 = await press({ text: "Status check four." });
    l = await until(async () => { const x = await cues(t0); return played(x, "send_failed").length ? x : null; }, 10000);
    check(Boolean(l), "D: failed for good: send_failed plays with wait sounds off (force, as the page)");
    check(!(l || []).some((e) => e.cue === "received"), "D: no received");
    await settle();
    await set({});

    // E. The first post fails (bridge updating, 503), the retry goes: the stumble once, then received.
    await mock("mock/delivery", { fail: "503", fail_count: 1 });
    t0 = await press({ text: "Status check five.", deaf: 20 });
    l = await until(async () => { const x = await cues(t0); return played(x, "received").length ? x : null; }, 15000);
    check(played(l || [], "send_retry").length === 1, "E: the first failed post: send_retry once");
    check(played(l || [], "received").length === 1, "E: then delivered: received");
    await settle();
    await sleep(6000);
    document.dispatchEvent(new Event("visibilitychange")); await P.hello(); // back in front
    await until(async () => (await P.pending()).items.length === 0, 8000);

    // F. The terminal holds it (unsent text): ticks go on (0.4 s, 4.9 s), received once it is let go.
    // The reply to E the page says on its return holds the floor (no ticks over speech, the page's
    // rule): wait until nobody speaks.
    const SO = window.Capacitor.Plugins.SpeechOwner;
    await until(async () => !(await SO.status()).holder, 30000);
    await set({}); // the page shared its own settings on its return
    log("settings " + JSON.stringify(await AB.status().then((x) => ({ wait: x.settings?.waitSounds, talkBack: x.settings?.talkBack })).catch(() => null)));
    await mock("mock/delivery", { hold: "unsent_text" });
    t0 = await press({ text: "Status check six.", deaf: 20 });
    // Both ticks come due (0.4 s, 4.9 s). Each plays, or is silent because a voice has the floor
    // (an earlier message's reply being said: the page's rule, no tick over speech).
    const two = await until(async () => { const x = await cues(t0); const due = x.filter((e) => e.cue === "sending"); return due.length >= 2 && due.every((e) => e.played || e.why === "busy") ? x : null; }, 9000);
    check(Boolean(two) && !two.some((e) => e.cue === "received"), "F: held by the terminal: the ticks go on (" + (two ? two.filter((e) => e.cue === "sending").map((e) => e.i + (e.played ? "" : " (" + e.why + " " + (e.floor || "") + ")")).join(",") : "none") + "), no received yet");
    await mock("mock/delivery/release", {});
    l = await until(async () => { const x = await cues(t0); return played(x, "received").length ? x : null; }, 6000);
    check(Boolean(l), "F: let go: the poll sees delivered, received plays");
    await sleep(600);
    check(!(await BG.statusCues()).ticking, "F: ticks over");
    await sleep(6000);
    document.dispatchEvent(new Event("visibilitychange")); await P.hello(); // back in front
    await until(async () => (await P.pending()).items.length === 0, 8000);

    // G. Empty words: no sound (the page plays none for an empty transcript), the ticks stop.
    t0 = await press({ text: "" });
    await sleep(3000);
    l = await cues(t0);
    check(!l.some((e) => ["received", "send_failed", "send_retry"].includes(e.cue)), "G: empty words: no delivered, failed or retry sound (" + JSON.stringify(l.map((e) => e.cue || e.loop)) + ")");
    check(!(await BG.statusCues()).ticking, "G: no ticks left");

    await set({});
    // H. A confirm-only send: shh at the send, received, no ticks, no pad.
    t0 = await press({ text: "Status check seven.", quiet: true });
    l = await until(async () => { const x = await cues(t0); return played(x, "received").length ? x : null; }, 10000);
    check(played(l || [], "shh").length === 1, "H: confirm only: shh at the send");
    check(Boolean(l) && !l.some((e) => e.cue === "sending"), "H: confirm only: no ticks");
    await sleep(800);
    check(!(await cues(t0)).some((e) => e.loop === "thinking" && e.played), "H: confirm only: no thinking pad");
    await sleep(12000);
    document.dispatchEvent(new Event("visibilitychange")); await P.hello(); // back in front
    await until(async () => (await P.pending()).items.length === 0, 8000);

    // I. The hidden page hands its own cue over: played once per message, here.
    const k = "page-msg-" + Date.now();
    const r1 = await BG.statusCue({ name: "received", key: k });
    const r2 = await BG.statusCue({ name: "received", key: k });
    const r3 = await BG.statusCue({ name: "alert", key: k });
    check(r1.played === true && r2.played === false && r2.why === "once", "I: the page's received for one message: once (" + JSON.stringify([r1, r2]) + ")");
    check(r3.played === false, "I: not a status cue: refused");
    const r4 = await BG.statusCue({ name: "typed", key: "turn:T1" });
    check(r4.played === true, "I: a quiet turn's done cue: plays");

    await P.setEnabled({ on: false });
  } catch (e) {
    check(false, "error " + (e?.message || e));
  }
  log(fails.length ? "FAIL " + fails.length : "PASS");
})();
