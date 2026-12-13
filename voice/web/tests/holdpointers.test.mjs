import assert from "node:assert/strict";
import { newHoldPointers, holdDown, holdMove, holdUp } from "../holdpointers.js";

// 1. One finger: press, swipe measured from the press, release.
{
  const s = newHoldPointers();
  assert.equal(holdDown(s, 1, 100, 500), "press");
  assert.deepEqual(holdMove(s, 1, 100, 430), { x: 100, y: 430 });
  assert.equal(holdUp(s, 1), "release");
  assert.equal(holdUp(s, 1), "none"); // lostpointercapture after pointerup
}

// 2. Handoff: B joins, A lifts, B owns; B's slide is measured from where B was at the handoff.
{
  const s = newHoldPointers();
  holdDown(s, 1, 100, 500);
  assert.equal(holdDown(s, 2, 160, 510), "join");
  assert.equal(holdMove(s, 2, 162, 505), null); // two fingers: no swipe
  assert.equal(holdMove(s, 1, 100, 520), null);
  assert.equal(holdUp(s, 1), "handoff");
  assert.equal(s.owner, 2);
  assert.deepEqual(holdMove(s, 2, 162, 505), { x: 100, y: 500 }); // no movement since: where the gesture was
  const p = holdMove(s, 2, 162, 435);
  assert.equal(p.y - 500, -70); // 70 px up from B's handoff spot reads as 70 px up
  assert.equal(holdUp(s, 2), "release");
}

// 3. A second finger touches the button and lifts while the first stays: nothing happens.
{
  const s = newHoldPointers();
  holdDown(s, 1, 100, 500);
  holdDown(s, 2, 150, 500);
  assert.equal(holdUp(s, 2), "lift");
  assert.equal(s.owner, 1);
  assert.deepEqual(holdMove(s, 1, 100, 500), { x: 100, y: 500 });
}

// 4. The owner's drift while another finger is down is left out (no sudden swipe after).
{
  const s = newHoldPointers();
  holdDown(s, 1, 100, 500);
  holdDown(s, 2, 150, 500);
  holdMove(s, 1, 100, 420); // 80 px up while two fingers: not a swipe
  holdUp(s, 2);
  assert.deepEqual(holdMove(s, 1, 100, 410), { x: 100, y: 490 }); // only the 10 px since
  // Fingers elsewhere (a thumb scrolling): the same.
  assert.equal(holdMove(s, 1, 100, 300, 1), null);
  assert.deepEqual(holdMove(s, 1, 100, 295), { x: 100, y: 485 });
}

// 5. Three fingers: the hold lasts until the last lifts; ownership passes when one is left.
{
  const s = newHoldPointers();
  holdDown(s, 1, 100, 500);
  holdDown(s, 2, 120, 500);
  holdDown(s, 3, 140, 500);
  assert.equal(holdUp(s, 1), "lift"); // two left: no owner yet
  assert.equal(s.owner, null);
  assert.equal(holdMove(s, 2, 120, 400), null);
  assert.equal(holdUp(s, 3), "handoff");
  assert.equal(s.owner, 2);
  assert.deepEqual(holdMove(s, 2, 120, 400), { x: 100, y: 500 });
  assert.equal(holdUp(s, 2), "release");
}

// 6. Cancel of one of two is a lift; of the last, a release (the caller's cancel rule).
{
  const s = newHoldPointers();
  holdDown(s, 1, 100, 500);
  holdDown(s, 2, 150, 500);
  assert.equal(holdUp(s, 2), "lift");
  assert.equal(holdUp(s, 1), "release");
  assert.equal(holdDown(s, 1, 100, 500), "press"); // reusable
  assert.equal(holdDown(s, 1, 100, 500), "same");
}

// 7. A pointer that was never on the button is ignored.
{
  const s = newHoldPointers();
  holdDown(s, 1, 100, 500);
  assert.equal(holdMove(s, 9, 0, 0), null);
  assert.equal(holdUp(s, 9), "none");
  assert.equal(s.pts.size, 1);
}

// 8. Tests 2 to 4 with the remote button as one holder (no position, never a finger).
// 2r. Handoff remote to finger: the finger takes the gestures, measured from where it landed.
{
  const s = newHoldPointers();
  assert.equal(holdDown(s, "remote"), "press");
  assert.equal(holdDown(s, 1, 160, 510), "take");
  assert.equal(s.owner, 1);
  assert.equal(holdUp(s, "remote"), "lift"); // the remote lets go: the finger holds it on
  assert.deepEqual(holdMove(s, 1, 160, 440), { x: 160, y: 440 });
  assert.equal(holdUp(s, 1), "release");
}
// 2f. Handoff finger to remote: the finger's lift leaves the remote holding it ("unfingered").
{
  const s = newHoldPointers();
  holdDown(s, 1, 100, 500);
  assert.equal(holdDown(s, "remote"), "join");
  assert.deepEqual(holdMove(s, 1, 100, 470), { x: 100, y: 470 }); // the remote never blocks a slide
  assert.equal(holdUp(s, 1), "unfingered");
  assert.equal(holdUp(s, "remote"), "release");
}
// 4r. A finger touches the button and lifts while the remote holds: the hold goes on.
{
  const s = newHoldPointers();
  holdDown(s, "remote");
  holdDown(s, 1, 150, 500);
  assert.equal(holdUp(s, 1), "unfingered");
  assert.equal(s.owner, "remote");
  assert.equal(holdMove(s, "remote", 0, 0), null);
  assert.equal(holdDown(s, 2, 140, 520), "take"); // another finger takes it again
}

console.log("holdpointers: ok");
