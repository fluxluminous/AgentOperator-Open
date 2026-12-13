// mutehold.js: the talk-back button needs a held press, both ways (the owner, 2026-11-18: [the owner's words, omitted]
//
//
// ; then "Hold on both.").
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
// Only this on-screen button holds, and, muted, a Bluetooth talk button held (the same hold
// driven from outside: down/up below, 2026-12-07). Every other way to mute (voice, Settings, button actions,
// MCP, the shell) still goes straight through setTalkMuted, the one mute path.
//
// The bar is CSS: data-holding="on" runs a linear transform transition over --hold-ms, so the
// fill is drawn by the compositor and never moves layout. No per-frame JS.
//
// Felt as well as seen (the owner, 2026-11-19: [the owner's words, omitted]
// ): from the touch until
// the release or the full hold the phone pulses steadily, so an accidental touch is felt at once,
// then one stronger tap as the state changes (holdFeel below). Same both ways.
//
// Muted, one surface that unmutes and talks (the owner, 2026-11-23: [the owner's words, omitted]
//
//
// ). While muted the mic button is not shown and this button is
// the whole row (CSS, .mic-row[data-muted]). The hold to unmute is the same 1.0 s hold. Then:
//
//   let go within MUTE_TALK_GRACE_MS   only unmuted
//   still held at MUTE_TALK_GRACE_MS   the mic's own hold starts (opts.talk.begin: the listening
//                                      sound, the mic button shows Holding), and this press is
//                                      that hold's finger: slides arm cancel, text and confirm
//                                      only as on the mic, and the release sends (opts.talk.end)
//   slide off within the grace         only unmuted (as any slide off: no hint, no talk)
//
// Only a hold that unmutes goes on to talk; a hold that mutes ends at the mute, as before.

export const MUTE_HOLD_MS = 1000;
export const MUTE_HINT_MS = 1400;
// A click this soon after one of our own presses ended is that press's click, never a toggle.
export const CLICK_AFTER_PRESS_MS = 1000;
/** After a hold unmutes, a press still down this much later starts listening; let go sooner and
 * it only unmuted. About a reaction to the strong tap at the change, so a hold meant only to
 * unmute (let go as the bar fills) never opens the mic. */
export const MUTE_TALK_GRACE_MS = 300;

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
    start(holdMs = MUTE_HOLD_MS) {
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
 *   talk             an unmute held on past talkGraceMs talks (the mic's hold), or null:
 *                      begin({ via, id, x, y, downAt })  start it; true when it started
 *                      move({ id, x, y })                the press moved (a slide)
 *                      end({ why, event })               the press ended (released, cancelled)
 *   talkGraceMs      default MUTE_TALK_GRACE_MS
 *   log(ev, data)    client log
 * Returns { cancel } (cancel any hold in progress).
 */
export function bindMuteHold(btn, opts = {}) {
  const holdMs = opts.holdMs ?? MUTE_HOLD_MS;
  const now = opts.now ?? (() => performance.now());
  const isMuted = opts.isMuted ?? (() => btn.getAttribute("aria-pressed") === "true");
  const setMuted = opts.setMuted ?? (() => {});
  const activate = opts.activate ?? (() => {});
  const haptic = opts.haptic ?? (() => {});
  const feel = opts.feel ?? { start() {}, stop() {}, done() {} };
  const log = opts.log ?? (() => {});
  const talk = opts.talk ?? null;
  const graceMs = opts.talkGraceMs ?? MUTE_TALK_GRACE_MS;
  // { kind: "pointer" | "key", id, rect, x, y, downAt, to, timer, done, talkTimer, talking }
  let press = null;
  let endedAt = -Infinity;
  let hintTimer = 0;

  btn.style.setProperty("--hold-ms", `${holdMs}ms`);
  if (!btn.querySelector(".mute-hold")) {
    const bar = document.createElement("span");
    bar.className = "mute-hold";
    bar.setAttribute("aria-hidden", "true");
    btn.prepend(bar);
  }

  function begin(kind, id, rect, x = null, y = null) {
    if (press) return false;
    // Start from empty even if a drain is still running, so the bar is full exactly at holdMs.
    btn.dataset.holding = "done";
    void btn.offsetWidth; // one style flush at press time, not per frame
    press = { kind, id, rect, x, y, downAt: now(), to: !isMuted(), done: false, timer: setTimeout(complete, holdMs) };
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
    const p = press;
    setMuted(p.to);
    haptic();
    // Unmuted with the press still down: held on past the grace, it talks.
    if (talk && p.to === false && press === p && p.kind !== "button") p.talkTimer = setTimeout(talkNow, graceMs);
  }

  function talkNow() {
    if (!press || !press.done || press.talking || isMuted()) return;
    let ok = false;
    try {
      ok = Boolean(talk.begin({ via: press.kind, id: press.id, x: press.x, y: press.y, downAt: press.downAt }));
    } catch (err) {
      log("mute-hold-talk-error", { error: String(err?.message || err) });
    }
    if (!press) return;
    press.talking = ok;
    log("mute-hold-talk", { via: press.kind, started: ok });
  }

  function end(cancelled, why = "", event = null) {
    if (!press) return;
    clearTimeout(press.timer);
    clearTimeout(press.talkTimer);
    const early = !press.done;
    if (early) feel.stop();
    const kind = press.kind;
    const talking = press.talking;
    press = null;
    if (talking) {
      // The talk's own release: sent as the mic's hold would be (a slide armed decides).
      try {
        talk.end({ why: why || (cancelled ? "cancel" : "up"), event });
      } catch (err) {
        log("mute-hold-talk-error", { error: String(err?.message || err) });
      }
    }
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
    if (press.talking) return void talk.move({ id: e.pointerId, x: e.clientX, y: e.clientY }); // the mic's slides, not a slide off
    if (outside(press.rect, e.clientX, e.clientY)) end(true, "left");
  });
  btn.addEventListener("pointerup", (e) => {
    if (!ours(e)) return;
    activate();
    if (press.talking) return void end(false, "up", e);
    end(outside(press.rect, e.clientX, e.clientY), "left");
  });
  // While it talks, a cancel or a lost capture ends the talk as the mic's own finger would.
  btn.addEventListener("pointercancel", (e) => ours(e) && end(true, press.talking ? e.type : "cancel", e));
  btn.addEventListener("lostpointercapture", (e) => ours(e) && end(true, press.talking ? e.type : "capture", e));
  btn.addEventListener("pointerleave", (e) => ours(e) && !press.talking && end(true, "left"));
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
    end(false, press.talking ? "up" : "", e);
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
    // Muted, a Bluetooth button's hold is this button's hold (the owner, 2026-12-07: [the owner's words, omitted]
    //
    // ; buttonmap.js onButton). The same press: the same
    // bar, pulses, 1.0 s and strong tap, the same drain and hint when let go early. It only
    // unmutes: held on past the unmute it does not talk (no stuck button guard covers that talk);
    // let go and hold again to talk. id: that press's own. down: true when the hold began.
    down(id) {
      if (!isMuted() || press) return false;
      return begin("button", id, null);
    },
    up(id, { cancel = false } = {}) {
      if (press?.kind !== "button" || press.id !== id) return;
      end(cancel, cancel ? "link" : "");
    },
  };
}

/** Is this Space key the talk-back button's own (so the page-wide Space push-to-talk skips it)? */
export function muteOwnsSpace(e) {
  const t = e.target;
  return Boolean(t && t.id === "muteBtn" && t.matches?.(":focus-visible"));
}
