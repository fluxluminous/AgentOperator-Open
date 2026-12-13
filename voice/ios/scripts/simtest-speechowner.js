// Injected by ios/scripts/simtest-native-audio.sh --speechowner into the web client (mock mode)
// inside the iOS shell in the simulator. Proves the one speech owner (SpeechOwner.swift,
// web/speechowner.js) with the real page and the real native floor. Native producers are played
// by SpeechOwner.simulate (a script cannot press the Action button's reply speaker into being).
//  R2. Report 2: the page speaks a reply; the Action button's speaker asks for the same reply:
//      refused. A different reply: it waits (the page has the floor).
//  R1. Report 1: the page pauses; another reply still waits (the paused item holds the floor).
//  C.  A start he asked for (the name cue at a talk): the page is told to stop, is silent before
//      the cue is told to go, and its resume is refused at the player (ENOTOWNER).
//  N.  The floor free again: the page speaks a new reply.
//  O.  Invariant: a second producer sounding while the page speaks is reported (speech-overlap)
//      and the one without the floor is stopped.
//  G.  The player itself: a page speech clip with a wrong grant is refused (ENOTOWNER).
//  L.  The lock screen: the last reply playing offers no Next.
//  W.  Report 4 (2026-11-12), the app away: a page holding a reply that is not heard loses the
//      floor (rule 8), is told (revoked by "silent"), is refused that reply while away, and the
//      background voice may say it. The runner sends the app away on BACKGROUND-NOW.
// Prints FVSELFTEST lines, then PASS or FAIL.
(async () => {
  const log = (s) => {
    const line = "FVSELFTEST " + s;
    try { window.webkit.messageHandlers.fvlog.postMessage(line); } catch { console.log(line); }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms, step = 100) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(step); } return null; };
  const fails = [];
  const check = (ok, msg) => { log((ok ? "ok   " : "fail ") + msg); if (!ok) fails.push(msg); };
  try {
    if (!document.getElementById("sessionList")) return;
    const fv = await until(() => window.__fv, 20000);
    if (!fv) return log("FAIL no __fv (open with ?mock=1)");
    const SO = window.Capacitor?.Plugins?.SpeechOwner;
    const P = window.Capacitor.Plugins.AgentAudio;
    const NP = window.Capacitor.Plugins.NowPlaying;
    log(`shell ${window.fvNative?.shellBuild} speechowner ${Boolean(SO?.simulate)}`);
    check(Boolean(SO?.simulate), "the shell has the speech owner");
    if (!SO?.simulate) return log("FAIL no SpeechOwner plugin");
    await until(() => document.querySelector("#sessionList button.session"), 10000);
    document.querySelector("#sessionList button.session")?.click();
    await sleep(1500);
    const sid = fv.state.activeId;
    fv.state.quiet = false;
    fv.speak("Warm up.", sid, { force: true });
    await until(() => fv.queue.audible, 15000);
    await until(() => !fv.queue.isActive, 15000);
    await sleep(500);
    let st = await SO.status();
    check(st.holder === "", `idle: nobody holds the floor (${JSON.stringify(st)})`);

    // R2
    const LONG = "This reply sentence is long enough to still be speaking while the checks run their course.";
    const T = "so-T-" + Date.now();
    fv.speak(LONG + " " + LONG, sid, { turn_id: T, index: 0 });
    check(Boolean(await until(() => fv.queue.audible, 15000)), "R2: the page speaks its reply");
    // Rule 7: the reply counts as the page's once its player rendered (the render beat, 0.5 s).
    st = await until(async () => { const s = await SO.status(); return s.heard ? s : null; }, 3000, 100) || await SO.status();
    check(st.holder === "page" && st.sounding.includes("page") && st.heard === true, `R2: the page holds the floor and its player is heard (${JSON.stringify(st)})`);
    let r = await SO.simulate({ who: "action", kind: "reply", sid, turn: T });
    check(r.answer === "deny", `R2: the Action button's speaker asks for the same reply: refused (${JSON.stringify(r)})`);
    r = await SO.simulate({ who: "action", kind: "reply", sid, turn: T + "-next" });
    check(r.answer === "wait", `R2: a different reply waits while the page speaks (${JSON.stringify(r)})`);
    check(fv.queue.audible, "R2: the page goes on, alone");

    // R1
    fv.tp && document.querySelector("#transport .tp-play")?.click(); // Pause on the bar
    await sleep(600);
    check(fv.queue.paused && !fv.queue.audible, "R1: paused");
    r = await SO.simulate({ who: "action", kind: "reply", sid, turn: T + "-next" });
    check(r.answer === "wait" && /paused/.test(r.why), `R1: paused: the floor stays with the paused reply, the other waits (${JSON.stringify(r)})`);

    // C
    const t0 = Date.now();
    r = await SO.simulate({ who: "cue", kind: "cue", sid: "", turn: "" });
    const ms = Date.now() - t0;
    check(r.answer === "go", `C: the name cue (he started a talk) gets the floor (${JSON.stringify(r)}, ${ms} ms)`);
    check(await until(() => !fv.queue.isActive, 3000), "C: the page was told to stop: its queue is empty");
    st = await SO.status();
    check(st.holder === "cue" && !st.sounding.includes("page"), `C: the cue holds the floor, the page is silent (${JSON.stringify(st)})`);
    const cueTok = r.token;
    // a paused clip of the page trying to go on would need the floor: the player refuses it
    fv.queue.audio?.play?.().catch(() => {});
    await sleep(800);
    st = await SO.status();
    check(!st.sounding.includes("page"), "C: nothing of the page sounds while the cue holds the floor");
    await SO.simulate({ who: "cue", release: cueTok });

    // N
    const T2 = "so-N-" + Date.now();
    fv.speak(LONG, sid, { turn_id: T2, index: 0 });
    check(Boolean(await until(() => fv.queue.audible, 15000)), "N: the floor free: the page speaks a new reply");

    // L
    await sleep(800);
    const ns = await NP.simulate({});
    check(ns.next === false, `L: the lock screen offers no Next with nothing next (${JSON.stringify({ next: ns.next, previous: ns.previous, owner: ns.owner })})`);

    // O
    st = await SO.simulate({ sound: "action", on: true });
    check(st.holder === "page" && !st.sounding.includes("action") && fv.queue.isActive,
      `O: a second voice while the page speaks: reported, the one without the floor is stopped, the page goes on (${JSON.stringify(st)})`);

    // G
    const st2 = await SO.status();
    let refused = null;
    try {
      await P.play({ id: "selftest-speech", key: "nope", at: 0, rate: 1, volume: 1, loop: false, speech: true, grant: 987654 });
    } catch (e) {
      refused = e?.code || String(e?.message || e);
    }
    check(refused === "ENOTOWNER" || /floor/.test(String(refused)), `G: a page speech clip without the current grant: refused at the player (${refused}, holder ${st2.holder})`);

    // W. Report 4 (2026-11-12 10:42), rule 8: the app away, the page holds a reply and is not
    // heard: it loses the floor, is told (revoked by "silent"), may not take that reply again
    // while away, and the background voice may say it. Back in front, the page may again.
    fv.queue.flush();
    await until(() => !fv.queue.isActive, 5000);
    await sleep(500);
    await P.conversation({ live: true, why: "selftest" }); // keeps the page running while away
    await SO.simulate({ mustSound: 1.5 });
    const speechEvents = [];
    SO.addListener("speech", (e) => speechEvents.push(e));
    const TW = "so-W-" + Date.now();
    let wr = null, wst = null, wp = null, wb = null;
    const whileAway = (async () => {
      await until(() => document.visibilityState === "hidden", 90000, 100);
      await sleep(500);
      wr = await SO.simulate({ who: "page", kind: "reply", sid, turn: TW }); // the page takes a reply behind the lock screen
      await sleep(2500); // and makes no sound
      wst = await SO.status();
      wp = await SO.simulate({ who: "page", kind: "reply", sid, turn: TW });
      wb = await SO.simulate({ who: "bgvoice", kind: "reply", sid, turn: TW });
      if (wb?.answer === "go") await SO.simulate({ who: "bgvoice", release: wb.token });
    })();
    log("BACKGROUND-NOW 10");
    for (let i = 0; i < 120 && document.visibilityState !== "hidden"; i++) {
      log(`waiting to be sent away ${i} ${"-".repeat(200)}`);
      await sleep(1000);
    }
    await until(() => document.visibilityState === "visible", 60000, 100);
    await whileAway;
    await sleep(1500);
    check(wr?.answer === "go", `W: away, the page asks for a reply: granted (${JSON.stringify(wr)})`);
    check(wst && wst.holder === "" && wst.away === true, `W: not heard within 1.5 s: the page lost the floor (${JSON.stringify(wst)})`);
    check(speechEvents.some((e) => e.type === "revoked" && e.by === "silent"), `W: the page was told: revoked by silent (${JSON.stringify(speechEvents)})`);
    check(wp?.answer === "deny" && /silent/.test(wp.why || ""), `W: the page may not take that reply again while away (${JSON.stringify(wp)})`);
    check(wb?.answer === "go", `W: the background voice may say it, not refused as spoken by the page (${JSON.stringify(wb)})`);
    const wf = await SO.simulate({ who: "page", kind: "reply", sid, turn: TW });
    check(wf.answer === "go", `W: back in front, the page may say it again (${JSON.stringify(wf)})`);
    if (wf.token) await SO.simulate({ who: "page", release: wf.token });
    await SO.simulate({ mustSound: 4 });
  } catch (e) {
    check(false, "exception " + (e?.message || e));
  }
  log(fails.length ? `FAIL ${fails.length}: ${fails.join(" | ")}` : "PASS");
})();
