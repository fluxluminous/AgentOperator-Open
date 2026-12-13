import assert from "node:assert/strict";
import { StartGate, SharedBuild, StaleStart, isStale, pressKind, recoveryVerdict, RebuildFunnel, reloadHold, micReasonText, swipeGesture, DOUBLE_TAP_MS, TwoFingerTap, nearRect, TWO_FINGER_MS, TWO_FINGER_MAX_MS, TWO_FINGER_NEAR_PX, secondaryPress, rightClickAction } from "../micstart.js";

const tick = () => new Promise((r) => setTimeout(r, 0));
const deferred = () => {
  let resolve, reject;
  const p = new Promise((a, b) => ((resolve = a), (reject = b)));
  return { p, resolve, reject };
};
const instantSleep = () => new Promise((r) => setTimeout(r, 5));

// 1. Concurrent starts join: the work runs once (warm-up and a tap share one start).
{
  const g = new StartGate({ sleep: instantSleep });
  let runs = 0;
  const d = deferred();
  const a = g.run(async () => (runs++, d.p));
  const b = g.run(async () => (runs++, "second"));
  assert.equal(a, b);
  assert.equal(g.starting, a);
  d.resolve("up");
  assert.equal(await a, "up");
  assert.equal(await b, "up");
  assert.equal(runs, 1);
  await tick();
  assert.equal(g.starting, null);
}

// 2. The 11:13 race: warm-up in flight, a reset (tap watchdog), a new start. The warm-up's
// caller must follow the new start, not fail with "stale start"; the new start's work
// begins only after the stale one has unwound.
{
  const g = new StartGate({ settleMs: 1000, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
  const order = [];
  const build = deferred();
  const warm = g.run(async (tok) => {
    await build.p; // the slow library and model load
    order.push("warm-built");
    if (tok.stale()) throw new StaleStart();
    return "warm";
  });
  g.cancel(); // resetAudioPipeline
  const tap = g.run(async (tok) => {
    order.push("tap-start");
    assert.equal(tok.stale(), false);
    return "tap";
  });
  assert.notEqual(warm, tap);
  await tick();
  assert.deepEqual(order, []); // the tap start waits for the warm one to unwind
  build.resolve();
  assert.equal(await tap, "tap");
  assert.equal(await warm, "tap"); // followed, no "stale start"
  assert.deepEqual(order, ["warm-built", "tap-start"]);
}

// 3. Cancelled with nothing newer (voice off): the caller sees a stale start.
{
  const g = new StartGate({ sleep: instantSleep });
  const d = deferred();
  const p = g.run(async (tok) => {
    await d.p;
    if (tok.stale()) throw new StaleStart();
    return "x";
  });
  g.cancel();
  d.resolve();
  await assert.rejects(p, (e) => isStale(e));
  assert.equal(g.starting, null);
}

// 4. A hung stale start does not block the next one past settleMs.
{
  const g = new StartGate({ settleMs: 20, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
  g.run(() => new Promise(() => {})); // hangs forever
  g.cancel();
  const t0 = Date.now();
  assert.equal(await g.run(async () => "fresh"), "fresh");
  assert.ok(Date.now() - t0 < 500);
}

// 5. A real failure reaches every caller and the next start tries again.
{
  const g = new StartGate({ sleep: instantSleep });
  await assert.rejects(g.run(async () => { throw new Error("NotAllowedError"); }), /NotAllowed/);
  assert.equal(await g.run(async () => "ok"), "ok");
}

// 6. Cancel twice while the replacement waits: still one live start at the end.
{
  const g = new StartGate({ settleMs: 50, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
  const d = deferred();
  const first = g.run(async (tok) => (await d.p, tok.stale() ? Promise.reject(new StaleStart()) : "1"));
  g.cancel();
  const second = g.run(async (tok) => (await tick(), tok.stale() ? Promise.reject(new StaleStart()) : "2"));
  g.cancel();
  const third = g.run(async () => "3");
  d.resolve();
  assert.equal(await third, "3");
  assert.equal(await second, "3");
  assert.equal(await first, "3");
}

// SharedBuild: one build, shared, kept across cancels; a failed build is retried; a hung
// one can be dropped.
{
  let makes = 0;
  const d = deferred();
  let now = 0;
  const b = new SharedBuild(() => (makes++, d.p), { now: () => now });
  const x = b.get();
  const y = b.get();
  assert.equal(x, y);
  d.resolve("model");
  assert.equal(await x, "model");
  await tick();
  assert.equal(b.pending, false);
  let fail = true;
  const b2 = new SharedBuild(async () => {
    if (fail) throw new Error("wasm");
    return "ok";
  });
  await assert.rejects(b2.get(), /wasm/);
  await tick();
  fail = false;
  assert.equal(await b2.get(), "ok");
  const b3 = new SharedBuild(() => new Promise(() => {}), { now: () => now });
  const hung = b3.get();
  assert.equal(b3.dropIfOlder(25000), false);
  now = 30000;
  assert.equal(b3.dropIfOlder(25000), true);
  assert.notEqual(b3.get(), hung);
  assert.equal(makes, 1);
}

// pressKind: a slow tap is a tap; a swipe or a long press is a hold; continuing an
// utterance keeps the hold.
assert.equal(pressKind({ dur: 120 }), "tap");
assert.equal(pressKind({ dur: 260 }), "tap"); // 11:13 tap: the hold timer fired at 250 ms
assert.equal(pressKind({ dur: 499 }), "tap");
assert.equal(pressKind({ dur: 650 }), "hold");
assert.equal(pressKind({ dur: 300, gesture: "cancel" }), "hold");
assert.equal(pressKind({ dur: 300, continued: true }), "hold");
assert.equal(pressKind({ dur: 100, continued: true }), "tap");

// recoveryVerdict: recovered only with the mic on and frames arriving.
const rv = (o) => recoveryVerdict({ busy: false, wants: true, micOn: true, frameAgoMs: 100, sinceAttemptMs: 5000, ...o });
assert.equal(rv({}).verdict, "recovered");
assert.equal(rv({ busy: true }).verdict, "wait");
assert.equal(rv({ wants: false, micOn: false }).verdict, "off");
assert.deepEqual(rv({ micOn: false, frameAgoMs: 1e9 }), { verdict: "failed", reason: "mic not on" }); // the 11:14:28 false "recovered"
assert.deepEqual(rv({ frameAgoMs: 9000 }), { verdict: "failed", reason: "no audio frames" });
assert.equal(rv({ micOn: false, frameAgoMs: 1e9, sinceAttemptMs: 500 }).verdict, "wait");

// RebuildFunnel: one rebuild in flight, spacing, never under a start, never while alive.
{
  let now = 100000;
  const f = new RebuildFunnel({ now: () => now, spacingMs: 15000, deadMs: 10000, deafMs: 10000 });
  const dead = { frameAgoMs: 20000, soundAgoMs: 20000 };
  assert.equal(f.decide({ frameAgoMs: 500, soundAgoMs: 500 }), "alive");
  assert.equal(f.decide({ ...dead, starting: true }), "starting"); // a 4.2 s Bluetooth start is slow, not dead
  assert.equal(f.decide({ frameAgoMs: 500, soundAgoMs: 12000 }), "rebuild"); // frames, but all zero: deaf
  assert.equal(f.decide({ alive: true, ...dead }), "alive"); // the shell's status wins when known
  let runs = 0;
  const d = deferred();
  const a = f.request(dead, () => (runs++, d.p));
  const b = f.request(dead, () => (runs++, "second"));
  await tick();
  assert.equal(runs, 1, "two requests in a row: one rebuild");
  d.resolve("done");
  assert.deepEqual(await a, { verdict: "rebuild", result: "done" });
  assert.deepEqual(await b, { verdict: "join", result: "done" });
  now += 14000;
  assert.equal((await f.request(dead, () => runs++)).verdict, "spaced");
  now += 2000;
  assert.equal((await f.request(dead, () => runs++)).verdict, "rebuild");
  assert.equal(runs, 2);
  // A failed rebuild rejects its own caller; a joiner just gets null; spacing still holds.
  now += 20000;
  const e = f.request(dead, () => Promise.reject(new Error("EHUNG")));
  const j = f.request(dead, () => runs++);
  await assert.rejects(e, /EHUNG/);
  assert.deepEqual(await j, { verdict: "join", result: null });
  assert.equal(f.decide(dead), "spaced");
}

// reloadHold: no reload into a new build while the mic is wanted.
assert.equal(reloadHold({}), null);
assert.equal(reloadHold({ recording: true, playing: true }), "recording");
assert.equal(reloadHold({ playing: true }), "playing");
assert.equal(reloadHold({ busy: true }), "busy");
assert.equal(reloadHold({ listening: true, speechAgoMs: 30000 }), "speech");
assert.equal(reloadHold({ listening: true, speechAgoMs: 61000 }), null);
assert.equal(reloadHold({ listening: false, speechAgoMs: 1000 }), null);
assert.equal(reloadHold({ listening: true, speechAgoMs: 1000, waitedMs: 21 * 60000 }), null, "speech alone holds at most 20 min");
assert.equal(reloadHold({ recording: true, waitedMs: 99 * 60000 }), "recording", "recording always holds");

// micReasonText: the stored reason in plain words.
assert.equal(micReasonText(null), "");
assert.equal(micReasonText("native capture start timed out"), "The microphone took too long to start.");
assert.equal(micReasonText("app in background: the mic starts when it is open"), "The app was in the background.");
assert.equal(micReasonText("NotAllowedError: microphone permission denied"), "Microphone permission is off.");
assert.equal(micReasonText("native audio is not responding (captureStart)"), "The phone's audio system is busy.");
assert.equal(micReasonText("no audio frames"), "The microphone is on but sends no sound.");
assert.equal(micReasonText("Error: something odd happened. more"), "Something odd happened.");

// swipeGesture: the larger axis decides; sideways needs 80 px and a clearly sideways travel.
assert.equal(swipeGesture(0, 0), null);
assert.equal(swipeGesture(0, 61), "down");
assert.equal(swipeGesture(0, 59), null);
assert.equal(swipeGesture(10, -70), "up");
assert.equal(swipeGesture(-85, 0), "side");
assert.equal(swipeGesture(85, 5), "side");
assert.equal(swipeGesture(70, 0), null, "a 70 px sideways drift does not arm confirm only");
assert.equal(swipeGesture(60, 30), null, "a slow diagonal drift does not arm confirm only");
assert.equal(swipeGesture(85, 65), null, "too diagonal to be sideways");
assert.equal(swipeGesture(50, 70), "down", "mostly down is down");
assert.equal(swipeGesture(0, 90 - 40), null, "sliding back un-arms");

assert.ok(DOUBLE_TAP_MS >= 300 && DOUBLE_TAP_MS <= 400, "about 350 ms");

// Two-finger tap (2026-11-19): hands-free on and off.
{
  const R = { left: 100, top: 700, right: 180, bottom: 780 };
  assert.equal(nearRect(R, 140, 740), "on");
  assert.equal(nearRect(R, 100 - TWO_FINGER_NEAR_PX + 2, 740), "near", "a thumb beside it");
  assert.equal(nearRect(R, 100 - TWO_FINGER_NEAR_PX - 5, 740), "far");
  assert.equal(nearRect(null, 0, 0), "far");
  let g = new TwoFingerTap();
  assert.equal(g.down(1, 0, "on"), "one", "one finger on the button: an ordinary press for now");
  assert.equal(g.down(2, 30, "on"), "two", "a second finger within the window: the gesture");
  assert.ok(g.busy);
  assert.equal(g.up(1, 120), null, "one finger up: not yet");
  assert.equal(g.up(2, 160), "tap", "both up in time: a two-finger tap");
  assert.ok(!g.busy);
  g = new TwoFingerTap();
  assert.equal(g.down(5, 0, "near"), null, "a finger beside the button alone is nothing");
  assert.equal(g.down(6, 40, "on"), "two", "beside, then on the button: the gesture");
  g.up(5, 100);
  assert.equal(g.up(6, 120), "tap");
  g = new TwoFingerTap();
  g.down(1, 0, "on");
  assert.equal(g.down(2, 50, "near"), "two", "on the button, then beside it");
  g.up(1, 100);
  assert.equal(g.up(2, TWO_FINGER_MAX_MS + 1), "held", "lifted too late: a two-finger hold, nothing");
  g = new TwoFingerTap();
  g.down(1, 0, "on");
  assert.equal(g.down(2, TWO_FINGER_MS + 10, "on"), "one", "too far apart: never the gesture (a hold's extra finger joins it, as before)");
  g = new TwoFingerTap();
  g.down(1, 0, "near");
  assert.equal(g.down(2, 20, "near"), null, "two fingers beside it, neither on it: not ours");
  g = new TwoFingerTap();
  g.down(1, 0, "on");
  g.down(2, 10, "on");
  assert.equal(g.cancel(1), null);
  assert.equal(g.cancel(2), "held", "the browser took them (a scroll): nothing");
  g = new TwoFingerTap();
  g.down(1, 0, "on");
  g.up(1, 80); // a tap
  assert.equal(g.down(2, 150, "on"), "one", "a finger that lifted no longer counts: a second tap, not two fingers");
  g = new TwoFingerTap();
  g.down(1, 0, "on");
  g.down(2, 10, "on");
  assert.equal(g.down(3, 20, "on"), "more", "a third finger joins the gesture");
  g.up(1, 50); g.up(2, 60);
  assert.equal(g.up(3, 90), "tap");
}

// Right-click on the mic button: the mouse's two-finger tap.
{
  const base = { mode: "hey", activeId: "s1" };
  // Chrome: contextmenu is a PointerEvent with its own pointerType.
  assert.equal(rightClickAction({ ...base, pointerType: "mouse" }), "enter", "a mouse right-click turns hands-free on");
  assert.equal(rightClickAction({ ...base, pointerType: "mouse", mode: "handsfree" }), "leave", "and the same again off");
  assert.equal(rightClickAction({ ...base, pointerType: "mouse", mode: "off" }), "enter", "from Mic off too");
  // WebKit (WKWebView): a MouseEvent without pointerType; the last pointerdown decides.
  assert.equal(rightClickAction({ ...base, lastPointerType: "mouse" }), "enter", "WebKit shape: the mouse's pointerdown");
  assert.equal(rightClickAction({ ...base, pointerType: undefined, lastPointerType: "mouse", mode: "handsfree" }), "leave");
  // A touch long-press raises contextmenu too: nothing, in either shape.
  assert.equal(rightClickAction({ ...base, pointerType: "touch" }), null, "Chrome long-press: nothing");
  assert.equal(rightClickAction({ ...base, pointerType: "touch", lastPointerType: "mouse" }), null, "the event's own type wins");
  assert.equal(rightClickAction({ ...base, lastPointerType: "touch" }), null, "WebKit long-press: nothing");
  assert.equal(rightClickAction({ ...base, mode: "handsfree", lastPointerType: "touch" }), null, "hands-free stays on");
  assert.equal(rightClickAction({ ...base, pointerType: "pen" }), null, "a pen: nothing");
  assert.equal(rightClickAction({ ...base }), null, "no pointer seen at all: nothing");
  // No session: the flash, never hands-free.
  assert.equal(rightClickAction({ pointerType: "mouse", mode: "hey", activeId: null }), "pick", "no session: Pick a session first.");
  assert.equal(rightClickAction({ pointerType: "mouse", mode: "handsfree", activeId: null }), "leave", "leaving needs no session");
  // A hold (or two fingers) under way is left alone.
  assert.equal(rightClickAction({ ...base, pointerType: "mouse", busy: true }), null, "a hold in progress: untouched");
  // The press side: a right-click never starts a press.
  assert.equal(secondaryPress({ pointerType: "mouse", button: 2 }), true, "right button: no press");
  assert.equal(secondaryPress({ pointerType: "mouse", button: 1 }), true, "middle button: no press");
  assert.equal(secondaryPress({ pointerType: "mouse", button: 0, ctrlKey: true, mac: true }), true, "ctrl-click on a Mac: a right-click, no press");
  assert.equal(secondaryPress({ pointerType: "mouse", button: 0, ctrlKey: true, mac: false }), false, "ctrl-click elsewhere: a press");
  assert.equal(secondaryPress({ pointerType: "touch", button: 0, ctrlKey: true, mac: true }), false, "a touch is always a press");
  assert.equal(secondaryPress({ pointerType: "mouse", button: 0 }), false, "a left click: a press");
  assert.equal(secondaryPress({ pointerType: "touch", button: 0 }), false);
}

console.log("micstart ok");
