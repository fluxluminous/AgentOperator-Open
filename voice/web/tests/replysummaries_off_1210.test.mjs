// replysummaries_off_1210.test.mjs: the catch-up summaries switched off (Casey, Dec 10, 2026, about
// 9:20 AM, by voice: [the owner's words, omitted]
// and [the owner's words, omitted]
// ). Setting replySummaries, off by default. Off: no bubble, every route
// plays each reply in full, oldest first, under the usual guards (as a Lightning round stop does).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { planArrival } from "../arrival.js";
import { mountPileView } from "../pileview.js";
import { SYNCED } from "../settings.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const app = readFileSync(join(root, "app.js"), "utf8");

const T = 1796950000;
const long = (n, tag) => Array.from({ length: n }, (_, i) => `${tag}${i}`).join(" ") + ".";
/** A bridge brief with a pile of three (an older bridge, or the setting on there). */
function brief(ids) {
  const turns = ids.map((id, i) => ({ turn_id: id, t0: T + i * 60, needs: i === ids.length - 1, kind: "reply", seen: false, heard: 0, sentences: 2,
    headline: `Did ${id}.`, texts: [`${id} one.`, `${id} two.`] }));
  return { count: ids.length, seen: 0, hash: "h1", words: 60, before: 0, turns,
    pile: { hash: "h1", count: ids.length, needs: true, state: "ready", prior: null, turns: turns.map((t) => ({ ...t, text: long(20, t.turn_id) })),
      summary: { text: "I did it all. Should I ship it?", needs: "Should I ship it?", changed: "I did it all." } } };
}

test("off: every route plays the replies in full, oldest first, with no bubble", () => {
  for (const route of ["hand", "button", "notice", "reload", "round"]) {
    const p = planArrival({ sid: "s1", route, brief: brief(["a", "b", "c"]), fold: false });
    assert.equal(p.kind, "raw", route);
    assert.equal(p.show.fold, false, route);
    assert.equal(p.pile, null, route);
    assert.deepEqual(p.say.map((x) => [x.kind, x.turn]), [["reply", "a"], ["reply", "b"], ["reply", "c"]], route);
    assert.deepEqual(p.say[0].texts, ["a one.", "a two."]);
  }
  assert.match(planArrival({ sid: "s1", route: "hand", brief: brief(["a", "b", "c"]), fold: false }).log.why, /summaries off/);
});

test("off: nothing already heard replays (the same guards as before)", () => {
  const spoken = (turn) => turn === "a"; // reply a heard to its end here
  const p = planArrival({ sid: "s1", route: "hand", brief: brief(["a", "b", "c"]), fold: false, spoken });
  assert.deepEqual(p.say.map((x) => x.turn), ["b", "c"]);
  assert.deepEqual(p.log.refused, { "heard-to-end": 1 });
});

test("on (the default of planArrival): the pile folds as before", () => {
  const p = planArrival({ sid: "s1", route: "hand", brief: brief(["a", "b", "c"]) });
  assert.equal(p.kind, "bubble");
  assert.equal(p.say[0].kind, "bubble");
});

test("off: the page view draws, covers and fetches nothing", async () => {
  const SID = "c93786e4-0000-cde2-2cc1-1ac2b8a790da";
  const pile = { hash: "hF", count: 3, state: "ready", turns: [{ turn_id: "a" }, { turn_id: "b" }, { turn_id: "c" }] };
  let fetched = 0;
  let on = false;
  const v = mountPileView({ transcript: () => null, activeId: () => SID, speak: () => { throw new Error("said"); },
    fetchImpl: async () => (fetched++, { ok: true, json: async () => ({ pile }) }), enabled: () => on });
  assert.equal(await v.refresh(SID), null);
  assert.equal(fetched, 0, "no request for a pile");
  v.arrive(SID, { pile });
  assert.equal(v.covers(SID, "a"), false, "no reply is held back under a bubble");
  assert.equal(v.suppresses(SID, { turn_id: "a" }), false);
  assert.equal(v.facts(SID, "a").covered, false);
  assert.equal(v.sayBubble(SID), false);
  on = true; // switched back on: the next arrival folds as before
  v.arrive(SID, { pile });
  assert.equal(v.covers(SID, "a"), true);
  const w = mountPileView({ transcript: () => null, activeId: () => SID, speak: () => {},
    fetchImpl: async () => (fetched++, { ok: true, json: async () => ({ pile }) }) });
  await w.refresh(SID);
  assert.equal(fetched, 1, "on (the default of the view): it asks the bridge as before");
});

test("the setting is synced, off by default, and wired into the plan and the view", () => {
  assert.equal(SYNCED.replySummaries, "global");
  assert.match(app, /prefs\.get\("replySummaries", false\) === true/);
  assert.match(app, /fold: replySummariesOn\(\)/);
  assert.match(app, /enabled: \(\) => replySummariesOn\(\)/);
});
