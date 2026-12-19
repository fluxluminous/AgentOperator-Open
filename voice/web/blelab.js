// blelab.js: the page side of the Bluetooth lab in the iPhone app
// (voice/ios/native/App/App/BLELab.swift, Capacitor.Plugins.BLELab).
//
// Agents drive Bluetooth on this iPhone through the fleet MCP tools (ble_*). The bridge cannot
// call the phone, so this page holds a long-poll (GET api/ble/next) while it is open in front,
// runs each command in the native module, and posts the result back. It also uploads the
// native Bluetooth log to the bridge, says hello (with the lab's status) every 20 s, and shows:
//  - in the header, while an agent drives Bluetooth: "<agent> is using this iPhone's Bluetooth"
//    with Stop (disconnects everything and refuses every command until the owner turns agents back
//    on) and Dismiss (hides the line only; see createBannerGate)
//  - Settings > Bluetooth lab: what is scanned or connected, the allow list (Remove), a switch
//    for agents, his own 5 s scan, and the live log
// Safety rules live in the native module and on the bridge, not here.
// Without the plugin (desktop, an older shell) nothing here runs.

export const LAB_TITLE = "Bluetooth lab";
export const AGENTS_TITLE = "Bluetooth for agents"; // the on/off switch, outside Developer mode
export const HELLO_MS = 20000;
export const FLUSH_MS = 2000;
const LOG_LINES = 80;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The header indicator's two parts (who, rest), or null when no agent is using Bluetooth.
 *  Split so the agent name alone can be cut short at phone width. */
export function bannerParts(s, onIPhone = true) {
  if (!s || !s.agentActive || s.stopped) return null;
  return { who: s.agent || "An agent", rest: ` is using this ${onIPhone ? "iPhone" : "device"}'s Bluetooth` };
}

/** The header indicator's text, or null when no agent is using Bluetooth. */
export function bannerText(s, onIPhone = true) {
  const p = bannerParts(s, onIPhone);
  return p ? p.who + p.rest : null;
}

/** True on an iPhone (the plugin only runs in the iOS app, so anything that is not an iPad). */
export function isIPhone(nav = globalThis.navigator) {
  const ua = String(nav?.userAgent || "");
  return !(/iPad/.test(ua) || (/Macintosh/.test(ua) && Number(nav?.maxTouchPoints) > 1));
}

/**
 * Dismiss for the header indicator. It only hides the line; it never stops anything (Stop stays
 * in Settings > Bluetooth lab). Hidden for the rest of that agent's session; back when a new
 * session starts (another agent, or the same one after its session ended), when the agent
 * connects a device it had not connected when dismissed, or on its first write after a
 * dismiss made while it had not written yet.
 */
export function createBannerGate() {
  let hidden = null; // { agent, ids, wrote } while dismissed
  let wrote = false; // the current session has written
  const agentIds = (s) => (s?.connected || []).filter((c) => c.byAgent).map((c) => c.id);
  return {
    get hidden() { return Boolean(hidden); },
    dismiss(s) { hidden = { agent: s?.agent || "", ids: new Set(agentIds(s)), wrote }; },
    onStatus(s) {
      if (!bannerParts(s)) { hidden = null; wrote = false; return; }
      if (!hidden) return;
      if ((s.agent || "") !== hidden.agent || agentIds(s).some((id) => !hidden.ids.has(id))) hidden = null;
    },
    onLog(e) {
      if (e?.kind === "session-start" || e?.kind === "session-end") { hidden = null; wrote = false; }
      else if (e?.kind === "write" && e.agent !== "the owner") { // the native log's name for him (BLELabCore.swift BLELabEngine.owner)
        if (hidden && !hidden.wrote) hidden = null;
        wrote = true;
      }
    },
  };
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

export const LAB_PICK_TITLE = "Phone agents use for Bluetooth";
export const LAB_SETTING = "bleLabDevice"; // app setting on the bridge (settings.py, B-070)

/** The picker's choices from the bridge's /api/ble/status: the phone in use (no lab phone set),
 *  then each phone with the lab, this one marked. The set value stays listed even if not heard. */
export function labOptions(st, thisDevice) {
  const set = st?.lab_phone?.setting || "";
  const chosen = st?.lab_phone?.device || set;
  const out = [{ value: "", label: "The phone in use (default)", selected: !set }];
  const seen = new Set();
  for (const p of st?.phones || []) {
    if (!p?.device || seen.has(p.device)) continue;
    seen.add(p.device);
    const bits = [p.name || "iPhone", shortId(p.device.replace(/^dev-/, ""))];
    if (p.device === thisDevice) bits.push("this phone");
    if (p.stopped) bits.push("stopped");
    else if (!p.present) bits.push("app not open");
    out.push({ value: p.device, label: `${bits[0]} (${bits.slice(1).join(", ")})`, selected: !!set && p.device === chosen });
  }
  if (set && !out.some((o) => o.selected)) out.push({ value: set, label: `${set} (not heard yet)`, selected: true });
  return out;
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
  labStatus: () => call("GET", "api/ble/status"),
  setLab: (value, by) => call("PUT", "api/settings", { scope: "global", values: { [LAB_SETTING]: value || null }, by }),
};

/**
 * The command channel: long-polls the bridge while running, runs each command once in the
 * native module and posts the answer. Returns {start, stop, running, ran}.
 */
export function createPump({ P, api = bridgeApi, device, name = () => "iPhone", log = () => {}, wait = 25, onResume = null }) {
  let live = false;
  let gen = 0;
  const ran = new Set();

  async function runOne(c) {
    if (!c?.id || ran.has(c.id)) return;
    ran.add(c.id);
    if (ran.size > 500) ran.delete(ran.values().next().value);
    let r;
    try {
      // "resume" (fleet ble_resume, on the owner's own words checked by the fleet): only clears
      // his Stop, through the same switch he uses; his Stop still wins afterwards.
      if (c.op === "resume") r = onResume ? await onResume(c) : { ok: false, code: "failed", message: "This page cannot resume." };
      else r = await P.run({ op: c.op, args: c.args || {}, agent: c.agent || "agent", source: "agent" });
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
  const pump = createPump({ P, api, device, name, log, onResume: (c) => resumeFor(c) });
  const up = createUploader({ P, api, device, log });
  const gate = createBannerGate();
  const onIPhone = isIPhone();

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  /** The agent's shown name (FitBot for "fitbot") when the app knows it, else as sent. */
  function shownAgent(raw) {
    try {
      return ctx.agentName?.(raw) || raw;
    } catch {
      return raw;
    }
  }

  function renderBanner() {
    gate.onStatus(status);
    const parts = bannerParts(status, onIPhone);
    let b = document.getElementById?.("bleBanner");
    if (!parts || gate.hidden) {
      if (b) b.hidden = true;
      return;
    }
    const where = onIPhone ? "this iPhone's" : "this device's";
    if (!b) {
      b = el("div", "ble-banner");
      b.id = "bleBanner";
      b.setAttribute("role", "status");
      const t = el("span", "ble-banner-text");
      t.append(el("span", "ble-banner-who"), el("span", "ble-banner-rest"));
      const stop = el("button", "btn small danger", "Stop");
      stop.type = "button";
      stop.setAttribute("aria-label", `Stop agents using ${where} Bluetooth`);
      stop.addEventListener("click", () => setStopped(true));
      const dismiss = el("button", "btn small ghost ble-banner-dismiss", "\u00d7");
      dismiss.type = "button";
      dismiss.setAttribute("aria-label", "Dismiss (the agent keeps using Bluetooth)");
      dismiss.title = "Dismiss";
      dismiss.addEventListener("click", dismissBanner);
      b.append(t, stop, dismiss);
      const h = ctx.header?.();
      if (h?.after) h.after(b);
      else document.body?.prepend?.(b);
    }
    const [who, rest] = b.firstChild.children;
    who.textContent = shownAgent(parts.who);
    // A flex item drops a leading space: a no-break space keeps "FitBot is using" apart (Dec 18).
    rest.textContent = parts.rest.replace(/^ /, "\u00a0");
    b.firstChild.title = parts.who + parts.rest;
    b.hidden = false;
  }

  function dismissBanner() {
    log("ble-banner-dismiss", { agent: status?.agent || "" });
    gate.dismiss(status);
    renderBanner();
  }

  /** "Bluetooth for agents": the on/off switch on its own, outside Developer mode, so he finds
   *  it (Dec 18: he could not, it sat in the Developer-only Bluetooth lab). settingsfold.js puts it
   *  in Phones and Macs. */
  function renderAgents(card) {
    let sec = card.querySelector("#bleAgentsSection");
    if (!sec) {
      sec = el("section");
      sec.id = "bleAgentsSection";
      sec.innerHTML =
        `<h3>${AGENTS_TITLE}</h3>` +
        '<label class="check"><input id="bleAgentsToggle" type="checkbox"> Agents may use Bluetooth</label>' +
        '<p class="hint" id="bleAgentsStatus"></p>' +
        '<p class="hint">Agents scan and read Bluetooth devices through this iPhone. They write only to devices you allow. Medical devices, locks, cars and payment devices are never connected. Turn this off to stop them at once.</p>' +
        `<label class="field">${LAB_PICK_TITLE} <select id="bleLabPick"></select></label>` +
        '<p class="hint">Agents test Bluetooth on the phone picked here only, wherever you are. Your spoken replies stay on the phone you use.</p>';
      card.appendChild(sec);
      sec.querySelector("#bleAgentsToggle").addEventListener("change", (e) => setStopped(!e.target.checked));
      const pick = sec.querySelector("#bleLabPick");
      pick.addEventListener("focus", () => loadLabPick(pick));
      pick.addEventListener("change", async (e) => {
        const v = e.target.value;
        try {
          await api.setLab?.(v, device);
          log("ble-lab-phone", { device: v });
        } catch {
          ctx.flash?.("Could not save the Bluetooth phone. Try again.");
        }
        loadLabPick(pick);
      });
      loadLabPick(pick);
    }
    sec.querySelector("#bleAgentsToggle").checked = !status?.stopped;
    sec.querySelector("#bleAgentsStatus").textContent = statusText(status);
  }

  async function loadLabPick(pick) {
    if (!api.labStatus) return;
    let st = null;
    try {
      st = await api.labStatus();
    } catch {
      return;
    }
    pick.replaceChildren(...labOptions(st, device).map((o) => {
      const opt = document.createElement("option");
      opt.value = o.value;
      opt.textContent = o.label;
      opt.selected = o.selected;
      return opt;
    }));
  }

  function renderLab() {
    const card = ctx.settingsCard?.();
    if (!card) return;
    renderAgents(card);
    let sec = card.querySelector("#bleLabSection");
    if (!sec) {
      sec = el("section");
      sec.id = "bleLabSection";
      sec.innerHTML =
        `<h3>${LAB_TITLE}</h3>` +
        '<p class="hint">Agents can scan and read Bluetooth devices through this iPhone. They write only to devices you allow. Medical devices, locks, cars and payment devices are never connected.</p>' +
        '<p class="hint" id="bleLabStatus"></p>' +
        '<p class="hint ble-attention" id="bleLabAttention" hidden></p>' +
        `<p class="hint">Turn agents on or off in ${AGENTS_TITLE} (Phones and Macs).</p>` +
        '<div class="ble-row"><button id="bleScanBtn" class="btn small" type="button">Scan nearby (5 s)</button></div>' +
        '<ul id="bleScanList" class="ble-list"></ul>' +
        "<h4>Agents may write to</h4>" +
        '<ul id="bleAllowList" class="ble-list"></ul>' +
        "<h4>Log</h4>" +
        '<pre id="bleLog" class="ble-log"></pre>';
      card.appendChild(sec);
      sec.querySelector("#bleScanBtn").addEventListener("click", scanHere);
    }
    sec.querySelector("#bleLabStatus").textContent = statusText(status);
    const att = sec.querySelector("#bleLabAttention");
    att.textContent = pairingNote;
    att.hidden = !pairingNote;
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

  /** The fleet's ble_resume reached this phone: clear his Stop with his own switch, tell him who. */
  async function resumeFor(c) {
    const who = String(c?.agent || "An agent").slice(0, 40);
    log("ble-resume", { agent: who });
    try {
      status = await P.setStopped({ on: false });
    } catch (e) {
      return { ok: false, code: "failed", message: String(e?.message || e).slice(0, 300) };
    }
    render();
    hello();
    if (status?.stopped) return { ok: false, code: "failed", message: "The phone kept Bluetooth for agents stopped." };
    ctx.flash?.(`Bluetooth for agents is on again: ${who} asked, on your words. Turn it off in Settings > ${AGENTS_TITLE}.`);
    return { ok: true, data: { status } };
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
      const r = await P.run({ op: "scan", args: { seconds: 5 }, agent: "the owner", source: "owner" });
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
      const was = gate.hidden;
      gate.onLog(ev.entry);
      if (was !== gate.hidden) renderBanner();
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
