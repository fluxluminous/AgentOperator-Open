// Run: node web/tests/tokenpage.test.mjs
// "Where the usage went" (tokenpage.js, V-157): the entry in the Plan usage sheet shows only
// when this bridge has a token audit page, and opens it in the app's own sandboxed frame.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { newestDay, showEntry, refreshEntry, openPage, closePage, mountTokenPage, NEWEST_PATH, PAGE_PATH } from "../tokenpage.js";

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

const answer = (status, body) => async (url, init) => ({ ok: status >= 200 && status < 300, status, url, init, json: async () => body });
function el() {
  const handlers = {};
  return { hidden: true, dataset: {}, src: "", addEventListener: (ev, fn) => (handlers[ev] = fn), click: () => handlers.click?.() };
}

await test("the bridge names a day: the entry shows", async () => {
  const calls = [];
  const b = el();
  const shown = await refreshEntry(b, async (u, init) => (calls.push({ u, init }), { ok: true, json: async () => ({ day: "2026-12-08" }) }));
  assert.equal(shown, true);
  assert.equal(b.hidden, false);
  assert.equal(b.dataset.day, "2026-12-08");
  assert.equal(calls[0].u, NEWEST_PATH);
  assert.equal(calls[0].init.cache, "no-store");
});

await test("no page on this bridge: the entry stays hidden (no dead link for other users)", async () => {
  for (const f of [answer(200, { day: null }), answer(404, { detail: "Not Found" }), answer(200, {}), answer(200, { day: "../x" }),
                   async () => { throw new Error("offline"); }, null]) {
    const b = el();
    b.hidden = false; // even if it showed before
    b.dataset.day = "2026-12-01";
    assert.equal(await refreshEntry(b, f), false);
    assert.equal(b.hidden, true);
    assert.equal(b.dataset.day, undefined);
  }
  assert.equal(await newestDay(answer(500, {})), null);
});

await test("a tap opens the newest page in the sheet's frame, fresh each time; Done clears it", () => {
  const b = el(), sheet = el(), frame = el(), close = el();
  const opened = [];
  showEntry(b, "2026-12-08");
  mountTokenPage({ button: b, sheet, frame, close, onOpen: (d) => opened.push(d) });
  b.click();
  assert.equal(sheet.hidden, false);
  assert.match(frame.src, new RegExp(`^${PAGE_PATH}\\?t=\\d+$`));
  assert.deepEqual(opened, ["2026-12-08"]);
  close.click();
  assert.equal(sheet.hidden, true);
  assert.equal(frame.src, "about:blank");
  assert.equal(openPage(sheet, frame, 5), true);
  assert.equal(frame.src, `${PAGE_PATH}?t=5`);
  closePage(sheet, frame);
});

await test("the page's markup: entry hidden by default, frame sandboxed without same-origin", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const btn = html.match(/<button id="tokenPageBtn"[^>]*>([^<]*)<\/button>/);
  assert.ok(btn, "entry in the Plan usage sheet");
  assert.match(btn[0], /\shidden[\s>]/);
  assert.equal(btn[1], "Where the usage went");
  const quota = html.indexOf('id="quotaSheet"'), entry = html.indexOf('id="tokenPageBtn"'), next = html.indexOf('id="tokenPageSheet"');
  assert.ok(quota < entry && entry < next, "the entry sits inside the Plan usage sheet");
  const frame = html.match(/<iframe id="tokenPageFrame"[^>]*>/)[0];
  assert.match(frame, /sandbox="allow-scripts"/);
  assert.doesNotMatch(frame, /allow-same-origin/);
  assert.doesNotMatch(frame, /\ssrc=/); // nothing loads until he taps
});

console.log(`# ${passed} passed`);
