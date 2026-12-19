// mutehold.js: the talk-back button needs a held press, both ways (the owner, 2026-11-18)
// then "Hold on both.").
//
//   press and hold 1.0 s   a bar grows across the button; full at 1.0 s, the toggle happens
//                          at once (no waiting for the release); the phone pulses all the
//                          while and gives one strong tap at the change (holdFeel)
//   let go early           the bar drains away, nothing changes, the hint line is emphasised
//                          for a moment ("Hold to mute") so a tap does not feel broken
//   slide off, scroll,     cancelled: the bar drains, nothing changes, no hint
//   pointercancel, blur
//   Enter (or Space when   the same hold with the same bar (Space only with keyboard focus:
//   focused by keyboard)   after a mouse click the button keeps focus and Space is talk)
//   a click with no press  a toggle at once: a screen reader's activation, the desktop menu
//   before it              bar's "Mute talk-back" (fvnative.js clicks the button)
//
// Only this on-screen button holds (a Bluetooth hold in mute no longer drives it: down/up below,
// 2026-12-16). Every other way to mute (voice, Settings, button actions,
// MCP, the shell) still goes straight through setTalkMuted, the one mute path.
//
// The bar is CSS: data-holding="on" runs a linear transform transition over --hold-ms, so the
// fill is drawn by the compositor and never moves layout. No per-frame JS.
//
// Felt as well as seen (the owner, 2026-11-19)
// from the touch until
// the release or the full hold the phone pulses steadily, so an accidental touch is felt at once,
// then one stronger tap as the state changes (holdFeel below). Same both ways.
//
// Muted, two buttons again (the owner, 2026-12-16 about 12:00 AM and 12:05 AM, replacing the one
// surface of 2026-11-23): the mute button stays to the right of the talk button and is the only
// thing that unmutes (its hold, UNMUTE_HOLD_MS, as before). A hold on the talk button while muted
// never unmutes: it has the same buildup (the bar, the pulses, UNMUTE_HOLD_MS, so it cannot fire at
// once), then he talks while the button is down, and at the release it is simply still muted (no
// voices). mutedTalkHold below is that buildup; app.js hands the press to the mic's own hold.
// The hold that mutes takes half the time (MUTE_HOLD_MS, 2026-12-15 about 10:55 PM).

/** The hold that mutes (half the old 1.0 s). */
export const MUTE_HOLD_MS = 500;
/** The hold that unmutes, on the mute button only (unchanged). */
export const UNMUTE_HOLD_MS = 1000;
/** Muted, the talk button's buildup before it listens: the same as today's hold in mute. */
export const MUTED_TALK_HOLD_MS = UNMUTE_HOLD_MS;
/** Muted, the mic starts getting ready this far into the buildup (Dec 16, his word: warm the mic the
 *  moment a hold begins, so recording is ready when the buildup ends). Not at the touch itself: a tap
 *  that never becomes a hold would light the phone's recording indicator for nothing. */
export const MUTED_TALK_WARM_MS = 250;
export const MUTE_HINT_MS = 1400;
// A click this soon after one of our own presses ended is that press's click, never a toggle.
export const CLICK_AFTER_PRESS_MS = 1000;
/** The pulse while held: one light tap this often (about 16 a second, a steady buzz). */
export const FEEL_PULSE_MS = 60;

/**
 * What a hold feels like. haptics: the iPhone app's Haptics plugin (Capacitor; impact uses
 * UIImpactFeedbackGenerator). The audio session already allows haptics while the mic records
 * (allowHapticsAndSystemSoundsDuringRecording, set once with the session's arm), so nothing here
 * touches the audio session. vibrate(pattern): navigator.vibrate in a plain browser (Android);
 * neither: nothing, silently. timers: setInterval/clearInterval (tests pass their own).
 *   start(holdMs)  the touch: light taps every FEEL_PULSE_MS (app) or one buzz for the hold (browser)
 *   stop()         let go early, slid off, cancelled: the buzz ends at once
 *   done()         the hold completed: the buzz ends and one strong tap marks the change
 */
export function holdFeel({ haptics = null, vibrate = null, every = FEEL_PULSE_MS, timers = globalThis } = {}) {
  const native = typeof haptics?.impact === "function";
  const buzz = !native && typeof vibrate === "function";
  let timer = 0;
  let buzzing = false;
  const call = (f) => {
    try {
      f()?.catch?.(() => {});
    } catch {}
  };
  const pulse = () => call(() => haptics.impact({ style: "LIGHT" }));
  function stop() {
    if (timer) timers.clearInterval(timer);
    timer = 0;
    if (buzzing) call(() => vibrate(0));
    buzzing = false;
  }
  return {
    start(holdMs = UNMUTE_HOLD_MS) {
      stop();
      if (native) {
        pulse(); // felt at the touch, not one pulse later
        timer = timers.setInterval(pulse, every);
      } else if (buzz) {
        buzzing = true;
        call(() => vibrate(Math.max(1, Math.round(holdMs))));
      }
    },
    stop,
    done() {
      stop();
      if (native) call(() => haptics.impact({ style: "HEAVY" }));
      else if (buzz) call(() => vibrate([0, 70, 120])); // a short gap, then one firm buzz: not the hold's
    },
    get on() {
      return Boolean(timer || buzzing);
    },
  };
}

/** Hint line under the label: what a press does now. */
export function muteHint(muted) {
  return muted ? "Hold to unmute" : "Hold to mute";
}

/**
 * Wire the hold onto the button. opts:
 *   isMuted()        current state
 *   setMuted(on)     the one mute path (app.js setTalkMuted)
 *   activate()       a user gesture happened (unlock audio)
 *   feel             holdFeel(): pulses while held, a strong tap when the hold completes
 *   haptic()         an extra tap when the hold completes (older callers)
 *   holdMs           both ways (tests); else muteMs (default MUTE_HOLD_MS) to mute and
 *                    unmuteMs (default UNMUTE_HOLD_MS) to unmute
 *   log(ev, data)    client log
 * Returns { cancel } (cancel any hold in progress).
 */
export function bindMuteHold(btn, opts = {}) {
  const muteMs = opts.holdMs ?? opts.muteMs ?? MUTE_HOLD_MS;
  const unmuteMs = opts.holdMs ?? opts.unmuteMs ?? UNMUTE_HOLD_MS;
  const now = opts.now ?? (() => performance.now());
  const isMuted = opts.isMuted ?? (() => btn.getAttribute("aria-pressed") === "true");
  const setMuted = opts.setMuted ?? (() => {});
  const activate = opts.activate ?? (() => {});
  const haptic = opts.haptic ?? (() => {});
  const feel = opts.feel ?? { start() {}, stop() {}, done() {} };
  const log = opts.log ?? (() => {});
  // { kind: "pointer" | "key", id, rect, x, y, downAt, to, timer, done }
  let press = null;
  let endedAt = -Infinity;
  let hintTimer = 0;

  btn.style.setProperty("--hold-ms", `${unmuteMs}ms`);
  if (!btn.querySelector(".mute-hold")) {
    const bar = document.createElement("span");
    bar.className = "mute-hold";
    bar.setAttribute("aria-hidden", "true");
    btn.prepend(bar);
  }

  function begin(kind, id, rect, x = null, y = null) {
    if (press) return false;
    const to = !isMuted();
    const holdMs = to ? muteMs : unmuteMs;
    btn.style.setProperty("--hold-ms", `${holdMs}ms`); // the bar fills in this way's time
    // Start from empty even if a drain is still running, so the bar is full exactly at holdMs.
    btn.dataset.holding = "done";
    void btn.offsetWidth; // one style flush at press time, not per frame
    press = { kind, id, rect, x, y, downAt: now(), to, done: false, timer: setTimeout(complete, holdMs) };
    btn.dataset.holding = "on";
    feel.start(holdMs);
    clearHint();
    return true;
  }

  function complete() {
    if (!press || press.done) return;
    press.done = true;
    btn.dataset.holding = "done"; // the bar goes at once: the button itself now shows the new state
    log("mute-hold", { to: press.to, via: press.kind });
    feel.done(); // the buzz ends and the change is felt at once, before the mute's work
    setMuted(press.to);
    haptic();
  }

  function end(cancelled, why = "") {
    if (!press) return;
    clearTimeout(press.timer);
    const early = !press.done;
    if (early) feel.stop();
    const kind = press.kind;
    press = null;
    endedAt = now();
    if (early) delete btn.dataset.holding; // drains (CSS)
    if (early && !cancelled) showHint(kind);
    else if (early) log("mute-hold-cancel", { why });
  }

  function showHint(kind) {
    log("mute-tap-hint", { via: kind });
    clearTimeout(hintTimer);
    btn.dataset.hint = "true";
    hintTimer = setTimeout(clearHint, MUTE_HINT_MS);
  }
  function clearHint() {
    clearTimeout(hintTimer);
    delete btn.dataset.hint;
  }

  const outside = (r, x, y) => x < r.left || x > r.right || y < r.top || y > r.bottom;

  btn.addEventListener("pointerdown", (e) => {
    if (press || e.isPrimary === false || (e.pointerType === "mouse" && e.button !== 0)) return;
    if (!begin("pointer", e.pointerId, btn.getBoundingClientRect(), e.clientX, e.clientY)) return;
    try {
      btn.setPointerCapture(e.pointerId); // moves keep coming here, so sliding off is seen
    } catch {}
  });
  const ours = (e) => press?.kind === "pointer" && e.pointerId === press.id;
  btn.addEventListener("pointermove", (e) => {
    if (!ours(e)) return;
    press.x = e.clientX;
    press.y = e.clientY;
    if (outside(press.rect, e.clientX, e.clientY)) end(true, "left");
  });
  btn.addEventListener("pointerup", (e) => {
    if (!ours(e)) return;
    activate();
    end(outside(press.rect, e.clientX, e.clientY), "left");
  });
  btn.addEventListener("pointercancel", (e) => ours(e) && end(true, "cancel"));
  btn.addEventListener("lostpointercapture", (e) => ours(e) && end(true, "capture"));
  btn.addEventListener("pointerleave", (e) => ours(e) && end(true, "left"));
  btn.addEventListener("selectstart", (e) => e.preventDefault());

  const holdKey = (e) => e.key === "Enter" || (e.code === "Space" && btn.matches(":focus-visible"));
  btn.addEventListener("keydown", (e) => {
    if (!holdKey(e)) return;
    e.preventDefault(); // no native click: the hold decides
    if (!e.repeat) begin("key", e.code, null);
  });
  btn.addEventListener("keyup", (e) => {
    if (press?.kind !== "key" || e.code !== press.id) return;
    e.preventDefault();
    activate();
    end(false);
  });
  btn.addEventListener("blur", () => end(true, "blur"));
  window.addEventListener("blur", () => end(true, "blur"));
  document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && end(true, "hidden"));

  // A finger that went down somewhere else and came up here (the mic held when a voice command
  // muted: the mute button then covers the row under that finger) makes a click here too. It
  // is that other press's, never a toggle (it used to unmute at once).
  let upFromElsewhere = -Infinity;
  const downOn = new Map(); // pointerId -> went down on this button
  document.addEventListener("pointerdown", (e) => downOn.set(e.pointerId, btn.contains(e.target)), true);
  document.addEventListener("pointerup", (e) => {
    if (downOn.get(e.pointerId) === false) upFromElsewhere = now();
    downOn.delete(e.pointerId);
  }, true);
  document.addEventListener("pointercancel", (e) => downOn.delete(e.pointerId), true);

  // A click our own press made (its release) is never a toggle. A click with no press before
  // it is an intentional activation (VoiceOver, element.click(), the desktop menu bar).
  btn.addEventListener("click", (e) => {
    if (press || now() - endedAt < CLICK_AFTER_PRESS_MS) return;
    if (e.detail > 0 && now() - upFromElsewhere < CLICK_AFTER_PRESS_MS) return void log("mute-click-ignored", { why: "another press" });
    activate();
    const to = !isMuted();
    log("mute-click", { to, trusted: e.isTrusted });
    setMuted(to);
  });

  return {
    cancel: () => end(true, "cancel"),
    // A Bluetooth button's hold while muted used to drive this hold and unmute (2026-12-07); since
    // 2026-12-16 it never unmutes: app.js mutedButtonDown runs it on the talk button's buildup
    // (mutedTalkHold) instead. Kept declining for older callers.
    down() {
      return false;
    },
    up() {},
  };
}

/** Is this Space key the talk-back button's own (so the page-wide Space push-to-talk skips it)? */
export function muteOwnsSpace(e) {
  const t = e.target;
  return Boolean(t && t.id === "muteBtn" && t.matches?.(":focus-visible"));
}

/**
 * Muted, the talk button's buildup (the owner, 2026-12-16)
 * The caller feeds the press in (its own pointer
 * handlers) and this times it; the bar is drawn on btn (data-holding, --hold-ms) as on the mute
 * button. opts:
 *   holdMs        default MUTED_TALK_HOLD_MS
 *   begin(p)      the buildup is full and the press is still down: start the talk with this
 *                 press ({ id, x, y, downAt }); from then the caller's own hold has the press
 *   early(why)    let go before the buildup was full (not called for a cancel)
 *   warm()        MUTED_TALK_WARM_MS into the buildup, the press still down: get the mic ready
 *   cool(why)     a warmed press ended without a talk (let go early, cancelled, or begin refused)
 *   feel, log, now
 * Returns { down(p), move(p), up(p), owns(id), cancel(why) }. down({ id, x, y, rect }) starts the
 * buildup (false when one is in progress); move and up return true when the press is still the
 * buildup's (not yet handed over). A move outside rect before the buildup is full cancels it.
 */
export function mutedTalkHold(btn, opts = {}) {
  const holdMs = opts.holdMs ?? MUTED_TALK_HOLD_MS;
  const now = opts.now ?? (() => performance.now());
  const feel = opts.feel ?? { start() {}, stop() {}, done() {} };
  const log = opts.log ?? (() => {});
  const begin = opts.begin ?? (() => false);
  const early = opts.early ?? (() => {});
  const warm = opts.warm ?? (() => {});
  const cool = opts.cool ?? (() => {});
  const warmMs = Math.min(opts.warmMs ?? MUTED_TALK_WARM_MS, holdMs);
  let press = null;
  const warmUp = (p) => {
    if (press !== p || p.warmed) return;
    p.warmed = true;
    try {
      warm();
    } catch (err) {
      log("muted-talk-error", { error: String(err?.message || err) });
    }
  };
  const coolDown = (p, why) => {
    if (!p?.warmed) return;
    try {
      cool(why);
    } catch (err) {
      log("muted-talk-error", { error: String(err?.message || err) });
    }
  };
  if (btn && !btn.querySelector?.(".mute-hold")) {
    const bar = document.createElement("span");
    bar.className = "mute-hold";
    bar.setAttribute("aria-hidden", "true");
    btn.prepend?.(bar);
  }
  const outside = (r, x, y) => Boolean(r) && (x < r.left || x > r.right || y < r.top || y > r.bottom);

  function stop(cancelled, why) {
    const p = press;
    if (!p) return;
    clearTimeout(p.timer);
    clearTimeout(p.warmTimer);
    press = null;
    coolDown(p, cancelled ? why || "cancel" : "early");
    feel.stop();
    delete btn.dataset.holding; // drains (CSS)
    log("muted-talk-hold", { act: cancelled ? "cancel" : "early", why });
    if (!cancelled) early(why);
  }
  function complete() {
    const p = press;
    if (!p) return;
    clearTimeout(p.warmTimer);
    press = null; // handed over: from here the press is the talk's
    btn.dataset.holding = "done";
    feel.done();
    let ok = false;
    try {
      ok = Boolean(begin({ id: p.id, x: p.x, y: p.y, downAt: p.downAt }));
    } catch (err) {
      log("muted-talk-error", { error: String(err?.message || err) });
    }
    if (!ok) coolDown(p, "not begun");
    log("muted-talk-hold", { act: "full", started: ok, warmed: Boolean(p.warmed) });
    delete btn.dataset.holding;
  }
  return {
    down({ id, x = null, y = null, rect = null } = {}) {
      if (press) return false;
      btn.style?.setProperty?.("--hold-ms", `${holdMs}ms`);
      btn.dataset.holding = "done";
      void btn.offsetWidth;
      const p = (press = { id, x, y, rect, downAt: now(), timer: setTimeout(complete, holdMs), warmed: false });
      p.warmTimer = setTimeout(() => warmUp(p), warmMs);
      btn.dataset.holding = "on";
      feel.start(holdMs);
      return true;
    },
    move({ id, x, y }) {
      if (!press || press.id !== id) return false;
      press.x = x;
      press.y = y;
      if (outside(press.rect, x, y)) stop(true, "left");
      return true;
    },
    up({ id, cancel = false, why = "" } = {}) {
      if (!press || press.id !== id) return false;
      stop(cancel, why || (cancel ? "cancel" : "up"));
      return true;
    },
    owns: (id) => Boolean(press && press.id === id),
    cancel: (why = "cancel") => stop(true, why),
  };
}
