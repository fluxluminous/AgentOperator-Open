// Run: node web/tests/promptannounce.test.mjs
// A prompt in his way announces itself (promptannounce.js; Casey, Dec 6, 10:32 AM)
// The pure rules, and the 10:30 AM sequence from client.log.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PromptAnnouncer, announcePlan, heldWords, FRESH_MS, KNOCK_GAP_MS, heldSpeaks, HELD_FRESH_MS, SAME_BLOCK_MS, JUST_SAID_MS } from "../promptannounce.js";
import { heldOthers } from "../needsyou.js";

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok ${name}`); };
const clock = (start = 0) => { const c = { t: start, now: () => c.t }; return c; };
const at = (h, m, s) => Date.UTC(2026, 11, 6, h, m, s);

t("plan: at once with the knock; while he talks the knock now and the words wait; muted says nothing", () => {
  assert.deepEqual(announcePlan({}), { sound: true, speak: true, defer: false, how: "sound,spoken" });
  assert.deepEqual(announcePlan({ talking: true }), { sound: true, speak: false, defer: true, how: "sound,deferred-until-release" });
  assert.deepEqual(announcePlan({ muted: true, talking: true }), { sound: false, speak: false, defer: false, how: "muted" });
  assert.deepEqual(announcePlan({ knocked: true }), { sound: false, speak: true, defer: false, how: "spoken" });
});

t("one knock: a second one (ours or the send's needs-you bell) waits KNOCK_GAP_MS", () => {
  const c = clock(1000);
  const a = new PromptAnnouncer({ now: c.now });
  assert.equal(a.mayKnock(), true);
  assert.equal(a.plan().sound, true);
  a.knocked();
  assert.equal(a.mayKnock(), false);
  assert.equal(a.plan().sound, false);
  c.t += KNOCK_GAP_MS;
  assert.equal(a.mayKnock(), true);
});

t("once per prompt; the other kind of key counts only for FRESH_MS; alias joins the two", () => {
  const c = clock(0);
  const a = new PromptAnnouncer({ now: c.now });
  assert.equal(a.due("s", "fp:aa"), true);
  a.mark("s", "fp:aa");
  assert.equal(a.due("s", "fp:aa"), false);
  assert.equal(a.due("s", "at:1"), false, "the roster's key moments later is the same prompt");
  assert.equal(a.due("s", "fp:bb"), false, "another fingerprint moments later, nothing settled: the same block");
  a.settle("s");
  assert.equal(a.due("s", "fp:bb"), true, "after his answer or close: a new prompt (other fingerprint) is said");
  c.t += FRESH_MS;
  assert.equal(a.due("s", "at:1"), true, "a line said long ago does not cover the roster's key");
  a.alias("s", "at:1");
  assert.equal(a.due("s", "at:1"), false);
  assert.equal(a.due("other", "fp:aa"), true, "per session");
  // The roster announced, the card then read the same prompt (alias): a new card fingerprint
  // within the minute is a new prompt, said.
  const b = new PromptAnnouncer({ now: c.now });
  b.mark("s", "at:9");
  assert.equal(b.due("s", "fp:x"), false);
  b.alias("s", "fp:x");
  assert.equal(b.due("s", "fp:y"), false, "the card's screen moved on moments later: the same block");
  c.t += SAME_BLOCK_MS;
  assert.equal(b.due("s", "fp:y"), true, "a new fingerprint after a quiet minute is a new prompt");
  // A block seen before a reload: its roster key is not said again; it covers no other key.
  const r = new PromptAnnouncer({ now: c.now });
  r.seed("s", "at:7");
  assert.equal(r.due("s", "at:7"), false);
  assert.equal(r.due("s", "fp:z"), true);
  assert.equal(r.due("s", "at:8"), true, "a new ask after the reload");
});

// client.log: one menu in ZestStuff's
// terminal, never answered, read as fp fedbc0a55562 (16:45:40, his held message), cc5228f576c8
// (16:45:48), 35e567cbc80f (16:45:51), 52a2497ee8ba (16:45:54); the blocked line was said 4 times.
t("one unchanged block is announced once: a moving fingerprint, a reconnect and a bridge restart say nothing; a new block does", () => {
  const c = clock(at(16, 45, 40));
  const a = new PromptAnnouncer({ now: c.now });
  const sid = "aa49a2fb";
  const said = [];
  // app.js promptOnce, as it is: due, else alias.
  const once = (key) => (a.due(sid, key) ? (a.mark(sid, key), said.push(key)) : a.alias(sid, key));
  once("fp:fedbc0a55562");
  for (const [s, key] of [[48, "fp:cc5228f576c8"], [51, "fp:35e567cbc80f"], [54, "fp:52a2497ee8ba"]]) {
    c.t = at(16, 45, s);
    once(key);
  }
  assert.deepEqual(said, ["fp:fedbc0a55562"], "the 16:45 burst: said once");
  c.t += 5000; // the stream reconnects: the same card is shown again
  once("fp:52a2497ee8ba");
  c.t += 30000; // the bridge restarts: the card comes back, read with yet another fingerprint
  once("fp:52a2497ee8ba");
  c.t += 20000;
  once("fp:0d0d0d0d0d0d");
  assert.deepEqual(said, ["fp:fedbc0a55562"], "a reconnect and a restart: not said again");
  a.settle(sid); // he answers it on the card; the agent then stops at a different prompt
  c.t += 2000;
  once("fp:1e1e1e1e1e1e");
  assert.deepEqual(said, ["fp:fedbc0a55562", "fp:1e1e1e1e1e1e"], "a new block after his answer is said");
  c.t += SAME_BLOCK_MS; // a quiet minute, then the agent is blocked again (answered at the Mac)
  once("fp:2f2f2f2f2f2f");
  assert.equal(said.length, 3, "blocked again after a quiet minute: said");
});

t("words held for his release; dropped when the prompt is answered or closed meanwhile", () => {
  const c = clock(0);
  const a = new PromptAnnouncer({ now: c.now });
  a.defer({ sid: "s", key: "fp:aa", text: "X needs you.", why: "active" });
  a.defer({ sid: "t", key: "fp:bb", text: "Y needs you.", why: "active" });
  assert.deepEqual(a.takeDeferred(true), [], "still talking");
  assert.equal(a.cancel("t"), 1);
  c.t = 900;
  const out = a.takeDeferred(false);
  assert.deepEqual(out.map((d) => [d.sid, d.text, d.at]), [["s", "X needs you.", 0]]);
  assert.deepEqual(a.takeDeferred(false), [], "said once");
});

t("a held message: once per message, released with how long it waited, dropped when it fails", () => {
  const c = clock(10);
  const a = new PromptAnnouncer({ now: c.now });
  assert.equal(a.hold("m1", "s", "menu"), true);
  assert.equal(a.hold("m1", "s", "menu"), false, "the next poll with the same code is the same hold");
  assert.equal(a.holding("s"), true);
  a.held.get("m1").said = true;
  assert.equal(a.holding("s"), false);
  c.t = 81071;
  assert.deepEqual(a.release("m1"), { sid: "s", code: "menu", at: 10, said: true, waitedMs: 81061 });
  assert.equal(a.release("m1"), null, "logged once");
  a.hold("m2", "s", "menu");
  a.drop("m2");
  assert.equal(a.release("m2"), null);
});

t("the words for a held message: the bubble's wait line, then the prompt's line", () => {
  assert.equal(heldWords("Waiting: OperatorLab's terminal is showing a menu or a question.", "OperatorLab is blocked and needs you."),
    "Waiting: OperatorLab's terminal is showing a menu or a question. OperatorLab is blocked and needs you.");
  assert.equal(heldWords("Waiting: X's terminal has unsent text.", ""), "Waiting: X's terminal has unsent text.");
});

t("the card: a session holding his message comes first, whatever the pop-up setting", () => {
  const rows = [{ session_id: "a" }, { session_id: "b" }, { session_id: "c" }];
  const codes = { b: ["menu"], c: ["behind"], a: ["unsent_text"] };
  assert.deepEqual(heldOthers(rows, "a", (s) => codes[s] || []), ["b"]);
  assert.deepEqual(heldOthers(rows, "z", (s) => codes[s] || []), ["a", "b"]);
});

// The Dec 6 sequence (client.log), as the page decides it now. OperatorLab (56e90419):
// 10:13:44 the blocked line for its prompt was "said" in a gap while he was on another session
// (page hidden; the shell cut it as not heard): blockedvoice.js marked it once per block.
// 10:30:36.67 he sends from that session; 10:30:38.30 to 40.91 the quick acknowledgement plays;
// 10:30:38.76 the card comes up for the session he is in (fp 6049c1c48ca5);
// 10:30:41.66 the send's needs-you bell (code menu); 10:31:56 he answers; 10:31:57 delivered.
// Before: nothing was spoken (the card had no voice, the block counted as said at 10:13).
t("replay of 10:30 AM: the held message and the card announce at once, one knock, his words go after", () => {
  const c = clock(at(10, 13, 44));
  const a = new PromptAnnouncer({ now: c.now });
  a.mark("56e90419", "at:1796577224.2"); // the 10:13 blocked line (blockedTick marks it)
  const said = [];
  let knocks = 0;
  const announce = (plan, text) => { if (plan.sound) (a.knocked(), knocks++); if (plan.speak) said.push(text); return plan.how; };
  // 10:30:38.6: the delivery poll says "menu" for his message: held (always its wait line), and the
  // prompt's line too: what was said at 10:13 is 17 minutes old and another key.
  c.t = at(10, 30, 38) + 600;
  assert.equal(a.hold("2f2dd329", "56e90419", "menu"), true);
  const key = "fp:6049c1c48ca5"; // the card the held path brings to the front
  assert.equal(a.due("56e90419", key), true);
  a.mark("56e90419", key);
  a.alias("56e90419", "at:1796577224.2");
  const how = announce(a.plan({ talking: false }), heldWords("Waiting: OperatorLab's terminal is showing a menu or a question.", "OperatorLab is blocked and needs you."));
  a.held.get("2f2dd329").said = true;
  assert.equal(how, "sound,spoken");
  // 10:30:38.76: the card's own "shown" for the same prompt: not said twice.
  c.t = at(10, 30, 38) + 763;
  assert.equal(a.due("56e90419", key), false);
  // 10:30:41.66: the send's needs-you bell: skipped, we knocked 3 s before.
  c.t = at(10, 30, 41) + 664;
  assert.equal(a.mayKnock(), false);
  // The roster's block key every tick after: still the same prompt.
  c.t = at(10, 31, 50);
  assert.equal(a.due("56e90419", "at:1796577224.2"), false);
  // 10:31:57.587: delivered after he answered: released and logged.
  c.t = at(10, 31, 57) + 587;
  const r = a.release("2f2dd329");
  assert.ok(r && r.waitedMs > 78000 && r.waitedMs < 80000, JSON.stringify(r));
  assert.deepEqual(said, ["Waiting: OperatorLab's terminal is showing a menu or a question. OperatorLab is blocked and needs you."]);
  assert.equal(knocks, 1);
});

t("replay, held while he holds the talk: the knock at once, the words at his release", () => {
  const c = clock(0);
  const a = new PromptAnnouncer({ now: c.now });
  a.hold("m", "s", "menu");
  const p = a.plan({ talking: true });
  assert.equal(p.how, "sound,deferred-until-release");
  a.knocked();
  a.defer({ sid: "s", key: "fp:x", text: "Waiting: X's terminal is showing a menu or a question. X is blocked and needs you.", why: "held", id: "m" });
  c.t = 4000;
  assert.deepEqual(a.takeDeferred(true), []);
  c.t = 9000; // released
  const out = a.takeDeferred(false);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, "m");
  assert.equal(c.t - out[0].at, 9000);
});

t("a held message says its line once, when it is new (Casey, Dec 12, 2:32 AM)", () => {
  // client.log: FitBot's 28 hour old dictation restored by each reload and said three times in The Surveyor's chat.
  const now = 1_000_000_000;
  assert.equal(heldSpeaks({ id: "dict:e9b", created: now - 103240731, restored: true }, now), false, "restored by a reload");
  assert.equal(heldSpeaks({ id: "m", created: now - HELD_FRESH_MS - 1 }, now), false, "long held when first seen");
  assert.equal(heldSpeaks({ id: "m", created: now - 5000 }, now), true, "his message just now");
  assert.equal(heldSpeaks({ id: "m", order: now - 1000, created: now - 10 * HELD_FRESH_MS }, now), true, "order wins (his words' time)");
  assert.equal(heldSpeaks({ id: "m" }, now), true, "no time: as before");
  assert.equal(HELD_FRESH_MS, 120000);
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const f = app.indexOf("function promptHeldChange(it) {");
  const body = app.slice(f, app.indexOf("\n}\n", f));
  // Dec 12: still marked said and not announced; its card comes back silently (heldcard.js).
  assert.ok(/heldSpeaks\(it, Date\.now\(\)\)/.test(body) && /if \(bg \|\| old\) \{\s*promptAnn\.held\.get\(it\.id\)\.said = true;[^\n]*\n\s*return void heldCardBack\(/.test(body), "an old held message is marked said, not announced");
});

// Dec 15, 9:26 AM (SproutBot, spoken log): "SproutBot is blocked and needs you." at 9:26:20 (the
// blocked line in a gap, the account menu), then twice at 9:26:26 for the next menu (copy session),
// which he had answered on its card at 9:26:24.6: once by the open session's announcement
// (promptOnce, key at:1797351983.9) and once more by the Lightning round's own stop line.
t("Dec 15: a roster key from before his answer is not said; the round's line asks due() too", () => {
  const c = clock(1797351980000);
  const a = new PromptAnnouncer({ now: c.now });
  const sid = "ef164742";
  a.mark(sid, "at:1797351970.1"); // the blocked line in a gap (account menu)
  c.t = 1797351984637; // his answer on the copy-session card
  a.settle(sid);
  c.t = 1797351986241;
  assert.equal(a.due(sid, "at:1797351983.9"), false, "the row lagged: a prompt he answered");
  assert.equal(a.answeredBefore(sid, "at:1797351983.9"), true);
  assert.equal(a.due(sid, "at:1797351990.0"), true, "a prompt after his answer is new");
  // Said once by one path: the other path (the round stop) finds it not due, and knows it is playing.
  a.mark(sid, "at:1797351990.0");
  c.t += 110;
  assert.equal(a.due(sid, "at:1797351990.0"), false);
  assert.equal(a.saidWithin(sid), true);
  c.t += JUST_SAID_MS;
  assert.equal(a.saidWithin(sid), false);
  // A fingerprint key is never "answered before": the card's own settle rule covers it.
  assert.equal(a.answeredBefore(sid, "fp:abc"), false);
});

t("Dec 15: every round prompt line goes through roundPromptLine (once per block), and so does the gap line", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const fn = (name) => {
    const i = app.indexOf(`function ${name}(`);
    assert.ok(i >= 0, name);
    return app.slice(i, app.indexOf("\n}\n", i));
  };
  for (const name of ["rapidPromptHere", "rapidArrivePlanned"]) {
    const b = fn(name);
    assert.ok(b.includes("roundPromptLine("), `${name} uses roundPromptLine`);
    assert.ok(!b.includes("promptStopSay("), `${name} never speaks a prompt line on its own`);
  }
  const r = fn("roundPromptLine");
  assert.ok(/promptAnn\.due\(sid, key\)/.test(r) && /promptMark\(sid, key\)/.test(r), "checks and marks");
  const bt = fn("blockedTick");
  assert.ok(/promptAnn\.due\(sid, `at:\$\{p\.key\}`\)/.test(bt), "the gap line skips a block said or answered");
  const q = app.slice(app.indexOf('if (plan.how === "prompt") {'), app.indexOf('if (plan.how === "text") {'));
  assert.ok(q.includes("roundPromptLine(") && !q.includes("promptStopSay("), "rapidSayQuestion's prompt line too");
});

console.log(`${n} passed`);
