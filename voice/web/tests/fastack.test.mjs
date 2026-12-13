import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fastAckVerdict, isFastAck, markFastAck, SETTING } from "../fastack.js";

test("spoken only when nothing else has the floor", () => {
  assert.equal(fastAckVerdict({ on: true, here: true }), null);
  assert.equal(fastAckVerdict({}), null);
});

test("each reason to stay silent", () => {
  const cases = {
    off: { on: false }, "agent-first": { agentText: true }, muted: { muted: true }, talking: { talking: true },
    playing: { playing: true }, away: { away: true }, quiet: { quiet: true }, "confirm-only": { confirmOnly: true },
    "other-device": { here: false },
  };
  for (const [why, f] of Object.entries(cases)) assert.equal(fastAckVerdict({ on: true, here: true, ...f }), why, why);
});

test("the page hook is a line with no turn, in the agent's voice", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const at = app.indexOf('case "fast_ack":');
  assert.ok(at > 0);
  const body = app.slice(at, app.indexOf("break;", at));
  assert.match(body, /speak\(ev\.text, state\.activeId, \{ fastAck: true, ackEl \}\)/); // no turn_id, no sysVoice
  assert.ok(!/turn_id:/.test(body) && !/receipts\./.test(body) && !/stopThinking/.test(body));
  assert.equal(SETTING, "fastAck");
});

test("shown as it is spoken, in the quieter reply look, never counted or part of the reply", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const at = app.indexOf('case "fast_ack":');
  const body = app.slice(at, app.indexOf("break;", at));
  // made only on the spoken path, right before speak, and logged with the turn
  const shown = body.indexOf("markFastAck(addMessage(\"assistant\", ev.text");
  assert.ok(shown > body.indexOf("if (!why)") && shown < body.indexOf("speak(ev.text"));
  assert.match(body, /clog\("fast-ack-shown", \{ turn: ev\.for_turn/);
  assert.ok(!/notice|rapid|unread|markUnplayed/i.test(body));
  // never unread, unheard or in the routine count; never the start of the agent's reply
  assert.match(app, /function silentEl\(el\) \{[^}]*\n\s*if \(isFastAck\(el\)\) return true;/);
  assert.match(app, /\.msg\.assistant\.quiet:not\(\.live\):not\(\[data-fast-ack\]\)/);
  assert.match(app, /function turnGroup\(el\) \{\n[^\n]*\n[^\n]*isFastAck\(el\)\) return out;/);
  assert.match(app, /function turnBubbles\(el\)[\s\S]{0,300}isFastAck\(n\)\) continue;/);
  // the reading highlight follows it like any spoken line
  assert.match(app, /\[m\.ackEl \|\| msgForItem\(item\)\]/);
});

test("markFastAck dresses a bubble in the existing quiet look", () => {
  const classes = new Set(["msg", "assistant"]);
  const el = { dataset: {}, classList: { add: (c) => classes.add(c) } };
  assert.equal(isFastAck(el), false);
  assert.equal(markFastAck(el, "t1"), el);
  assert.ok(isFastAck(el) && el.dataset.fastAckFor === "t1" && classes.has("quiet"));
  assert.equal(isFastAck(null), false);
});
