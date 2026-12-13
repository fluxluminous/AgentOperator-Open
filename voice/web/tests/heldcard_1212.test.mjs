// Dec 12, 2026 report: three sends waited a day behind a question on the agent's screen and failed
// at the 24-hour cap. FitBot's card was closed twice while his later sends piled up behind it
// (queued "behind" brought nothing back); HouseKit's send was held two seconds after Lightning
// round moved him on (a background send: no card, and the round had marked its prompt presented).
// A held send now brings its card back (closing is not answering), its bubble says why, the round
// keeps that agent as a stop, and the failed bubble says what really happened.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { heldByQuestion, heldRoundDone, heldToFront } from "../heldcard.js";

const here = dirname(fileURLToPath(import.meta.url));
const src = (f) => readFileSync(join(here, "..", f), "utf8");

const head = { id: "m1", sid: "health", state: "typing", code: "menu", created: 1 };
const behind = { id: "m2", sid: "health", state: "queued", code: "behind", created: 2 };

test("a send held by a question, or queued behind one, is held by that question", () => {
  assert.equal(heldByQuestion(head, [head, behind]), true);
  assert.equal(heldByQuestion(behind, [head, behind]), true);
  assert.equal(heldByQuestion(behind, [behind]), false); // behind an ordinary earlier message
  assert.equal(heldByQuestion({ ...behind }, [{ ...head, code: "unsent_text" }]), false); // text in the box is not a question
  assert.equal(heldByQuestion({ ...head, state: "delivered" }, []), false);
  assert.equal(heldByQuestion({ ...head, state: "failed", code: "expired" }, []), false);
  assert.equal(heldByQuestion(behind, [{ ...head, sid: "other" }]), false); // another agent's
});

test("Lightning round: that agent's prompt stop is no longer done, nothing else changes", () => {
  const done = ["prompt:home:1797040000", "reply:home:7", "prompt:homeX:1", "prompt:other:3", "ask:a1"];
  const got = heldRoundDone(done, "home");
  assert.deepEqual(got, { done: ["reply:home:7", "prompt:homeX:1", "prompt:other:3", "ask:a1"], removed: 1 });
  assert.deepEqual(heldRoundDone(done, ""), { done, removed: 0 });
  assert.deepEqual(heldRoundDone(undefined, "home"), { done: [], removed: 0 });
});

test("at the front: the oldest held send's agent", () => {
  assert.equal(heldToFront([{ ...behind }, { ...head, sid: "home", created: 5 }, head]), "health");
  assert.equal(heldToFront([behind, { ...head, code: "unsent_text" }]), "");
  assert.equal(heldToFront([]), "");
});

test("the page wires it: card back for left-behind, old and queued sends, the round stop, the bubble", () => {
  const app = src("app.js");
  const fn = app.slice(app.indexOf("function promptHeldChange("), app.indexOf("const heldBehindSeen"));
  assert.match(fn, /heldRoundStop\(it\);\s*if \(bg \|\| old\) \{[\s\S]*heldCardBack\(it\.sid, bg \? "left-behind" : "old"\)/);
  assert.match(fn, /heldByQuestion\(it, deliveries\.pending\(it\.sid\)\) && !heldBehindSeen\.has\(it\.id\)[\s\S]*heldCardBack\(it\.sid, "behind"\)/);
  assert.match(app, /function heldCardBack\(sid, why\) \{[\s\S]*needsYou\.front\(sid\)/); // front() forgets his Close for it
  assert.match(app, /case "behind": return heldByQuestion\(it, deliveries\.pending\(it\.sid\)\) \? heldMenuWords\(properWho\(it\.sid\)\) : "Waiting behind your earlier message\.";/);
  assert.match(app, /if \(it\.code === "expired" && it\.waited === "menu"\) return expiredMenuWords\(properWho\(it\.sid\)\);\n  if \(it\.code === "expired"\) return `Not sent: \$\{who\}'s terminal wasn't ready for a day\.`;\n  if \(it\.code === "gone"\) return `Not sent: \$\{who\} has stopped running\.`;/);
  const ny = src("needsyou.js");
  assert.match(ny, /async function front\(sid\) \{[\s\S]*for \(const k of \[\.\.\.dismissed\]\) if \(k\.startsWith\(`\$\{sid\}:`\)\) dismissed\.delete\(k\);/);
});
