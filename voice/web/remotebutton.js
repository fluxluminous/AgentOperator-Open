// remotebutton.js: Flic (and any HTTP) buttons, the page side (2026-11-12).
//
// The Flic app on the iPhone sends an "Internet Request" per press type to the bridge
// (GET /api/button/<action>, header "Authorization: Button <key>"; bridge app/remotebutton.py).
// The bridge hands it to the pages over the session stream as {type: "remote_button", id,
// action, to?, device, at}; the page of the active device runs the action from the one button
// catalogue (buttonactions.js) and acks what it did, so the press's answer says if it worked.
//
// Works while the page runs (app open in front). A locked phone freezes the page: the press is
// then unanswered (202) and nothing happens; locked use needs the Flic SDK in the app.
//
// Settings > "Flic buttons" (iPhone only, a paired device): make a key (shown once, with Copy)
// and copy the addresses to paste into the Flic app.
//
// Pure parts are node tested (tests/remotebutton.test.mjs).

import { ACTIONS_BY_ID } from "./buttonactions.js";
import { resultKind } from "./presssound.js";

export const FLIC_LABEL = "Flic buttons";
export const STALE_MS = 8000; // a press older than this (a page waking late) is not run
const SEEN_MAX = 50;

/** Should this page run the press? "act" | "dup" | "stale" | "other-device". With the active
 *  device known, only its page acts; unknown, a visible page acts. */
export function verdict(ev, { deviceId, visible, seen, now = Date.now() }) {
  if (!ev?.id || !ev.action) return "dup";
  if (seen?.has(ev.id)) return "dup";
  if (typeof ev.at === "number" && now - ev.at > STALE_MS) return "stale";
  if (ev.device) return ev.device === deviceId ? "act" : "other-device";
  return visible ? "act" : "other-device";
}

/** The session a target names: pin1..pin9 (pinned order), operator, lastSpoke; else null. */
export function targetSid(to, { pins = [], operator = null, lastSpoke = null } = {}) {
  if (!to) return null;
  const m = /^pin([1-9])$/.exec(to);
  if (m) return pins[Number(m[1]) - 1] || null;
  if (to === "operator") return operator || null;
  if (to === "lastSpoke") return lastSpoke || null;
  return null;
}

/** The addresses Settings offers to copy into the Flic app, in the order of the suggested layouts. */
export const ADDRESSES = [
  { label: "Talk: press to start, press again to send", path: "toggle" },
  { label: "Cancel what I am saying", path: "cancel" },
  { label: "Send silently (the reply waits)", path: "sendQuiet" },
  { label: "Send now", path: "send" },
  { label: "Stop the agent speaking", path: "stop" },
  { label: "Next pinned agent (says its name)", path: "next" },
  { label: "Previous pinned agent", path: "prev" },
  { label: "Repeat the last reply", path: "repeat" },
  { label: "Talk to pinned agent 1", path: "toggle?to=pin1" },
  { label: "Talk to pinned agent 2", path: "toggle?to=pin2" },
  { label: "Talk to pinned agent 3", path: "toggle?to=pin3" },
  { label: "Talk to the operator", path: "toggle?to=operator" },
  { label: "Hands-free on or off", path: "handsfree" },
];

export function addressFor(origin, path) {
  return `${String(origin || "").replace(/\/+$/, "")}/api/button/${path}`;
}

/** Driving mode for a Shortcuts automation (CarPlay or the car's Bluetooth connects or
 *  disconnects): "Get Contents of URL" with the same Authorization header. */
export const DRIVING_ADDRESSES = [
  { label: "Shortcuts: driving mode on (car connects)", path: "on" },
  { label: "Shortcuts: driving mode off (car disconnects)", path: "off" },
];

export function drivingAddress(origin, path) {
  return `${String(origin || "").replace(/\/+$/, "")}/api/driving/${path}`;
}

/** A small set of seen press ids (dedupe across reconnects). */
export function seenSet(max = SEEN_MAX) {
  const ids = [];
  const set = new Set();
  return {
    has: (id) => set.has(id),
    add(id) {
      if (set.has(id)) return;
      set.add(id);
      ids.push(id);
      while (ids.length > max) set.delete(ids.shift());
    },
  };
}

/**
 * ctx: { deviceId, visible(), run(action, {to}) -> Promise<result>, ack(id, body), clog, flash,
 *        settingsCard(), deviceAuth() -> {Authorization} | null, origin, iphone,
 *        sounds (a PressSounds, presssound.js: the press and release sounds) }
 * run's answer: a word for what it did, or "nothing" / "" / false when there was nothing to act on.
 */
export function mountRemoteButtons(ctx, { now = () => Date.now(), fetchFn = globalThis.fetch?.bind(globalThis) } = {}) {
  const seen = seenSet();
  const log = (ev, d) => {
    try {
      ctx.clog?.(ev, d);
    } catch {}
  };

  async function onEvent(ev) {
    const v = verdict(ev, { deviceId: ctx.deviceId, visible: ctx.visible?.() ?? true, seen, now: now() });
    if (v !== "act") {
      if (v === "stale") log("remote-button", { action: ev?.action, verdict: v, ageMs: Math.round(now() - ev.at) });
      return v;
    }
    seen.add(ev.id);
    const t0 = now();
    // One press, one event: the press sound now, the release sound from its answer (the soft
    // thud when nothing came of it; presssound.js).
    const sk = `remote:${ev.id}`;
    ctx.sounds?.down(sk);
    const running = (async () => {
      if (!ACTIONS_BY_ID[ev.action]) return "unknown";
      try {
        const r = await ctx.run(ev.action, { to: ev.to || null });
        return typeof r === "string" && r ? r : r === false || r === "" ? "nothing" : "done";
      } catch (err) {
        log("remote-button-error", { action: ev.action, err: String(err?.message || err).slice(0, 120) });
        return "error";
      }
    })();
    ctx.sounds?.up(sk, running.then(resultKind));
    const result = await running;
    const hidden = !(ctx.visible?.() ?? true);
    log("remote-button", { action: ev.action, to: ev.to || undefined, via: ev.via, result, ms: Math.round(now() - t0), hidden: hidden || undefined });
    try {
      await ctx.ack?.(ev.id, { result, hidden });
    } catch {}
    return result;
  }

  // ---- Settings: make a key, copy the addresses ----
  let made = null; // {name, header}: shown until Settings is closed and reopened
  let keys = [];

  async function call(method, path, json) {
    const auth = ctx.deviceAuth?.();
    if (!auth || !fetchFn) throw Object.assign(new Error("not paired"), { status: 401 });
    const res = await fetchFn(path, { method, headers: { ...auth, ...(json ? { "Content-Type": "application/json" } : {}) }, body: json ? JSON.stringify(json) : undefined });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(body.detail || `failed (${res.status})`), { status: res.status });
    return body;
  }

  async function refresh() {
    try {
      keys = (await call("GET", "api/button/keys")).keys || [];
    } catch {
      keys = [];
    }
  }

  function copyRow(sec, label, value) {
    const row = document.createElement("div");
    row.className = "voice-row flic-row";
    const l = Object.assign(document.createElement("p"), { className: "hint", textContent: label });
    const input = Object.assign(document.createElement("input"), { type: "text", readOnly: true, value, className: "flic-copy" });
    input.addEventListener("focus", () => input.select());
    const b = Object.assign(document.createElement("button"), { type: "button", className: "btn ghost small", textContent: "Copy" });
    b.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(value);
        ctx.flash?.("Copied");
      } catch {
        input.focus();
        input.select();
        ctx.flash?.("Selected: use Copy from the menu");
      }
    });
    row.append(l, input, b);
    sec.appendChild(row);
  }

  async function render({ fetchKeys = true } = {}) {
    const card = ctx.settingsCard?.();
    if (!card) return;
    let sec = card.querySelector("#flicSection");
    if (!ctx.iphone) return sec?.remove();
    if (!sec) {
      sec = document.createElement("section");
      sec.id = "flicSection";
      card.appendChild(sec);
    }
    if (fetchKeys) await refresh();
    sec.replaceChildren();
    sec.appendChild(Object.assign(document.createElement("h3"), { textContent: FLIC_LABEL }));
    const p = (t) => sec.appendChild(Object.assign(document.createElement("p"), { className: "hint", textContent: t }));
    if (!ctx.deviceAuth?.()) {
      p("Pair this phone first (it answers approvals), then make a key here.");
      return;
    }
    p("In the Flic app, give a press an Internet Request: method GET, one of the addresses below, and a header named Authorization whose value is the key. Works while this app is open on screen.");
    const mk = Object.assign(document.createElement("button"), { type: "button", className: "btn small", textContent: keys.length ? "Make another key" : "Make a key" });
    mk.addEventListener("click", async () => {
      try {
        const r = await call("POST", "api/button/keys", { name: `Flic ${keys.length + 1}` });
        made = { name: r.name, header: r.header };
        log("remote-button-key", { made: r.id });
        await render();
      } catch (err) {
        ctx.flash?.(`Could not make a key: ${err.message}`);
      }
    });
    sec.appendChild(mk);
    if (made) copyRow(sec, `Key for ${made.name} (shown once; the header value):`, made.header);
    for (const a of ADDRESSES) copyRow(sec, a.label, addressFor(ctx.origin, a.path));
    // The same key switches driving mode from a Shortcuts automation (bridge driving.py).
    for (const d of DRIVING_ADDRESSES) copyRow(sec, d.label, drivingAddress(ctx.origin, d.path));
    for (const k of keys) {
      const row = document.createElement("div");
      row.className = "voice-row";
      row.appendChild(Object.assign(document.createElement("span"), { textContent: `${k.name} (key made ${new Date((k.created || 0) * 1000).toLocaleDateString()})` }));
      const rm = Object.assign(document.createElement("button"), { type: "button", className: "btn ghost small", textContent: "Remove" });
      rm.addEventListener("click", async () => {
        try {
          await call("DELETE", `api/button/keys/${encodeURIComponent(k.id)}`);
          await render();
        } catch (err) {
          ctx.flash?.(`Could not remove: ${err.message}`);
        }
      });
      row.appendChild(rm);
      sec.appendChild(row);
    }
  }

  return { onEvent, render, forgetKey: () => (made = null) };
}
