import assert from "node:assert/strict";
import { transportView, playAction, prevAction, nextAction, stopAction, speedOptions, fmtSpeedShort, RESTART_AFTER_MS } from "../transport.js";

const f = (o = {}) => ({ active: false, paused: false, routeHeld: false, holding: false, hasCurrent: false, elapsedMs: 0,
  hasPrev: false, hasNext: false, hasUnheard: false, hasReplies: false, ...o });

// Nothing to play: the bar collapses, every button is off.
let v = transportView(f());
assert.equal(v.visible, false);
assert.equal(v.play.enabled, false);
assert.equal(playAction(f()), null);

// Replies in the session, nothing loaded: shown, Play plays the newest unheard, else the last.
assert.equal(transportView(f({ hasReplies: true })).visible, true);
assert.equal(playAction(f({ hasReplies: true, hasUnheard: true })), "play-unheard");
assert.equal(playAction(f({ hasReplies: true })), "play-last");
v = transportView(f({ hasReplies: true }));
assert.equal(v.play.icon, "play");
assert.equal(v.playing, false);
assert.equal(v.stop.enabled, false); // nothing to stop
assert.equal(v.prev.enabled, false); // nothing spoken yet
assert.equal(v.next.enabled, false);

// Playing: the face is Pause, Stop is on.
v = transportView(f({ active: true, hasReplies: true, hasCurrent: true }));
assert.equal(v.playing, true);
assert.equal(v.play.icon, "pause");
assert.equal(v.play.label, "Pause");
assert.equal(v.stop.enabled, true);
assert.equal(playAction(f({ active: true })), "pause");
assert.equal(stopAction(f({ active: true })), "stop");
assert.equal(stopAction(f()), null);

// Paused (by him, the lock screen, or the system): Play, and a tap resumes.
v = transportView(f({ active: true, paused: true, hasCurrent: true }));
assert.equal(v.playing, false);
assert.equal(v.play.icon, "play");
assert.equal(v.play.label, "Resume");
assert.equal(playAction(f({ active: true, paused: true })), "resume");

// Held because the headphones switched away: shown as paused; Play plays on the phone.
v = transportView(f({ active: true, routeHeld: true, hasCurrent: true }));
assert.equal(v.play.icon, "play");
assert.equal(playAction(f({ active: true, routeHeld: true })), "play-on-phone");
assert.equal(playAction(f({ active: true, routeHeld: true, paused: true })), "play-on-phone");

// Previous: restart past ~3 s, else back one message; restart when there is none before.
assert.equal(prevAction(f({ active: true, hasCurrent: true, elapsedMs: RESTART_AFTER_MS + 1, hasPrev: true })), "restart");
assert.equal(prevAction(f({ active: true, hasCurrent: true, elapsedMs: 1200, hasPrev: true })), "previous");
assert.equal(prevAction(f({ active: true, hasCurrent: true, elapsedMs: 1200 })), "restart");
assert.equal(prevAction(f({ hasCurrent: true, elapsedMs: 9000, hasPrev: true })), "previous"); // stopped: no position to restart from
assert.equal(prevAction(f({ hasCurrent: true })), null);
assert.equal(prevAction(f()), null);
assert.equal(transportView(f({ active: true, hasCurrent: true, elapsedMs: 5000 })).prev.label, "Back to the start of this reply");
assert.equal(transportView(f({ active: true, hasCurrent: true, hasPrev: true })).prev.label, "Previous message");

// Next only when there is one; disabled (still shown) at the end.
assert.equal(nextAction(f({ hasNext: true })), "next");
assert.equal(nextAction(f()), null);
assert.equal(transportView(f({ active: true, hasNext: true })).next.enabled, true);
assert.equal(transportView(f({ active: true, hasReplies: true })).next.enabled, false);
assert.equal(transportView(f({ active: true, hasReplies: true })).visible, true);
// Lightning round (Casey, Dec 5, 11:55 PM: [the owner's words, omitted]
// ): Next keeps its normal meaning and look always; a separate next-agent button
// shows while the mode is on, whether or not anyone waits (Dec 6, 6:25 PM: [the owner's words, omitted]
// ).
assert.equal(nextAction(f({ roundOn: true })), null);
assert.deepEqual(transportView(f({ hasReplies: true, roundOn: true })).next, { enabled: false, label: "Next message" });
assert.deepEqual(transportView(f({ hasReplies: true, hasNext: true, roundOn: true })).next, { enabled: true, label: "Next message" });
assert.deepEqual(transportView(f({ hasReplies: true, roundOn: true })).agent, { shown: true, enabled: true, vacant: false, label: "Next agent" });
assert.deepEqual(transportView(f({ hasReplies: true })).agent, { shown: false, enabled: false, vacant: false, label: "Next agent" });
// Round on, nothing to play here, nobody in the queue: the bar and the button still show.
assert.equal(transportView(f({ roundOn: true })).visible, true);
assert.deepEqual(transportView(f({ roundOn: true })).agent, { shown: true, enabled: true, vacant: false, label: "Next agent" });
// Dec 8, 2:40 AM (H-046): [the owner's words, omitted]
// . Nobody to go to (roundNext false): vacant, its place kept (shown, so nothing
// beside it moves), not pressable; somebody: as before; the round off: hidden as before.
assert.deepEqual(transportView(f({ roundOn: true, roundNext: false })).agent, { shown: true, enabled: false, vacant: true, label: "Next agent" });
assert.deepEqual(transportView(f({ roundOn: true, roundNext: true })).agent, { shown: true, enabled: true, vacant: false, label: "Next agent" });
assert.deepEqual(transportView(f({ roundNext: false })).agent, { shown: false, enabled: false, vacant: false, label: "Next agent" });
assert.equal(transportView(f({ roundOn: true, roundNext: false })).visible, true); // the bar keeps its place too

// Holding the mic: dimmed (listening wins), still in place.
v = transportView(f({ active: true, holding: true }));
assert.equal(v.dim, true);
assert.equal(v.visible, true);
assert.equal(transportView(f({ hasReplies: true })).dim, false);

// System speech with no bubble (a spoken line): playing, Stop on, nothing to step through.
v = transportView(f({ active: true }));
assert.equal(v.visible, true);
assert.equal(v.prev.enabled, false);
assert.equal(v.next.enabled, false);

// Speeds: the standard steps, plus the stored one when it is between them.
// Up to 4x (Casey, 2026-11-12: [the owner's words, omitted]).
assert.deepEqual(speedOptions(1), [0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 3.5, 4]);
assert.deepEqual(speedOptions(1.1), [0.75, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 3.5, 4]);
assert.deepEqual(speedOptions(0.5), [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 3.5, 4]);
assert.deepEqual(speedOptions(2.2), [0.75, 1, 1.25, 1.5, 1.75, 2, 2.2, 2.5, 3, 3.5, 4]);
assert.equal(fmtSpeedShort(4), "4x");
assert.equal(fmtSpeedShort(3.5), "3.5x");
assert.equal(fmtSpeedShort(1.25), "1.25x");
assert.equal(fmtSpeedShort(1), "1x");

console.log("transport ok");
