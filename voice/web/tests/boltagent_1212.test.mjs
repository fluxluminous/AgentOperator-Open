// The bolt's two badges (H-066).
// The agent's number is its row's share of the total (roundcounts.js agentCount), so it is always a
// part of the total. Neutral names only.
//   node --test voice/web/tests/boltagent_1212.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createLoopFeed } from "../loopfeed.js";
import { roundCounts, agentCount, rowLabel } from "../roundcounts.js";

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "..", "app.js"), "utf8");
const html = readFileSync(join(here, "..", "index.html"), "utf8");
const css = readFileSync(join(here, "..", "styles.css"), "utf8");
const body = (fn) => app.slice(app.indexOf(fn), app.indexOf("\n}\n", app.indexOf(fn)));
const loop = (agent, sid, id) => ({ ref: `${agent}@mac1/${id}`, id, agent, machine: "mac1", sid, line: `${agent} ${id}?`, source: "question", sig: `s-${id}`, due: "", since: "2026-12-11" });
const ROWS = [
  { session_id: "a", persona: "builder", machine: "mac1" },
  { session_id: "b", persona: "keeper", machine: "mac1" },
  { session_id: "c", persona: "quiet", machine: "mac1" },
];
const ITEMS = [loop("builder", "a", "L-1"), loop("builder", "a", "L-2"), loop("builder", "a", "L-3"), loop("keeper", "b", "L-7")];

async function setup(answers) {
  const feed = createLoopFeed({ on: () => true, round: () => false, now: () => 1_000_000, fetcher: async () => ({ ok: true, json: async () => answers.shift() }) });
  await feed.tick(true);
  // As app.js rapidRoundItems: the needs of the queue, then one loop entry per agent.
  const items = (queue = []) => [...queue, ...feed.count({ activeId: "", here: true })];
  return { feed, items };
}

test("the agent's number for a fixture feed: its own loops and needs, a part of the total", async () => {
  const { items } = await setup([{ on: true, items: ITEMS }]);
  const list = items([{ sid: "b", kind: "reply", key: "r-b" }]);
  const total = roundCounts({ items: list, rows: ROWS }).stops;
  assert.equal(total, 5);
  assert.equal(agentCount({ items: list, rows: ROWS, sid: "a" }), 3);
  assert.equal(agentCount({ items: list, rows: ROWS, sid: "b" }), 2, "its loop and the reply that needs him, as its Sessions row");
  const sum = ROWS.reduce((n, r) => n + agentCount({ items: list, rows: ROWS, sid: r.session_id }), 0);
  assert.equal(sum, total, "the agents' numbers add up to the total");
});

test("hidden at zero and with no agent open", async () => {
  const { items } = await setup([{ on: true, items: ITEMS }]);
  assert.equal(agentCount({ items: items(), rows: ROWS, sid: "c" }), 0);
  assert.equal(agentCount({ items: items(), rows: ROWS, sid: "" }), 0);
  assert.equal(rowLabel(0), "", "no text, so the badge is hidden");
  const r = body("function renderAgentCount(");
  assert.match(r, /el\.hidden = !t;/);
});

test("a session the list hides counts as its agent's listed row, as the Sessions list does", async () => {
  const { items } = await setup([{ on: true, items: ITEMS }]);
  const rows = [...ROWS, { session_id: "a2", persona: "builder", machine: "mac1" }];
  const listed = rows.filter((r) => r.session_id !== "a2");
  assert.equal(agentCount({ items: items(), rows, listed, sid: "a2" }), 3);
});

test("updates on agent switch: computed for the session he is on, redrawn by selectSession", async () => {
  const { items } = await setup([{ on: true, items: ITEMS }]);
  const list = items();
  assert.deepEqual(["a", "b"].map((sid) => agentCount({ items: list, rows: ROWS, sid })), [3, 1]);
  assert.match(body("function rapidAgentN("), /sid: state\.activeId \|\| ""/);
  assert.match(body("async function selectSession("), /renderRapid\(\);/);
  assert.match(body("function renderRapidCount("), /state\.rapid\.countItems = roundItems;\n(?:\s+state\.rapid\.countAll = roundItems0;[^\n]*\n)?\s+renderAgentCount\(roundItems\);/);
});

test("kept on not loaded: a pending answer after a bridge restart keeps the agent's number", async () => {
  const { feed, items } = await setup([{ on: true, items: ITEMS }, { on: true, items: [], at: 0, pending: true }, { on: true, items: ITEMS.slice(0, 3), stale: true }]);
  assert.equal(agentCount({ items: items(), rows: ROWS, sid: "a" }), 3);
  await feed.tick(true); // pending
  assert.equal(agentCount({ items: items(), rows: ROWS, sid: "a" }), 3, "never 0 for not loaded");
  await feed.tick(true); // the kept copy, stale: counts as known
  assert.equal(agentCount({ items: items(), rows: ROWS, sid: "a" }), 3);
  // Before the total may be shown at all (a fresh page), neither badge has a number.
  const r = body("function renderRapidCount(");
  assert.match(r, /el\.hidden = true;\n\s+renderAgentCount\(null\);/);
  assert.match(body("function rapidAgentN("), /return items \?/);
});

test("the badges (Dec 16): the total alone at the bolt's top right, the agent's after its name in the header", () => {
  assert.ok(html.includes('<span class="rapid-badges" aria-hidden="true"><span id="rapidCount" class="rapid-count" hidden></span></span>'), "only the total in the bolt");
  assert.match(html, /<div class="active-name" id="activeName"><span class="an-text">[^<]*<\/span><span id="rapidAgentCount" class="rapid-count rapid-agent" aria-hidden="true" hidden><\/span><\/div>/);
  assert.match(css, /\.rapid-badges \{ position: absolute; top: -1px; left: 50%; transform: translateX\(-50%\); min-width: calc\(100% \+ 2px\);[^}]*display: flex; justify-content: flex-end;/);
  assert.match(css, /\.rapid-count\.rapid-agent \{[^}]*display: inline-block; vertical-align: top;[^}]*background: var\(--text\); color: var\(--bg\); \}/);
  assert.match(css, /body\.roster-open \.rapid-count\.rapid-agent \{ display: none; \}/);
  const h = body("function showHeaderName(");
  assert.match(h, /el\.id === "activeName" \? \$\("rapidAgentCount"\)/);
  assert.match(h, /if \(loops\) el\.append\(loops\);/);
  // Dec 16: the name alone shortens; the badge is never clipped (no overflow on the name box, its own grid column).
  assert.match(h, /className: "an-text", textContent: displayName\(s\)/);
  assert.match(css, /\.active-name > \.an-text \{[^}]*overflow: hidden; text-overflow: ellipsis; \}/);
  assert.match(css, /grid-template-columns: minmax\(0, max-content\) max-content 1fr;/);
  const box = css.match(/\n\.active-name \{[^}]*\}/)[0];
  assert.doesNotMatch(box, /overflow: hidden/, "the name box never clips the badge");
  const r = body("function renderRapid(");
  assert.match(r, /\$\{loopsWords\(n\)\} in all\./);
  assert.match(r, /\$\{loopsWords\(mine\)\} with this agent\./);
  assert.match(app, /const loopsWords = \(n\) => `\$\{n\} open loop\$\{n === 1 \? "" : "s"\}`;/);
});
