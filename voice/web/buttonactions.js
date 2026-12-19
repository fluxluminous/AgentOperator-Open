// buttonactions.js: ONE catalogue of what a hardware button can do, for every button the app
// knows: each Bluetooth button's press and hold pickers (buttonmap.js) and the Action button's
// press slots (actionslots.js). Pure, node tested.
//
// The table between the catalogue:begin and catalogue:end lines is strict JSON. The very same
// text is in voice/ios/native/App/App/ButtonActionsPure.swift (the app reads it with the page
// frozen) and the bridge reads it from this file (app/settings.py checks an agent's change);
// web/tests/buttonactions.test.mjs and ios/scripts/test-buttonactions.sh fail when they differ.
//
// Fields of an action:
//   id       stored in the button map ("press"/"hold" of a button); never renamed
//   label    the Bluetooth pickers' words
//   group    the picker's heading
//   press    allowed on a Bluetooth button's press (fires on release)
//   hold     allowed on its hold (talk actions start at the down, others fire at 0.6 s)
//   slot     the Action button slot kind it is, or null (not a slot); slotLabel: its words there
//   agent    a slot that listens at once (an agent); word: what an action slot says
//   n        pinned agent number (pin1..pin9); hidden: not offered unless already chosen
//   dictation  it acts on the dictation in progress, whoever started it (any button, the
//            on-screen mic, a "Hey" message, hands-free, the Action button)
//   locked   Bluetooth button with the phone locked: "yes", "switch" (needs lock screen talk,
//            Settings > Lock screen), "no" (needs the app open)
//   note     plain words for the picker when it is not "yes" (or has a catch)

// catalogue:begin
export const CATALOGUE = {
  "version": 1,
  "groups": ["Talk", "This dictation", "Voice", "Who to talk to", "Hands-free and mic", "Other"],
  "slots": ["current", "agent", "pin", "lastSpoke", "operator", "flashlight", "stop", "repeat", "cancel"],
  "actions": [
    {"id": "none", "label": "Nothing", "group": "Other", "press": true, "hold": true, "slot": null, "locked": "yes", "note": ""},
    {"id": "talk", "label": "Hold to talk", "group": "Talk", "press": false, "hold": true, "slot": null, "locked": "switch",
     "note": "Locked: works once lock screen talk is on (Settings > Lock screen). Release sends; the reply is spoken."},
    {"id": "quiet", "label": "Hold to talk, send silently", "group": "Talk", "press": false, "hold": true, "slot": null, "locked": "switch",
     "note": "Locked: works once lock screen talk is on (Settings > Lock screen). The reply waits, not spoken."},
    {"id": "toggle", "label": "Tap to start, tap to send", "group": "Talk", "press": true, "hold": false, "slot": null, "locked": "switch",
     "note": "Locked: works once lock screen talk is on (Settings > Lock screen). A tap while anything is being dictated sends it."},
    {"id": "send", "label": "Send now, reply spoken", "group": "This dictation", "press": true, "hold": true, "slot": null, "dictation": true, "locked": "yes", "note": ""},
    {"id": "sendQuiet", "label": "Send silently (reply waits)", "group": "This dictation", "press": true, "hold": true, "slot": null, "dictation": true, "locked": "yes", "note": ""},
    {"id": "cancel", "label": "Cancel this dictation", "group": "This dictation", "press": true, "hold": true, "slot": "cancel", "slotLabel": "Cancel", "word": "Cancel", "dictation": true, "locked": "yes", "note": ""},
    {"id": "text", "label": "Move what I said to the text field", "group": "This dictation", "press": true, "hold": true, "slot": null, "dictation": true, "locked": "no",
     "note": "Needs the app open: the words go into its text field. A recording the Action button or the lock screen started cannot move there."},
    {"id": "stop", "label": "Stop the agent speaking", "group": "Voice", "press": true, "hold": true, "slot": "stop", "slotLabel": "Stop speaking", "word": "Stop", "locked": "yes", "note": ""},
    {"id": "repeat", "label": "Repeat the last reply", "group": "Voice", "press": true, "hold": true, "slot": "repeat", "slotLabel": "Repeat last reply", "word": "Repeat", "locked": "yes",
     "note": "Locked: needs the Mac reachable (the reply is fetched)."},
    {"id": "playPrev", "label": "Go back: the previous sentence or message", "group": "Voice", "press": true, "hold": true, "slot": null, "locked": "yes",
     "note": "While a reply speaks: one sentence back (the one before the sentence being said). Otherwise the play bar's back button."},
    {"id": "playNext", "label": "Skip forward: the next sentence or message", "group": "Voice", "press": true, "hold": true, "slot": null, "locked": "yes",
     "note": "While a reply speaks: the next sentence (past the last one the reply ends). Otherwise the play bar's skip button."},
    {"id": "msgPrev", "label": "Previous message", "group": "Voice", "press": true, "hold": true, "slot": null, "locked": "yes",
     "note": "The message before the one speaking (or the one last spoken), from its start; with none before it, this one from its start. Never by sentence."},
    {"id": "msgNext", "label": "Next message", "group": "Voice", "press": true, "hold": true, "slot": null, "locked": "yes",
     "note": "The next message: a later reply waiting, else the one after the one speaking (or the one last spoken). Never by sentence."},
    {"id": "speedUp", "label": "Faster while it speaks (0.5x a step)", "group": "Voice", "press": true, "hold": true, "slot": null, "locked": "yes",
     "note": "While a reply speaks: 0.5x faster, for the rest of that reply. Held: another step every 0.8 s. Nothing speaking: nothing."},
    {"id": "speedDown", "label": "Slower while it speaks (0.5x a step)", "group": "Voice", "press": true, "hold": true, "slot": null, "locked": "yes",
     "note": "While a reply speaks: 0.5x slower, for the rest of that reply. Held: another step every 0.8 s. Nothing speaking: nothing."},
    {"id": "current", "label": "Current agent", "group": "Who to talk to", "press": false, "hold": false, "slot": "current", "slotLabel": "Current agent", "agent": true, "locked": "yes", "note": ""},
    {"id": "pin1", "label": "Talk to pinned agent 1", "group": "Who to talk to", "press": true, "hold": true, "slot": "pin", "slotLabel": "Pinned agent", "agent": true, "n": 1, "locked": "yes", "note": ""},
    {"id": "pin2", "label": "Talk to pinned agent 2", "group": "Who to talk to", "press": true, "hold": true, "slot": "pin", "slotLabel": "Pinned agent", "agent": true, "n": 2, "locked": "yes", "note": ""},
    {"id": "pin3", "label": "Talk to pinned agent 3", "group": "Who to talk to", "press": true, "hold": true, "slot": "pin", "slotLabel": "Pinned agent", "agent": true, "n": 3, "locked": "yes", "note": ""},
    {"id": "pin4", "label": "Talk to pinned agent 4", "group": "Who to talk to", "press": true, "hold": true, "slot": "pin", "slotLabel": "Pinned agent", "agent": true, "n": 4, "hidden": true, "locked": "yes", "note": ""},
    {"id": "pin5", "label": "Talk to pinned agent 5", "group": "Who to talk to", "press": true, "hold": true, "slot": "pin", "slotLabel": "Pinned agent", "agent": true, "n": 5, "hidden": true, "locked": "yes", "note": ""},
    {"id": "pin6", "label": "Talk to pinned agent 6", "group": "Who to talk to", "press": true, "hold": true, "slot": "pin", "slotLabel": "Pinned agent", "agent": true, "n": 6, "hidden": true, "locked": "yes", "note": ""},
    {"id": "pin7", "label": "Talk to pinned agent 7", "group": "Who to talk to", "press": true, "hold": true, "slot": "pin", "slotLabel": "Pinned agent", "agent": true, "n": 7, "hidden": true, "locked": "yes", "note": ""},
    {"id": "pin8", "label": "Talk to pinned agent 8", "group": "Who to talk to", "press": true, "hold": true, "slot": "pin", "slotLabel": "Pinned agent", "agent": true, "n": 8, "hidden": true, "locked": "yes", "note": ""},
    {"id": "pin9", "label": "Talk to pinned agent 9", "group": "Who to talk to", "press": true, "hold": true, "slot": "pin", "slotLabel": "Pinned agent", "agent": true, "n": 9, "hidden": true, "locked": "yes", "note": ""},
    {"id": "operator", "label": "Talk to the operator", "group": "Who to talk to", "press": true, "hold": true, "slot": "operator", "slotLabel": "Operator", "agent": true, "locked": "yes",
     "note": "Locked: uses the operator the app last saw; open the app once if it was never there."},
    {"id": "lastSpoke", "label": "Talk to the agent that last spoke", "group": "Who to talk to", "press": true, "hold": true, "slot": "lastSpoke", "slotLabel": "Last agent that spoke to me", "agent": true, "locked": "yes",
     "note": "Locked: the last agent the app heard while it was open."},
    {"id": "agent", "label": "Agent", "group": "Who to talk to", "press": false, "hold": false, "slot": "agent", "slotLabel": "Agent", "agent": true, "locked": "yes", "note": ""},
    {"id": "next", "label": "Next pinned agent", "group": "Who to talk to", "press": true, "hold": true, "slot": null, "locked": "yes", "note": ""},
    {"id": "prev", "label": "Previous pinned agent", "group": "Who to talk to", "press": true, "hold": true, "slot": null, "locked": "yes", "note": ""},
    {"id": "swap", "label": "Swap to the previous agent", "group": "Who to talk to", "press": true, "hold": true, "slot": null, "locked": "yes",
     "note": "Goes to the agent you talked to before this one; again goes back. Talking to means you sent it a message or picked it."},
    {"id": "handsfree", "label": "Hands-free on or off", "group": "Hands-free and mic", "press": true, "hold": true, "slot": null, "locked": "no",
     "note": "Needs the app open: hands-free runs inside the app, which iOS pauses while the phone is locked."},
    {"id": "micoff", "label": "Mute or unmute", "group": "Hands-free and mic", "press": true, "hold": true, "slot": null, "locked": "no",
     "note": "Needs the app open: mute turns the mic and the voice off together (the same as holding the mute button)."},
    {"id": "stopTask", "label": "Stop the agent's task", "group": "Voice", "press": true, "hold": true, "slot": null, "locked": "no",
     "note": "Needs the app open. Stops the turn the talk target is working on (one Escape, as at its keyboard); a question it asks is left alone."},
    {"id": "rapidFire", "label": "Lightning round: enter, or exit when in one", "group": "Who to talk to", "press": true, "hold": true, "slot": null, "locked": "no",
     "note": "Needs the app open: Lightning round runs inside the app. With the phone locked nobody is moved. In a round it exits the round."},
    {"id": "nextUrgent", "label": "Next most urgent agent", "group": "Who to talk to", "press": true, "hold": true, "slot": null, "locked": "no",
     "note": "Needs the app open: goes to the agent first in Lightning round's order (on or off), past the one on screen; again: the next one. Nobody waiting: nothing."},
    {"id": "agentNext", "label": "Next agent", "group": "Who to talk to", "press": true, "hold": true, "slot": null, "locked": "no",
     "note": "Needs the app open. Lightning round on: its next agent. Off: the next agent down the side list, in its order (none past the last). On Left or Right, a reply speaking skips a sentence instead."},
    {"id": "agentPrev", "label": "Previous agent", "group": "Who to talk to", "press": true, "hold": true, "slot": null, "locked": "no",
     "note": "Needs the app open. Lightning round on: the agent you were with before. Off: the agent above in the side list, in its order (none before the first). On Left or Right, a reply speaking skips a sentence instead."},
    {"id": "flashlight", "label": "Flashlight", "group": "Other", "press": false, "hold": false, "slot": "flashlight", "slotLabel": "Flashlight", "word": "Flashlight", "shortcutOnly": true, "locked": "no",
     "note": "Action button only, through the Agent Operator Shortcut: iOS lets no app switch the torch from the background. Not in a pocket (iOS ignores it when covered)."}
  ],
  "defaults": {
    "main": {"press": null, "hold": "talk"},
    "others": [{"press": "playPrev", "hold": "speedDown", "presses": {"2": "msgPrev"}}, {"press": "playNext", "hold": "speedUp", "presses": {"2": "msgNext"}}],
    "rest": {"press": null, "hold": null},
    "presses": {"2": "nextUrgent"}
  }
};
// catalogue:end

export const ACTIONS_BY_ID = Object.fromEntries(CATALOGUE.actions.map((a) => [a.id, a]));
export const TALK_IDS = new Set(["talk", "quiet"]); // hold actions that record from the down
export const DICTATION_IDS = new Set(CATALOGUE.actions.filter((a) => a.dictation).map((a) => a.id));

/** The action for an id (null and "none" are Nothing). */
export function action(id) {
  return ACTIONS_BY_ID[id || "none"] || null;
}

/** Allowed on a Bluetooth button's "press" or "hold". */
export function allowed(id, where) {
  const a = action(id);
  return Boolean(a && a.id !== "none" && a[where] === true);
}

/** The picker's options for "press" or "hold", grouped: [{group, items: [action]}]. A hidden
 *  one (pinned agents 4 to 9) is listed only when it is the current choice. "Nothing" first. */
export function pickerGroups(where, current = null) {
  const out = [];
  for (const g of CATALOGUE.groups) {
    const items = CATALOGUE.actions.filter((a) => a.group === g && a[where] === true && a.id !== "none" && (!a.hidden || a.id === current));
    if (items.length) out.push({ group: g, items });
  }
  return out;
}

/** Plain words for the picker under an assigned action, or "" when it works everywhere. */
export function lockedNote(id) {
  const a = action(id);
  return a && a.id !== "none" ? a.note || "" : "";
}

/** Defaults for a device, by its buttons in profile order: the main button holds to talk; the
 *  next two get a press (Cancel this dictation, then Send silently), the rest nothing. A
 *  single-button device: hold to talk only (as before). Returns { key: {press, hold} }. */
export function defaultSlots(buttons = []) {
  const main = buttons.find((b) => b.main) || buttons[0];
  const d = CATALOGUE.defaults;
  const out = {};
  let i = 0;
  for (const b of buttons) {
    const s = b === main ? d.main : d.others[i++] || d.rest;
    out[b.key] = { press: s.press, hold: s.hold, ...(s.presses ? { presses: { ...s.presses } } : {}) };
  }
  return out;
}

// ---- press counts on a talk button (multi-press; the owner, 2026-11-19) ----
// A button whose hold talks counts quick presses (buttonmap.js PressGrammar, the app's
// ButtonLinkPure.swift). Each count from a double press up can be set to any press action, or
// to one agent by name ("agent:<session id>"). Unset counts keep the default: a double press
// goes to the next agent (defaults.presses: nextUrgent, the owner Dec 17; pinned agent 1 from
// Nov 19, swap before), three presses or more pick pinned agent n - 1. Stored per button as presses: {"2": id, "3": id, ...}; null means Nothing.

/** The counts Settings shows (more presses keep their default). */
export const PRESS_COUNTS = [2, 3, 4, 5];
export const MAX_PRESSES = 10;
export const AGENT_PREFIX = "agent:";
const AGENT_RE = /^agent:[A-Za-z0-9_.:-]{1,80}$/;

/** The default action of n quick presses (null: nothing). role: "talk" (a button whose hold
 *  talks) or "side" (any other: Left and Right on his Pryme; every count from 2 up is Nothing
 *  until he sets it, the owner 2026-11-19). */
export function defaultPress(n, role = "talk") {
  if (role !== "talk") return null;
  const d = CATALOGUE.defaults.presses || {};
  if (Object.hasOwn(d, String(n))) return d[String(n)];
  return n >= 3 && n - 1 <= 9 ? `pin${n - 1}` : null;
}

/** May this go on a press count? A press action of the catalogue, one agent, or Nothing (null). */
export function okPress(id) {
  if (id === null) return true;
  if (typeof id !== "string") return false;
  if (id.startsWith(AGENT_PREFIX)) return AGENT_RE.test(id);
  return allowed(id, "press");
}

/** What n quick presses do on a button with this presses map (role: see defaultPress). */
export function pressFor(presses, n, role = "talk") {
  const k = String(n);
  return presses && Object.hasOwn(presses, k) ? presses[k] : defaultPress(n, role);
}

/** A button's role for its press counts: "talk" when its hold talks, else "side". */
export const pressRole = (hold) => (TALK_IDS.has(hold) ? "talk" : "side");

/** The press count in words. */
export const pressCountLabel = (n) => ({ 2: "Double press", 3: "Triple press" })[n] || `${n} presses`;

/** Actions that switch to an agent (the switch is confirmed by its name). */
const PICKS = new Set(["swap", "next", "prev", "operator", "lastSpoke"]);
export function picksAgent(id) {
  return Boolean(id) && (PICKS.has(id) || Boolean(ACTIONS_BY_ID[id]?.n) || String(id).startsWith(AGENT_PREFIX));
}

/** The Action button slot kinds, from the catalogue (actionslots.js KINDS). */
export function slotKinds() {
  const out = {};
  for (const kind of CATALOGUE.slots) {
    const a = CATALOGUE.actions.find((x) => x.slot === kind);
    if (a) out[kind] = { agent: Boolean(a.agent), label: a.slotLabel || a.label, word: a.word || "", ...(a.shortcutOnly ? { shortcutOnly: true } : {}) };
  }
  return out;
}

/** One line per action, to compare with the Swift table (tests). */
export function parityLine() {
  const acts = CATALOGUE.actions.map((a) => [a.id, a.press, a.hold, a.slot || "", a.locked].join("|")).join(";");
  const d = (bs) => Object.entries(defaultSlots(bs)).map(([k, s]) => `${k}=${s.press || "-"}/${s.hold || "-"}`).join(",");
  const one = [{ key: "ptt", main: true }];
  const four = [{ key: "a" }, { key: "ptt", main: true }, { key: "b" }, { key: "c" }];
  const presses = [2, 3, 4, 10, 11].map((n) => `${n}=${defaultPress(n) || "-"}`).join(",");
  const side = [2, 3].map((n) => `${n}=${defaultPress(n, "side") || "-"}`).join(",");
  return `PARITY actions=${acts} one=${d(one)} four=${d(four)} presses=${presses} side=${side}`;
}
