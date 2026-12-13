// agentswitch.js: an agent puts the owner on the line with another session (2026-11-27).
//
// The fleet tool switch_app_session posts to the bridge (bridge/app/appswitch.py), which sends
// {type: "switch_session", id, session_id, name, machine, device, by, ttl_ms} to the pages over
// the session stream. Only the page of the named device acts. It waits while he is dictating or
// holding a talk button (nothing he says is sent, cancelled or lost), then claims the command
// (the bridge answers yes once, and only while it is fresh: 60 s) and switches with by "agent":
// the agent's name is said, its waiting replies are not played (blindname.js arrivalPlaysHeld).
//
// A frozen page (app in the background, phone locked) misses the event; when it is visible
// again it asks the bridge for its pending command (check), so a fresh one still applies and a
// stale one never does.
//
// Pure parts are node tested (tests/agentswitch.test.mjs).

export const TTL_MS = 60000;
export const POLL_MS = 300;
const SEEN_MAX = 20;

/** What a command does once claimed: "switch" (to its session, as before) or "needs" (open that
 * session's Needs you card over the one he is in; fleet open_needs_you, F-048, 2026-12-06: the
 * operator says an agent needs him and the card is in front of him). */
export function opens(ev) {
  return ev?.open === "needs" ? "needs" : "switch";
}

/** A bare wake he said on a press the phone sent itself, locked or in the background ("Hey
 * FitBot", "Go to FitBot"; the owner, 2026-12-09: [the owner's words, omitted]
 ). The bridge queues it (proxy.ptt_bare_wake,
 * wake "phone") and sends his presses to that agent until this page applies it. Applied as his
 * own wake switch (by "wake": Lightning round and a live handoff take it as his choice), never
 * as an agent's switch (no name said, no held replies played). */
export function phoneWake(ev) {
  return ev?.wake === "phone";
}

/** Within this long of his press the page plays the switch sound (it ran in the background and
 * heard the command at once); later (opened from the lock screen) it switches silently. */
export const WAKE_CUE_MS = 8000;
export function wakeCueFresh(ev, now = Date.now()) {
  const at = Number(ev?.said_at);
  return Number.isFinite(at) && at > 0 && now - at >= 0 && now - at <= WAKE_CUE_MS;
}

/** Should this page apply it? "act" | "dup" | "other-device" | "bad". */
export function verdict(ev, { deviceId, seen }) {
  if (!ev?.id || !ev.session_id) return "bad";
  if (seen?.has(ev.id)) return "dup";
  return ev.device && ev.device === deviceId ? "act" : "other-device";
}

/**
 * ctx: { deviceId, busy(ev, waitedMs) -> bool (a dictation or a talk hold in progress; for a
 *        live handoff's switch, ev.handoff, also speech still going: livehandoff.js waitForGap),
 *        claim(id) -> Promise<bool>, pending() -> Promise<event|null>,
 *        apply(ev) -> Promise<string> (the app's switch path), clog }
 */
export function mountAgentSwitch(ctx, { now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const seen = [];
  const log = (d) => {
    try {
      ctx.clog?.("agent-switch", d);
    } catch {}
  };

  async function onEvent(ev) {
    const v = verdict(ev, { deviceId: ctx.deviceId, seen: { has: (id) => seen.includes(id) } });
    if (v !== "act") return v;
    seen.push(ev.id);
    while (seen.length > SEEN_MAX) seen.shift();
    const deadline = now() + (typeof ev.ttl_ms === "number" ? ev.ttl_ms : TTL_MS);
    let waited = false;
    const t0 = now();
    while (ctx.busy?.(ev, now() - t0)) {
      if (now() >= deadline) {
        log({ id: ev.id, to: ev.session_id, result: "expired-while-talking" });
        return "expired";
      }
      waited = true;
      await sleep(POLL_MS);
    }
    let ok = false;
    try {
      ok = await ctx.claim(ev.id);
    } catch {}
    if (!ok) {
      log({ id: ev.id, to: ev.session_id, result: "not-claimed" }); // expired, replaced, or applied already
      return "taken";
    }
    const r = await ctx.apply(ev);
    log({ id: ev.id, to: ev.session_id, by: ev.by, waited, result: r, ...(opens(ev) !== "switch" ? { open: opens(ev) } : {}) });
    return r || "switched";
  }

  async function check() {
    let ev = null;
    try {
      ev = await ctx.pending();
    } catch {}
    return ev ? onEvent(ev) : "none";
  }

  return { onEvent, check };
}
