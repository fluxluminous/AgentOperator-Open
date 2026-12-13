// A loop's question is shown where he is looking when the app says it (loopbubble.js; Casey, Dec 6,
// about 3:49 PM, CoinBot L-69: [the owner's words, omitted]
// ).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createLoopBubbles, loopHeader, markedHeader, isLoopLine, isLocalLine, SKIPPED_MARK, KEEP_MAX, lineShownHere } from "../loopbubble.js";

const NOW = new Date(2026, 11, 6, 15, 49).getTime();
const L69 = { ref: "coinbot@redmac/L-69", id: "L-69", agent: "coinbot", title: "Set up quarterly estimated tax payments", due: "2026-12-12", since: "2026-12-02" };
const Q = "Do you want me to set up the Q4 estimated payment for January 15?";

function fakeEl() {
  const el = { dataset: {}, isConnected: true, removed: false, header: "" };
  el.remove = () => ((el.removed = true), (el.isConnected = false));
  return el;
}
function harness() {
  const made = [], placed = [], logs = [], marks = [];
  const lb = createLoopBubbles({
    make: (x) => {
      const el = fakeEl();
      Object.assign(el, x);
      el.dataset.loopQ = x.id;
      made.push(el);
      return el;
    },
    place: (el) => ((el.isConnected = true), placed.push(el)),
    marked: (el, state, header) => ((el.header = header), marks.push(state)),
    log: (ev, f) => logs.push({ ev, ...f }),
    now: () => NOW,
  });
  return { lb, made, placed, logs, marks };
}

test("the header: loop id, title, and the Open loops list's due and age labels", () => {
  assert.equal(loopHeader(L69, Q, NOW), "L-69 · Set up quarterly estimated tax payments · due Dec 12 · 4d");
  // a question read from the title (no Question: line) does not repeat it
  assert.equal(loopHeader(L69, "Set up quarterly estimated tax payments. Closes when it is paid.", NOW), "L-69 · due Dec 12 · 4d");
  assert.equal(loopHeader({ id: "L-3" }, "x", NOW), "L-3");
  assert.equal(markedHeader("L-3", "skipped"), `L-3 · ${SKIPPED_MARK}`);
  assert.equal(markedHeader("L-3", "answered"), "L-3");
});

test("said: shown at once as its own bubble with the question as its text, logged with session and loop id", () => {
  const { lb, made, logs } = harness();
  const el = lb.show("dc83b964-e49c", L69, Q, { round: "lightning" });
  assert.equal(made.length, 1);
  assert.equal(el.text, Q);
  assert.equal(el.at, NOW);
  assert.match(el.header, /^L-69 · /);
  assert.ok(isLoopLine(el) && isLocalLine(el));
  assert.deepEqual(logs.find((x) => x.ev === "loop-question-shown"), { ev: "loop-question-shown", sid: "dc83b964", loop: "L-69", ref: L69.ref, round: "lightning", again: undefined });
  assert.equal(JSON.stringify(logs).includes("estimated payment"), false, "ids only, never his loop's words");
  assert.equal(lb.current("dc83b964-e49c").id, "L-69");
});

test("nothing to show: no session, no words", () => {
  const { lb, made } = harness();
  assert.equal(lb.show("", L69, Q), null);
  assert.equal(lb.show("s1", L69, "  "), null);
  assert.equal(made.length, 0);
});

test("next or skip: the bubble stays with the skipped mark; an answer leaves it as it is", () => {
  const { lb, made, marks } = harness();
  lb.show("s1", L69, Q);
  assert.ok(lb.mark("s1", L69.ref, "skipped"));
  assert.equal(made[0].removed, false);
  assert.match(made[0].header, / · skipped$/);
  assert.equal(lb.mark("s1", L69.ref, "answered"), false, "one state only");
  assert.equal(lb.current("s1"), null);
  lb.show("s2", { ...L69, ref: "x/L-1", id: "L-1" }, Q);
  assert.ok(lb.mark("s2", "x/L-1", "answered"));
  assert.deepEqual(marks, ["skipped"], "an answer draws nothing: his message lands under it");
});

test("a history redraw puts it back by its time; the same loop asked again is one bubble", () => {
  const { lb, made, placed } = harness();
  lb.show("s1", L69, Q);
  assert.equal(lb.redraw("s1"), 0, "still on screen: nothing to do");
  made[0].isConnected = false; // the transcript was drawn again (a reconnect, a switch back)
  assert.equal(lb.redraw("s1"), 1);
  assert.equal(placed[0], made[0]);
  lb.show("s1", L69, Q); // asked again while still open (a resumed round)
  assert.equal(made[0].removed, true);
  assert.equal(lb.state.get("s1").length, 1);
  for (let i = 0; i < KEEP_MAX + 5; i++) lb.show("s3", { ref: `r${i}`, id: `L-${i}` }, Q);
  assert.equal(lb.state.get("s3").length, KEEP_MAX);
});

test("app.js: both rounds show it through the one mechanism, as it is said, highlighted, never a reply", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  // Lightning round: the text path of a loop arrival shows the bubble and speaks with it
  const t = app.indexOf('if (plan.how === "text") {');
  const body = app.slice(t, app.indexOf("return;", t));
  assert.match(body, /clog\("rapid-question", \{ sid, how: "text", kind: c\.kind, loop: c\.loop\?\.id \|\| undefined \}\)/);
  assert.ok(body.indexOf('loopQuestion(sid,') > body.indexOf('clog("rapid-question"'), "shown next to the speech log line");
  assert.ok(body.indexOf("loopQuestion(sid,") < body.indexOf("speak(plan.text"), "shown before it is said");
  assert.match(body, /speak\(plan\.text, sid, \{ rapidText: true, \.\.\.lq, \.\.\.convLeadOf\(li\) \}\)/); // "Conversation." preface (convlead.js, L-175)
  // the round for one agent: since Dec 9, 7:05 PM its agent's own opening (sayRoundOpening), never the
  // stored line ([the owner's words, omitted]); a loop stop with no live
  // opening says nothing at either path
  assert.ok(!/\.\.\.loopQuestion\(sid, c\.item, line, "agent"\)/.test(app));
  assert.match(body, /if \(c\.kind === "loop"\) return void storedLineRefused\(sid, c, "receipt"\);/);
  // the highlight and the playing look follow its bubble
  assert.match(app, /if \(m\.lineEl\) return m\.lineEl;/);
  assert.match(app, /!m\.ackEl && !m\.lineEl\) \|\| !item\.text\) return;/);
  // never unread, unheard, counted, or part of the agent's reply
  assert.match(app, /function silentEl\(el\) \{[\s\S]{0,400}if \(isLoopLine\(el\)\) return true;/);
  assert.match(app, /function turnGroup\(el\) \{\n[^\n]*\n[^\n]*isLoopLine\(el\)/);
  assert.match(app, /\.msg\.assistant\.quiet:not\(\.live\):not\(\[data-fast-ack\]\):not\(\[data-loop-q\]\)/);
  // a history redraw keeps it; the speech start is logged with kind and loop id
  assert.match(app, /function drawHistory\([\s\S]{0,2500}loopQ\(\)\.redraw\(id\)/);
  assert.match(app, /clog\("loop-question-spoken", \{ sid: [^}]*kind: "loop", loop: item\.meta\.loopQ/);
  // his skip marks it; his answer (either round) settles it
  assert.match(app, /loops\(\)\.pass\(r\.visit\)\) \{\n\s*loopQ\(\)\.mark\(sid, r\.visit\.loop\.ref, "skipped"\)/);
  assert.match(app, /if \(res\.pass && res\.tag\?\.kind === "loop"\) loopQ\(\)\.mark\(sid, res\.tag\.loop\?\.ref, "skipped"\)/);
  assert.match(app, /if \(rt\?\.kind === "loop"(?: && !loopIsQuestionBack\(text\))?\) loopQ\(\)\.mark\(id, rt\.loop\?\.ref, "answered"\);/); // a question back leaves it waiting (Dec 9)
  // the bubble is local: made with addMessage, no delivery, no receipt, no history write
  const f = app.indexOf("function loopQ() {");
  const mk = app.slice(f, app.indexOf("\n}\n", f));
  assert.ok(/addMessage\("assistant", text, at\)/.test(mk) && /classList\.add\("quiet"\)/.test(mk) && /tagSource\(el, header\)/.test(mk));
  assert.ok(!/sendText|receipts\.|histCache|deliveries|api\./.test(mk));
});

test("a line about one agent is never shown in another agent's chat (Casey, Dec 12, 2:32 AM)", () => {
  // "Why is this being presented as if it is a message from you": FitBot's held-message line in The Surveyor's chat.
  assert.equal(lineShownHere("blocked", "fitbot", "surveyor"), false);
  assert.equal(lineShownHere("blocked", ["a", "b"], "surveyor"), false, "the gap line about other sessions");
  assert.equal(lineShownHere("blocked", "fitbot", "fitbot"), true, "in its own chat (a round stop there)");
  assert.equal(lineShownHere("blocked", ["a", "fitbot"], "fitbot"), true);
  assert.equal(lineShownHere("blocked", null, "surveyor"), true, "a caller that names no one: as before");
  assert.equal(lineShownHere("blocked", "fitbot", null), false, "no conversation on screen: nowhere to show it");
  assert.equal(lineShownHere("attention", "fitbot", "surveyor"), true, "other kinds keep their place");
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const f = app.indexOf("function shownLine(kind, text, about = null) {");
  assert.ok(f > 0 && /lineShownHere\(kind, about, state\.activeId\)/.test(app.slice(f, f + 900)));
  for (const call of ['shownLine("blocked", t.line, t.sids)', 'shownLine("blocked", line, sid)', 'shownLine("blocked", text, sid)'])
    assert.ok(app.includes(call), call);
});
