// Injected by ios/scripts/simtest-pttpress.sh (sixteenth build, 2026-11-19). The presses that
// wedged build 15 at 1:44 AM, in the simulator with the scripted button radio (FV_BLE_FAKE=buttons)
// and the simulated Push to Talk channel (FV_PTT_SIM=1), the page suspended for Push to Talk
// (PTT.simulate deaf). window.FV_PHASE picks the part:
//   main      ten mixed presses; the dead-mic check after a release; a transmission no press
//             holds (injected), iOS not answering a stop (injected); the listening tone on both
//             engines; the tone's level setting from the bridge; then a press held while the app is
//             killed (the runner kills it at "KILLME").
//   relaunch  the recording left open by the kill, and the one left open in main, are shown with
//             Put back and Delete and never sent.
//   cap       one press held past the 5 minute cap.
// Output: "FVSELFTEST ..." lines, "FVSELFTEST mark <name>" segment marks for the runner's console
// checks (tone-start, tone-stop, ptt-restart...), then PASS or FAIL.
(async () => {
  const log = (s) => {
    const line = "FVSELFTEST " + s;
    try { window.webkit.messageHandlers.fvlog.postMessage(line); } catch { console.log(line); }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms, step = 150) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(step); } return null; };
  const fails = [];
  const check = (ok, msg) => { log((ok ? "ok   " : "fail ") + msg); if (!ok) fails.push(msg); };
  const mark = (name) => log("mark " + name);
  const mock = (path, body, method) => fetch(new URL(path, location.origin), body ? { method: method || "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}).then((r) => r.json());
  const PRYME = "00000000-0000-0000-0000-0000000B0771";
  const PHASE = window.FV_PHASE || "main";
  try {
    const B = await until(() => window.__fvBooted && window.__fv?.buttonLab && window.Capacitor?.Plugins?.ButtonLink, 20000);
    check(Boolean(B), "page booted with the ButtonLink plugin");
    if (!B) throw new Error("no plugin");
    const fv = window.__fv;
    const PTT = window.Capacitor.Plugins.PushToTalk;
    // OUTSIDE_CAPTURE=ptt (seventeenth build): these presses test the Push to Talk path, which the
    // always-on mic (the default since 2026-11-19) leaves as the fallback: chosen as Settings does.
    if (window.FV_OUTSIDE) {
      const sel = document.getElementById("outsideCaptureSel");
      if (sel) { sel.value = window.FV_OUTSIDE; sel.dispatchEvent(new Event("change")); }
      await sleep(800);
      const oc = await window.Capacitor.Plugins.AgentAudio?.alwaysOn?.({ why: "selftest" }).catch(() => null);
      check(oc?.mode === window.FV_OUTSIDE, "outside capture set to " + window.FV_OUTSIDE + " (" + JSON.stringify(oc && { mode: oc.mode, phase: oc.phase }) + ")");
    }
    const A = window.Capacitor.Plugins.ActionButton;
    const LAB = window.Capacitor.Plugins.BLELab;
    const one = atob(window.FV_SPEECH_B64 || "");
    const speech = btoa(one.repeat(Math.ceil(1920000 * 3 / Math.max(1, one.length))));
    const silence = btoa("\0".repeat(16000 * 2 * 12));
    const noise = (() => { const n = new Int16Array(16000 * 8); for (let i = 0; i < n.length; i++) n[i] = Math.round((Math.random() * 2 - 1) * 100); let b = ""; const u = new Uint8Array(n.buffer); for (let i = 0; i < u.length; i++) b += String.fromCharCode(u[i]); return btoa(b); })();
    const voice = (pcm) => A.simulate({ pcm });
    await voice(speech);
    const pev = [];
    PTT.addListener("ptt", (e) => pev.push({ ...e, at: Date.now() }));
    const down = () => B.simulate({ op: "send", hex: "01" });
    const up = () => B.simulate({ op: "send", hex: "00" });
    const idle = () => until(async () => !(await PTT.status()).transmitting, 12000);
    const cues = async (since) => (((await A.events?.())?.items) || []).filter((e) => e.ev === "action-cue" && e.t >= since).map((e) => e.cue);
    const sends = async () => (await mock("mock/sends")) || [];

    await mock("mock/delivery", { mode: "lifecycle", reset: true });
    await until(() => fv.state.sessions?.length, 10000);
    const s1 = fv.state.sessions.filter((s) => s.attachable !== false)[0];
    if (fv.state.activeId !== s1.session_id) await fv.selectSession(s1.session_id);

    if (PHASE === "main") {
      const sc = await LAB.run({ op: "scan", args: { seconds: 1.5 }, agent: "the owner", source: "owner" });
      check(sc.ok, "lab scan");
      await until(async () => (await B.status()).suggested.some((x) => x.id === PRYME), 4000);
      check((await B.use({ id: PRYME, name: "" })).ok === true, "Use as my button");
    }
    const conn = await until(async () => { const d = (await B.status()).devices[0]; return d?.connected && d.subscribed.includes("FFE1") ? d : null; }, 15000);
    check(Boolean(conn), "the button is connected and subscribed");
    check(Boolean(await until(async () => (await PTT.status()).joined, 10000)), "lock screen talk joined");
    const st0 = await PTT.status();
    check(st0.cueMode === "standard", "cue mode standard with nothing set (" + st0.cueMode + ")");
    await sleep(1500);

    if (PHASE === "main") {
      // 1. Ten mixed presses with the page suspended: each its own begin and end; holds record his
      // voice and are sent one by one; taps and the silent hold send nothing; nothing stays open.
      await PTT.simulate({ op: "deaf", seconds: 240 });
      const s0 = (await sends()).length;
      const plan = [
        { n: 1, kind: "tap", ms: 150 },
        { n: 2, kind: "hold", ms: 2500 },
        { n: 3, kind: "long", ms: 7000 },
        { n: 4, kind: "hold", ms: 2500, next: 60 }, // released, then pressed again at once
        { n: 5, kind: "hold", ms: 2500 },
        { n: 6, kind: "reply", ms: 2500 },          // pressed while a reply is spoken
        { n: 7, kind: "silent", ms: 3000 },
        { n: 8, kind: "tap", ms: 200 },
        { n: 9, kind: "hold", ms: 3000 },
        { n: 10, kind: "hold", ms: 2500 },
      ];
      const res = [];
      for (const p of plan) {
        if (p.kind === "silent") await voice(noise);
        if (p.kind === "reply") {
          fv.state.quiet = false;
          fv.speak("This is a long spoken reply from the agent, still being read aloud when the button is pressed, and it goes on for a while longer after that.", s1.session_id, {});
          const talking = await until(() => fv.queue.isActive, 6000, 100);
          log("reply speaking at the press: " + Boolean(talking));
          await sleep(700);
        }
        mark("p" + p.n + " " + p.kind);
        const i0 = pev.length;
        const t0 = Date.now();
        await down();
        let during = null;
        if (p.ms >= 2000) { await sleep(p.ms - 400); during = await PTT.status(); await sleep(400); } else await sleep(p.ms);
        const tUp = Date.now();
        await up();
        if (!p.next) {
          const ended = await idle();
          await sleep(900);
          const after = await PTT.status();
          const evs = pev.slice(i0);
          const begins = evs.filter((e) => e.type === "begin");
          const ends = evs.filter((e) => ["end", "recording", "stale"].includes(e.type));
          const late = begins.filter((e) => e.at > tUp + 50);
          const c = await cues(t0 - 20);
          res.push({ p, begins: begins.length, ends: ends.length, late: late.length, closed: Boolean(ended), during, after, cues: c, uid: begins[0]?.uid });
        } else {
          await sleep(p.next);
          res.push({ p, uidFrom: i0, tUp, t0 });
        }
        if (p.kind === "silent") await voice(speech);
        if (!p.next) await sleep(1200); // past the multi-press window: one press each
      }
      // the release-then-press pair: read both now
      for (const r of res) {
        if (r.uidFrom === undefined) continue;
        const evs = pev.slice(r.uidFrom);
        const begins = evs.filter((e) => e.type === "begin").slice(0, 2);
        r.pair = begins.map((b) => b.uid);
        r.begins = 1; r.ends = evs.filter((e) => ["end", "recording", "stale"].includes(e.type) && e.uid === begins[0]?.uid).length;
        r.late = 0; r.closed = true; r.uid = begins[0]?.uid; r.cues = await cues(r.t0 - 20);
      }
      for (const r of res) {
        const p = r.p;
        log("press " + p.n + " " + p.kind + " " + JSON.stringify({ loop: r.during?.listenLoop, tone: r.during?.tone, peak: r.after?.lastPeakDb, voiced: r.after?.lastSpeechMs, cues: r.cues }));
        check(r.closed, "press " + p.n + " (" + p.kind + "): no transmission open after the release (its begin and end: console checks)");
        if (["hold", "long", "reply"].includes(p.kind) && r.after) {
          check(r.after.lastPeakDb > -60 && r.after.lastSpeechMs > 300, "press " + p.n + ": recorded his voice (peak " + r.after.lastPeakDb + " dBFS, voiced " + r.after.lastSpeechMs + " ms)");
          check(r.during?.listenLoop === true && r.after.listenLoop === false, "press " + p.n + ": the listening tone during the hold, off after the release");
          check(r.cues.filter((x) => x === "ptt_listen").length === 1, "press " + p.n + ": one mic-open bloop (" + r.cues.join(",") + ")");
        }
        if (p.kind === "tap") check(!r.cues.includes("ptt_listen") && !r.cues.includes("listen_stop") && r.after?.listenLoop === false, "press " + p.n + " (quick tap): no mic-open or mic-closed bloop, no tone (" + r.cues.join(",") + ")");
        if (p.kind === "silent") check(r.after?.listenLoop === false && !r.cues.includes("action_cancelled"), "press " + p.n + " (silent hold): tone off after, no cancel sound (" + r.cues.join(",") + ")");
      }
      await sleep(9000); // the native sends (page suspended)
      const sAll = (await sends()).slice(s0);
      const sentUids = sAll.map((s) => s.id);
      log("sendids " + sentUids.join(" ")); // the runner matches them to each press's ptt-begin uid
      check(sAll.length === 7, "7 voiced holds, 7 messages (" + sAll.length + " sends; which press each: console checks)");
      check(new Set(sentUids).size === sentUids.length, "no message sent twice");
      check(!(await PTT.status()).transmitting, "after the ten presses no transmission is open");
      await PTT.simulate({ op: "deaf", seconds: 0 });
      document.dispatchEvent(new Event("visibilitychange"));
      await until(async () => (await PTT.pending()).items.filter((i) => i.state !== "stale").length === 0, 8000);

      // 2. The exact 1:44 AM failure: iOS keeps the input muted, the press is released around the
      // dead-mic check (1.5 s of zeros), at three timings. No transmission begins after a release.
      await voice(silence);
      for (const hold of [1450, 1650, 1850]) {
        await PTT.simulate({ op: "deaf", seconds: 30 });
        await PTT.simulate({ op: "ownEngine", seconds: 1 });
        await PTT.simulate({ op: "inputMuted", seconds: 8 });
        mark("dead " + hold);
        await down();
        await sleep(hold);
        await up();
        const opened = [];
        for (let i = 0; i < 12; i++) { await sleep(500); opened.push((await PTT.status()).transmitting ? 1 : 0); }
        log("dead-mic " + hold + " ms: transmitting each 0.5 s after the release " + opened.join(""));
        check(opened.slice(2).every((x) => x === 0), "dead mic, released at " + hold + " ms: nothing open from 1 s after the release to 6 s (no new transmission; begins: console checks)");
      }
      await PTT.simulate({ op: "inputMuted", seconds: 0 });
      await voice(speech);
      mark("dead next");
      {
        await down(); await sleep(2500); await up();
        await idle(); await sleep(800);
        const st = await PTT.status();
        check(st.lastPeakDb > -60 && st.lastSpeechMs > 300, "the next press works: his voice recorded (peak " + st.lastPeakDb + ", voiced " + st.lastSpeechMs + " ms)");
      }
      await PTT.simulate({ op: "ownEngine", seconds: 0 });
      await sleep(6000);

      // 3a. A transmission no press holds (the state the restart left at 1:44): it ends by itself
      // about 2 s after it is seen unheld, kept as "stale", never sent.
      await PTT.simulate({ op: "deaf", seconds: 60 });
      mark("orphan alone");
      const so = (await sends()).length;
      const staleBefore = new Set((await PTT.pending()).items.filter((i) => i.state === "stale").map((i) => i.uid));
      const newStale = async () => (await PTT.pending()).items.find((i) => i.state === "stale" && !staleBefore.has(i.uid));
      const tO = Date.now();
      check(await PTT.simulate({ op: "orphan" }).then((r) => r.ok), "injected: a button's transmission with no press");
      check(Boolean(await until(async () => (await PTT.status()).transmitting, 3000)), "it runs");
      const closed = await until(async () => !(await PTT.status()).transmitting, 8000);
      const tC = Date.now() - tO;
      check(Boolean(closed) && tC >= 2000 && tC <= 4500, "it ended on its own " + tC + " ms after it began (2 s unheld grace, checked each second)");
      const stIt = await until(newStale, 3000);
      check(stIt?.state === "stale" && /left open/.test(stIt?.staleWhy || ""), "kept as stale: " + JSON.stringify({ state: stIt?.state, why: stIt?.staleWhy, ms: stIt?.ms }));
      await sleep(4000);
      check((await sends()).length === so, "not sent");
      const leftOpenUid = stIt?.uid;

      // 3b. The same state and then a press within the grace: the press stops the orphan and gets
      // its own transmission (it does not wait behind it, the build 15 wedge).
      // Held 5 s: behind a transmission the session stays live, so no activation comes and the
      // capture starts at the 2.5 s full-duplex fallback (PTTPress.noActivationMs).
      mark("orphan press");
      staleBefore.add(stIt?.uid);
      const sb0 = (await sends()).length;
      await PTT.simulate({ op: "orphan" });
      await until(async () => (await PTT.status()).transmitting, 3000);
      await sleep(600);
      await down(); await sleep(5000); await up();
      await idle(); await sleep(800);
      const stb = await PTT.status();
      const orphan2 = (await until(newStale, 3000))?.uid;
      check(Boolean(orphan2), "the press ended the orphan, kept as stale");
      check(stb.lastPeakDb > -60 && stb.lastSpeechMs > 300 && !stb.transmitting, "that press recorded his voice; nothing open (peak " + stb.lastPeakDb + ", voiced " + stb.lastSpeechMs + " ms)");
      await sleep(5000);
      const sb = (await sends()).slice(sb0);
      check(sb.length === 1 && !sb.some((s) => s.id === orphan2), "the press was sent (" + sb.length + "), the orphan was not");
      if (orphan2) await PTT.done({ uid: orphan2, outcome: "handled" });

      // 3c. iOS does not answer the stop: asked again at 4 s, ended by the app at 8 s (his words
      // kept and sent). The next press began meanwhile, and iOS's late end of the old one does not
      // end it.
      mark("stuck");
      await PTT.simulate({ op: "ignoreStop", seconds: 2 });
      const sc0 = (await sends()).length;
      const tS0 = Date.now();
      await down(); await sleep(2000); await up();
      const tUp3 = Date.now();
      await sleep(3000);
      check((await PTT.status()).transmitting === true, "iOS did not end it: still open 3 s after the release");
      const freed = await until(async () => !(await PTT.status()).transmitting, 8000);
      const tFree = Date.now() - tUp3;
      check(Boolean(freed) && tFree >= 7000 && tFree <= 9500, "ended by the app " + tFree + " ms after the release (8 s rule)");
      await sleep(400);
      mark("stuck next");
      await down();
      await until(async () => (await PTT.status()).transmitting, 3000);
      await sleep(700);
      await PTT.simulate({ op: "lateEnd" }); // iOS's late didEndTransmitting for the old one
      await sleep(900);
      const still = (await PTT.status()).transmitting;
      await sleep(3600); // held 5 s in all: the capture starts at the 2.5 s fallback (see 3b)
      await up();
      await idle(); await sleep(800);
      const stc = await PTT.status();
      check(still === true, "iOS's late end of the old one did not end the new press");
      check(!stc.transmitting && stc.lastPeakDb > -60 && stc.lastSpeechMs > 300, "the new press recorded his voice, nothing open (peak " + stc.lastPeakDb + ", voiced " + stc.lastSpeechMs + " ms)");
      await sleep(6000);
      const sc3 = (await sends()).slice(sc0);
      check(sc3.length === 2, "both were sent, his words kept by the forced end (" + sc3.length + ")");
      log("stuck took " + (Date.now() - tS0) + " ms");

      // 5. The listening tone on both engines: only once the mic truly captures (iOS holding the
      // input 3 s), stops at the release and at a cancel.
      for (const eng of ["capture", "frames"]) {
        if (eng === "frames") {
          fv.voiceOn("selftest");
          const a0 = await until(async () => { const s = await window.Capacitor.Plugins.AgentAudio.status(); return s.capture && s.running ? s : null; }, 15000);
          check(Boolean(a0), "frames: VoiceCore capturing before the press");
        } else await PTT.simulate({ op: "ownEngine", seconds: 1 });
        await PTT.simulate({ op: "deaf", seconds: 30 });
        await PTT.simulate({ op: "inputMuted", seconds: 3 });
        mark("tone " + eng + " release");
        await down();
        await sleep(2400);
        const m1 = await PTT.status();
        await sleep(1600);
        const m2 = await PTT.status();
        await up();
        const m3 = await until(async () => { const s = await PTT.status(); return s.transmitting ? null : s; }, 4000);
        check(m1.listenLoop === false, eng + ": no tone while iOS holds the input (2.4 s, tone " + m1.tone + ")");
        check(m2.listenLoop === true && m2.tone === (eng === "frames" ? "engine" : "capture"), eng + ": the tone once the input is given (4 s, on " + m2.tone + ")");
        check(Boolean(m3) && m3.listenLoop === false && m3.tone === "none", eng + ": the release stops it");
        await sleep(2500);
        mark("tone " + eng + " cancel");
        await down();
        await sleep(2500);
        const c1 = await PTT.status();
        const acted = await B.dictation({ do: "cancel" });
        const c2 = await until(async () => { const s = await PTT.status(); return s.transmitting ? null : s; }, 4000);
        await up();
        check(c1.listenLoop === true && acted.acted === "ptt" && Boolean(c2) && c2.listenLoop === false, eng + ": a cancel stops the tone (" + c1.tone + " -> " + c2?.tone + ")");
        await sleep(2500);
        if (eng === "frames") await fv.voiceOff("selftest"); else await PTT.simulate({ op: "ownEngine", seconds: 0 });
        await sleep(1500);
      }
      await PTT.simulate({ op: "deaf", seconds: 0 });
      document.dispatchEvent(new Event("visibilitychange"));
      await until(async () => (await PTT.pending()).items.filter((i) => i.state !== "stale").length === 0, 8000);

      // 6. The tone's level from the bridge, no new build: lockListenGainDb reaches the app through
      // the page; the next press plays it louder by exactly that (same samples).
      // The real bridge broadcasts settings_changed; the mock does not, so the page's own pull (its
      // roster load runs settingsSync.sync()) stands in for it.
      const put = async (v) => { const r = await mock("api/settings", { scope: "global", values: { lockListenGainDb: v }, by: "selftest" }, "PUT"); await fv.loadSessions({ quiet: true }); return r; };
      const r6 = await put(18);
      log("settings put " + JSON.stringify(r6).slice(0, 160));
      const g6 = await until(async () => { const s = await PTT.status(); return s.toneGainDb === 18 ? s : null; }, 8000);
      check(Boolean(g6), "lockListenGainDb 18 set on the bridge reached the app (" + (await PTT.status()).toneGainDb + ")");
      await PTT.simulate({ op: "ownEngine", seconds: 1 });
      await PTT.simulate({ op: "deaf", seconds: 20 });
      mark("tone gain 18");
      await down(); await sleep(2500); await up();
      await idle();
      await put(99).catch(() => null); // refused: over 30
      await sleep(1500);
      check((await PTT.status()).toneGainDb === 18, "99 dB is refused by the bridge: still 18");
      await put(0);
      check(Boolean(await until(async () => (await PTT.status()).toneGainDb === 0, 6000)), "back to 0 (the in-app level)");
      mark("tone gain 0");
      await down(); await sleep(2500); await up();
      await idle();
      await PTT.simulate({ op: "ownEngine", seconds: 0 });
      await sleep(6000);
      await PTT.simulate({ op: "deaf", seconds: 0 });
      document.dispatchEvent(new Event("visibilitychange"));
      await until(async () => (await PTT.pending()).items.filter((i) => i.state !== "stale").length === 0, 8000);
      // Leave the first left-open recording (3a) for the relaunch check.
      check(Boolean(leftOpenUid) && (await PTT.pending()).items.some((i) => i.uid === leftOpenUid && i.state === "stale"), "the left-open recording is still kept for the relaunch");

      // 4 (first half). A press held while the app is killed: the runner kills it now.
      mark("kill");
      await PTT.simulate({ op: "deaf", seconds: 60 });
      await down();
      await until(async () => (await PTT.status()).transmitting, 3000);
      await sleep(3500);
      log("held uid " + ((await PTT.pending()).items.find((i) => i.state === "recording")?.uid || "none"));
      log((fails.length ? "FAIL " + fails.length : "PASS") + " (main)");
      log("KILLME");
      return;
    }

    if (PHASE === "relaunch") {
      // 4. After the kill: the recording left open is kept, shown with Put back and Delete, not sent.
      mark("relaunch");
      const so = (await sends()).length;
      const items = (await until(async () => { const it = (await PTT.pending()).items.filter((i) => i.state === "stale"); return it.length >= 2 ? it : null; }, 10000)) || (await PTT.pending()).items;
      log("pending at relaunch " + JSON.stringify(items.map((i) => ({ uid: i.uid.slice(0, 8), state: i.state, why: i.staleWhy, ms: i.ms }))));
      const killed = items.find((i) => i.state === "stale" && /stopped while it recorded/.test(i.staleWhy || ""));
      const open = items.find((i) => i.state === "stale" && /left open/.test(i.staleWhy || ""));
      check(Boolean(killed) && killed.ms > 1000, "the press cut by the kill is kept as stale (" + killed?.ms + " ms)");
      check(Boolean(open), "the one left open earlier is still kept");
      const notes = await until(() => { const n = [...document.querySelectorAll(".stale-recording")]; return n.length >= 2 ? n : null; }, 15000);
      const texts = (notes || []).map((n) => n.textContent);
      log("notes " + JSON.stringify(texts));
      check(Boolean(notes) && notes.every((n) => [...n.querySelectorAll("button")].map((b) => b.textContent).join("|") === "Put back|Delete"), "each is shown with Put back and Delete");
      check(texts.some((t) => /app closed while the mic was open/.test(t)) && texts.some((t) => /mic was left open/.test(t)), "the notes say why");
      await sleep(4000);
      check((await sends()).length === so, "nothing was sent at the relaunch");
      await mock("mock/stt", { text: "Words put back from the kept recording." });
      const field = document.getElementById("typeInput");
      if (field) field.value = "";
      const nKilled = notes.find((n) => /app closed/.test(n.textContent));
      nKilled.querySelectorAll("button")[0].click();
      const put = await until(() => /Words put back/.test(field?.value || ""), 10000);
      check(Boolean(put), "Put back: the words are in the text field (" + (field?.value || "").slice(0, 50) + ")");
      await sleep(1500);
      check((await sends()).length === so && !document.body.contains(nKilled), "Put back sent nothing; the note is gone");
      check(Boolean(await until(async () => !(await PTT.pending()).items.some((i) => i.uid === killed?.uid), 4000)), "and the app let it go");
      const nOpen = [...document.querySelectorAll(".stale-recording")].find((n) => /left open/.test(n.textContent));
      nOpen?.querySelectorAll("button")[1].click();
      check(Boolean(await until(async () => !(await PTT.pending()).items.some((i) => i.uid === open?.uid), 4000)) && !document.body.contains(nOpen), "Delete: gone");
      if (field) field.value = "";
      check((await sends()).length === so, "still nothing sent");
    }

    if (PHASE === "cap") {
      // 3d. Held past the 5 minute cap: the app ends it at 5 minutes (his words, sent).
      await PTT.simulate({ op: "deaf", seconds: 340 });
      await PTT.simulate({ op: "ownEngine", seconds: 1 });
      mark("cap");
      const t0 = Date.now();
      const c0 = (await sends()).length;
      await down();
      await until(async () => (await PTT.status()).transmitting, 3000);
      const ended = await until(async () => !(await PTT.status()).transmitting, 320000, 1000);
      const ms = Date.now() - t0;
      check(Boolean(ended) && ms >= 299000 && ms <= 303500, "held: the app ended it at the cap (" + ms + " ms)");
      await up();
      await sleep(15000);
      check((await sends()).length === c0 + 1, "held past the cap: his words were sent");
      check(!(await PTT.status()).transmitting, "nothing open");
    }
  } catch (e) {
    check(false, "error " + (e?.message || e));
  }
  log(fails.length ? "FAIL " + fails.length : "PASS");
})();
