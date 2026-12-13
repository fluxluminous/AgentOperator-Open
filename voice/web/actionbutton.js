// actionbutton.js: the page side of the iPhone's Action button and Siri talk control
// (voice/ios/native/App/App/ActionTalk.swift, Capacitor.Plugins.ActionButton).
//
// The Action button runs a Shortcut that calls the app's intent once per press; the app gives
// each press its meaning (start, send, double press cancel, triple press flashlight) and records,
// sends and speaks by itself, also locked. The page only:
//  - shows Settings > "Action button" (iPhone app with the plugin only): the double press window,
//    auto send, who it talks to, how long a conversation stays ready, and the row that installs
//    the Shortcut (one tap: Safari hands the signed file to Shortcuts);
//  - keeps the app told where a press goes (the session resolved like the Bluetooth buttons'
//    "Talk goes to") and the session names Siri listens for ("Talk to <name> in Agent Operator");
//  - on return, marks the replies the app said aloud as heard.
//  - edits the slots of the press cycle (actionslots.js; shells that report `slots`): press
//    until you hear what you want, then talk. The list goes to the app resolved (each agent
//    slot with its session, name and voice now), again whenever the roster or pins change.
// Settings are kept in localStorage and sent to the app at load and on every session switch.

import { resolveTarget } from "./buttonmap.js";
import { KINDS, MAX_SLOTS, MAX_PIN, DEFAULT_SLOTS, normalizeSlots, resolveSlots, slotValue, slotFromValue, slotLabel, skipNote, agentKey, nextNewSlot, addSlot, removeSlot, moveSlot, setSlot } from "./actionslots.js";

export const SHORTCUT_PATH = "shortcuts/AgentOperatorTalk.shortcut";
const KEY = "fleetvoice.actionButton";
export const WINDOWS_MS = [1000, 1500, 2000, 2500, 3000];
export const READY_MINUTES = [10, 30, 60, 120, 240];
const LIVE_KEY = "fleetvoice.liveMinutes"; // native-engine.js reads it at load too

// endTalk: how a talk started by a physical press (the Action button, the Lock Screen control, a
// Bluetooth button's "Tap to start, tap to send") ends. "press" (the default since 2026-11-12,
// The owner: [the owner's words, omitted]
// ): it stays open and listening until the next press.
// "pause": it also sends by itself after about 2.5 s of quiet. Sent to the app as endTalk, and
// as autoSendPress (true for "pause") for a shell that reads only that. Siri and "Start talking"
// always end by themselves (nothing to press). autoSend (older pages) is kept in step.
// ignoreAccidental: a recording with no voice in it is thrown away (cancel sound), and a very
// short one waits 3 s before it is sent so a press can take it back (default on, 2026-11-11: an
// accidental press in the workshop sent noise as a message).
export const END_TALK = { press: "Stays open until I press again", pause: "Sends by itself after a pause" };
export const DEFAULTS = { windowMs: 1500, endTalk: "press", autoSend: false, target: "screen", ignoreAccidental: true, slots: DEFAULT_SLOTS };

/** Stored settings, cleaned (pure). */
export function normalize(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  return {
    windowMs: WINDOWS_MS.includes(Number(o.windowMs)) ? Number(o.windowMs) : DEFAULTS.windowMs,
    endTalk: END_TALK[o.endTalk] ? o.endTalk : DEFAULTS.endTalk, // an older stored autoSend is not carried over: the default changed on purpose
    autoSend: (END_TALK[o.endTalk] ? o.endTalk : DEFAULTS.endTalk) === "pause",
    target: ["screen", "operator", "last"].includes(o.target) ? o.target : DEFAULTS.target,
    ignoreAccidental: o.ignoreAccidental !== false,
    slots: normalizeSlots(o.slots),
  };
}

/** What the app gets (pure): settings, the resolved session, Siri's names, and the slots of the
 *  press cycle, each resolved to its session now (settleMs: how long a selection waits before
 *  an action slot runs; the same time as the quick press window). */
export function payload(settings, { activeId, sessions = [], lastSentTo = null, isOperator = () => false, nameOf = (s) => s, sounds = null, pinned = [], lastSpoke = null, rows = null, voiceFor = () => ({}) } = {}) {
  const s = normalize(settings);
  const sid = resolveTarget(s.target, { activeId, sessions, lastSentTo, isOperator }) || "";
  const agents = sessions
    .filter((x) => x?.session_id && x.attachable !== false)
    .map((x) => ({ sid: x.session_id, name: String(nameOf(x.session_id) || x.name || ""), aliases: (x.aliases || []).filter(Boolean).map(String) }))
    .filter((a) => a.name);
  // The page's sound switches and level, so the app plays the same state sounds while it is away.
  // Driving mode and the louder tunables (cueplan.js) go too; an unset tunable goes as null (the app's default).
  const snd = sounds ? { listenSound: sounds.listenSound !== false, waitSounds: sounds.waitSounds !== false, talkBack: sounds.talkBack !== false, cueLevelDb: Number(sounds.cueLevelDb) || -24, driving: sounds.driving === true } : {};
  if (sounds) {
    for (const k of ["cueLouderThinkingDb", "cueLouderListeningDb"]) {
      const v = sounds[k];
      snd[k] = v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null;
    }
    // The pause for navigation directions (NavPause.swift): "driving", "always" or "off"; else null (the app's default, driving).
    snd.pauseForNav = ["driving", "always", "off"].includes(sounds.pauseForNav) ? sounds.pauseForNav : null;
  }
  const op = sessions.find((x) => x?.session_id && isOperator(x))?.session_id || "";
  const slots = resolveSlots(s.slots, { current: sid, pinned, lastSpoke: lastSpoke || "", operator: op, rows: rows || sessions, nameOf, voiceFor });
  return { ...s, autoSendPress: s.autoSend, sid, name: sid ? String(nameOf(sid) || "") : "", agents, slots, settleMs: s.windowMs, ...snd };
}

/** Keys of the sentences of turns the app said aloud (pure): "turn:index". */
export function spokenKeys(items, turnSentences = {}) {
  const out = [];
  for (const it of items || []) {
    if (!it?.turn) continue;
    const n = Math.max(1, (turnSentences[it.turn] || []).length);
    for (let i = 0; i < n; i++) out.push({ sid: it.sid, turn: it.turn, index: i });
  }
  return out;
}

export function mountActionButton(ctx) {
  const P = typeof window !== "undefined" ? window.Capacitor?.Plugins?.ActionButton : null;
  if (!P || typeof P.status !== "function") return null;
  const get = (k) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  };
  const set = (k, v) => {
    try {
      localStorage.setItem(k, v);
    } catch {}
  };
  let settings = normalize((() => {
    try {
      return JSON.parse(get(KEY) || "{}");
    } catch {
      return {};
    }
  })());
  let status = null;
  const log = (ev, d = {}) => {
    try {
      ctx.clog(ev, d);
    } catch {}
  };

  let sent = "";
  function current() {
    const sessions = ctx.sessions() || [];
    return payload(settings, {
      activeId: ctx.activeId(), sessions, lastSentTo: ctx.lastSentTo?.(), isOperator: ctx.isOperator, nameOf: ctx.nameOf,
      pinned: ctx.pinnedAgents?.() || [], lastSpoke: ctx.lastSpoke?.(), rows: ctx.rows?.() || sessions, voiceFor: ctx.voiceFor, sounds: ctx.sounds?.(),
    });
  }
  function sync() {
    const p = current();
    sent = JSON.stringify(p);
    return P.setSettings(p).then((s) => (status = s)).catch(() => ((sent = ""), null));
  }
  /** The roster, the pins or who spoke last changed: the app's slots follow (only on a change). */
  function rosterChanged() {
    if (!status) return;
    if (JSON.stringify(current()) !== sent) sync();
    const sec = ctx.settingsCard?.()?.querySelector("#actionButtonSection");
    if (sec && !sec.contains(document.activeElement)) fillSlots(sec); // not under an open picker
  }

  function save(patch) {
    settings = normalize({ ...settings, ...patch });
    set(KEY, JSON.stringify(settings));
    log("action-settings", settings);
    sync();
  }

  function liveMinutes() {
    const v = get(LIVE_KEY);
    return /^\d{1,3}$/.test(v || "") ? Number(v) : 10;
  }

  function render() {
    const card = ctx.settingsCard?.();
    if (!card || !status?.supported) return;
    let sec = card.querySelector("#actionButtonSection");
    if (sec) return fill(sec);
    sec = document.createElement("section");
    sec.id = "actionButtonSection";
    const opt = (list, fmt) => list.map((v) => `<option value="${v}">${fmt(v)}</option>`).join("");
    sec.innerHTML =
      "<h3>Action button</h3>" +
      '<button type="button" id="abInstall" class="row-button">Add the Action button shortcut</button>' +
      '<p class="hint">Once: tap the row, then Add Shortcut. Then iPhone Settings &gt; Action Button &gt; Shortcut &gt; "AgentOperatorTalk". ' +
      (status.slots
        ? "</p>" +
          '<p class="ab-help">Press until you hear what you want, then talk. Press again to send.</p>' +
          '<div id="abSlots" class="ab-slots"></div>' +
          '<button type="button" id="abAdd" class="row-button">Add a slot</button>' +
          '<p class="hint">An action runs when you stop pressing. Flashlight needs the AgentOperatorTalk shortcut on the Action button: with the app\'s own Talk button action it is skipped.</p>'
        : "Press: start. Press again: send. Two quick presses: cancel. Three: flashlight.</p>") +
      `<label>A talk I start with a press <select id="abEnd">${Object.entries(END_TALK).map(([v, t]) => `<option value="${v}">${t}</option>`).join("")}</select></label>` +
      '<p class="hint" id="abEndHint">Stays open: it listens until you press the button again, then sends. After a pause: it also sends by itself after about 2.5 seconds of quiet. Siri and "Start talking" always send by themselves.</p>' +
      '<label>Talk goes to <select id="abTarget"><option value="screen">The session on screen</option><option value="operator">The operator</option><option value="last">The session I last spoke to</option></select></label>';
    // Its timing and guards: in Settings > Advanced (settingsfold.js moves this section there).
    const dev = document.createElement("section");
    dev.id = "actionButtonDevSection";
    dev.innerHTML =
      "<h3>Action button timing</h3>" +
      (status.slots
        ? `<label>An action runs after <select id="abWindow">${opt(WINDOWS_MS, (v) => `${v / 1000} s`)}</select></label>`
        : `<label>Quick press window <select id="abWindow">${opt(WINDOWS_MS, (v) => `${v / 1000} s`)}</select></label>`) +
      '<label class="check"><input id="abGuard" type="checkbox"> Ignore accidental presses</label>' +
      '<p class="hint">A recording with no voice in it is dropped (you hear the cancel sound). A very short one waits 3 seconds before it is sent: press again to take it back.</p>' +
      `<label>Keep ready for the Action button <select id="abReady">${opt(READY_MINUTES, (v) => (v < 60 ? `${v} min` : `${v / 60} h`))}</select></label>` +
      '<p class="hint">While ready, a press starts at once, even locked. The microphone stays open meanwhile (the orange dot shows) and it uses more battery.</p>';
    card.appendChild(sec);
    card.appendChild(dev);
    sec.querySelector("#abInstall").addEventListener("click", () => {
      const url = new URL(SHORTCUT_PATH, location.origin + "/").href;
      log("action-install", {});
      P.openInstall({ url }).catch((e) => ctx.flash?.(`Could not open: ${e?.message || e}`));
    });
    sec.querySelector("#abAdd")?.addEventListener("click", () => {
      const s = nextNewSlot(settings.slots, (ctx.pinnedAgents?.() || []).length);
      if (s) saveSlots(addSlot(settings.slots, s), "add");
    });
    dev.querySelector("#abWindow").addEventListener("change", (e) => save({ windowMs: Number(e.target.value) }));
    sec.querySelector("#abEnd").addEventListener("change", (e) => save({ endTalk: e.target.value }));
    dev.querySelector("#abGuard").addEventListener("change", (e) => save({ ignoreAccidental: e.target.checked }));
    sec.querySelector("#abTarget").addEventListener("change", (e) => save({ target: e.target.value }));
    dev.querySelector("#abReady").addEventListener("change", (e) => {
      const m = Number(e.target.value);
      set(LIVE_KEY, String(m));
      log("action-ready", { minutes: m });
      P.setSettings({ liveMinutes: m }).catch(() => {});
    });
    fill(sec);
  }

  function saveSlots(slots, why) {
    if (slots === settings.slots) return;
    save({ slots });
    log("action-slots", { why, slots: settings.slots.map(slotValue) });
    const sec = ctx.settingsCard?.()?.querySelector("#actionButtonSection");
    if (sec) fillSlots(sec);
  }

  /** The choices of one slot's picker: agents by name, pinned by number, the actions. */
  function choices(slot) {
    const pinned = ctx.pinnedAgents?.() || [];
    const groups = [{ label: "", items: [{ kind: "current" }, { kind: "lastSpoke" }, { kind: "operator" }] }];
    const pins = [];
    for (let n = 1; n <= Math.min(MAX_PIN, Math.max(pinned.length, 3, slot.kind === "pin" ? slot.n : 0)); n++) pins.push({ kind: "pin", n, name: pinned[n - 1]?.name || "" });
    groups.push({ label: "Pinned", items: pins });
    const seen = new Set();
    const agents = [];
    for (const r of ctx.rows?.() || ctx.sessions() || []) {
      const key = agentKey(r);
      if (!key || seen.has(key) || r.attachable === false) continue;
      seen.add(key);
      agents.push({ kind: "agent", key, name: String(ctx.nameOf(r.session_id) || r.name || "") });
    }
    if (slot.kind === "agent" && !seen.has(slot.key)) agents.push(slot); // its agent is not listed now
    agents.sort((a, b) => a.name.localeCompare(b.name));
    if (agents.length) groups.push({ label: "Agents", items: agents });
    groups.push({ label: "Actions", items: Object.keys(KINDS).filter((k) => !KINDS[k].agent).map((kind) => ({ kind })) });
    return groups;
  }

  /** The slot list: one row per slot (number, picker, up, down, remove), and why a slot is skipped. */
  function fillSlots(sec) {
    const box = sec.querySelector("#abSlots");
    if (!box) return;
    const resolved = current().slots;
    const el = (tag, props = {}, kids = []) => {
      const n = Object.assign(document.createElement(tag), props);
      for (const k of kids) n.appendChild(k);
      return n;
    };
    box.textContent = "";
    settings.slots.forEach((slot, i) => {
      const names = {};
      const sel = el("select", { className: "ab-pick" });
      sel.setAttribute("aria-label", `Slot ${i + 1}`);
      for (const g of choices(slot)) {
        const opts = g.items.map((it) => {
          if (it.kind === "agent") names[it.key] = it.name;
          // Short enough for the picker on a phone: "Pinned agent 1: Ag..." hid the name, and
          // "(shortcut only)" was cut off (it is in the hint under the list).
          const label = it.kind === "pin" ? `Pin ${it.n}${it.name ? `: ${it.name}` : ""}` : slotLabel(it);
          return el("option", { value: slotValue(it), textContent: label });
        });
        if (g.label) sel.appendChild(el("optgroup", { label: g.label }, opts));
        else for (const o of opts) sel.appendChild(o);
      }
      sel.value = slotValue(slot);
      sel.addEventListener("change", () => {
        const s = slotFromValue(sel.value, names);
        if (s) saveSlots(setSlot(settings.slots, i, s), "set");
      });
      const btn = (text, label, off, fn) => {
        const b = el("button", { type: "button", className: "ab-btn", textContent: text, disabled: off });
        b.setAttribute("aria-label", label);
        b.addEventListener("click", fn);
        return b;
      };
      const row = el("div", { className: "ab-slot" }, [
        el("span", { className: "ab-num", textContent: String(i + 1) }),
        sel,
        btn("\u2191", `Move slot ${i + 1} up`, i === 0, () => saveSlots(moveSlot(settings.slots, i, -1), "up")),
        btn("\u2193", `Move slot ${i + 1} down`, i === settings.slots.length - 1, () => saveSlots(moveSlot(settings.slots, i, 1), "down")),
        btn("\u00D7", `Remove slot ${i + 1}`, settings.slots.length <= 1, () => saveSlots(removeSlot(settings.slots, i), "remove")),
      ]);
      box.appendChild(row);
      const note = skipNote(resolved, i);
      if (note) box.appendChild(el("p", { className: "hint ab-skip", textContent: note }));
    });
    const add = sec.querySelector("#abAdd");
    if (add) add.hidden = settings.slots.length >= MAX_SLOTS;
  }

  function fill(sec) {
    fillSlots(sec);
    const dev = ctx.settingsCard?.()?.querySelector("#actionButtonDevSection") || sec; // its timing rows (Developer)
    const v = (id) => dev.querySelector(id) || sec.querySelector(id) || {};
    v("#abWindow").value = String(settings.windowMs);
    sec.querySelector("#abEnd").value = settings.endTalk;
    v("#abGuard").checked = settings.ignoreAccidental;
    sec.querySelector("#abTarget").value = settings.target;
    const m = liveMinutes();
    v("#abReady").value = String(READY_MINUTES.includes(m) ? m : 10);
  }

  async function heardOnReturn() {
    try {
      const r = await P.spoken();
      const keys = spokenKeys(r?.items, ctx.turnSentences?.() || {});
      for (const k of keys) ctx.markHeard?.(k.sid, k.turn, k.index);
      if (keys.length) log("action-heard", { turns: (r.items || []).length });
    } catch {}
  }

  P.addListener?.("action", (e) => {
    log("action-event", { type: e?.type, n: e?.n, auto: e?.auto });
    // A recording starts from the Action button, Siri or the Lock Screen: what is being said stops
    // at once, as a hold on the mic (the app has already paused its players). why: VoiceBarge's
    // ("action-stop" is the Stop slot; a talk start pauses the reply until it ends, talkpause.js).
    if (e?.type === "barge") ctx.barge?.(e.why);
    // The app came to the front with a recording open: it keeps going and sends when he stops.
    if (e?.type === "handoff") ctx.flash?.("Still recording: it sends when you stop talking");
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return sync(); // the current sound settings go with it
    heardOnReturn();
    sync(); // names may have changed meanwhile
  });
  P.status()
    .then((s) => {
      status = s;
      return sync();
    })
    .then(() => {
      render();
      heardOnReturn();
    })
    .catch(() => {});

  return {
    /** The open session or the roster changed: tell the app where a press goes. */
    retarget: () => sync(),
    rosterChanged,
    /** The stored settings change from outside the Settings sheet (the simulator check; any
     *  later caller): saved and sent to the app as a change in Settings is, so the page's next
     *  sync carries them instead of undoing them. */
    set(patch) {
      save(patch);
      const sec = ctx.settingsCard?.()?.querySelector("#actionButtonSection");
      if (sec) fill(sec);
      return settings;
    },
    render,
  };
}
