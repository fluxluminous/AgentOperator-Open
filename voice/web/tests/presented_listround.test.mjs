// The item the app last put in front of him (presented.js) with the list round's lines: to-do items,
// fleet loops, asks and round lines, and a registered feed's tag and extra parts (extensions.js).
// Runs with no extension present (a demo feed is registered here and forgotten after).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createListRound } from "../listroundrun.js";
import { createPresented, presentedNow, presentedText, presentedItem, fromListLine, fromRoundLine, isTagged, formOf, kinds } from "../presented.js";
import { NOTE_PREFIX, ASKED_BACK } from "../loopround.js";
import { stripBridgeNote } from "../receipts.js";
import { registerExtension, reset } from "../extensions.js";

const NOW = Date.parse("2026-12-09T13:51:50-07:00");
const TODO = { feed: "todos", id: "renew-library-card", line: "Renew the library card: ten minutes, want to do it now?", kind: "quick" };
const LOOPITEM = { feed: "todos", id: "loop:plannerbot@workmac/L-14", line: "Next time you're at the desk, could you plug in the test phone?", title: "Timer location", kind: "quick", loop: { ref: "plannerbot@workmac/L-14", id: "L-14", agent: "PlannerBot", machine: "workmac", note: "re-vet: not a question" } };
const DEMO = { register: (api) => api.listFeed("errands", { tag: "errand", parts: ["note"], lines: (it, base) => [...base, { text: `Note: ${it.note}`, part: "note" }] }) };

/** The page, as app.js wires it: the list round's say hook (presentedShow), handleText (the stop takes
 *  his words, else takePass), sendText (presentedNote), with one fake session receiving what is sent. */
function page(feedItem, { ownerHere = true } = {}) {
  let t = NOW;
  const h = { sent: [], said: [] };
  const store = createPresented({ now: () => t });
  const SID = "owner-session";
  const data = { on: true, mode: "all", todos: { ok: true, agent: "PlannerBot", items: [feedItem] } };
  const fetcher = async (url, opts = {}) => (url === "api/listround" ? { ok: true, json: async () => data } : { ok: true, status: 200, json: async () => ({ ok: true, sent: true, held: true, b: JSON.parse(opts.body) }) });
  h.r = createListRound({
    fetcher,
    now: () => t,
    setTimer: () => 0,
    clearTimer: () => {},
    mode: () => "all",
    say: (text, meta) => {
      const el = { isConnected: true, at: t };
      const prev = store.get(SID);
      const it = fromListLine(meta, text, { ownerHere: !meta?.listround?.loop?.id && ownerHere, prev: prev?.el?.isConnected ? prev : null });
      if (it) store.show(SID, it, { el });
      h.said.push({ text, meta });
      return true;
    },
  });
  h.store = store;
  h.SID = SID;
  h.say = (words, { voice = true } = {}) => {
    const before = store.get(SID);
    if (h.r.takes() && h.r.utterance(words, { voice })) {
      if (before && store.get(SID) === before) store.spend(SID, before.id);
      return null;
    }
    const text = h.r.takePass() || words;
    const e = store.get(SID);
    let out = text;
    if (e && presentedNow(e, {}, t)) {
      const w = presentedText(e, text, { name: "Jordan", now: t });
      if (w) {
        out = w;
        store.spend(SID, e.id);
      }
    }
    h.sent.push(out);
    return out;
  };
  h.open = async () => {
    await h.r.startOne(feedItem.feed, { id: feedItem.id }, { onDone: () => {} });
    h.said.splice(0).forEach((s) => h.r.spoken(s.meta, true));
  };
  return h;
}

test("no extension: the kinds and tags are the product's own", () => {
  reset();
  assert.deepEqual(kinds(), ["loop", "todo", "ask", "line"]);
  assert.equal(isTagged("[todo x] said: hi"), true);
  assert.equal(isTagged("[errand x] said: hi"), false);
  assert.equal(presentedItem({ kind: "errand", id: "e", text: "t" }), null);
});

test("to-do item: his words after the stop go to its agent as [todo <id>] said:", async () => {
  reset();
  const h = page(TODO);
  await h.open();
  h.r.leave("off");
  assert.equal(h.say("what is this about?"), `[todo ${TODO.id}] said: what is this about?`);
  const h2 = page(TODO);
  await h2.open();
  assert.equal(h2.say("walk me through it"), `[todo ${TODO.id}] said: walk me through it`, "at the stop: the list's own form");
  assert.equal(formOf({ kind: "todo" }), "said");
});

test("a list line read in another agent's conversation (the list round on its own) is not kept as that agent's item", async () => {
  reset();
  const h = page(TODO, { ownerHere: false });
  await h.open();
  h.r.leave("off");
  assert.equal(h.store.get(h.SID), null);
});

test("a fleet loop's list line: the loop's shown note with its id, question, title and latest note", async () => {
  reset();
  const h = page(LOOPITEM);
  await h.open();
  h.r.leave("off");
  const got = h.say("Which phone? The test phone?");
  assert.ok(got.startsWith("Which phone? The test phone?\n(App note: the app had shown Jordan your loop L-14 question just before this message:"), got);
  assert.ok(got.includes(`"${LOOPITEM.line}"`) && got.includes('Its title: "Timer location"') && got.includes("re-vet: not a question") && got.includes(ASKED_BACK));
  assert.equal(stripBridgeNote(got), "Which phone? The test phone?");
  assert.equal(formOf({ kind: "loop" }), "note");
});

test("an ask and any other round line: the id and the shown text", () => {
  const ask = fromRoundLine({ kind: "ask", key: "ask:A-296", sid: "s" }, "PlannerBot needs to know which phone to use.");
  assert.deepEqual([ask.kind, ask.id], ["ask", "A-296"]);
  const st = createPresented({ now: () => NOW });
  st.show("s", ask, { el: {} });
  const out = presentedText(st.get("s"), "what is this about?", { name: "Jordan", now: NOW + 5000 });
  assert.equal(out, `what is this about?\n${NOTE_PREFIX}the app had shown Jordan your ask A-296 just before this message: "PlannerBot needs to know which phone to use.". He is asking you a question back about it: answer him about it.)`);
  const line = fromRoundLine({ kind: "verdict" }, "DemoBot needs your pick of the two logos.");
  const o2 = presentedText({ ...line, at: NOW }, "the second one", { name: "Jordan", now: NOW + 120000 });
  assert.equal(o2, `the second one\n${NOTE_PREFIX}the app had shown Jordan this line about you 2 min before this message: "DemoBot needs your pick of the two logos.". It may or may not be about it.)`);
  assert.equal(fromRoundLine({ kind: "loop" }, "x"), null);
});

test("nothing is added twice: words already tagged by a stop, or already carrying an app note", () => {
  const p = { kind: "todo", id: "m", text: "t", at: NOW };
  for (const w of [`[todo x] said: hi`, `[loop L-3] yes`, `[ask A-1] ok`, `yes\n${NOTE_PREFIX}x)`]) {
    assert.equal(isTagged(w), true, w);
    assert.equal(presentedText(p, w, { now: NOW }), "", w);
  }
});

test("a registered feed: its tag is a said-wrapper; a part it marks joins its item's line; read-backs present nothing", () => {
  reset();
  registerExtension(DEMO, "demo");
  assert.ok(kinds().includes("errand"));
  assert.equal(isTagged("[errand e1] said: hi"), true);
  assert.equal(fromListLine({ listround: { id: "e", part: "readback", feed: "errands" } }, "Redoing.", { ownerHere: true }), null);
  assert.equal(fromListLine({ listround: { part: "complete" } }, "Lightning round complete.", { ownerHere: true }), null);
  const l = fromListLine({ listround: { id: "e", part: "line", feed: "errands" } }, "Line.", { ownerHere: true });
  const n = fromListLine({ listround: { id: "e", part: "note", feed: "errands" } }, "Note: hi", { ownerHere: true, prev: l });
  assert.equal(n.text, "Line. Note: hi");
  assert.equal(presentedText({ ...n, at: NOW }, "who is it for?", { now: NOW }), "[errand e] said: who is it for?");
  assert.equal(fromListLine({ listround: { id: "t", part: "note", feed: "todos" } }, "x", { ownerHere: true }), null, "a part the to-dos do not mark");
  reset();
});

test("app.js wiring: one store, every presenting path reports to it, sendText reads it, a stop's answer spends it", () => {
  const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  assert.match(src, /if \(!rt && t === text\) t = presentedNote\(id, bubble, text\) \|\| text;/);
  const note = src.split("function presentedNote(")[1].split("\nfunction ")[0];
  assert.ok(note.includes("presentedNow(e, { replyAfter: loopRepliedAfterEl(e.el), hisAfter: loopHisAfterEl(e.el, mine) }, now)"));
  const say = src.split("function listRound() {")[1].split("\nfunction ")[0];
  assert.ok(say.includes("presentedFromListLine(meta, text") && say.includes("listRoundOwnerHere(r2.feed)"));
  const rl = src.slice(src.indexOf("function roundLine(sid, c, line, round)"), src.indexOf("function loopQuestion("));
  assert.ok(rl.includes("presentedShow(sid, presentedFromRoundLine(c, line), el)"));
  const r2 = readFileSync(new URL("../listroundrun.js", import.meta.url), "utf8");
  assert.ok(r2.includes('feed: s.feed || ""'), "a list line says which list it is from");
});
