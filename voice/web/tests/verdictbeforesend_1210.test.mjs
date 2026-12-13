// Dec 10, 2026, 12:17 PM, an agent (5cf21aea), Lightning round, feedback box: [the owner's words, omitted]
//
// .
// client.log (phone, web c37f4b72cf): 12:16:54 PM rapid-moved to 5cf21aea kind verdict (verdict#d49f36dd,
// age 809 s: the fleet's verdict on the 12:03 PM turn); 12:16:55 arrival-plan round "nothing new";
// landing how verdict fromEnd 19; round-own-words how reply n 1; readFrom played "Printing it
// now." (turn 1796929395527, 12:03:15 PM); reply-marked heard. His messages to it: 12:13 and 12:15
// PM; its newest reply "The order file is open on the desk Mac now..." (12:15:44 PM).

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as RR from "../roundreason.js";
import * as L from "../landing.js";

const here = dirname(fileURLToPath(import.meta.url));
const src = (f) => readFileSync(join(here, "..", f), "utf8");

const OLD_REPLY = 1796929395527; // 12:03:15 PM "Printing it now."
const VERDICT_AT = 1796929405; // 12:03:25 PM, the verdict's turn end (seconds, as status_at)
const MSG_1 = 1796929980000; // 12:13 PM, his message
const MSG_2 = 1796930100000; // 12:15 PM, his latest message (the cut)
const NEWEST = 1796930144115; // 12:15:44 PM "The order file is open on the desk Mac now..."
const ITEMS = [
  { role: "assistant", at: 1796929300000, turn: "a0", text: "The print job is still waiting." },
  { role: "user", at: 1796929390000, turn: "", text: "" },
  { role: "assistant", at: OLD_REPLY, turn: String(OLD_REPLY), text: "Printing it now." },
  { role: "user", at: MSG_1, turn: "", text: "" },
  { role: "assistant", at: 1796930010000, turn: "x1", text: "Looking for the order file." },
  { role: "user", at: MSG_2, turn: "", text: "" },
  { role: "assistant", at: NEWEST, turn: String(NEWEST), text: "The order file is open on the desk Mac now." },
];

test("the 12:16:54 PM verdict stop (12:03 PM, before his 12:13 and 12:15 PM messages) is no stop", () => {
  const c = { sid: "5cf21aea", kind: "verdict", key: "verdict#d49f36dd", at: VERDICT_AT };
  assert.deepEqual(RR.stopPresents(c, [], { cut: MSG_2 }).ok, false);
  assert.equal(RR.stopPresents(c, [], { cut: MSG_2 }).why, "before-send");
  // A verdict after his latest message is still a stop (its own words: the reply it is about).
  assert.equal(RR.stopPresents({ ...c, at: (MSG_2 + 60000) / 1000 }, [], { cut: MSG_2 }).ok, true);
  // No cut known: as before.
  assert.equal(RR.stopPresents(c, [], { cut: 0 }).ok, true);
});

test("the view never lands by itself on the 12:03 PM reply: verdict, turn, text or time", () => {
  const opts = { cut: MSG_2 };
  assert.equal(L.landingTarget(ITEMS, { verdictAt: VERDICT_AT * 1000 }, opts).index, -1);
  assert.equal(L.landingTarget(ITEMS, { verdictAt: VERDICT_AT * 1000 }, {}).why, "answered"); // even with no cut
  assert.equal(L.landingTarget(ITEMS, { turn: String(OLD_REPLY) }, opts).why, "before-send");
  assert.equal(L.landingTarget(ITEMS, { text: "Printing it now." }, opts).why, "before-send");
  assert.equal(L.landingTarget(ITEMS, { at: OLD_REPLY }, opts).why, "before-send");
  // No time on the bubble and no cut: a message of his after it is enough.
  const noTime = ITEMS.map((x) => ({ ...x, at: null }));
  assert.equal(L.landingTarget(noTime, { turn: String(OLD_REPLY) }, {}).why, "before-send");
  // The newest reply, after his latest message, is landed on as before.
  const r = L.landingTarget(ITEMS, { turn: String(NEWEST) }, opts);
  assert.equal(r.index, ITEMS.length - 1);
});

test("the one exception stays: a reply that came while he was recording ('From earlier')", () => {
  const items = [...ITEMS.slice(0, 5), { role: "assistant", at: MSG_2 - 5000, turn: "earlier", text: "Came while he talked." }, ...ITEMS.slice(5)];
  const born = (t) => t === "earlier";
  assert.ok(L.landingTarget(items, { turn: "earlier" }, { cut: MSG_2, born }).index >= 0);
  assert.equal(L.landingTarget(items, { turn: "earlier" }, { cut: MSG_2 }).why, "before-send");
});

test("wired on every landing and before the verdict's reply plays", () => {
  const app = src("app.js");
  const land = app.slice(app.indexOf("async function landOnReply("), app.indexOf("async function promptInPlace("));
  assert.match(land, /cut: sendCutOf\(sid\)/);
  assert.match(land, /born: \(t\) =>/);
  const own = app.slice(app.indexOf("async function roundOwnWordsArrival("), app.indexOf("async function rapidSayQuestion("));
  assert.ok(own.indexOf("rapidVerdictBeforeSend(c, sendCutOf(sid))") > 0);
  assert.ok(own.indexOf("rapidVerdictBeforeSend(c, sendCutOf(sid))") < own.indexOf("landOnReply("));
  // The round's stop check passes the cut for a verdict (rapidPresents -> stopPresents).
  const pres = app.slice(app.indexOf("function rapidPresents("), app.indexOf("function rapidPresents(") + 4000);
  assert.match(pres, /roundStopPresents\(c, replies, \{[^}]*cut: sendCutOf\(sid\)/);
});
