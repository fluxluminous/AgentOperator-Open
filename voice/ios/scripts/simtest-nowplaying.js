// Injected by ios/scripts/simtest-native-audio.sh --nowplaying into the web client (mock mode)
// inside the iOS shell in the simulator. Proves the system media controls (NowPlaying.swift):
// the simulator has no Control Center to press from a script, so the remote command handlers
// are run through NowPlaying.simulate({cmd}), the same function MPRemoteCommandCenter calls.
//  F. Page awake (foreground): a reply plays; the card is published (agent name, no words,
//     rate 1); pause (togglePlayPause, one AirPods press) pauses the page's clip natively and
//     the bar shows Play; play resumes the same sentence; stop ends it; the card clears.
//  T. Thinking only (a status sound): no card, a pause command is ignored, the sound goes on.
//  K. A reply speaking in front, then the app goes away (2026-11-12 13:30): the page keeps it
//     (same clip, card stays the page's, BgVoice says nothing); pause and play work away; every
//     sentence once; after it ends the card lingers paused until stop.
//  B. Page away with the turn handed to BgVoice (a frozen page: it forwards nothing): the reply
//     plays natively; pause stops rendering at once (position frozen), play goes on from the
//     same position, every sentence ends once; back in front nothing is said again.
//  P. Paused away and back while paused: the page holds (paused, nothing said by itself);
//     Play here says the rest once.
//  O. Switch off (configure on:false): a reply away publishes nothing.
//  S. Stability over the whole run: no rebuilds, no extra session activations, no
//     configuration changes, no interruptions or route losses from any of this.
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
  let sentAway = null; // resolves when hidden
  const goAway = (s) => {
    log(`BACKGROUND-NOW ${s}`);
    return (async () => {
      for (let i = 0; i < 120 && document.visibilityState !== "hidden"; i++) {
        log(`waiting to be sent away ${i} ${"-".repeat(200)}`);
        await sleep(1000);
      }
    })();
  };
  const backHome = async (s) => { await until(() => document.visibilityState === "visible", (s + 30) * 1000, 100); await sleep(2500); };
  try {
    if (!document.getElementById("sessionList")) return;
    const fv = await until(() => window.__fv, 20000);
    if (!fv) return log("FAIL no __fv (open with ?mock=1)");
    const P = window.Capacitor.Plugins.AgentAudio;
    const NP = window.Capacitor.Plugins.NowPlaying;
    log(`shell ${window.fvNative?.shellBuild} nowplaying ${Boolean(NP)} bgvoice ${Boolean(window.Capacitor?.Plugins?.BgVoice)}`);
    check(Boolean(NP?.simulate), "the shell has NowPlaying");
    if (!NP?.simulate) return log("FAIL no NowPlaying plugin");
    // Session and audio events counted over the whole run (S).
    const sys = { interrupted: 0, routeLost: 0 };
    const realEmit = window.fvNative?._emit;
    if (realEmit) window.fvNative._emit = (t, d) => { if (t === "audioInterrupted") sys.interrupted++; if (t === "audioRouteLost") sys.routeLost++; return realEmit.call(window.fvNative, t, d); };
    P.addListener("state", (e) => { if (e.type === "interrupted") sys.interrupted++; });
    await until(() => document.querySelector("#sessionList button.session"), 10000);
    document.querySelector("#sessionList button.session")?.click();
    await sleep(1500);
    const sid = fv.state.activeId;
    fv.state.quiet = false;
    // Warm-up (not measured): the first reply builds the output engine and activates the
    // session, a live conversation builds and starts the duplex one. S counts from here.
    fv.speak("Warm up.", sid, { force: true });
    await until(() => fv.queue.audible, 15000);
    await until(() => !fv.queue.isActive, 15000);
    await P.conversation({ live: true, why: "selftest" });
    await sleep(3000);
    const st0 = await P.status();
    log(`WARM ${JSON.stringify({ engine: st0.engine, running: st0.running, live: st0.live, builds: st0.builtEngines, activations: st0.activations })}`);
    const npStatus = () => NP.simulate({});
    const cmd = (c) => NP.simulate({ cmd: c });
    const bgv = [];
    P.addListener("player", (e) => { if (String(e.id || "").startsWith("bgv-")) bgv.push({ ...e, at: Date.now(), vis: document.visibilityState }); });

    // ---- F: page awake ----
    const LONG = "This reply sentence is long enough to be paused in the middle by a press on the headset.";
    fv.speak(LONG + " " + LONG, sid, { turn_id: "npF-" + Date.now(), index: 0, force: true });
    await until(() => fv.queue.audible, 15000);
    await sleep(1500); // past the 2 s clear delay of any earlier state
    let s = await npStatus();
    check(s.published === "playing" && s.owner === "page" && s.targets === 6, `F: card published while the reply plays (${JSON.stringify({ p: s.published, o: s.owner, t: s.targets })})`);
    const agent = fv.state.sessions.find((x) => x.session_id === sid)?.name;
    check(s.infoTitle === agent && s.infoArtist === "Agent Operator" && s.infoRate === 1, `F: title is the agent's name, artist Agent Operator, rate 1 (${s.infoTitle} [session ${agent}] / ${s.infoArtist} / ${s.infoRate})`);
    check(!JSON.stringify(s).includes("headset"), "F: no reply words in the card");
    const pid = fv.queue.audio?._id;
    const item = fv.queue.playing?.text;
    let r = await cmd("toggle");
    const tPause = Date.now();
    await sleep(150);
    const p1 = await P.position({ id: pid });
    await sleep(1200);
    const p2 = await P.position({ id: pid });
    s = await npStatus();
    check(r.result === "success" && fv.queue.paused && !p1.playing && Math.abs(p2.time - p1.time) < 0.01, `F: togglePlayPause pauses (page paused ${fv.queue.paused}, native ${p1.playing}, pos ${p1.time?.toFixed(2)} -> ${p2.time?.toFixed(2)})`);
    check(s.published === "paused" && s.infoRate === 0, `F: card shows paused (${s.published}, rate ${s.infoRate})`);
    check(document.getElementById("transport").dataset.playing === "false", "F: the bar shows Play");
    const pg = clogs("remote-command").at(-1) || {};
    check(pg.handledBy === "page" && pg.state === "paused", `F: telemetry ${JSON.stringify(pg)}`);
    r = await cmd("play");
    await sleep(1000);
    const p3 = await P.position({ id: pid });
    check(!fv.queue.paused && fv.queue.playing?.text === item && p3.playing && p3.time > p2.time, `F: play resumes the same sentence (${p2.time?.toFixed(2)} -> ${p3.time?.toFixed(2)})`);
    r = await cmd("stop");
    await sleep(500);
    check(!fv.queue.isActive, "F: stop ends it");
    await sleep(2600);
    s = await npStatus();
    check(s.published === "none" && s.targets === 0 && s.infoTitle == null, `F: card cleared and targets removed after stop (${JSON.stringify({ p: s.published, t: s.targets, i: s.infoTitle })})`);

    // ---- T: thinking only ----
    fv.startThinking();
    await sleep(1500);
    s = await npStatus();
    r = await cmd("pause");
    check(s.published === "none" && r.result !== "success", `T: thinking is not media: no card, pause ignored (${s.published}, ${r.result})`);
    check(fv.thinking?.since > 0 || clogs("thinking-stop").length === 0, "T: the thinking sound goes on");
    fv.stopThinking("test");

    // ---- K: a reply speaking in front, then the app goes away (2026-11-12 13:30, his phone) ----
    // The page keeps it (bgvoice.js keepOnHide): same clip, same voice, the card stays the page's;
    // nothing handed to BgVoice; pause and play from the card act on it while away.
    await P.conversation({ live: true, why: "selftest" });
    await sleep(300);
    const pageK = [];
    P.addListener("player", (e) => { if (!String(e.id || "").startsWith("bgv-")) pageK.push({ ...e, at: Date.now(), vis: document.visibilityState }); });
    const enterK = clogs("bg-enter").length;
    const bgvK = bgv.length;
    const TK = "npK-" + Date.now();
    // Long sentences (about ten seconds each), so the hide, the pause and the play all land inside one.
    const LK = "while the app is away in the background, with enough plain words in it to take a good ten seconds to say out loud from start to end";
    const SK = [`Kept away, this first sentence goes on speaking ${LK}.`, `The second kept sentence follows in the very same voice ${LK}.`, `And the third kept sentence ends this reply ${LK}.`];
    SK.forEach((text, index) => fv.speak(text, sid, { turn_id: TK, index }));
    await until(() => fv.queue.audible, 15000);
    await sleep(1000);
    const pidK = fv.queue.audio?._id;
    const itemK = fv.queue.playing?.text;
    // The moment it goes hidden: count clip ends right then (a hand-over cuts the clip at once).
    const cutK = { at: null, n: 0 };
    const onHideK = () => {
      if (document.visibilityState !== "hidden" || cutK.at != null) return;
      cutK.at = clogs("playback-end").length;
      setTimeout(() => (cutK.n = clogs("playback-end").length - cutK.at), 300);
    };
    document.addEventListener("visibilitychange", onHideK);
    await goAway(14);
    const atHideK = fv.queue.playing?.text;
    await sleep(1500);
    document.removeEventListener("visibilitychange", onHideK);
    s = await npStatus();
    const keptK = clogs("bg-keep-speaking").at(-1);
    check(Boolean(keptK) && clogs("bg-enter").length === enterK && !fv.state.bgArmed, `K: away mid-reply: the page keeps it, nothing handed over (${JSON.stringify(keptK)}, bg-enter +${clogs("bg-enter").length - enterK})`);
    const hiddenRender = pageK.filter((e) => e.type === "rendering" && e.vis === "hidden" && e.id === pidK);
    check(hiddenRender.length >= 2 && cutK.at != null && cutK.n === 0, `K: the clip playing at the hide goes on rendering while away (${hiddenRender.length} beats, cut at the hide ${cutK.n}, first sentence still on a moment later ${atHideK === itemK})`);
    check(s.published === "playing" && s.owner === "page", `K: away: card playing, owner the page (${JSON.stringify({ p: s.published, o: s.owner })})`);
    // Pause early in a sentence (the mock's clips are about 6 s), so Play has room to go on in it.
    await until(async () => fv.queue.audible && (await P.position({ id: fv.queue.audio?._id })).time < 2.5, 10000, 100);
    r = await cmd("pause");
    await sleep(150);
    const k1 = await P.position({ id: fv.queue.audio?._id });
    await sleep(1200);
    const k2 = await P.position({ id: fv.queue.audio?._id });
    s = await npStatus();
    const diagK = JSON.stringify({ qp: fv.queue.paused, active: fv.queue.isActive, remote: clogs("remote-command").at(-1), silent: clogs("bg-keep-silent").length, enter: clogs("bg-enter").length - enterK });
    check(fv.queue.paused && !k1.playing && Math.abs(k2.time - k1.time) < 0.01 && s.published === "paused", `K: away: pause holds it (native ${k1.playing}, ${k1.time?.toFixed(2)} -> ${k2.time?.toFixed(2)}, card ${s.published}, ${diagK})`);
    r = await cmd("play");
    await sleep(900);
    const k3 = await P.position({ id: fv.queue.audio?._id });
    check(!fv.queue.paused && k3.playing && k3.time > k2.time && k3.time < k2.time + 1.5, `K: away: play goes on from the same place (${k2.time?.toFixed(2)} -> ${k3.time?.toFixed(2)})`);
    check(bgv.slice(bgvK).filter((e) => e.id === "bgv-speech").length === 0, "K: BgVoice said nothing (one voice)");
    await backHome(14);
    await until(() => !fv.queue.isActive, 30000);
    const keysK = JSON.parse(localStorage.getItem("fleetvoice.spoken") || "[]").filter((k) => k.startsWith(TK + ":"));
    check(keysK.length === 3, `K: every sentence said once (${keysK.length})`);
    await sleep(2500);
    s = await npStatus();
    check(s.published === "paused" && s.owner === "page", `K: after the reply ends the card lingers paused (${JSON.stringify({ p: s.published, o: s.owner })})`);
    r = await cmd("stop");
    await sleep(2600);
    s = await npStatus();
    check(s.published === "none", `K: stop: the card goes (${s.published})`);

    // ---- B: away, BgVoice holds the turn ----
    await P.conversation({ live: true, why: "selftest" });
    await sleep(300);
    fv.bgLink.forward = () => {}; // frozen page: only the shell's stream has the reply
    fv.startThinking();
    fv.state.awaitingReply = true;
    const TB = "npB-" + Date.now();
    const SB = ["The first background sentence is long enough to pause inside it for a while.", "The second background sentence follows after the first one.", "The third background sentence ends this reply here."];
    // The reply starts only once the page is hidden: a reply already speaking at the hide stays on
    // the page now (K), and the switch to the background can take a few seconds here.
    await goAway(30);
    await fetch("/mock/turn", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sid, turn_id: TB, sentences: SB, delay_ms: 1500, gap_ms: 300 }) });
    setTimeout(() => { const on = (ev) => fv.state.stream?.onEvent?.(ev); on({ type: "turn_start", turn_id: TB }); SB.forEach((text, index) => on({ type: "sentence", turn_id: TB, index, text })); on({ type: "turn_end", turn_id: TB, text: SB.join(" ") }); }, 1500 + 1500);
    const started = await until(() => bgv.find((e) => e.id === "bgv-speech" && e.type === "rendering" && e.vis === "hidden"), 15000);
    await sleep(800);
    s = await npStatus();
    check(s.infoTitle === agent, `B: away: the card still names the agent (${s.infoTitle})`);
    check(Boolean(started) && s.published === "playing" && s.owner === "bgvoice", `B: away: BgVoice speaking, card playing, owner BgVoice (the floor) (${JSON.stringify({ p: s.published, o: s.owner, title: s.infoTitle })})`);
    r = await cmd("toggle");
    await sleep(120);
    const b1 = await P.position({ id: "bgv-speech" });
    const nRender = bgv.length;
    await sleep(1500);
    const b2 = await P.position({ id: "bgv-speech" });
    const renderedAfter = bgv.slice(nRender).filter((e) => e.id === "bgv-speech" && e.type === "rendering").length;
    s = await npStatus();
    check(!b1.playing && Math.abs(b2.time - b1.time) < 0.01 && renderedAfter === 0, `B: pause stops rendering at once (native ${b1.playing}, pos ${b1.time?.toFixed(2)} -> ${b2.time?.toFixed(2)}, heartbeats after ${renderedAfter})`);
    check(s.published === "paused" && s.native?.bgvoice === "paused", `B: card paused (${s.published})`);
    const rcB = (await (window.Capacitor.Plugins.BgVoice.status())) || {};
    check(rcB.paused === true, "B: BgVoice says paused");
    r = await cmd("play");
    await sleep(800);
    const b3 = await P.position({ id: "bgv-speech" });
    check(b3.playing && b3.time > b2.time && b3.time < b2.time + 1.5, `B: play goes on from the same position (${b2.time?.toFixed(2)} -> ${b3.time?.toFixed(2)})`);
    await until(() => bgv.filter((e) => e.id === "bgv-speech" && e.type === "ended").length >= 3, 30000);
    const endsB = bgv.filter((e) => e.id === "bgv-speech" && e.type === "ended").length;
    await backHome(30);
    const retB = clogs("bg-return").at(-1) || {};
    check(endsB === 3 && retB.spoken === 3 && (retB.again || 0) === 0, `B: every sentence once, nothing again on return (ended ${endsB}, ${JSON.stringify(retB)})`);
    await sleep(1500);
    check(!fv.queue.isActive, "B: back in front: nothing replays");

    // ---- P: paused away, back while paused ----
    fv.startThinking();
    fv.state.awaitingReply = true;
    const TP = "npP-" + Date.now();
    const SP = ["Paused away, this first sentence is held where it stopped for the return.", "This second sentence must wait for a Play.", "And this third one too."];
    const enq = [];
    const realEnq = fv.queue.enqueue.bind(fv.queue);
    fv.queue.enqueue = (t, o, m) => (enq.push({ turn: m?.turn_id ?? null, index: m?.index ?? null, vis: document.visibilityState }), realEnq(t, o, m));
    await goAway(16);
    await fetch("/mock/turn", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sid, turn_id: TP, sentences: SP, delay_ms: 1500, gap_ms: 300 }) });
    setTimeout(() => { const on = (ev) => fv.state.stream?.onEvent?.(ev); on({ type: "turn_start", turn_id: TP }); SP.forEach((text, index) => on({ type: "sentence", turn_id: TP, index, text })); on({ type: "turn_end", turn_id: TP, text: SP.join(" ") }); }, 1500 + 1500);
    await until(() => bgv.find((e) => e.id === "bgv-speech" && e.type === "rendering" && e.vis === "hidden" && e.at > Date.now() - 2000), 15000);
    await sleep(700);
    r = await cmd("pause");
    await backHome(16);
    const retP = clogs("bg-return").at(-1) || {};
    await sleep(1500);
    const tq = enq.filter((x) => x.turn === TP);
    check(retP.paused === true && fv.queue.paused && !fv.queue.audible, `P: back while paused: the page holds (${JSON.stringify(retP)}, paused ${fv.queue.paused})`);
    check(document.getElementById("transport").dataset.playing === "false", "P: the bar shows Play");
    const firstQueued = tq[0]?.index;
    check(tq.length > 0 && firstQueued === 0, `P: the rest is queued from the paused sentence (${JSON.stringify(tq.map((x) => x.index))})`);
    fv.tpResume?.() ?? document.querySelector("#transport .tp-play").click();
    await until(() => !fv.queue.isActive, 30000);
    const keys = JSON.parse(localStorage.getItem("fleetvoice.spoken") || "[]");
    const dup = tq.length !== new Set(tq.map((x) => x.index)).size;
    check([0, 1, 2].every((i) => keys.includes(`${TP}:${i}`)) && !dup, `P: Play here says the rest once (${tq.map((x) => x.index)})`);
    fv.queue.enqueue = realEnq;

    // ---- O: switch off ----
    await NP.configure({ on: false });
    fv.startThinking();
    fv.state.awaitingReply = true;
    const TO = "npO-" + Date.now();
    await goAway(12);
    await fetch("/mock/turn", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sid, turn_id: TO, sentences: ["With the switch off nothing is published for this reply at all."], delay_ms: 1500, gap_ms: 300 }) });
    setTimeout(() => { const on = (ev) => fv.state.stream?.onEvent?.(ev); on({ type: "turn_start", turn_id: TO }); on({ type: "sentence", turn_id: TO, index: 0, text: "x" }); on({ type: "turn_end", turn_id: TO, text: "x" }); }, 3000);
    await until(() => bgv.find((e) => e.id === "bgv-speech" && e.type === "rendering" && e.vis === "hidden" && e.at > Date.now() - 2000), 12000);
    s = await npStatus();
    check(s.published === "none" && s.targets === 0 && s.enabled === false, `O: switch off: nothing published while BgVoice speaks (${JSON.stringify({ p: s.published, t: s.targets })})`);
    await backHome(12);
    await NP.configure({ on: true });

    // ---- S: stability ----
    const st1 = await P.status();
    const d = (k) => (st1[k] ?? 0) - (st0[k] ?? 0);
    check(d("rebuilds") === 0 && d("builtEngines") === 0, `S: no engine rebuilt or built (rebuilds +${d("rebuilds")}, builds +${d("builtEngines")})`);
    check(d("configChanges") === 0, `S: no configuration changes (+${d("configChanges")})`);
    check(d("activations") === 0, `S: no extra session activations (+${d("activations")}, ${st0.activations} -> ${st1.activations})`);
    check(sys.interrupted === 0 && sys.routeLost === 0, `S: no interruptions or route losses (${JSON.stringify(sys)})`);
    check(st1.category === st0.category && st1.mode === st0.mode, `S: session unchanged (${st1.category} / ${st1.mode})`);
    log(`STATS ${JSON.stringify({ before: { r: st0.rebuilds, b: st0.builtEngines, c: st0.configChanges, a: st0.activations, cr: st0.coreRestarts }, after: { r: st1.rebuilds, b: st1.builtEngines, c: st1.configChanges, a: st1.activations, cr: st1.coreRestarts } })}`);
    log(fails.length ? `FAIL ${fails.length}: ${fails.join("; ")}` : "PASS");
  } catch (err) {
    log("FAIL exception " + (err?.stack || err));
  }
})();
