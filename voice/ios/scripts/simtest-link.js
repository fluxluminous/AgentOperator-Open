// Simulator self-test of "Connect without Tailscale" (LinkShell.swift), run by simtest-link.sh
// through FV_SELFTEST_JS. window.FV_PHASE picks the step; the script relaunches the app between
// steps because the switch takes effect at launch.
//   1  switch off, page from the mock bridge directly: pair with the pasted code, turn the switch on
//   2  switch on, the "Tailscale" address dead: the page must load through the link; WebSocket,
//      hold-to-talk upload, admin refusal, latency, web storage carried over; then switch off
//   3  switch off again: web storage carried back; (the script then flips the switch the way the
//      iOS Settings app does)
//   4  switch on via Settings: storage read from the old address without the page's help
// Prints FVSELFTEST lines, then "PHASE<n> PASS" or "FAIL ...".
(async () => {
  const log = (s) => { try { window.webkit.messageHandlers.fvlog.postMessage("FVSELFTEST " + s); } catch (e) {} };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(250); } return null; };
  const phase = Number(window.FV_PHASE || 1);
  const PROXY = "http://127.0.0.1:48010";
  const fails = [];
  const check = (ok, what) => { log((ok ? "ok   " : "BAD  ") + what); if (!ok) fails.push(what); };
  try {
    if (!document.getElementById("sessionList")) return log(`not the client: ${location.href} ${document.title}`);
    const L = await until(() => window.Capacitor?.Plugins?.Link, 10000);
    if (!L) return log("FAIL no Link plugin");
    await until(() => window.__fv?.state?.sessions?.length, 20000);
    let st = await L.status();
    log(`phase ${phase} at ${location.origin} status ${JSON.stringify(st)}`);

    if (phase === 1) {
      check(location.origin !== PROXY && st.enabled === false && st.switch === false, "switch off: the page is at the bridge address, nothing running");
      check(window.fvNative?.link?.enabled === false, "fvNative.link says off");
      localStorage.setItem("ao.linktest", "from-the-bridge-address");
      // An undelivered recording in the page's outbox (IndexedDB, web/outbox.js), to be carried too.
      await new Promise((ok) => {
        const r = indexedDB.open("fleetvoice-outbox", 1);
        r.onupgradeneeded = () => r.result.createObjectStore("items", { keyPath: "id" });
        r.onsuccess = () => {
          const t = r.result.transaction("items", "readwrite");
          t.objectStore("items").put({ id: "link-carry-1", sid: "no-such-session", wav: new Blob([new Uint8Array(1000).fill(7)], { type: "audio/wav" }), created: 1 });
          t.oncomplete = () => { r.result.close(); ok(); };
        };
        r.onerror = ok;
      });
      let wrong = null;
      try { await L.pair({ code: "agentoperator://pair?v=1&id=" + "00".repeat(32) + "&s=A&exp=1" }); } catch (e) { wrong = e.message; }
      check(/expired/.test(wrong || ""), `an old code is refused on the phone: ${wrong}`);
      const t0 = performance.now();
      st = await L.pair({ code: window.FV_PAIR_CODE });
      check(st.macs.length === 1, `paired with ${st.macs[0]?.name} in ${Math.round(performance.now() - t0)} ms (pasted code)`);
      let again = null;
      try { await L.pair({ code: window.FV_PAIR_CODE }); } catch (e) { again = e.message; }
      check(!!again, `the same code a second time is refused: ${again}`);
      st = await L.setEnabled({ on: true });
      check(st.switch === true && st.enabled === false, "switch stored on; this launch still runs without it");
    }

    if (phase === 2 || phase === 4) {
      check(location.origin === PROXY, `the page loaded from the in-app proxy (${location.origin})`);
      check(window.isSecureContext === true, "secure context on http://127.0.0.1");
      check(window.fvNative?.capture?.native === true, "native audio engine on (the page never calls getUserMedia)");
      check(!/ao_link/.test(document.cookie), "the proxy token is not visible to page scripts");
      check(/^https?:/.test(window.fvNative?.otaBase || ""), `app updates still point at the Tailscale address (${window.fvNative?.otaBase})`);
      st = await until(async () => { const s = await L.status(); return s.route === "link" && (s.state === "direct" || s.state === "relayed") ? s : null; }, 15000) || await L.status();
      check(st.enabled && st.route === "link", `route link, state ${st.state}: ${st.line}`);
      if (window.FV_EXPECT_STATE) check(st.state === window.FV_EXPECT_STATE, `state is ${window.FV_EXPECT_STATE}`);
      check(st.tailscale === false, "Tailscale seen as down (for this app only)");
    }

    if (phase === 2) {
      check(localStorage.getItem("ao.linktest") === "from-the-bridge-address", "web storage carried over to the proxy address");
      const carried = await until(() => new Promise((ok) => {
        const r = indexedDB.open("fleetvoice-outbox", 1);
        r.onupgradeneeded = () => r.result.createObjectStore("items", { keyPath: "id" });
        r.onsuccess = () => { const g = r.result.transaction("items").objectStore("items").get("link-carry-1"); g.onsuccess = () => { r.result.close(); ok(g.result || null); }; g.onerror = () => ok(null); };
        r.onerror = () => ok(null);
      }), 4000);
      const gone = localStorage.getItem("fleetvoice.outboxGone") || "";
      check((carried && carried.wav instanceof Blob && carried.wav.size === 1000) || /link-carry-1/.test(gone),
        `the outbox recording was carried over too (${carried ? "in the outbox, " + carried.wav?.size + " bytes" : "already taken by the page"})`);
      check(window.__fv.state.sessions.length > 0, `roster through the link: ${window.__fv.state.sessions.length} sessions`);
      const first = window.__fv.state.sessions.find((s) => s.attachable !== false) || window.__fv.state.sessions[0];
      await window.__fv.selectSession(first.session_id);
      await sleep(1500);
      // A WebSocket of our own on the same stream, and a scripted turn from the mock bridge.
      const got = [];
      const ws = new WebSocket(`ws://127.0.0.1:48010/api/sessions/${first.session_id}/stream`);
      const opened = await new Promise((r) => { ws.onopen = () => r(true); ws.onerror = () => r(false); setTimeout(() => r(false), 8000); });
      ws.onmessage = (e) => got.push(e.data);
      check(opened, "WebSocket opened through the link");
      const t1 = performance.now();
      await fetch("/mock/turn", { method: "POST", body: JSON.stringify({ sid: first.session_id, sentences: ["Link test one.", "Link test two."], gap_ms: 200 }) });
      await until(() => got.some((m) => /turn_end/.test(m)), 8000);
      check(got.some((m) => /Link test two/.test(m)) && got.some((m) => /turn_end/.test(m)), `a streamed turn arrived over the WebSocket (${got.length} events, ${Math.round(performance.now() - t1)} ms)`);
      ws.close();
      // Hold-to-talk: one second of sound as an utterance; the page uploads it (multipart) and sends the words.
      const sends0 = (await (await fetch("/mock/sends")).json()).length;
      const stt0 = (await (await fetch("/mock/stt-log")).json()).length;
      const pcm = Float32Array.from({ length: 19200 }, (_, i) => 0.2 * Math.sin(i / 8));
      await window.__fv.handleUtterance(pcm, { uid: "link-sim-1", token: window.__fv.state.utterToken });
      const stt = (await (await fetch("/mock/stt-log")).json()).slice(stt0);
      const sends = await until(async () => { const s = (await (await fetch("/mock/sends")).json()).slice(sends0); return s.length ? s : null; }, 8000);
      check(stt.some((e) => e.kind === "audio"), `hold-to-talk: the recording reached the mock bridge (${JSON.stringify(stt)})`);
      check(!!sends, `hold-to-talk: the words were sent to the session (${JSON.stringify(sends)})`);
      // A larger upload, an admin path, latency.
      const fd = new FormData();
      fd.append("file", new Blob([new Uint8Array(2 * 1024 * 1024)], { type: "audio/wav" }), "big.wav");
      fd.append("purpose", "partial");
      const up = await fetch("/api/stt", { method: "POST", body: fd });
      check(up.ok, `2 MB upload through the link: ${up.status}`);
      const adm = await fetch("/api/admin/health");
      const admBody = await adm.text();
      check(adm.status === 403 && /ao-link/.test(admBody), `admin path refused by the Mac sidecar: ${adm.status}`);
      const ts = [];
      for (let i = 0; i < 30; i++) { const t = performance.now(); await (await fetch("/api/health", { cache: "no-store" })).text(); ts.push(performance.now() - t); }
      ts.sort((a, b) => a - b);
      log(`latency through the link (${st.state}), GET /api/health from the page: median ${ts[15].toFixed(1)} ms, p90 ${ts[26].toFixed(1)} ms, n=30`);
      localStorage.setItem("ao.linktest2", "from-the-proxy-address");
      st = await L.setMode({ mode: "tailscale" });
      await sleep(500);
      const dead = await fetch("/api/health", { cache: "no-store" });
      check(dead.status === 502, `Tailscale only with Tailscale down: ${dead.status}, the link is not used`);
      st = await L.setMode({ mode: "link" });
      await sleep(500);
      check((await fetch("/api/health", { cache: "no-store" })).ok, "Link only: answers again without a reload");
      await L.setMode({ mode: "auto" });
      if (window.FV_REVOKE_WAIT) {
        // The script revokes this phone at the Mac now.
        log("READY-FOR-REVOKE");
        const refused = await until(async () => (await L.status()).state === "refused", 20000);
        check(!!refused, `revoked at the Mac: ${(await L.status()).line}`);
        const r = await fetch("/api/health", { cache: "no-store" });
        check(r.status === 502, `revoked: requests answer ${r.status}`);
      } else {
        st = await L.setEnabled({ on: false });
        check(st.switch === false, "switch stored off");
      }
    }

    if (phase === 3) {
      check(location.origin !== PROXY && st.enabled === false, `switch off: back at the bridge address (${location.origin})`);
      check(localStorage.getItem("ao.linktest2") === "from-the-proxy-address", "web storage carried back");
      localStorage.setItem("ao.linktest3", "set-before-the-settings-app-flip");
    }

    if (phase === 4) {
      const v = await until(() => localStorage.getItem("ao.linktest3"), 12000);
      check(v === "set-before-the-settings-app-flip", "switch flipped in the Settings app: storage still carried over (read from the old address)");
    }

    log(fails.length ? `FAIL phase ${phase}: ${fails.join("; ")}` : `PHASE${phase} PASS`);
  } catch (e) {
    log("FAIL " + (e && e.stack || e));
  }
})();
