// Run: node web/tests/updatehold_1217.test.mjs
// L-299 (Dec 17, 2026): the "Updating" banner stays from the start of an update until the new
// page is ready, across the reload, and never stays up for good (updatehold.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  UpdateHold, updateReady, holdShowsAtLoad, HOLD_KEY, HOLD_MAX_MS, FAILED_SHOW_MS, UPDATING_TEXT, FAILED_TEXT,
} from "../updatehold.js";

const here = new URL(".", import.meta.url);
const READY = { linkOpen: true, versionOk: true, bootDone: true, restored: true, reloadComing: false };

/** One tab's sessionStorage: it outlives a reload, so two pages share it. */
function tab() {
  const m = new Map();
  return { get: () => JSON.parse(m.get(HOLD_KEY) || "null"), set: (v) => (v ? m.set(HOLD_KEY, JSON.stringify(v)) : m.delete(HOLD_KEY)), raw: () => m.get(HOLD_KEY) };
}

test("the banner is continuous across the reload: old page, gap, new page's first paint, until ready", () => {
  let t = 1_000_000;
  const store = tab();
  const oldPage = new UpdateHold({ store, now: () => t });
  assert.equal(oldPage.start("bridge restart"), true);
  assert.equal(oldPage.view().text, UPDATING_TEXT);
  // The stream is back but the bridge still serves the old build to this page (the Dec 17 2:04 PM gap).
  t += 2000;
  assert.equal(oldPage.ready({ ...READY, versionOk: false }), -1);
  assert.equal(oldPage.view().text, UPDATING_TEXT);
  t += 6000;
  assert.equal(oldPage.ready({ ...READY, versionOk: true, reloadComing: true }), -1, "a reload on its way is not ready");
  assert.equal(oldPage.start("reload"), false, "the reload is the same update: one mark, its start kept");
  // The reload: a new page on the same tab, showing it from its first paint.
  t += 3000;
  assert.equal(holdShowsAtLoad(store.raw(), t), true);
  const newPage = new UpdateHold({ store, now: () => t });
  assert.equal(newPage.view().text, UPDATING_TEXT);
  for (const missing of ["linkOpen", "versionOk", "bootDone", "restored"]) {
    assert.equal(newPage.ready({ ...READY, [missing]: false }), -1, `not ready without ${missing}`);
    assert.equal(newPage.view().text, UPDATING_TEXT);
  }
});

test("cleared on ready: the mark goes and the banner with it", () => {
  let t = 5000;
  const store = tab();
  const h = new UpdateHold({ store, now: () => t });
  h.start("reload");
  t += 9000;
  assert.equal(h.ready(READY), 9000);
  assert.equal(h.holding, false);
  assert.equal(store.raw(), undefined);
  assert.deepEqual(h.view(), { text: "", recheckMs: 0, failed: false });
  assert.equal(holdShowsAtLoad(store.raw(), t), false, "a later reload shows nothing");
  assert.equal(updateReady(READY), true);
  assert.equal(updateReady({}), false);
});

test("safety limit: past it the banner says the update did not finish, then goes", () => {
  let t = 0;
  const store = tab();
  const h = new UpdateHold({ store, now: () => t });
  h.start("bridge restart");
  t = HOLD_MAX_MS - 1;
  assert.equal(h.view().text, UPDATING_TEXT);
  t = HOLD_MAX_MS;
  const v = h.view();
  assert.equal(v.text, FAILED_TEXT);
  assert.equal(v.failed, true);
  assert.equal(v.justFailed, true);
  assert.equal(h.holding, false, "the mark is dropped at the limit");
  assert.equal(holdShowsAtLoad(JSON.stringify({ since: 0 }), HOLD_MAX_MS), false, "a page loading after the limit shows nothing");
  t += FAILED_SHOW_MS - 1;
  assert.equal(h.view().text, FAILED_TEXT);
  assert.equal(h.view().justFailed, false);
  t += 1;
  assert.equal(h.view().text, "");
  // A stale mark from long ago does not block a new update's start.
  store.set({ since: -10 * HOLD_MAX_MS });
  assert.equal(h.start("reload"), true);
  assert.equal(h.view().text, UPDATING_TEXT);
});

test("index.html shows the same words from the same mark at first paint, and app.js wires the hold", () => {
  const html = readFileSync(new URL("../index.html", here), "utf8");
  const i = html.indexOf('id="linkBanner"');
  const snip = html.slice(i, i + 900);
  assert.ok(snip.includes(`sessionStorage.getItem("${HOLD_KEY}")`));
  assert.ok(snip.includes(`>= ${HOLD_MAX_MS}`));
  assert.ok(snip.includes(`"${UPDATING_TEXT}"`));
  const app = readFileSync(new URL("../app.js", here), "utf8");
  const announce = app.slice(app.indexOf("async function announceUpdating("), app.indexOf("async function announceComplete("));
  assert.match(announce, /updateHold\.start\(why\)/);
  const reconnect = app.slice(app.indexOf("async function afterReconnect("), app.indexOf("async function afterReconnect(") + 2000);
  assert.match(reconnect, /setUpdating\(false\);\n\s*updateHoldCheck\("reconnect"\)/);
  assert.match(app, /restoreAfterReload\(\)\.finally\(/);
  assert.match(app, /const text = \(!uh\.failed && uh\.text\) \|\| lb\.text/);
});
