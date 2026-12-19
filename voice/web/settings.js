// settings.js: the page's settings shared through the bridge (GET/PUT /api/settings, bridge
// app/settings.py), so agents can read and set them for the owner and his devices agree.
// (Pure apart from the storage and request functions it is given; node tested.)
//
// localStorage stays the page's own copy: an old bridge (404) or no bridge changes nothing, and
// every read in the app still goes through prefs as before. sync() compares three things per key:
// this device's value, the bridge's, and what the two last agreed on (kept in
// fleetvoice.settingsSync as {v: JSON text, u: the bridge's updated stamp}):
//   - changed here since (or never synced and the bridge has none): pushed to the bridge
//   - else changed on the bridge since (its stamp moved): taken here, and onChange(keys) told;
//     a reset there (value null) removes it here, so the app's default applies
//   - the bridge lost it (a new config folder): pushed again
// The bridge clock stamps every change, so device clocks never decide anything.

export const PREFIX = "fleetvoice.";
export const META_KEY = "fleetvoice.settingsSync";
// The bridge's defaults from its last answer ({key: default}), so a page that starts before the
// first sync still knows them (the userName default is this install's owner name: app.js userName).
export const DEFAULTS_KEY = "fleetvoice.settingsDefaults";

/** Synced keys and their scope kind (the bridge's SCHEMA says the same). */
export const SYNCED = {
  rosterSort: "global",
  rosterOrder: "global", // the Sessions list arranged by hand: sections and rows (roster.js parseArrange; Dec 17); dragging in the list, or arrange_sessions_list
  rosterGrouped: "global", // the Sessions list in buckets (on) or one flat list (off, the default; Dec 17)
  rosterCollapsed: "global", // projects and sections he collapsed (roster.js parseCollapsed), or "none"
  showTest: "global",
  developerMode: "global", // shows the technical items ([data-dev]; devmode.js); off for a new install, on for one that existed (bridge settings.py)
  shareSeenStateWithAgents: "global", // tell agents what he saw or heard (receipts.py); off by default
  showWorkTimer: "global", // the working timer and the stalled / Anthropic trouble sign (workclock.js); off by default
  drivingMode: "global", // driving mode (driving.js): short spoken replies; the phone's motion, a Shortcut or an agent switch it
  drivingAuto: "global", // the phone's motion detector owns drivingMode while on (default; bridge driving.py)
  voicePaceEven: "global", // one speed sounds the same pace in every voice (voicepace.js); on by default
  wakeEndPhrases: "global",
  wakeLeavePhrases: "global",
  userName: "global",
  wakeSendPauseSec: "global",
  wakeSilenceSec: "global",
  wakeNamePauseSec: "global",
  commandWake: "global", // "Hey Command": only a message that starts with it is a command (commands.js)
  sttMode: "device",
  pauseSec: "device",
  viewReturnSec: "global", // seconds his own scroll holds the view before a spoken reply comes back (viewfollow.js)
  scrubHoldMs: "device", // ms a still press on the playing reply holds before the sentence scrub arms; 0: a clear swipe (scrubhold.js)
  scrubBuzz: "device", // how strong the scrub's buzz per sentence is: light, medium, strong (default; scrubhold.js)
  blockCard: "global", // a blocked agent of his as a red card over any session, every mode (blockcard.js, Dec 18)
  blockCardSkip: "global", // agents that are not his: no block card (default "TeamClip, FelixBot")
  blockedVoice: "global", // trial: the system voice says a session is blocked on a prompt, in a gap (blockedvoice.js)
  moveTalkGuardMs: "global", // ms after an automatic move in which a talk press says the new name first if he did not hear it (namefirst.js)
  moveBackSec: "global", // seconds after an automatic move in which a talk press takes him back to his agent; 0: off (moveback.js, Dec 18)
  touchSwitchName: "global", // trial, on by default: a switch by touch says the agent's name first (blindname.js TOUCH)
  updateAnnounce: "global", // "Updating, one moment." and "Updated." said aloud on headphones or a speaker he hears (updatevoice.js); on by default
  menuCardPlain: "global", // trial, off by default: a terminal menu card shows the screen's own words as text (needsyou.js); not in the UI
  explainPrompts: "global", // a fresh helper explains a permission prompt in plain words on the card (bridge explain.py); on by default
  replySummaries: "global", // catch-up summary bubble of three or more unheard replies (pile.js, pileview.js, bridge pilesum.py); off since Dec 10, 2026 at his request; not in the UI
  permissionSummary: "global", // the agent's own description and Claude Code's reason line at the top of a permission card (bridge permsummary.py); on by default; not in the UI
  attentionVoice: "global", // spoken attention requests: on, urgent (only urgent ones) or off (attention.js)
  liveHandoff: "global", // trial: an agent passes him to another session; "next" brings him back (livehandoff.js)
  macDialogCards: "global", // macOS system dialogs waiting on a Mac shown as cards (bridge macdialogs.py, macdialogs.js); on by default since Dec 9
  macDialogPress: "global", // the dialog's own buttons on its card: his tap has Fleet Helper press it (bridge macdialogs.py); on by default
  handoffAuto: "global", // agents may pass him to another agent on their own; off: only when he asks (bridge livehandoff.py)
  grokEnabled: "global", // experiment: agents may ask Grok (fleet grok_ask); off by default; not in the UI
  grokVoicePipe: "global", // experiment: the Grokbot stop pipes push to talk to Grok's own voice (grokvoice.js)
  grokVoiceIn: "global", // the Mac device Grok listens to
  grokVoiceOut: "global", // the Mac device Grok speaks into
  grokFleetView: "global", // experiment: the Grok Bot app may read the fleet, read only (fleet/grokview.py); off by default; not in the UI
  grokPrivateAgents: "global", // agents the Grok fleet view shows by name and state only (fleet/grokview.py)
  somedayReview: "global", // how often someday items come back to him in the weekly review: monthly (default), weekly, never (fleet/reviewlists.py)
  feedbackSession: "global", // who gets his feedback notes (a hold on the agent's name in the header; feedback.js, bridge feedback.py); empty: the hold does nothing; not in the UI
  fastAck: "global", // the quick acknowledgement: one short line in the agent's voice the moment he sends (bridge fastack.py, fastack.js); on by default
  fastAckDelayMs: "global", // the quick line waits at least this long after his send (bridge fastack.py floor_ms, default 1500); not in the UI
  noticeFreshSec: "global", // a notice with something new sits on top this many seconds, then takes its priority place (noticemotion.js; default 20, 0 off); not in the UI
  noticeOrder: "global", // the notices' order: line (default: next's order, nextline.js), recent (newest first, only the newest shown) or priority (as before; noticeorder.js); not in the UI
  rapidFire: "global", // Lightning round (first called rapid fire mode): the app takes him from one agent that has something for him to the next (rapidfire.js); off by default
  flowDefault: "global", // Flow is the default (flow.js, Dec 15): the round's moves with no priming, the bell, the one-minute carry; off: the bolt as before; not in the UI
  flowStayWaitSec: "global", // Flow: seconds it waits for the agent's answer after his send (default 8, 0 to 60; flow.js TUNING), Settings > Agents and you > Flow
  flowStayQuietSec: "global", // Flow: seconds of quiet after any answer ends before it moves him (default 2, 0 to 15)
  flowBellQuietSec: "global", // Flow: seconds of silence before the bell and the carry while he only listens (default 60, 0 to 300, 0: as soon as quiet)
  flowOneQuickSec: "global", // One: seconds for the quick second tap on the mode button (default 3, 1 to 10)
  flowStartedMin: "global", // minutes an agent he started with may ring or speak (default 60, 0 to 480; interrupt.js STARTED_MS)
  flowOlderEvery: "global", // every Nth move the line makes goes to the agent waiting longest (default 10, 0 to 50, 0 off; olderturn.js)
  flowBell: "global", // Flow's soft bell on or off (default on)
  flowHoldOnQuestion: "global", // Flow never moves him by itself while the agent he is with asked him something (default on; Dec 17, 5:14 PM)
  visitNeedsStay: "global", // TRIAL (Dec 17): a swipe, tap or wake pass counts as a visit only after visitStaySec, half its reply heard, or a send (default on; visitstay.js)
  visitStaySec: "global", // TRIAL: seconds with an agent that make a pass a visit (default 20, 0 to 300)
  poolUnheardReplies: "global", // a reply left with less than half heard stays in his pool (default on; off: the Dec 6 settled rule)
  flowCarry: "global", // Flow may move him by itself (default on; off: never carried, the pills and bell still tell him)
  roundFace: "global", // the button's face with no Lightning round: flow (the wave) or one (the 1: only the agent on screen); back to flow after 30 minutes without him (flow.js); not in the UI
  rapidAgent: "global", // the selected agents' round (the bolt's second state, H-048): a session id (one agent, agentround.js), "pick" (several, roundpick.js), or "off"; not in the UI
  roundPick: "global", // who is in the selected round: first (the agent on screen), all, only:..., except:... (roundpick.js); the sheet the bolt's hold opens in that state
  afterthought: "global", // Lightning round: a message he starts right after his send moved him goes to the agent he answered (afterthought.js; on by default, Dec 10); not in the UI
  afterthoughtMs: "global", // ... until this long after the new agent starts speaking (default 1000; afterthought.js); not in the UI
  roundAutoNextAfterNews: "global", // TRIAL (Dec 10): an update-only Lightning round stop moves on by itself after its speech (roundautonext.js; on by default for the trial); not in the UI
  roundAutoNextBeatMs: "global", // ... this long after the speech ends (default 700; roundautonext.js); not in the UI
  rapidLoops: "global", // Lightning round also brings open loops that wait on him: off, due (only loops due within dueSoonDays), all (default since Dec 6, 9:47 AM; loopround.js, bridge loopfeed.py); not in the UI
  dueSoonDays: "global", // a loop's due date is urgent only this close (default 7): overdue, today, tomorrow, within it (loopslist.js dueTier, fleet loopfeed.py due_tier); not in the UI
  contextFilter: "global", // Lightning round and the list round bring only loops whose Context: fits where he is (bridge herenow.py, loopround.js ctxHeld; on by default, GTD pass 1b); not in the UI
  rapidExcludeOperator: "global", // on: the operator is left out of his line entirely; off (default since Dec 17, L-299): only its own items count, never a relay (rapidfire.js withoutOperator); not in the UI
  roundCompleteSound: "global", // the sound when Lightning round is complete: a to h or off (default off; roundsound.js); not in the UI
  roundToggleSound: "global", // the sound when he turns Lightning round on or off: e, i to p or off (default j; roundsound.js, Dec 10; m to p the Dec 16 thunder candidates); Settings > Sounds plays and picks it
  roundToggleExit: "global", // the switch sound on exit: same (default) or lower (roundsound.js); not in the UI
  roundListWeave: "global", // no effect since Dec 9, 7:55 PM: no list item is a round stop (its agent prepares); until then Lightning round wove his lists in (listweave.js, H-047); not in the UI
  roundEndSound: "global", // his next in Lightning round with stops still counted and nobody to go to at that instant: a, b, c or off (default a; roundend.js, H-046); a cleared round plays roundCompleteSound instead (Dec 10); not in the UI
  phoneAlerts: "device", // silent pop-ups for the fleet's priority 2 and 3 alerts (phonealerts.js)
  demoTouches: "device", // demo mode: touches drawn on the screen (demotouch.js); an agent may set it per device
  pressSounds: "device", // a remote button's press and release sounds (presssound.js)
  doublePressNext: "device", // while a reply plays, a double press is the next message (buttonmap.js talkPressAction)
  pauseOtherMedia: "device", // away from the app, a single tap pauses another app's music or video (the app's SingleTap)
  buttonHoldBackSec: "device", // a remote button's talk waits this long after release (holdback.js)
  slipWindowSec: "device", // trial: after a talk of 3 s or more, a re-press this soon continues it (holdback.js); not in the UI
  stuckHoldMin: "device", // minutes a Bluetooth talk button may stay held before it is taken as stuck (default 30; never ends on silence; stuckguard.js); not in the UI
  buttonMap: "device", // what each Bluetooth button does (buttonmap.js; the bridge checks it against buttonactions.js)
  talkMuted: "device", // mute: mic and voice off on this device (mutemic.js); agents can set it
  outsideCapture: "device", // a Bluetooth button outside the app: "always" (the always-on mic) or "ptt"
  alwaysOnMic: "device", // which mic the always-on mic uses: "phone" (AirPods stay in A2DP) or "headset"
  audioLock: "device", // iPhone build 18: the one steady audio setup (call, callPlain, callSolo)
  lockTalkPath: "global", // internal kill flag for lock screen talk (locktalk.js); not in the UI
  lockTalkHoldSec: "global", // seconds the agent stays the channel's speaker after the last use (0 off); not in the UI
  lockListenGainDb: "global", // plain gain on the listening tone while a locked press transmits (0 to 30 dB); not in the UI
  lockCueMode: "global", // how a locked press's engine plays the listening cue (vp, standard, begin); not in the UI
  lockThinkingGainDb: "global", // plain gain on the pad handed to the shell (0 to 33 dB, peak <= -12 dBFS); not in the UI
  cueLouderThinkingDb: "global", // trial: the thinking loop this much louder on a loudspeaker or in driving mode (cueplan.js, 0 to 30, default 6); not in the UI
  cueLouderListeningDb: "global", // trial: the listening loop this much louder on a headset in driving mode (cueplan.js, 0 to 30, default 6); not in the UI
  pauseForNav: "global", // the reply pauses while a navigation app says a direction (iPhone, NavPause.swift): driving (default), always, off; not in the UI
  // This device's own until 2026-11-26; synced so agents can read and set them (app.js applySettings).
  speakHere: "device",
  bargeIn: "device",
  handedness: "device", // the playback row's order for the hand holding the phone: left (default) or right (handedness.js)
  interruptOnSpeak: "device",
  cuesOn: "device",
  cuesDb: "device",
  listenSound: "device",
  thinkListenDb: "device", // the thinking and listening sounds' own volume, dB (loopvolume.js; 0 as before)
  thinkListenNoise: "device", // those two louder in noisy places (loopvolume.js); off by default
  backOnlineSay: "device",
  linkLostSec: "device",
  // This device's own until 2026-12-12 (their sliders left Settings); synced so agents can set them.
  speechThreshold: "device", // speech detection threshold (vad.js), 0.6 by default
  minSpeechMs: "device", // minimum speech, ms (vad.js), 400 by default
};
// Not here: the iPhone shell's own settings (linkEnabled, linkMode, linkStatus, keepAwake) live in
// the shell; link.js reports and applies them (PUT api/settings/native), not this localStorage sync.
/** Per-session keys, stored as fleetvoice.<key>.<session id>. */
export const SESSION_KEYS = ["readAll", "backgroundReplies"]; // backgroundReplies: background.js

/** The bridge scope and key for one localStorage key, or null when it is not synced. */
export function placeOf(lsKey, deviceId) {
  if (!lsKey.startsWith(PREFIX)) return null;
  const k = lsKey.slice(PREFIX.length);
  if (SYNCED[k] === "global") return { scope: "global", key: k };
  if (SYNCED[k] === "device") return deviceId ? { scope: `device:${deviceId}`, key: k } : null;
  const dot = k.indexOf(".");
  if (dot > 0 && SESSION_KEYS.includes(k.slice(0, dot)) && /^[A-Za-z0-9_-]{1,64}$/.test(k.slice(dot + 1))) {
    return { scope: `session:${k.slice(dot + 1)}`, key: k.slice(0, dot) };
  }
  return null;
}

/** Every localStorage key to look at: the synced ones, session keys on this device, and
 *  session keys the bridge has. */
export function candidates(storage, bridgeScopes, deviceId) {
  const out = new Set(Object.keys(SYNCED).map((k) => PREFIX + k));
  for (let i = 0; i < (storage.length || 0); i++) {
    const k = storage.key(i);
    if (k && placeOf(k, deviceId)?.scope.startsWith("session:")) out.add(k);
  }
  for (const [scope, vals] of Object.entries(bridgeScopes || {})) {
    if (!scope.startsWith("session:")) continue;
    for (const key of Object.keys(vals || {})) if (SESSION_KEYS.includes(key)) out.add(`${PREFIX}${key}.${scope.slice(8)}`);
  }
  return [...out].filter((k) => placeOf(k, deviceId));
}

/** One pass of the rule above, as a plan: {pushes: {scope: {key: value}}, take: [{lsKey, json, u}]}
 *  (json null: reset to the default, the key is removed here). Pure. */
export function plan({ storage, bridgeScopes, meta, deviceId }) {
  const pushes = {};
  const take = [];
  for (const lsKey of candidates(storage, bridgeScopes, deviceId)) {
    const { scope, key } = placeOf(lsKey, deviceId);
    const local = storage.getItem(lsKey);
    const b = bridgeScopes?.[scope]?.[key];
    const m = meta[lsKey];
    // Changed here since the last agreement; or never synced while the bridge has no value; or
    // the bridge lost what we agreed on (a new config folder): offer this device's value.
    const refused = m?.refused && local === m.v; // the bridge would not take this value: not again
    const push = !refused && local !== null && (m ? local !== m.v || !b : !b || b.value === null);
    if (push) {
      let value;
      try {
        value = JSON.parse(local);
      } catch {
        continue;
      }
      if (value !== null) (pushes[scope] ||= {})[key] = value;
    } else if (b && (!m || b.updated !== m.u)) {
      take.push({ lsKey, json: b.value === null ? null : JSON.stringify(b.value), u: b.updated });
    }
  }
  return { pushes, take };
}

export class SettingsSync {
  /** get(): the bridge's {scopes}; put(scope, values): its answer {values: {key: {value, updated}}};
   *  both throw on failure (err.status for an HTTP error). onChange(keys): keys (as prefs names,
   *  "readAll.<sid>" for a session key) whose value here changed from the bridge. */
  /** The bridge's default for a key (from its last answer, kept across page loads), or undefined. */
  defaultOf(key) {
    if (this.schema?.[key]) return this.schema[key].default;
    try {
      const kept = JSON.parse(this.storage.getItem(DEFAULTS_KEY) || "{}");
      return kept && typeof kept === "object" ? kept[key] : undefined;
    } catch {
      return undefined;
    }
  }

  constructor({ storage, get, put, deviceId = () => null, onChange = () => {}, log = () => {} }) {
    Object.assign(this, { storage, get, put, deviceId, onChange, log });
    this.busy = null;
    this.again = false;
    this.timer = null;
    this.off = false; // an old bridge without /api/settings: stop asking until the page reloads
  }

  meta() {
    try {
      const m = JSON.parse(this.storage.getItem(META_KEY) || "{}");
      return m && typeof m === "object" ? m : {};
    } catch {
      return {};
    }
  }

  saveMeta(m) {
    try {
      this.storage.setItem(META_KEY, JSON.stringify(m));
    } catch {}
  }

  /** A synced value changed on this device: sync soon (several changes, one request). */
  poke(k) {
    if (this.off || (k && !placeOf(PREFIX + k, this.deviceId()))) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.sync(), 400);
  }

  /** One sync; concurrent calls run one more pass after the current one. Never throws. */
  async sync() {
    if (this.off) return { ok: false, why: "off" };
    if (this.busy) {
      this.again = true;
      return this.busy;
    }
    this.busy = this._sync().finally(() => {
      this.busy = null;
      if (this.again) {
        this.again = false;
        this.sync();
      }
    });
    return this.busy;
  }

  async _sync() {
    let bridge;
    try {
      bridge = await this.get();
    } catch (err) {
      if (err?.status === 404 || err?.status === 405) this.off = true;
      return { ok: false, why: String(err?.message || err) };
    }
    if (bridge?.schema) {
      this.schema = bridge.schema; // its defaults, e.g. this install's owner name
      try {
        const defaults = Object.fromEntries(Object.entries(bridge.schema).map(([k, v]) => [k, v?.default]));
        this.storage.setItem(DEFAULTS_KEY, JSON.stringify(defaults));
      } catch {}
    }
    const deviceId = this.deviceId();
    const meta = this.meta();
    const { pushes, take } = plan({ storage: this.storage, bridgeScopes: bridge?.scopes || {}, meta, deviceId });
    const changed = [];
    const name = (lsKey) => lsKey.slice(PREFIX.length);
    const setLocal = (lsKey, json) => {
      if (this.storage.getItem(lsKey) === json) return;
      try {
        if (json === null) this.storage.removeItem(lsKey);
        else this.storage.setItem(lsKey, json);
        changed.push(name(lsKey));
      } catch {}
    };
    for (const t of take) {
      setLocal(t.lsKey, t.json);
      meta[t.lsKey] = { v: t.json, u: t.u };
    }
    const pushed = [];
    for (const [scope, all] of Object.entries(pushes)) {
      const keyOf = (key) => (scope.startsWith("session:") ? `${PREFIX}${key}.${scope.slice(8)}` : PREFIX + key);
      // Refused (a value the bridge does not take): kept here, not offered again until it changes.
      const refuse = (keys, err) => {
        for (const key of keys) meta[keyOf(key)] = { v: this.storage.getItem(keyOf(key)), u: meta[keyOf(key)]?.u || 0, refused: true };
        this.log("settings-refused", { scope, keys, err: String(err?.detail || err?.message || err).slice(0, 200) });
      };
      const values = { ...all };
      while (Object.keys(values).length) {
        try {
          const sent = Object.fromEntries(Object.keys(values).map((key) => [key, this.storage.getItem(keyOf(key))]));
          const out = await this.put(scope, values);
          for (const key of Object.keys(values)) {
            const v = out?.values?.[key];
            if (!v) continue;
            const json = JSON.stringify(v.value);
            // Changed here while the request was out (Lightning round off, then on again at once):
            // the newer value stays and goes out on the next pass; the bridge's echo of the older
            // one never overwrites it (Dec 10: it switched the round off again, "rapid-left synced").
            if (this.storage.getItem(keyOf(key)) !== sent[key]) {
              meta[keyOf(key)] = { v: json, u: v.updated };
              this.again = true;
              continue;
            }
            setLocal(keyOf(key), json); // the bridge's tidy form (phrases lower-cased, steps rounded)
            meta[keyOf(key)] = { v: json, u: v.updated };
            pushed.push(key);
          }
          break;
        } catch (err) {
          if (err?.status === 404 || err?.status === 405) this.off = true;
          else if (err?.status >= 400 && err?.status < 500) {
            const bad = err?.body?.key;
            if (bad && bad in values) {
              refuse([bad], err); // the bridge names the one it would not take: the others go on
              delete values[bad];
              continue;
            }
            refuse(Object.keys(values), err);
          }
          break;
        }
      }
    }
    this.saveMeta(meta);
    if (pushed.length || changed.length) this.log("settings-sync", { pushed, changed });
    if (changed.length) {
      try {
        this.onChange(changed);
      } catch {}
    }
    return { ok: true, pushed, changed };
  }
}
