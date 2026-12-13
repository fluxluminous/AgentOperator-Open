// bgvoice.js: the shell speaks for the page while it is away (2026-11-11, background audio).
// The owner: "being able to work while in other apps or while in lock screen is the entire purpose
// of this application". On his phone, every time the page left the foreground without native
// audio running, iOS froze it: the thinking sound, the bridge stream and the reply stopped
// until he came back. With a shell that has Capacitor.Plugins.BgVoice (BgVoice.swift), a page
// going hidden with a turn in flight (or a reply playing, when the page would freeze: see
// keepOnHide, 2026-11-12) hands the turn to the shell: it plays
// the thinking sound, listens to the bridge for the reply, speaks it, and on the return says
// which sentences it spoke, so the page marks them heard and never says them again. While
// handed over, the page itself says nothing (no double voice if WebKit keeps it running).
// Switch (no app update needed): localStorage "fleetvoice.bgVoice" = "off" (or ?bgvoice=0):
// the page keeps everything as before. "fleetvoice.bgSilentHold" = "off": no silent loop after
// the thinking cap (the app may then be suspended before a slow reply arrives).

/** The switch, read each time (pure: get reads localStorage). */
export function bgVoiceOn(get = (k) => localStorage.getItem(k), search = "") {
  try {
    if (/[?&]bgvoice=0\b/.test(search)) return false;
    return get("fleetvoice.bgVoice") !== "off";
  } catch {
    return true;
  }
}

/** Silent loop after the thinking cap (default on). */
export function bgSilentHoldOn(get = (k) => localStorage.getItem(k)) {
  try {
    return get("fleetvoice.bgSilentHold") !== "off";
  } catch {
    return true;
  }
}

/** Is there anything for the shell to do while the page is away? */
export function bgTurnWanted({ awaiting, thinking, playing, queued, muted }) {
  if (muted) return false; // talk-back muted: nothing is said, the thinking sound is off too
  return Boolean(awaiting || thinking || playing || queued);
}

/**
 * Hand over while already away (2026-11-12, report 4)? The page arms the shell as it goes hidden,
 * but only with a turn in flight. At 10:42 the page went hidden idle; his next message went from
 * the lock screen (Action button), and the page, kept awake by the live mic, took the reply
 * itself: nothing was heard for 40 s. Now a page that is hidden hands over at the moment a turn
 * of his starts (why "thinking"), before it would say an automatic reply itself ("speech"), and
 * when the shell took the floor from it because it was not heard ("silent"). Not for what he
 * asked for (a replay, Previous: kind not "reply") or a system line, and not again after the
 * shell refused this absence (the page then speaks as before).
 */
export function bgArmWhileAway({ hidden, usable, armed, refused, why, kind = "reply", system = false, keeping = false }) {
  if (!hidden || !usable || armed || refused) return false;
  // The page kept the reply it was saying at the hide (keepOnHide): the rest of it, and its next
  // sentences, stay with it. Only a page that is not heard hands over ("silent").
  if (keeping && why !== "silent") return false;
  if (why === "speech") return kind === "reply" && !system;
  return why === "thinking" || why === "silent";
}

/** Switch for keepOnHide (default on): localStorage "fleetvoice.keepSpeaking" = "off" (or
 * ?keepspeaking=0) hands a playing reply to the shell at a hide, as before 2026-11-12. */
export function keepSpeakingOn(get = (k) => localStorage.getItem(k), search = "") {
  try {
    if (/[?&]keepspeaking=0\b/.test(search)) return false;
    return get("fleetvoice.keepSpeaking") !== "off";
  } catch {
    return true;
  }
}

/**
 * Keep the reply on the page as it goes hidden (2026-11-12 13:30, his phone)? Handing a reply
 * that is playing or paused to the shell broke it: the page cut its own clip and the shell had
 * to fetch the sentence again (first sound 1.8 to 6.9 s later), a replay was not handed over at
 * all (silence), and between the two the lock screen card went away, so Play in Control Center
 * started Apple Music. A page whose native audio stays up in the background (a live
 * conversation or a live mic: the shell keeps it running, as it spoke whole replies behind the
 * lock screen at 12:35 and 13:28) just goes on: same clip, same voice, same card, paused stays
 * paused. Otherwise (the page would freeze) it hands over as before.
 */
export function keepOnHide({ active, muted, pageAwake, on = true }) {
  return Boolean(on && active && !muted && pageAwake);
}

/**
 * Is this still the kept reply (pure)? Asked when the page would say something while hidden
 * (item: the clip at the gate, which is always in the queue, so "the queue is busy" says nothing
 * there) or when a turn of his starts (no item: the kept reply is still playing or paused).
 * Only the kept turn's own sentences stay; another reply, or his next turn, goes to the shell
 * (2026-11-12, simtest-actionbutton J: every reply that came while kept stayed on the page).
 */
export function keptReply({ kept, keptTurn, active, turn }) {
  if (!kept) return false;
  if (turn === undefined) return Boolean(active);
  return turn != null && turn === keptTurn;
}

/**
 * The kept reply is over (pure): nothing playing or paused, and its turn no longer streaming
 * (a gap between two sentences is not the end). The page then is like any hidden page: a turn
 * of his still in flight goes to the shell's background voice, as at a hide (2026-11-12,
 * simtest-actionbutton J: the page went on with the thinking sound and the reply by itself,
 * which only a page that stays awake can say).
 */
export function keptDone({ hidden, kept, active, keptTurn, openTurn }) {
  if (!hidden || !kept || active) return false;
  return keptTurn == null || openTurn !== keptTurn;
}

/** The kept reply is not heard (pure): a clip that started, is not paused, and whose sound has
 * not been seen for KEPT_SILENT_MS (VoiceCore's render beats). Then it goes to the shell. */
export const KEPT_SILENT_MS = 3000;
export function keptSilent({ hidden, keeping, started, paused, audible, silentMs }) {
  return Boolean(hidden && keeping && started && !paused && !audible && silentMs >= KEPT_SILENT_MS);
}

/** What the page hands over (pure): the queue copies become sentences (only reply sentences,
 * turn and index known; the first may carry the native buffer key and position of the clip
 * that was playing); keys already spoken here are passed so the shell never repeats them. */
export function handoverPayload(f) {
  const items = [];
  (f.queue || []).forEach((it, i) => {
    const m = it.meta || {};
    if (m.turn_id == null || m.index == null || m.replay || m.system) return;
    // A preface ("From earlier:", opts.lead) is voiced as the start of the clip: the shell says
    // it too (it speaks the text it gets; no shell change needed).
    const lead = it.opts?.lead ? `${it.opts.lead} ` : "";
    const x = { turn: String(m.turn_id), index: Number(m.index), text: lead + String(it.text || "") };
    // The Mac's phonemes of the sentence (phonetts.js), when the page has them: the shell keeps
    // them by the sentence's text (an older shell ignores them).
    const ph = f.phonemes?.(String(it.text || ""));
    if (ph) x.ph = ph;
    if (i === 0 && f.clip?.key && f.clip.key.startsWith("blob:")) {
      x.key = f.clip.key;
      x.at = Math.max(0, Number(f.clip.at) || 0);
    }
    items.push(x);
  });
  const turns = new Set(items.map((x) => x.turn));
  if (f.turn) turns.add(String(f.turn));
  const spoken = [...(f.spokenKeys || [])].filter((k) => turns.has(String(k).split(":")[0])).slice(-200);
  return {
    sid: f.sid,
    base: f.base,
    voice: f.voice,
    speed: f.speed,
    rate: f.rate,
    // Side key speed steps while away (BgVoice.sideAct): the speed now, his normal one, and the
    // turn a step was made on (a later turn goes back to normal).
    ...(Number.isFinite(f.speedNow) ? { speedNow: f.speedNow } : {}),
    ...(Number.isFinite(f.normal) ? { normal: f.normal } : {}),
    ...(f.speedReply != null ? { speedReply: String(f.speedReply) } : {}),
    turn: f.turn || undefined,
    awaiting: Boolean(f.awaiting),
    speak: !f.muted,
    quiet: [...(f.quiet || [])].map(String),
    spoken,
    items,
    thinking: f.thinking || undefined,
    capMs: Math.max(0, Math.round(f.capMs ?? 180000)),
    silentHold: f.silentHold !== false,
    live: Boolean(f.live),
    ...(f.speakExternal ? { speakExternal: true } : {}),
    // His messages still on their way ({id, quiet}): while the page is away the shell plays their
    // delivered and failed sounds (StatusCues, ActionTalk.swift; an older shell ignores this).
    ...(f.pending?.length ? { pending: f.pending.map((p) => ({ id: String(p.id), quiet: Boolean(p.quiet) })) } : {}),
  };
}

/** A one-shot status cue of a message (delivered "received", failed "send_failed", the done
 *  "typed", "shh", "send_retry") while the page is hidden: the shell plays it, once per key
 *  across the page and the shell (2026-11-19, the owner: the same sound in or out of the app, never
 *  twice). True: the shell takes it (the page plays nothing). False: the page plays it itself
 *  (in front, no key, an older shell, or not a status cue). */
export function shellTakesCue({ hidden, shellCan, key, name }) {
  return Boolean(hidden && shellCan && key && STATUS_CUES.has(name));
}
export const STATUS_CUES = new Set(["received", "send_failed", "typed", "shh", "send_retry"]);

/** Ask the shell to speak real replies of other turns too (routine-replies, BgVoicePure
 * speakExternal): only when the shell says it can, the session's "Read aloud all replies" is
 * on and the routineUnheard override is not off. Talk-back muted sends speak: false (silent),
 * and the shell drops no-ops and twins itself. */
export function bgSpeakExternal({ shellCan, readAll, routineOn, muted }) {
  return Boolean(shellCan && readAll && routineOn && !muted);
}

/** The link to the shell: armed while the page is away with a turn handed over. */
export class BgVoiceLink {
  constructor({ plugin, log = () => {}, gate = null }) {
    this.plugin = plugin;
    this.log = log;
    this.gate = gate; // () => may the shell speak now (routewatch.js allows("shell"))
    this.armed = false;
    this.armedAt = 0;
    this.held = []; // what the page would have said meanwhile: {text, sid, meta}
    this.items = []; // what it handed over (said again on return unless spoken)
  }

  static available() {
    return Boolean(typeof window !== "undefined" && window.Capacitor?.Plugins?.BgVoice?.arm);
  }

  async arm(payload, queueCopies = []) {
    if (!this.plugin?.arm) return false;
    // The speaker gate (routewatch.js rule 6): never armed to speak while his headset is away.
    if (this.gate && !this.gate()) {
      this.log("bgvoice-arm-held", {});
      return false;
    }
    this.armed = true;
    this.armedAt = Date.now();
    this.held = [];
    this.items = queueCopies;
    try {
      await this.plugin.arm(payload);
      return true;
    } catch (err) {
      this.log("bgvoice-arm-failed", { err: String(err?.message || err) });
      return false;
    }
  }

  /** A stream event while away: the shell may not have it yet (duplicates are dropped there). */
  forward(ev) {
    if (!this.armed || !this.plugin?.sentence) return;
    this.plugin.sentence({ type: ev.type, turn: ev.turn_id ?? null, index: ev.index ?? null, text: ev.text ?? null,
      ...(Array.isArray(ev.ph) ? { ph: ev.ph } : {}) }).catch(() => {});
  }

  /** Back: stop the shell; returns {spoken: ["turn:index"], held, items}. */
  async disarm(why = "visible") {
    if (!this.armed) return null;
    this.armed = false;
    let r = {};
    try {
      r = (await this.plugin.disarm({ why })) || {};
    } catch (err) {
      this.log("bgvoice-disarm-failed", { err: String(err?.message || err) });
    }
    // paused / stopped / skipped: what a system media control (Control Center, lock screen,
    // headset) did while away (NowPlaying.swift); older shells send none of them.
    const out = { spoken: Array.isArray(r.spoken) ? r.spoken : [], held: this.held, items: this.items, finished: r.finished || "", ms: Date.now() - this.armedAt,
      paused: r.paused === true, stopped: r.stopped === true, parked: r.parked === true, skipped: Array.isArray(r.skipped) ? r.skipped.map(String) : [] };
    this.held = [];
    this.items = [];
    return out;
  }
}

/** On return (pure): what to say again, in order: the handed-over items and what the page
 * held, minus what the shell spoke, each sentence once. Stop pressed while away: nothing
 * (the rest stays unheard); turns Next skipped: not theirs. (A pause is the caller's: the
 * rest is queued and held, see app.js bgReturn.) */
export function afterReturn({ spoken, items, held, stopped = false, parked = false, skipped = [] }) {
  // parked (native 14ba6a4): a button switch set the reply aside while away; it waits in its
  // agent's chip (the "parked" event), never said again here by itself.
  if (stopped || parked) return [];
  const skip = new Set((skipped || []).map(String));
  const done = new Set(spoken || []);
  const seen = new Set();
  const again = [];
  for (const it of [...(items || []), ...(held || [])]) {
    const m = it.meta || {};
    const key = m.turn_id != null && m.index != null ? `${m.turn_id}:${m.index}` : null;
    if (m.turn_id != null && skip.has(String(m.turn_id))) continue;
    if (key && (done.has(key) || seen.has(key))) continue;
    if (key) seen.add(key);
    again.push(it);
  }
  return again;
}
