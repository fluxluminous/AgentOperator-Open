// phonealerts.js: the fleet's attention alerts (priority 2 and 3) as a silent pop-up (2026-11-26).
//
// The bridge (bridge/app/phonealerts.py) sends each one as a "phone_alert" event on the stream
// and lists recent ones at GET api/alerts?since=<ts>. It has already left out lower priorities and
// alerts older than 30 minutes, and holds priority 2 from quiet hours until 8 AM (dated 8 AM). Here:
//   - in front: the alert banner (the one the app already has, app.js showBanner): "<who>: <text>";
//     one tap opens that session and puts it away; it goes by itself after 30 s. No sound, no
//     voice, no vibration, ever.
//   - in the background (iPhone shell): the shell (PhoneAlerts.swift) asks the bridge itself and
//     posts each alert as a silent notification. On the way out the page hands it its cursor (the
//     newest alert it has handled) and the setting; on the way back it takes the shell's cursor,
//     so nothing pops up twice.
//   - back in front, or opened: the newest alert not yet handled is shown (catch-up).
// Setting "phoneAlerts" (per device, synced through the bridge; default on). Off: nothing shows.
// Pure apart from what it is given; node tested (tests/phonealerts.test.mjs).

export const SEEN_MAX = 200;
export const MAX_AGE_MS = 30 * 60 * 1000; // the bridge's limit, kept here too
export const MIN_PRIORITY = 2;

/** "<who>: <text>": the session's shown name when the app knows it, else the alert's own label.
 *  Said once: an alert that already starts with that name is its own words (Dec 12, 9:28 AM:
 *  "bluemac: bluemac on bluemac is stopped at a prompt"). */
export function alertWords(alert, nameOf = () => "") {
  const who = (alert?.sid && nameOf(alert.sid)) || alert?.from || "An agent";
  const text = String(alert?.text || "").trim();
  if (text.toLowerCase().startsWith(`${who.toLowerCase()} `)) return text;
  return `${who}: ${text}`;
}

/** A prompt alert's banner words, by the session's roster row (Dec 12):
 *  - null: never shown. A session open outside Agent Operator (no persona, the fleet's own
 *    record, and the app cannot open it): no card can answer it, so a pop-up only misleads.
 *  - "Tap to answer." stays only when a tap can answer it (the app can open that session).
 *  - A fleet agent the app cannot open: where to answer it instead, in plain words.
 *  row unknown (the roster has not got it yet): the words as they are. */
export function promptBannerWords(words, row) {
  if (!row) return words;
  if (row.attachable === true) return words;
  if (!row.persona) return null;
  const mac = row.machine_display || row.machine || "";
  const where = mac ? `Answer it on ${mac}.` : "Answer it on its Mac.";
  const base = String(words || "").replace(/\s*Tap to answer\.?\s*$/, "").trim();
  return base ? `${base} ${where}` : where;
}

/** Which alerts were handled here (shown, or left to the shell), and the newest one's time.
 *  storage: {get(k, d), set(k, v)} (the app's prefs). */
export class AlertGate {
  constructor(storage, max = SEEN_MAX) {
    this.storage = storage;
    this.max = max;
    const raw = storage.get("phoneAlertsSeen", null);
    this.seen = Array.isArray(raw?.ids) ? raw.ids.filter((x) => typeof x === "string") : [];
    this.cursor = Number.isFinite(raw?.cursor) ? raw.cursor : 0;
  }
  _save() {
    if (this.seen.length > this.max) this.seen.splice(0, this.seen.length - this.max);
    this.storage.set("phoneAlertsSeen", { ids: this.seen, cursor: this.cursor });
  }
  /** Move the cursor forward (the shell's, after the background). Never back. */
  advance(cursor) {
    const c = Number(cursor);
    if (Number.isFinite(c) && c > this.cursor) {
      this.cursor = c;
      this._save();
    }
  }
  /** Whether this alert should pop up now; true marks it handled. */
  take(alert, { enabled = true, nowMs = Date.now() } = {}) {
    if (!enabled || !alert || typeof alert.id !== "string" || !alert.text) return false;
    if (!(Number(alert.priority) >= MIN_PRIORITY)) return false;
    const ts = Number(alert.ts);
    if (!Number.isFinite(ts) || nowMs - ts * 1000 > MAX_AGE_MS) return false;
    if (this.seen.includes(alert.id) || ts <= this.cursor) return false;
    this.seen.push(alert.id);
    this.cursor = Math.max(this.cursor, ts);
    this._save();
    return true;
  }
}

/** Of a catch-up list, the one alert to show: the newest that passes the gate. The others are
 *  marked handled too, so they never show one after another. */
export function catchUp(gate, alerts, opts = {}) {
  let last = null;
  for (const a of [...(alerts || [])].sort((x, y) => Number(x.ts) - Number(y.ts))) {
    if (gate.take(a, opts)) last = a;
  }
  return last;
}

/** Wire it into the page. deps: gate, enabled(), visible(), show(text, sid, approvalId, kind, alert), open(sid),
 *  stale(alert) -> bool (settled already: not shown),
 *  raise(approvalId) -> bool | Promise<bool> (opens that approval card instead of the banner),
 *  plugin (Capacitor.Plugins.PhoneAlerts or null), fetchFn, nameOf(sid), log(ev, data),
 *  token() (this device's pairing token: the shell reads a permission prompt with it and puts
 *  Allow and Deny on its own notification, 2026-12-01). */
export function mountPhoneAlerts({ gate, enabled, visible, show, open, plugin = null, fetchFn = (...a) => fetch(...a),
  nameOf = () => "", log = () => {}, token = () => "", raise = null, stale = null }) {
  // An approval request ("approval": its card's id, 2026-12-03): raise(id) opens that card with
  // its Allow and Deny and says true; then no text banner shows over it. Not known here (another
  // bridge's card, or it is gone): the banner, as before.
  // stale(alert) -> true: what it is about is settled already (an agent's question he has answered
  // since, askbanner.js, Dec 10): never shown, logged.
  const pop = async (a, why) => {
    if (stale && stale(a)) return log("phone-alert", { id: a.id, priority: a.priority, why, stale: true });
    if (a.approval && raise) {
      let raised = false;
      try {
        raised = Boolean(await raise(a.approval));
      } catch {}
      if (raised) return log("phone-alert", { id: a.id, priority: a.priority, why, raised: true });
    }
    show(alertWords(a, nameOf), a.sid || "", a.approval || "", a.kind || "", a); // kind "prompt": its tap shows the card here
    log("phone-alert", { id: a.id, priority: a.priority, why });
  };
  /** A live "phone_alert" event from the stream. */
  function onEvent(ev) {
    if (!enabled()) return;
    // Hidden: the shell notifies (it has the cursor); without a shell it waits for catch-up.
    if (!visible()) return;
    if (gate.take(ev)) pop(ev, "live");
  }
  /** Back in front, or opened: the shell's cursor first, then the newest alert not yet handled. */
  async function front(why = "front") {
    if (plugin) {
      try {
        const st = await plugin.state();
        gate.advance(st?.cursor);
        if (st?.open) open(st.open); // a tapped notification: that session
      } catch {}
    }
    if (!enabled()) return;
    try {
      const r = await fetchFn(`api/alerts?since=${encodeURIComponent(gate.cursor)}`);
      if (!r.ok) return;
      const j = await r.json();
      const a = catchUp(gate, j.alerts);
      if (a && visible()) await pop(a, why);
    } catch {}
  }
  /** On the way out (and when the setting changes): the shell carries on from here. */
  function handOver() {
    if (!plugin) return;
    try {
      const t = token();
      plugin.configure({ enabled: Boolean(enabled()), cursor: gate.cursor, ...(t ? { token: t } : {}) })?.catch?.(() => {});
    } catch {}
  }
  if (plugin?.addListener) {
    try {
      plugin.addListener("open", (d) => d?.sid && open(d.sid))?.catch?.(() => {}); // a notification tapped while the page runs
    } catch {}
  }
  return { onEvent, front, handOver };
}
