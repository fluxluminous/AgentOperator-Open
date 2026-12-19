// blockcard_1218.test.mjs (Dec 18, 2026, V-182). ZESTFX sat at a permission prompt for about 45 minutes
// while he worked with a picked group: its pill was left out with the group, the interrupt rule held its
// line, and the banner was folded into that pill. Now a blocked agent of his is a red card over whatever
// he is on: outside the picked group too, one press answers and closes it, he is not moved, several
// stack oldest first, the X makes a chip, another person's agents keep the old behaviour.
//   node web/tests/blockcard_1218.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BlockStack, candidates, skipSet, blockCardLine, choiceButtons, plainAsk, renderStack, ARM_MS, SKIP_DEFAULT } from "../blockcard.js";
import { SYNCED } from "../settings.js";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const app = read("../app.js");

const rows = [
  { session_id: "FLEX", name: "ZESTFX", machine: "bluemac", mode: "relay", state: "needs_attention", need_at: 1797631604.4 },
  { session_id: "AUD", name: "The Examiner", machine: "goldmac", mode: "relay", state: "idle" },
  { session_id: "OTR", name: "OTTERS", machine: "goldmac", mode: "relay", state: "needs_attention", need_at: 1797631500 },
  { session_id: "COL", name: "TeamClip", machine: "greenmac", mode: "relay", state: "needs_attention", need_at: 1797631400 },
  { session_id: "EDG", name: "FelixBot", machine: "greenmac", mode: "relay", state: "needs_attention", need_at: 1797631300 },
];
const view = (name, fp) => ({ state: "none", kind: "choice", phone: "choice", name, machine: "bluemac", fingerprint: fp, prompt_key: `k-${fp}`,
  question: "Do you want to proceed?", numbered: true,
  options: [{ index: 0, n: 1, label: "Yes" }, { index: 1, n: 2, label: "Yes, and don't ask again for rm in /tmp/s1chk" }, { index: 2, n: 3, label: "No", free_text: true }] });

class El {
  constructor(tag) {
    Object.assign(this, { tagName: tag, children: [], dataset: {}, listeners: {}, hidden: false, className: "", textContent: "", disabled: false });
  }
  append(...c) {
    this.children.push(...c);
  }
  replaceChildren() {
    this.children = [];
  }
  addEventListener(t, f) {
    (this.listeners[t] ||= []).push(f);
  }
  setAttribute() {}
  click() {
    for (const f of this.listeners.click || []) f();
  }
  all(cls) {
    const out = [];
    for (const c of this.children) {
      if (String(c.className).split(" ").includes(cls)) out.push(c);
      if (c.all) out.push(...c.all(cls));
    }
    return out;
  }
}
const doc = { createElement: (t) => new El(t) };

function stack(clock) {
  const posts = [];
  const s = new BlockStack({
    now: () => clock.t,
    load: async (sid) => view(rows.find((r) => r.session_id === sid).name, `fp-${sid}`),
    post: async (sid, body) => (posts.push({ sid, ...body }), { status: 200, body: { ok: true } }),
  });
  return { s, posts };
}
const nameOf = (r) => r.name;

test("a prompt on an agent outside his picked group shows the card (the group, mute and mode are not inputs)", async () => {
  // The Examiner is the only agent picked; ZESTFX is left out and muted: it still has a card.
  const cands = candidates({ rows: rows.map((r) => (r.session_id === "FLEX" ? { ...r, muted: true } : r)), activeId: "AUD", nameOf });
  assert.ok(cands.some((c) => c.sid === "FLEX" && c.kind === "prompt"));
  const clock = { t: 1_000 };
  const { s } = stack(clock);
  await Promise.all(s.update(cands).map((sid) => s.read(sid)));
  const box = new El("div");
  renderStack(doc, box, s.list(), { answer() {}, dismiss() {}, reopen() {}, go() {}, open() {} });
  assert.equal(box.hidden, false);
  const card = box.all("bc-card").find((c) => c.dataset.sid === "FLEX");
  assert.ok(card, "ZESTFX's card is drawn");
  assert.equal(card.all("bc-name")[0].textContent, "ZESTFX");
  assert.equal(card.all("bc-mac")[0].textContent, "bluemac");
  assert.equal(card.all("bc-ask")[0].textContent, "Do you want to proceed?");
  assert.deepEqual(card.all("bc-btn").map((b) => b.textContent), ["Yes", "Yes, and don't ask again for rm in /tmp/s1chk"]);
  assert.equal(card.all("bc-go")[0].textContent, "Go to agent");
});

test("the session he is on is left to its own needs-you card", () => {
  const cands = candidates({ rows, activeId: "FLEX", nameOf });
  assert.ok(!cands.some((c) => c.sid === "FLEX"));
});

test("one press answers, closes the card, and does not move him", async () => {
  const clock = { t: 1_000 };
  const { s, posts } = stack(clock);
  await Promise.all(s.update(candidates({ rows, activeId: "AUD", nameOf })).map((sid) => s.read(sid)));
  s.list(); // drawn now
  const moved = [];
  const h = { answer: (sid, choice) => s.answer(sid, choice), dismiss() {}, reopen() {}, go: (sid) => moved.push(sid), open: (sid) => moved.push(sid) };
  // A tap in the first moments is taken as meant for what was there before.
  assert.equal(await s.answer("FLEX", 1), false);
  assert.equal(posts.length, 0);
  clock.t += ARM_MS;
  const box = new El("div");
  renderStack(doc, box, s.list(), h);
  const yes = box.all("bc-card").find((c) => c.dataset.sid === "FLEX").all("bc-btn")[0];
  yes.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(posts, [{ sid: "FLEX", fingerprint: "fp-FLEX", choice: 1 }]);
  assert.ok(!s.list().some((x) => x.c.sid === "FLEX"), "closed after one press");
  assert.deepEqual(moved, [], "no switch, no open");
  // The roster still says needs_attention for a moment: the answered prompt does not come back.
  s.update(candidates({ rows, activeId: "AUD", nameOf }));
  assert.ok(!s.list().some((x) => x.c.sid === "FLEX"));
  // The page's answer handler never switches him (app.js).
  const handler = app.slice(app.indexOf("renderBlockStack(document"), app.indexOf("dismiss: (sid) => (blockStack.dismiss"));
  assert.ok(handler.includes("blockStack.answer"));
  assert.ok(!/switchTo|selectSession|rapidMove/.test(handler), "the answer path never moves him");
});

test("several blocked agents stack oldest first; the X makes a chip that reopens it", async () => {
  const clock = { t: 1_000 };
  const { s } = stack(clock);
  const cands = candidates({ rows, activeId: "AUD", nameOf, attn: [{ id: "a1", sid: "AUD2", hard_block: true, headline: "x" }] });
  assert.deepEqual(cands.map((c) => c.sid), ["OTR", "FLEX"], "oldest first");
  await Promise.all(s.update(cands).map((sid) => s.read(sid)));
  assert.deepEqual(s.list().map((x) => x.c.sid), ["OTR", "FLEX"]);
  s.dismiss("OTR");
  const box = new El("div");
  renderStack(doc, box, s.list(), { answer() {}, dismiss() {}, reopen: (sid) => s.reopen(sid), go() {}, open() {} });
  assert.deepEqual(box.all("bc-card").map((c) => c.dataset.sid), ["FLEX"]);
  const chip = box.all("bc-chip")[0];
  assert.equal(chip.dataset.sid, "OTR");
  chip.click();
  assert.ok(s.list().find((x) => x.c.sid === "OTR" && !x.chip));
  // The box never reaches the talk controls (a capped, scrolling box at the top).
  const css = read("../styles.css");
  assert.match(css, /\.bc-stack \{[^}]*position: fixed;[^}]*max-height: min\(45vh/);
});

test("a hard block of his is a card too, with its words", () => {
  const r2 = [...rows, { session_id: "MKT", name: "PromoBot", machine: "goldmac", mode: "relay", state: "idle" }];
  const cands = candidates({ rows: r2, activeId: "AUD", nameOf, attn: [{ id: "q9", sid: "MKT", hard_block: true, headline: "Which logo goes on the box?" }, { id: "q8", sid: "MKT2", hard_block: false }] });
  const b = cands.find((c) => c.sid === "MKT");
  assert.equal(b.kind, "block");
  assert.equal(b.text, "Which logo goes on the box?");
});

test("another person's sessions are excluded (TeamClip, FelixBot)", () => {
  assert.equal(SKIP_DEFAULT, "TeamClip, FelixBot");
  const cands = candidates({ rows, activeId: "AUD", nameOf, skip: skipSet(SKIP_DEFAULT) });
  assert.ok(!cands.some((c) => c.sid === "COL" || c.sid === "EDG"));
  assert.equal(SYNCED.blockCard, "global");
  assert.equal(SYNCED.blockCardSkip, "global");
});

test("announced once, in one short line, never the prompt's text", async () => {
  assert.equal(blockCardLine(["ZESTFX"]), "ZESTFX is blocked on a prompt.");
  assert.equal(blockCardLine(["OTTERS", "ZESTFX"]), "OTTERS and ZESTFX are blocked on a prompt.");
  const clock = { t: 1_000 };
  const { s } = stack(clock);
  await Promise.all(s.update(candidates({ rows, activeId: "AUD", nameOf })).map((sid) => s.read(sid)));
  assert.deepEqual(s.takeAnnounce().map((x) => x.name), ["OTTERS", "ZESTFX"]);
  assert.deepEqual(s.takeAnnounce(), []);
  // Said only in a gap (blockedvoice.js inGap), not by the blocked line as well.
  const tick = app.slice(app.indexOf("function blockCardTick"), app.indexOf("setInterval(blockCardTick"));
  assert.ok(tick.includes("blockedGap(blockedFacts())"));
  assert.ok(app.includes('by: "block-card" });\n  if (!blockedWatch.pending.size) return;'));
});

test("a left-out agent no longer breaks into his line: the card is the break-in", () => {
  const f = app.slice(app.indexOf("function lineBreaksIn"), app.indexOf("function lineKeepBreakIns"));
  assert.ok(f.includes("if (blockCardOn()) return false;"));
});

test("choice buttons skip text rows and switches; plain words come first", () => {
  assert.deepEqual(choiceButtons({ kind: "choice", options: [{ choice: 1, label: "Yes" }, { choice: 2, label: "Tell", text: true }, { choice: 3, label: "x", toggle: { name: "a" } }] }).map((b) => b.choice), [1]);
  assert.equal(plainAsk({ helpText: "It wants to delete a folder", question: "Do you want to proceed?" }), "It wants to delete a folder");
  assert.equal(plainAsk({ plain: true, title: "ZESTFX wants to run a command", question: "Proceed?" }, "ZESTFX"), "wants to run a command");
});
