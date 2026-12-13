// A press that says nothing gives the paused reply back (talkpause.js; Casey, 2026-11-18: [the owner's words, omitted]
// ), also under the Dec 6 rule that nothing
// from before his latest message plays by itself (beforesend.js, 311e1a24).
// Found by the Dec 7 regression audit: emptypress.check.mjs part 1 failed on main. The recording's
// "transcribing" bubble (paintOnePendingVoice) went through addMessage("user"), which set the
// caught-up marker at the press; the transcription came back empty, nothing was sent, but the
// marker stayed, so the resumed sentences were refused as "from before his message"
// (autoplay-before-send-blocked, path live, at queue). A pending bubble no longer marks; the
// words, once sent, are marked by voiceBubble (addMessage without pending) at the time he began.
// The behaviour itself: node web/tests/emptypress.check.mjs (part 1).
//   node --test web/tests/emptyresume_1207.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const body = (name, next) => src.slice(src.indexOf(`function ${name}(`), src.indexOf(next, src.indexOf(`function ${name}(`) + 1));

test("the transcribing bubble does not set the caught-up marker", () => {
  const paint = body("paintOnePendingVoice", "\nfunction ");
  assert.match(paint, /addMessage\("user", pv\.words \|\| "\.\.\.", pv\.created, null, \{ source: [^}]*, pending: true \}\)/);
  const add = body("addMessage", "\nfunction ");
  assert.match(add, /pending = false \} = \{\}\) \{/, "addMessage takes pending");
  assert.match(add, /if \(role === "user" && !pending\) noteSent\(state\.activeId, when\)/, "only a real message marks");
});

test("a sent recording is still marked, at the time he began it", () => {
  const vb = body("voiceBubble", "\nfunction ");
  assert.match(vb, /const el = addMessage\("user", text, pv\?\.created \?\? null, atts, \{ source \}\)/, "no pending flag: it marks");
});
