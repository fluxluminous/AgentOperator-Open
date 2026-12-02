// Injected by ios/scripts/simtest-blelab.sh into the web client (mock mode) inside the iOS shell
// in the simulator. The bridge's api/ble/* is answered here (as voice/bridge/app/ble.py would):
// commands are queued for the page's long-poll and the answers collected. Everything from the
// page's long-poll down is the real code: blelab.js, the BLELab plugin, BLELabEngine, and the
// radio: FakeTransport.bench() with FV_BLE_FAKE=1 (window.__bleMode = "fake"), or the real
// CoreBluetooth central ("real"), which the simulator does not support.
// Output: "FVSELFTEST ..." lines through the shell's fvlog handler, then PASS or FAIL.
(async () => {
  const log = (s) => {
    const line = "FVSELFTEST " + s;
    try { window.webkit.messageHandlers.fvlog.postMessage(line); } catch { console.log(line); }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(150); } return null; };
  const fails = [];
  const check = (ok, msg) => { log((ok ? "ok   " : "fail ") + msg); if (!ok) fails.push(msg); };

  // The bridge's lab, inside the page.
  const B = { queue: [], results: {}, hellos: [], logs: [] };
  const json = (v) => new Response(JSON.stringify(v), { status: 200, headers: { "Content-Type": "application/json" } });
  const realFetch = window.fetch.bind(window);
  window.fetch = async (u, init = {}) => {
    const url = String(u);
    if (!url.includes("api/ble/")) return realFetch(u, init);
    const body = init.body ? JSON.parse(init.body) : null;
    if (url.includes("api/ble/hello")) { B.hellos.push(body); return json({ end_session: false }); }
    if (url.includes("api/ble/next")) {
      for (let i = 0; i < 40 && !B.queue.length; i++) await sleep(50);
      return json({ commands: B.queue.splice(0) });
    }
    if (url.includes("api/ble/result/")) { B.results[url.split("/").pop()] = body; return json({ ok: true }); }
    if (url.includes("api/ble/log")) { B.logs.push(...(body?.entries || [])); return json({ added: 1 }); }
    return json({});
  };
  let n = 0;
  const cmd = async (op, args = {}, ms = 20000) => {
    const id = `sim-${++n}`;
    B.queue.push({ id, op, args, agent: "simtest" });
    const r = await until(() => B.results[id], ms);
    log(`${op} ${JSON.stringify(args)} -> ${JSON.stringify(r).slice(0, 300)}`);
    return r || { ok: false, code: "test-timeout" };
  };
  const RING = "00000000-0000-0000-0000-00000000A001";
  const METER = "00000000-0000-0000-0000-00000000B002";

  try {
    const P = await until(() => window.__fvBooted && window.__fv?.bleLab && window.Capacitor?.Plugins?.BLELab, 20000);
    check(Boolean(P), "page booted with the BLELab plugin, lab mounted");
    if (!P) throw new Error("no plugin");
    const lab = window.__fv.bleLab;
    lab.pump.stop();
    lab.pump.start(); // the poll now reaches the stand-in bridge at once
    const st0 = await P.status();
    log("status " + JSON.stringify(st0));
    check(st0.supported === true && st0.radio === "not started", "radio not started at launch (no permission prompt)");
    check(Boolean(document.getElementById("bleLabSection")), "Settings has the Bluetooth lab section");

    if (window.__bleMode === "real") {
      const r = await cmd("scan", { seconds: 2 }, 45000);
      check(r.ok === false && r.code === "radio", "real radio in the simulator: the scan is refused plainly (" + (r.message || "") + ")");
      const st = await P.status();
      log("status " + JSON.stringify(st));
      check(["unsupported", "unknown", "unauthorized", "poweredOff"].includes(st.radio), "radio state reported: " + st.radio + ", authorization " + st.authorization);
    } else {
      check(st0.fake === true, "fake radio (FV_BLE_FAKE=1)");
      const sc = await cmd("scan", { seconds: 1.5, duplicates: true });
      const devs = sc.data?.devices || [];
      const ring = devs.find((d) => d.id === RING);
      check(sc.ok && ring && ring.manufacturer === "4c000215" && ring.seen > 1, "scan: advertisement data and RSSI updates");
      check(devs.find((d) => d.id === METER)?.blocked === "glucose meter", "scan lists the glucose meter as blocked, name and RSSI only");
      check((sc.data?.connectedToIPhone || [])[0]?.name === "Scroll Ring", "scan lists the ring connected to the iPhone");
      check(await until(() => !document.getElementById("bleBanner")?.hidden && /simtest is using this iPhone's Bluetooth/.test(document.getElementById("bleBanner")?.textContent || ""), 3000),
        "header: simtest is using this iPhone's Bluetooth");
      check((await cmd("connect", { id: METER })).code === "blocked", "connect to the glucose meter refused");
      const c = await cmd("connect", { id: RING });
      check(c.ok && c.data.services.join(",") === "180F,180A,FFE0", "connect and discover");
      const sv = await cmd("services", { id: RING });
      check(sv.ok && JSON.stringify(sv.data.services).includes("writeWithoutResponse"), "services with properties");
      const rd = await cmd("read", { id: RING, char: "2A19" });
      check(rd.ok && rd.data.hex === "57" && rd.data.decoded.known === "battery 87%", "read battery level");
      check((await cmd("subscribe", { id: RING, char: "FFE1" })).ok, "subscribe");
      check(await until(() => B.logs.filter((e) => e.kind === "notify").length >= 4, 8000), "notify stream reaches the bridge log");
      check(/notify {2}Test Ring {2}FFE1/.test(document.getElementById("bleLog")?.textContent || ""), "and the lab's live log");
      const w = await cmd("write", { id: RING, char: "FFE1", hex: "01" });
      check(w.ok === false && w.code === "not_allowed", "write refused: not allowed");
      document.querySelector("#bleBanner button").click(); // Stop
      check(await until(async () => (await P.status()).stopped === true, 3000), "Stop: native module stopped");
      check(await until(() => document.getElementById("bleBanner").hidden, 3000), "Stop: the indicator goes");
      check((await cmd("scan", { seconds: 1 })).code === "stopped", "Stop: commands refused");
      check(B.hellos.some((h) => h.status?.stopped === true), "Stop: the bridge was told");
      await P.setStopped({ on: false });
      check((await cmd("connect", { id: RING })).ok, "re-enabled: commands work");
      await cmd("disconnect", { all: true });
    }
  } catch (e) {
    check(false, "error " + (e?.message || e));
  }
  log(fails.length ? "FAIL " + fails.length : "PASS");
})();
