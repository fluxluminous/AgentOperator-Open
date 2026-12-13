// Where he is, for the live round (Dec 10, 2026; liveround.js whereText and liveNote, loopfeed.js).
// Casey, about 10:35 AM, by voice in a Lightning round: [the owner's words, omitted]
//
//
// The note on his answer asks for the next opening, so it says where he is too. Fakes only.
import test from "node:test";
import assert from "node:assert/strict";
import * as LR from "../liveround.js";
import { createLoopFeed } from "../loopfeed.js";
import { APP_NOTE_RE } from "../receipts.js";

const AT = new Date(2026, 11, 10, 10, 35, 0).getTime();
const HOME = "Where he is now: at home. He can talk, look at and tap his phone and do computer work at a Mac; he cannot do hands-on work at the shop (hardware, the shop Macs).";
const UNKNOWN = "Where he is now: unknown (the app cannot tell right now).";

test("whereText: the bridge's line and the fit rule; unknown rules nothing out; anything else is dropped", () => {
  assert.equal(LR.whereText(HOME), `${HOME} ${LR.WHERE_ASK}`);
  assert.equal(LR.whereText(UNKNOWN), UNKNOWN);
  for (const bad of ["", "at home", 'Where he is now: "quoted"', null, undefined, 42]) assert.equal(LR.whereText(bad), "");
  assert.ok(!/—/.test(LR.WHERE_ASK));
});

test("liveNote carries where he is before the ask for the next opening, and stays hidden from his bubble", () => {
  const note = LR.liveNote({ name: "Casey", opening: "TeamClip here. Can you check History at the shop?", id: "L-7", where: HOME });
  assert.ok(note.includes(HOME) && note.indexOf(HOME) < note.indexOf(LR.NEXT_ASK));
  assert.ok(note.includes(LR.WHERE_ASK));
  const sent = LR.liveAnswerText("Not now, I'm home.", note);
  assert.equal(sent.replace(APP_NOTE_RE, ""), "Not now, I'm home.");
  // without a line, exactly as before
  assert.equal(LR.liveNote({ opening: "X here. Q?", id: "L-1" }), LR.liveNote({ opening: "X here. Q?", id: "L-1", where: "" }));
  assert.ok(!LR.liveNote({ opening: "X here. Q?", id: "L-1" }).includes("Where he is now"));
});

test("the loop feed's line rides on his answer at a live stop; the filter off adds nothing", async () => {
  const opening = "TeamClip here. Will you sign in and check History?";
  const view = { agents: { "1161ebae": { status: "ready", opening, n: 1, loop: "L-7", round: "r1", agent: "TeamClip", machine: "greenmac" } }, here: "", rid: "r1" };
  for (const [filterOn, want] of [[true, HOME], [false, ""]]) {
    const f = createLoopFeed({ on: () => true, round: () => true, now: () => AT, ctx: () => filterOn, live: () => view,
      fetcher: async () => ({ ok: true, json: async () => ({ on: true, items: [], where: HOME }) }) });
    await f.tick(true);
    const q = f.merge([], { activeId: "x", canGo: () => true });
    const visit = { sid: "1161ebae", at: AT };
    assert.ok(f.arrived(q[0], visit));
    const sent = f.answer("1161ebae", "Tomorrow.", visit, { name: "Casey" });
    assert.equal(sent, `Tomorrow.\n${LR.liveNote({ name: "Casey", opening, id: "L-7", where: want })}`);
    assert.equal(sent.includes("Where he is now"), filterOn);
  }
});
