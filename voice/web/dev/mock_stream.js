// DEV ONLY. Loaded by app.js only when the page URL has ?mock=1.
// Fakes the bridge WS /api/sessions/{id}/stream with the same event shapes (Contract B).
// Interface matches BridgeStream in api.js: new MockStream(sessionId, onEvent, onStatus); close(); notifySend(text).
// Like the bridge, a turn runs on whether or not anyone watches: it goes on after its stream
// closes, a new stream for the session gets what it says from then on, and opens with a
// "turn_open" snapshot (turn id, text so far, tools) while a turn is in progress.

const REPLIES = [
  "Two plus two is four. That is the whole answer, with no tricks involved.",
  "Sure, I can help with that. Let me check the project files first. Okay, everything looks fine from here.",
  "Here is a longer reply to test streaming. Each sentence should start speaking before the next one is fully written. This is the third sentence. And this is the last one.",
];

// Sixty sentences, enough to push the spoken phrase below the fold of a phone-sized transcript.
const LONG_REPLY = Array.from({ length: 60 }, (_, i) =>
  `Sentence number ${i + 1} says something long enough to take up a line or two on a small screen.`).join(" ");

// "long story": a multi-paragraph reply with markdown (a heading, a list, bold, a code block),
// so the end of the turn re-renders it with a different layout while it is being spoken, and
// one sentence is spoken in words the page does not show (the bridge says a code block as "A
// python code block, N lines, is in the message.": no highlight while it plays). For
// followsmooth.check.mjs.
const STORY = Array.from({ length: 8 }, (_, p) => {
  const lines = Array.from({ length: 4 }, (_, i) =>
    `Paragraph ${p + 1} line ${i + 1} is **long enough** to wrap across two lines on a phone screen.`).join(" ");
  if (p === 1) return `${lines}\n\n\`\`\`python\nfor i in range(3):\n    print(i)\n    print(i * 2)\n\`\`\``;
  if (p === 2) return `## Part three\n\n${lines}`;
  if (p === 5) return `${lines}\n\n- First point of the list here.\n- Second point of the list here.\n- Third point of the list here.`;
  return lines;
}).join("\n\n");

const LIVE = new Map(); // session id -> the open stream (the bridge's subscribers)
const OPEN = new Map(); // session id -> {turn_id, text, tools}: the turn in progress
let n = 0;

function emit(sid, ev) {
  const t = OPEN.get(sid);
  if (ev.type === "turn_start") OPEN.set(sid, { turn_id: ev.turn_id, text: "", tools: [] });
  else if (t && ev.turn_id === t.turn_id) {
    if (ev.type === "delta") t.text += ev.text;
    if (ev.type === "tool") t.tools.push(ev.name);
    if (ev.type === "turn_end") OPEN.delete(sid);
  }
  const s = LIVE.get(sid);
  if (s && !s.closed) s.onEvent(ev);
}

/** One event on a session's open stream, as the bridge would send it (headless checks: playsounds.check.mjs). */
export const mockEmit = (sid, ev) => emit(sid, ev);

export class MockStream {
  constructor(sessionId, onEvent, onStatus = () => {}) {
    this.sessionId = sessionId;
    this.onEvent = onEvent;
    this.closed = false;
    LIVE.set(sessionId, this);
    setTimeout(() => {
      if (this.closed) return;
      onStatus("open");
      const t = OPEN.get(sessionId);
      if (t) onEvent({ type: "turn_open", turn_id: t.turn_id, text: t.text, tools: [...t.tools] });
    }, 50);
  }

  notifySend(text, turnId = null) {
    const sid = this.sessionId;
    const at = (ms, ev) => setTimeout(() => emit(sid, ev), ms);
    const turn_id = turnId || `mock-${Date.now()}`; // delivery mode: the bridge's turn id for the delivered message
    if (/^meanwhile/i.test(text)) return; // sent while a turn runs: that turn takes it in (no reply of its own here)
    // A scripted agent (agentround.check.mjs): window.__mockReplies = [{match, text, delayMs, declared}]:
    // a message containing match is answered with text after delayMs (an agent that answers late).
    const sc = (globalThis.__mockReplies || []).find((r) => String(text).includes(r.match));
    if (sc) {
      const parts = String(sc.text).match(/[^.?!]+[.?!]+/g) || [String(sc.text)];
      const dec = sc.declared ? { declared: sc.declared } : {};
      let t = sc.delayMs || 400;
      at(t, { type: "turn_start", turn_id });
      parts.forEach((p, i) => {
        t += 60;
        at(t, { type: "delta", turn_id, text: p });
        at(t, { type: "sentence", turn_id, index: i, text: p.trim(), ...dec });
      });
      at(t + 100, { type: "turn_end", turn_id, text: String(sc.text), ...dec });
      return;
    }
    // [the owner's words, omitted]: the agent writes, sends a picture with a caption (bridge relay.py
    // "sent_files", spoken as a sentence), sends a PDF, then writes on.
    if (/send me the mockup/i.test(text)) {
      const base = `api/sessions/${sid}/images/`;
      const img = (token, name) => ({ token, name, path: `/Users/me/.agentoperator/for-owner/Bot/drafts/${name}`, thumb: `${base}${token}?v=thumb`, full: `${base}${token}?v=full` });
      let t = 300;
      at(t, { type: "turn_start", turn_id });
      at((t += 60), { type: "delta", turn_id, text: "Here is the mockup." });
      at(t, { type: "sentence", turn_id, index: 0, text: "Here is the mockup." });
      at((t += 200), { type: "sent_files", turn_id, call: "toolu_mock1", via: "send", caption: "Layout A, trimmed to fit.", images: [img("tok-sent-0001-ffffffff", "mockup.png")], files: [] });
      at(t, { type: "sentence", turn_id, index: 1, text: "Layout A, trimmed to fit." });
      at((t += 200), { type: "sent_files", turn_id, call: "toolu_mock2", via: "publish", images: [], files: [{ token: "tok-file-0001-ffffffff", name: "spec.pdf", path: "/Users/me/code/project/spec.pdf", url: `${base}tok-file-0001-ffffffff?v=file` }] });
      at((t += 200), { type: "delta", turn_id, text: "\n\n" });
      at(t, { type: "delta", turn_id, text: "A is my pick." });
      at(t, { type: "sentence", turn_id, index: 2, text: "A is my pick." });
      at(t + 150, { type: "turn_end", turn_id, text: "Here is the mockup.\n\nA is my pick." });
      return;
    }
    const reply = /two plus two/i.test(text) ? REPLIES[0]
      : /long reply/i.test(text) ? LONG_REPLY
      : /long story/i.test(text) ? STORY
      : /slow reply/i.test(text) ? REPLIES[1] : REPLIES[1 + (n++ % 2)];
    // "slow reply": time to switch away and back mid-turn; "quick": a long reply lands at once;
    // "brisk": written faster than it is spoken, as a real agent does
    const step = /slow reply/i.test(text) ? 400 : /quick/i.test(text) ? 8 : /brisk/i.test(text) ? 25 : 70;
    const words = reply.split(/(\s+)/);
    let t = 400; // "thinking"
    at(t, { type: "turn_start", turn_id });
    let sentence = "";
    let index = 0;
    let full = "";
    let code = null; // inside a fenced code block: its lines, said as one summary sentence (bridge chunker.py)
    words.forEach((w, i) => {
      t += step;
      at(t, { type: "delta", turn_id, text: w });
      full += w;
      if (code === null && w.startsWith("```")) code = { lang: w.slice(3) || "code", text: "" };
      if (code !== null) {
        code.text += w;
        if (w === "```" && code.text.length > 3) {
          const n = code.text.split("\n").length - 2;
          at(t, { type: "sentence", turn_id, index: index++, text: `A ${code.lang} code block, ${n} lines, is in the message.` });
          code = null;
          sentence = "";
        }
        return;
      }
      sentence += w;
      const ended = /[.!?]$/.test(w) || i === words.length - 1;
      if (ended && sentence.trim()) {
        const s = sentence.trim();
        const idx = index++;
        at(t, { type: "sentence", turn_id, index: idx, text: s });
        sentence = "";
        if (idx === 0 && /project files/.test(reply)) {
          at(t + 10, { type: "tool", turn_id, name: "Read" });
          t += 600;
        }
      }
    });
    at(t + 100, { type: "turn_end", turn_id, text: full });
    // [the owner's words, omitted]: the bridge follows the turn with the images it made (images.py)
    if (/show me the frames/i.test(text)) {
      const base = `api/sessions/${sid}/images/`;
      const images = Array.from({ length: 14 }, (_, i) => {
        const token = `tok-many-${String(i).padStart(4, "0")}-dddddddd`;
        const name = `frame-${String(i).padStart(4, "0")}.png`;
        return { token, name, path: `/Users/me/code/project/out/${name}`, thumb: `${base}${token}?v=thumb`, full: `${base}${token}?v=full` };
      });
      at(t + 250, { type: "images", turn_id, images });
    }
  }

  close() {
    this.closed = true;
    if (LIVE.get(this.sessionId) === this) LIVE.delete(this.sessionId);
  }
}
