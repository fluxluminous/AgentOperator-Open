// buttonmap.js: what each button on a Bluetooth push-to-talk button does (iPhone app only).
//
// The native ButtonLink module (voice/ios/native/App/App/ButtonLink*.swift, plugin
// Capacitor.Plugins.ButtonLink) connects to the buttons he allowed in the Bluetooth lab, turns
// their notifications into "down" and "up" per button, and sends them here while the page runs.
// This file owns the mapping (button -> action), the press versus hold rule, and the Settings
// section. With the page frozen (phone locked) the app acts by itself on the same map, for the
// actions it can do natively (NATIVE_OK below); the rest wait for the page.
//
// Pure parts are node tested (tests/buttonmap.test.mjs). Without the plugin nothing here runs
// and Settings shows nothing.

import { CATALOGUE, TALK_IDS, defaultSlots, pickerGroups, lockedNote as actionNote, defaultPress, okPress, pressFor, pressCountLabel, picksAgent, pressRole, PRESS_COUNTS, MAX_PRESSES, AGENT_PREFIX } from "./buttonactions.js";
import { makeSideKeys, speakingPress, SIDE_HOLD_MS, SIDE_DOWN_GAP_MS } from "./sidekeys.js";
import { deviceGrid, GRID_ID } from "./buttongrid.js";
import { swapTarget, swapRefusal } from "./recentagents.js";
import { resultKind, anyTaken } from "./presssound.js";
import { hasUndoButton, HOLD_BACK_CHOICES, SLIP_WINDOW_DEFAULT_SEC } from "./holdback.js";
import { ButtonGuard, capEnd, STUCK_HOLD_MS, QUIET_AFTER_STUCK_MS } from "./stuckguard.js";
import { NEXT_URGENT } from "./nexturgent.js";
import { AGENT_STEP } from "./agentstep.js";

/** The talk button after you let go, in plain words (Settings). */
export const AFTER_RULE = "After you let go of talk: do nothing and it sends. One quick tap right after: it sends silently (the reply waits, a soft \"shh\"). Two quick taps: it is cancelled, nothing sent. Hold again right away: it is the same message, you talk on and it all goes when you let go (a slipped finger never splits it). A tap a moment later is a normal tap.";

export const BUTTONS_LABEL = "Bluetooth buttons";

/** Press versus hold, one rule for every button:
 *  - A talk action (hold slot) starts recording the moment the button goes down. Released
 *    before MIN_TALK_MS it was a press: the recording is dropped and the press slot runs.
 *  - Any other hold action fires once the button has been down HOLD_MS (a side key's own
 *    gestures: SIDE_HOLD_MS, sidekeys.js).
 *  - The press slot fires on release, when the hold slot did not fire.
 *  With the lock screen talk switch on, talk holds go to Apple Push to Talk natively instead
 *  (ButtonLinkCore.swift ButtonRunner, the same rule); the page then gets "action" events. */
export const MIN_TALK_MS = 600;
export const HOLD_MS = 600;
/** Why 600 and not 350 (2026-11-12, his Pryme BT-PTT-Z-SMART): the button's notifications reach
 *  the phone only on a 390 ms grid (its Bluetooth link's rhythm), so a quick press measures
 *  either 0 ms (down and up in one delivery) or 390 ms (across one), never its real length; a
 *  real hold measures a multiple of 390. Every press and gap in his log was 0, 390 or 780 ms.
 *  At 350 a quick press read as a 0.39 s talk. The line now sits between one step and two. The
 *  recording still starts at the down, so a talk loses nothing. Native: ButtonTiming.minTalkMs. */
export const LINK_STEP_MS = 390;
/** A talk "up" this close to another button's down (native times) is that button, not a release
 *  (the Pryme reports one button at a time). */
export const GHOST_MS = 100;
/** After that button's release, a talk "down" this soon is the device again, not a new talk. */
export const REDOWN_MS = 450;
/** Left and Right together (his Pryme, 2026-11-19 8:22 PM: both downs 0 to 2 ms apart, then the
 *  first key's bit drops about 40 ms later while both are held, the release debounce): a chord,
 *  hands-free on or off; neither key's own gesture runs, nor the first key's phantom up. 80 ms:
 *  twice that 40 ms debounce, far under the link's 390 ms step (a press 390 ms later is a press
 *  of its own). A side key's release that comes sooner than this after its down waits out the
 *  rest of it (a lone press measured 0 ms, down and up in one delivery, waits at most 80 ms). */
export const CHORD_MS = 80;
/** While the page is listening its "listening" copy in the app is renewed this often; the app
 *  forgets one older than ButtonTiming.listeningMaxAgeMs (60 s). */
export const LISTENING_RENEW_MS = 20_000;

/** Multi-press on a talk button (decided natively, ButtonLinkPure.swift PressGrammar): hold =
 *  talk; one press = nothing; n presses (each next down within the gap of the last release)
 *  = pinned agent n - 1; n presses then a hold = that agent, and talk to it. */
// At least one link step and a margin (450): a fast double press on his Pryme measures a 390 ms
// gap, which a 300 or 400 ms setting would split into two single presses.
export const GAP_MS = 450;
export const GAP_MIN_MS = 450;
export const GAP_CHOICES = [450, 500, 600, 700];
export const MAX_PIN_ACTION = 9;
const clampGap = (v) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Math.min(800, Math.max(GAP_MIN_MS, Math.round(Number(v)))) : GAP_MS);

/** Every action a Bluetooth button can have, from the one catalogue (buttonactions.js, the
 *  same table as the Action button's slots and the app's ButtonActionsPure.swift). `slots`:
 *  where it may go (press, hold). `locked`: with the phone locked it works ("yes"), needs the
 *  lock screen talk switch ("switch"), or needs the app open ("no"); `note` says so in plain
 *  words under the picker. */
export const ACTIONS = {};
for (const a of CATALOGUE.actions) {
  if (a.id === "none" || !(a.press || a.hold)) continue;
  ACTIONS[a.id] = { label: a.label, group: a.group, slots: [a.press && "press", a.hold && "hold"].filter(Boolean), locked: a.locked, note: a.note || "", ...(a.n ? { pin: a.n } : {}) };
}
export const TALK_ACTIONS = TALK_IDS;

/** Where "Hold to talk" and "Silent send" go (one choice for every button). */
export const TARGETS = {
  screen: "The session on screen",
  operator: "The operator",
  last: "The session I last spoke to",
};
export const DEFAULT_TARGET = "screen";

/** A clean map: unknown actions, slots and targets dropped. Shape:
 *  { target, gapMs, pv?, devices: { [deviceId]: { name, buttons: { [key]: { press, hold, presses? } } } } }
 *  pv: the press count defaults this map was saved under (PRESS_DEFAULTS_V; see pressDefaultsMap). */
export function normalizeMap(m) {
  const out = { target: DEFAULT_TARGET, gapMs: GAP_MS, devices: {} };
  if (!m || typeof m !== "object") return out;
  if (m.pv === PRESS_DEFAULTS_V) out.pv = PRESS_DEFAULTS_V;
  if (TARGETS[m.target]) out.target = m.target;
  out.gapMs = clampGap(m.gapMs);
  for (const [id, d] of Object.entries(m.devices || {})) {
    if (!id || !d || typeof d !== "object") continue;
    const buttons = {};
    for (const [key, b] of Object.entries(d.buttons || {})) {
      if (!key || !b) continue;
      const hold = okFor(b.hold, "hold") ? b.hold : null;
      const presses = cleanPresses(b.presses, pressRole(hold));
      buttons[key] = {
        press: okFor(b.press, "press") ? b.press : null,
        hold,
        ...(presses ? { presses } : {}),
      };
    }
    out.devices[id] = { name: String(d.name || ""), buttons };
  }
  return out;
}

const okFor = (a, slot) => Boolean(a && ACTIONS[a] && ACTIONS[a].slots.includes(slot));

// Press count defaults, version 2 (the owner, 2026-11-19): a double press picks pinned agent 1, a
// triple pinned agent 2, and so on (buttonactions.js CATALOGUE.defaults.presses, the one place to
// change them). Version 1 (before): a double press swapped to the previous agent. A count left at
// its default is not stored (cleanPresses), so a map saved under version 1 says nothing about its
// double press: it meant "swap". Such a map keeps that, written out ("2": "swap"), the first time
// it is read under version 2 (pressDefaultsMap); a fresh install gets the new defaults. The bridge
// does the same to its stored copies (settings.py migrate_press_defaults) and stamps every map it
// accepts as version 2; the app's copy follows from the page (push).
export const PRESS_DEFAULTS_V = 2;
export const V1_PRESSES = { 2: "swap" }; // what version 1 did where a count was not stored

/** A stored map as read: null (none saved: a fresh install) -> the new defaults; one without pv
 *  (saved before version 2) -> its talk buttons keep version 1's counts, written out. Returns
 *  { map, migrated }. */
export function pressDefaultsMap(raw) {
  if (!raw || typeof raw !== "object") return { map: { ...normalizeMap(null), pv: PRESS_DEFAULTS_V }, migrated: false };
  if (raw.pv === PRESS_DEFAULTS_V) return { map: normalizeMap(raw), migrated: false };
  // Written out on the raw map, before cleanPresses drops what equals the new defaults (a
  // "2": "pin1" he chose under version 1 is the new default now, and stays pin1).
  const r = JSON.parse(JSON.stringify(raw));
  for (const d of Object.values(r.devices || {})) {
    for (const b of Object.values(d?.buttons || {})) {
      if (!b || !TALK_ACTIONS.has(b.hold)) continue;
      const p = b.presses && typeof b.presses === "object" && !Array.isArray(b.presses) ? { ...b.presses } : {};
      for (const [n, a] of Object.entries(V1_PRESSES)) if (!Object.hasOwn(p, n)) p[n] = a;
      b.presses = p;
    }
  }
  return { map: { ...normalizeMap(r), pv: PRESS_DEFAULTS_V }, migrated: true };
}

/** The presses map the app gets (push): every count written out, so an app whose own default
 *  table is older (build 2611191541 and before: a double press swaps) does what the page does. */
export function explicitPresses(presses) {
  const out = {};
  for (let n = 2; n <= MAX_PRESSES; n++) out[String(n)] = pressFor(presses, n);
  return out;
}

/** A button's press counts as stored: {"2": id, ...} for counts 2 to MAX_PRESSES whose choice
 *  is not the default (buttonactions.js defaultPress, by the button's role: a talk button's or a
 *  side button's); null means Nothing. null: all default. */
export function cleanPresses(p, role = "talk") {
  if (!p || typeof p !== "object" || Array.isArray(p)) return null;
  const out = {};
  for (const [k, v] of Object.entries(p)) {
    if (k === "1") {
      // A talk button's single press, set in Settings (B-022): kept as chosen, Nothing (null)
      // included; SINGLE_DEFAULT (the built-in pause, resume or play the latest) is not stored.
      const val = v === "" || v === "none" || v === undefined ? null : v;
      if (role === "talk" && val !== SINGLE_DEFAULT && okPress(val)) out[k] = val;
      continue;
    }
    const n = Number(k);
    if (!Number.isInteger(n) || n < 2 || n > MAX_PRESSES || String(n) !== k) continue;
    const val = v === "" || v === "none" || v === undefined ? null : v;
    if (!okPress(val) || val === defaultPress(n, role)) continue;
    out[k] = val;
  }
  return Object.keys(out).length ? out : null;
}

/** Set what n quick presses of a talk button do (action: an id, "agent:<sid>", or null for
 *  Nothing). Choosing the default stores nothing. Returns a new map. */
export function assignPress(map, deviceId, key, n, action) {
  const m = normalizeMap(map);
  const d = (m.devices[deviceId] ||= { name: "", buttons: {} });
  const b = (d.buttons[key] ||= { press: null, hold: null });
  const v = action === "" || action === "none" || action === undefined ? null : action;
  if (n === 1 && pressRole(b.hold) === "talk") {
    // The talk button's single press (B-022, Dec 5: "Sure, might as well make single press be
    // configurable."): SINGLE_DEFAULT puts the built-in rule back.
    const rest = { ...(b.presses || {}) };
    if (v === SINGLE_DEFAULT) delete rest["1"];
    else if (okPress(v)) rest["1"] = v;
    else return m;
    const presses = cleanPresses(rest, "talk");
    if (presses) b.presses = presses;
    else delete b.presses;
    return m;
  }
  if (!Number.isInteger(n) || n < 2 || n > MAX_PRESSES || !okPress(v)) return m;
  const presses = cleanPresses({ ...(b.presses || {}), [String(n)]: v }, pressRole(b.hold));
  if (presses) b.presses = presses;
  else delete b.presses;
  return m;
}

/** The agent an agent-picking action goes to now, or null (none, or not here). env: { pins:
 *  [{sid, name, voice, speed}] in pin order, current (the talk target now), recent
 *  (recentagents.js), isHere(sid), info(sid) -> {sid, name, voice, speed} | null,
 *  roleAgent(role) for "operator" and "lastSpoke" }. */
export function resolvePick(a, env = {}) {
  if (!a) return null;
  const pins = env.pins || [];
  const isHere = env.isHere || (() => true);
  const info = (sid) => (env.info ? env.info(sid) : null) || null;
  const k = ACTIONS[a]?.pin;
  if (k) return pins[k - 1] || null;
  if (a === "swap") {
    const t = swapTarget(env.recent || [], env.current || null, isHere);
    return t && !t.gone ? info(t.sid) || { sid: t.sid, name: t.name, voice: "", speed: 1 } : null;
  }
  if (a === "operator" || a === "lastSpoke") return env.roleAgent?.(a) || null;
  if (a === "next" || a === "prev") {
    if (!pins.length) return null;
    const d = a === "next" ? 1 : -1;
    const i = pins.findIndex((p) => p.sid === env.current);
    return pins[i < 0 ? (d > 0 ? 0 : pins.length - 1) : (i + d + pins.length) % pins.length];
  }
  if (String(a).startsWith(AGENT_PREFIX)) {
    const sid = a.slice(AGENT_PREFIX.length);
    return isHere(sid) ? info(sid) : null;
  }
  return null;
}

/** The list an older app (no press plan: build 2611181450 and before) counts presses against:
 *  n presses pick entry n - 2. Each count is resolved now (a swap to the agent before the
 *  current one, a pinned agent, one agent); a count that picks nobody holds the current agent
 *  (so later counts keep their places; the page, when awake, does that count's own action).
 *  Trailing counts that pick nobody are left out (the app's "no such agent"). */
export function pressPlan(presses, env = {}) {
  const cur = env.current ? (env.info ? env.info(env.current) : null) : null;
  const items = [];
  for (let n = 2; n <= MAX_PRESSES; n++) {
    const a = pressFor(presses, n);
    const p = picksAgent(a) ? resolvePick(a, env) : null;
    items.push(p ? { p, real: true } : { p: cur, real: false });
  }
  let end = items.length;
  while (end > 0 && !items[end - 1].real) end--;
  const out = [];
  for (let i = 0; i < end && items[i].p; i++) out.push(items[i].p);
  return out;
}

/** The few words when an agent-picking action has nobody to go to (nothing changes). */
export function refusalWords(a, env = {}) {
  if (a === "swap") return swapRefusal(swapTarget(env.recent || [], env.current || null, env.isHere || (() => true)));
  const k = ACTIONS[a]?.pin;
  if (k) return `No pinned agent ${k}.`;
  if (a === "next" || a === "prev") return "No pinned agents yet.";
  if (a === "operator") return "No operator session now.";
  if (a === "lastSpoke") return "No agent has spoken yet.";
  if (String(a || "").startsWith(AGENT_PREFIX)) {
    const sid = a.slice(AGENT_PREFIX.length);
    const name = env.nameOf?.(sid) || (env.recent || []).find((x) => x.sid === sid)?.name;
    return name ? `${name} is not here now.` : "That agent is not here now.";
  }
  return "Nobody to switch to.";
}

/** One press: a talk button's single press, and since 2026-11-19 a tap on the mic button (app.js
 *  micTap;
 *  and the mic tap matches the Bluetooth single press). The reply speaking pauses,
 *  a paused one resumes where it stopped; "nothing" here means neither, and the caller then plays
 *  the latest message (app.js playLatest, 2026-11-30), the soft thud only with no reply. speech: the reply
 *  at the press, "playing" | "paused" | "none". One rule for both inputs, so they cannot drift. */
export function singlePressAct(speech) {
  return speech === "playing" ? "pause" : speech === "paused" ? "resume" : "nothing";
}

/** The talk button's single press is his to set (B-022; the owner, Dec 5, 4:25 PM)
 *  only press and hold stays fixed. Unset (the
 *  default) it is the rule above (singlePressAct, then the latest message); set, it is the action
 *  stored as presses["1"] (an id, "agent:<sid>", or null for Nothing), run like any press count
 *  (runPress). The screen's mic tap follows the same choice. SINGLE_DEFAULT is the picker's value
 *  for "back to the built-in rule" (never stored). */
export const SINGLE_DEFAULT = "default";
export const SINGLE_DEFAULT_LABEL = "Pause, resume or play the latest";
export function singleSet(presses) {
  return Boolean(presses) && typeof presses === "object" && Object.hasOwn(presses, "1");
}

/** What n quick presses of a talk button (or taps of the mic button) do now. The owner, 2026-11-26:
 *  "if you double press while an agent is speaking, it goes to the next message", and in the
 *  afternoon: "Paused should count as not speaking." With next on (the device setting
 *  doublePressNext, off by default since 2026-12-06: DOUBLE_PRESS_NEXT_DEFAULT) and a reply audibly playing at the run's first press (speech
 *  "playing"), a double press is Next message (msgNext), whatever the double press is set to.
 *  Paused, nothing speaking, the setting off, and every other count: what that count is set to
 *  (pressFor). The app does the same with the page frozen (ButtonLinkCore.swift, the run's end). */
// Off by default (the owner, Nov 30)
// Dec 3: "double taps on the button fast
// forward instead of just go straight to the agent or the pinned agent"). A device that turned
// it on keeps it. The bridge (settings.py) and the page's ctx say the same; the iPhone app's own
// copy (ButtonLinkCore.swift) follows what the page sends.
export const DOUBLE_PRESS_NEXT_DEFAULT = false;

export function talkPressAction(presses, n, speech, { next = true } = {}) {
  // Every mode the same (the owner, Dec 17)
  // Lightning round, Flow and One run the counts as mapped. Until
  // then a round forced the double press to its next agent (Dec 5) and the triple press out of the
  // round (Dec 10). The default double press is Next most urgent agent (buttonactions.js
  // defaults.presses); in Flow or a round it runs as the round's skip (runPress).
  return n === 2 && next && speech === "playing" ? "msgNext" : pressFor(presses, n);
}
/** Kept for old callers: no press count is forced to these any more (Dec 17). */
export const RAPID_NEXT = "rapidNext";
export const RAPID_EXIT = "rapidExit";

/** Defaults for a device, modelled on the mic button's swipes: the main button's hold talks
 *  (release sends, the reply is spoken); the second button's press cancels the dictation (as
 *  a swipe up), the third's sends it silently (as a sideways swipe); any further button does
 *  nothing. A single-button device: hold to talk only. The main button is the profile's, or
 *  else the first one. (buttonactions.js defaultSlots; the app uses the same table.) */
export function defaultButtons(buttons = []) {
  return defaultSlots(buttons);
}

/** Every device the app knows gets an entry; known entries keep his choices, new buttons
 *  (one he just learned) get the default. Returns a new map. */
/** The side buttons' defaults changed (the owner, 2026-11-12: the talk button's taps after release
 *  now cancel and send silently, so "these buttons be selectable ... going back or forward"):
 *  second button Cancel -> Go back, third Send silently -> Skip forward. A device whose two side
 *  buttons still hold exactly the old defaults (he never changed them) moves to the new ones;
 *  any change of his stays. Pure: returns { map, moved: [keys] }. */
export const DEFAULTS_KEY = "fleetvoice.buttonDefaultsV";
export const DEFAULTS_V = "2";
export function migrateSideDefaults(map, devices = []) {
  const m = normalizeMap(map);
  const moved = [];
  const OLD = ["cancel", "sendQuiet"];
  const NEW = ["playPrev", "playNext"];
  for (const d of devices) {
    const have = m.devices[d?.id];
    const bs = d?.buttons || [];
    if (!have || bs.length < 3) continue;
    const main = bs.find((b) => b.main) || bs[0];
    const side = bs.filter((b) => b !== main).slice(0, 2);
    const isOld = side.every((b, i) => have.buttons[b.key]?.press === OLD[i] && !have.buttons[b.key]?.hold);
    if (!isOld) continue;
    side.forEach((b, i) => {
      have.buttons[b.key] = { press: NEW[i], hold: null };
      moved.push(b.key);
    });
  }
  return { map: m, moved };
}

/** The side buttons' holds (the owner, 2026-11-19): hold Left = slower, hold Right = faster while a
 *  reply speaks (sidekeys.js). A side button whose hold was never set (Nothing) gets it; a hold
 *  he chose stays, and so does every press. The same two buttons as migrateSideDefaults (the
 *  first two that are not the main one). Pure: returns { map, moved: [keys] }. */
export const DEFAULTS_V3 = "3";
export function migrateSideHolds(map, devices = []) {
  const m = normalizeMap(map);
  const moved = [];
  const NEW = (CATALOGUE.defaults.others || []).map((o) => o.hold);
  for (const d of devices) {
    const have = m.devices[d?.id];
    const bs = d?.buttons || [];
    if (!have || bs.length < 3) continue;
    const main = bs.find((b) => b.main) || bs[0];
    bs.filter((b) => b !== main).slice(0, 2).forEach((b, i) => {
      const cur = have.buttons[b.key];
      if (!cur || cur.hold || !NEW[i] || TALK_ACTIONS.has(NEW[i])) return;
      cur.hold = NEW[i];
      moved.push(b.key);
    });
  }
  return { map: m, moved };
}

/** The defaults moves still due for this page's stored marker (DEFAULTS_KEY), in order. */
export function migrationsDue(marker) {
  const v = Number(marker) || 0;
  return [...(v < 2 ? ["sides"] : []), ...(v < 3 ? ["holds"] : [])];
}

export function withDevices(map, devices = []) {
  const m = normalizeMap(map);
  for (const d of devices) {
    if (!d?.id) continue;
    const have = m.devices[d.id];
    const fresh = defaultButtons(d.buttons || []);
    if (!have) {
      m.devices[d.id] = { name: d.name || "", buttons: fresh };
      continue;
    }
    have.name = d.name || have.name;
    const anyTalk = Object.values(have.buttons).some((b) => TALK_ACTIONS.has(b.hold));
    for (const b of d.buttons || []) {
      if (have.buttons[b.key]) continue;
      // A newly learned button: its default, but hold to talk only if nothing on this device talks yet.
      const f = fresh[b.key] || { press: null, hold: null };
      have.buttons[b.key] = anyTalk && TALK_ACTIONS.has(f.hold) ? { press: null, hold: null } : f;
    }
  }
  return m;
}

/** Set one slot. A talk action is hold only; a press-only action on the hold slot is fine
 *  (held 0.6 s). Returns a new map. */
export function assign(map, deviceId, key, slot, action) {
  const m = normalizeMap(map);
  const d = (m.devices[deviceId] ||= { name: "", buttons: {} });
  const b = (d.buttons[key] ||= { press: null, hold: null });
  if (slot !== "press" && slot !== "hold") return m;
  b[slot] = action && okFor(action, slot) ? action : null;
  return m;
}

/** The session a talk goes to: on screen, the operator, or the one he last spoke to. Falls
 *  back to the session on screen; null with nothing on screen. */
export function resolveTarget(target, { activeId = null, sessions = [], lastSentTo = null, isOperator = () => false } = {}) {
  if (target === "operator") {
    const op = sessions.find((s) => isOperator(s));
    if (op) return op.session_id;
  }
  if (target === "last" && lastSentTo && sessions.some((s) => s.session_id === lastSentTo)) return lastSentTo;
  return activeId || null;
}

/** The next agent for "Next agent": like the edge swipe, but wraps round at the end. */
export function nextSession(list, activeId, ok = () => true) {
  const usable = list.filter(ok);
  if (!usable.length) return null;
  const i = usable.findIndex((s) => s.session_id === activeId);
  return usable[(i + 1) % usable.length] || null;
}

/**
 * The press versus hold rule as a small state machine, per button. Feed it down, up and tick
 * (a timer at HOLD_MS); it returns what to do. Effects:
 *   { do: "talk-begin", action: "talk"|"quiet" }   start recording now
 *   { do: "talk-end" }                               send it
 *   { do: "talk-cancel" }                            drop it, silently (it was a press)
 *   { do: "run", action }                            run a non-talk action
 *   { do: "tick", at }                               call tick(key, at) at that time
 */
export class PressTracker {
  /** multipress: the app decides presses on a talk button (multi-press), so a quick press of
   *  it runs nothing here (older shells: its press slot runs). */
  constructor({ minTalkMs = MIN_TALK_MS, holdMs = HOLD_MS, multipress = false } = {}) {
    this.minTalkMs = minTalkMs;
    this.holdMs = holdMs;
    this.multipress = multipress;
    this.down = new Map(); // key -> { t, talking, held }
  }
  /** b: { press, hold } for this button (null: unassigned). */
  onDown(key, t, b = {}) {
    if (this.down.has(key)) return []; // a repeated down (some buttons resend): ignore
    const s = { t, talking: false, held: false };
    this.down.set(key, s);
    if (TALK_ACTIONS.has(b.hold)) {
      s.talking = true;
      return [{ do: "talk-begin", action: b.hold }];
    }
    if (b.hold) return [{ do: "tick", at: t + this.holdMs }];
    return [];
  }
  /** A press action that acts at the down (Cancel or Send silently on a dictation in progress):
   *  it runs now, and its release runs nothing. */
  onDownNow(key, t, b = {}) {
    if (this.down.has(key) || !b.press) return [];
    this.down.set(key, { t, talking: false, held: false, acted: true });
    return [{ do: "run", action: b.press }];
  }
  tick(key, t, b = {}) {
    const s = this.down.get(key);
    if (!s || s.talking || s.held || !b.hold || TALK_ACTIONS.has(b.hold)) return [];
    if (t - s.t < this.holdMs) return [];
    s.held = true;
    return [{ do: "run", action: b.hold }];
  }
  onUp(key, t, b = {}) {
    const s = this.down.get(key);
    if (!s) return []; // an up without its down (connected mid-press): nothing
    this.down.delete(key);
    if (s.acted) return []; // it ran at its down
    const dur = t - s.t;
    if (s.talking) {
      if (dur >= this.minTalkMs) return [{ do: "talk-end" }];
      const out = [{ do: "talk-cancel" }];
      if (b.press && !this.multipress) out.push({ do: "run", action: b.press });
      return out;
    }
    if (s.held) return [];
    if (b.hold && dur >= this.holdMs) return [{ do: "run", action: b.hold }]; // the tick was late
    return b.press ? [{ do: "run", action: b.press }] : [];
  }
  /** The link dropped: every button is up. Talks in progress end (their words are kept). */
  reset() {
    const out = [];
    for (const s of this.down.values()) if (s.talking) out.push({ do: "talk-end" });
    this.down.clear();
    return out;
  }
}

/**
 * The multi-press grammar of one button, the same as the app's PressGrammar
 * (ButtonLinkPure.swift), with the timing that fits a link that delivers on a grid: a hold is
 * MIN_TALK_MS (600) or longer; presses chain while each next down comes within gapMs of the
 * last release; every down counts, also one whose up came in the same delivery (0 ms).
 * The page runs it only for a shell whose own grammar predates that timing (status().multipress
 * without grammar 2, build 2611120258): there the app read his quick presses as noise (0 ms,
 * under its 20 ms) or holds (390 ms, over its 350 ms), so no double press ever selected.
 * Events: { pressDown, prior } { shortUp, count } { hold, prior } { holdEnd, prior, ms } { presses: n }.
 */
export class PressGrammar {
  constructor({ holdMs = MIN_TALK_MS, gapMs = GAP_MS } = {}) {
    this.holdMs = holdMs;
    this.gapMs = gapMs;
    this.downAt = null;
    this.held = false;
    this.count = 0;
    this.lastUp = null;
  }
  get deadline() {
    if (this.downAt != null) return this.held ? null : this.downAt + this.holdMs;
    if (this.count > 0 && this.lastUp != null) return this.lastUp + this.gapMs;
    return null;
  }
  static pinIndex(n) {
    return n >= 2 ? n - 2 : null;
  }
  down(t) {
    if (this.downAt != null) return [];
    const out = [];
    if (this.count > 0 && this.lastUp != null && t - this.lastUp >= this.gapMs) out.push(...this._end()); // the gap tick came late
    this.downAt = t;
    this.held = false;
    out.push({ pressDown: true, prior: this.count });
    return out;
  }
  up(t) {
    if (this.downAt == null) return [];
    const ms = t - this.downAt;
    this.downAt = null;
    if (this.held || ms >= this.holdMs) {
      const p = this.count;
      const late = !this.held;
      this.held = false;
      this.count = 0;
      this.lastUp = null;
      return [...(late ? [{ hold: true, prior: p }] : []), { holdEnd: true, prior: p, ms }];
    }
    this.count += 1;
    this.lastUp = t;
    return [{ shortUp: true, count: this.count }];
  }
  tick(t) {
    if (this.downAt != null) {
      if (this.held || t - this.downAt < this.holdMs) return [];
      this.held = true;
      return [{ hold: true, prior: this.count }];
    }
    if (this.count > 0 && this.lastUp != null && t - this.lastUp >= this.gapMs) return this._end();
    return [];
  }
  reset() {
    this.downAt = null;
    this.held = false;
    this.count = 0;
    this.lastUp = null;
  }
  _end() {
    const n = this.count;
    this.count = 0;
    this.lastUp = null;
    return [{ presses: n }];
  }
}

/** The release sound for a button's up, from what the press rule did and what the actions
 *  answered (presssound.js): "release" when it was taken, "nothing" when nothing came of it, or
 *  a promise of one. effects: PressTracker's for the up; results: [{ do, r }] from running them;
 *  held: a hold action already ran at HOLD_MS; counted: a quick press of a talk button counts
 *  toward a multi-press (a single one gets its thud when the run ends). */
export function releaseOutcome(effects, results, { held = false, counted = false } = {}) {
  if (held) return "release";
  const kinds = [];
  for (const e of effects) {
    if (e.do === "talk-cancel") kinds.push(counted ? "release" : "nothing");
    else if (e.do === "talk-end" || e.do === "run") {
      const r = results.find((x) => x.e === e)?.r;
      kinds.push(r && typeof r.then === "function" ? r.then(resultKind, () => "nothing") : resultKind(r));
    }
  }
  if (!kinds.length) return "nothing";
  if (kinds.every((k) => typeof k === "string")) return anyTaken(kinds);
  return Promise.all(kinds).then(anyTaken);
}

/** The grammar, in plain words, and the pinned agents in order.
 *  agents: [{ name }] in pin order. */
export function grammarLines(agents = [], { next = true } = {}) {
  const lines = agents.slice(0, 9).map((a, i) => `Pinned agent ${i + 1}: ${a.name || "?"}`);
  const dbl = next ? " While an agent is speaking (not paused), a double press goes to the next message instead (the switch below)." : "";
  return {
    rule: `Hold: talk. One press: unless you change it (Single above), pause the agent speaking, or resume it, otherwise play the latest message. More presses: as set above, the same in Lightning round, Flow and One (by default a double press goes to the next agent, a triple press picks pinned agent 2, four presses pinned agent 3, and so on).${dbl} Presses then a hold: pick that agent and talk to it. A switch says the agent's name.`,
    pins: lines.length ? lines : ["No pinned agents yet: pin some in the sessions list (Pin to top)."],
  };
}

/** A button's name in Settings. The Pryme's two small buttons are Left and Right, as he calls
 *  them (confirmed on his device 2026-11-12: left 0x10, right 0x08); a shell before that names
 *  them Channel up and Channel down. */
export function buttonLabel(b) {
  const old = { "Channel up": "Left", "Channel down": "Right" };
  return old[b?.label] || b?.label || b?.key || "";
}

/** One line under a device in Settings. */
export function deviceLine(d) {
  if (!d) return "";
  const how = { confirmed: "Recognised", guessed: "Recognised (untested profile)", learned: "Learned" }[d.confidence] || "Not recognised: learn its buttons in the Bluetooth lab";
  return `${d.connected ? "Connected" : "Not connected"}. ${how}.`;
}

/** What needs the app open or the lock screen switch, for the hint under the section ("" when
 *  everything he chose works with the phone locked). */
export function lockedNote(map) {
  const used = new Set();
  for (const d of Object.values(normalizeMap(map).devices)) for (const b of Object.values(d.buttons)) [b.press, b.hold].forEach((a) => a && used.add(a));
  const page = [...used].filter((a) => ACTIONS[a]?.locked === "no").map((a) => ACTIONS[a].label);
  const out = [];
  if ([...used].some((a) => ACTIONS[a]?.locked === "switch")) out.push("With the phone locked, talking needs lock screen talk (Settings > Lock screen).");
  if (page.length) out.push(`Only with the app open: ${page.join(", ")}.`);
  return out.join(" ");
}

/** Plain words under one picker ("" when the action works everywhere, or for Nothing). */
export function pickerNote(action) {
  return actionNote(action);
}

/**
 * ctx: activeId(), sessions(), lastSentTo(), isOperator(s), clog(ev, d), flash(text),
 * settingsCard(), saved() (the map changed here: the bridge's copy follows, settings.js),
 * roleAgent(role) -> {sid, name, voice, speed} for "operator" and "lastSpoke" (the app keeps
 * them for a locked press), actions: { talkBegin({ quiet, to }), talkEnd(), talkCancel(),
 * and one function per catalogue action id: send(), sendQuiet(), cancel(), text(), toggle(),
 * stop(), repeat(), next(), prev(), operator(), lastSpoke(), handsfree(), micoff() }; each may
 * answer "" or false when there was nothing to act on (its release sounds the soft thud).
 * sounds: a PressSounds (presssound.js) for the press and release sounds, or none;
 * speech() -> "playing" | "paused" | "none" (the reply, as the transport sees it), and
 * actions.pauseSpeech() / resumeSpeech(): the transport's own pause and resume (the single tap);
 * pressSounds() / setPressSounds(on): the setting (Settings shows it in this section).
 * doublePressNext() / setDoublePressNext(on): while a reply speaks, a double press is the next
 * message (talkPressAction; Settings shows it with the press counts; off unless set on).
 * pauseOtherMedia() / setPauseOtherMedia(on): away from the app, a single tap with another app's
 * media playing pauses it (the app's SingleTap; on unless set off).
 * topReply() / topSid(): the latest message a single press away says, and the session that word
 * is about (sent with no top too).
 * Returns null without the plugin.
 */
export function mountButtonMap(ctx, P = globalThis.window?.Capacitor?.Plugins?.ButtonLink, { now = () => Date.now(), timer = setTimeout } = {}) {
  if (!P || typeof P.status !== "function") return null;
  const KEY = "fleetvoice.buttonMap";
  let migrated = false; // a map saved before the press defaults changed was just written out (pressDefaultsMap)
  let clearParked = false; // the page took the app's parked replies: the next push tells it to forget them
  let map = load();
  let devices = [];
  let supported = false;
  let multipress = false; // the shell decides presses on a talk button (status().multipress)
  // The shell's grammar fits a link that delivers on a grid (status().multipress.grammar >= 2,
  // the next build). Without it the page counts the presses itself (pageGrammar, PressGrammar).
  let nativeGrammar = false;
  // The app reads each press count from the map itself (status().multipress.plan, the next
  // build): it gets the real pins, the recent agents and the named ones. Without it the app
  // counts against one resolved list (pressPlan), sent as its pins.
  let planShell = false;
  // The app pauses another app's media on a single tap away (status().away.pauseOthers): only
  // then is its switch shown (an older app would ignore it).
  let pausesOthers = false;
  // A run of presses the page decided itself (awake): the app's own pick for the same run,
  // which follows at once, is not applied (ms of the decision; 0: none).
  let decided = 0;
  const grammars = new Map(); // key -> { g: PressGrammar, gen, dev } (the page's own count)
  let preview = null; // { key, sid }: a down after n presses talks to pinned agent n - 1
  let pagePick = null; // { sid, at }: the page's own last pick (an old shell's same pick is not applied twice)
  // The single tap rule (the owner, 2026-11-12) on a talk button: one press pauses a reply being
  // spoken, resumes a paused one, and otherwise does nothing (an accidental bump triggers
  // nothing). The run's first down pauses at once (no wait for the gap, no stutter: nothing is
  // ever un-paused mid-gesture); the run's end decides: one press keeps the pause or resumes,
  // two or more stop the reply (an agent is picked), a hold stops it as talking starts. A double
  // press while a reply is playing (not paused) goes to the next message instead, the switch on
  // (talkPressAction, 2026-11-26): no stop first, the next one plays.
  const runs = new Map(); // key -> { speech: "playing" | "paused" | "none", stopped }
  // After a talk's release (holdback.js): taps of the talk button starting inside the hold-back
  // window decide that message: one tap sends it silently, two cancel it. A hold as the first
  // press there is a slipped finger: the same message goes on in it ("join", holdback.js); a
  // hold after taps lets the held one go and talks again. Not the single tap rule, not a pinned agent.
  let after = null; // { key, count, downs }
  let afterGuard = 0; // until (ms): an older shell's pick for the same taps is not applied
  const holdBack = () => ctx.holdBack || null;
  function afterBegin(key) {
    if (after?.key === key) return true;
    const hb = holdBack();
    if (!hb?.windowOpen?.()) return false;
    after = { key, count: 0, downs: 0 };
    hb.extend?.();
    log("button-after", { act: "begin" });
    return true;
  }
  function afterEnd(n) {
    const kind = n === 1 ? "quiet" : "cancel";
    after = null;
    afterGuard = now() + 2000;
    log("button-after", { act: kind, taps: n });
    holdBack()?.act?.(kind);
  }
  function afterHeld(key) {
    if (after?.key !== key) return;
    const join = after.downs <= 1; // the first press in the window, held: a slipped finger
    after = null;
    log("button-after", { act: join ? "join" : "send", why: "hold" });
    // join: the held message goes on in this talk (one message at its release); after taps: the
    // held message goes as it was, the new talk records on.
    holdBack()?.act?.(join ? "join" : "send");
  }
  let picked = null; // { sid, at }: the button's last pick (wins for a moment, and in non-screen modes)
  let pinsSent = "";
  const PICK_KEY = "fleetvoice.buttonPickAt";
  const tracker = new PressTracker();
  // A failing button (stuckguard.js): a hold still down at the stuck hold cap (30 minutes by
  // default; never on silence) is ended and the button ignored until its release; a silent one's
  // multi-presses stay off for a while after. Per device and key.
  const guard = new ButtonGuard();
  const stuckSaid = new Set(); // "device|key": the on-screen line said once
  let lastGuardKey = null; // { sk, at }: the button that moved last (the app's picks carry no key)
  const multiOff = (dev, key) => Boolean(dev && key && guard.multiOff(`${dev}|${key}`, now()));
  // Side keys (a button whose hold does not talk): presses, multi-presses and a hold that may
  // step (sidekeys.js). Their actions run through run() as every button's do.
  const side = makeSideKeys({
    now,
    timer: (fn, ms) => timer(fn, ms), // never as a method (setTimeout needs its own this)
    slots: (dev, key) => slots(dev, key),
    pressFor,
    gapMs: () => map.gapMs,
    holdMs: SIDE_HOLD_MS, // 1000, not the talk key's 600: the ring's taps can read 821 ms (sidekeys.js)
    downGapMs: SIDE_DOWN_GAP_MS,
    act: (dev, key, a, o) => run([{ do: "run", action: a, n: o.presses, ...(o.hold ? { hold: true, step: o.step } : {}) }], dev, key)[0]?.r,
    kind: (r) => resultKind(r),
    sounds: ctx.sounds,
    log: (ev, d) => log(ev, d),
    // A reply speaking or paused in place: Left / Right skip a sentence, whatever the saved press.
    speaking: (dev, key) => speakingPress(sideRole(dev, key), ctx.speech?.() || "none"),
  });
  const log = (ev, d = {}) => {
    try {
      ctx.clog?.(ev, d);
    } catch {}
  };

  function load() {
    let raw = null;
    try {
      raw = JSON.parse(localStorage.getItem(KEY) || "null");
    } catch {}
    const r = pressDefaultsMap(raw);
    if (r.migrated) {
      migrated = true;
      try {
        ctx.clog?.("button-press-defaults", { kept: "v1" }); // at mount, before log() exists
      } catch {}
    }
    return r.map;
  }
  function save() {
    try {
      localStorage.setItem(KEY, JSON.stringify(map));
    } catch {}
    push();
    try {
      ctx.saved?.(); // agents read and set it through the bridge (fleet app_buttons, set_button_action)
    } catch {}
  }
  /** The map as the app gets it: the talk buttons' press counts written out (explicitPresses). */
  function appMap() {
    const m = JSON.parse(JSON.stringify(map));
    const round = roundNow();
    for (const d of Object.values(m.devices)) for (const b of Object.values(d.buttons)) if (TALK_ACTIONS.has(b.hold)) b.presses = roundPresses(explicitPresses(b.presses), round);
    return m;
  }
  /** The round's machinery runs Next most urgent agent now (as its skip): Flow or a Lightning round.
   *  Not in One (single agent mode): there his own counts run, as mapped (the owner, Dec 17, 12:15 PM:
   *  Flow keeps state.rapid.on true in One too, so the page says which face it is (oneOn). */
  function roundPressesOn() {
    return Boolean(ctx.rapidOn?.()) && !ctx.oneOn?.();
  }
  /** Lightning round as the app must see it (the owner, 2026-12-13, about 9:42 AM, home screen:
   *  his double press away
   *  from the app picked the operator, his double press setting, because the app only had his map).
   *  on: the round is on; next: the sid his double press goes to now (rapidSkipTarget), "" none. */
  function roundNow() {
    try {
      if (!roundPressesOn()) return { on: false, next: "" };
      const next = String(ctx.rapidNextSid?.() || "");
      return { on: true, next: next && agentInfo(next) ? next : "" };
    } catch {
      return { on: false, next: "" };
    }
  }
  /** The app's copy of a talk button's counts while the round is on (for the app acting with the
   *  page in the background or the phone locked): a count mapped to Next most urgent agent picks
   *  the round's next agent by name (the app says it; the page follows when it wakes), with nobody
   *  ready Nothing (a reply it paused goes on). Every other count runs as he mapped it (Dec 17;
   *  until then a round forced double to its next and triple to "Lightning round"). */
  function roundPresses(p, round) {
    if (!round.on) return p;
    const out = { ...p };
    // Only counts he mapped to Next most urgent agent (the default double press, Dec 17): away
    // from the app they pick the round's next agent by name (nobody ready: Nothing). Every other
    // count stays as he set it.
    for (const [k, v] of Object.entries(out)) if (v === NEXT_URGENT) out[k] = round.next ? AGENT_PREFIX + round.next : null;
    return out;
  }
  let roundSent = "";
  /** The round went on or off, or its next agent changed: the app's copy follows (once per change). */
  function roundChanged() {
    if (!supported) return;
    const sig = JSON.stringify(roundNow());
    if (sig === roundSent) return;
    roundSent = sig;
    push();
    syncPins(); // the next agent is one the app can pick (setPins agents)
  }
  /** The app keeps a copy, so it can act with the page frozen. The talk target is resolved
   *  here (the app does not know the roster), and so are the operator and the agent that last
   *  spoke (for "Talk to the operator" and "Talk to the agent that last spoke" while locked). */
  function push() {
    const sid = target();
    const agents = {};
    for (const role of ["operator", "lastSpoke"]) {
      try {
        const a = ctx.roleAgent?.(role);
        if (a?.sid) agents[role] = { sid: a.sid, name: String(a.name || ""), voice: a.voice || "", speed: a.speed ?? 1 };
      } catch {}
    }
    // top: the session's latest message as a press here would play it (app.js recordTopReply;
    // until 2026-11-30 the reply topmost on screen), for a single press away with nothing
    // speaking or paused (the app says it; an older app ignores it).
    // topSid (2026-12-03): the session that word is about, also with no top (nothing newer than
    // his last message there): the app stamps it, so a reply it heard away before this word is
    // not "the latest" any more (ButtonLinkCore ReplyRecord.latest; an older app ignores it).
    let top, topSid;
    try {
      top = ctx.topReply?.() || undefined;
      topSid = ctx.topSid?.() || top?.sid || undefined;
    } catch {}
    const clear = clearParked;
    clearParked = false;
    // listening: words are being taken (a "Hey" message...): a single press away from the page
    // only cancels it, no play (the app's ButtonRunner; an older app ignores it).
    listeningSent = { on: listeningNow(), at: now() };
    // The Next message switch applies in every mode (Dec 17: no mode overrides his presses).
    const round = roundNow();
    roundSent = JSON.stringify(round);
    P.setMap?.({ map: appMap(), talkTo: { mode: map.target, sid: sid || "", name: sid ? ctx.nameOf?.(sid) || "" : "" }, agents, pressSounds: soundsOn(), doublePressNext: nextOn(), pauseOtherMedia: othersOn(), holdBackSec: holdBackSecNow(), slipWindowSec: slipSecNow(), listening: listeningSent.on, ...(top ? { top } : {}), ...(topSid ? { topSid } : {}), ...(clear ? { clearParked: true } : {}) }).catch?.(() => {});
  }
  let listeningSent = { on: false, at: 0 };
  /** The page's listening changed (app.js renderMic): the app's copy follows; while on, renewed
   *  every LISTENING_RENEW_MS (the app forgets an old one: a page frozen mid-message). */
  function noteListening() {
    if (!supported) return;
    const on = listeningNow();
    if (on !== listeningSent.on || (on && now() - listeningSent.at > LISTENING_RENEW_MS)) push();
  }
  /** Where a talk goes: a button pick (just made, the screen may still be switching; or kept
   *  while "Talk goes to" is not the screen), else the setting. */
  function target() {
    if (preview && ctx.sessions().some((s) => s.session_id === preview.sid)) return preview.sid;
    const live = picked && ctx.sessions().some((s) => s.session_id === picked.sid);
    if (live && (map.target !== "screen" || now() - picked.at < 3000)) return picked.sid;
    return resolveTarget(map.target, { activeId: ctx.activeId(), sessions: ctx.sessions(), lastSentTo: ctx.lastSentTo?.(), isOperator: ctx.isOperator });
  }
  const asPin = (a) => ({ sid: a.sid, name: String(a.name || ""), voice: a.voice || "", speed: a.speed ?? 1 });
  const pinList = () => (ctx.pinnedAgents?.() || []).map(asPin);
  const isHere = (sid) => {
    try {
      return ctx.isHere ? Boolean(ctx.isHere(sid)) : ctx.sessions().some((s) => s.session_id === sid);
    } catch {
      return false;
    }
  };
  const agentInfo = (sid) => {
    try {
      const a = ctx.agentInfo?.(sid);
      if (a?.sid) return asPin(a);
    } catch {}
    return isHere(sid) ? asPin({ sid, name: ctx.nameOf?.(sid) || "" }) : null;
  };
  const roleAgentNow = (role) => {
    try {
      const a = ctx.roleAgent?.(role);
      return a?.sid ? asPin(a) : null;
    } catch {
      return null;
    }
  };
  /** What resolvePick needs, now. */
  function pickEnv() {
    let recent = [];
    try {
      recent = ctx.recent?.() || [];
    } catch {}
    return { pins: pinList(), current: target(), recent, isHere, info: agentInfo, roleAgent: roleAgentNow };
  }
  /** The press counts of the first talk button the app knows (the older app keeps one list). */
  function mainPresses() {
    for (const d of devices) for (const b of d.buttons || []) {
      const s = slots(d.id, b.key);
      if (TALK_ACTIONS.has(s.hold)) return s.presses || null;
    }
    return null;
  }
  /** The talk button whose press counts the mic button's taps share (2026-11-19: "One map, two
   *  inputs"): the first one connected, else the first one in the map; null: none (defaults). */
  function talkSlots() {
    for (const d of devices) for (const b of d.buttons || []) {
      const s = slots(d.id, b.key);
      if (TALK_ACTIONS.has(s.hold)) return s;
    }
    for (const d of Object.values(map.devices)) for (const s of Object.values(d.buttons)) if (TALK_ACTIONS.has(s.hold)) return s;
    return null;
  }
  /** The pinned agents, in order, to the app (the button counts them with the page frozen).
   *  A press-plan app gets the real pins, the recent agents (a swap) and the named ones (with
   *  their voices, for the spoken name); an older app gets the press counts resolved now. */
  function syncPins() {
    if (!multipress || typeof P.setPins !== "function" || !ctx.pinnedAgents) return;
    let payload;
    try {
      if (planShell) {
        const env = pickEnv();
        const recent = env.recent.map((r) => agentInfo(r.sid)).filter(Boolean);
        const named = new Map();
        for (const d of Object.values(map.devices)) for (const b of Object.values(d.buttons)) {
          for (const v of Object.values(b.presses || {})) {
            if (typeof v === "string" && v.startsWith(AGENT_PREFIX)) {
              const a = agentInfo(v.slice(AGENT_PREFIX.length));
              if (a) named.set(a.sid, a);
            }
          }
        }
        const next = roundNow().next; // the round's next agent, for its double press away (appMap)
        if (next && !named.has(next)) {
          const a = agentInfo(next);
          if (a) named.set(a.sid, a);
        }
        payload = { pins: env.pins, recent, agents: [...named.values()] };
      } else payload = { pins: pressPlan(mainPresses(), pickEnv()) };
    } catch {
      return;
    }
    const j = JSON.stringify(payload);
    if (j === pinsSent) return;
    pinsSent = j;
    log("button-pins", { count: payload.pins.length, plan: planShell || undefined, first: payload.pins[0]?.sid?.slice(0, 8) });
    P.setPins(payload).catch?.(() => (pinsSent = ""));
    renderSettings();
  }
  /** The app picked an agent (multi-press, "Pinned agent K"; or while the page was frozen). */
  async function onSelect(ev) {
    if (ev?.none) {
      log("button-pick", { n: ev.n, none: true });
      return ctx.flash?.(`No pinned agent ${Math.max(1, (ev.n || 2) - 1)}.`);
    }
    if (!ev?.sid) return;
    picked = { sid: ev.sid, at: now() };
    if (!ev.provisional) log("button-pick", { n: ev.n, index: ev.index, say: Boolean(ev.say) });
    try {
      await ctx.actions.select?.({ sid: ev.sid, say: Boolean(ev.say) && !ev.provisional, ...(ev.provisional ? { provisional: true } : {}) });
    } catch {}
    push();
  }
  /** A pick made while the page was frozen: applied on wake, once. Old picks (over 10 min
   *  with nothing applied before on this device) are not. */
  function applyAwayPick(sel) {
    if (!sel?.sid || typeof sel.at !== "number") return;
    let last = 0;
    try {
      last = Number(localStorage.getItem(PICK_KEY) || 0);
    } catch {}
    if (sel.at <= last || (!last && now() - sel.at > 600_000)) return;
    try {
      localStorage.setItem(PICK_KEY, String(sel.at));
    } catch {}
    onSelect({ sid: sel.sid, n: (sel.index ?? 0) + 2, index: sel.index, say: false, away: true });
  }

  const slots = (dev, key) => map.devices[dev]?.buttons?.[key] || { press: null, hold: null };

  /** Runs the effects; returns what the actions answered: [{ e, r }] (r may be a promise). */
  function run(effects, dev, key) {
    const out = [];
    for (const e of effects) {
      log("button-effect", { key, do: e.do, action: e.action });
      try {
        let r;
        if (e.do === "tick") timer(() => run(tracker.tick(key, now(), slots(dev, key)), dev, key), Math.max(0, e.at - now()));
        else if (e.do === "talk-begin") {
          // undo: another button of this device cancels or sends silently, so the talk waits a
          // moment after its release (holdback.js) for that press.
          ctx.actions.talkBegin({ quiet: e.action === "quiet", to: target(), undo: Boolean(multipress || (dev && hasUndoButton(map.devices[dev]?.buttons, key))) });
        } else if (e.do === "talk-end") r = ctx.actions.talkEnd();
        else if (e.do === "talk-cancel") ctx.actions.talkCancel();
        else if (e.do === "run" && ACTIONS[e.action]?.pin) r = pickPin(ACTIONS[e.action].pin);
        else if (e.do === "run" && e.action === "swap") r = pickAction("swap");
        else if (e.do === "run" && ACTIONS[e.action]) {
          log("button-action", { key, action: e.action, fromApp: e.fromApp || undefined });
          // trigger: which device and press ran it (logged by actions that say so, e.g. nextUrgent).
          const press = e.hold ? "hold" : e.n > 1 ? `x${e.n}` : e.fromApp ? "app" : "single";
          r = ctx.actions[e.action]?.({ fromApp: Boolean(e.fromApp), to: target(), trigger: { device: dev || null, key, press }, ...(e.hold ? { hold: true, step: e.step } : {}) });
          r?.catch?.((err) => log("button-error", { key, err: String(err?.message || err).slice(0, 120) }));
        }
        out.push({ e, r });
      } catch (err) {
        log("button-error", { key, err: String(err?.message || err).slice(0, 120) });
        out.push({ e, r: false });
      }
    }
    return out;
  }

  /** "Pinned agent K" with the page awake (the app does it itself when frozen). "" when there is none. */
  function pickPin(k) {
    const a = ctx.pinnedAgents?.()[k - 1];
    if (!a) {
      onSelect({ none: true, n: k + 1 });
      return "";
    }
    onSelect({ sid: a.sid, n: k + 1, index: k - 1, say: true });
    return "picked";
  }

  /** An agent-picking action (a press count, or Swap on any button), with the page awake: the
   *  agent it resolves to now becomes the target, its name said (actions.select). Nobody to go
   *  to: nothing changes, and he hears why (actions.refuse; quiet: a reply was speaking, which
   *  goes on, so the words are only shown). "" when nothing happened (the release thud). */
  function pickAction(a, { speech = "none" } = {}) {
    const env = pickEnv();
    const p = resolvePick(a, env);
    if (!p) {
      const words = refusalWords(a, env);
      log("button-pick", { action: a, none: true });
      if (speech === "playing") ctx.actions.resumeSpeech?.();
      ctx.actions.refuse?.(words, { quiet: speech !== "none" });
      if (!ctx.actions.refuse) ctx.flash?.(words);
      return "";
    }
    // An agent is picked. The reply that was speaking (paused at the run's first down) is not
    // stopped: the switch parks it in its agent's chip from the sentence it was on (app.js
    // selectSession, by "button"), and a swap back offers it again. One speech owner: the name
    // is said next, nothing talks over it.
    onSelect({ sid: p.sid, say: true, action: a });
    return "picked";
  }
  /** n quick presses of a talk button ended, the page awake: what that count is set to.
   *  presses: the counts to use (the mic button's taps use the talk button's, talkSlots). */
  function runPress(dev, key, n, speech, presses = slots(dev, key).presses) {
    const a = talkPressAction(presses, n, speech, { next: nextOn() }); // a double press while a reply plays: the next message
    // Next most urgent agent in Flow or a running round (not One): the round's own skip, so the
    // round keeps its order and stops (Dec 17: the count is his map's, the skip is how it runs).
    const round = a === NEXT_URGENT && roundPressesOn();
    log("button-presses", { key, n, action: a || "none", ...(round ? { rapid: true } : a !== pressFor(presses, n) ? { speaking: true } : {}),
      ...(!round && n === 2 && speech === "playing" ? { nextSwitch: nextOn() } : {}) }); // off: a double press over speech does its set action
    if (round) {
      // The round's skip (as the amber Next and the right-edge swipe). Nobody to go to: the press's
      // nothing-happened sound; a reply the run's first down paused goes on. Next with nobody to go
      // to is the round's end: its own sound when one is chosen (roundend.js, H-046).
      const went = ctx.actions.rapidNext?.();
      if (!went) {
        if (speech === "playing") ctx.actions.resumeSpeech?.();
        if (!ctx.actions.roundEnd?.("button-presses")) ctx.sounds?.nothing?.("lightning round: nobody else waiting");
      }
      return went ? "rapid" : "";
    }
    if (!a) {
      if (speech === "playing") ctx.actions.resumeSpeech?.(); // Nothing: the reply paused at the first down goes on
      else ctx.sounds?.nothing?.("presses: nothing set");
      return "";
    }
    if (picksAgent(a)) return pickAction(a, { speech });
    // Next most urgent agent (nexturgent.js), Next and Previous agent (agentstep.js): their switch
    // ends or parks the reply itself; nobody to go to, it goes on.
    const switches = a === NEXT_URGENT || AGENT_STEP.has(a);
    if (speech !== "none" && !switches && !["playPrev", "playNext", "msgPrev", "msgNext"].includes(a)) ctx.actions.stop?.();
    const out = run([{ do: "run", action: a, n }], dev, key);
    if (switches) {
      const r = out[0]?.r;
      const back = (v) => {
        const k = resultKind(v);
        if (k === "release") return;
        if (speech === "playing") ctx.actions.resumeSpeech?.(); // as the round's next: a reply the press paused goes on
        if (k === "nothing") ctx.sounds?.nothing?.(a === NEXT_URGENT ? "next urgent: nobody waiting" : "agent step: nobody there"); // "end": the round's end sound played already
      };
      if (r && typeof r.then === "function") r.then(back, () => {});
      else back(r);
    } else if (a === "msgNext" && speech === "playing") {
      // No next message (msgNext answers ""): the reply this run's first down paused goes on, as
      // it was before the presses. A next one plays on its own (the play bar's Next).
      const r = out[0]?.r;
      const back = (v) => v === "" && ctx.actions.resumeSpeech?.();
      if (r && typeof r.then === "function") r.then(back, () => {});
      else back(r);
    }
    return out;
  }
  /** The agent n presses would pick now (n presses then a hold talk to it), or null. */
  function previewFor(dev, key, n) {
    if (n < 2 || multiOff(dev, key)) return null;
    const a = pressFor(slots(dev, key).presses, n);
    return picksAgent(a) ? resolvePick(a, pickEnv()) : null;
  }

  // ---- the page's own multi-press count (an old shell; see PressGrammar) ----
  function holdBackSecNow() {
    try {
      return Number(ctx.holdBackSec?.() ?? 0.5);
    } catch {
      return 0.5;
    }
  }
  /** A long talk's slip window (holdback.js slipWindowSec, hidden setting): the app's copy. */
  function slipSecNow() {
    try {
      return Number(ctx.slipWindowSec?.() ?? SLIP_WINDOW_DEFAULT_SEC);
    } catch {
      return SLIP_WINDOW_DEFAULT_SEC;
    }
  }
  function soundsOn() {
    try {
      return ctx.pressSounds ? Boolean(ctx.pressSounds()) : true;
    } catch {
      return true;
    }
  }
  /** The switch: while a reply plays, a double press is the next message (off unless set on). */
  function nextOn() {
    try {
      return ctx.doublePressNext ? ctx.doublePressNext() === true : DOUBLE_PRESS_NEXT_DEFAULT;
    } catch {
      return DOUBLE_PRESS_NEXT_DEFAULT;
    }
  }
  /** The switch: away from the app, a single tap pauses another app's music or video (on unless set off). */
  function othersOn() {
    try {
      return ctx.pauseOtherMedia ? ctx.pauseOtherMedia() !== false : true;
    } catch {
      return true;
    }
  }
  const pageGrammar = (b) => multipress && !nativeGrammar && TALK_ACTIONS.has(b.hold);
  function grammarFor(key, dev) {
    let st = grammars.get(key);
    if (!st) grammars.set(key, (st = { g: new PressGrammar({ gapMs: map.gapMs }), gen: 0, dev }));
    if (dev) st.dev = dev;
    if (st.g.downAt == null && st.g.count === 0) st.g.gapMs = map.gapMs;
    return st;
  }
  /** Words are being taken now (ctx.listening: a "Hey" or tap-started message, a hands-free
   *  utterance, a held talk; not the hold-back moment after a release, which has its own taps). */
  const listeningNow = () => {
    try {
      return Boolean(ctx.listening?.());
    } catch {
      return false;
    }
  };
  const speechNow = () => {
    try {
      return ctx.speech?.() || "none";
    } catch {
      return "none";
    }
  };
  /** The first down of a run on a talk button: a reply being spoken pauses now. Listening then
   *  (a "Hey" message, a hands-free utterance, a held talk): the press is about that, its talk
   *  cancel ends it, and a single press does nothing more (runEnd), the reply left alone. */
  function runStart(key) {
    const speech = speechNow();
    const listening = listeningNow();
    runs.set(key, { speech, stopped: false, listening });
    if (speech === "playing" && !listening) ctx.actions.pauseSpeech?.();
  }
  /** Held past the press line: talking starts. A reply that was playing at the run's first down
   *  pauses for the talk and comes back if nothing is said (actions.talkOver, talkpause.js); one
   *  he had paused before stops. Without talkOver (older pages): it stops, as before. */
  function runHeld(key) {
    const r = runs.get(key);
    if (!r || r.stopped) return;
    r.stopped = true;
    if (r.speech === "none") return;
    if (ctx.actions.talkOver) ctx.actions.talkOver(r.speech);
    else ctx.actions.stop?.();
  }
  /** The run ended with n presses (no hold). Two or more: what that count is set to
   *  (runPress); the app's own pick for the same run is not applied (decided). */
  function runEnd(key, n, dev) {
    const r = runs.get(key) || { speech: "none" };
    runs.delete(key);
    if (n === 1 && r.listening) {
      // It ended the listening (talk-cancel at its release): only that. No play, no resume
      // (the owner, 2026-11-22)
      log("button-tap", { act: "cancel" });
    } else if (n === 1 && singleSet(slots(dev, key).presses)) {
      // His own single press (B-022): run as a press count; a reply the first down paused goes on
      // with Nothing set (runPress).
      decided = now();
      log("button-tap", { act: "set", action: slots(dev, key).presses["1"] || "none" });
      runPress(dev, key, 1, r.speech);
    } else if (n === 1) {
      const act = singlePressAct(r.speech); // the pause itself came at the run's first down (runStart)
      log("button-tap", { act });
      if (act === "resume") ctx.actions.resumeSpeech?.();
      else if (act === "nothing" && !ctx.actions.playTop?.()) ctx.sounds?.nothing("single press"); // nothing speaking or paused: the latest message (app.js playLatest), else the thud
    } else if (n > 1 && multiOff(dev, key)) {
      // The button was just stuck (stuckguard.js): its multi-press runs nothing. A reply the run's
      // first down paused goes on, as with Nothing set; the app's own pick for it is not applied.
      decided = now();
      log("button-guard", { guard: "stuck-hold", key, act: "presses ignored", n });
      if (r.speech === "playing" && !r.listening) ctx.actions.resumeSpeech?.();
    } else if (n > 1) {
      decided = now();
      runPress(dev, key, n, r.speech);
    }
  }
  function grammarEvents(key, evs, dev = grammars.get(key)?.dev) {
    for (const ev of evs) {
      if (ev.pressDown) {
        if (ev.prior === 0 && after?.key !== key) runStart(key);
        const a = previewFor(dev, key, ev.prior);
        preview = a ? { key, sid: a.sid } : null; // n presses then a hold: the talk goes to that agent
      } else if (ev.hold) {
        runHeld(key);
      } else if (ev.holdEnd) {
        runHeld(key);
        runs.delete(key);
        const a = previewFor(dev, key, ev.prior);
        if (a) {
          pagePick = { sid: a.sid, at: now() };
          onSelect({ sid: a.sid, n: ev.prior, say: false }); // the talk went there: it stays the target
        }
      } else if (ev.presses != null) {
        log("button-multipress", { n: ev.presses, by: "page", pins: ctx.pinnedAgents?.().length ?? 0 });
        if (after?.key === key) {
          afterEnd(ev.presses);
          continue;
        }
        runEnd(key, ev.presses, dev);
      }
    }
  }
  function grammarTick(key) {
    const st = grammars.get(key);
    if (!st) return;
    const gen = ++st.gen;
    const at = st.g.deadline;
    if (at == null) return;
    timer(() => {
      if (st.gen !== gen) return;
      grammarEvents(key, st.g.tick(Math.max(now(), at)), st.dev);
      grammarTick(key);
    }, Math.max(0, at - now()));
  }

  /** A button's down or up from the app. Each one is heard at once (presssound.js): the press
   *  sound at the down, at the up the release sound, or the soft thud when nothing came of it. */
  // ---- one button at a time (his Pryme, 2026-11-12, 1:05 PM) ----
  // Holding talk and pressing Left, the device reports Left without the talk bit: "talk up" comes
  // with "Left down", in the same delivery (the page sees Left down, then talk up 40 ms later,
  // the app's release debounce). That up is not a release: the talk stays live and Left acts on
  // it. When Left goes up the talk ends there (late); a talk down the device reports right after
  // (he is still holding) starts nothing.
  let lastSide = null; // { dev, key, t }: the last down of a button that does not talk
  const chordKeys = new Map(); // side key -> device: down in a chord (CHORD_MS), its ups do nothing
  const pendingUps = new Map(); // side key -> timer: a release waiting out the chord window
  let lastTalkUp = null; // { dev, key, t }: the last talk key release taken as one
  const absorbed = new Map(); // side key -> talk key: it decided a talk whose up came first
  /** "left" | "right" | null: which side key this is (buttonLabel: Left and Right on his Pryme). */
  const sideRole = (dev, key) => {
    const b = devices.find((d) => d.id === dev)?.buttons?.find((x) => x.key === key);
    const l = (b ? buttonLabel(b) : "").toLowerCase();
    if (l === "left" || l === "right") return l;
    return key === "ch_up" ? "left" : key === "ch_down" ? "right" : null;
  };
  const ghosts = new Map(); // talk key -> { dev, side }: its up was the side button's down
  const reDownUntil = new Map(); // talk key -> native ms: a down before this is the device again
  const ignoreUp = new Set(); // talk keys whose ignored down's up is ignored too
  const DICTATION = new Set(["cancel", "sendQuiet", "send", "text"]);
  const talkingNow = () => [...tracker.down.values()].some((s) => s.talking);
  const dictating = () => {
    try {
      return talkingNow() || Boolean(ctx.dictating?.());
    } catch {
      return talkingNow();
    }
  };

  // ---- muted: a talk button's hold is the screen's talk button hold in mute (2026-12-16) ----
  // The same buildup, then it talks while down and stays muted (ctx.muteHold: app.js
  // mutedButtonDown/Up; 2026-12-07 to 2026-12-16 it was the mute button's hold and unmuted). Only
  // a button whose hold talks; side keys keep their own gestures. The press is the muted talk's
  // alone: no press or release sound (muted), no single tap rule, and the app's count or pick for
  // it is not applied (muteSkip).
  const muteKeys = new Map(); // "dev|key" -> { key, up }: up null while held, else its release time
  const MUTE_SKIP_MS = 1500; // the app's "presses" and "select" for that run come within this
  function muteDown(dev, key, b) {
    const sk = `${dev}|${key}`;
    const m = muteKeys.get(sk);
    if (m && m.up == null) return true; // a repeated down: the first one stands
    if (m && now() - m.up > map.gapMs) muteKeys.delete(sk); // a new run: the app's count for it is its own
    if (!TALK_ACTIONS.has(b.hold) || tracker.down.has(key) || !ctx.muteHold) return false;
    let ok = false;
    try {
      ok = Boolean(ctx.muteHold.down(sk));
    } catch {}
    if (!ok) return false;
    muteKeys.set(sk, { key, up: null });
    log("button-mute-hold", { key, act: "down" });
    return true;
  }
  function muteUp(dev, key) {
    const m = muteKeys.get(`${dev}|${key}`);
    if (!m || m.up != null) return false;
    m.up = now();
    log("button-mute-hold", { key, act: "up" });
    try {
      ctx.muteHold.up(`${dev}|${key}`);
    } catch {}
    return true;
  }
  /** A press of this run was the mute hold's (key: that button; null: any). */
  function muteSkip(key = null) {
    const t = now();
    for (const [sk, m] of [...muteKeys]) {
      if (m.up != null && t - m.up > MUTE_SKIP_MS) muteKeys.delete(sk);
      else if (!key || m.key === key) return true;
    }
    return false;
  }
  function muteLinkLost() {
    for (const [sk, m] of muteKeys) {
      if (m.up != null) continue;
      m.up = now();
      try {
        ctx.muteHold.up(sk, { cancel: true });
      } catch {}
    }
  }

  /** A button's down or up from the app. Each one is heard at once (presssound.js): the press
   *  sound at the down, at the up the release sound, or the soft thud when nothing came of it. */
  function onButton(ev) {
    const dev = ev?.device;
    const key = ev?.button;
    if (!dev || !key) return;
    const t = typeof ev.t === "number" ? ev.t : now();
    const b = slots(dev, key);
    log("button-event", { key, phase: ev.phase, lagMs: Math.round(now() - t) }); // notification in (native) to here
    const sk = `${dev}|${key}`;
    if (ev.phase === "down" || ev.phase === "up") {
      lastGuardKey = { sk, at: now() };
      const g = guard.event(sk, ev.phase, t);
      if (g.released) log("button-guard", { guard: "stuck-hold", key, act: "released", quietSec: QUIET_AFTER_STUCK_MS / 1000 });
      else if (g.ignore) log("button-guard", { guard: "stuck-hold", key, act: "ignored", phase: ev.phase });
      if (g.ignore) return; // stuck: nothing heard, nothing run, until its release
    }
    const own = pageGrammar(b);
    // The app counts (grammar 2): the page still owns the reply on a talk button's presses.
    const appRuns = multipress && nativeGrammar && TALK_ACTIONS.has(b.hold);
    if (ev.phase === "down") {
      try {
        ctx.buttonPressed?.("down");
      } catch {}
      if (muteDown(dev, key, b)) return; // muted: the muted talk's hold (above)
      if (ghosts.has(key)) {
        ghosts.delete(key); // the device says talk is down again: it never went up
        log("button-ghost", { key, act: "still held" });
        return;
      }
      if (TALK_ACTIONS.has(b.hold) && t <= (reDownUntil.get(key) ?? -Infinity)) {
        reDownUntil.delete(key);
        ignoreUp.add(key);
        log("button-ghost", { key, act: "re-down ignored" });
        return;
      }
      if (tracker.down.has(key) || chordKeys.has(key)) return; // a repeated down: the first one stands
      decided = 0; // a new press: the app's picks from here on are its own
      ctx.sounds?.down(sk);
      if (!TALK_ACTIONS.has(b.hold)) lastSide = { dev, key, t };
      // While the talk key is held, Left sends silently and Right cancels (the owner, 2026-11-19)
      // whatever their own
      // gestures are. Also when the talk up came just before (the device drops the talk bit as a
      // side key goes down, in either order): that up ended the talk into its hold-back moment,
      // which this key now decides, and the talk down the device reports when the side key goes
      // up starts nothing (reDownUntil).
      const sideOf = TALK_ACTIONS.has(b.hold) ? null : sideRole(dev, key);
      const talkUpJust = Boolean(lastTalkUp && lastTalkUp.dev === dev && t >= lastTalkUp.t && t - lastTalkUp.t <= GHOST_MS);
      const overTalk = Boolean(sideOf && (talkingNow() || talkUpJust));
      if (overTalk && !talkingNow()) absorbed.set(key, lastTalkUp.key);
      const pressNow = overTalk ? (sideOf === "left" ? "sendQuiet" : "cancel") : b.press;
      if (overTalk) log("button-over-talk", { key, act: pressNow, order: talkingNow() ? "side first" : "talk up first" });
      // Two side keys down together: the chord (CHORD_MS), hands-free on or off. Not while a
      // talk is held (then each side key acts on the talk).
      if (!TALK_ACTIONS.has(b.hold) && !overTalk && !talkingNow()) {
        const other = [...tracker.down.entries()].find(([k, st]) => k !== key && !st.talking && !st.acted && !TALK_ACTIONS.has(slots(dev, k).hold) && Math.abs(t - st.t) <= CHORD_MS);
        if (other) {
          const [ok, ost] = other;
          tracker.down.delete(ok);
          side.cancel(dev, ok);
          clearTimeout(pendingUps.get(ok));
          pendingUps.delete(ok);
          chordKeys.set(ok, dev);
          chordKeys.set(key, dev);
          log("button-chord", { keys: [ok, key], ms: Math.round(Math.abs(t - ost.t)) });
          const r = ctx.actions.handsfree?.({ fromApp: false });
          r?.catch?.((err) => log("button-error", { key, err: String(err?.message || err).slice(0, 120) }));
          return;
        }
      }
      // Cancel or Send silently while something is being dictated (a live talk, or one waiting
      // out its moment after release): it acts at the down, not a second later at the release.
      if (!TALK_ACTIONS.has(b.hold) && DICTATION.has(pressNow) && (overTalk || dictating())) {
        const effects = tracker.onDownNow(key, t, { ...b, press: pressNow });
        const results = run(effects, dev, key);
        const st = tracker.down.get(key);
        if (st) st.outcome = releaseOutcome(effects, results);
        log("button-at-down", { key, action: pressNow });
        return;
      }
      if (!TALK_ACTIONS.has(b.hold)) {
        // A side key: its own gestures (sidekeys.js). The tracker keeps it as down (and nothing
        // else), so the one-button-at-a-time rules above still see it.
        tracker.onDown(key, t, {});
        side.down(dev, key, t);
        return;
      }
      const tap = multipress && TALK_ACTIONS.has(b.hold) && !multiOff(dev, key) && afterBegin(key); // about the held message
      if (tap) after.downs++;
      if (tap) timer(() => tracker.down.get(key)?.t === t && afterHeld(key), MIN_TALK_MS);
      if (own) grammarEvents(key, grammarFor(key, dev).g.down(t), dev);
      else if (appRuns && !runs.has(key) && !tap) runStart(key);
      if (appRuns) timer(() => tracker.down.get(key)?.t === t && runHeld(key), MIN_TALK_MS);
      run(tracker.onDown(key, t, b), dev, key);
      if (own) grammarTick(key);
      const held = tracker.down.get(key);
      // The cap's timer never keeps a node test alive for 30 minutes (a browser's id has no unref).
      if (held?.talking) timer(() => capCheck(dev, key, held), stuckCapMs())?.unref?.();
    } else if (ev.phase === "up") {
      if (muteUp(dev, key)) return; // the muted talk's release: sends, or the buildup drains
      if (ignoreUp.delete(key)) return; // the device's own re-down, now up: nothing
      if (absorbed.has(key)) {
        // A side key that decided a talk whose up came first: he may still hold talk, which the
        // device reports as a new down right after; that down starts nothing.
        reDownUntil.set(absorbed.get(key), t + REDOWN_MS);
        absorbed.delete(key);
      }
      if (chordKeys.has(key)) {
        // A chord key up (the first key's phantom up too): nothing of its own. The last one up: the release sound.
        chordKeys.delete(key);
        if (![...chordKeys.values()].includes(dev)) ctx.sounds?.up(sk, "release");
        return;
      }
      const st = tracker.down.get(key);
      if (!st) return; // an up without its down: nothing was heard for it either
      if (st.talking && lastSide?.dev === dev && tracker.down.has(lastSide.key) && Math.abs(t - lastSide.t) <= GHOST_MS) {
        ghosts.set(key, { dev, side: lastSide.key });
        log("button-ghost", { key, side: lastSide.key, act: "up is the side button" });
        return;
      }
      if (TALK_ACTIONS.has(b.hold)) lastTalkUp = { dev, key, t };
      if (!TALK_ACTIONS.has(b.hold) && !st.acted && t - st.t < CHORD_MS && ![...ghosts.values()].some((g) => g.side === key)) {
        // So soon after its down that the other key of a chord could still come: wait out the rest.
        pendingUps.set(key, timer(() => {
          pendingUps.delete(key);
          if (tracker.down.get(key) === st) release(dev, key, t, b, st, { sk, own, appRuns, sound: true });
        }, CHORD_MS - (t - st.t)));
        return;
      }
      release(dev, key, t, b, st, { sk, own, appRuns, sound: true });
      // The side button is up: a talk it covered ends now (its action already acted on it).
      for (const [k, g] of [...ghosts]) {
        if (g.dev !== dev || g.side !== key) continue;
        ghosts.delete(k);
        reDownUntil.set(k, t + REDOWN_MS);
        const kb = slots(dev, k);
        const kst = tracker.down.get(k);
        if (kst) release(dev, k, t, kb, kst, { sk: `${dev}|${k}`, own: pageGrammar(kb), appRuns: multipress && nativeGrammar, sound: false });
      }
    }
  }

  /** The stuck hold cap in ms (stuckguard.js; the device setting stuckHoldMin, 30 minutes). */
  function stuckCapMs() {
    let ms = null;
    try {
      ms = Number(ctx.stuckHoldMs?.());
    } catch {}
    return Number.isFinite(ms) && ms > 0 ? ms : STUCK_HOLD_MS;
  }

  /** The stuck hold cap into a talk hold (stuckguard.js), the button still down. Never earlier
   *  and never on silence (the owner, 2026-12-10: he holds while he thinks). Said something: the talk
   *  ends as his release would (app.js buttonTalkEnd "send": his words go whole). Silent all
   *  along: a stuck button, a cancelled hold (app.js buttonTalkStuck: nothing sent, a reply it
   *  paused resumes). Either way the button is ignored until it reports a release. */
  function capCheck(dev, key, st) {
    if (tracker.down.get(key) !== st || !st.talking) return; // released (or another press) meanwhile
    let m = null;
    try {
      m = ctx.holdSilence?.() ?? null;
    } catch {}
    const end = capEnd(m);
    const act = end === "cancel" ? ctx.actions.talkStuck : ctx.actions.talkEnd;
    if (!act) return;
    const heldMs = Math.round(now() - st.t);
    const measured = m ? { via: m.via, voicedMs: m.voicedMs, rmsDb: m.rmsDb } : { via: "none" };
    const sk = `${dev}|${key}`;
    tracker.down.delete(key);
    runs.delete(key);
    grammars.get(key)?.g.reset();
    if (preview?.key === key) preview = null;
    guard.stuck(sk, { quiet: end === "cancel" });
    let r = false;
    try {
      r = act();
    } catch {}
    log("button-guard", { guard: "stuck-hold", key, act: "ended", end, heldMs, ...measured, ended: r || false });
    if (end === "cancel" && !stuckSaid.has(sk)) {
      stuckSaid.add(sk);
      ctx.flash?.("Button: it looks stuck (held with nothing said), so it is ignored until it is let go.");
    } else if (end === "send") {
      ctx.flash?.(`Button: held for ${Math.round(heldMs / 60000)} minutes, so what you said was sent. Let go and hold again to go on.`);
    }
  }

  function release(dev, key, t, b, st, { sk, own, appRuns, sound }) {
    if (!st.acted && !st.talking && !TALK_ACTIONS.has(b.hold)) {
      tracker.onUp(key, t, {});
      const outcome = side.up(dev, key, t);
      if (sound) ctx.sounds?.up(sk, outcome);
      return;
    }
    if (appRuns && t - st.t >= MIN_TALK_MS) (runHeld(key), runs.delete(key)); // a hold: no run end will come
    const effects = tracker.onUp(key, t, b);
    if (own) grammarEvents(key, grammarFor(key, dev).g.up(t), dev);
    const results = run(effects, dev, key);
    if (preview?.key === key) preview = null;
    if (own) grammarTick(key);
    if (!sound) return;
    if (st.acted) return void ctx.sounds?.up(sk, st.outcome ?? "release");
    const counted = multipress && TALK_ACTIONS.has(b.hold); // a quick press counts toward a multi-press
    ctx.sounds?.up(sk, releaseOutcome(effects, results, { held: st.held, counted }));
  }

  // The grid (buttongrid.js): open or not, and its "4 and more" line, kept across re-renders.
  let gridOpen = false;
  let moreOpen = false;
  /** One "Buttons" line that opens, in place, a grid per device: presses and hold per button. */
  function buttonsGridHtml(esc, choices, countChoices, more = "", singleChoices = null) {
    const names = devices.flatMap((d) => (d.buttons || []).map((b) => buttonLabel(b))).filter(Boolean);
    let h = `<details class="bgrid-wrap" id="${GRID_ID}"${gridOpen ? " open" : ""}><summary><span>Buttons</span><span class="bgrid-sum">${esc([...new Set(names)].join(", "))}</span></summary>`;
    devices.forEach((d, di) => {
      h += `<p class="hint"><b>${esc(d.name || "Button")}</b>: ${esc(deviceLine(d))}</p>`;
      const nameOf = (sid) => {
        try {
          return ctx.nameOf?.(sid) || "";
        } catch {
          return "";
        }
      };
      h += deviceGrid({ esc, devIndex: di, devId: d.id, buttons: d.buttons || [], slots: (key) => slots(d.id, key), label: buttonLabel, multipress, choices, countChoices, singleChoices, singleDefault: SINGLE_DEFAULT, singleDefaultLabel: SINGLE_DEFAULT_LABEL, nameOf, moreOpen });
    });
    h += '<p class="hint">Tap a cell to change it. Hold: talking starts at once; other actions after 0.6 s. Send, Send silently and Cancel act on what you are dictating, whichever button started it. "While speaking": on the reply being spoken. With none speaking, Back and Forward go to the previous or next message, and Faster and Slower do nothing.</p>';
    return h + more + "</details>";
  }

  function renderSettings() {
    const card = ctx.settingsCard?.();
    if (!card) return;
    let sec = card.querySelector("#buttonsSection");
    if (!supported) return sec?.remove();
    if (!sec) {
      sec = document.createElement("section");
      sec.id = "buttonsSection";
      card.appendChild(sec);
      sec.addEventListener("change", onChange);
      sec.addEventListener("toggle", (e) => e.target?.id === GRID_ID && (gridOpen = e.target.open), true);
      sec.addEventListener("click", (e) => {
        if (!e.target.closest?.(".bg-more")) return;
        moreOpen = !moreOpen;
        renderSettings();
      });
    }
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
    const opt = (v, label, cur) => `<option value="${esc(v)}"${v === cur ? " selected" : ""}>${esc(label)}</option>`;
    // One picker per slot, the catalogue's actions in its groups (pinned agents 4 to 9 only when chosen).
    const choices = (slot, cur) =>
      opt("", "Nothing", cur || "") +
      pickerGroups(slot, cur)
        .map((g) => `<optgroup label="${esc(g.group)}">${g.items.filter((a) => multipress || !a.n || a.id === cur).map((a) => opt(a.id, a.label, cur)).join("")}</optgroup>`)
        .join("");
    // A press count's picker: the press actions (a pinned agent shows whose it is now), then
    // every agent by name ("One agent"). An agent that is gone stays listed as such.
    const pinNames = (ctx.pinnedAgents?.() || []).map((a) => a.name || "");
    const countChoices = (cur) => {
      const label = (a) => (a.n && pinNames[a.n - 1] ? `${a.label} (${pinNames[a.n - 1]})` : a.label);
      let h = opt("", "Nothing", cur || "") +
        pickerGroups("press", cur)
          .map((g) => `<optgroup label="${esc(g.group)}">${g.items.map((a) => opt(a.id, label(a), cur)).join("")}</optgroup>`)
          .join("");
      let agents = [];
      try {
        agents = ctx.agentChoices?.() || [];
      } catch {}
      const items = agents.map((a) => opt(AGENT_PREFIX + a.sid, a.name || a.sid, cur));
      if (cur && String(cur).startsWith(AGENT_PREFIX) && !agents.some((a) => AGENT_PREFIX + a.sid === cur)) items.push(opt(cur, "An agent that is not here now", cur));
      if (items.length) h += `<optgroup label="One agent">${items.join("")}</optgroup>`;
      return h;
    };
    let html = `<h3>${BUTTONS_LABEL}</h3>`;
    if (!devices.length) html += '<p class="hint">No button yet. Add one under Connect a button.</p>';
    else {
      html += `<div class="voice-row"><label for="buttonsTarget">Talk goes to</label><select id="buttonsTarget">${Object.entries(TARGETS).map(([k, v]) => opt(k, v, map.target)).join("")}</select></div>`;
      // The talk button's rules, the pins and the gap: inside the grid's line (they are about it).
      let more = "";
      if (multipress) {
        const g = grammarLines(ctx.pinnedAgents?.() || [], { next: nextOn() });
        more += `<p class="hint" id="buttonsGrammar">${esc(g.rule)}</p>`;
        more += `<div class="voice-row"><label for="buttonsDoubleNext">While an agent is speaking, a double press goes to the next message</label><input type="checkbox" id="buttonsDoubleNext"${nextOn() ? " checked" : ""}></div>`;
        if (pausesOthers) more += `<div class="voice-row"><label for="buttonsPauseOthers">Outside the app, a single tap pauses music or video from other apps</label><input type="checkbox" id="buttonsPauseOthers"${othersOn() ? " checked" : ""}></div>`;
        more += `<ol class="hint" id="buttonsPins" start="1">${g.pins.map((l) => `<li>${esc(l)}</li>`).join("")}</ol>`;
        more += `<div class="voice-row"><label for="buttonsGap">Presses count together within</label><select id="buttonsGap">${GAP_CHOICES.map((v) => opt(String(v), `${v} ms`, String(map.gapMs))).join("")}</select></div>`;
        more += `<p class="hint" id="buttonsAfter">${esc(AFTER_RULE)}</p>`;
      }
      // The talk button's single press (B-022): the built-in rule first, then every press choice.
      const singleChoices = (cur) => opt(SINGLE_DEFAULT, `${SINGLE_DEFAULT_LABEL} (default)`, cur) + countChoices(cur === SINGLE_DEFAULT ? "\u0000" : cur);
      html += buttonsGridHtml(esc, choices, countChoices, more, singleChoices);
      if (ctx.holdBackSec) {
        const cur = String(ctx.holdBackSec());
        html += `<div class="voice-row"><label for="buttonsHoldBack">Moment to cancel after you let go</label><select id="buttonsHoldBack">${HOLD_BACK_CHOICES.map((v) => opt(String(v), v ? `${v} s` : "Off (send at once)", cur)).join("")}</select></div>`;
      }
      html += `<div class="voice-row"><label for="buttonsSounds">Press and release sounds</label><input type="checkbox" id="buttonsSounds"${soundsOn() ? " checked" : ""}></div>`;
      html += '<p class="hint">A tap when a press and its release are taken; a soft low thud when nothing came of it. Also for Flic buttons.</p>';
      const locked = lockedNote(map);
      if (locked) html += `<p class="hint" id="buttonsLocked">${esc(locked)}</p>`;
    }
    sec.innerHTML = html;
  }

  function onChange(e) {
    const el = e.target;
    if (el.id === "buttonsTarget") {
      map = normalizeMap({ ...map, target: el.value });
      picked = null; // his choice wins over an earlier button pick
    } else if (el.id === "buttonsHoldBack") {
      ctx.setHoldBackSec?.(Number(el.value));
      log("button-holdback-set", { sec: Number(el.value) });
      return;
    } else if (el.id === "buttonsSounds") {
      ctx.setPressSounds?.(Boolean(el.checked));
      log("button-sounds", { on: Boolean(el.checked) });
      push();
      return;
    } else if (el.id === "buttonsDoubleNext") {
      ctx.setDoublePressNext?.(Boolean(el.checked));
      log("button-double-next", { on: Boolean(el.checked) });
      push();
      renderSettings(); // the rule's words follow
      return;
    } else if (el.id === "buttonsPauseOthers") {
      ctx.setPauseOtherMedia?.(Boolean(el.checked));
      log("button-pause-others", { on: Boolean(el.checked) });
      push();
      return;
    } else if (el.id === "buttonsGap") {
      map = normalizeMap({ ...map, gapMs: Number(el.value) });
    } else if (el.dataset?.btn && el.dataset.presses) {
      const [dev, key] = el.dataset.btn.split("|");
      map = assignPress(map, dev, key, Number(el.dataset.presses), el.value || null);
      log("button-presses-set", { key, n: Number(el.dataset.presses), action: String(el.value || "none").startsWith(AGENT_PREFIX) ? "agent" : el.value || "none" });
      save();
      syncPins();
      renderSettings();
      return;
    } else if (el.dataset?.btn) {
      const [dev, key] = el.dataset.btn.split("|");
      map = assign(map, dev, key, el.dataset.slot, el.value || null);
    } else return;
    log("button-map", { target: map.target });
    save();
    syncPins();
    renderSettings();
  }

  async function refresh() {
    try {
      const s = await P.status();
      supported = Boolean(s?.supported);
      devices = Array.isArray(s?.devices) ? s.devices : [];
      multipress = Boolean(s?.multipress) && typeof P.setPins === "function";
      nativeGrammar = Number(s?.multipress?.grammar) >= 2;
      planShell = multipress && Number(s?.multipress?.plan) >= 1;
      pausesOthers = Boolean(s?.away?.pauseOthers); // the app pauses other media on a single tap (2026-12-03 build)
      tracker.multipress = multipress;
      if (multipress) applyAwayPick(s.selection);
      // A fresh web view (storage cleared) takes the app's copy (saved before the press defaults
      // changed: it keeps its old counts, pressDefaultsMap).
      // Replies the app set aside while the page was frozen (a switch away, native 14ba6a4): the
      // page keeps them in their agent's chip; the app then forgets them (clearParked).
      const parked = Array.isArray(s?.parked) ? s.parked : [];
      for (const p of parked) takeParked(p, "status");
      if (parked.length) clearParked = true;
      if (!Object.keys(map.devices).length && s?.map) {
        const r = pressDefaultsMap(s.map);
        map = r.map;
        migrated ||= r.migrated;
      }
    } catch {
      supported = false;
    }
    const before = JSON.stringify(map);
    map = withDevices(map, devices);
    if (devices.length) {
      // Once per device (marker in this page's storage): the old side button defaults move to
      // the new ones, only where he never changed them.
      let marker = null;
      try {
        marker = localStorage.getItem(DEFAULTS_KEY);
      } catch {}
      const due = migrationsDue(marker);
      for (const step of due) {
        const r = step === "sides" ? migrateSideDefaults(map, devices) : migrateSideHolds(map, devices);
        map = r.map;
        if (r.moved.length) log("button-defaults-moved", { step, buttons: r.moved.length });
      }
      if (due.length) {
        try {
          localStorage.setItem(DEFAULTS_KEY, DEFAULTS_V3);
        } catch {}
      }
    }
    if (JSON.stringify(map) !== before || migrated) save();
    else push();
    migrated = false;
    pinsSent = ""; // the app may have relaunched: send the pins again
    syncPins();
    renderSettings();
    return { supported, devices, map, multipress };
  }

  P.addListener?.("button", onButton);
  P.addListener?.("devices", () => refresh());
  /** A reply the app set aside with its place: {sid, turn_id, index, at, by}. */
  const parkedSeen = new Set(); // the app lists them until it hears clearParked: each taken once
  function takeParked(p, from) {
    if (!p?.sid || p.turn_id == null) return;
    const k = `${p.sid}|${p.turn_id}|${p.index ?? 0}|${p.at ?? ""}`;
    if (parkedSeen.has(k)) return;
    parkedSeen.add(k);
    log("button-parked", { from, sid: String(p.sid).slice(0, 8), turn: p.turn_id, index: p.index ?? 0 });
    try {
      ctx.parked?.(p);
    } catch {}
  }
  P.addListener?.("parked", (ev) => {
    takeParked(ev, "event");
    clearParked = true;
    push();
  });
  P.addListener?.("unparked", (ev) => {
    if (!ev?.sid) return;
    log("button-unparked", { sid: String(ev.sid).slice(0, 8), turn: ev.turn_id });
    try {
      ctx.unparked?.(ev); // the app resumed it away: the page's copy goes
    } catch {}
  });
  P.addListener?.("linkLost", () => {
    muteLinkLost(); // a mute hold with no release coming: drained, as a slide off
    side.reset();
    runs.clear();
    if (after) afterHeld(after.key); // the held message goes
    for (const st of grammars.values()) (st.gen++, st.g.reset());
    preview = null;
    run(tracker.reset(), null, "all");
  });
  P.addListener?.("select", (ev) => {
    if (muteSkip()) return void log("button-pick", { skipped: "mute hold", n: ev?.n }); // that run was the mute hold
    // The button that moved last was just stuck (stuckguard.js): the app's pick from
    // its presses is not applied, and the app's copy of the talk target follows the page's again.
    if (lastGuardKey && now() - lastGuardKey.at < 3000 && guard.multiOff(lastGuardKey.sk, now())) {
      log("button-guard", { guard: "stuck-hold", key: lastGuardKey.sk.split("|").pop(), act: "pick ignored", provisional: Boolean(ev?.provisional) });
      return void push();
    }
    // The page decided this run of presses itself (runEnd): the app's pick for it, sent right
    // after its "presses", is not applied (it may be the older app's resolved list, or "none").
    if (!ev?.provisional && decided && now() - decided < 1500) {
      decided = 0;
      return void log("button-pick", { skipped: "page decided", n: ev?.n });
    }
    // An old shell that also counted the same presses: the page's own pick stands, once.
    if (!ev?.provisional && ev?.sid && pagePick?.sid === ev.sid && now() - pagePick.at < 3000) return;
    if (!ev?.provisional && (after || now() < afterGuard)) return void log("button-pick", { skipped: "after-release taps" }); // taps about the held message pick no agent
    onSelect(ev);
  });
  // The app decided (a talk went to Push to Talk, or the page was frozen): it asks the page to run
  // an action too (stop: its reply queue; cancel: an utterance in progress; a press slot).
  // fromApp: the app has already acted on its own recording; the page does only its own part.
  // The app's run end on a talk button (grammar 2, the page awake): the single tap rule here.
  P.addListener?.("presses", (ev) => {
    if (!ev?.button || !(ev.n >= 1)) return;
    if (muteSkip(ev.button)) return void log("button-multipress", { n: ev.n, by: "app", skipped: "mute hold" });
    log("button-multipress", { n: ev.n, by: "app" });
    if (after?.key === ev.button) return afterEnd(ev.n);
    runEnd(ev.button, ev.n, ev.device);
  });
  P.addListener?.("action", (ev) => {
    // An older shell stops the reply at every down of a talk button, before handing the press
    // over: a single tap must pause it instead (the run decides), so that stop is not run here.
    if (ev?.action === "stop" && multipress && TALK_ACTIONS.has(slots(ev.device, ev.button || "").hold)) {
      log("button-stop-skipped", { key: ev.button });
      return;
    }
    if (ev?.action && ACTIONS[ev.action] && !TALK_ACTIONS.has(ev.action)) run([{ do: "run", action: ev.action, fromApp: true }], ev.device, ev.button || "app");
  });
  // A press that could not act (the app also vibrates twice): say why on screen.
  P.addListener?.("failed", (ev) => {
    log("button-failed", { reason: String(ev?.reason || "").slice(0, 120) });
    ctx.flash?.(`Button: ${ev?.reason || "could not act"}.`);
    ctx.buttonPressed?.("failed"); // lock screen talk left: his press asks for it back (locktalk.js pressed)
  });
  document.addEventListener?.("visibilitychange", () => document.visibilityState === "visible" && refresh());
  refresh();

  return {
    refresh,
    /** The session on screen (or the last spoken to) changed: the app's copy of the talk target follows. */
    retarget() {
      push();
      syncPins();
    },
    /** Lightning round's state or next agent may have changed (app.js, its tick and switch). */
    roundChanged,
    /** Where a talk goes now (a button pick, else the setting). */
    currentTarget: () => target(),
    /** Pins or the roster changed: the app's ordered list follows (multi-press). */
    syncPins,
    /** The stored map changed from outside Settings (an agent through the bridge, settings.js):
     *  read again, the app's copy follows, Settings shows it. Saved back only if a device it
     *  did not know yet got its defaults. */
    reload() {
      const loaded = load();
      map = withDevices(loaded, devices);
      if (JSON.stringify(map) !== JSON.stringify(loaded) || migrated) save();
      else push();
      migrated = false;
      syncPins(); // press counts an agent changed: the app's copy follows
      renderSettings();
      log("button-map", { target: map.target, from: "bridge" });
      return map;
    },
    /** The press sounds setting changed (here or through the bridge): the app's copy follows. */
    noteListening,
    soundsChanged() {
      push();
      renderSettings();
    },
    /** The double press next setting changed (here or through the bridge): the app's copy follows. */
    nextChanged() {
      push();
      renderSettings();
    },
    /** The pause other media setting changed (here or through the bridge): the app's copy follows. */
    othersChanged() {
      push();
      renderSettings();
    },
    /** The slip window setting changed (an agent, through the bridge): the app's copy follows. */
    slipChanged() {
      push();
    },
    /** n quick taps of the on-screen mic button ended (app.js micRunEnd, n >= 2): the same press
     *  count as the talk button's, through the same code (runPress). speech: the reply at the
     *  run's first tap ("playing" was paused by that tap, as the button's first down does). */
    micPresses(n, speech = "none") {
      log("mic-presses", { n });
      return runPress(null, "mic", n, speech, talkSlots()?.presses);
    },
    /** The talk button's single press is set in Settings (the mic tap follows it, B-022). */
    singleSet: () => singleSet(talkSlots()?.presses),
    /** How long a run of presses waits for the next one (the same setting for the mic's taps). */
    gapMs: () => map.gapMs,
    onButton, // tests
    get map() {
      return map;
    },
  };
}
