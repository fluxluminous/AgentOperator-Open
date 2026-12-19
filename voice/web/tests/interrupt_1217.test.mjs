// interrupt.js: who may interrupt him with sound or voice (Dec 17, L-299).
//   node web/tests/interrupt_1217.test.mjs
import assert from "node:assert/strict";
import { StartedBy, mayInterrupt, redFirst, ownStart, STARTED_MS, KEY } from "../interrupt.js";

let fails = 0;
const t = (name, fn) => {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    fails++;
    console.log(`FAIL ${name}\n     ${e.message}`);
  }
};
const store = () => {
  const m = new Map();
  return { get: (k, d) => (m.has(k) ? m.get(k) : d), set: (k, v) => m.set(k, v) };
};
const H = 3600 * 1000;

t("an ask marked Important high may interrupt, whoever it is", () => {
  assert.equal(mayInterrupt({ important: "high" }, 1e9).ok, true);
  assert.equal(mayInterrupt({ important: "High" }, 1e9).why, "important");
  assert.equal(mayInterrupt({ important: "normal" }, 1e9).ok, false);
  assert.equal(mayInterrupt({}, 1e9).why, "not-started");
});

t("an agent he went to himself and gave work to, within the hour: may interrupt", () => {
  const s = new StartedBy(store());
  s.arrive("A", "wake", false);
  assert.equal(s.sent("A", 1000), true);
  assert.equal(mayInterrupt({ startedAt: s.at("A") }, 1000 + H - 1).ok, true);
  assert.equal(mayInterrupt({ startedAt: s.at("A") }, 1000 + H - 1).why, "started");
  assert.equal(mayInterrupt({ startedAt: s.at("A") }, 1000 + H + 1).ok, false, "over the hour: silent");
  for (const by of ["tap", "row", "button", "swipe", "create", "voice"]) assert.equal(ownStart(by, false), true, by);
});

t("an agent he merely answered does not count (its ask, its opening, a round stop, a notice)", () => {
  const s = new StartedBy(store());
  s.arrive("B", "wake", true); // his own way there, but it was waiting on him: a reply to its ask
  assert.equal(s.sent("B", 5000), false);
  for (const by of ["rapid", "chip", "notice", "banner", "agent", "flow-carry", "agent-round"]) {
    s.arrive("C", by, false);
    assert.equal(s.sent("C", 5000), false, by);
  }
  assert.equal(mayInterrupt({ startedAt: s.at("B") }, 6000).ok, false);
  assert.equal(mayInterrupt({ startedAt: s.at("C") }, 6000).ok, false);
});

t("a message to another session than the one he arrived at is not a start; starts are kept in prefs", () => {
  const p = store();
  const s = new StartedBy(p);
  s.arrive("A", "tap", false);
  assert.equal(s.sent("Z", 10), false);
  assert.equal(s.sent("A", 20), true);
  assert.equal(new StartedBy(p).at("A"), 20, "a reload keeps it");
  assert.deepEqual(Object.keys(p.get(KEY)), ["A"]);
  assert.equal(STARTED_MS, H);
});

t("work he gave without going there (a relayed note, a row hold) counts, unless it answered something open", () => {
  const s = new StartedBy(store());
  assert.equal(s.gave("R", false, 100), true);
  assert.equal(s.at("R"), 100);
  assert.equal(s.gave("Q", true, 100), false);
  assert.equal(s.at("Q"), 0);
});

t("a red (blocked) pill always sits on top; the rest keep the newest-first order", () => {
  const items = [{ sid: "new" }, { sid: "red1", red: true }, { sid: "mid" }, { sid: "red2", red: true }, { sid: "old" }];
  assert.deepEqual(redFirst(items, (c) => c.red).map((c) => c.sid), ["red1", "red2", "new", "mid", "old"]);
  assert.deepEqual(redFirst(items.filter((c) => !c.red), (c) => c.red).map((c) => c.sid), ["new", "mid", "old"]);
});

console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
