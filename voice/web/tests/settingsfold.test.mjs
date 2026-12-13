// settingsfold.js: Settings regrouped into closed sections (the owner, 2026-12-12: [the owner's words, omitted]
// ). Pure regrouping: every control
// that was on the page keeps its id, exactly once; runtime sections go into their section, in
// order; a deep link opens the sections around its target; open or closed stays on this device.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ORDER, STORE_KEY, FOLD_CLASS, place, reveal, isEmpty, mountSettingsFold } from "../settingsfold.js";
import { DEV_IDS } from "../devbox.js";
import { SYNCED, placeOf } from "../settings.js";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const sheet = html.slice(html.indexOf('<div id="settingsSheet"'), html.indexOf('<header class="topbar">'));

// Every id inside the Settings sheet before the regrouping (index.html at origin/main, Dec 12).
const BEFORE = `alwaysOnMicRow alwaysOnMicSel alwaysOnSection alwaysOnState attentionVoiceSel audioLockDetail audioLockRow
audioLockSel backOnlineToggle bargeInToggle buildInfo buildSection cuesOut cuesPreview cuesRange cuesSound cuesToggle defSpeed
defSpeedOut defVoice deviceName devModeSection devModeToggle devSection dictInButtonToggle dictOpenBtn dictSection endPhrases
explainPromptsToggle handednessSel handoffAutoToggle handsFreeSettings interruptToggle leavePhrases linkLost linkLostOut
linkLostSection linkPairSection listenSoundToggle machineList minSpeechOut minSpeechRange outsideCaptureSel pairSection pauseOut
pauseRange phoneAlertsToggle placesSection quietWakeHint roundToggleList scrubBuzzSel scrubHoldOut scrubHoldRange
seenStateSection seenStateToggle sensOut sensRange settingsClose settingsSheet showTestToggle soundList soundsSection
speakHereToggle speechTuningSection sysVoice sysVoicePreview testSessionsSection thinkListenNoiseToggle thinkListenOut
thinkListenRange touchSwitchNameToggle updateList updateNowBtn updatesSection userName viewReturnOut viewReturnRange
wakeNamePause wakeNamePauseOut wakePhraseList wakeSilence wakeSilenceOut wakeTimingSection`.split(/\s+/);

// Rows that left the page on Dec 12 (pass 2, the owner's yes), their settings kept and set by
// agents (bridge tests/test_settings_off_page_1212.py): their ids are gone, every other id stays.
const REMOVED = `backOnlineToggle handsFreeSettings interruptToggle linkLost linkLostOut linkLostSection minSpeechOut
minSpeechRange seenStateSection seenStateToggle sensOut sensRange speechTuningSection viewReturnOut viewReturnRange
wakeNamePause wakeNamePauseOut wakeSilence wakeSilenceOut wakeTimingSection`.split(/\s+/);

test("every settings control id that existed before is still there, exactly once, in the sheet (but the rows removed Dec 12)", () => {
  assert.equal(BEFORE.length, 83);
  assert.equal(REMOVED.length, 20);
  for (const id of REMOVED) {
    assert.ok(BEFORE.includes(id), id);
    assert.ok(!html.includes(`id="${id}"`), `${id} left the page`);
  }
  for (const id of BEFORE.filter((x) => !REMOVED.includes(x)).concat(["somedayReviewSel", "soundListFold"])) {
    const all = html.match(new RegExp(`id="${id}"`, "g")) || [];
    assert.equal(all.length, 1, `${id} once in index.html`);
    assert.ok(sheet.includes(`id="${id}"`), `${id} inside the Settings sheet`);
  }
});

test("seven closed sections and Advanced, in the proposal's order, with plain names", () => {
  const folds = [...sheet.matchAll(/<details id="(sg\w+)" class="dev-box settings-fold">\s*<summary><span class="sg-name">([^<]+)<\/span>/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(folds, [["sgTalking", "Talking"], ["sgHearing", "Hearing replies"], ["sgSounds", "Sounds"], ["sgAgents", "Agents and you"],
    ["sgButtons", "Buttons"], ["sgPlaces", "Places"], ["sgDevices", "Phones and Macs"], ["sgAdvanced", "Advanced"]]);
  assert.ok(!/settings-fold"? open/.test(sheet) && !/class="dev-box settings-fold" open/.test(sheet), "none open in the markup");
  const top = sheet.slice(sheet.indexOf('<section id="settingsTop">'), sheet.indexOf('<details id="sgTalking"'));
  for (const id of ["cuesRange", "defVoice", "defSpeed", "attentionVoiceSel"]) assert.ok(top.includes(`id="${id}"`), `${id} on top`);
  const adv = sheet.slice(sheet.indexOf('<details id="sgAdvanced"'));
  assert.ok(adv.indexOf('id="devModeSection"') < adv.indexOf('<details id="devSection" class="dev-box" data-dev>'), "Developer mode just above the box, both in Advanced");
  // Dec 12: Advanced is open to anyone; only the lab and the connection tests need Developer mode.
  const box = adv.slice(adv.indexOf('<details id="devSection"'));
  assert.ok(adv.indexOf('id="showTestToggle"') < adv.indexOf('<details id="devSection"'), "Show test sessions outside the Developer box");
  assert.deepEqual(DEV_IDS, ["bleLabSection", "linkSection"]);
  assert.ok(!/<section/.test(box.slice(0, box.indexOf("</details>"))), "the box holds only what the lab modules add");
  // Web build and Updates moved to Phones and Macs, shown to everyone (they were Developer mode only).
  const dev = sheet.slice(sheet.indexOf('<details id="sgDevices"'), sheet.indexOf('<details id="sgAdvanced"'));
  for (const id of ["buildSection", "updateNowBtn", "updatesSection", "updateList"]) assert.ok(dev.includes(`id="${id}"`), `${id} in Phones and Macs`);
  // The 23 sounds fold behind one row inside Sounds; the Lightning round sound list stays out.
  const snd = sheet.slice(sheet.indexOf('<details id="sgSounds"'), sheet.indexOf('<details id="sgAgents"'));
  const fold = snd.slice(snd.indexOf('<details id="soundListFold"'), snd.indexOf("</details>"));
  assert.ok(/<summary>Hear every sound<\/summary>/.test(fold) && fold.includes('id="soundList"') && !fold.includes('id="roundToggleList"'));
  // The someday row in Agents and you, plain words.
  const ag = sheet.slice(sheet.indexOf('<details id="sgAgents"'), sheet.indexOf('<details id="sgButtons"'));
  assert.ok(ag.includes('<label for="somedayReviewSel">Someday items come back</label>'));
  assert.deepEqual([...ag.matchAll(/<option value="(\w+)">([^<]+)<\/option>/g)].map((m) => [m[1], m[2]]),
    [["monthly", "Once a month"], ["weekly", "Every week"], ["never", "Never"]]);
});

test("open or closed is this device's only, never synced to the bridge", () => {
  assert.equal(STORE_KEY, "fleetvoice.settingsOpen");
  assert.equal(SYNCED.settingsOpen, undefined);
  assert.equal(placeOf(STORE_KEY, "dev-1"), null);
  assert.equal(FOLD_CLASS, "settings-fold");
});

// A tiny DOM: enough for place(), reveal() and isEmpty().
function makeDoc() {
  const byId = new Map();
  const node = (id, tagName = "SECTION") => {
    const n = {
      id, tagName, children: [], parentNode: null, hidden: false, open: false,
      get parentElement() { return this.parentNode; },
      get lastElementChild() { return this.children[this.children.length - 1] || null; },
      appendChild(c) { return this.insertBefore(c, null); },
      insertBefore(c, ref) {
        if (c.parentNode) c.parentNode.children.splice(c.parentNode.children.indexOf(c), 1);
        const i = ref ? this.children.indexOf(ref) : -1;
        if (i < 0) this.children.push(c); else this.children.splice(i, 0, c);
        c.parentNode = this;
        return c;
      },
    };
    if (id) byId.set(id, n);
    n.ownerDocument = doc;
    return n;
  };
  const doc = { getElementById: (id) => byId.get(id) || null, node };
  return doc;
}

test("sections added later go into their section, in order; Advanced stays last; unknown ones stay put", () => {
  const doc = makeDoc();
  const card = doc.node("card", "DIV");
  const g = {};
  for (const id of ["sgTalking", "sgHearing", "sgButtons", "sgDevices", "sgAdvanced"]) g[id] = card.appendChild(doc.node(id, "DETAILS"));
  g.sgTalking.appendChild(doc.node("wakeSection"));
  g.sgTalking.appendChild(doc.node("listenSection"));
  g.sgTalking.appendChild(doc.node("dictSection"));
  g.sgHearing.appendChild(doc.node("hearSection"));
  g.sgHearing.appendChild(doc.node("sysVoiceSection"));
  g.sgHearing.appendChild(doc.node("scrubSection"));
  g.sgButtons.appendChild(doc.node("alwaysOnSection"));
  g.sgDevices.appendChild(doc.node("pairSection"));
  g.sgDevices.appendChild(doc.node("updatesSection"));
  g.sgAdvanced.appendChild(doc.node("testSessionsSection"));
  g.sgAdvanced.appendChild(doc.node("devModeSection"));
  const box = g.sgAdvanced.appendChild(doc.node("devSection", "DETAILS"));
  // Appended the way the modules do: straight onto the card, in load order.
  for (const id of ["ttsSection", "sttSection", "actionButtonSection", "buttonsSection", "buttonConnectSection", "nativeUpdateSection", "linkSection", "bleLabSection", "flicSection", "actionButtonDevSection", "lockTalkSection", "sttKeepSection", "mystery"]) card.appendChild(doc.node(id));
  place(card);
  const ids = (n) => n.children.map((c) => c.id);
  assert.deepEqual(ids(g.sgTalking), ["wakeSection", "listenSection", "sttSection", "dictSection"]);
  assert.deepEqual(ids(g.sgHearing), ["hearSection", "sysVoiceSection", "ttsSection", "scrubSection"]);
  assert.deepEqual(ids(g.sgButtons), ["buttonsSection", "buttonConnectSection", "actionButtonSection", "alwaysOnSection"]);
  assert.deepEqual(ids(g.sgDevices), ["pairSection", "nativeUpdateSection", "updatesSection"]);
  assert.deepEqual(ids(g.sgAdvanced), ["testSessionsSection", "lockTalkSection", "flicSection", "sttKeepSection", "actionButtonDevSection", "devModeSection", "devSection"]);
  assert.deepEqual(ids(box), ["bleLabSection", "linkSection"]);
  assert.deepEqual(ids(card), ["sgTalking", "sgHearing", "sgButtons", "sgDevices", "mystery", "sgAdvanced"]);
  assert.deepEqual(place(card), [], "a second pass moves nothing");
  assert.ok(DEV_IDS.every((id) => ORDER.devSection.includes(id)), "every Developer box section still goes into the box");
});

test("a deep link opens the sections around its target first", () => {
  const doc = makeDoc();
  const card = doc.node("card", "DIV");
  const adv = card.appendChild(doc.node("sgAdvanced", "DETAILS"));
  const box = adv.appendChild(doc.node("devSection", "DETAILS"));
  const lab = box.appendChild(doc.node("bleLabSection"));
  assert.equal(reveal("bleLabSection", doc), lab);
  assert.ok(adv.open && box.open, "both folds open");
  const buttons = card.appendChild(doc.node("sgButtons", "DETAILS")).appendChild(doc.node("buttonsSection"));
  assert.equal(reveal(buttons), buttons);
  assert.ok(buttons.parentNode.open);
  assert.equal(reveal("nothingHere", doc), null);
});

test("an empty section hides (Places off an iPhone)", () => {
  const doc = makeDoc();
  const fold = doc.node("sgPlaces", "DETAILS");
  fold.appendChild(doc.node("", "SUMMARY"));
  const places = fold.appendChild(doc.node("placesSection"));
  places.hidden = true;
  assert.ok(isEmpty(fold));
  places.hidden = false;
  assert.ok(!isEmpty(fold));
});

test("mount restores what was open on this device and remembers a tap", () => {
  const folds = ["sgTalking", "sgSounds"].map((id) => {
    const f = { id, open: false, hidden: false, children: [], on: {}, querySelector: () => null, querySelectorAll: () => [], addEventListener(ev, fn) { this.on[ev] = fn; } };
    return f;
  });
  const store = new Map([[STORE_KEY, JSON.stringify(["sgSounds"])]]);
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const card = { querySelectorAll: (sel) => (sel === `details.${FOLD_CLASS}` ? folds : []), ownerDocument: null };
  mountSettingsFold(card, { storage, devOn: () => false });
  assert.deepEqual(folds.map((f) => f.open), [false, true], "closed by default, Sounds as he left it");
  folds[0].open = true;
  folds[0].on.toggle();
  assert.deepEqual(JSON.parse(store.get(STORE_KEY)).sort(), ["sgSounds", "sgTalking"]);
  folds[1].open = false;
  folds[1].on.toggle();
  assert.deepEqual(JSON.parse(store.get(STORE_KEY)), ["sgTalking"]);
});
