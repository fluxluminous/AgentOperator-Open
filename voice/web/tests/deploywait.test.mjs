// "Update now" while a bridge deploy waits for his quiet gap (Casey, Dec 9, 2026): deploywait.js.
import assert from "node:assert/strict";
import { DeployWait, CARRY_MS } from "../deploywait.js";

const t0 = 1_000_000;
const waiting = { type: "deploy_waiting", waiting: true, commit: "abc1234def", reason: "auto-update abc1234", since: 1765300000 };

// Nothing waits: no pill.
let d = new DeployWait();
assert.equal(d.showPill, false);
assert.equal(d.press(t0), false, "a press with nothing waiting releases nothing");
assert.equal(d.apply({ type: "deploy_waiting", waiting: false }, t0), null);
assert.equal(d.showPill, false);
assert.equal(d.apply({ type: "reload_now" }, t0), null, "other events are not this");

// A deploy waits: the pill shows "Update now" and the build id.
assert.equal(d.apply(waiting, t0), "shown");
assert.equal(d.showPill, true);
assert.equal(d.label(), "Update now · abc1234");
assert.equal(d.apply(waiting, t0 + 10), null, "the same wait again (a reconnect) changes nothing");

// One press: the pill goes at once, and the press is carried into the reload.
assert.equal(d.press(t0 + 1000), true);
assert.equal(d.showPill, false, "gone on the first press");
assert.equal(d.press(t0 + 1100), false, "no second press");
assert.equal(d.apply(waiting, t0 + 1200), null);
assert.equal(d.showPill, false, "the same wait re-sent does not bring it back");
assert.equal(d.apply({ type: "deploy_waiting", waiting: false, commit: "abc1234def", outcome: "released", released: { by: "device:iPhone" } }, t0 + 1500), "over");
assert.equal(d.takeCarried(t0 + 30000), true, "the new build reloads at once, no second Update now");
assert.equal(d.takeCarried(t0 + 30001), false, "used once");

// An agent's release on his word carries to every page; a quiet end does not.
d = new DeployWait();
d.apply(waiting, t0);
d.apply({ type: "deploy_waiting", waiting: false, outcome: "released", released: { by: "agent:operator" } }, t0 + 5);
assert.equal(d.takeCarried(t0 + 10), true);
d.apply(waiting, t0);
d.apply({ type: "deploy_waiting", waiting: false, outcome: "quiet" }, t0 + 5);
assert.equal(d.takeCarried(t0 + 10), false, "the quiet spell came: the normal page update path");

// Deferred after all (he never stopped recording): nothing restarts, nothing carried.
d.apply(waiting, t0);
d.press(t0 + 1);
d.apply({ type: "deploy_waiting", waiting: false, outcome: "deferred", released: { by: "device:iPhone" } }, t0 + 5);
assert.equal(d.takeCarried(t0 + 10), false);

// A page that connects after the release (late) still carries it; an old press lapses.
d = new DeployWait();
d.apply({ ...waiting, released: true }, t0);
assert.equal(d.takeCarried(t0 + 100), true);
d.apply(waiting, t0);
d.press(t0);
assert.equal(d.takeCarried(t0 + CARRY_MS + 1), false);

// A new wait after an old one: the pill is back.
d.apply({ ...waiting, since: waiting.since + 600, commit: "fff0000" }, t0 + 2);
assert.equal(d.showPill, true);
assert.equal(d.label(), "Update now · fff0000");

console.log("deploywait ok");
