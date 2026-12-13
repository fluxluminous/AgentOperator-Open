// The list round (listround.js, listroundrun.js): the built-in to-dos feed, the setting, and a list
// feed registered the way an extension registers one (extensions.js), with its own answers, an armed
// action with a spoken undo and a changed item read again. Runs with no extension present.
import test from "node:test";
import assert from "node:assert/strict";
import { todoAnswer, commonAnswer, resolveDate, dateWords, itemLines, feedItems, counts, batchSize, answerBody, normWords, feedsOf, modeOf, modes, passText, DEFAULT_MODE } from "../listround.js";
import { createListRound } from "../listroundrun.js";
import { registerExtension, reset, listFeeds } from "../extensions.js";
import { decide, roundComplete, agentCount, countLabel } from "../rapidfire.js";

const todo = (id, extra = {}) => ({ feed: "todos", id, line: `${id}, about 10 minutes. Do it now?`, title: id, kind: "quick", estimate_min: 10, ...extra });
const errand = (id, extra = {}) => ({ feed: "errands", id, hash: `h-${id}`, line: `${id} is due.`, note: "Bring the receipt.", ...extra });

/** A demo feed with every hook the round calls: "confirm" arms (6 s undo), "redo" waits for a change. */
const DEMO = {
  register(api) {
    api.listFeed("errands", {
      tag: "errand",
      loopKind: "errand",
      section: "Errands",
      order: -1,
      parts: ["note"],
      batch: (f) => Number(f?.batch) || 2,
      lines: (it, base) => (it.note ? [...base, { text: `Note: ${it.note}`, part: "note" }] : base),
      answer: (raw) => (api.lib.normWords(raw) === "confirm" ? { decision: "confirm" } : api.lib.normWords(raw) === "redo" ? { decision: "redo" } : api.lib.commonAnswer(raw)),
      body: (item, d, { heard }) => ({ heard: String(heard || ""), hash: item?.hash || "" }),
      decide: (d, ctx) => {
        if (d.decision === "confirm") {
          if (!ctx.heard || ctx.heard.id !== ctx.item.id) {
            ctx.log("listround-arm-refused", { id: ctx.item.id, why: "not-heard" });
            ctx.answer();
            ctx.say([{ text: "Not done.", part: "refused" }]);
            return true;
          }
          const heard = ctx.heard;
          ctx.arm({ decision: { decision: "confirm" }, line: "Confirming. Say stop to cancel.", recheck: (fresh) => (fresh && fresh.hash === heard.hash ? { ok: true } : { ok: false, why: "changed" }), ms: 6000, cancelLine: "Not done." });
          return true;
        }
        if (d.decision === "redo") {
          void ctx.post(d, { heard: ctx.text }).then((ok) => (ok ? ctx.waitChange({ id: ctx.item.id, hash: ctx.item.hash, lines: (it) => [{ text: `Note: ${it.note}`, part: "note" }] }) : ctx.answer()));
          ctx.say([{ text: "Redoing.", part: "readback" }]);
          return true;
        }
        return false;
      },
      holdSaid: true,
    });
  },
};

test("to-do answers", () => {
  assert.deepEqual(todoAnswer("Done."), { decision: "done" });
  assert.deepEqual(todoAnswer("doing it now"), { decision: "doing" });
  assert.deepEqual(todoAnswer("yes"), { decision: "doing" });
  assert.deepEqual(todoAnswer("yes", { kind: "project" }), { decision: "keep" });
  assert.deepEqual(todoAnswer("still on", { kind: "project" }), { decision: "keep" });
  assert.equal(todoAnswer("doing it now", { kind: "project" }), null); // projects do not offer doing it now
  assert.deepEqual(todoAnswer("drop it"), { decision: "drop" });
  assert.deepEqual(todoAnswer("more"), { decision: "more" });
  assert.deepEqual(todoAnswer("Hand it to PlannerBot."), { decision: "hand", arg: "PlannerBot" });
  assert.deepEqual(todoAnswer("next Tuesday after lunch."), { decision: "date", arg: "next Tuesday after lunch" });
  assert.deepEqual(todoAnswer("skip"), { decision: "skip" });
  assert.equal(todoAnswer("hmm"), null);
  assert.deepEqual(todoAnswer("finished", { doing: true }), { decision: "done", arg: "end" });
  assert.deepEqual(todoAnswer("stopped", { doing: true }), { decision: "stopped" });
  assert.deepEqual(commonAnswer("Say that again."), { decision: "repeat" });
  assert.equal(commonAnswer("hello"), null);
});

test("dates resolve to a real day, never the past, else nothing", () => {
  const sun = new Date(2026, 11, 6, 9, 0); // Sunday, Dec 6
  assert.equal(resolveDate("tomorrow", sun), "2026-12-07");
  assert.equal(resolveDate("Tuesday", sun), "2026-12-08");
  assert.equal(resolveDate("next tuesday", sun), "2026-12-08");
  assert.equal(resolveDate("sunday", sun), "2026-12-13"); // the next one, not today
  assert.equal(resolveDate("this weekend", sun), "2026-12-12");
  assert.equal(resolveDate("next week", sun), "2026-12-07");
  assert.equal(resolveDate("in 3 days", sun), "2026-12-09");
  assert.equal(resolveDate("in two weeks", sun), "2026-12-20");
  assert.equal(resolveDate("December 10", sun), "2026-12-10");
  assert.equal(resolveDate("the 3rd of January", sun), "2027-01-03");
  assert.equal(resolveDate("November 2", sun), "2027-11-02");
  assert.equal(resolveDate("the 20th", sun), "2026-12-20");
  assert.equal(resolveDate("2026-12-24", sun), "2026-12-24");
  assert.equal(resolveDate("2026-12-01", sun), "");
  assert.equal(resolveDate("sometime", sun), "");
  assert.equal(resolveDate("February 30", sun), "");
  assert.equal(dateWords("2026-12-08"), "Tuesday, December 8");
});

test("no extension: one feed, the to-dos; the setting reads off, todos, all (a stored both is all)", () => {
  reset();
  assert.deepEqual(listFeeds(), ["todos"]);
  assert.deepEqual(modes(), ["off", "todos", "all"]);
  assert.equal(DEFAULT_MODE, "all");
  assert.deepEqual(feedsOf("off"), []);
  assert.deepEqual(feedsOf("all"), ["todos"]);
  assert.deepEqual(feedsOf("both"), ["todos"]);
  assert.equal(modeOf("both"), "all");
  assert.equal(modeOf("weird"), "all");
  assert.equal(modeOf("errands"), "all"); // a feed nobody registered
  assert.deepEqual(itemLines(todo("water")).map((l) => l.text), ["water, about 10 minutes. Do it now?"]);
  assert.equal(passText("todos", { id: "water" }, " done "), "[todo water] said: done");
});

test("feeds, order, not_before, counts kept apart from the bolt", () => {
  reset();
  const now = Date.parse("2026-12-06T09:00:00-07:00");
  const feed = { ok: true, items: [todo("a"), todo("b", { not_before: "2026-12-06T12:00:00-07:00" }), todo("c")] };
  assert.deepEqual(feedItems(feed, { now }).map((x) => x.id), ["a", "c"]); // the file's order, b not yet
  assert.deepEqual(feedItems(feed, { now, done: new Set(["a"]) }).map((x) => x.id), ["c"]);
  assert.deepEqual(feedItems({ ok: false, items: [todo("x")] }), []);
  assert.deepEqual(counts({ todos: feed }, { now }), { todos: 2 });
  assert.deepEqual(counts({ todos: feed }, { now, mode: "off" }), { todos: null });
  assert.equal(batchSize("todos", {}), Infinity);
  // The bolt counts agents that need him from the Lightning round queue only: the list round's
  // items are never queue entries, so its count cannot reach the bolt.
  const rows = [{ session_id: "a1", persona: "PlannerBot", machine: "workmac" }, { session_id: "a2", persona: "plannerbot", machine: "workmac" }, { session_id: "b", name: "DemoBot", machine: "studiomac" }];
  assert.equal(agentCount([{ sid: "a1" }, { sid: "a2" }, { sid: "b" }], rows), 2);
  assert.equal(agentCount([{ sid: "zz" }], rows), 1);
  assert.equal(countLabel(true, agentCount([], rows)), "");
});

test("the list round holds Lightning round moves and its complete line", () => {
  const f = { on: true, visible: true, here: true, queue: [{ sid: "x" }], committed: true, listRound: true };
  assert.deepEqual(decide(f), { act: "stay", why: "list-round" });
  assert.equal(roundComplete({ ...f, queue: [], listRound: true }, true), false);
});

test("answer bodies: decision only for to-dos; a feed's body hook adds its fields", () => {
  reset();
  assert.deepEqual(answerBody("todos", todo("water"), { decision: "drop" }), { feed: "todos", id: "water", decision: "drop", arg: "", heard: "" });
  registerExtension(DEMO, "demo");
  assert.deepEqual(answerBody("errands", errand("e1"), { decision: "confirm" }, { heard: "confirm", voice: true }), { feed: "errands", id: "e1", decision: "confirm", arg: "", heard: "confirm", hash: "h-e1", voice: true });
  assert.equal("voice" in answerBody("errands", errand("e1"), { decision: "x" }, { voice: "yes" }), false);
  assert.equal(normWords("Don’t do it!"), "dont do it");
  reset();
});

test("a registered feed: its lines, tag, batch, and the setting names it", () => {
  reset();
  registerExtension(DEMO, "demo");
  assert.deepEqual(listFeeds(), ["todos", "errands"]);
  assert.deepEqual(modes(), ["off", "todos", "errands", "all"]);
  assert.deepEqual(feedsOf("errands"), ["errands"]);
  assert.deepEqual(feedsOf("both"), ["todos", "errands"]);
  assert.deepEqual(itemLines(errand("e1")).map((l) => [l.text, l.part]), [["e1 is due.", "line"], ["Note: Bring the receipt.", "note"]]);
  assert.equal(batchSize("errands", {}), 2);
  assert.equal(passText("errands", { id: "e1" }, "hm"), "[errand e1] said: hm");
  reset();
});

// ---------------------------------------------------------------- the runner

function harness({ data, sendOk = true, mode = "all" } = {}) {
  const h = { said: [], logs: [], posts: [], timers: [], data, t: Date.parse("2026-12-06T10:30:00-07:00"), store: {} };
  const fetcher = async (url, opts = {}) => {
    if (url === "api/listround") return { ok: true, json: async () => JSON.parse(JSON.stringify(h.data)) };
    const body = JSON.parse(opts.body);
    h.posts.push(body);
    return { ok: true, status: 200, json: async () => ({ ok: sendOk, sent: sendOk, held: true }) };
  };
  h.r = createListRound({
    fetcher,
    say: (text, meta) => (h.said.push({ text, meta }), true),
    clog: (ev, f) => h.logs.push([ev, f]),
    now: () => h.t,
    setTimer: (fn, ms) => (h.timers.push({ fn, ms }), h.timers.length),
    clearTimer: (id) => h.timers[id - 1] && (h.timers[id - 1].fn = null),
    prefs: { get: (k, d) => h.store[k] ?? d, set: (k, v) => (h.store[k] = v) },
    mode: () => mode,
  });
  h.hear = (heard = true) => {
    const all = h.said.splice(0);
    for (const s of all) h.r.spoken(s.meta, heard);
    return all.map((s) => s.text);
  };
  h.fire = async () => {
    const t = h.timers.filter((x) => x.fn && x.ms === 6000).pop();
    const fn = t.fn;
    t.fn = null;
    await fn();
  };
  h.tick = () => new Promise((r) => setTimeout(r, 0));
  h.ev = (name) => h.logs.filter(([e]) => e === name).map(([, f]) => f);
  return h;
}
const DATA = () => ({ on: true, mode: "all", feeds: ["todos"], todos: { ok: true, items: [todo("water"), todo("shop", { kind: "project", line: "Shop. Still on, park it with a date, or drop it?" })] } });

test("runner: a to-do pass, every answer one message, then the round-complete line and more", async () => {
  reset();
  const h = harness({ data: DATA() });
  await h.r.start("todos");
  assert.deepEqual(h.hear(), ["water, about 10 minutes. Do it now?"]);
  h.r.utterance("drop it", { voice: true });
  h.data.todos.items.shift(); // the to-do agent rewrites the file: answered items leave
  await h.tick();
  await h.tick();
  assert.deepEqual(h.posts.pop(), { feed: "todos", id: "water", decision: "drop", arg: "", heard: "" });
  assert.deepEqual(h.hear(), ["Shop. Still on, park it with a date, or drop it?"]);
  h.r.utterance("park it until Tuesday", { voice: true });
  h.data.todos.items.shift();
  await h.tick();
  await h.tick();
  assert.deepEqual(h.posts.pop(), { feed: "todos", id: "shop", decision: "date", arg: "park it until Tuesday", heard: "" });
  assert.deepEqual(h.hear(), ["Lightning round complete."]);
  assert.equal(h.r.state.phase, "complete");
  assert.equal(h.r.utterance("more", { voice: true }), true);
  await h.tick();
  await h.tick();
  assert.deepEqual(h.posts.pop(), { feed: "todos", id: "", decision: "more", arg: "", heard: "" });
  const h2 = harness({ data: { todos: { ok: true, items: [] } } });
  await h2.r.start("todos");
  h2.hear();
  assert.equal(h2.r.utterance("tell PlannerBot thanks", { voice: true }), false);
  assert.equal(h2.r.running(), false);
});

test("runner: doing it now starts a timer and asks done or stopped next time", async () => {
  reset();
  const h = harness({ data: DATA() });
  await h.r.start("todos");
  h.hear();
  h.r.utterance("doing it now", { voice: true });
  await h.tick();
  const p = h.posts.pop();
  assert.equal(p.decision, "doing");
  assert.match(p.at, /^2026-12-06T\d\d:30:00[+-]\d\d:\d\d$/);
  assert.equal(h.r.running(), false);
  assert.equal(h.store.listRoundDoing.id, "water");
  await h.r.start("todos");
  assert.deepEqual(h.hear(), ["Still doing water. Done, or stopped?"]);
  h.r.utterance("finished", { voice: true });
  await h.tick();
  const q = h.posts.find((x) => x.decision === "done");
  assert.equal(q.arg, "end");
  assert.equal(h.store.listRoundDoing, null);
});

test("runner: a feed the setting turns off never starts; a mode naming another feed refuses it", async () => {
  reset();
  const h = harness({ data: DATA(), mode: "off" });
  await h.r.start("todos");
  assert.equal(h.r.running(), false);
  assert.equal(h.ev("listround-open")[0].refused, "setting-off");
});

test("runner: a registered feed arms its action, the undo cancels it, and it posts only after the undo time", async () => {
  reset();
  registerExtension(DEMO, "demo");
  const data = () => ({ ...DATA(), feeds: ["todos", "errands"], errands: { ok: true, items: [errand("e1"), errand("e2")] } });
  const h = harness({ data: data() });
  await h.r.start("errands");
  assert.deepEqual(h.hear(), ["e1 is due.", "Note: Bring the receipt."]);
  assert.equal(h.r.state.phase, "answer");
  h.r.utterance("confirm", { voice: true });
  await h.tick();
  assert.deepEqual(h.hear(), ["Confirming. Say stop to cancel."]);
  assert.equal(h.r.state.phase, "armed");
  assert.equal(h.posts.length, 0);
  await h.fire();
  assert.deepEqual(h.posts[0], { feed: "errands", id: "e1", decision: "confirm", arg: "", heard: "confirm", hash: "h-e1", voice: true });
  assert.equal(h.ev("listround-armed-posted").length, 1);
  await h.tick();
  // the next one: a press during the undo cancels; nothing leaves, its cancel line is said
  assert.deepEqual(h.hear(), ["e2 is due.", "Note: Bring the receipt."]);
  h.r.utterance("confirm", { voice: true });
  await h.tick();
  h.hear();
  assert.equal(h.r.press(), true);
  assert.equal(h.ev("listround-arm-cancelled")[0].why, "press");
  assert.deepEqual(h.hear(), ["Not done."]);
  assert.equal(h.posts.length, 1);
  // its part must be heard again before it arms again
  h.r.utterance("confirm", { voice: true });
  await h.tick();
  assert.equal(h.ev("listround-arm-refused").pop().why, "not-heard");
  // the item changed between his answer and the recheck: refused
  const g = harness({ data: data() });
  await g.r.start("errands");
  g.hear();
  g.data.errands.items[0].hash = "h-new";
  g.r.utterance("confirm", { voice: true });
  await g.tick();
  assert.equal(g.ev("listround-arm-refused")[0].why, "changed");
  assert.equal(g.posts.length, 0);
  reset();
});

test("runner: a registered feed waits for a changed item and reads it; its batch ends with the complete line", async () => {
  reset();
  registerExtension(DEMO, "demo");
  const h = harness({ data: { ...DATA(), errands: { ok: true, batch: 1, items: [errand("e1"), errand("e2")] } } });
  await h.r.start("errands");
  h.hear();
  h.r.utterance("redo", { voice: true });
  assert.deepEqual(h.hear(), ["Redoing."]);
  await h.tick();
  assert.equal(h.posts.pop().decision, "redo");
  assert.equal(h.r.state.phase, "waiting-change");
  h.data.errands.items[0] = errand("e1", { hash: "h-2", note: "Bring two receipts." });
  const poll = h.timers.filter((t) => t.fn).pop();
  await poll.fn();
  await h.tick();
  assert.deepEqual(h.hear(), ["Note: Bring two receipts."]);
  assert.equal(h.r.state.phase, "answer");
  h.r.utterance("skip", { voice: true });
  await h.tick();
  assert.deepEqual(h.hear(), ["Lightning round complete."]); // batch of 1
  reset();
});

test("runner: words a list stop cannot place go on to his conversation and hold the item (holdSaid)", async () => {
  reset();
  registerExtension(DEMO, "demo");
  const h = harness({ data: { ...DATA(), errands: { ok: true, items: [errand("e1")] } } });
  const done = [];
  await h.r.startOne("errands", { id: "e1" }, { onDone: (x) => done.push(x) });
  h.hear();
  assert.equal(h.r.utterance("what time do they close", { voice: true }), false);
  await h.tick();
  assert.equal(h.r.takePass(), "[errand e1] said: what time do they close");
  assert.deepEqual(h.posts.pop(), { feed: "errands", id: "e1", hash: "h-e1", decision: "said" });
  assert.equal(done[0].why, "said");
  reset();
});

test("runner: the round waits for the extensions before it first starts", async () => {
  reset();
  let release;
  const ready = new Promise((r) => (release = r));
  const h = { said: [] };
  const r = createListRound({ fetcher: async () => ({ ok: true, json: async () => ({ errands: { ok: true, items: [errand("e1")] } }) }), say: (t) => (h.said.push(t), true), mode: () => "all", ready });
  const started = r.start("errands");
  await new Promise((x) => setTimeout(x, 0));
  registerExtension(DEMO, "demo"); // registered while the round waited
  release();
  await started;
  assert.deepEqual(h.said, ["e1 is due.", "Note: Bring the receipt."]);
  reset();
});
