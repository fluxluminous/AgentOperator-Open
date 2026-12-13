// Headless check: files an agent sent on purpose (Claude Code's SendUserFile, the fleet's
// publish_file; bridge images.py sent_group) show where they were sent: in history at the top
// or end of their reply, alone when the turn wrote nothing, and live in the order the turn
// sent them (the words after a picture go on below it). The caption is shown under the
// picture, a tap opens the viewer, a file that is not an image is a chip that opens it. The
// caption is spoken, a path never. Phone (393x852). Mock mode, muted.
// Casey (2026-12-07): [the owner's words, omitted]
// 
//   node web/tests/sentfiles.check.mjs   (SHOT_DIR=/dir saves sentfiles-phone.png)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const profile = mkdtempSync(join(tmpdir(), "sentcheck-"));
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", "--mute-audio", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--autoplay-policy=no-user-gesture-required", "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => {
  mock.kill();
  chrome.kill();
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
};
process.on("exit", cleanup);

async function connect() {
  for (let i = 0; i < 50; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${DBG}/json`)).json();
      const pg = list.find((t) => t.type === "page");
      if (pg) return pg.webSocketDebuggerUrl;
    } catch {}
    await sleep(200);
  }
  throw new Error("no chrome");
}
const ws = new WebSocket(await connect());
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) pending.get(d.id)(d);
};
const cdp = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
};
async function until(expr, ms = 8000) {
  for (let t = 0; t < ms; t += 100) {
    try { if (await ev(expr)) return true; } catch {}
    await sleep(100);
  }
  return false;
}
const touch = (type, points) => cdp("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], i) => ({ x, y, id: i })) });
async function drag(from, to, steps = 8) {
  await touch("touchStart", [from]);
  for (let i = 1; i <= steps; i++) {
    await touch("touchMove", [[from[0] + ((to[0] - from[0]) * i) / steps, from[1] + ((to[1] - from[1]) * i) / steps]]);
    await sleep(16);
  }
  await touch("touchEnd", []);
}

await cdp("Page.enable");
const SID = "11111111-aaaa-4bbb-8ccc-000000000001";
const W = 393, H = 852;
const post = (path, data) => fetch(`http://127.0.0.1:${PORT}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
const base = `api/sessions/${SID}/images/`;
const img = (token, name) => ({ token, name, path: `/Users/me/.agentoperator/for-owner/Bot/drafts/${name}`, thumb: `${base}${token}?v=thumb`, full: `${base}${token}?v=full` });
await post("/mock/transcript-add", { sid: SID, items: [
  { role: "user", text: "show me the layouts", ts: "2026-11-08T08:05:00Z" },
  { role: "assistant", text: "Sent. Layout A is my pick.", ts: "2026-11-08T08:05:09Z",
    sent: [{ call: "toolu_h1", via: "send", at: "top", caption: "Lightning round counts: the layouts.", images: [img("tok-sent-0001-ffffffff", "layouts.png")], files: [] }] },
  { role: "user", text: "and the other one", ts: "2026-11-08T08:06:00Z" },
  { role: "assistant", text: "", ts: "2026-11-08T08:06:05Z",
    sent: [{ call: "toolu_h2", via: "publish", at: "top", images: [img("tok-sent-0002-ffffffff", "tall.png")],
      files: [{ token: "tok-file-0001-ffffffff", name: "spec.pdf", path: "/Users/me/code/project/spec.pdf", url: `${base}tok-file-0001-ffffffff?v=file` }] }] },
] });

await cdp("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
await until("Boolean(window.__fv && __fv.state.sessions.length)");
await ev(`(__fv.selectSession(${JSON.stringify(SID)}), true)`);
const ok = await until(`document.querySelectorAll('#transcript .agent-sent').length >= 2`);
check("history: the sent strips are drawn", ok);
await until(`[...document.querySelectorAll('#transcript .agent-sent .aimg')].every((t) => t.classList.contains('loaded'))`);

const hist = await ev(`(() => { const s = [...document.querySelectorAll('#transcript .agent-sent')];
  const b0 = s[0].closest('.msg'), b1 = s[1].closest('.msg');
  const kids0 = [...b0.children].map((c) => c.className.split(' ')[0]);
  return { at0: s[0].dataset.at, b0text: b0.dataset.text || '', strip0First: kids0.indexOf('att-strip') < kids0.findIndex((k) => /md-body|mtext/.test(k)) || !kids0.some((k) => /md-body|mtext/.test(k)),
    textAfter: (() => { const t = [...b0.childNodes]; const i = t.indexOf(s[0]); return t.slice(i + 1).map((n) => n.textContent).join('').includes('Layout A is my pick'); })(),
    caption0: s[0].querySelector('.aimg-caption')?.textContent, capSel: getComputedStyle(s[0].querySelector('.aimg-caption')).userSelect,
    capLast: s[0].lastElementChild.classList.contains('aimg-caption'), size0: Math.round(s[0].querySelector('.aimg').getBoundingClientRect().width),
    alone: b1.classList.contains('assistant') && !(b1.dataset.text || '').trim(), chip: s[1].querySelector('a.att-chip')?.getAttribute('href'),
    chipText: s[1].querySelector('a.att-chip')?.textContent, n1: s[1].querySelectorAll('.aimg').length,
    spokenText: (b0.dataset.text || '') }; })()`);
check("history: a picture sent before the words sits at the top, words under it", hist.at0 === "top" && hist.textAfter, JSON.stringify(hist));
check("history: the caption is under the picture, selectable", hist.caption0 === "Lightning round counts: the layouts." && hist.capLast && hist.capSel !== "none", JSON.stringify(hist));
check("history: same 96 px boxes as other images", hist.size0 === 96, JSON.stringify(hist));
check("history: the caption is not the reply's text (never read twice)", !/Lightning round counts/.test(hist.spokenText), hist.spokenText);
check("history: a turn that only sent a picture still shows it", hist.alone && hist.n1 === 1, JSON.stringify(hist));
check("history: a file that is not an image is a chip that opens it", hist.chipText === "spec.pdf" && /\?v=file$/.test(hist.chip || ""), JSON.stringify(hist));
const pdf = await fetch(`http://127.0.0.1:${PORT}/${hist.chip}`);
check("the chip's link serves the file", pdf.status === 200 && /pdf/.test(pdf.headers.get("content-type") || ""));

await ev(`(document.querySelector('#transcript .agent-sent .aimg-open').click(), true)`);
await until(`(() => { const im = document.querySelector('.img-viewer .iv-img'); return im && im.complete && im.naturalWidth > 0; })()`);
const v = await ev(`(() => { const v = document.querySelector('.img-viewer'); return v && { name: v.querySelector('.iv-name').textContent, nat: v.querySelector('.iv-img').naturalWidth }; })()`);
check("a tap opens the full-screen viewer on the full picture", v?.name === "layouts.png" && v.nat === 1000, JSON.stringify(v));
await ev(`(document.querySelector('.img-viewer .iv-close').click(), true)`);
check("the viewer closes", await until(`!document.querySelector('.img-viewer')`, 2000));
if (process.env.SHOT_DIR) {
  const shot = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(process.env.SHOT_DIR, "sentfiles-history-phone.png"), Buffer.from(shot.result.data, "base64"));
}

// live: words, a picture with a caption, a PDF, more words
const tts0 = (await (await fetch(`http://127.0.0.1:${PORT}/mock/tts-log`)).json()).length;
await ev(`(() => { const i = document.getElementById('typeInput'); i.value = 'send me the mockup'; document.getElementById('typeForm').requestSubmit(); return true; })()`);
const done = await until(`(() => { const m = [...document.querySelectorAll('#transcript .msg.assistant')].pop(); return m && !m.classList.contains('live') && /A is my pick/.test(m.dataset.text || ''); })()`, 20000);
check("live: the turn ends", done);
await sleep(300);
const live = await ev(`(() => { const ms = [...document.querySelectorAll('#transcript .msg.assistant')].slice(-3);
  const strips = (b) => [...b.querySelectorAll(':scope > .agent-sent')];
  const after = (b, s) => { const t = [...b.childNodes]; return t.slice(t.indexOf(s) + 1).filter((n) => !n.classList?.contains('agent-sent')).map((n) => n.classList?.contains('ts') ? '' : n.textContent).join('').trim(); };
  const [b1, b2] = ms.slice(-2);
  return { texts: ms.map((b) => b.dataset.text), turns: new Set(ms.slice(-2).map((b) => b.dataset.turnId)).size,
    b1strips: strips(b1).length, b2at: strips(b2).map((s) => s.dataset.at), b2cap: strips(b2)[0]?.querySelector('.aimg-caption')?.textContent,
    b2img: strips(b2)[0]?.querySelector('img')?.alt, b2chip: strips(b2)[1]?.querySelector('.att-chip')?.textContent,
    b2after: after(b2, strips(b2)[1] || b2), b2first: [...b2.children].filter((c) => !/who|src-tag|replay-rail/.test(c.className))[0]?.className }; })()`);
check("live: the words before the picture stay in their bubble", live.texts[1] === "Here is the mockup." && live.b1strips === 0, JSON.stringify(live));
check("live: the picture, its caption, then the PDF, then the words after them, in one turn", live.turns === 1
  && live.texts[2] === "A is my pick." && live.b2img === "mockup.png" && live.b2cap === "Layout A, trimmed to fit."
  && live.b2chip === "spec.pdf" && live.b2after === "A is my pick." && /agent-sent/.test(live.b2first || ""), JSON.stringify(live));
const spoken = (await (await fetch(`http://127.0.0.1:${PORT}/mock/tts-log`)).json()).slice(tts0).map((x) => x.text).join(" ");
check("live: the caption is spoken, never a path or file name", /Layout A, trimmed to fit/.test(spoken) && !/\.png|\.pdf|\/Users/.test(spoken), spoken.slice(0, 300));
if (process.env.SHOT_DIR) {
  const shot = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(process.env.SHOT_DIR, "sentfiles-live-phone.png"), Buffer.from(shot.result.data, "base64"));
}
check("no app error", !/went wrong/.test(await ev(`document.getElementById('toasts').textContent`)));

console.log(fails ? `${fails} FAILED` : "all ok");
cleanup();
process.exit(fails ? 1 : 0);
