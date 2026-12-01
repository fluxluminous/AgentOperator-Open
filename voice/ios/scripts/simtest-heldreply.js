// Injected by ios/scripts/simtest-heldreply.sh (nineteenth build): a Bluetooth button's
// single tap pauses the reply being spoken and the next single tap goes on with the same reply
// from where it was, also when the press runs on the always-on mic (OwnMic.swift) with the page
// not taking presses (as behind the lock screen). Locked design; the bug it guards: a single press
// paused an agent, and the next press jumped back to a previous message. In client.log the tap
// paused the reply, the always-on mic's barge
// at that same down stopped it for good, and the second tap's Play spoke another reply from its start.
//   A  setup: the scripted button connected, the always-on mic live, the page deaf to presses
//   T  a reply speaks; tap: paused (the clip held where it was, not stopped, the reply still queued
//      from the same sentence); tap again: the same sentence goes on from that place, no other reply
//   E  (twentieth build) a hold over the speaking reply that says nothing: the reply pauses at the
//      down and, the recording dropped, goes on with the same sentence from where it was (pick up
//      where the voice left off; in the app this was 03ac9ab)
//   H  a hold over the paused reply with words: sent, the paused reply stops for good (as before);
//      the page here gets no talk events (deaf, as frozen), so the shell's "ownmic-send" stops it
//      once the words are sent (HeldTalkWait)
// Nothing here is heard: the run script mutes the Mac. Output: FVSELFTEST lines, then PASS or FAIL.
(async () => {
  const log = (s) => {
    const line = "FVSELFTEST " + s;
    try { window.webkit.messageHandlers.fvlog.postMessage(line); } catch { console.log(line); }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms, step = 100) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(step); } return null; };
  const fails = [];
  const check = (ok, msg) => { log((ok ? "ok   " : "fail ") + msg); if (!ok) fails.push(msg); };
  const mark = (name) => log("mark " + name);
  const mock = (path, body) => fetch(new URL(path, location.origin), body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}).then((r) => r.json());
  const clogs = (name) => (window.__clogData || []).filter((e) => e.ev === name);
  const PRYME = "00000000-0000-0000-0000-0000000B0771";
  try {
    const B = await until(() => window.__fvBooted && window.__fv && window.Capacitor?.Plugins?.ButtonLink && window.Capacitor?.Plugins?.NowPlaying, 30000);
    check(Boolean(B), "page booted with the ButtonLink and NowPlaying plugins");
    if (!B) throw new Error("no plugin");
    const P = window.Capacitor.Plugins;
    const BL = P.ButtonLink, PTT = P.PushToTalk, AB = P.ActionButton, AA = P.AgentAudio, LAB = P.BLELab, NP = P.NowPlaying;
    const fv = window.__fv;
    const one = atob(window.FV_SPEECH_B64 || "");
    const speech = btoa(one.repeat(Math.ceil(1920000 * 3 / Math.max(1, one.length))));
    const silence = btoa("\0".repeat(1920000));
    const down = () => BL.simulate({ op: "send", hex: "01" });
    const up = () => BL.simulate({ op: "send", hex: "00" });
    const tap = async () => { await down(); await sleep(150); await up(); };
    const sends = async () => (await mock("mock/sends")) || [];
    const nsends = async () => (await sends()).length;
    const pos = () => AA.position({ id: fv.queue.audio?._id });

    // A. Setup (as simtest-ownmic.js).
    mark("A setup");
    await AB.simulate({ pcm: silence }); // nothing said into the taps
    await mock("mock/delivery", { mode: "lifecycle", reset: true, deliver_ms: 300 });
    await until(() => fv.state.sessions?.length, 10000);
    const s1 = fv.state.sessions.filter((s) => s.attachable !== false)[0];
    if (fv.state.activeId !== s1.session_id) await fv.selectSession(s1.session_id);
    const sid = fv.state.activeId;
    const sc = await LAB.run({ op: "scan", args: { seconds: 1.5 }, agent: "The owner", source: "owner" });
    check(sc.ok, "lab scan");
    await until(async () => (await BL.status()).suggested.some((x) => x.id === PRYME), 4000);
    check((await BL.use({ id: PRYME, name: "" })).ok === true, "Use as my button");
    const conn = await until(async () => { const d = (await BL.status()).devices[0]; return d?.connected && d.subscribed.includes("FFE1") ? d : null; }, 15000);
    check(Boolean(conn), "the button is connected and subscribed");
    check(Boolean(await until(async () => (await PTT.status()).joined, 10000)), "lock screen talk joined");
    const live = await until(async () => { const s = await AA.alwaysOn({ why: "selftest" }); return s.phase === "live" ? s : null; }, 25000, 500);
    check(Boolean(live), "A: the always-on mic is live");
    fv.state.quiet = false;
    fv.speak("Warm up.", sid, { force: true });
    await until(() => fv.queue.audible, 15000);
    await until(() => !fv.queue.isActive, 15000);
    await PTT.simulate({ op: "deaf", seconds: 300 }); // the page takes no presses (as locked)

    // T. Tap to pause, tap to go on.
    mark("T taps");
    const TT = "held-" + Date.now();
    const L = "with enough plain words in it to take a good while to say out loud from its start to its very end, so both taps land inside it";
    const ST = [`The first held sentence starts this reply ${L}.`, `The second held sentence must come after the first ${L}.`, `The third held sentence ends it ${L}.`];
    ST.forEach((text, index) => fv.speak(text, sid, { turn_id: TT, index }));
    await until(() => fv.queue.audible && fv.queue.playing?.meta?.turn_id === TT, 15000);
    await until(async () => fv.queue.audible && (await pos()).time > 1.0, 10000);
    const idx = fv.queue.playing?.meta?.index;
    const stop0 = clogs("barge-stop").length;
    const replay0 = clogs("replay").length;
    const np0 = (await NP.simulate({})).published;
    check(np0 === "playing", `T: the card says playing before the tap (${np0})`);
    let n0 = await nsends();
    await tap();
    await sleep(1600); // the tap window, the dropped capture, the shell's talk events
    const p1 = await pos();
    await sleep(1000);
    const p2 = await pos();
    const st = { active: fv.queue.isActive, paused: fv.queue.paused, interrupted: Boolean(fv.state.interrupted), turn: fv.queue.playing?.meta?.turn_id, index: fv.queue.playing?.meta?.index };
    check(st.active && st.paused && !st.interrupted && st.turn === TT && st.index === idx, `T: tap 1 paused the reply where it was, not stopped (${JSON.stringify(st)})`);
    check(!p2.playing && Math.abs(p2.time - p1.time) < 0.01 && p1.time > 0.5, `T: the clip holds its place (${p1.time?.toFixed(2)} -> ${p2.time?.toFixed(2)})`);
    check(clogs("barge-stop").length === stop0, "T: nothing was stopped for good (no barge-stop)");
    check((await nsends()) === n0, "T: the tap sent nothing");
    const routeT = clogs("barge-held").at(-1);
    log(`T: held ${JSON.stringify(routeT || null)}`);
    await tap();
    const resumed = await until(() => !fv.queue.paused && fv.queue.audible, 5000);
    const p3 = await pos();
    const st3 = { paused: fv.queue.paused, turn: fv.queue.playing?.meta?.turn_id, index: fv.queue.playing?.meta?.index };
    check(Boolean(resumed) && st3.turn === TT && st3.index === idx, `T: tap 2 goes on with the same reply and sentence (${JSON.stringify(st3)})`);
    check(p3.playing && p3.time >= p2.time - 0.05 && p3.time < p2.time + 2.5, `T: from the place it was held (${p2.time?.toFixed(2)} -> ${p3.time?.toFixed(2)})`);
    check(clogs("replay").length === replay0, "T: no other reply was played");
    check((await nsends()) === n0, "T: neither tap sent anything");

    // E. A hold with nothing said over the speaking reply: paused at the down, resumed after.
    mark("E empty");
    await until(async () => fv.queue.audible && (await pos()).time > 0.5, 10000);
    const idxE = fv.queue.playing?.meta?.index;
    const stopE = clogs("barge-stop").length;
    const replayE = clogs("replay").length;
    n0 = await nsends();
    await down();
    await sleep(2500); // a hold (past the tap window): the always-on mic records silence
    const pE = await pos();
    const stE = { paused: fv.queue.paused, turn: fv.queue.playing?.meta?.turn_id, index: fv.queue.playing?.meta?.index };
    check(stE.paused && stE.turn === TT && stE.index === idxE && !pE.playing, `E: held: the reply paused at the down (${JSON.stringify(stE)})`);
    await up();
    const back = await until(() => !fv.queue.paused && fv.queue.audible, 12000);
    const pE2 = await pos();
    const stE2 = { paused: fv.queue.paused, turn: fv.queue.playing?.meta?.turn_id, index: fv.queue.playing?.meta?.index };
    check(Boolean(back) && stE2.turn === TT && stE2.index === idxE, `E: nothing said: the same reply goes on by itself (${JSON.stringify(stE2)})`);
    check(pE2.playing && pE2.time >= pE.time - 0.05 && pE2.time < pE.time + 3, `E: from where it stopped (${pE.time?.toFixed(2)} -> ${pE2.time?.toFixed(2)})`);
    check(clogs("barge-stop").length === stopE && clogs("replay").length === replayE, "E: nothing stopped for good, no other reply");
    check((await nsends()) === n0, "E: nothing was sent");

    // H. A hold with words over the paused reply: sent, the reply stops for good.
    mark("H hold");
    const pttEv = [];
    PTT.addListener("ptt", (e) => { if (e?.type !== "state") pttEv.push({ type: e.type, uid: String(e.uid || "").slice(0, 8), kept: e.kept, t: Date.now() % 100000 }); });
    const c0 = (window.__clogData || []).length;
    await sleep(4000); // past the hold-back window after E's release (a tap there is about that message)
    await tap(); // paused again
    await sleep(1600);
    check(fv.queue.isActive && fv.queue.paused, "H: paused again by a tap");
    await AB.simulate({ pcm: speech });
    await sleep(1200);
    n0 = await nsends();
    await down();
    await sleep(2500);
    await up();
    const sent = await until(async () => (await nsends()) > n0, 15000);
    check(Boolean(sent), "H: the hold's words were sent");
    const stopped = await until(() => !fv.queue.isActive || !fv.queue.snapshot().some((x) => x.meta?.turn_id === TT), 8000);
    check(Boolean(stopped), `H: the paused reply stopped for good (${JSON.stringify(clogs("barge-stop").at(-1) || null)})`);
    if (!stopped) {
      log("H ptt " + JSON.stringify(pttEv));
      log("H clog " + JSON.stringify((window.__clogData || []).slice(c0).filter((e) => /barge|speech-owner|remote|action|button/.test(e.ev)).map((e) => ({ ev: e.ev, why: e.why, by: e.by, act: e.act, name: e.name, t: (e.t || 0) % 100000 }))));
      log("H queue " + JSON.stringify({ active: fv.queue.isActive, paused: fv.queue.paused, interrupted: Boolean(fv.state.interrupted) }));
    }
    await AB.simulate({ pcm: silence });
    await PTT.setEnabled({ on: false });
  } catch (e) {
    check(false, "error " + (e?.message || e));
  }
  log(fails.length ? "FAIL " + fails.length : "PASS");
})();
