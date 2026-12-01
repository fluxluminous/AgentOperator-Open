// Injected by ios/scripts/simtest-native-audio.sh --phonetts into the web client (mock mode)
// inside the iOS shell in the simulator. Proves speech made on the phone (NativeSpeaker.swift,
// web/phonetts.js) with the real Kokoro model (downloaded into the simulator app, 90 MB on disk):
//  A. the setting exists, default the Mac; the download runs with progress, then Ready
//  B. native: one sentence per voice kind (American, a second voice whose file is fetched,
//     British), twice each, and at speed 1.5 (a shorter clip); a blended voice is refused
//  C. the page: "On this phone", a reply of three sentences is made on the phone, played by
//     the native player (its frames advance), nothing asked of the bridge's /api/tts; time to
//     first audio; a blended voice goes to the bridge with one plain line
//  D. BgVoice: a turn awaited, the app away with the page frozen for the reply: the shell makes
//     the sentences on the phone and plays them; the bridge's /api/tts is not asked
//  F. the one speech owner (SpeechOwner.swift) with phone-made clips: one producer sounding at a
//     time, the page holds the floor, the Action button's speaker is refused the same reply (said
//     at most once), lock screen Pause / Play / Previous / Stop and the bar's Pause act on it
//  G. fallbacks while the phone is chosen, the same reply finished by the Mac in one voice:
//     G1 an engine error, G2 slower than the page's 12 s limit (the late phone clip never sounds)
//  D2. BgVoice with an engine error: the shell asks the bridge for those sentences
//  E. memory before, loaded, after unload
// Time to first sound: phone against the mock bridge, three fresh sentences each.
// Faults (G, D2) are set through AgentTTS.configure({selftestFault}), Debug builds only.
// Native speech-owner events are read from /mock/clientlog when the mock records them.
// Prints FVSELFTEST lines, BACKGROUND-NOW <s> for the runner, then PASS or FAIL.
// The simulator has no Neural Engine: times here are CPU times, not the phone's.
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
  const nlog = async () => { try { const r = await fetch("/mock/clientlog"); return r.ok ? await r.json() : null; } catch { return null; } };
  const flashes = [];
  const macLog = async () => (await (await fetch("/mock/tts-log")).json()).map((x) => ({ text: x.text, voice: x.voice }));
  const away = async (s) => {
    log(`BACKGROUND-NOW ${s}`);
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
    const T = window.Capacitor?.Plugins?.AgentTTS;
    const A = window.Capacitor?.Plugins?.AgentAudio;
    if (!T) return log("FAIL no AgentTTS plugin");
    log("fvNative.tts " + JSON.stringify(window.fvNative?.tts || null));
    await until(() => fv.state.sessions.length > 1, 10000);
    const first = fv.state.sessions.find((s) => s.attachable !== false);
    await fv.selectSession(first.session_id);
    await sleep(1500);
    const sid = fv.state.activeId;
    fv.state.quiet = false;
    fv.state.talkMuted = false;
    fv.queue.flush();
    const mode = (m) => { const s = document.getElementById("ttsMode"); s.value = m; s.dispatchEvent(new Event("change")); };
    const SO = window.Capacitor?.Plugins?.SpeechOwner;
    const NP = window.Capacitor?.Plugins?.NowPlaying;
    const fl = document.getElementById("statusFlash");
    if (fl) new MutationObserver(() => { if (!fl.hidden && fl.textContent) flashes.push(fl.textContent); }).observe(fl, { childList: true, characterData: true, subtree: true, attributes: true });
    // The floor sampled every 40 ms: how many producers sound at once, who holds it.
    const sampler = () => {
      const s = { n: 0, max: 0, holders: new Set(), multi: [], soundAfter: 0, endAt: 0, on: true };
      (async () => {
        while (s.on) {
          try {
            const st = await SO.status();
            s.n++;
            s.max = Math.max(s.max, st.sounding.length);
            if (st.holder) s.holders.add(st.holder);
            if (st.sounding.length > 1) s.multi.push(st.sounding.join("+"));
            if (s.endAt && st.sounding.length) s.soundAfter++;
          } catch {}
          await sleep(40);
        }
      })();
      return s;
    };
    // A reply as the bridge streams it (a bubble in the transcript, spoken as it comes), so the
    // bar's and the lock screen's Previous have a message to go back to.
    const streamTurn = (sents, turn) => {
      const on = (ev) => fv.state.stream?.onEvent?.(ev);
      on({ type: "turn_start", turn_id: turn });
      sents.forEach((text, index) => on({ type: "sentence", turn_id: turn, index, text }));
      on({ type: "turn_end", turn_id: turn, text: sents.join(" ") });
    };
    const speakAll = (sents, turn) => sents.forEach((t, k) => fv.speak(t, sid, { turn_id: turn, index: k, at: Date.now() }));
    const soundedOf = () => {
      const out = [];
      const h = setInterval(() => { const st = fv.queue.started; if (st && fv.queue.audible && out.at(-1) !== st.text) out.push(st.text); }, 30);
      out.stop = () => clearInterval(h);
      return out;
    };
    const grantsFor = async (turn) => {
      const L = await nlog();
      if (!L) return null;
      const g = L.filter((e) => e.ev === "speech-owner" && e.turn === turn);
      return { grants: g.filter((e) => e.act === "grant").map((e) => e.who), denies: g.filter((e) => e.act === "deny").map((e) => e.who) };
    };

    // ---- A ----
    const s0 = await T.status();
    log("status " + JSON.stringify(s0));
    const mem0 = s0.engine.footprintMB;
    check(Boolean(document.querySelector("#ttsSection #ttsMode")), "A: Settings has the Voice section");
    check(document.getElementById("ttsMode").value === "mac", "A: default is On the Mac");
    let lastPct = -1;
    T.addListener("engine", (e) => {
      const pct = Math.round((e.progress || 0) * 10) * 10;
      if (e.state !== "downloading" || pct !== lastPct) log("engine " + JSON.stringify(e));
      lastPct = pct;
    });
    const t0 = Date.now();
    mode("phone"); // the user's choice: downloads if needed
    const st = await until(async () => { const e = (await T.status()).engine; return ["ready", "failed", "unsupported"].includes(e.state) ? e : null; }, 20 * 60 * 1000, 1000);
    log(`engine ${st?.state} after ${Math.round((Date.now() - t0) / 1000)} s ${JSON.stringify(st)}`);
    check(st?.state === "ready", "A: downloaded and loaded: ready");
    if (st?.state !== "ready") return log("FAIL engine not ready: " + (st?.error || st?.state));
    check(/^Ready/.test(document.getElementById("ttsState").textContent), `A: Settings says "${document.getElementById("ttsState").textContent}"`);
    const mem1 = (await T.status()).engine.footprintMB;
    log(`memory: before ${mem0} MB, loaded ${mem1} MB, disk ${st.sizeMB} MB`);

    // ---- B: native, per voice kind ----
    const S = "The build finished and all twelve checks passed on the first run.";
    const head = (b64) => atob(b64.slice(0, 16)).slice(0, 4);
    const runs = {};
    for (const [voice, speed] of [["af_heart", 1], ["am_liam", 1], ["bm_daniel", 1], ["af_heart", 1.5]]) {
      const k = `${voice}@${speed}`;
      runs[k] = [];
      for (let i = 0; i < 2; i++) {
        const p0 = performance.now();
        try {
          const r = await T.synthesize({ text: S, voice, speed });
          runs[k].push({ ms: r.ms, rtt: Math.round(performance.now() - p0), sec: r.sec, kb: Math.round(r.wav.length * 0.75 / 1024), riff: head(r.wav) === "RIFF" });
        } catch (e) {
          runs[k].push({ error: (e?.code || "") + " " + (e?.message || e) });
        }
      }
      log(`native ${k}: ${JSON.stringify(runs[k])}`);
      check(runs[k].every((r) => r.riff && r.sec > 1.5 && r.sec < 12), `B: ${k}: a WAV of plausible length, twice`);
    }
    const ratio = runs["af_heart@1.5"][0].sec / runs["af_heart@1"][0].sec;
    check(ratio > 0.5 && ratio < 0.85, `B: speed 1.5 is part of the synthesis (clip ${ratio.toFixed(2)} of the length at 1)`);
    let refused = "";
    try { await T.synthesize({ text: S, voice: "mix:af_heart=0.6,am_michael=0.4", speed: 1 }); } catch (e) { refused = e?.code || String(e); }
    check(refused === "EVOICE", `B: a blended voice is refused by the phone (${refused})`);

    // ---- B2: the Mac's phonemes (80ec6b9, fifteenth build b): spoken from them when given and
    // usable; absent, malformed, over the limit or failing: the phone's own step, never silent.
    const peakOf = (b64) => { const s = atob(b64); let p = 0; for (let i = 44; i + 1 < s.length; i += 2) { let v = s.charCodeAt(i) | (s.charCodeAt(i + 1) << 8); if (v > 32767) v -= 65536; p = Math.max(p, Math.abs(v)); } return p / 32768; };
    const PH = ["ðə bˈɪld fˈɪnəʃt ænd ˈɔl twˈɛlv ʧˈɛks pˈæst ˌɔn ðə fˈɜɹst ɹˈʌn."]; // g2p_worker.py for S
    check(window.fvNative?.tts?.phonemes === true, "B2: the shell says it speaks phonemes (fvNative.tts.phonemes)");
    const ph = async (label, args) => {
      try {
        const r = await T.synthesize({ text: S, voice: "af_heart", speed: 1, ...args });
        const o = { g2p: r.g2p, sec: r.sec, peak: Math.round(peakOf(r.wav) * 1000) / 1000, riff: head(r.wav) === "RIFF" };
        log(`phonemes ${label}: ${JSON.stringify(o)}`);
        return o;
      } catch (e) { log(`phonemes ${label}: error ${e?.code} ${e?.message}`); return { error: String(e?.code || e) }; }
    };
    const loud = (o) => o.riff && o.sec > 1.5 && o.sec < 12 && o.peak > 0.05;
    const pMac = await ph("given", { ph: PH });
    check(pMac.g2p === "mac" && loud(pMac), `B2: with the Mac's phonemes it speaks from them (${JSON.stringify(pMac)})`);
    const pNone = await ph("absent", {});
    check(pNone.g2p === "phone" && loud(pNone), `B2: no phonemes: the phone's own step, as before (${JSON.stringify(pNone)})`);
    check(Math.abs(pMac.sec - pNone.sec) / pNone.sec < 0.35, `B2: about the same length either way (${pMac.sec} s vs ${pNone.sec} s)`);
    for (const [label, bad] of [["not a list", "ðə bˈɪld"], ["empty", []], ["an empty pass", [""]], ["numbers", [1, 2]], ["over 510", ["ə".repeat(600)]], ["9 passes", Array(9).fill("ðə")]]) {
      const o = await ph(label, { ph: bad });
      check(o.g2p === "phone" && loud(o), `B2: ${label}: the phone's own step, not silent (${JSON.stringify(o)})`);
    }
    const junk = await ph("unknown symbols", { ph: ["☃☃☃ ### qqq ☃"] });
    check(!junk.error && loud(junk), `B2: symbols outside the model's set: never silent (${JSON.stringify(junk)})`);
    const lead = await ph("with a preface", { text: "From earlier: " + S, ph: PH, lead: "From earlier:" });
    check(lead.g2p === "mac" && loud(lead) && lead.sec > pMac.sec, `B2: a preface the phone reads, then the Mac's phonemes (${JSON.stringify(lead)})`);
    window.Capacitor.Plugins.BgVoice?.sentence?.({ type: "sentence", turn: "selftest-ph", index: 0, text: "All twelve checks passed again.", ph: ["ˈɔl twˈɛlv ʧˈɛks pˈæst əɡˈɛn."] });
    await sleep(300);
    const kept = await ph("kept by text", { text: "All twelve checks passed again." });
    check(kept.g2p === "mac" && kept.riff && kept.sec > 0.8, `B2: phonemes kept from a sentence event speak that text later (${JSON.stringify(kept)})`);

    // ---- C: through the page and the native player ----
    fv.state.voiceBy[sid] = { voice: "af_heart", speed: 1 };
    const players = [];
    A.addListener("player", (e) => players.push({ ...e, at: performance.now(), vis: document.visibilityState }));
    const RUN = Date.now(); // turn ids unique per run: the page never says a turn twice, even across launches
    const C = ["Here is the first sentence made on the phone.", "The second one follows without the Mac.", "And the third one ends the reply."];
    const sounded = [];
    const probe = setInterval(() => { const s = fv.queue.started; if (s && fv.queue.audible && sounded.at(-1) !== s.text) sounded.push(s.text); }, 30);
    const before = (await macLog()).length;
    const c0 = performance.now();
    C.forEach((t, k) => fv.speak(t, sid, { turn_id: "tts-C-" + RUN, index: k, at: Date.now() }));
    await until(() => fv.queue.audible, 30000, 20);
    const firstMs = Math.round(performance.now() - c0);
    await until(() => !fv.queue.isActive, 60000);
    clearInterval(probe);
    const tl = clogs("tts-local").filter((e) => e.where === "phone");
    log(`page: first audio ${firstMs} ms after the text; tts-local ${JSON.stringify(tl.slice(-3))}; tts-first-audio ${JSON.stringify(clogs("tts-first-audio").slice(-1))}`);
    check(JSON.stringify(sounded) === JSON.stringify(C), `C: all three sounded in order (${sounded.length})`);
    check(tl.length >= 3, "C: tts-local logged per sentence, from the phone");
    const rendered = players.filter((e) => e.type === "rendering").map((e) => e.frames);
    check(rendered.length > 3 && rendered.at(-1) !== rendered[0], `C: the native player rendered them (${rendered.length} heartbeats)`);
    const macC = (await macLog()).slice(before);
    check(!macC.some((x) => C.includes(x.text)), `C: the bridge's /api/tts was not asked (${macC.length} other requests)`);
    // Time to first sound, three fresh sentences each way (nothing cached): phone, then the mock bridge.
    const ttfs = async (where) => {
      const out = [];
      for (let i = 0; i < 3; i++) {
        const t0 = performance.now();
        fv.speak(`Fresh sentence number ${i + 1} for timing, made ${where === "phone" ? "on the phone" : "by the bridge"} ${Date.now() % 100000}.`, sid, { turn_id: `ttfs-${where}-${i}-${Date.now()}`, index: 0, at: Date.now() });
        await until(() => fv.queue.audible, 30000, 10);
        out.push(Math.round(performance.now() - t0));
        await until(() => !fv.queue.isActive, 30000);
        await sleep(400);
      }
      return out;
    };
    const ttPhone = await ttfs("phone");
    mode("mac");
    await sleep(300);
    const ttMac = await ttfs("mac");
    const med = (a) => [...a].sort((x, y) => x - y)[1];
    log(`TTFS text to first sound, ms: phone ${JSON.stringify(ttPhone)} (median ${med(ttPhone)}), mock bridge ${JSON.stringify(ttMac)} (median ${med(ttMac)}; the mock answers with a tone after 150 ms, not the real Mac's Kokoro)`);
    mode("phone");
    await until(async () => (await T.status()).engine.state === "ready", 60000, 500);
    // A blended voice.
    fv.state.voiceBy[sid] = { voice: "mix:af_heart=0.6,am_michael=0.4", speed: 1 };
    fv.speak("A blended voice still comes from the Mac.", sid, { turn_id: "tts-C3-" + RUN, index: 0, at: Date.now() });
    const said = await until(() => /Blended voices still come from the Mac/.test(document.getElementById("statusFlash")?.textContent || ""), 5000);
    await until(() => !fv.queue.isActive, 30000);
    check(Boolean(said), "C: blended voice: one plain line");
    check((await macLog()).some((x) => x.text === "A blended voice still comes from the Mac." && String(x.voice).startsWith("mix:")), "C: blended voice: made by the bridge");
    fv.state.voiceBy[sid] = { voice: "af_heart", speed: 1 };

    // ---- F: the one speech owner, phone-made clips ----
    if (!SO?.status || !NP?.simulate) check(false, "F: the shell has SpeechOwner and NowPlaying");
    else {
      const LONG = "This reply sentence is made on the phone and is long enough to pause in the middle of it.";
      const TF = "ttsF-" + Date.now();
      const FS = [LONG, "The second sentence of this reply is also made on the phone, then it ends.", "A third one follows."];
      const before = (await macLog()).length;
      const smp = sampler();
      const snd = soundedOf();
      streamTurn(FS, TF);
      check(Boolean(await until(() => fv.queue.audible, 30000, 20)), "F: the phone-made reply sounds (streamed as the bridge sends it)");
      await sleep(800);
      let st = await SO.status();
      check(st.holder === "page" && st.sounding.length === 1 && st.sounding[0] === "page", `F: the page holds the floor, one producer sounding (${JSON.stringify(st)})`);
      let r = await SO.simulate({ who: "action", kind: "reply", sid, turn: TF });
      check(r.answer === "deny", `F: the Action button's speaker asks for the same reply: refused, said once (${JSON.stringify(r)})`);
      // lock screen Pause
      const pid = fv.queue.audio?._id;
      const item = fv.queue.playing?.text;
      r = await NP.simulate({ cmd: "pause" });
      await sleep(200);
      const A1 = window.Capacitor.Plugins.AgentAudio;
      const p1 = await A1.position({ id: pid });
      await sleep(1500);
      const p2 = await A1.position({ id: pid });
      st = await SO.status();
      check(r.result === "success" && fv.queue.paused && !p1.playing && Math.abs(p2.time - p1.time) < 0.01 && st.sounding.length === 0 && st.holder === "page" && st.paused,
        `F: lock screen Pause: silent, the paused reply keeps the floor (${JSON.stringify({ r: r.result, paused: fv.queue.paused, pos: [p1.time, p2.time], st })})`);
      r = await SO.simulate({ who: "bgvoice", kind: "reply", sid, turn: TF + "-other" });
      check(r.answer === "wait", `F: paused: another reply waits, nothing else starts (${JSON.stringify(r)})`);
      r = await NP.simulate({ cmd: "play" });
      await sleep(1000);
      const p3 = await A1.position({ id: pid });
      check(!fv.queue.paused && fv.queue.playing?.text === item && p3.playing && p3.time > p2.time, `F: lock screen Play: the same sentence goes on (${p2.time?.toFixed(2)} -> ${p3.time?.toFixed(2)})`);
      // the bar's Pause and Play
      document.querySelector("#transport .tp-play")?.click();
      await sleep(800);
      const barPaused = fv.queue.paused && !fv.queue.audible;
      document.querySelector("#transport .tp-play")?.click();
      await sleep(800);
      check(barPaused && !fv.queue.paused && fv.queue.audible, `F: the bar's Pause and Play act on it (paused ${barPaused}, playing again ${fv.queue.audible})`);
      // lock screen Previous: back to the start of this reply, one voice
      await sleep(3200);
      r = await NP.simulate({ cmd: "previous" });
      await until(() => fv.queue.audible && String(fv.queue.playing?.text || "").startsWith(FS[0].slice(0, 30)), 6000, 20); // the restarted clip is made again (or comes from the clip cache)
      check(fv.queue.audible && String(fv.queue.playing?.text || "").startsWith(FS[0].slice(0, 30)), `F: lock screen Previous: this reply from its start (${r.result}, ${String(fv.queue.playing?.text || "").slice(0, 30)})`);
      await sleep(1200);
      r = await NP.simulate({ cmd: "stop" });
      await sleep(600);
      check(!fv.queue.isActive, `F: lock screen Stop ends it (${r.result})`);
      smp.endAt = Date.now();
      await sleep(1500);
      st = await SO.status();
      smp.on = false;
      snd.stop();
      check(st.sounding.length === 0 && st.holder === "", `F: after Stop: silent, the floor is free (${JSON.stringify(st)})`);
      check(smp.max <= 1 && smp.multi.length === 0 && [...smp.holders].every((h) => h === "page"), `F: sampled ${smp.n} times: never more than one producer sounding (max ${smp.max}), holders ${JSON.stringify([...smp.holders])}`);
      check(smp.soundAfter === 0, `F: nothing sounded after Stop (${smp.soundAfter} samples)`);
      const macF = (await macLog()).slice(before);
      check(!macF.some((x) => FS.includes(x.text)), `F: all made on the phone (bridge asked ${macF.length} times)`);
      const g = await grantsFor(TF);
      if (g) check(g.grants.filter((w) => w !== "page").length === 0 && g.grants.length >= 1 && g.denies.includes("action"), `F: native floor log for this reply: grants ${JSON.stringify(g.grants)}, denies ${JSON.stringify(g.denies)}`);
      else log("F: /mock/clientlog not recorded by this mock: native grant count skipped");
    }

    // ---- G: fallbacks, the same reply finished by the Mac in one voice ----
    const fallback = async (tag, fault, sents, waitMs) => {
      await T.configure({ selftestFault: fault });
      const TG = `tts${tag}-` + Date.now();
      const before = (await macLog()).length;
      const f0 = flashes.length;
      const smp = sampler();
      const snd = soundedOf();
      const t0 = performance.now();
      speakAll(sents, TG);
      await until(() => fv.queue.audible, waitMs, 20);
      const first = Math.round(performance.now() - t0);
      await until(() => !fv.queue.isActive, 60000);
      smp.endAt = Date.now();
      await sleep(fault === "slow" ? 6000 : 1500); // the slow phone clip lands about 15 s in: it must not sound
      smp.on = false;
      snd.stop();
      await T.configure({ selftestFault: "" });
      const mac = (await macLog()).slice(before);
      const fails = clogs("tts-local-failed").slice(-sents.length);
      log(`${tag}: first sound ${first} ms; sounded ${JSON.stringify(snd)}; flashes ${JSON.stringify(flashes.slice(f0))}; tts-local-failed ${JSON.stringify(fails.map((e) => e.code || e.err))}`);
      check(JSON.stringify(snd) === JSON.stringify(sents), `${tag}: every sentence sounded once, in order (${snd.length} of ${sents.length})`);
      check(sents.every((t) => mac.filter((x) => x.text === t).length === 1), `${tag}: the Mac made each one once (${mac.length} bridge requests)`);
      check(smp.max <= 1 && smp.multi.length === 0, `${tag}: one voice: never two producers (max ${smp.max}, ${smp.n} samples)`);
      check(smp.soundAfter === 0, `${tag}: nothing sounded after the reply ended (${smp.soundAfter} samples)`);
      return { first, flashes: flashes.slice(f0) };
    };
    const g1 = await fallback("G1", "error", ["The phone engine fails on this sentence.", "And on this one, so the Mac says both."], 20000);
    check(g1.flashes.some((t) => /isn't working\. Using the Mac/.test(t)), `G1: one plain line (${JSON.stringify(g1.flashes)})`);
    const g2 = await fallback("G2", "slow", ["The phone is too slow for this sentence, so the Mac says it."], 25000);
    check(g2.first >= 11500 && g2.first < 16000, `G2: the Mac took over at the 12 s limit (${g2.first} ms)`);
    await sleep(4000); // the slow synthesis finishes in the shell
    await until(async () => (await T.status()).engine.state === "ready", 30000, 500);

    // ---- D: BgVoice with the page frozen ----
    if (!fv.bgLink) check(false, "D: the page has the shell's background voice");
    else {
      const bgv = [];
      A.addListener("player", (e) => { if (String(e.id || "").startsWith("bgv-")) bgv.push({ ...e, at: Date.now(), vis: document.visibilityState }); });
      await A.conversation({ live: true, why: "selftest" });
      await sleep(300);
      fv.bgLink.forward = () => {}; // frozen as far as the reply goes: only the shell's stream has it
      fv.startThinking();
      fv.state.awaitingReply = true;
      const TURN = "bgtts-" + Date.now();
      const D = ["This reply was made on the phone in the background.", "The bridge only sent its text."];
      const beforeD = (await macLog()).length;
      await fetch("/mock/turn", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sid, turn_id: TURN, sentences: D, delay_ms: 9000, gap_ms: 300 }) });
      setTimeout(() => {
        const on = (ev) => fv.state.stream?.onEvent?.(ev);
        on({ type: "turn_start", turn_id: TURN });
        D.forEach((text, index) => on({ type: "sentence", turn_id: TURN, index, text }));
        on({ type: "turn_end", turn_id: TURN, text: D.join(" ") });
      }, 9000 + 300 * 4);
      await sleep(1200);
      const h0 = Date.now();
      await away(40);
      const speech = bgv.filter((e) => e.id === "bgv-speech");
      const ends = speech.filter((e) => e.type === "ended" && e.vis === "hidden");
      const firstAt = speech.find((e) => e.type === "started" || e.type === "rendering")?.at;
      check(ends.length === 2, `D: the shell played the reply while away (${ends.length} sentences, first audio ${firstAt ? Math.round((firstAt - h0) / 100) / 10 : "?"} s after the hide; the text came at 9 s)`);
      const macD = (await macLog()).slice(beforeD);
      check(!macD.some((x) => D.includes(x.text)), `D: made on the phone: the bridge's /api/tts was not asked for them (${JSON.stringify(macD)})`);
      const ret = clogs("bg-return").at(-1) || {};
      check(ret.spoken === 2, `D: back: the shell spoke 2 (bg-return ${JSON.stringify(ret)})`);
      fv.stopThinking("test");
      fv.state.awaitingReply = false;
    }

    // ---- D2: BgVoice, the phone engine fails: the shell asks the bridge, one voice ----
    if (fv.bgLink && SO?.status) {
      await T.configure({ selftestFault: "error" });
      const bgv2 = [];
      A.addListener("player", (e) => { if (String(e.id || "").startsWith("bgv-")) bgv2.push({ ...e, at: Date.now(), vis: document.visibilityState }); });
      await A.conversation({ live: true, why: "selftest" });
      await sleep(300);
      fv.bgLink.forward = () => {};
      fv.startThinking();
      fv.state.awaitingReply = true;
      const TURN2 = "bgtts2-" + Date.now();
      const D2 = ["The phone engine failed in the background.", "So the bridge made these two sentences."];
      const beforeD2 = (await macLog()).length;
      await fetch("/mock/turn", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sid, turn_id: TURN2, sentences: D2, delay_ms: 6000, gap_ms: 300 }) });
      setTimeout(() => {
        const on = (ev) => fv.state.stream?.onEvent?.(ev);
        on({ type: "turn_start", turn_id: TURN2 });
        D2.forEach((text, index) => on({ type: "sentence", turn_id: TURN2, index, text }));
        on({ type: "turn_end", turn_id: TURN2, text: D2.join(" ") });
      }, 6000 + 300 * 4);
      const smp = sampler();
      await sleep(1200);
      await away(30);
      smp.on = false;
      await T.configure({ selftestFault: "" });
      const ends = bgv2.filter((e) => e.id === "bgv-speech" && e.type === "ended" && e.vis === "hidden");
      const macD2 = (await macLog()).slice(beforeD2);
      check(ends.length === 2, `D2: the shell still spoke the reply while away (${ends.length} sentences)`);
      check(D2.every((t) => macD2.filter((x) => x.text === t).length === 1), `D2: the bridge made each sentence once (${JSON.stringify(macD2.map((x) => x.text.slice(0, 20)))})`);
      check(smp.max <= 1 && smp.multi.length === 0, `D2: one voice (max ${smp.max} producers, ${smp.n} samples, holders ${JSON.stringify([...smp.holders])})`);
      const ret = clogs("bg-return").at(-1) || {};
      check(ret.spoken === 2, `D2: back: the shell spoke 2, the page says none again (bg-return ${JSON.stringify(ret)})`);
      fv.stopThinking("test");
      fv.state.awaitingReply = false;
    }

    // ---- E ----
    const mem2 = (await T.status()).engine.footprintMB;
    await T.unload({ why: "selftest" });
    await sleep(1500);
    const s3 = await T.status();
    log(`memory: before ${mem0} MB, loaded ${mem1} MB, after use ${mem2} MB, unloaded ${s3.engine.footprintMB} MB (state ${s3.engine.state})`);
    check(s3.engine.state === "downloaded", "E: unload leaves it on disk, not in memory");
    mode("mac");
    log(fails.length ? `FAIL ${fails.length}: ${fails.join("; ")}` : "PASS");
  } catch (err) {
    log("FAIL exception " + (err?.stack || err));
  }
})();
