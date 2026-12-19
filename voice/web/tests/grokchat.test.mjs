// grokchat.js (V-181, 2026-12-18): which stop shows the Grok Bot chat, when it is read again, and
// what gets drawn.
import test from "node:test";
import assert from "node:assert/strict";
import { isGrokChatStop, nextReadMs, planChat, whoOf, grokChatUrl, EVERY_LIVE_MS, EVERY_OPEN_MS } from "../grokchat.js";

test("only the Grokbot stop, only with grokEnabled (the voice pipe switch not needed)", () => {
  const on = (k) => k === "grokEnabled";
  assert.equal(isGrokChatStop({ name: "Grokbot" }, on), true);
  assert.equal(isGrokChatStop({ title: "Grok Bot" }, on), true);
  assert.equal(isGrokChatStop({ name: "Bolt" }, on), false);
  assert.equal(isGrokChatStop({ name: "Grokbot" }, () => false), false);
  assert.equal(isGrokChatStop(null, on), false);
});

test("read again only while a call is open and the page is in front", () => {
  assert.equal(nextReadMs({}), 0);
  assert.equal(nextReadMs({ live: true }), EVERY_LIVE_MS);
  assert.equal(nextReadMs({ open: true }), EVERY_OPEN_MS);
  assert.equal(nextReadMs({ live: true, visible: false }), 0);
  assert.ok(EVERY_LIVE_MS >= 3000 && EVERY_OPEN_MS >= EVERY_LIVE_MS); // never a tight loop
});

test("new items drawn, changed words redrawn, bad items skipped", () => {
  const shown = new Map([["a", "hello"], ["b", "old words"]]);
  const items = [
    { k: "a", text: "hello", at: 1 },
    { k: "b", text: "new words", at: 2 },
    { k: "c", text: "fresh", at: 3 },
    { k: "", text: "no key", at: 4 },
    { k: "d", text: "", at: 5 },
    { k: "e", text: "no time" },
    null,
  ];
  const { add, change } = planChat(shown, items);
  assert.deepEqual(add.map((i) => i.k), ["c"]);
  assert.deepEqual(change.map((i) => i.k), ["b"]);
  assert.deepEqual(planChat(new Map(), "nonsense"), { add: [], change: [] });
});

test("labels and address", () => {
  assert.equal(whoOf({ who: "Grok on the call" }), "Grok on the call");
  assert.equal(whoOf({ side: "him" }), "You");
  assert.equal(whoOf({ side: "grok" }), "Grok");
  assert.equal(grokChatUrl("https://host.example/app/?x=1"), "https://host.example/app/api/grok/chat");
});
