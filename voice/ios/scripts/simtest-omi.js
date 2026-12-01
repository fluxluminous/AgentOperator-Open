// Injected by ios/scripts/simtest-omi.sh (2026-11-21): the Omi pendant as talk button and
// microphone, in the simulator with the scripted radio plus a fake Omi (FV_BLE_FAKE=omi), the
// simulated Push to Talk channel (FV_PTT_SIM=1) and the mock bridge. The pendant's audio is a
// spoken sentence, Opus-encoded at the firmware's settings by scripts/omi/make-omi-frames.c and
// streamed here as its notifications (3-byte header, one frame each, every 20 ms).
//   A  Use as my button: the Omi profile, its button and audio subscribed, the Settings row (talk mic)
//   B  its audio arrives: NativeAudio takes the pendant as the talk mic
//   C  in the app, our firmware's down and up: the page records from the pendant (its frames, not
//      the phone's as well), the pendant buzzes once, the message is sent
//   D  away (the page frozen): a press records the pendant from 0.5 s before the down, sent once
//   E  talk mic "Headset or phone": the pendant's audio is not used (a silent phone mic: nothing sent)
//   F  stock firmware (a reconnect): a single tap is one press to the page
//   G  the stream stops: the phone's mic again at once
// Output: FVSELFTEST lines, marks for the runner's console checks, then PASS or FAIL.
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
  const OMI = "00000000-0000-0000-0000-0000000B0774";
  const OB = "23BA7925-0000-1000-7450-346EAC492E92";
  const OA = "19B10001-E8F2-537E-4F6C-D104768A1214";
  const HAPTIC = "CAB1AB96-2EA5-4F4D-BB56-874B72CFC984";
  const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  const ev = (code, seq) => hex([code, 0, 0, 0, seq & 255, (seq >> 8) & 255, (seq >> 16) & 255, (seq >>> 24) & 255]);
  let seq = 0;
  let streaming = false;
  let sent = 0;
  try {
    const B = await until(() => window.__fvBooted && window.__fv && window.Capacitor?.Plugins?.ButtonLink, 30000);
    check(Boolean(B), "page booted with the ButtonLink plugin");
    if (!B) throw new Error("no plugin");
    const P = window.Capacitor.Plugins;
    const BL = P.ButtonLink, PTT = P.PushToTalk, AA = P.AgentAudio, LAB = P.BLELab, AB = P.ActionButton;
    const fv = window.__fv;
    const sends = async () => (await mock("mock/sends")) || [];
    const nsends = async () => (await sends()).length;
    const haptics = async () => ((await BL.simulate({ op: "writes", id: OMI })).writes || []).filter((w) => w.char === HAPTIC);
    const press = (code) => BL.simulate({ op: "send", id: OMI, char: OB, hex: ev(code, ++seq) });

    // The pendant's frames (u16 length + bytes each), as notifications every 20 ms, looped.
    const raw = Uint8Array.from(atob(window.FV_OMI_B64 || ""), (c) => c.charCodeAt(0));
    const frames = [];
    for (let i = 0; i + 2 <= raw.length; ) { const n = raw[i] | (raw[i + 1] << 8); frames.push(raw.subarray(i + 2, i + 2 + n)); i += 2 + n; }
    check(frames.length > 50, "the spoken sentence as " + frames.length + " Opus frames");
    let pid = 0;
    const stream = async () => {
      streaming = true;
      const t0 = Date.now();
      let k = 0;
      while (streaming) {
        while (k <= (Date.now() - t0) / 20 && streaming) {
          const f = frames[k % frames.length];
          const p = new Uint8Array(3 + f.length);
          p[0] = pid & 255; p[1] = (pid >> 8) & 255; p[2] = 0; p.set(f, 3);
          pid = (pid + 1) & 0xffff;
          k++;
          const r = await BL.simulate({ op: "send", id: OMI, char: OA, hex: hex(p) });
          if (r.ok) sent++;
        }
        await sleep(10);
      }
    };

    await mock("mock/delivery", { mode: "lifecycle", reset: true, deliver_ms: 300 });
    await until(() => fv.state.sessions?.length, 10000);
    const s1 = fv.state.sessions.filter((s) => s.attachable !== false)[0];
    if (fv.state.activeId !== s1.session_id) await fv.selectSession(s1.session_id);

    // A. Use as my button
    mark("A use");
    const sc = await LAB.run({ op: "scan", args: { seconds: 1.5 }, agent: "The owner", source: "owner" });
    check(sc.ok, "lab scan");
    // The lab's scan can finish before the link hears it: Find my button as well, until suggested.
    const sug = await until(async () => { await BL.find?.().catch(() => {}); return (await BL.status()).suggested.find((x) => x.id === OMI); }, 15000, 1000);
    check(sug?.profile === "Omi pendant", "suggested by its product name: " + JSON.stringify(sug || null));
    check((await BL.use({ id: OMI, name: "" })).ok === true, "Use as my button: allowed");
    const conn = await until(async () => { const d = (await BL.status()).devices.find((x) => x.id === OMI); return d?.connected && d.subscribed.includes(OB) && d.subscribed.includes(OA) ? d : null; }, 15000);
    check(Boolean(conn) && conn.profile === "Omi pendant" && conn.subscribed.length === 2, "connected, its button and its audio subscribed, nothing else: " + JSON.stringify(conn?.subscribed || []));
    check(conn?.pendant?.firmware === "unknown" && conn?.talkMic === "pendant", "pendant row: firmware not known yet, talk mic Pendant by default");
    await fv.buttonLab?.refresh?.();
    const row = await until(() => { const b = document.getElementById("btnLab"); return b && /Talk mic/.test(b.textContent) ? b : null; }, 4000);
    check(Boolean(row) && /Press it once to see what its firmware can do/.test(row.textContent), "Settings, Connect a button: the pendant's line and its talk mic: " + (row?.textContent || "").slice(0, 200));

    // B. Its audio arrives
    mark("B audio");
    const sess0 = await AA.status();
    stream();
    const live = await until(async () => { const s = await AA.status(); return s.pendant ? s : null; }, 8000);
    check(Boolean(live) && live.pendantWanted === true, "the pendant is the talk mic and its audio is live (" + JSON.stringify(live && { pendant: live.pendant, frames: live.pendantFrames }) + ")");
    const f1 = (await AA.status()).pendantFrames;
    await sleep(2000);
    const f2 = (await AA.status()).pendantFrames;
    check(f2 - f1 >= 40 && f2 - f1 <= 80, "about 31 frames of 512 samples a second decoded (" + (f2 - f1) + " in 2 s; " + sent + " notifications sent)");

    // C. In the app: our firmware's hold
    mark("C in app");
    let n0 = await nsends();
    const stt0 = ((await mock("mock/stt-log")) || []).length;
    const h0 = (await haptics()).length;
    await press(6);
    await until(async () => (await AA.status()).capture, 4000);
    const c0 = (await AA.status()).frames;
    await sleep(2000);
    const c1 = await AA.status();
    await sleep(500);
    await press(7);
    check(c1.capture === true && c1.pendant === true, "the page records with the pendant as its mic");
    check(c1.frames - c0 >= 45 && c1.frames - c0 <= 80, "the page got one stream of frames, not the phone's as well (" + (c1.frames - c0) + " frames in 2 s, 62 expected)");
    const hz = await until(async () => { const h = await haptics(); return h.length > h0 ? h : null; }, 3000);
    check(Boolean(hz) && hz.length === h0 + 1 && hz.at(-1).hex === "01", "the pendant buzzed once as listening began (" + JSON.stringify((hz || []).slice(h0)) + ")");
    const sttC = await until(async () => { const l = ((await mock("mock/stt-log")) || []).slice(stt0); return l.some((x) => x.kind === "audio" && !x.purpose) ? l : null; }, 15000);
    check(Boolean(sttC), "the page's recording of the pendant went to transcription (" + JSON.stringify(sttC) + ")");
    const sentC = await until(async () => ((await nsends()) > n0 ? await sends() : null), 15000);
    log("C: stt calls " + JSON.stringify(((await mock("mock/stt-log")) || []).slice(stt0)) + " drafts " + JSON.stringify(fv.state.drafts ? Object.keys(fv.state.drafts).length : null) + " composer " + JSON.stringify((document.querySelector("textarea")?.value || "").slice(0, 80)));
    // Whether the page then sends is its own rules (simtest-oneaudio says the same of its in-app talk); logged.
    log("C: in the app the page " + (sentC ? "sent it (" + sentC.slice(n0).map((x) => x.text).join(" | ") + ")" : "did not send it within 15 s"));
    const rowC = (await BL.status()).devices.find((x) => x.id === OMI);
    check(rowC?.pendant?.firmware === "custom" && rowC?.pendant?.holds === true && rowC?.micLive === true, "our firmware recognised, the mic live: " + JSON.stringify({ p: rowC?.pendant, micLive: rowC?.micLive }));

    // D. Away: the page frozen
    await sleep(2500);
    mark("D away");
    await PTT.simulate({ op: "deaf", seconds: 400 });
    n0 = await nsends();
    await press(6);
    const tDown = Date.now();
    await sleep(2800);
    await press(7);
    const held = Date.now() - tDown;
    const sentD = await until(async () => ((await nsends()) > n0 ? await sends() : null), 15000);
    check(Boolean(sentD) && sentD.length === n0 + 1, "away: sent once (" + (sentD ? sentD.slice(n0).map((x) => x.text).join(" | ") : "none") + ")");
    const item = (await PTT.pending()).items.filter((i) => i.state === "sent").at(-1);
    check(Boolean(item) && item.ms >= held + 200 && item.ms <= held + 1500, "away: the recording starts about 0.5 s before the down (the pre-roll): " + (item?.ms ?? "?") + " ms for a " + held + " ms hold");

    const sess1 = await AA.status();
    check(sess1.sessionChanges === sess0.sessionChanges && sess1.engineRebuilds === sess0.engineRebuilds && sess1.configUnexpected === 0,
          "no audio session change or engine rebuild for the pendant (changes " + sess0.sessionChanges + " -> " + sess1.sessionChanges + ", rebuilds " + sess0.engineRebuilds + " -> " + sess1.engineRebuilds + ")");

    // E. Talk mic Headset or phone: the pendant's audio is not used
    await sleep(2500);
    mark("E headset");
    const r = await BL.setTalkMic({ mic: "headset" });
    check(r.ok === true && r.mic === "headset", "talk mic set to Headset or phone");
    await AB.simulate({ pcm: btoa("\0".repeat(16000 * 2 * 6)) }); // the phone's mic: silence
    const off = await until(async () => { const s = await AA.status(); return !s.pendant && !s.pendantWanted ? s : null; }, 3000);
    check(Boolean(off), "the pendant is not the talk mic now (its stream still runs)");
    n0 = await nsends();
    await press(6);
    await sleep(2500);
    await press(7);
    await sleep(6000);
    check((await nsends()) === n0, "a press with the silent phone mic sends nothing (the pendant's words were not used)");
    await AB.simulate({ pcm: "" });
    await BL.setTalkMic({ mic: "pendant" });
    check(Boolean(await until(async () => (await AA.status()).pendant, 3000)), "back to Pendant: live again");
    await PTT.simulate({ op: "deaf", seconds: 0 });

    // F. Stock firmware: a reconnect gives a fresh decoder; a single tap is one press
    mark("F stock");
    await BL.simulate({ op: "vanish", id: OMI });
    await sleep(500);
    await BL.simulate({ op: "reappear", id: OMI });
    await until(async () => { const d = (await BL.status()).devices.find((x) => x.id === OMI); return d?.connected && d.subscribed.includes(OB) ? d : null; }, 8000);
    const bev = [];
    const sub = await BL.addListener("button", (e) => bev.push(e));
    await BL.simulate({ op: "send", id: OMI, char: OB, hex: ev(1, 0) });
    await until(() => bev.length >= 2, 3000);
    check(bev.map((e) => e.phase).join(",") === "down,up", "stock single tap: a down and an up to the page (" + JSON.stringify(bev.map((e) => e.phase)) + ")");
    sub?.remove?.();
    const rowF = (await BL.status()).devices.find((x) => x.id === OMI);
    check(rowF?.pendant?.firmware === "stock" && rowF?.pendant?.holds === false, "stock firmware recognised: no hold");
    await AA.captureStop?.({ why: "selftest" }).catch(() => {});

    // G. The stream stops: the phone's mic again
    mark("G stop");
    streaming = false;
    const back = await until(async () => { const s = await AA.status(); return !s.pendant ? s : null; }, 2000, 100);
    check(Boolean(back), "the pendant's audio stopped: no longer the talk mic (the phone's frames go on)");
  } catch (e) {
    check(false, "threw: " + (e?.message || e));
  }
  streaming = false;
  log(fails.length ? "FAIL " + fails.length : "PASS");
})();
