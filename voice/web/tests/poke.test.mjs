// poke.test.mjs: Poke agents (Casey, Dec 17, 2026): the body the page sends and the confirmation it shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { pokeBody, pokeLine } from "../poke.js";

const agents = [{ key: "a@m", sid: "s1" }, { key: "b@m", sid: "s2" }, { key: "c@n", sid: "s3" }];

test("everyone: no group, the operator named as left out once", () => {
  assert.deepEqual(pokeBody({ agents, narrowed: false, leftOut: ["op", "op", ""] }), { group: null, left_out: ["op"] });
});

test("a selected group: only its agents' sessions", () => {
  const b = pokeBody({ agents, has: (k) => k !== "b@m", narrowed: true });
  assert.deepEqual(b.group, ["s1", "s3"]);
});

test("the confirmation", () => {
  assert.equal(pokeLine({ ok: true, poked: 9, recent: 0 }), "Poked 9 agents");
  assert.equal(pokeLine({ ok: true, poked: 1 }), "Poked 1 agent");
  assert.equal(pokeLine({ ok: true, poked: 0, recent: 4 }), "Already poked a moment ago");
  assert.equal(pokeLine({ ok: true, poked: 0, recent: 0 }), "No agents to poke");
  assert.equal(pokeLine(null), "Could not poke agents");
  assert.equal(pokeLine({ ok: false }), "Could not poke agents");
});
