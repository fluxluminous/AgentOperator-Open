// The bolt's press after 10 s (Casey, Dec 9, 2026, about 1:20 PM: [the owner's words, omitted]
//
// ). The rule: a press more than 10 s after the round
// last changed mode by his own press (turned on, or stepped to the group) turns it off; within those
// 10 s it steps on as before (off, everyone, the group, off). The 11 s cases fail on the code before
// (boltTap took no time and stepped to the group at any time).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { boltTap, BOLT_OFF_AFTER_MS } from "../agentround.js";

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "..", "app.js"), "utf8");
const fn = (name) => {
  const i = app.indexOf(`function ${name}(`);
  assert.ok(i >= 0, name);
  return app.slice(i, app.indexOf("\n}\n", i) + 2);
};
const S = 1000;

test("one named constant: 10 s", () => {
  assert.equal(BOLT_OFF_AFTER_MS, 10 * S);
});

test("full round on 11 s: a press turns it off", () => {
  assert.deepEqual(boltTap({ on: true, selected: false, sinceMs: 11 * S }), { mode: "off", how: "tap", why: "past-10s" });
});

test("full round on 3 s: a press steps to the group, as before", () => {
  assert.deepEqual(boltTap({ on: true, selected: false, sinceMs: 3 * S }), { mode: "select", how: "tap", why: "cycle" });
});

test("group 11 s after stepping to it: a press turns it off", () => {
  assert.deepEqual(boltTap({ on: true, selected: true, sinceMs: 11 * S }), { mode: "off", how: "tap", why: "past-10s" });
});

test("group 3 s after stepping to it: today's cycle (its next step, off)", () => {
  assert.deepEqual(boltTap({ on: true, selected: true, sinceMs: 3 * S }), { mode: "off", how: "tap", why: "cycle" });
});

test("exactly 10 s still cycles; just past it turns off", () => {
  assert.equal(boltTap({ on: true, selected: false, sinceMs: 10 * S }).mode, "select");
  assert.equal(boltTap({ on: true, selected: false, sinceMs: 10 * S + 1 }).mode, "off");
});

test("off: a press always turns the full round on, however long it was off", () => {
  assert.deepEqual(boltTap({ on: false, sinceMs: Infinity }), { mode: "regular", how: "tap", why: "cycle" });
  assert.deepEqual(boltTap({ on: false, sinceMs: 60 * S }), { mode: "regular", how: "tap", why: "cycle" });
});

test("a round not switched by his press on this page (reload, another device, an agent): a press turns it off", () => {
  assert.equal(boltTap({ on: true, selected: false, sinceMs: Infinity }).mode, "off");
});

test("the walk: on, 3 s, the group, 3 s, off; on, 11 s, off", () => {
  const walk = (steps) => {
    let on = false, selected = false, at = 0, now = 0;
    const seen = [];
    for (const wait of steps) {
      now += wait;
      const t = boltTap({ on, selected, sinceMs: at ? now - at : Infinity });
      seen.push(t.mode);
      if (t.mode === "regular") (on = true), (selected = false), (at = now);
      else if (t.mode === "select") (selected = true), (at = now);
      else (on = false), (selected = false), (at = 0);
    }
    return seen;
  };
  assert.deepEqual(walk([1, 3 * S, 3 * S, 1 * S, 11 * S]), ["regular", "select", "off", "regular", "off"]);
  assert.deepEqual(walk([1, 9 * S, 11 * S]), ["regular", "select", "off"]); // the group gives a fresh 10 s; past them, off
  assert.deepEqual(walk([1, 9 * S, 9 * S]), ["regular", "select", "off"]); // within them, today's next step: off too
});

test("app.js: the bolt passes the time since the mode began, and the group step starts a fresh 10 s", () => {
  const b = fn("boltTapped");
  assert.match(b, /sinceMs = r\.modeAt \? Date\.now\(\) - r\.modeAt : Infinity/);
  assert.match(b, /roundBoltTap\(\{ on: r\.on, selected: rapidSelected\(\), sinceMs \}\)/);
  assert.match(b, /if \(t\.mode === "select"\) r\.modeAt = Date\.now\(\);/);
  assert.match(b, /clog\("rapid-toggle", \{[^}]*why: t\.why, secs:/); // logged: what it did, why, seconds since the mode began
});

test("app.js: every switch of his own starts the 10 s (bolt, button, a row's bolt); a reload or a sync does not", () => {
  const s = fn("rapidSet");
  assert.match(s, /r\.modeAt = on && why !== "init" && why !== "synced" \? Date\.now\(\) : 0;/);
});

test("the hardware button action: with the round on, a press turns it off (the same as the bolt past 10 s)", () => {
  assert.match(app, /rapidFire: \(\) => \(rapidSet\(!state\.rapid\.on, "button"\)/);
});

test("no voice command toggles the round (nothing to keep in step)", () => {
  const cmds = readFileSync(join(here, "..", "commands.js"), "utf8");
  assert.doesNotMatch(cmds, /rapid|lightning/i);
});
