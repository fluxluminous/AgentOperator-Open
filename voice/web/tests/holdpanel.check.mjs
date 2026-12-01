// Headless check: the Holding panel never draws a narrow strip (seen in a
// screenshot: while a Bluetooth button held, a tall narrow column with the panel's fill and red
// border stuck up from the panel's left edge over the play bar and the status labels, and the
// panel's top border was missing). Cause: the dictation card (dictcard.js) took its width from the
// talk button when the hold began; with the keyboard up the button's row is hidden (kb-open), so
// it measured 0 px and the card stayed 36 px wide (its padding) after the keyboard went down.
// On the real app.js in mock mode, iPhone 16 Pro Max size (440 x 956), touch:
//  - a button's hold begun while the keyboard is up, no words: no card while the row is hidden;
//    once the keyboard goes down, the card spans the button exactly (no strip, closed outline)
//  - the same with no keyboard (the approved look: the "Listening..." card over the button)
//  - words arrive, are cleared, very short words: the card always spans the button
//  - the width changes during a hold (rotation, narrow screen): the card follows
//  - the hold ends: card gone, the button's own top border back
// Saves before/after screenshots when HOLDPANEL_SHOTS names a folder.
//   node web/tests/holdpanel.check.mjs            (needs Chrome and node 22)
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SHOTS = process.env.HOLDPANEL_SHOTS || "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const W = 440, H = 956;
const PORT = await freePort();
const DBG = await freePort();
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "hp-"))}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required",
  `--window-size=${W},${H}`, "--no-first-run", "about:blank"], { stdio: "ignore" });
process.on("exit", () => { try { mock.kill(); } catch {} try { chrome.kill(); } catch {} });

let url = null;
for (let i = 0; i < 60 && !url; i++) {
  try { url = (await (await fetch(`http://127.0.0.1:${DBG}/json`)).json()).find((t) => t.type === "page")?.webSocketDebuggerUrl; } catch {}
  if (!url) await sleep(200);
}
const ws = new WebSocket(url);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
const errors = [];
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) pending.get(d.id)(d);
  if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails?.exception?.description || d.params.exceptionDetails?.text);
};
const cdp = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300));
  return r.result?.result?.value;
};
const waitFor = async (expr, ms = 15000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await ev(expr).catch(() => false)) return true;
  return false;
};
const shot = async (name) => {
  if (!SHOTS) return;
  const r = await cdp("Page.captureScreenshot", { format: "png" });
  if (r.result?.data) writeFileSync(join(SHOTS, name), Buffer.from(r.result.data, "base64"));
};
const metrics = (w, h) => cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 3, mobile: true });

await cdp("Page.enable");
await cdp("Runtime.enable");
await metrics(W, H);
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `try { localStorage.setItem("fleetvoice.micGranted", "true"); } catch {}` });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
await waitFor("!!window.__fv", 15000);
await ev(`(()=>{const b=[...document.querySelectorAll('#sessionList button.session')].find(b=>b.getAttribute('aria-disabled')==='false'); b && b.click(); return !!b})()`);
await sleep(1500);
await ev("(__fv.voiceOn('test'), true)");
await waitFor("__fv.state.micOn", 10000);
await ev("(__fv.stopPlayback?.(), true)");
await sleep(1200);
await ev(`(()=>{ const t=document.getElementById('dictInButtonToggle'); if (!t.checked) t.click(); return true })()`);

const geo = () => ev(`(() => {
  const c = document.getElementById("micCard"), m = document.getElementById("micBtn");
  const cr = c.getBoundingClientRect(), mr = m.getBoundingClientRect(), ms = getComputedStyle(m);
  return { show: c.classList.contains("show") && getComputedStyle(c).visibility === "visible", carded: m.dataset.carded,
    micTopBorder: parseFloat(ms.borderTopWidth), text: c.textContent,
    card: { top: cr.top, bottom: cr.bottom, left: cr.left, right: cr.right, width: cr.width, height: cr.height },
    mic: { top: mr.top, bottom: mr.bottom, left: mr.left, right: mr.right, width: mr.width } };
})()`);
// The card is one frame with the button: it sits on the button's top edge and spans it exactly.
const spans = (g) => g.show && g.carded === "true" && Math.abs(g.card.left - g.mic.left) <= 1 && Math.abs(g.card.width - g.mic.width) <= 1 && Math.abs(g.card.bottom - g.mic.top) <= 1;
// The approved empty look: one line of "Listening..." (padding plus about one line), never a column.
const oneLine = (g) => g.card.height < 60;
const holdLive = () => ev("Boolean(__fv.state.hold && !__fv.state.hold.released)");
const kb = (on) => ev(`(document.documentElement.classList.toggle("kb-open", ${on}), true)`);
const begin = async () => {
  await ev("(__fv.buttonTalkBegin(), true)");
  await waitFor("__fv.state.hold?.confirmed", 3000);
  await sleep(300);
};
const end = async () => {
  await ev("(__fv.buttonTalkEnd('drop'), true)");
  await waitFor("!__fv.state.hold || __fv.state.hold.released", 3000);
  await sleep(600);
};
const words = (t) => ev(`__fv.livePartial(${JSON.stringify(t)})`);

// ---- the screenshot's state: a button's hold begun with the keyboard up, no words ----
await kb(true);
await begin();
let g = await geo();
check("keyboard up: the hold is live", await holdLive());
check("keyboard up (the button's row hidden): no card is drawn, the button is not carded", !g.show && g.carded !== "true", JSON.stringify(g));
await kb(false);
await sleep(300);
g = await geo();
await shot("holdpanel-after-kb.png");
check("keyboard down, no words: the card spans the button (no narrow strip)", spans(g), JSON.stringify(g));
check("keyboard down, no words: the card is the one-line Listening card, not a tall column", oneLine(g) && /Listening/.test(g.text), JSON.stringify(g));
check("keyboard down, no words: the card is not narrower than the button", g.card.width >= g.mic.width - 1, JSON.stringify(g));
await end();
g = await geo();
check("hold ended: card gone, the button's top border back", !g.show && g.carded !== "true" && g.micTopBorder > 0, JSON.stringify(g));

// ---- the same with no keyboard (the approved look) ----
await begin();
g = await geo();
await shot("holdpanel-nokb.png");
check("no keyboard, no words: the Listening card spans the button", spans(g) && oneLine(g) && /Listening/.test(g.text), JSON.stringify(g));
const normalTop = g.card.top;

// ---- words arrive, are cleared, very short ----
const LONG = "Okay so here is the plan for today. First check the bake list and tell me which trays came up short. " +
  "Then look at the oven schedule for the second batch, the one that kept running late last week.";
if (await ev("Boolean(__fv.state.partial)")) {
  await words(LONG);
  await sleep(200);
  g = await geo();
  check("words: the card grows tall over the button and spans it (approved)", spans(g) && g.card.height > 80, JSON.stringify(g));
  await words("");
  await sleep(200);
  g = await geo();
  check("words cleared: back to the one-line Listening card, spanning the button", spans(g) && oneLine(g) && /Listening/.test(g.text) && Math.abs(g.card.top - normalTop) <= 1, JSON.stringify(g));
  await words("Hi");
  await sleep(200);
  g = await geo();
  check("very short words: a one-line card spanning the button", spans(g) && oneLine(g), JSON.stringify(g));
} else {
  check("a live partial to put words in (mock)", false, "no state.partial during the hold");
}

// ---- the width changes during the hold: the card follows ----
await metrics(320, 700);
await sleep(400);
g = await geo();
check("narrow screen during the hold: the card follows the button's width", spans(g), JSON.stringify(g));
await metrics(W, H);
await sleep(400);
g = await geo();
check("back to full width: the card spans the button again", spans(g), JSON.stringify(g));
await end();
g = await geo();
check("hold ended: card gone", !g.show && g.carded !== "true", JSON.stringify(g));

check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
