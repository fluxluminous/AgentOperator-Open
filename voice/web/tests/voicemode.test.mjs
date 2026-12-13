// Run: node web/tests/voicemode.test.mjs
// How an addressed message ends ("Hey FitBot, ..."): the pause rule, the follow-up
// window, closing phrase stripping and the return to the session on screen.
import assert from "node:assert/strict";
import { SEND_PAUSE_MS, FOLLOW_UP_MS, sendPauseMs, pauseToSend, manualSend, buttonSend, buttonAction, BUTTON_MAX_MS, followUpTarget, speechRoute, armFollowUp } from "../voicemode.js";
import { stripEndPhrase, joinParts, WAKE_CONFIG } from "../wake.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

test("constants: 2.5 s pause sends, 5 s follow-up window", () => {
  assert.equal(SEND_PAUSE_MS, 2500);
  assert.equal(FOLLOW_UP_MS, 5000);
});

test("sendPauseMs: Settings seconds, clamped, odd values fall back to 2.5 s", () => {
  assert.equal(sendPauseMs(2.5), 2500);
  assert.equal(sendPauseMs("3"), 3000);
  assert.equal(sendPauseMs(0.2), 1500);
  assert.equal(sendPauseMs(99), 6000);
  for (const v of [null, undefined, "", "abc", NaN]) assert.equal(sendPauseMs(v), 2500, String(v));
});

test("pause rule: sends only after 2.5 s of silence with words in hand", () => {
  const p = pauseToSend();
  const at = (silent, extra = {}) => p.decide({ now: 10000, lastVoiceAt: 10000 - silent, hasWords: true, ...extra });
  assert.equal(at(0), "wait");
  assert.equal(at(1000), "wait");
  assert.equal(at(2499), "wait");
  assert.equal(at(2500), "send");
  assert.equal(at(4000), "send");
});

test("pause rule: never sends while a segment is open or a part is still being transcribed", () => {
  const p = pauseToSend();
  const base = { now: 10000, lastVoiceAt: 0, hasWords: true };
  assert.equal(p.decide({ ...base, speaking: true }), "wait");
  assert.equal(p.decide({ ...base, pending: 1 }), "wait");
  assert.equal(p.decide(base), "send");
});

test("pause rule: no words yet waits (bare wake); an empty follow-up is dropped", () => {
  const p = pauseToSend();
  assert.equal(p.decide({ now: 10000, lastVoiceAt: 0, hasWords: false }), "wait");
  assert.equal(p.decide({ now: 10000, lastVoiceAt: 0, hasWords: false, followUp: true }), "drop");
  assert.equal(p.decide({ now: 10000, lastVoiceAt: 9000, hasWords: false, followUp: true }), "wait");
});

test("pause rule: the Settings value is honoured", () => {
  const p = pauseToSend({ pauseMs: sendPauseMs(4) });
  assert.equal(p.decide({ now: 10000, lastVoiceAt: 7000, hasWords: true }), "wait");
  assert.equal(p.decide({ now: 10000, lastVoiceAt: 6000, hasWords: true }), "send");
});

test("manual policy (tap to talk, a future 'send it' mode): pauses never send", () => {
  const p = manualSend();
  assert.equal(p.name, "manual");
  assert.equal(p.followUpMs, 0);
  assert.equal(p.decide({ now: 1e9, lastVoiceAt: 0, hasWords: true }), "wait");
});

test("closing phrase: optional early send, never in the sent text", () => {
  const ends = WAKE_CONFIG.defaultEndPhrases;
  assert.deepEqual(stripEndPhrase("Check the build logs, that's all.", ends), { body: "Check the build logs", ended: true });
  assert.deepEqual(stripEndPhrase("Check the build logs, send it", ends), { body: "Check the build logs", ended: true });
  assert.deepEqual(stripEndPhrase("That's all.", ends), { body: "", ended: true });
  // Not required: a message without one is unchanged (the pause sends it).
  assert.deepEqual(stripEndPhrase("Check the build logs and tell me what failed", ends), { body: "Check the build logs and tell me what failed", ended: false });
  // Mid-sentence it is ordinary text.
  assert.equal(stripEndPhrase("that's all the logs I have, read them", ends).ended, false);
});

test("follow-up window: same agent within 5 s, not after, not once he moved on screen", () => {
  const fu = armFollowUp({ sid: "hb", name: "FitBot", prior: "standby" }, 1000);
  assert.deepEqual(fu, { sid: "hb", name: "FitBot", prior: "standby", until: 6000 });
  assert.equal(followUpTarget(fu, { now: 1000, activeId: "hb" }), "hb");
  assert.equal(followUpTarget(fu, { now: 6000, activeId: "hb" }), "hb");
  assert.equal(followUpTarget(fu, { now: 6001, activeId: "hb" }), null);
  assert.equal(followUpTarget(fu, { now: 2000, activeId: "op" }), null);
  assert.equal(followUpTarget(null, { now: 2000, activeId: "hb" }), null);
  assert.equal(armFollowUp({ sid: "hb" }, 1000, 0), null); // a policy with no window
});

test("follow-up after a Quietly / Briefly message: to that agent while he stays on his own (no switch)", () => {
  const fu = armFollowUp({ sid: "hb", name: "FitBot", prior: "standby", aside: "op" }, 1000);
  assert.equal(fu.aside, "op");
  assert.equal(followUpTarget(fu, { now: 2000, activeId: "op" }), "hb"); // he is still on op: speech goes to hb
  assert.deepEqual(speechRoute({ followUp: fu, now: 2000, activeId: "op", standby: true }), { kind: "followup", sid: "hb" });
  assert.equal(followUpTarget(fu, { now: 2000, activeId: "pp" }), null); // he moved: the window no longer applies
  assert.equal(followUpTarget(fu, { now: 1000 + FOLLOW_UP_MS + 1, activeId: "op" }), null);
  assert.equal(armFollowUp({ sid: "hb", aside: "hb" }, 0).aside, undefined); // on screen already: an ordinary window
  assert.equal(armFollowUp({ sid: "hb" }, 0).aside, undefined);
});

test("speech routing: follow-up, then back to the session on screen (hands-free) or Off", () => {
  const fu = armFollowUp({ sid: "hb", name: "FitBot" }, 0);
  assert.deepEqual(speechRoute({ followUp: fu, now: 3000, activeId: "hb", standby: true }), { kind: "followup", sid: "hb" });
  assert.deepEqual(speechRoute({ followUp: fu, now: 5001, activeId: "hb", standby: true }), { kind: "wake", sid: null });
  assert.deepEqual(speechRoute({ followUp: fu, now: 5001, activeId: "hb", standby: false }), { kind: "active", sid: "hb" });
  // He picked another session on screen: that one gets hands-free speech, no follow-up.
  assert.deepEqual(speechRoute({ followUp: fu, now: 1000, activeId: "op", standby: false }), { kind: "active", sid: "op" });
  assert.deepEqual(speechRoute({ followUp: null, now: 0, activeId: "op", standby: false }), { kind: "active", sid: "op" });
});

// The dictation loop in app.js (dictTick, dictChunk, finishDictation, noteSpeechStart) is
// these functions composed. A small model of it, ticking every 250 ms like the app,
// replays a speech timeline and records what is sent where.
function simulate(timeline, { endMs = 30000, policy = pauseToSend(), activeId = "hb", standby = true, sttMs = 600 } = {}) {
  const ends = WAKE_CONFIG.defaultEndPhrases;
  const sent = [];
  let dict = null;
  let followUp = null;
  let seq = 0;
  const pendingParts = []; // {at, text, dict}
  const finish = (now) => {
    const text = joinParts(dict.parts);
    if (text) {
      sent.push({ at: now, sid: dict.sid, text, kind: dict.kind });
      followUp = armFollowUp({ sid: dict.sid, name: dict.sid, prior: "standby" }, now, policy.followUpMs);
    }
    dict = null;
  };
  const events = [...timeline].sort((a, b) => a.from - b.from);
  let speakingUntil = -1;
  for (let now = 0; now <= endMs; now += 50) {
    for (const e of events) {
      if (e.from === now) {
        if (e.wake) {
          dict = { sid: e.wake, kind: "wake", parts: [], lastVoiceAt: now, inflight: 0 };
          followUp = null;
        } else if (!dict) {
          const r = speechRoute({ followUp, now, activeId, standby });
          if (r.kind === "followup") {
            dict = { sid: r.sid, kind: "followup", parts: [], lastVoiceAt: now, inflight: 0 };
            followUp = null;
          } else if (r.kind === "active") {
            sent.push({ at: e.to, sid: r.sid, text: e.text, kind: "handsfree" });
            continue;
          } else continue; // Off: no wake phrase, nothing happens
        }
        speakingUntil = Math.max(speakingUntil, e.to);
        dict.inflight++;
        pendingParts.push({ at: e.to + sttMs, text: e.text, d: dict, seq: ++seq });
      }
      if (dict && now >= e.from && now <= e.to) dict.lastVoiceAt = now;
    }
    for (const p of pendingParts.filter((x) => x.at === now)) {
      p.d.inflight--;
      if (dict !== p.d) continue;
      const { body, ended } = stripEndPhrase(p.text, ends);
      if (body) dict.parts.push({ seq: p.seq, text: body });
      if (ended) finish(now);
    }
    if (dict && now % 250 === 0) {
      const v = policy.decide({ now, lastVoiceAt: dict.lastVoiceAt, speaking: now <= speakingUntil, pending: dict.inflight, hasWords: dict.parts.length > 0, followUp: dict.kind === "followup" });
      if (v === "send") finish(now);
      else if (v === "drop") dict = null;
    }
  }
  return sent;
}

test("model: mid-thought pauses under 2.5 s never split; one whole message, no closing phrase", () => {
  const sent = simulate([
    { from: 0, to: 0, wake: "hb" },
    { from: 0, to: 3000, text: "Check the overnight logs" },
    { from: 5000, to: 8000, text: "and tell me why the export failed" }, // 2 s pause
    { from: 10200, to: 12000, text: "then restart it." }, // 2.2 s pause
  ]);
  assert.equal(sent.length, 1, JSON.stringify(sent));
  assert.equal(sent[0].sid, "hb");
  assert.equal(sent[0].text, "Check the overnight logs and tell me why the export failed then restart it.");
  assert.ok(sent[0].at >= 12000 + 2500 && sent[0].at <= 12000 + 2500 + 300, String(sent[0].at));
});

test("model: the closing phrase still sends early and is stripped", () => {
  const sent = simulate([
    { from: 0, to: 0, wake: "hb" },
    { from: 0, to: 2000, text: "Check the logs, that's all." },
  ]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, "Check the logs");
  assert.ok(sent[0].at < 2000 + 2500, String(sent[0].at)); // before the pause would have
});

test("model: speech within 5 s of the send is a follow-up to the same agent", () => {
  const sent = simulate([
    { from: 0, to: 0, wake: "hb" },
    { from: 0, to: 2000, text: "Check the logs." },
    // sent at about 4500; follow-up starts 3 s later
    { from: 7500, to: 9000, text: "Also the backups." },
  ], { activeId: "hb" });
  assert.deepEqual(sent.map((x) => [x.sid, x.kind, x.text]), [["hb", "wake", "Check the logs."], ["hb", "followup", "Also the backups."]]);
});

test("model: after the window, Off ignores speech; hands-free sends to the session on screen", () => {
  const timeline = [
    { from: 0, to: 0, wake: "hb" },
    { from: 0, to: 2000, text: "Check the logs." },
    { from: 11000, to: 12000, text: "What time is it?" }, // window ended at about 9500
  ];
  const off = simulate(timeline, { standby: true });
  assert.deepEqual(off.map((x) => x.text), ["Check the logs."]);
  const hf = simulate(timeline, { standby: false, activeId: "op" });
  assert.deepEqual(hf.map((x) => [x.sid, x.kind, x.text]), [["hb", "wake", "Check the logs."], ["op", "handsfree", "What time is it?"]]);
});

test("model: a long pause after a follow-up opens nothing more; a new wake goes elsewhere", () => {
  const sent = simulate([
    { from: 0, to: 0, wake: "hb" },
    { from: 0, to: 1000, text: "One." },
    { from: 20000, to: 20000, wake: "op" },
    { from: 20000, to: 21000, text: "Two." },
  ]);
  assert.deepEqual(sent.map((x) => [x.sid, x.text]), [["hb", "One."], ["op", "Two."]]);
});

test("model: the manual policy (tap to talk) does not send on a pause", () => {
  const sent = simulate([
    { from: 0, to: 0, wake: "hb" },
    { from: 0, to: 1000, text: "Draft this" },
  ], { policy: manualSend() });
  assert.equal(sent.length, 0);
});

test("button policy (watch): pauses never send; past the cap it sends once quiet", () => {
  const p = buttonSend({ startedAt: 1000, maxMs: 120000 });
  assert.equal(p.name, "button");
  assert.equal(p.decide({ now: 60000, lastVoiceAt: 0, hasWords: true }), "wait");
  assert.equal(p.decide({ now: 121001, hasWords: true }), "send");
  assert.equal(p.decide({ now: 121001, hasWords: true, speaking: true }), "wait");
  assert.equal(p.decide({ now: 121001, hasWords: true, pending: 1 }), "wait");
  assert.equal(p.decide({ now: 121001, hasWords: false }), "drop");
  assert.equal(buttonSend({ maxMs: 0 }).decide({ now: 1e12, hasWords: true }), "wait");
  assert.equal(BUTTON_MAX_MS, 120000);
});

test("button actions: explicit start and stop, never a toggle", () => {
  assert.equal(buttonAction("start", { dict: null }), "open");
  assert.equal(buttonAction("start", { dict: { kind: "watch" } }), "already");
  assert.equal(buttonAction("start", { dict: { kind: "wake" } }), "replace");
  assert.equal(buttonAction("start", { dict: null, hasSession: false }), "no-session");
  assert.equal(buttonAction("stop", { dict: { kind: "watch" } }), "send");
  assert.equal(buttonAction("stop", { dict: { kind: "wake" } }), "idle");
  assert.equal(buttonAction("stop", { dict: null }), "idle");
  assert.equal(buttonAction("toggle", {}), "unknown");
});

test("model: the button policy sends nothing on a pause, only on stop", () => {
  const sent = simulate([
    { from: 0, to: 0, wake: "hb" },
    { from: 0, to: 1000, text: "Hold on" },
    { from: 9000, to: 10000, text: "then this" },
  ], { policy: buttonSend() });
  assert.equal(sent.length, 0);
});

console.log(`${passed} passed`);
