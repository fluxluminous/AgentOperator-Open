// Injected by ios/scripts/simtest-ownmic.sh (seventeenth build, 2026-11-19): the always-on mic
// (OwnMic.swift) and the status sounds away from the app (ActionTalk.swift StatusCues) together,
// in the simulator with the scripted button radio (FV_BLE_FAKE=buttons) and the simulated Push to
// Talk channel (FV_PTT_SIM=1); the page made deaf (as frozen behind the lock screen).
//   A  the always-on mic is live with the app open (its own mixable session, 2 s ring)
//   B  a press away from the app records on it (no Push to Talk transmission), is sent once, and
//      its status sounds play on VoiceCore's engine: sending tick, received once, the thinking pad
//   C  a press stops the pad; a tick that comes due during a press is not played into it
//   D  mute: the mic closes (ring emptied), the pad stops, a press records and sends nothing
//   E  unmute in front: live again
//   B2 the accidental-press guard on it: a quick tap and a voiceless hold send and keep nothing
//   F  the bridge setting "ptt": the always-on mic stops, a press uses Push to Talk again
// Nothing here is heard: the run script mutes the Mac. Output: FVSELFTEST lines, marks for the
// runner's console checks, then PASS or FAIL.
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
    const B = await until(() => window.__fvBooted && window.__fv && window.Capacitor?.Plugins?.ButtonLink && window.Capacitor?.Plugins?.BgVoice, 30000);
    check(Boolean(B), "page booted with the ButtonLink and BgVoice plugins");
    if (!B) throw new Error("no plugin");
    const P = window.Capacitor.Plugins;
    const BL = P.ButtonLink, PTT = P.PushToTalk, AB = P.ActionButton, BG = P.BgVoice, AA = P.AgentAudio, LAB = P.BLELab;
    const fv = window.__fv;
    const one = atob(window.FV_SPEECH_B64 || "");
    const speech = btoa(one.repeat(Math.ceil(1920000 * 3 / Math.max(1, one.length))));
    const voice = (pcm) => AB.simulate({ pcm });
    await voice(speech);
    const down = () => BL.simulate({ op: "send", hex: "01" });
    const up = () => BL.simulate({ op: "send", hex: "00" });
    const sends = async () => (await mock("mock/sends")) || [];
    const nsends = async () => (await sends()).length;
    const cues = async (t0) => (await BG.statusCues()).log.filter((e) => e.t >= t0);
    const played = (l, cue) => l.filter((e) => e.cue === cue && e.played);
    const how = async (t0, cue) => (((await AB.events?.())?.items) || []).filter((e) => e.ev === "action-cue" && e.cue === cue && e.t >= t0).map((e) => e.how);
    const setSounds = (d = {}) => AB.setSettings({ waitSounds: true, talkBack: true, ...d });

    await mock("mock/delivery", { mode: "lifecycle", reset: true, deliver_ms: 300 });
    await until(() => fv.state.sessions?.length, 10000);
    const s1 = fv.state.sessions.filter((s) => s.attachable !== false)[0];
    if (fv.state.activeId !== s1.session_id) await fv.selectSession(s1.session_id);
    const sc = await LAB.run({ op: "scan", args: { seconds: 1.5 }, agent: "The owner", source: "owner" });
    check(sc.ok, "lab scan");
    await until(async () => (await BL.status()).suggested.some((x) => x.id === PRYME), 4000);
    check((await BL.use({ id: PRYME, name: "" })).ok === true, "Use as my button");
    const conn = await until(async () => { const d = (await BL.status()).devices[0]; return d?.connected && d.subscribed.includes("FFE1") ? d : null; }, 15000);
    check(Boolean(conn), "the button is connected and subscribed");
    check(Boolean(await until(async () => (await PTT.status()).joined, 10000)), "lock screen talk joined (the fallback is ready)");

    // A. Live with the app open.
    mark("A live");
    const live = await until(async () => { const s = await AA.alwaysOn({ why: "selftest" }); return s.phase === "live" ? s : null; }, 25000, 500);
    check(Boolean(live) && live.mode === "always" && live.muted === false, "A: the always-on mic is live by default (" + JSON.stringify(live && { mode: live.mode, phase: live.phase, text: live.text }) + ")");
    const na = await AA.status();
    check(na.standby === true && na.standbyInput === true && na.preRollMs === 2000 && na.running === true && na.input === true, "A: VoiceCore's input runs for it with a 2 s ring (" + JSON.stringify({ standby: na.standby, ring: na.preRollMs, held: na.preRollHeldMs, running: na.running, input: na.input, session: na.standbySession }) + ")");
    // Build 18: one configuration for everything, the audio lock's (call by default: mixable, voice processing).
    check(na.shapeNow === na.shape && /\bmix\b/.test(na.shapeNow) && na.lock === "call" && na.configUnexpected === 0, "A: the one session (the call lock's, mixable), nothing unexpected (" + na.shapeNow + ", " + na.lock + ")");
    check(na.capture === false, "A: the page's capture is off (nothing goes to the page or its backlog)");

    // B. A press away from the app.
    await setSounds();
    // Nobody speaking (the page's rule: no ticks or pad over a voice), then the page away.
    const SO = P.SpeechOwner;
    await until(async () => !(await SO.status()).holder && !fv.queue.isActive, 30000);
    await PTT.simulate({ op: "deaf", seconds: 400 });
    mark("B press");
    let n0 = await nsends();
    let t0 = Date.now();
    await down();
    const tDownB = Date.now();
    await sleep(2100);
    const during = await PTT.status();
    await sleep(400);
    await up();
    const heldB = Date.now() - tDownB;
    check(during.transmitting === false, "B: no Push to Talk transmission for the press (the always-on mic records it)");
    const sentB = await until(async () => ((await nsends()) > n0 ? await sends() : null), 15000);
    check(Boolean(sentB) && sentB.length === n0 + 1, "B: sent once (" + (sentB ? sentB.slice(n0).map((x) => x.text).join(" | ") : "none") + ")");
    const itemB = (await PTT.pending()).items.filter((i) => i.state === "sent").at(-1);
    check(Boolean(itemB) && itemB.ms >= heldB + 250 && itemB.ms <= heldB + 1500, "B: the recording starts about 0.5 s before the press (the ring): " + (itemB?.ms ?? "?") + " ms for a " + heldB + " ms hold");
    let l = await until(async () => { const x = await cues(t0); return played(x, "received").length ? x : null; }, 12000);
    check(Boolean(l), "B: delivered: received played (" + JSON.stringify((l || []).map((e) => e.cue || e.loop)) + ")");
    check(played(l || [], "sending").some((e) => e.i === 0), "B: the first sending tick played after the release");
    check(played(l || [], "received").length === 1, "B: received once");
    const hr = await how(t0, "received");
    check(hr.length === 1 && hr[0] === "engine", "B: received played on VoiceCore's engine, the always-on session (" + JSON.stringify(hr) + ")");
    const padB = await until(async () => (await cues(t0)).find((e) => e.loop === "thinking" && e.played), 4000);
    check(Boolean(padB), "B: the thinking pad starts after delivered");
    check((await BG.statusCues()).output === true, "B: an output is live (the always-on engine)");
    const naB = await AA.status();
    check(naB.shapeNow === na.shapeNow && naB.sessionChanges === na.sessionChanges, "B: the session is still the same mixable one while it sounds (his music keeps playing)");

    // C. A press stops the pad; a tick due during a press is not played into it.
    await sleep(1500);
    mark("C busy");
    await mock("mock/delivery", { hold: "unsent_text" });
    n0 = await nsends();
    t0 = Date.now();
    await down();
    await sleep(1500);
    await up();
    const relC = Date.now(); // its ticks come 0.4 s and 4.9 s after this
    const padStop = await until(async () => (await cues(t0)).find((e) => e.loop === "thinking" && e.stop === "recording"), 3000);
    check(Boolean(padStop), "C: the press stopped the thinking pad (" + JSON.stringify(padStop || null) + ")");
    // press over the 4.9 s tick of the held message
    await sleep(Math.max(0, 3300 - (Date.now() - relC)));
    const tPress = Date.now();
    await down();
    await sleep(3200);
    await up();
    const tUp = Date.now();
    const inPress = (await cues(t0)).filter((e) => e.cue === "sending" && e.t >= tPress + 100 && e.t <= tUp - 100);
    check(inPress.length >= 1 && inPress.every((e) => !e.played && e.why === "busy"), "C: a tick due during the press was not played into it (" + JSON.stringify(inPress.map((e) => ({ i: e.i, played: e.played, why: e.why }))) + ")");
    await mock("mock/delivery/release", {});
    l = await until(async () => { const x = await cues(t0); return played(x, "received").length >= 2 ? x : null; }, 15000);
    check(Boolean(l), "C: let go: received for both messages (" + (l ? played(l, "received").length : 0) + ")");

    // D. Mute: the mic closes, the pad stops, a press sends nothing.
    await until(async () => (await BG.statusCues()).thinking, 5000);
    const thinkingBefore = (await BG.statusCues()).thinking;
    mark("D mute");
    t0 = Date.now();
    await AB.setSettings({ waitSounds: true, talkBack: false });
    const m = await AA.alwaysOn({ muted: true, why: "selftest mute" });
    check(m.muted === true && m.phase !== "live", "D: muted: the always-on mic is off (" + JSON.stringify({ phase: m.phase, text: m.text }) + ")");
    const naD = await until(async () => { const s = await AA.status(); return s.standby === false && s.preRollHeldMs === 0 && s.preRollMs === 0 ? s : null; }, 5000);
    check(Boolean(naD), "D: muted: the input is not wanted and the ring is emptied (" + JSON.stringify(naD && { standby: naD.standby, ring: naD.preRollMs, held: naD.preRollHeldMs, input: naD.input }) + ")");
    check(!thinkingBefore || Boolean(await until(async () => (await cues(t0)).find((e) => e.loop === "thinking" && e.stop === "muted"), 3000)), "D: muted: the thinking pad stopped at once (it was " + (thinkingBefore ? "on" : "off") + ")");
    await sleep(1500);
    n0 = await nsends();
    mark("D muted press");
    await down();
    await sleep(2500);
    const duringD = await PTT.status();
    await up();
    await sleep(5000);
    check(duringD.transmitting === false, "D: muted press: no Push to Talk transmission");
    check((await nsends()) === n0, "D: muted press: nothing sent");
    const naD2 = await AA.status();
    check(naD2.standbyInput === false && naD2.capture === false, "D: muted press: no mic opened for it (" + JSON.stringify({ standbyInput: naD2.standbyInput, capture: naD2.capture, input: naD2.input }) + ")");

    // E. Unmute in front: live again.
    mark("E unmute");
    await setSounds();
    await AA.alwaysOn({ muted: false, why: "selftest unmute" });
    const back = await until(async () => { const s = await AA.alwaysOn({ why: "selftest" }); return s.phase === "live" ? s : null; }, 25000, 500);
    check(Boolean(back), "E: unmuted in front: the always-on mic is live again");

    // B2. The accidental-press guard on the always-on mic: a quick tap and a hold with no voice
    // (room noise) send nothing, and nothing of them is kept.
    mark("B2 guard");
    const noise = (() => { const n = new Int16Array(16000 * 8); for (let i = 0; i < n.length; i++) n[i] = Math.round((Math.random() * 2 - 1) * 100); let b = ""; const u = new Uint8Array(n.buffer); for (let i = 0; i < u.length; i++) b += String.fromCharCode(u[i]); return btoa(b); })();
    const keptBefore = (await PTT.pending()).items.filter((i) => !["sent"].includes(i.state)).length;
    n0 = await nsends();
    await down(); await sleep(150); await up();
    await sleep(4000);
    check((await nsends()) === n0, "B2: a 150 ms tap sends nothing");
    await voice(noise);
    await sleep(1200); // the ring holds only noise now
    await down(); await sleep(3000); await up();
    await sleep(5000);
    check((await nsends()) === n0, "B2: a 3 s hold with no voice sends nothing");
    const keptAfter = (await PTT.pending()).items.filter((i) => !["sent"].includes(i.state));
    check(keptAfter.length === keptBefore, "B2: nothing of them is kept (" + JSON.stringify(keptAfter.map((i) => i.state)) + ")");
    await voice(speech);
    await sleep(1200);

    // F. The bridge setting "ptt": a press uses Push to Talk.
    mark("F ptt");
    const f = await AA.alwaysOn({ mode: "ptt", why: "selftest ptt" });
    check(f.mode === "ptt" && f.phase !== "live", "F: setting ptt: the always-on mic is off (" + JSON.stringify({ mode: f.mode, phase: f.phase }) + ")");
    const naF = await until(async () => { const s = await AA.status(); return s.standby === false && s.preRollMs === 0 ? s : null; }, 5000);
    check(Boolean(naF), "F: setting ptt: input not wanted, ring off");
    n0 = await nsends();
    await down();
    const tx = await until(async () => (await PTT.status()).transmitting, 4000, 100);
    await sleep(2000);
    await up();
    check(Boolean(tx), "F: setting ptt: the press is a Push to Talk transmission");
    check(Boolean(await until(async () => (await nsends()) > n0, 15000)), "F: setting ptt: sent");
    await AA.alwaysOn({ mode: "always", why: "selftest restore" });
    await PTT.setEnabled({ on: false });
  } catch (e) {
    check(false, "error " + (e?.message || e));
  }
  log(fails.length ? "FAIL " + fails.length : "PASS");
})();
