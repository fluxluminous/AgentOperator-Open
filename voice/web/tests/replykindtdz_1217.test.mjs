// replykindtdz_1217.test.mjs: the red "Something went wrong" banner (Dec 17, 6:15 PM, build 488c1ef75d).
// noteReplyKind read `k` one line before `const k`, so every reply end threw
// "ReferenceError: Cannot access 'k' before initialization" (app.js:22311, from onAwayEvent and
// onExternalEvent), and Flow's question hold never learned that a reply asked him something.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");

function body(name) {
  const at = app.indexOf(`function ${name}(`);
  assert.ok(at >= 0, name);
  return app.slice(at, app.indexOf("\n}\n", at) + 3);
}

function run(ev, kind) {
  const replyAsked = new Map();
  const logs = [];
  const deps = {
    replyKindLogged: new Set(),
    replyAsked,
    replyKind: () => ({ kind, declared: null, fallback: false, why: "test" }),
    userName: () => "Casey",
    clog: (e, o) => logs.push([e, o]),
    state: { rapid: { on: true }, turnSentences: {} },
    ackTurns: new Set(),
    logAck: () => {},
    ackSilence: () => ({}),
    roundAck: () => ({ ack: false }),
    document: { querySelectorAll: () => [] },
    CSS: { escape: (s) => s },
    kept: { has: () => false },
    keptClose: () => {},
    renderKeptLater: () => {},
  };
  const fn = new Function(...Object.keys(deps), `${body("noteReplyKind")}\nreturn noteReplyKind;`)(...Object.values(deps));
  fn("339dd16f", ev, "away");
  return { replyAsked, logs };
}

test("6:15 PM: a reply ending away does not throw, and its kind is logged", () => {
  const { logs } = run({ turn_id: "ef3b57c3ecbd", text: "Done. The sync is in." }, "news");
  assert.equal(logs[0][0], "reply-kind");
});

test("a reply that asks him is noted for Flow's question hold", () => {
  assert.equal(run({ turn_id: "t1", text: "Which one should I keep" }, "needs").replyAsked.get("339dd16f").asks, true);
  assert.equal(run({ turn_id: "t2", text: "Should I go ahead?" }, "news").replyAsked.get("339dd16f").asks, true);
  assert.equal(run({ turn_id: "t3", text: "Done." }, "news").replyAsked.get("339dd16f").asks, false);
});
