// Headless check: the feedback note (feedback.js, Dec 7, 2026), on a phone-sized page (390 x 844,
// dark) with real touch input from the debugger, then the mouse. The real app.js in mock mode:
//  1. setting empty: a hold on the agent's name opens nothing; a tap does nothing new
//  2. setting set: a tap opens nothing; a touch hold opens the box under the header, no text selected
//  3. dictation (a talk's words) lands in the box; nothing is sent to the session
//  4. a pasted screenshot and a picked photo show as thumbnails in the box; one can be removed
//  5. FB_SHOT=/path.png saves the box with words and a screenshot (the picture shown to Casey);
//     FB_SHOT_EMPTY=/path.png the box as it opens
//  6. Send: one POST /api/feedback with his words, the session, the items, the log, the picture's
//     path; the box closes, he stays on the same session
//  7. Cancel closes it at one press and sends nothing; a right-click with the mouse opens it, Escape closes
//  8. The automatic screenshot (fbsnap.js, Dec 12): a thumbnail with an x as the box opens, drawn;
//     sent as a copy of the page (no box, no typed text, a policy that loads nothing); the x
//     removes it and that note goes without it; no makers' switch on an install without one
//  9. A press and hold of the talk button with the box open (Dec 13): its words in the box, nothing
//     to the agent; the keyboard up keeps the button below the box; Cancel during the hold sends
//     nothing; with the box closed a hold sends as before
// Muted, one headless browser, its profile folder deleted at the end.
//   node web/tests/feedback.check.mjs     (needs Chrome and node 22)
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const PROFILE = mkdtempSync(join(tmpdir(), "feedback-"));
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${PROFILE}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => { mock.kill(); chrome.kill(); try { rmSync(PROFILE, { recursive: true, force: true }); } catch {} };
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
const errors = [];
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) pending.get(d.id)(d);
  if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails?.exception?.description || d.params.exceptionDetails?.text);
};
const cdp = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
  return r.result?.result?.value;
};
const waitFor = async (expr, ms = 8000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await ev(expr)) return true;
  return false;
};
const getJson = async (p) => (await fetch(`${BASE}${p}`)).json();
const setSetting = (v) => fetch(`${BASE}/api/settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ scope: "global", values: { feedbackSession: v }, by: "check" }) });
const namePoint = () => ev(`(() => { const r = document.getElementById('activeName').getBoundingClientRect(); return { x: r.left + 20, y: r.top + r.height / 2 }; })()`);
const touchHold = async (ms) => {
  const p = await namePoint();
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] });
  await sleep(ms);
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(150);
};
const boxOpen = () => ev(`Boolean(document.getElementById('feedbackBox'))`);

async function open() {
  await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
  await waitFor(`Boolean(window.__fv && __fv.state.sessions.length > 1)`, 15000);
  await sleep(800);
}

// The recipient: a session named as on Casey's install (the setting names it; nothing in code does).
const DEV = "99999999-aaaa-4bbb-8ccc-000000000009";
await fetch(`${BASE}/mock/session`, { method: "POST", body: JSON.stringify({ session_id: DEV, name: "OperatorLab", cwd: "/Users/x/code/AgentOperator", machine: "redmac", attachable: true, mode: "relay" }) });
await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await open();
const A = await ev("__fv.state.sessions.find((s) => s.name === 'FitBot').session_id");
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(400);
const nameA = await ev(`__fv.state.sessions.find((s) => s.session_id === ${JSON.stringify(A)}).name`);

// 1. Setting empty: nothing opens
await touchHold(900);
check("1: setting empty: a hold opens nothing", !(await boxOpen()));

// 2. Set: tap nothing, hold opens
await setSetting("OperatorLab");
await open();
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(400);
check("2: the setting reached the page", await waitFor(`localStorage.getItem('fleetvoice.feedbackSession') !== null`, 5000), await ev(`localStorage.getItem('fleetvoice.feedbackSession')`));
await touchHold(120);
check("2: a tap opens nothing", !(await boxOpen()));
await touchHold(900);
check("2: a touch hold opens the box", await waitFor(`Boolean(document.getElementById('feedbackBox'))`, 2000));
check("2: titled with the recipient", (await ev(`document.querySelector('#feedbackBox h2').textContent`)) === "Feedback to OperatorLab", await ev(`document.querySelector('#feedbackBox h2')?.textContent`));
check("2: no text selected by the hold", (await ev(`String(getSelection())`)) === "", await ev(`String(getSelection())`));
const lay = await ev(`(() => { const h = document.querySelector('.topbar').getBoundingClientRect(), b = document.getElementById('feedbackBox').getBoundingClientRect(), m = document.getElementById('micBtn').getBoundingClientRect();
  return { top: Math.round(b.top), head: Math.round(h.bottom), bottom: Math.round(b.bottom), mic: Math.round(m.top), w: Math.round(b.width) }; })()`);
check("2: under the header, the talk button still free below it", Math.abs(lay.top - lay.head) <= 1 && lay.bottom <= lay.mic && lay.w <= 390, JSON.stringify(lay));
check("2: same session", (await ev(`__fv.state.activeId`)) === A);
check("8: the automatic screenshot shows as a thumbnail with an x (the saved page itself, in a frame that runs nothing)", await waitFor(`(() => { const f = document.querySelector('#feedbackShot .fb-shot iframe.fb-shot-frame'); return Boolean(f && f.getAttribute('sandbox') === '' && /Feedback screenshot/.test(f.getAttribute('srcdoc') || '') && /class="topbar/.test(f.getAttribute('srcdoc') || '') && Math.abs(f.getBoundingClientRect().width - 64) < 2 && document.getElementById('feedbackShotRemove')); })()`, 3000),
  await ev(`document.getElementById('feedbackShot')?.outerHTML?.slice(0, 200) || 'none'`));
check("8: no makers' switch on this install", await ev(`!document.getElementById('feedbackMakers')`));
if (process.env.FB_SHOT_EMPTY) { // the box as it opens: its title, the placeholder, Cancel, + and Send
  const r = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(process.env.FB_SHOT_EMPTY, Buffer.from(r.result.data, "base64"));
}

// 3. Dictation lands in the box, nothing goes to the session
const sends0 = (await getJson("/mock/sends")).length;
await fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text: "The reply stopped halfway and never came back." }) });
await ev(`(() => { const pcm = new Float32Array(16000); for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin(i / 7) * 0.2;
  __fv.handleUtterance(pcm, { uid: 'fb-' + Date.now() }); return true; })()`);
check("3: his words land in the box", await waitFor(`document.getElementById('feedbackInput')?.value === "The reply stopped halfway and never came back."`, 6000), await ev(`document.getElementById('feedbackInput')?.value`));
await sleep(600);
check("3: nothing sent to the session", (await getJson("/mock/sends")).length === sends0);
check("3: Send is ready", await ev(`!document.getElementById('feedbackSend').disabled`));

// 3b. Hold to dictate: his words show live in the box, the final words replace them, a cancel
// puts the box back (feedback.js live; 2026-12-15).
{
  const before = await ev(`document.getElementById('feedbackInput').value`);
  await ev(`(__fv.fbBoxNow().live("and also"), true)`);
  check("3b: live words show in the box", (await ev(`document.getElementById('feedbackInput').value`)).endsWith("and also"), await ev(`document.getElementById('feedbackInput').value`));
  await ev(`(__fv.fbBoxNow().live("and also the sound"), true)`);
  await ev(`(__fv.fbBoxNow().land("And also the sound."), true)`);
  const v = await ev(`document.getElementById('feedbackInput').value`);
  check("3b: the final words replace the live ones, once", v.startsWith(before) && v.endsWith("And also the sound.") && !/and also the sound/.test(v), v);
  await ev(`(__fv.fbBoxNow().live("gone soon"), __fv.fbBoxNow().live(null), true)`);
  check("3b: a cancelled talk leaves the box as it was", (await ev(`document.getElementById('feedbackInput').value`)) === v);
  // Back to his words alone for the steps below.
  await ev(`(() => { const i = document.getElementById('feedbackInput'); i.value = ${JSON.stringify(before)}; i.dispatchEvent(new Event('input')); return true; })()`);
}

// 4. A pasted screenshot (the page itself, as a phone screenshot would be) and a picked photo
const shot = await cdp("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: 390, height: 844, scale: 0.5 } });
const b64 = shot.result.data;
await ev(`(() => { const bin = atob(${JSON.stringify(b64)}); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  const dt = new DataTransfer(); dt.items.add(new File([u], 'Screenshot.png', { type: 'image/png' }));
  const e = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }); document.getElementById('feedbackInput').dispatchEvent(e); return e.defaultPrevented; })()`);
check("4: a pasted screenshot shows in the box's tray", await waitFor(`document.querySelectorAll('#feedbackTray .att-item img').length === 1`, 4000));
check("4: not in the text field's tray", await ev(`document.getElementById('attachTray').hidden && !document.querySelector('#attachTray .att-item')`));
const tmp = mkdtempSync(join(tmpdir(), "feedback-pick-"));
const photo = join(tmp, "photo.png");
writeFileSync(photo, Buffer.from(b64, "base64"));
await ev(`(document.getElementById('feedbackAttach').click(), true)`);
check("4: + opens the app's own menu", await ev(`!document.getElementById('feedbackAttachMenu').hidden && [...document.querySelectorAll('#feedbackAttachMenu button')].map((b) => b.textContent).join() === 'Camera,Photo Library,Files'`));
await ev(`(document.getElementById('feedbackAttachMenu').hidden = true, true)`);
const doc = await cdp("DOM.getDocument", {});
const node = await cdp("DOM.querySelector", { nodeId: doc.result.root.nodeId, selector: "#pickLibrary" });
await cdp("DOM.setFileInputFiles", { nodeId: node.result.nodeId, files: [photo] });
check("4: a picked photo joins it", await waitFor(`document.querySelectorAll('#feedbackTray .att-item').length === 2`, 4000));
await waitFor(`[...document.querySelectorAll('#feedbackTray .att-item')].every((d) => d.dataset.status === 'done')`, 4000);
await ev(`(document.querySelectorAll('#feedbackTray .att-remove')[1].click(), true)`);
check("4: one removed before sending", await waitFor(`document.querySelectorAll('#feedbackTray .att-item').length === 1`, 2000));
const ups = await getJson("/mock/uploads");
const sidB = await ev(`__fv.state.sessions.find((s) => s.name === 'OperatorLab').session_id`);
check("4: uploaded under the recipient's session", ups.length === 2 && ups.every((u) => u.session_id === sidB), JSON.stringify(ups));
rmSync(tmp, { recursive: true, force: true });

// 5. The picture
if (process.env.FB_SHOT) {
  await ev(`(document.activeElement?.blur?.(), true)`);
  await sleep(300);
  const r = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(process.env.FB_SHOT, Buffer.from(r.result.data, "base64"));
}

// 6. Send
await ev(`(document.getElementById('feedbackSend').click(), true)`);
check("6: one note posted", await waitFor(`fetch('/mock/feedback').then((r) => r.json()).then((l) => l.length === 1)`, 5000));
const [note] = await getJson("/mock/feedback");
check("6: his words", note?.words === "The reply stopped halfway and never came back.", JSON.stringify(note?.words));
check("6: where he was", note?.session?.id === A && note.session.name === nameA && note.device?.id && note.build !== undefined, JSON.stringify(note?.session));
check("6: the recipient row", note?.to?.name === "OperatorLab" && note.to.session_id === sidB);
check("6: what the app showed", Array.isArray(note?.items) && note.items.length > 0 && note.clip?.state && note.round && "on" in note.round, JSON.stringify({ items: note?.items?.length, clip: note?.clip, round: note?.round }));
check("6: log lines from before he pressed", note?.log?.events?.length > 0 && note.log.events.every((e) => e.length <= 300) && !note.log.events.some((e) => e.includes("feedback-dictated")), JSON.stringify(note?.log?.events?.slice(-3)));
check("6: the screenshot's stored path", note?.attachments?.length === 1 && /\/uploads\//.test(note.attachments[0]), JSON.stringify(note?.attachments));
// The state record (feedbackstate.js, Dec 12): ids and refs, no words of any item
const st = note?.state;
check("6: a state record rides with the note", st?.v === 1 && st.screen?.agent?.id === A && Array.isArray(st.view?.items) && st.view.items.length > 0 && Array.isArray(st.doing?.presses) && st.versions && Array.isArray(st.log) && !st.failed, JSON.stringify({ failed: st?.failed, keys: st && Object.keys(st) }));
check("6: the record carries no item's words", (note?.items || []).filter((x) => x.text && x.text.length > 3).every((x) => !JSON.stringify(st).includes(x.text)), JSON.stringify(st?.view?.items?.slice(-2)));
const scr = note?.screen;
check("8: the note carries the screenshot", typeof scr?.html === "string" && scr.html.includes('id="transcript"') && scr.html.includes("Content-Security-Policy") && scr.w === 390, JSON.stringify({ len: scr?.html?.length, w: scr?.w }));
check("8: the screenshot has no box, no script, not his typed words", scr && !scr.html.includes('id="feedbackBox"') && !/<script/i.test(scr.html) && !scr.html.includes("The reply stopped halfway"));
check("8: no makers' copy asked", !("makers" in (note || {})));
check("6: the box closed, same session",!(await boxOpen()) && (await ev(`__fv.state.activeId`)) === A);
check("6: still nothing sent to the session", (await getJson("/mock/sends")).length === sends0);

// 7. Cancel, the mouse, Escape
await touchHold(900);
check("7: opens again", await boxOpen());
check("7: empty again", (await ev(`document.getElementById('feedbackInput').value`)) === "" && (await ev(`document.getElementById('feedbackSend').disabled`)));
await ev(`(() => { const f = document.getElementById('feedbackInput'); f.value = 'never mind'; f.dispatchEvent(new Event('input')); return true; })()`);
await ev(`(document.getElementById('feedbackCancel').click(), true)`);
check("7: Cancel closes at one press, nothing sent", !(await boxOpen()) && (await getJson("/mock/feedback")).length === 1);
await touchHold(900);
check("8: opens with a new screenshot", await waitFor(`Boolean(document.getElementById('feedbackShotRemove'))`, 2000));
await ev(`(document.getElementById('feedbackShotRemove').click(), true)`);
check("8: the x removes it at one press", await ev(`!document.getElementById('feedbackShot')`));
await ev(`(() => { const f = document.getElementById('feedbackInput'); f.value = 'no picture this time'; f.dispatchEvent(new Event('input')); return true; })()`);
await ev(`(document.getElementById('feedbackSend').click(), true)`);
check("8: sent without it", await waitFor(`fetch('/mock/feedback').then((r) => r.json()).then((l) => l.length === 2 && l[1].words === 'no picture this time' && !('screen' in l[1]))`, 5000));
await cdp("Emulation.setTouchEmulationEnabled", { enabled: false });
const p = await namePoint();
await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button: "right", clickCount: 1 });
await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x, y: p.y, button: "right", clickCount: 1 });
check("7: a right-click opens it", await waitFor(`Boolean(document.getElementById('feedbackBox'))`, 2000));
check("7: the mouse focuses the field", await ev(`document.activeElement?.id === 'feedbackInput'`));
await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
check("7: Escape closes it", await waitFor(`!document.getElementById('feedbackBox')`, 2000));

// 9. Press and hold the talk button with the box open (the owner, Dec 13): the words go into the
// box, nothing goes to the agent; the keyboard up leaves the button showing; the box closed
// during the hold sends nothing; with the box closed a hold sends as before.
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
const micAt = () => ev(`(() => { const r = document.getElementById('micBtn').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
const micHold = async (ms, during = null) => {
  const m = await micAt();
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: m.x, y: m.y }] });
  await sleep(ms);
  if (during) await during();
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
};
const sendsNow = async () => (await getJson("/mock/sends")).length;
// The keyboard up (viewport.js sets these on a phone): the talk button stays, the box ends above it.
await ev(`(document.documentElement.classList.add('kb-open'), document.documentElement.style.setProperty('--app-h', '470px'), true)`);
await touchHold(900);
check("9: opens with the keyboard up", await waitFor(`Boolean(document.getElementById('feedbackBox'))`, 2000));
const kb = await ev(`(() => { const row = document.querySelector('.mic-row'), b = document.getElementById('feedbackBox').getBoundingClientRect(), m = document.getElementById('micBtn').getBoundingClientRect();
  return { shown: getComputedStyle(row).display !== 'none' && m.height > 0, boxBottom: Math.round(b.bottom), micTop: Math.round(m.top) }; })()`);
check("9: the talk button shows with the keyboard up, below the box", kb.shown && kb.boxBottom <= kb.micTop, JSON.stringify(kb));
await ev(`(document.documentElement.classList.remove('kb-open'), document.documentElement.style.removeProperty('--app-h'), true)`);
let s0 = await sendsNow();
await fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text: "The hold went into the box." }) });
await micHold(1500);
check("9: a hold with the box open puts the words in the box", await waitFor(`document.getElementById('feedbackInput')?.value === "The hold went into the box."`, 8000), await ev(`document.getElementById('feedbackInput')?.value`));
await sleep(800);
check("9: the hold sends nothing to the agent", (await sendsNow()) === s0 && (await boxOpen()), JSON.stringify({ sends: await sendsNow(), s0 }));
await fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text: "Closed before it was done." }) });
await micHold(1200, () => ev(`(document.getElementById('feedbackCancel').click(), true)`));
await sleep(2500);
check("9: the box closed during the hold: nothing sent to the agent", (await sendsNow()) === s0 && !(await boxOpen()), JSON.stringify({ sends: await sendsNow(), s0 }));
check("9: nor put in the text field", !(await ev(`document.getElementById('typeInput').value`)).includes("Closed before"), await ev(`document.getElementById('typeInput').value`));
await fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text: "Box closed, this one goes." }) });
await micHold(1500);
check("9: with the box closed a hold sends as before", await waitFor(`fetch('/mock/sends').then((r) => r.json()).then((l) => l.length === ${s0 + 1})`, 8000), JSON.stringify({ sends: await sendsNow(), s0 }));
check("no page errors", !errors.length, errors.join(" | ").slice(0, 400));
await setSetting(null);

cleanup();
process.exit(fails ? 1 : 0);
