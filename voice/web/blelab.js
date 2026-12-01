// blelab.js: the page side of the Bluetooth lab in the iPhone app
// (voice/ios/native/App/App/BLELab.swift, Capacitor.Plugins.BLELab).
//
// Agents drive Bluetooth on this iPhone through the fleet MCP tools (ble_*). The bridge cannot
// call the phone, so this page holds a long-poll (GET api/ble/next) while it is open in front,
// runs each command in the native module, and posts the result back. It also uploads the
// native Bluetooth log to the bridge, says hello (with the lab's status) every 20 s, and shows:
//  - in the header, while an agent drives Bluetooth: "Agent is using Bluetooth" with Stop
//    (disconnects everything and refuses every command until the owner turns agents back on)
//  - Settings > Bluetooth lab: what is scanned or connected, the allow list (Remove), a switch
//    for agents, the user's own 5 s scan, and the live log
// Safety rules live in the native module and on the bridge, not here.
// Without the plugin (desktop, an older shell) nothing here runs.

export const LAB_TITLE = "Bluetooth lab";
export const HELLO_MS = 20000;
export const FLUSH_MS = 2000;
const LOG_LINES = 80;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The header indicator's text, or null when no agent is using Bluetooth. */
export function bannerText(s) {
  if (!s || !s.agentActive || s.stopped) return null;
  return `Agent is using Bluetooth${s.agent ? ` (${s.agent})` : ""}`;
}

/** One plain line about the radio and what it is doing. */
export function statusText(s) {
  if (!s) return "Bluetooth lab not available.";
  if (s.stopped) return "Stopped: agents cannot use Bluetooth.";
  const radio = {
    "not started": "Bluetooth not used yet (iOS asks for permission the first time).",
    poweredOn: "Bluetooth on.",
    poweredOff: "Bluetooth is off on this iPhone.",
    unauthorized: "Bluetooth permission is off: iPhone Settings > Agent Operator > Bluetooth.",
    unsupported: "No Bluetooth LE here.",
  }[s.radio] || `Bluetooth ${s.radio || "?"}.`;
  const parts = [radio];
  if (s.scanning) parts.push("Scanning.");
  const conn = (s.connected || []).map((c) => c.name || shortId(c.id));
  if (conn.length) parts.push(`Connected: ${conn.join(", ")}.`);
  const subs = (s.connected || []).reduce((n, c) => n + (c.notifying || []).length, 0);
  if (subs) parts.push(`${subs} subscription${subs === 1 ? "" : "s"}.`);
  if (s.agentActive) parts.push(`Agent: ${s.agent || "?"}.`);
  return parts.join(" ");
}

export function shortId(id) {
  return String(id || "").slice(0, 8);
}

function hhmmss(t) {
  const d = new Date(Number(t) || 0);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

/** One log entry as one line of text. */
export function logLine(e) {
  if (!e) return "";
  const who = e.name || (e.id ? shortId(e.id) : "");
  const bits = [hhmmss(e.t), e.kind];
  if (who) bits.push(who);
  if (e.char) bits.push(e.char);
  if (e.hex) bits.push(e.hex);
  const d = e.decoded || {};
  if (d.known) bits.push(`(${d.known})`);
  else if (d.utf8) bits.push(`"${d.utf8}"`);
  if (e.rssi != null) bits.push(`${e.rssi} dBm`);
  if (e.blocked) bits.push(`blocked: ${e.blocked}`);
  if (e.reason) bits.push(e.reason);
  if (e.error) bits.push(e.error);
  if (e.state) bits.push(e.state);
  if (e.agent && !["seen", "notify"].includes(e.kind)) bits.push(`by ${e.agent}`);
  return bits.join("  ");
}

async function call(method, path, json) {
  const init = { method, cache: "no-store", headers: {} };
  if (json !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(json);
  }
  const res = await fetch(path, init);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** The bridge calls (replaceable in tests). */
export const bridgeApi = {
  hello: (device, name, status) => call("POST", "api/ble/hello", { device, name, status }),
  next: (device, name, wait) => call("GET", `api/ble/next?device=${encodeURIComponent(device)}&name=${encodeURIComponent(name)}&wait=${wait}`),
  result: (id, body) => call("POST", `api/ble/result/${encodeURIComponent(id)}`, body),
  log: (device, entries) => call("POST", "api/ble/log", { device, entries }),
  removeAllow: (key) => call("DELETE", `api/ble/allow?key=${encodeURIComponent(key)}`),
};

/**
 * The command channel: long-polls the bridge while running, runs each command once in the
 * native module and posts the answer. Returns {start, stop, running, ran}.
 */
export function createPump({ P, api = bridgeApi, device, name = () => "iPhone", log = () => {}, wait = 25 }) {
  let live = false;
  let gen = 0;
  const ran = new Set();

  async function runOne(c) {
    if (!c?.id || ran.has(c.id)) return;
    ran.add(c.id);
    if (ran.size > 500) ran.delete(ran.values().next().value);
    let r;
    try {
      r = await P.run({ op: c.op, args: c.args || {}, agent: c.agent || "agent", source: "agent" });
    } catch (e) {
      r = { ok: false, code: "failed", message: String(e?.message || e).slice(0, 300) };
    }
    const body = { device, ok: Boolean(r?.ok), data: r?.data || {}, code: r?.code || "", message: r?.message || "" };
    log("ble-cmd", { op: c.op, ok: body.ok, code: body.code });
    await api.result(c.id, body).catch((e) => log("ble-result-error", { err: String(e?.message || e).slice(0, 120) }));
  }

  async function loop(my) {
    let backoff = 1000;
    while (live && my === gen) {
      try {
        const r = await api.next(device, name(), wait);
        backoff = 1000;
        for (const c of r?.commands || []) await runOne(c);
      } catch (e) {
        log("ble-poll-error", { err: String(e?.message || e).slice(0, 120) });
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 30000);
      }
    }
  }

  return {
    start() {
      if (live) return;
      live = true;
      loop(++gen);
    },
    stop() {
      live = false;
      gen++;
    },
    get running() {
      return live;
    },
    ran,
    runOne,
  };
}

/** Sends the native log to the bridge in batches; catches up after the page was frozen. */
export function createUploader({ P, api = bridgeApi, device, log = () => {} }) {
  let sentSeq = 0;
  let buf = [];
  let busy = false;
  async function flush() {
    if (busy || !buf.length) return;
    busy = true;
    const batch = buf.splice(0, 500);
    try {
      await api.log(device, batch);
      sentSeq = Math.max(sentSeq, ...batch.map((e) => e.seq || 0));
    } catch (e) {
      buf = batch.concat(buf).slice(-2000); // try again next time
      log("ble-log-error", { err: String(e?.message || e).slice(0, 120) });
    } finally {
      busy = false;
    }
  }
  return {
    add(e) {
      if (e && (e.seq || 0) > sentSeq && !buf.some((x) => x.seq === e.seq)) buf.push(e);
    },
    /** Entries the page missed (frozen, reloaded): ask the native log from the last one sent. */
    async catchUp() {
      try {
        const r = await P.log({ since: sentSeq, limit: 2000 });
        if ((r?.seq || 0) < sentSeq) sentSeq = 0; // the app restarted: its log starts again
        for (const e of r?.entries || []) this.add(e);
      } catch {}
      return flush();
    },
    flush,
    get pending() {
      return buf.length;
    },
    get sentSeq() {
      return sentSeq;
    },
  };
}

/**
 * Mount the lab. ctx: { deviceId(), deviceName(), settingsCard(), header() (element after which
 * the indicator goes), flash(text), clog(ev, data), api, scanRowExtra(device) (an element for a
 * scan row, or null), scanSort(list) and scanLabel(d) (known talk buttons first, by product
 * name; optional), afterRender() }. Returns null without the plugin.
 */
export function mountBleLab(ctx, P = globalThis.window?.Capacitor?.Plugins?.BLELab) {
  if (!P || typeof P.run !== "function" || typeof P.status !== "function") return null;
  const api = ctx.api || bridgeApi;
  const log = (ev, d = {}) => {
    try {
      ctx.clog?.(ev, d);
    } catch {}
  };
  const device = ctx.deviceId();
  const name = () => ctx.deviceName?.() || "iPhone";
  let status = null;
  const lines = [];
  let pairingNote = "";
  let lastScan = null;
  const pump = createPump({ P, api, device, name, log });
  const up = createUploader({ P, api, device, log });

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function renderBanner() {
    const text = bannerText(status);
    let b = document.getElementById?.("bleBanner");
    if (!text) {
      if (b) b.hidden = true;
      return;
    }
    if (!b) {
      b = el("div", "ble-banner");
      b.id = "bleBanner";
      b.setAttribute("role", "status");
      const t = el("span", "ble-banner-text");
      const stop = el("button", "btn small danger", "Stop");
      stop.type = "button";
      stop.addEventListener("click", () => setStopped(true));
      b.append(t, stop);
      const h = ctx.header?.();
      if (h?.after) h.after(b);
      else document.body?.prepend?.(b);
    }
    b.firstChild.textContent = text;
    b.hidden = false;
  }

  function renderLab() {
    const card = ctx.settingsCard?.();
    if (!card) return;
    let sec = card.querySelector("#bleLabSection");
    if (!sec) {
      sec = el("section");
      sec.id = "bleLabSection";
      sec.innerHTML =
        `<h3>${LAB_TITLE}</h3>` +
        '<p class="hint">Agents can scan and read Bluetooth devices through this iPhone. They write only to devices you allow. Medical devices, locks, cars and payment devices are never connected.</p>' +
        '<p class="hint" id="bleLabStatus"></p>' +
        '<p class="hint ble-attention" id="bleLabAttention" hidden></p>' +
        '<label class="check"><input id="bleAgentsToggle" type="checkbox"> Agents may use Bluetooth</label>' +
        '<div class="ble-row"><button id="bleScanBtn" class="btn small" type="button">Scan nearby (5 s)</button></div>' +
        '<ul id="bleScanList" class="ble-list"></ul>' +
        "<h4>Agents may write to</h4>" +
        '<ul id="bleAllowList" class="ble-list"></ul>' +
        "<h4>Log</h4>" +
        '<pre id="bleLog" class="ble-log"></pre>';
      card.appendChild(sec);
      sec.querySelector("#bleAgentsToggle").addEventListener("change", (e) => setStopped(!e.target.checked));
      sec.querySelector("#bleScanBtn").addEventListener("click", scanHere);
    }
    sec.querySelector("#bleLabStatus").textContent = statusText(status);
    const att = sec.querySelector("#bleLabAttention");
    att.textContent = pairingNote;
    att.hidden = !pairingNote;
    sec.querySelector("#bleAgentsToggle").checked = !status?.stopped;
    const allowUl = sec.querySelector("#bleAllowList");
    allowUl.textContent = "";
    const allow = status?.allow || [];
    if (!allow.length) allowUl.appendChild(el("li", "hint", "None. Agents ask you on this phone first."));
    for (const a of allow) {
      const li = el("li");
      const key = a.identifier || a.namePattern || "";
      li.appendChild(el("span", "", [a.name, a.identifier ? shortId(a.identifier) : a.namePattern || "", a.note].filter(Boolean).join(" · ")));
      const rm = el("button", "btn ghost small", "Remove");
      rm.type = "button";
      rm.addEventListener("click", () => removeAllow(key));
      li.appendChild(rm);
      allowUl.appendChild(li);
    }
    const scanUl = sec.querySelector("#bleScanList");
    scanUl.textContent = "";
    if (lastScan) {
      if (!lastScan.length) scanUl.appendChild(el("li", "hint", "Nothing found."));
      const rows = ctx.scanSort ? ctx.scanSort(lastScan) : lastScan; // known talk buttons first (buttonlab.js)
      for (const d of rows.slice(0, 30)) {
        const li = el("li", "", [ctx.scanLabel?.(d) || "", d.name || "(no name)", d.rssi != null ? `${d.rssi} dBm` : "", shortId(d.id),
          d.blocked ? `blocked: ${d.blocked}` : "", d.connectedToIPhone ? "connected to iPhone" : ""].filter(Boolean).join(" · "));
        const extra = ctx.scanRowExtra?.(d); // "Use as my button" (buttonlab.js)
        if (extra) li.appendChild(extra);
        scanUl.appendChild(li);
      }
    }
    sec.querySelector("#bleLog").textContent = lines.slice(-LOG_LINES).join("\n");
    ctx.afterRender?.();
  }

  const render = () => {
    renderBanner();
    renderLab();
  };

  async function refresh() {
    try {
      status = await P.status();
    } catch {
      status = null;
    }
    render();
    return status;
  }

  async function hello() {
    if (document.visibilityState === "hidden") return;
    try {
      const r = await api.hello(device, name(), status || {});
      if (r?.end_session) await P.run({ op: "end_session", args: {}, agent: "bridge", source: "agent" });
    } catch {}
  }

  async function setStopped(on) {
    log("ble-stop", { on });
    try {
      status = await P.setStopped({ on });
    } catch {}
    render();
    hello();
  }

  async function removeAllow(key) {
    if (!key) return;
    await P.removeAllow({ key }).catch(() => {});
    await api.removeAllow(key).catch(() => {});
    refresh();
  }

  async function scanHere() {
    const btn = ctx.settingsCard?.()?.querySelector("#bleScanBtn");
    if (btn) btn.disabled = true;
    try {
      const r = await P.run({ op: "scan", args: { seconds: 5 }, agent: "The owner", source: "owner" });
      if (r?.ok) lastScan = [...(r.data?.devices || []), ...(r.data?.connectedToIPhone || [])];
      else ctx.flash?.(r?.message || "Scan failed.");
    } finally {
      if (btn) btn.disabled = false;
      refresh();
    }
  }

  P.addListener?.("ble", (ev) => {
    if (ev?.kind === "log" && ev.entry) {
      lines.push(logLine(ev.entry));
      if (lines.length > 400) lines.splice(0, lines.length - 400);
      up.add(ev.entry);
      renderLab();
    } else if (ev?.kind === "state") {
      const was = Boolean(bannerText(status));
      status = ev.status || status;
      render();
      if (was !== Boolean(bannerText(status))) hello();
    } else if (ev?.kind === "pairing") {
      pairingNote = ev.message || "A device asked to pair. Agents stopped using it.";
      ctx.flash?.(pairingNote);
      renderLab();
    }
  });

  function onVisible() {
    if (document.visibilityState === "hidden") return pump.stop();
    refresh().then(hello);
    up.catchUp();
    pump.start();
  }
  document.addEventListener?.("visibilitychange", onVisible);
  setInterval(hello, HELLO_MS);
  setInterval(() => up.flush(), FLUSH_MS);
  P.log?.({ since: 0, limit: LOG_LINES }).then((r) => {
    for (const e of r?.entries || []) lines.push(logLine(e));
    renderLab();
  }).catch(() => {});
  onVisible();
  return { refresh, setStopped, pump, uploader: up, get status() { return status; } };
}
