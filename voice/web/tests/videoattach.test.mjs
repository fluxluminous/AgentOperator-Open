// Run: node voice/web/tests/videoattach.test.mjs
// Videos from the photo library (Casey, 2026-12-07): the Photo Library picker offers videos, and
// the bridge's frames note after the attach line is bookkeeping, never shown in his bubble.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { splitAttachments } from "../attach.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const input = (id) => html.match(new RegExp(`<input id="${id}"[^>]*>`))?.[0] || "";

test("Photo Library offers photos and videos; Camera stays photos only", () => {
  assert.match(input("pickLibrary"), /accept="image\/\*,video\/\*"/);
  assert.match(input("pickLibrary"), /\bmultiple\b/);
  assert.match(input("pickCamera"), /accept="image\/\*"/);
  assert.doesNotMatch(input("pickFiles"), /accept=/); // Files takes anything, as before
});
test("the attach menu wording is unchanged", () => {
  assert.match(html, /data-pick="library">Photo Library</);
  assert.match(html, /aria-label="Attach a photo or file"/);
});

const V = "/u/uploads/s/2026-12-07/ab12.mov";
const attach = `(Casey attached 1 file; read with the Read tool: ${V})`;
const note = `(Video ${V}: 3 s, has sound, not transcribed. 3 frames as JPEG in /u/uploads/s/2026-12-07/ab12.frames/, frame-001.jpg to frame-003.jpg, one every 1 s from 0 s; read them one by one with the Read tool.)`;

test("a video message shows his words and the video, not the frames note", () => {
  assert.deepEqual(splitAttachments(`what happens here?\n${attach}\n${note}`), { text: "what happens here?", paths: [V] });
});
test("two videos and a photo: both notes hidden, three paths", () => {
  const P = "/u/uploads/s/2026-12-07/cd34.jpg";
  const W = "/u/uploads/s/2026-12-07/ef56.mp4";
  const fail = `(Video ${W}: No frames could be made: ffmpeg is not installed on this Mac. The video file is kept.)`;
  const t = `look\n(Casey attached 3 files; read with the Read tool: ${V} ${P} ${W})\n${note}\n${fail}`;
  assert.deepEqual(splitAttachments(t), { text: "look", paths: [V, P, W] });
});
test("the attachment line under any configured name, or the neutral one", () => {
  assert.deepEqual(splitAttachments(`hi\n(the owner attached 1 file; read with the Read tool: ${V})`), { text: "hi", paths: [V] });
  assert.deepEqual(splitAttachments(`hi\n(Ana Lee attached 1 file; read with the Read tool: ${V})`), { text: "hi", paths: [V] });
  assert.deepEqual(splitAttachments(`hi (not a line) attached 1 file`), { text: "hi (not a line) attached 1 file", paths: [] });
});
test("a video alone (no words)", () => {
  assert.deepEqual(splitAttachments(`${attach}\n${note}`), { text: "", paths: [V] });
});
test("photos only: unchanged", () => {
  assert.deepEqual(splitAttachments("hi\n(Casey attached 1 file; read with the Read tool: /a/b.png)"), { text: "hi", paths: ["/a/b.png"] });
  assert.deepEqual(splitAttachments("no attachments here"), { text: "no attachments here", paths: [] });
});
test("his own words that start with (Video are not eaten without an attach line", () => {
  const t = "(Video /x: this is my text)";
  assert.deepEqual(splitAttachments(t), { text: t, paths: [] });
});

console.log(`\n${passed} passed`);
