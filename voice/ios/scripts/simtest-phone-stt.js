// Simulator self-test of on-phone transcription (NativeTranscriber.swift), run by
// simtest-phone-stt.sh through FV_SELFTEST_JS against the mock bridge (?mock=1).
// window.FV_CLIP (base64 16 kHz mono Int16) is a known recording, set by the script.
// For each engine that can run here: prepare (download if needed), transcribe the clip
// straight through the plugin (native), then once through the page (real app.js in a phone
// mode: __fv.handleUtterance with the clip, the words go to the mock bridge as text).
// Prints FVSELFTEST lines, then PASS or FAIL.
(async () => {
  const log = (s) => { try { window.webkit.messageHandlers.fvlog.postMessage("FVSELFTEST " + s); } catch (e) {} };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const want = (window.FV_ENGINES || "apple,parakeet").split(",");
  for (let i = 0; i < 100 && !(window.Capacitor?.Plugins?.AgentSTT && window.__fv?.state?.sessions?.length); i++) await sleep(200);
  const P = window.Capacitor?.Plugins?.AgentSTT;
  if (!P) return log("FAIL no AgentSTT plugin");
  const first = window.__fv.state.sessions.find((s) => s.attachable !== false);
  if (first) await window.__fv.selectSession(first.session_id);
  log("fvNative.stt " + JSON.stringify(window.fvNative?.stt || null));
  let lastPct = -1;
  P.addListener("engine", (e) => {
    const pct = Math.round((e.progress || 0) * 10) * 10;
    if (e.state !== "downloading" || pct !== lastPct) log("engine " + JSON.stringify(e));
    lastPct = pct;
  });
  const finals = [];
  P.addListener("transcript", (e) => { if (e.final) finals.push(e); else log("partial event " + e.engine + " " + JSON.stringify(e.text)); });
  const clip = window.FV_CLIP;
  const samples = atob(clip).length / 2;
  log(`clip ${(samples / 16000).toFixed(2)} s`);
  log("status " + JSON.stringify(await P.status()));
  const results = {};
  for (const engine of want) {
    try {
      await P.prepare({ engine, download: true });
      let st = null;
      const t0 = Date.now();
      for (;;) {
        st = (await P.status()).engines[engine];
        if (["ready", "failed", "unsupported", "absent"].includes(st.state) && !(st.state === "absent" && Date.now() - t0 < 3000)) break;
        if (Date.now() - t0 > 20 * 60 * 1000) break;
        await sleep(1000);
      }
      log(`${engine}: ${st.state} after ${Math.round((Date.now() - t0) / 1000)} s ${st.error || ""}`);
      if (st.state !== "ready") { results[engine] = st.state; continue; }
      const runs = [];
      for (let k = 0; k < 2; k++) {
        const t1 = performance.now();
        const r = await P.transcribe({ uid: `sim-${engine}-${k}`, engine, pcm: clip, partial: false, context: ["FitBot", "CoinBot", "OperatorLab", "Operator"] });
        runs.push({ ms: r.ms, rtt: Math.round(performance.now() - t1), text: r.text });
      }
      log(`${engine}: native final ${JSON.stringify(runs)}`);
      const p = await P.transcribe({ uid: `sim-${engine}-p`, engine, pcm: clip, partial: true, context: [] });
      log(`${engine}: partial call ${JSON.stringify({ ms: p.ms, text: p.text, skipped: p.skipped || false })}`);
      const ok = runs.every((r) => /health\s*bot/i.test(r.text) && /sleep/i.test(r.text));
      // Through the page: the phone mode on, the clip as an utterance; the mock bridge gets text.
      localStorage.setItem("fleetvoice.sttMode", JSON.stringify(engine));
      const i16 = new Int16Array(Uint8Array.from(atob(clip), (c) => c.charCodeAt(0)).buffer);
      const pcm = Float32Array.from(i16, (v) => v / 32768);
      const before = (await (await fetch("/mock/stt-log")).json()).length;
      await window.__fv.handleUtterance(pcm, { uid: `page-${engine}`, token: window.__fv.state.utterToken });
      const slog = (await (await fetch("/mock/stt-log")).json()).slice(before);
      const tel = (window.__clogData || []).filter((e) => e.ev === "stt-local" && e.uid === `page-${engine}`);
      log(`${engine}: page path bridge calls ${JSON.stringify(slog)} telemetry ${JSON.stringify(tel)}`);
      const pageOk = slog.length > 0 && slog.every((e) => e.kind === "text" && e.engine === engine) && tel.length === 1;
      results[engine] = ok && pageOk ? "ok" : `words ${ok} page ${pageOk}`;
      localStorage.removeItem("fleetvoice.sttMode");
    } catch (e) {
      results[engine] = "error " + (e?.code || "") + " " + (e?.message || e);
    }
    log(`${engine}: ${results[engine]}`);
  }
  log("final events " + JSON.stringify(finals.map((f) => ({ engine: f.engine, ms: f.ms, chars: (f.text || "").length }))));
  P.unload({ why: "selftest" }).catch(() => {});
  const ran = Object.values(results).filter((v) => v === "ok").length;
  log("results " + JSON.stringify(results));
  log(ran > 0 && Object.values(results).every((v) => v === "ok" || v === "unsupported") ? "PASS" : "FAIL");
})();
