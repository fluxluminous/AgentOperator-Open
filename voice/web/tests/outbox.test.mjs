// Run: node web/tests/outbox.test.mjs
// The outbox never gives back what was deleted, even when IndexedDB drops the delete
// (2026-11-11: a message sent behind the lock screen was shown and sent again after a reload).
import assert from "node:assert/strict";

let passed = 0;
const test = async (n, f) => {
  await f();
  passed++;
  console.log("ok  " + n);
};

// A small IndexedDB: one store keyed by id. failDelete: delete transactions abort (as iOS does
// to a page in the background).
const db = { rows: new Map(), failDelete: false };
const later = (f, ms = 0) => setTimeout(f, ms);
globalThis.indexedDB = {
  open() {
    const req = {};
    const conn = {
      close() {},
      createObjectStore() {},
      transaction(_store, mode = "readonly") {
        const t = { error: null };
        let ops = [];
        let kind = "read";
        t.objectStore = () => ({
          put: (item) => ((kind = "put"), ops.push(() => db.rows.set(item.id, structuredClone(item))), {}),
          delete: (id) => ((kind = "del"), ops.push(() => db.rows.delete(id)), {}),
          getAll: () => {
            const r = {};
            later(() => ((r.result = [...db.rows.values()].map((x) => structuredClone(x))), r.onsuccess?.()));
            return r;
          },
        });
        later(() => {
          if (kind === "del" && db.failDelete) return void ((t.error = new Error("AbortError")), t.onabort?.());
          if (kind === "put" && db.failPut) return void ((t.error = new Error("AbortError")), t.onabort?.());
          ops.forEach((f) => f());
          t.oncomplete?.();
        });
        return t;
      },
    };
    later(() => ((req.result = conn), req.onsuccess?.()));
    return req;
  },
};
const ls = new Map();
globalThis.localStorage = { getItem: (k) => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => void ls.set(k, String(v)), removeItem: (k) => void ls.delete(k) };

const { outbox } = await import("../outbox.js");
const errors = [];
outbox.onError = (op, err) => errors.push([op, String(err?.message || err)]);
const ids = async () => (await outbox.all()).map((r) => r.id);

await test("put, all, del", async () => {
  await outbox.put({ id: "a", sid: "s", text: "one", created: 1 });
  await outbox.put({ id: "b", sid: "s", text: "two", created: 2 });
  assert.deepEqual(await ids(), ["a", "b"]);
  await outbox.del("a");
  assert.deepEqual(await ids(), ["b"]);
  assert.equal(ls.has("fleetvoice.outboxGone"), false, "no note is kept once the delete landed");
  await outbox.del("b");
  assert.equal(ls.size, 0, "nothing left in localStorage when the outbox is empty");
});

await test("a delete right after a put always wins (writes run in order)", async () => {
  outbox.put({ id: "race", sid: "s", text: "words", created: 3 });
  outbox.del("race"); // not awaited, as the page does
  assert.deepEqual(await ids(), []);
  assert.equal(db.rows.has("race"), false);
});

await test("a delete IndexedDB aborts is reported, and the item never comes back", async () => {
  await outbox.put({ id: "sent", sid: "s", text: "testing to hear", created: 4 });
  db.failDelete = true;
  await outbox.del("sent");
  assert.equal(db.rows.has("sent"), true, "the store still has it");
  assert.deepEqual(errors.at(-1)?.[0], "del");
  assert.deepEqual(await ids(), [], "all() leaves it out");
  // the page reloads: memory is gone, localStorage is not
  db.failDelete = false;
  const again = (await import("../outbox.js?reload=1")).outbox;
  assert.deepEqual((await again.all()).map((r) => r.id), []);
  await again.all(); // the retried delete has landed by now
  assert.equal(db.rows.has("sent"), false, "all() tried the delete again");
  assert.equal(ls.size, 0);
});

await test("kept again on purpose: a put after a delete is returned", async () => {
  await outbox.del("back");
  await outbox.put({ id: "back", sid: "s", text: "again", created: 5 });
  assert.deepEqual(await ids(), ["back"]);
  await outbox.del("back");
});

await test("words survive IndexedDB refusing every write (iOS, app in the background), across a reload", async () => {
  // the recording lands while the app is in front; then it goes to the background
  await outbox.put({ id: "u1", sid: "s", wav: new Blob(["RIFF"]), created: 10 });
  db.failPut = true;
  db.failDelete = true;
  await outbox.put({ id: "u1", sid: "s", wav: new Blob(["RIFF"]), phoneText: "words from the phone", created: 11 });
  await outbox.put({ id: "msg:u1", msg: true, mid: "u1", sid: "s", text: "words from the phone", state: "posting", posted: false, created: 12 });
  await outbox.del("u1"); // the message record has the words now
  assert.equal(db.rows.has("msg:u1"), false, "IndexedDB never got the message");
  // killed: a new page, IndexedDB fine again
  db.failPut = false;
  db.failDelete = false;
  const again = (await import("../outbox.js?reload=2")).outbox;
  const rows = await again.all();
  assert.deepEqual(rows.map((r) => r.id), ["msg:u1"], "the message is back, the recording it replaced is not");
  assert.equal(rows[0].text, "words from the phone");
  await again.del("msg:u1");
  await again.all();
  assert.equal(ls.size, 0);
});

await test("a refused put is written again when the page is back in front", async () => {
  db.failPut = true;
  await outbox.put({ id: "late", sid: "s", wav: new Blob(["RIFF"]), created: 20 }); // audio only: no localStorage copy
  assert.equal(db.rows.has("late"), false);
  db.failPut = false;
  await outbox.retry();
  assert.equal(db.rows.has("late"), true, "landed on the retry");
  await outbox.del("late");
});

await test("the newest words win over an older IndexedDB row of the same id", async () => {
  await outbox.put({ id: "w", sid: "s", wav: new Blob(["RIFF"]), created: 30 });
  db.failPut = true;
  await outbox.put({ id: "w", sid: "s", wav: new Blob(["RIFF"]), text: "final words", created: 31 });
  db.failPut = false;
  const r = (await outbox.all()).find((x) => x.id === "w");
  assert.equal(r.text, "final words");
  assert.ok(r.wav, "the audio from IndexedDB is kept with them");
  await outbox.del("w");
});

console.log(`${passed} passed`);
process.exit(0); // a hung transaction's guard timer may still be pending
