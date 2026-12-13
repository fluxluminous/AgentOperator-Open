// Injected by ios/scripts/simtest-native-audio.sh --bgvoice into the web client (mock mode)
// inside the iOS shell in the simulator. Proves the shell's background voice (BgVoice.swift):
//  A. A live conversation, a turn awaited (thinking), the app goes to the background for 60 s
//     with the page "frozen" for the reply (it forwards nothing): the shell renders the thinking
//     loop (its player's frames advance), connects its own stream to the mock bridge, and the
//     reply arriving about 30 s in is fetched (mock /api/tts) and played natively; back in
//     front, the page marks those sentences spoken and heard and never says them again.
//  B. Talk-back muted: nothing is handed over, nothing plays.
//  C. The switch off (fleetvoice.bgVoice = "off"): nothing is handed over (the old behavior).
// Prints FVSELFTEST lines, BACKGROUND-NOW <s> for the runner, then PASS or FAIL.
(async () => {
  const log = (s) => {
    const line = "FVSELFTEST " + s;
    try { window.webkit.messageHandlers.fvlog.postMessage(line); } catch { console.log(line); }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms, step = 100) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(step); } return null; };
  const fails = [];
  const check = (ok, msg) => { log((ok ? "ok   " : "fail ") + msg); if (!ok) fails.push(msg); };
  const clogs = (name) => (window.__clogData || []).filter((e) => e.ev === name);
  const away = async (s) => {
    log(`BACKGROUND-NOW ${s}`);
    // The console pipe is read in chunks: a little filler gets the line to the runner.
    for (let i = 0; i < 120 && document.visibilityState !== "hidden"; i++) {
      log(`waiting to be sent away ${i} ${"-".repeat(200)}`);
      await sleep(1000);
    }
    await until(() => document.visibilityState === "visible", (s + 30) * 1000, 100);
    await sleep(2500);
  };
  try {
    if (!document.getElementById("sessionList")) return;
    const fv = await until(() => window.__fv, 20000);
    if (!fv) return log("FAIL no __fv (open with ?mock=1)");
    const P = window.Capacitor.Plugins.AgentAudio;
    log(`shell ${window.fvNative?.shellBuild} bgvoice ${Boolean(window.Capacitor?.Plugins?.BgVoice)} link ${Boolean(fv.bgLink)}`);
    check(Boolean(fv.bgLink), "the page has the shell's background voice");
    await until(() => document.querySelector("#sessionList button.session"), 10000);
    document.querySelector("#sessionList button.session")?.click();
    await sleep(1500);
    const sid = fv.state.activeId;
    // Every player event of the shell's own clips (bgv-*): rendering heartbeats and ends.
    const bgv = [];
    P.addListener("player", (e) => { if (String(e.id || "").startsWith("bgv-")) bgv.push({ ...e, at: Date.now(), vis: document.visibilityState }); });
    const enq = [];
    const q = fv.queue;
    const realEnq = q.enqueue.bind(q);
    q.enqueue = (t, o, m) => (enq.push({ turn: m?.turn_id ?? null, index: m?.index ?? null, vis: document.visibilityState }), realEnq(t, o, m));
    fv.state.quiet = false;

    // ---- A ----
    await P.conversation({ live: true, why: "selftest" });
    await sleep(300);
    const st = await P.status();
    check(st.live === true, "A: a conversation is live in the shell");
    fv.bgLink.forward = () => {}; // the page is frozen as far as the reply goes: only the shell's stream has it
    fv.startThinking();
    fv.state.awaitingReply = true;
    const TURN = "bgt-" + Date.now();
    const SENT = ["The background reply has arrived.", "It was fetched and played by the shell.", "Nothing here is said twice."];
    const hideAt = Date.now() + 1500;
    await fetch("/mock/turn", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sid, turn_id: TURN, sentences: SENT, delay_ms: 31500, gap_ms: 300 }) });
    // The page's own stream gets the same turn when it runs (held while away, never forwarded here).
    setTimeout(() => {
      const on = (ev) => fv.state.stream?.onEvent?.(ev);
      on({ type: "turn_start", turn_id: TURN });
      SENT.forEach((text, index) => on({ type: "sentence", turn_id: TURN, index, text }));
      on({ type: "turn_end", turn_id: TURN, text: SENT.join(" ") });
    }, 31500 + 300 * 5);
    await sleep(Math.max(0, hideAt - Date.now()));
    const t0 = Date.now();
    await away(60);
    const enter = clogs("bg-enter").at(-1) || {};
    check(enter.inflight === true && enter.thinking === true && enter.live === true, `A: handed over (bg-enter ${JSON.stringify(enter)})`);
    const think = bgv.filter((e) => e.id === "bgv-think" && e.type === "rendering" && e.vis === "hidden");
    const tf = think.map((e) => e.frames);
    const thinkSpan = think.length ? Math.round((think.at(-1).at - think[0].at) / 1000) : 0;
    check(think.length > 20 && tf.at(-1) > tf[0], `A: the thinking loop rendered natively while away (${think.length} heartbeats over ${thinkSpan} s, frames ${tf[0]} -> ${tf.at(-1)})`);
    const speech = bgv.filter((e) => e.id === "bgv-speech");
    const ends = speech.filter((e) => e.type === "ended" && e.vis === "hidden");
    const firstAt = speech.find((e) => e.type === "started" || e.type === "rendering")?.at;
    check(ends.length === 3, `A: the reply was played natively while away (${ends.length} sentences ended, first audio ${firstAt ? Math.round((firstAt - t0) / 1000) : "?"} s after the hide)`);
    const ret = clogs("bg-return").at(-1) || {};
    check(ret.spoken === 3, `A: back: the shell spoke 3 (bg-return ${JSON.stringify(ret)})`);
    const keys = JSON.parse(localStorage.getItem("fleetvoice.spoken") || "[]");
    check([0, 1, 2].every((i) => keys.includes(`${TURN}:${i}`)), "A: marked spoken here");
    await sleep(3000);
    const again = enq.filter((x) => x.turn === TURN);
    check(again.length === 0, `A: the page did not say the reply again (${again.length} queued)`);
    const el = document.querySelector(`#transcript .msg.assistant[data-turn-id="${TURN}"]`);
    check(!el || !el.classList.contains("unplayed"), `A: its bubble is not outlined as unheard (${el ? el.className : "no bubble"})`);

    // ---- B: talk-back muted ----
    const armsBefore = clogs("bg-enter").length;
    fv.state.talkMuted = true;
    fv.startThinking();
    fv.state.awaitingReply = true;
    const bgvBefore = bgv.length;
    await away(8);
    check(clogs("bg-enter").length === armsBefore, "B: muted: nothing handed over");
    check(bgv.slice(bgvBefore).filter((e) => e.type === "rendering").length === 0, "B: muted: nothing played by the shell");
    fv.stopThinking("test");
    fv.state.awaitingReply = false;
    fv.state.talkMuted = false;

    // ---- C: the switch off ----
    localStorage.setItem("fleetvoice.bgVoice", "off");
    fv.startThinking();
    fv.state.awaitingReply = true;
    const bgvC = bgv.length;
    await away(8);
    check(clogs("bg-enter").length === armsBefore, "C: switch off: nothing handed over");
    check(bgv.slice(bgvC).length === 0, "C: switch off: the shell played nothing");
    localStorage.removeItem("fleetvoice.bgVoice");
    fv.stopThinking("test");
    fv.state.awaitingReply = false;

    // ---- D: report 4 (2026-11-12 10:42): hidden idle, then his message goes from the lock screen ----
    // The page goes away with nothing in flight (nothing handed over). While away a message of his
    // goes (the Action button: the page hears of the native send and starts thinking) and the reply
    // arrives on the page's own stream too (it runs, the mic keeps it awake). The shell's background
    // voice must take the turn and say the reply; the page must not say it itself.
    await P.conversation({ live: true, why: "selftest" });
    await sleep(300);
    const armsD = clogs("bg-enter").length;
    const TD = "bgd-" + Date.now();
    const SD = ["The lock screen reply is here.", "The shell says it, not the page."];
    const enqD = enq.length;
    let thinkAt = 0;
    const duringD = (async () => {
      await until(() => document.visibilityState === "hidden", 90000, 100);
      await sleep(2500);
      check(clogs("bg-enter").length === armsD, "D: hidden with nothing in flight: nothing handed over yet");
      thinkAt = Date.now();
      await fetch("/mock/turn", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sid, turn_id: TD, sentences: SD, delay_ms: 6000, gap_ms: 300 }) });
      fv.startThinking(); // the page hears of the native send (thinking-start), as at 10:42:03
      await sleep(6000 + 300 * 3);
      const on = (ev) => fv.state.stream?.onEvent?.(ev); // the page's own stream gets the reply too
      on({ type: "turn_start", turn_id: TD });
      SD.forEach((text, index) => on({ type: "sentence", turn_id: TD, index, text }));
      on({ type: "turn_end", turn_id: TD, text: SD.join(" ") });
    })();
    const bgvD = bgv.length;
    await away(30);
    await duringD;
    const enterD = clogs("bg-enter").slice(armsD);
    check(enterD.length === 1 && enterD[0].why === "thinking", `D: his message went while away: handed over then (${JSON.stringify(enterD)})`);
    const endsD = bgv.slice(bgvD).filter((e) => e.id === "bgv-speech" && e.type === "ended" && e.vis === "hidden");
    check(endsD.length === SD.length, `D: the shell said the reply while away (${endsD.length} of ${SD.length} sentences ended)`);
    const pageD = enq.slice(enqD).filter((x) => x.turn === TD && x.vis === "hidden");
    check(pageD.length === 0, `D: the page queued none of it while away (${pageD.length})`);
    const retD = clogs("bg-return").at(-1) || {};
    check(retD.spoken === SD.length, `D: back: the shell spoke ${SD.length} (bg-return ${JSON.stringify(retD)})`);
    await sleep(3000);
    check(enq.slice(enqD).filter((x) => x.turn === TD).length === 0, "D: nothing said again on return");
    fv.stopThinking("test");
    fv.state.awaitingReply = false;
    log(fails.length ? `FAIL ${fails.length}: ${fails.join("; ")}` : "PASS");
  } catch (err) {
    log("FAIL exception " + (err?.stack || err));
  }
})();
