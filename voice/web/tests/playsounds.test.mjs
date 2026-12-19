import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { soundCatalog, soundNames, renderFor, planPlay, runPlay, MAX_ITEMS, MAX_TOTAL_MS, GAP_MS, STALE_MS, WHY_WORDS } from "../playsounds.js";
import { soundRows } from "../soundlist.js";

const here = dirname(fileURLToPath(import.meta.url));

// The catalog: every Settings sound list row, the three round end sounds, the round cleared and
// round on or off sounds, each once, by the name the cue player keeps it under.
{
  const names = soundNames();
  assert.equal(new Set(names).size, names.length, "no name twice");
  for (const r of soundRows()) assert.ok(names.includes(r.name), r.name);
  for (const v of ["a", "b", "c"]) assert.ok(names.includes(`round_end_${v}`));
  assert.ok(names.includes("round_complete_h") && names.includes("round_toggle_j"));
  const end = soundCatalog().filter((s) => s.group === "round end");
  assert.deepEqual(end.map((s) => [s.name, s.setting, s.value]), [["round_end_a", "roundEndSound", "a"], ["round_end_b", "roundEndSound", "b"], ["round_end_c", "roundEndSound", "c"]]);
  for (const s of soundCatalog()) assert.ok(s.ms > 0 && s.ms <= 1400 && s.label, s.name);
}

// The bridge keeps the same names (voice/bridge/app/playsounds.py SOUND_NAMES), so it can refuse an
// unknown name before it reaches a phone and list them without one.
{
  const py = readFileSync(join(here, "../../bridge/app/playsounds.py"), "utf8");
  const block = /SOUND_NAMES = \(([\s\S]*?)\)\n/.exec(py)?.[1] || "";
  const bridge = [...block.matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]);
  assert.deepEqual(bridge, soundNames(), "bridge SOUND_NAMES matches the page's catalog");
}

// Rendering: the round sounds are made here; palette cues are the cue player's own.
assert.ok(renderFor("round_end_b").samples.length > 0);
assert.ok(renderFor("round_complete_a").samples.length > 0);
assert.ok(renderFor("round_toggle_i").samples.length > 0);
assert.equal(renderFor("listen_start"), null);

// Planning.
const ev = (over = {}) => ({ id: "x1", device: "phone1", at: 1000, sid: "s1", items: [{ sound: "round_end_a", label: "Option A" }, { sound: "round_end_b", label: "Option B" }, { sound: "round_end_c", label: "Option C" }], ...over });
const f = (over = {}) => ({ deviceId: "phone1", now: 2000, ...over });
{
  const p = planPlay(ev(), f());
  assert.equal(p.act, "play");
  assert.deepEqual(p.items.map((i) => [i.sound, i.label]), [["round_end_a", "Option A"], ["round_end_b", "Option B"], ["round_end_c", "Option C"]]);
  assert.ok(p.ms > 0 && p.ms < MAX_TOTAL_MS);
  assert.equal(planPlay(ev(), f({ deviceId: "mac" })).act, "ignore");
  assert.deepEqual(planPlay(ev({ at: 1000 }), f({ now: 1000 + STALE_MS + 1 })), { act: "ignore", why: "stale" });
  assert.equal(planPlay(ev(), f({ hidden: true })).why, "away");
  assert.equal(planPlay(ev(), f({ muted: true })).why, "muted");
  assert.equal(planPlay(ev(), f({ talking: true })).why, "talking");
  assert.equal(planPlay(ev(), f({ busy: true })).why, "busy");
  const w = planPlay(ev(), f({ speaking: true }));
  assert.equal(w.act, "wait");
  assert.equal(w.items.length, 3);
  assert.equal(planPlay(ev({ items: [] }), f()).why, "no_items");
  assert.equal(planPlay(ev({ items: Array.from({ length: MAX_ITEMS + 1 }, () => ({ sound: "cancel" })) }), f()).why, "too_many");
  const u = planPlay(ev({ items: [{ sound: "round_end_z" }] }), f());
  assert.equal(u.why, "unknown_sound");
  assert.equal(u.sound, "round_end_z");
  // Six of the longest sounds with long labels are over 20 seconds.
  const long = Array.from({ length: 6 }, () => ({ sound: "round_complete_h", label: "x".repeat(40) }));
  assert.equal(planPlay(ev({ items: long }), f()).why, "too_long");
  // Labels are cleaned and capped; none is fine (the sound only).
  const c = planPlay(ev({ items: [{ sound: "cancel", label: "  A\nlabel\twith  " + "y".repeat(60) }, { sound: "sending" }] }), f());
  assert.equal(c.items[0].label.length, 40);
  assert.ok(!/\n|\t/.test(c.items[0].label));
  assert.equal(c.items[1].label, "");
  for (const k of ["away", "muted", "talking", "busy", "too_long", "unknown_sound"]) assert.ok(WHY_WORDS[k]);
}

// Running: label, sound, gap, in order; stops when he starts talking; waits for a reply to end.
{
  const steps = [];
  let t = 0;
  let talking = false;
  let speaking = false;
  const fx = {
    say: async (l) => steps.push(`say ${l}`),
    cue: (n) => (steps.push(`cue ${n}`), 0),
    talking: () => talking,
    speaking: () => speaking,
    sleep: async (ms) => (t += ms),
    now: () => t,
  };
  const p = planPlay(ev(), f());
  const r = await runPlay(p, fx);
  assert.deepEqual(r, { played: ["round_end_a", "round_end_b", "round_end_c"], stopped: "" });
  assert.deepEqual(steps, ["say Option A", "cue round_end_a", "say Option B", "cue round_end_b", "say Option C", "cue round_end_c"]);
  assert.ok(t >= 3 * GAP_MS);

  steps.length = 0;
  fx.say = async (l) => { steps.push(`say ${l}`); if (l === "Option B") talking = true; };
  const r2 = await runPlay(p, fx);
  assert.deepEqual(r2, { played: ["round_end_a"], stopped: "talking" });
  assert.deepEqual(steps, ["say Option A", "cue round_end_a", "say Option B"]);

  talking = false;
  steps.length = 0;
  fx.say = async (l) => steps.push(`say ${l}`);
  speaking = true;
  t = 0;
  let calls = 0;
  fx.speaking = () => (++calls > 3 ? false : speaking);
  const r3 = await runPlay(planPlay(ev(), f({ speaking: true })), fx);
  assert.equal(r3.played.length, 3);

  fx.speaking = () => true;
  t = 0;
  const r4 = await runPlay(planPlay(ev(), f({ speaking: true })), fx);
  assert.deepEqual(r4, { played: [], stopped: "speaking" });
}
console.log("playsounds ok");

// play_sound (L-299, Dec 16): an agent's own event sound, message_sent and its three candidates,
// no label; also refused when his app sounds are off (a plain play_sounds is not).
{
  const names = soundNames();
  for (const n of ["message_sent", "message_sent_a", "message_sent_b", "message_sent_c", "message_sent_d", "message_sent_e", "message_sent_f", "message_sent_g"]) {
    assert.ok(names.includes(n), n);
    const r = renderFor(n);
    assert.ok(r && r.samples.length > 0, n);
    let pk = 0;
    for (const x of r.samples) pk = Math.max(pk, Math.abs(x));
    assert.ok(pk > 0.01 && pk < 1, n);
  }
  const cue = { id: "c1", device: "phone1", at: 1000, cue: true, items: [{ sound: "message_sent", label: "" }] };
  assert.equal(planPlay(cue, f()).act, "play");
  assert.deepEqual(planPlay(cue, f({ cuesOff: true })), { act: "refuse", why: "cues_off" });
  assert.equal(planPlay({ ...cue, cue: undefined }, f({ cuesOff: true })).act, "play");
  assert.equal(planPlay(cue, f({ muted: true })).why, "muted");
  assert.equal(planPlay(cue, f({ hidden: true })).why, "away");
}
