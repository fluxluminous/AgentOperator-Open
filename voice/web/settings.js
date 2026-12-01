// settings.js: the page's settings shared through the bridge (GET/PUT /api/settings, bridge
// app/settings.py), so agents can read and set them for the user and the user's devices agree.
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

/** Synced keys and their scope kind (the bridge's SCHEMA says the same). */
export const SYNCED = {
  rosterSort: "global",
  showTest: "global",
  shareSeenStateWithAgents: "global", // tell agents what the owner saw or heard (receipts.py); off by default
  drivingMode: "global", // driving mode (driving.js): short spoken replies; the phone's motion, a Shortcut or an agent switch it
  drivingAuto: "global", // the phone's motion detector owns drivingMode while on (default; bridge driving.py)
  wakeEndPhrases: "global",
  wakeLeavePhrases: "global",
  userName: "global",
  wakeSendPauseSec: "global",
  wakeSilenceSec: "global",
  wakeNamePauseSec: "global",
  commandWake: "global", // "Hey Command": only a message that starts with it is a command (commands.js)
  sttMode: "device",
  pauseSec: "device",
  viewReturnSec: "global", // seconds the owner's own scroll holds the view before a spoken reply comes back (viewfollow.js)
  blockedVoice: "global", // trial: the system voice says a session is blocked on a prompt, in a gap (blockedvoice.js)
  liveHandoff: "global", // trial: an agent passes the owner to another session; "next" brings them back (livehandoff.js)
  phoneAlerts: "device", // silent pop-ups for the fleet's priority 2 and 3 alerts (phonealerts.js)
  pressSounds: "device", // a remote button's press and release sounds (presssound.js)
  doublePressNext: "device", // while a reply plays, a double press is the next message (buttonmap.js talkPressAction)
  buttonHoldBackSec: "device", // a remote button's talk waits this long after release (holdback.js)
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
  // Once this device's own; synced so agents can read and set them (app.js applySettings).
  speakHere: "device",
  bargeIn: "device",
  interruptOnSpeak: "device",
  cuesOn: "device",
  cuesDb: "device",
  listenSound: "device",
  backOnlineSay: "device",
  linkLostSec: "device",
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
          const out = await this.put(scope, values);
          for (const key of Object.keys(values)) {
            const v = out?.values?.[key];
            if (!v) continue;
            const json = JSON.stringify(v.value);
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
