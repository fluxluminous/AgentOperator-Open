// updatevoice.js: the app says aloud when it updates, if he would hear it by his own choice
// (the owner, Dec 6, 2026, about 7:05 PM, driving)
//
// Until now an update was a quiet text line only ("Updating the app now", "Update complete",
// app.js announceUpdating / announceComplete; S-056). Those stay; this adds two spoken lines in
// the system voice (the one the app speaks its own lines in, sysvoice.js), shown in the status
// line as they are said:
//  - "Updating" just before a restart or reload caused by an update: the bridge's "restarting"
//    event (its drain is over, the restart follows within a second) or the page's own reload into
//    a new build (updategap.js chose the gap). The reload waits for the line to end (SPEAK_CAP_MS).
//  - "Updated" once the page is back on the new build and connected, or, when only the bridge
//    changed, once the stream is back after the restart.
// Rules (announceGate, pure):
//  - Only where he hears it by his choice: headphones or another external route (AirPods, the car,
//    wired), or the phone's speaker while replies may play there (talk-back on, the speaker gate
//    not holding because his headset went away: routewatch.js allows()). Same test as a reply.
//  - Never muted, never on a page that does not hold the speaking floor (the Mac page while the
//    phone is the device he uses, or a mirroring computer), never while the shell's background
//    voice has the turn.
//  - "Updated" is said at once, also over him or a reply (the owner, Dec 8, 2026, about 2:35 AM:
//    a reply playing is paused for it and goes on from where it stopped; his recording is
//    left as it is (app.js sayUpdateOver). Until Dec 8 it waited for the end of a talk or a reply.
//  - "Updating" is still skipped while he records or a reply plays (the restart does not wait):
//    his words covered "Updated" only.
//  - Once per update: a cycle opens at the first "Updating" (said or skipped) and closes at
//    "Updated"; more "restarting" events and the reload in the same update are coalesced. A plain
//    reconnect with no cycle open says nothing.
// The clips are made at page load and kept warm (app.js), so "Updating" can play while the bridge
// goes away and "Updated" does not wait for a first synthesis. Logged update-announce {line, act:
// "said" | "skipped", why}. Setting "updateAnnounce" (global, default on).

/** The two spoken lines, in one place (the wording was asked but not yet confirmed by the owner). */
export const UPDATE_LINES = Object.freeze({ updating: "Updating, one moment.", updated: "Updated." });
export const SETTING = "updateAnnounce";
export const STORE_KEY = "fleetvoice.updateVoice";
export const CYCLE_MS = 15 * 60 * 1000; // one update, "Updating" to "Updated", at most
export const RELOAD_CYCLE_MS = 12 * 60 * 60 * 1000; // a reload into the new build still to come (hidden app) keeps it open
export const RESTART_WAIT_MS = 60 * 1000; // "restarting" with no lost stream this long after: the drain was cancelled
export const SPEAK_CAP_MS = 4000; // the reload waits at most this long for "Updating" to be said
/** "Updating" and "Updated" stay silent when he has not touched the app (a tap, a key, his voice) for this
 *  long (Dec 16, about 9:15 AM, his yes): nobody is listening for them then. */
export const UNTOUCHED_QUIET_MS = 2 * 60 * 60 * 1000;

/** What a line said now would be said over: "idle", "reply", "recording" or "reply+recording". */
export function overState(f = {}) {
  const s = [f.playing && "reply", f.recording && "recording"].filter(Boolean).join("+");
  return s || "idle";
}

/** May an update line be said now? f: {enabled, muted, floor, away, idleMs (since he last touched the
 *  app or spoke; silent from UNTOUCHED_QUIET_MS), route ("headset" | "builtin" |
 *  "other" | "none"), speakerOk (replies may play on this device's speaker), recording, playing}.
 *  over: true for "Updated", said over a talk or a reply (Dec 8); false for "Updating", which a
 *  talk or a reply still skips. Returns {say, why}. */
export function announceGate(f = {}, { over = false } = {}) {
  if (f.enabled === false) return { say: false, why: "setting-off" };
  if (f.muted) return { say: false, why: "muted" };
  if (!f.floor) return { say: false, why: "not-floor" };
  if (f.away) return { say: false, why: "away" };
  if (f.idleMs != null && f.idleMs >= UNTOUCHED_QUIET_MS) return { say: false, why: "untouched" };
  const external = f.route === "headset" || f.route === "other";
  if (!external && !f.speakerOk) return { say: false, why: "route" };
  if (!over && f.recording) return { say: false, why: "recording" };
  if (!over && f.playing) return { say: false, why: "playing" };
  return { say: true, why: external ? "headphones" : "speaker" };
}

/** Say one line over whatever is going on (app.js, "Updated." over a reply or his talk; Dec 8).
 *  A reply playing is paused where it is (SpeechQueue.pause, the transport's own pause: the clip
 *  keeps its position) and goes on from there once the line has ended (resume: no restart, no word
 *  skipped). A reply he paused stays paused. His recording is never touched: nothing here reaches
 *  the mic, the line plays on its own player. deps: queue (SpeechQueue), clip(line) -> Promise<Blob>
 *  (the warm clip), play(blob) -> Promise<boolean> (the line on its own player, settled when it
 *  ended or gave up), mayResume() (false when he paused or moved the reply meanwhile), log, now. */
export async function sayOver(line, { queue, clip, play, mayResume = () => true, log = () => {}, now = () => Date.now() }) {
  const t0 = now();
  let blob;
  try {
    blob = await clip(line);
  } catch (err) {
    log("update-over", { line, act: "failed", why: "clip", err: String(err?.message || err) });
    return false;
  }
  const item = queue && queue.isActive && !queue.paused ? queue.playing : null;
  if (item) queue.pause();
  const startMs = now() - t0;
  let heard = false;
  try {
    heard = (await play(blob)) === true;
  } catch {}
  let resumed = false;
  if (item && queue.paused && queue.playing === item && mayResume()) {
    queue.resume();
    resumed = true;
  }
  log("update-over", { line, act: "played", heard, paused: Boolean(item), resumed, startMs, ms: now() - t0 });
  return heard;
}

/** Is this cycle still the update under way? */
export function cycleOpen(c, now) {
  if (!c || c.done) return false;
  const age = now - (c.at || 0);
  if (age > (c.reloadComing ? RELOAD_CYCLE_MS : CYCLE_MS)) return false;
  if (c.restart && !c.closed && !c.reloadComing && age > RESTART_WAIT_MS) return false;
  return true;
}

/** What to do with "Updated" now that the stream is open. c: the cycle; pageId: this page load;
 *  pageVersion: this page's build; bridgeVersion: the bridge's (api/health web_version).
 *  Returns {act: "none" | "say" | "wait-reload" | "close", why}. */
export function connectedPlan(c, { pageId, pageVersion, bridgeVersion, now }) {
  if (!cycleOpen(c, now)) return { act: "none", why: "no-update" };
  if (pageVersion && c.from && pageVersion !== c.from) return { act: "say", why: "new-version" };
  if (bridgeVersion && pageVersion && bridgeVersion !== pageVersion) return { act: "wait-reload", why: "reload-coming" };
  if (c.restart && c.closed) return { act: "say", why: "bridge-restarted" };
  if (c.page !== pageId) return { act: "close", why: "same-version" };
  return { act: "none", why: "not-yet" };
}

/**
 * The page side. deps: store ({get(), set(v)}: kept across the reload), pageId, pageVersion,
 * facts() (announceGate's facts, plus floorKnown: whether the floor is known yet), say(line, how)
 * (a promise settled when it was said; how: {over} for "Updated": what it is said over),
 * show(line), log(ev, data), now(), setTimer(fn, ms).
 */
export class UpdateVoice {
  constructor({ store, pageId, pageVersion = null, facts, say, show = () => {}, log = () => {}, now = () => Date.now(), setTimer = (fn, ms) => setTimeout(fn, ms) }) {
    Object.assign(this, { store, pageId, pageVersion, facts, sayLine: say, show, log, now, setTimer });
  }

  cycle() {
    try {
      return this.store.get() || null;
    } catch {
      return null;
    }
  }

  save(c) {
    try {
      this.store.set(c);
    } catch {}
  }

  /** Fresh facts, the floor as known now or as it was when the update began. */
  gate(c, how = {}) {
    const f = { ...(this.facts() || {}) };
    if (!f.floorKnown && c && c.floor != null) f.floor = c.floor;
    return { f, g: announceGate(f, how) };
  }

  /** An update is about to restart the bridge (by "restart") or reload the page (by "reload").
   *  Returns a promise settled when the line was said (at most SPEAK_CAP_MS), or at once. */
  updating(by = "restart") {
    const now = this.now();
    let c = this.cycle();
    if (cycleOpen(c, now)) {
      if (by === "restart" && !c.restart) (c.restart = true), this.save(c);
      this.log("update-announce", { line: "updating", act: "skipped", why: "coalesced", by });
      return Promise.resolve(false);
    }
    c = { at: now, from: this.pageVersion, page: this.pageId, restart: by === "restart", closed: false, said: false, done: false };
    const { f, g } = this.gate(null);
    c.floor = Boolean(f.floor);
    c.said = g.say;
    this.save(c);
    if (!g.say) {
      this.log("update-announce", { line: "updating", act: "skipped", why: g.why, by });
      return Promise.resolve(false);
    }
    this.log("update-announce", { line: "updating", act: "said", why: g.why, by, ...(f.ready != null ? { ready: Boolean(f.ready.updating) } : {}) });
    this.show(UPDATE_LINES.updating);
    const said = Promise.resolve(this.sayLine(UPDATE_LINES.updating)).catch(() => false);
    return Promise.race([said, new Promise((r) => this.setTimer(() => r(false), SPEAK_CAP_MS))]);
  }

  /** The stream to the bridge was lost: after "restarting" that is the restart itself. */
  closed() {
    const c = this.cycle();
    if (!cycleOpen(c, this.now()) || !c.restart || c.closed) return;
    c.closed = true;
    this.save(c);
  }

  /** The stream is open again. bridgeVersion: the bridge's web build (null if unknown). */
  connected(bridgeVersion = null) {
    const c = this.cycle();
    const plan = connectedPlan(c, { pageId: this.pageId, pageVersion: this.pageVersion, bridgeVersion, now: this.now() });
    if (plan.act === "none") return plan;
    if (plan.act === "wait-reload") {
      if (!c.reloadComing) (c.reloadComing = true), this.save(c);
      return plan;
    }
    if (plan.act === "close") {
      this.finish(c, "skipped", plan.why);
      return plan;
    }
    this.sayUpdated(c, plan.why);
    return plan;
  }

  /** "Updated" now, without waiting: over a reply or his talk too (Dec 8). Once: the cycle closes here. */
  sayUpdated(c, why) {
    const { f, g } = this.gate(c, { over: true });
    if (!g.say) return void this.finish(c, "skipped", g.why);
    const over = overState(f);
    this.finish(c, "said", g.why, { after: why, over, ...(f.ready != null ? { ready: Boolean(f.ready.updated) } : {}) });
    this.show(UPDATE_LINES.updated);
    void Promise.resolve(this.sayLine(UPDATE_LINES.updated, { over })).catch(() => {});
  }

  finish(c, act, why, extra = {}) {
    c.done = true;
    this.save(c);
    this.log("update-announce", { line: "updated", act, why, ...extra, from: c.from, to: this.pageVersion });
  }
}
