// Injected by ios/scripts/simtest.sh into the Agent Operator web client running inside the
// iOS shell (simulator). Drives the real page: waits for the roster, selects the
// scratch session, sends a typed message, waits for the reply and its TTS fetches.
// __SESSION__ and __TEXT__ are replaced by simtest.sh. Results go to the native fvlog handler
// (the shell's fvlog handler prints them to the app's stdout) as "FVSELFTEST ..." lines.
// Keep the Mac quiet: TTS clips still load and play to the end, muted.
const _fvPlay = HTMLMediaElement.prototype.play;
HTMLMediaElement.prototype.play = function () { this.muted = true; return _fvPlay.call(this); };
(async () => {
  const log = (s) => {
    const line = "FVSELFTEST " + s;
    try { window.webkit.messageHandlers.fvlog.postMessage(line); } catch { console.log(line); }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await sleep(250); } return null; };
  try {
    if (!document.getElementById("sessionList")) return; // offline page, not the client
    log(`page ${location.href} native=${!!window.fvNative} capacitor=${!!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform())} haptics=${!!(window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Haptics)}`);
    const rows = await until(() => { const b = [...document.querySelectorAll("#sessionList .s-name")]; return b.length ? b : null; }, 20000);
    if (!rows) { log("FAIL roster did not load"); return; }
    log(`roster ${rows.length} sessions: ${rows.map((r) => r.textContent).slice(0, 14).join(", ")}`);
    const row = rows.find((r) => r.textContent.trim().toLowerCase() === "__SESSION__".toLowerCase());
    if (row) {
      row.closest("button").click();
    } else {
      // Not listed (idle scratch sessions may be hidden): create it with the page's own form.
      const f = document.getElementById("newSessionForm");
      if (!f) { log("FAIL scratch session __SESSION__ not in roster and no create form"); return; }
      document.getElementById("newSessionName").value = "__SESSION__";
      f.requestSubmit();
      log("created scratch session __SESSION__");
    }
    await until(() => (document.getElementById("activeName").textContent || "").toLowerCase().startsWith("__SESSION__".toLowerCase()), 20000);
    await sleep(3000); // attach + WS open + transcript load
    const before = document.querySelectorAll("#transcript .msg.assistant:not(.live)").length;
    const ttsBefore = performance.getEntriesByType("resource").filter((e) => e.name.includes("api/tts")).length;
    const t0 = Date.now();
    const input = document.getElementById("typeInput");
    input.value = "__TEXT__";
    document.getElementById("typeForm").requestSubmit();
    log("sent: __TEXT__");
    const done = await until(() => document.querySelectorAll("#transcript .msg.assistant:not(.live)").length > before, 180000);
    const msgs = document.querySelectorAll("#transcript .msg.assistant:not(.live)");
    const reply = msgs.length ? msgs[msgs.length - 1].firstChild?.textContent || msgs[msgs.length - 1].textContent : "";
    log(`turn_end=${!!done} after ${((Date.now() - t0) / 1000).toFixed(1)} s: ${reply}`);
    await until(() => (document.getElementById("statusText").textContent || "") === "idle", 30000);
    const tts = performance.getEntriesByType("resource").filter((e) => e.name.includes("api/tts")).slice(ttsBefore);
    log(`tts fetched ${tts.length}: ${tts.map((e) => `${Math.round(e.duration)} ms ${e.transferSize || e.encodedBodySize || "?"} B`).join(", ")}`);
    log(`status ${document.getElementById("statusText").textContent}`);
    const md = navigator.mediaSession && navigator.mediaSession.metadata;
    log(`now playing: ${md ? `${md.title} / ${md.artist} / artwork ${md.artwork.length ? md.artwork[0].src.length + " chars" : "none"}` : "no metadata"}`);
    // Interruption (Maps prompt, call, Siri): the shell posts the real AVAudioSession
    // notifications; a play() during the hold must wait and go through after resume.
    const events = [];
    window.addEventListener("fvnative", (e) => events.push(e.detail.type));
    window.webkit.messageHandlers.fvlog.postMessage("simulateInterruption");
    await until(() => events.includes("audioInterrupted"), 3000);
    let settled = false;
    // A short silent wav, so play() really starts once the hold is released.
    const n = 1600, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
    const w = (o, str) => [...str].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    w(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); w(8, "WAVE"); w(12, "fmt "); v.setUint32(16, 16, true);
    v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 8000, true); v.setUint32(28, 16000, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, "data"); v.setUint32(40, n * 2, true);
    const probe = new Audio(URL.createObjectURL(new Blob([buf], { type: "audio/wav" })));
    probe.play().then(() => {}, () => {}).finally(() => (settled = true));
    await sleep(600);
    const heldOk = events.includes("audioInterrupted") && !settled && window.fvNative.interrupted === true;
    await until(() => events.includes("audioResumed"), 4000);
    await until(() => settled, 2000);
    const resumedOk = events.includes("audioResumed") && settled && !window.fvNative.interrupted;
    log(`interruption detail: settled=${settled} interrupted=${window.fvNative.interrupted}`);
    log(`interruption: events ${events.join(",")} held=${heldOk} resumed=${resumedOk}`);
    log(done && tts.length && heldOk && resumedOk ? "PASS" : "FAIL");
  } catch (e) {
    log("FAIL " + (e && e.stack || e));
  }
})();
