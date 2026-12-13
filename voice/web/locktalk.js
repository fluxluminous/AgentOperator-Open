// locktalk.js: the page side of Apple's Push to Talk in the iPhone app
// (voice/ios/native/App/App/PushToTalkLink.swift, Capacitor.Plugins.PushToTalk).
//
// A press of the system Talk button (Lock Screen, Dynamic Island), a wired or CarPlay button,
// or later a Bluetooth ring records natively, to a file. When the page runs it takes the
// recording (claim) and sends it the normal way: same uid, pending bubble, delivery ticks,
// spoken reply. When the page is frozen (phone locked) the app sends it itself under the same
// message id; the page later shows those as his bubbles and follows their delivery.
//
// No switch in a shell that joins by itself (status.auto, 2026-11-12): on whenever a Bluetooth
// button is paired; Settings > Lock screen shows a quiet line and Retry when it could not start
// or he left it from the Lock Screen. lockTalkPath (a synced setting, default on, not in the UI)
// is the internal kill flag, passed to the shell (setPath). Older shells keep their switch,
// Settings > "Lock screen talk button (test)". Without the plugin (desktop) nothing here runs.

export const LOCKTALK_LABEL = "Lock screen talk button (test)";
export const HELLO_MS = 3000;
const TOKEN_KEY = "agentoperator.deviceToken"; // approvals.js keeps it once this device is paired

/** This device's pairing token, for the app's own calls while the page is frozen (replies
 *  pushed to the Lock Screen: PTTReplyPush.swift registers the push token with it). */
export function deviceToken(storage = globalThis.localStorage) {
  try {
    return storage?.getItem(TOKEN_KEY) || "";
  } catch {
    return "";
  }
}
const WINDOW_PAD_MS = 600;

/** The bridge's answer to a bare wake the app sent (proxy.ptt_bare_wake): its turn id. */
export function isWakeTurn(turnId) {
  return typeof turnId === "string" && turnId.startsWith("wake-");
}

/** What the page does now with one native item (pure; tests/locktalk.test.mjs).
 *  claim: take the audio and send it here. release: let the app send it (another session is
 *  open). show-sent: the app sent it; draw his bubble and follow delivery. done: the page
 *  already has it; tell the app to forget it. wait: nothing yet. */
export function itemAction(it, { activeId = null, handled = () => false } = {}) {
  if (!it || !it.uid) return "wait";
  if (it.inflight) return "wait";
  // A bare "Hey <agent>" or "Go to <agent>" the app sent while away: the bridge switched him and
  // sent nothing (proxy.ptt_bare_wake, turn id "wake-..."). No bubble, no second post: forgotten.
  if (it.state === "sent" && isWakeTurn(it.turnId)) return "done";
  const here = !it.sid || it.sid === activeId;
  switch (it.state) {
    case "sent":
      return handled(it.uid) ? "done" : "show-sent";
    case "claimed":
      return handled(it.uid) ? "done" : here ? "claim" : "wait";
    case "recorded":
      if (handled(it.uid)) return "done";
      return here ? "claim" : "release";
    case "failed":
      if (handled(it.uid)) return "done";
      if (it.error === "audio-missing") return "done";
      return here ? "claim" : "wait"; // kept until he opens that session
    case "stale":
      // Left open (no button held, or the app stopped while it recorded): never sent, never
      // claimed. A note with Put back and Delete; it stays in the app until he picks one.
      return handled(it.uid) ? "wait" : "show-stale";
    default:
      return "wait"; // recording, uploading, transcribed, sending: the app is on it
  }
}

/** The note for a kept, unsent recording (pure). why: the app's staleWhy. */
export function staleNote({ ms = 0, why = "" } = {}) {
  const s = Math.round(ms / 1000);
  const len = s >= 90 ? `${Math.round(s / 60)} min` : `${s} s`;
  const head = /stopped while it recorded/.test(why) ? "Recording stopped: the app closed while the mic was open." : "Recording stopped: the mic was left open.";
  return `${head} ${len} kept, not sent.`;
}

/** Int16 little-endian PCM (base64) to Float32 samples. */
export function pcmFromBase64(b64) {
  const bin = typeof atob === "function" ? atob(b64) : Buffer.from(b64, "base64").toString("binary");
  const n = bin.length >> 1;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
    if (v >= 0x8000) v -= 0x10000;
    out[i] = v / 32768;
  }
  return out;
}

/** Talk windows [from, to] (ms): hands-free speech that overlaps one was a lock screen
 *  transmission too, and is not sent twice. */
export class TalkWindows {
  constructor(keep = 20) {
    this.keep = keep;
    this.list = [];
    this.open = null;
  }
  begin(t) {
    this.open = t;
  }
  end(t) {
    if (this.open == null) return;
    this.list.push([this.open, t]);
    this.open = null;
    if (this.list.length > this.keep) this.list.shift();
  }
  overlaps(from, to, pad = WINDOW_PAD_MS) {
    if (this.open != null && to >= this.open - pad) return true;
    return this.list.some(([a, b]) => from <= b + pad && to >= a - pad);
  }
}

/** The reason a join failed, in plain words. */
export function plainError(e) {
  const t = String(e || "");
  if (/denied|notallowed|not allowed|permission|unauthori[sz]ed|declin/i.test(t))
    return "the iPhone did not allow it (a permission was declined; allow the microphone in iOS Settings > Agent Operator, then Retry)";
  if (/entitlement/i.test(t)) return "this build of the app cannot use it";
  return t || "unknown";
}

/** The quiet line of a shell with no switch (status.auto). */
export function autoText(s) {
  if (!s) return "";
  if (s.pathOn === false) return "Lock screen talk is off for now.";
  if (s.userLeft) return "Lock screen talk is off: it was left from the Lock Screen. Retry turns it back on.";
  if (s.joined) return `Lock screen talk is on: hold your button with the phone locked to talk to ${s.target || "Operator"}.`;
  if (!s.enabled) return "Lock screen talk starts when you pair a Bluetooth button.";
  if (s.state === "error" || s.error) return `Lock screen talk could not start: ${plainError(s.error)}.`;
  return "Lock screen talk is starting.";
}

/** lockTalkHoldSec as the shell takes it: 0 (off) to 3600 s, 600 when unset or not a number. */
export function holdSeconds(v) {
  const n = typeof v === "number" ? v : Number.NaN;
  return Number.isFinite(n) ? Math.min(3600, Math.max(0, n)) : 600;
}

/** lockCueMode as the shell takes it: "standard" (default; "vp" recorded silence in the background on
 *  2026-11-18), "vp" or "begin". */
export function cueMode(v) {
  return v === "standard" || v === "begin" || v === "vp" ? v : "standard";
}

/** lockListenGainDb as the shell takes it: a plain gain in dB on the listening tone while a
 *  locked press transmits (0, the in-app level, by default; 0 to 30; same samples, never pitch). */
export function toneGainDb(v) {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? Math.min(30, Math.max(0, n)) : 0;
}

/** Retry is offered: it could not start, or he left it, and the kill flag is on. */
export function canRetry(s) {
  return Boolean(s && s.auto && s.pathOn !== false && !s.joined && (s.userLeft || s.state === "error" || s.error));
}

/** A press of his Bluetooth button finds the channel left from the Lock Screen: the press is his
 *  "yes" again, so the page asks the shell to join (2026-11-18). iOS reports a leave as "user"
 *  also when the AirPods move to another Mac mid-session, and the shell then kept every
 *  minimized press dead until Settings > Retry. Pure; tests/locktalk.test.mjs. */
export function pressRejoins(s) {
  return Boolean(s && s.auto && s.supported !== false && s.pathOn !== false && s.userLeft && !s.joined && (s.buttons ?? 1) > 0);
}
export const PRESS_REJOIN_MS = 15000; // at most one rejoin ask per this long

/** Status line under the switch (older shells). */
export function statusText(s) {
  if (!s) return "";
  if (!s.enabled) return "Off.";
  if (s.state === "error") return `Could not turn on: ${s.error || "unknown"}.`;
  if (s.joined) return `On. Talk to ${s.target || "Operator"} from the Lock Screen.`;
  if (s.error) return `Not on yet: ${s.error}.`;
  return "Turning on...";
}

/**
 * ctx: activeId(), nameOf(sid), clog(ev, data), flash(text), handleUtterance(pcm, uid),
 * showSent({uid, sid, text}), wasSent(uid), settingsCard() (element).
 * Returns null without the plugin.
 */
export function mountLockTalk(ctx, P = globalThis.window?.Capacitor?.Plugins?.PushToTalk) {
  if (!P || typeof P.status !== "function") return null;
  const handled = new Set();
  const busy = new Set();
  const windows = new TalkWindows();
  let status = null;
  let checking = false;
  let again = false;

  const log = (ev, d = {}) => {
    try {
      ctx.clog(ev, d);
    } catch {}
  };

  function renderSettings() {
    const card = ctx.settingsCard?.();
    if (!card) return;
    let sec = card.querySelector("#lockTalkSection");
    if (!status?.supported) return sec?.remove();
    if (status.auto) {
      // No switch. Shown only while Retry is offered (it could not start, or he left it): the
      // owner, 2026-12-12, removed the [the owner's words, omitted] section, which on his phone was only a status
      // line ("that was a yes to all of that"); Retry is the one control it held, so it stays.
      const retry = canRetry(status);
      if (!retry) return sec?.remove();
      if (!sec) {
        sec = document.createElement("section");
        sec.id = "lockTalkSection";
        card.appendChild(sec);
      }
      const html = '<h3>Lock screen</h3><p class="hint" id="lockTalkStatus"></p><button class="btn" id="lockTalkRetry" type="button">Retry</button>';
      if (sec.innerHTML !== html) {
        sec.innerHTML = html;
        sec.querySelector("#lockTalkRetry")?.addEventListener("click", retryJoin);
      }
      sec.querySelector("#lockTalkStatus").textContent = autoText(status);
      return;
    }
    if (!sec) {
      sec = document.createElement("section");
      sec.id = "lockTalkSection";
      sec.innerHTML =
        '<h3>Lock screen</h3><label class="check"><input id="lockTalkToggle" type="checkbox"> ' + LOCKTALK_LABEL + "</label>" +
        '<p class="hint" id="lockTalkStatus"></p>';
      card.appendChild(sec);
      sec.querySelector("#lockTalkToggle").addEventListener("change", (e) => setEnabled(e.target.checked));
    }
    sec.querySelector("#lockTalkToggle").checked = Boolean(status.enabled);
    sec.querySelector("#lockTalkStatus").textContent = statusText(status);
  }

  async function refresh() {
    try {
      status = await P.status();
    } catch {
      status = null;
    }
    // The internal kill flag (lockTalkPath, default on) to a shell that joins by itself.
    const want = ctx.pathOn ? ctx.pathOn() !== false : true;
    if (status?.auto && typeof P.setPath === "function" && status.pathOn !== want) {
      log("ptt-path", { on: want });
      try {
        status = (await P.setPath({ on: want })) || status;
      } catch {}
    }
    // How long the agent stays the channel's speaker after the last use (lockTalkHoldSec,
    // default 600, 0 off), to a shell that knows it: the headset stays with the phone.
    const hold = holdSeconds(ctx.holdSec ? ctx.holdSec() : undefined);
    if (status && typeof P.setHold === "function" && typeof status.holdS === "number" && status.holdS !== hold) {
      log("ptt-hold", { op: "page", seconds: hold });
      try {
        status = (await P.setHold({ seconds: hold })) || status;
      } catch {}
    }
    // How a locked press's engine plays the listening cue (lockCueMode: vp, standard, begin;
    // PTTCueMode in the fourteenth build), to a shell that knows it. Older shells: nothing.
    const mode = cueMode(ctx.cueMode ? ctx.cueMode() : undefined);
    if (status && typeof P.setCue === "function" && typeof status.cueMode === "string" && status.cueMode !== mode) {
      log("ptt-cue-mode", { op: "page", mode });
      try {
        status = (await P.setCue({ mode })) || status;
      } catch {}
    }
    // The tone's level in a transmission (lockListenGainDb), to a shell that reports it (sixteenth build).
    const gain = toneGainDb(ctx.toneGainDb ? ctx.toneGainDb() : undefined);
    if (status && typeof P.setCue === "function" && typeof status.toneGainDb === "number" && status.toneGainDb !== gain) {
      log("ptt-tone-gain", { op: "page", db: gain });
      try {
        status = (await P.setCue({ mode: status.cueMode, toneGainDb: gain })) || status;
      } catch {}
    }
    renderSettings();
    shareAuth();
    return status;
  }

  /** The shell gets the pairing token only while the switch is on ("" when unpaired), and
   *  only when it changed. Older shells have no setAuth: nothing happens. */
  let sharedAuth = null;
  function shareAuth() {
    if (typeof P.setAuth !== "function" || !status?.supported || !status.enabled) return;
    const token = deviceToken();
    if (token === sharedAuth) return;
    sharedAuth = token;
    P.setAuth({ token }).catch(() => (sharedAuth = null));
  }

  async function retryJoin() {
    log("ptt-retry", {});
    try {
      status = await P.retry();
    } catch (e) {
      log("ptt-retry-error", { err: String(e?.message || e).slice(0, 120) });
    }
    renderSettings();
    shareAuth();
  }

  /** A Bluetooth button was pressed (why: down, failed). If he had left the channel, rejoin:
   *  with the app in front it joins now; in the background the shell forgets his "no" and joins
   *  the next time the app comes to the front (PushToTalkLink.sync "active"). */
  let lastRejoin = -Infinity;
  async function pressed(why = "press") {
    if (typeof P.retry !== "function" || Date.now() - lastRejoin < PRESS_REJOIN_MS) return false;
    let s = status;
    try {
      s = (await P.status()) || s;
    } catch {}
    status = s;
    if (!pressRejoins(s)) return false;
    lastRejoin = Date.now();
    log("ptt-press-rejoin", { why, visible: globalThis.document?.visibilityState || "?" });
    try {
      status = (await P.retry()) || status;
    } catch (e) {
      log("ptt-retry-error", { err: String(e?.message || e).slice(0, 120) });
    }
    renderSettings();
    shareAuth();
    return true;
  }

  async function setEnabled(on) {
    const sid = ctx.activeId() || "";
    log("ptt-switch", { on });
    try {
      status = await P.setEnabled({ on, sid, name: sid ? ctx.nameOf(sid) : "" });
    } catch (e) {
      log("ptt-switch-error", { err: String(e?.message || e).slice(0, 120) });
    }
    renderSettings();
    shareAuth();
  }

  async function take(it) {
    busy.add(it.uid);
    try {
      const r = await P.claim({ uid: it.uid });
      if (!r?.ok) return void log("ptt-claim-refused", { state: r?.state || "?" });
      handled.add(it.uid);
      const pcm = pcmFromBase64(r.pcm || "");
      log("ptt-claimed", { ms: r.ms, source: r.source });
      let back = false;
      try {
        // quiet: a button's silent send. "release": the page leaves it to the app after all (a
        // button talk shown on screen that turned out to be another session's, nativehold.js).
        back = (await ctx.handleUtterance(pcm, it.uid, { quiet: Boolean(r.quiet), sid: it.sid || "" })) === "release";
      } finally {
        if (back) {
          handled.delete(it.uid);
          await P.release({ uid: it.uid }).catch(() => {});
        } else await P.done({ uid: it.uid, outcome: ctx.wasSent?.(it.uid) ? "sent" : "handled" }).catch(() => {});
      }
    } catch (e) {
      log("ptt-claim-error", { err: String(e?.message || e).slice(0, 120) });
    } finally {
      busy.delete(it.uid);
    }
  }

  /** Everything the app holds: take, release, show or forget each. */
  async function check() {
    if (checking) return void (again = true);
    checking = true;
    try {
      const r = await P.pending();
      try {
        ctx.items?.(r?.items || []); // a button talk the app records: shown on screen (nativehold.js)
      } catch {}
      for (const it of r?.items || []) {
        if (busy.has(it.uid)) continue;
        let a = itemAction(it, { activeId: ctx.activeId(), handled: (u) => handled.has(u) || Boolean(ctx.wasSent?.(u)) });
        if (a === "release" && ctx.mustClaim?.(it.uid)) a = "claim"; // decided on screen: never the app's to send
        if (a === "claim") await take(it);
        else if (a === "release") {
          log("ptt-release", {});
          await P.release({ uid: it.uid }).catch(() => {});
        } else if (a === "show-sent") {
          handled.add(it.uid);
          try {
            // cued: the status sounds the app played for it while the page was away (StatusCues): not again.
            ctx.showSent({ uid: it.uid, sid: it.sid, text: it.text || "", ...(it.quiet ? { quiet: true } : {}), ...(it.cued?.length ? { cued: it.cued } : {}) });
          } catch (e) {
            log("ptt-show-error", { err: String(e?.message || e).slice(0, 120) });
          }
          await P.done({ uid: it.uid, outcome: "shown" }).catch(() => {});
        } else if (a === "show-stale") {
          handled.add(it.uid);
          log("ptt-stale-shown", { ms: it.ms || 0 });
          try {
            ctx.showStale?.({
              uid: it.uid,
              ms: it.ms || 0,
              why: it.staleWhy || "",
              // Put back: the words (transcribed on the Mac, not sent); Delete: gone for good.
              words: async () => {
                const r = await P.staleWords?.({ uid: it.uid });
                if (!r?.ok) throw new Error(r?.error || "no words");
                return r.text || "";
              },
              forget: () => P.done({ uid: it.uid, outcome: "handled" }).catch(() => {}),
            });
          } catch (e) {
            log("ptt-show-error", { err: String(e?.message || e).slice(0, 120) });
          }
        } else if (a === "done") await P.done({ uid: it.uid, outcome: "handled" }).catch(() => {});
      }
    } catch {
    } finally {
      checking = false;
      if (again) {
        again = false;
        check();
      }
    }
  }

  P.addListener?.("ptt", (ev) => {
    const t = ev?.type;
    // How a talk the app started went: a reply it paused resumes if nothing was said (talkpause.js).
    try {
      ctx.talkEvent?.(ev);
    } catch {}
    if (t === "begin") {
      windows.begin(Date.now());
      ctx.talkBegins?.(); // push to talk and hands-free never run together
      ctx.flash?.("Talking");
    } else if (t === "end") windows.end(Date.now());
    else if (t === "recording" || t === "offer") {
      windows.end(Date.now());
      check();
    } else if (t === "sent" || t === "failed" || t === "stale") check();
    else if (t === "state") {
      status = ev.status || status;
      renderSettings();
    }
  });

  const hello = () => P.hello?.().catch(() => {});
  setInterval(hello, HELLO_MS);
  hello();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    hello();
    refresh();
    check();
  });
  refresh().then((s) => {
    if (s?.enabled && ctx.activeId()) target(ctx.activeId());
    check();
  });

  function target(sid) {
    if (!sid) return;
    P.setTarget?.({ sid, name: ctx.nameOf(sid) }).catch(() => {});
  }

  return {
    /** The open session changed: presses go to it, the channel shows its name. */
    target(sid) {
      target(sid);
      check(); // a recording kept for this session can go now
    },
    check,
    refresh,
    pressed,
    /** Hands-free speech in [from, to] (ms) was a lock screen transmission too. */
    overlaps: (from, to) => windows.overlaps(from, to),
    get status() {
      return status;
    },
  };
}
