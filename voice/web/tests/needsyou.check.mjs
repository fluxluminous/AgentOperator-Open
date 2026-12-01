// Headless check: the needs-you card (needsyou.js) and the Restart flow in the session menu.
// The card shows the question and one button per option with no default, Enter and Space do
// nothing, a tap right after it appears is ignored, a real tap sends the choice with the
// prompt's fingerprint and the device token in the Authorization header only, a prompt that
// changed is shown again instead of answered, text left in the terminal's box that is not the user's
// message on its way is a small note in the page's flow (never over the transcript) with two
// plain buttons, Send it / Clear it (clearing shows what will be lost first), a prompt for a secret has no buttons, an unpaired device
// gets Pair. Restart: the session menu's button opens a plain-words confirm; a busy session
// offers the two explicit choices. Needs Chrome and node 22; starts the mock server itself.
//   node web/tests/needsyou.check.mjs            (SHOTS=/dir saves PNGs)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const SHOTS = process.env.SHOTS || "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const profile = mkdtempSync(join(tmpdir(), "ny-"));
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`, "--mute-audio",
  "--autoplay-policy=no-user-gesture-required", "--window-size=1280,900", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => {
  mock.kill();
  chrome.kill();
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {}
};
process.on("exit", cleanup);

async function connect() {
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${DBG}/json`)).json();
      const pg = list.find((t) => t.type === "page");
      if (pg) return pg.webSocketDebuggerUrl;
    } catch {}
    await sleep(300);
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
async function shot(name) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const s = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(s.result.data, "base64"));
}
async function tap(sel) { // a real mouse click at the element's center
  const r = await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({ block: "center" }); const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
  for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x: r.x, y: r.y, button: "left", clickCount: 1 });
}
async function key(k) {
  const p = k === "Enter" ? { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" } : { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " };
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", ...p });
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", ...p });
}

const SID = "55555555-aaaa-4bbb-8ccc-000000000005"; // AtlasBot in the mock roster (relay)
const CHOICE = { state: "none", kind: "choice", numbered: true, name: "AtlasBot", machine: "studiomac", fingerprint: "fp-choice-1", needs_mac: false,
  question: "Do you want to proceed?", context: ["Bash command", "touch made.txt", "Do you want to proceed?"], lines: ["Do you want to proceed?"],
  options: [{ n: 1, index: 0, label: "Yes", detail: "", selected: true, caution: false },
    { n: 2, index: 1, label: "Yes, and don't ask again for touch commands in this folder", detail: "", selected: false, caution: true },
    { n: 3, index: 2, label: "No", detail: "", selected: false, caution: false }] };
const QUESTION = { ...CHOICE, fingerprint: "fp-question", question: "Which colour do you like?", context: ["☐ Colour", "Which colour do you like?"],
  can_cancel: true, hidden: 2, scrolled: true,
  options: [{ n: 1, index: 0, label: "Red", detail: "Red", selected: true }, { n: 2, index: 1, label: "Green", detail: "Green" },
    { n: 3, index: 2, label: "Blue", detail: "Blue" }, { n: 4, index: 3, label: "Type something.", free_text: true },
    { n: 5, index: 4, label: "Chat about this" }] };
const PLAIN = { ...CHOICE, fingerprint: "fp-plain", unclear: false,
  context: ["Bash command", "q '{\"query\":\"SELECT p.proname FROM pg_proc p\"}'", "Find functions that call resolve_shelf_label", "Do you want to proceed?"],
  about: { kind: "command", what: "wants to run a command to query a database (q ...)", say: "wants to query a database",
    hint: "Looks read-only: the query only reads (SELECT).", risk: "read", target: "Find functions that call resolve_shelf_label",
    command: "q '{\"query\":\"SELECT p.proname, regexp_matches(pg_get_functiondef(p.oid), $$[^\\\\n]*resolve_shelf_label[^\\\\n]*$$, $$g$$) AS line FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$$public$$\"}'" },
  options: [{ n: 1, index: 0, label: "Yes", detail: "", selected: true, caution: false }, { n: 2, index: 1, label: "No", detail: "", selected: false, caution: false }] };
const OTHER = { ...CHOICE, fingerprint: "fp-choice-2", question: "Do you want to create poem.txt?", context: ["Create file", "poem.txt"] };
const TYPED = { state: "typed", kind: "box", name: "AtlasBot", machine: "studiomac", fingerprint: "fp-typed-1", whose: "other", options: [], lines: [],
  typed: "please remember to update the overdue list before the reading room opens tomorrow and also remind me about the shelf labels" };
const SECRET = { state: "none", kind: "text", name: "AtlasBot", machine: "studiomac", fingerprint: "fp-secret", needs_mac: true, options: [],
  lines: ["Browser didn't open? Use the url below to sign in", "Paste code here if prompted >"] };

const STUB = `(() => {
  window.__calls = []; window.__answer = { status: 200, body: { taken: true, label: "No", screen: { state: "empty", kind: "box" } } };
  window.__plan = { can: true, kind: "persona", running: true, name: "AtlasBot", waiting: false };
  window.__restart = { state: "busy", ok: false, why: "it is in the middle of a turn" };
  const real = window.fetch.bind(window);
  const j = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  window.fetch = async (u, init = {}) => {
    const url = String(u);
    if (/api\\/models/.test(url)) {
      const d = await (await real(u, init)).json();
      if (d.top?.[0]) d.top[0].unavailable = { code: "restart", note: "Restart this session to use it" };
      return j(d);
    }
    if (!/api\\/sessions\\/[^/]+\\/(screen|answer|clear-input|restart)/.test(url)) return real(u, init);
    window.__calls.push({ url, method: init.method, headers: init.headers || {}, body: init.body || "" });
    if (/\\/answer$/.test(url)) return j(window.__answer.body, window.__answer.status);
    if (/\\/clear-input$/.test(url)) return j({ cleared: true, chars: 100, screen: { state: "empty", kind: "box" } });
    if (/\\/restart$/.test(url)) return init.method === "GET" ? j(window.__plan) : init.method === "DELETE" ? j({ cancelled: true })
      : j(JSON.parse(init.body).mode === "when_idle" ? { state: "waiting", ok: true } : window.__restart);
    return j({ state: "empty", kind: "box", name: "AtlasBot" });
  };
  window.__toasts = [];
  const t0 = window.fvToast;
  window.fvToast = (t, k) => (window.__toasts.push(t), t0?.(t, k));
  return true;
})()`;

async function load(paired) {
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
  await sleep(3000);
  await ev(paired ? `(localStorage.setItem("agentoperator.deviceToken", "tok-secret-123"), true)` : `(localStorage.removeItem("agentoperator.deviceToken"), true)`);
  await ev(STUB);
}
const show = (v) => ev(`(__needsYou.close(), __needsYou.dismissed.clear(), __needsYou.show(${JSON.stringify(SID)}, ${JSON.stringify(v)}, true))`);
const calls = (re) => ev(`__calls.filter(c => ${re}.test(c.url) && c.method !== "GET")`);

await cdp("Page.enable");
for (const [w, h, mobile] of [[430, 932, true], [1280, 800, false]]) {
  const tag = `${w}x${h}`;
  await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: mobile ? 3 : 1, mobile });
  await load(true);

  // a choice prompt
  await show(CHOICE);
  await sleep(100);
  check(`${tag} card is up with the agent's name`, await ev(`!document.getElementById('needsYou').hidden && document.querySelector('.ny-who').textContent === 'AtlasBot on studiomac'`));
  check(`${tag} the question and one button per option`, (await ev(`document.querySelector('.ny-q').textContent + '|' + [...document.querySelectorAll('.ny-btn')].map(b => b.textContent).join('|')`))
    === "Do you want to proceed?|Yes|Yes, and don't ask again for touch commands in this folder|No");
  check(`${tag} no default: nothing focused, no autofocus, the terminal's highlight is not shown`, await ev(`!document.activeElement?.closest?.('#needsYou') && !document.querySelector('#needsYou [autofocus]') && (() => { const [a, , c] = document.querySelectorAll('.ny-btn'); const s = (e) => getComputedStyle(e); return s(a).backgroundColor === s(c).backgroundColor && s(a).borderColor === s(c).borderColor && s(a).fontWeight === s(c).fontWeight; })()`));
  check(`${tag} the "don't ask again" option looks different`, await ev(`(() => { const [a, b] = document.querySelectorAll('.ny-btn'); return b.classList.contains('ny-caution') && getComputedStyle(a).borderColor !== getComputedStyle(b).borderColor; })()`));
  check(`${tag} card text can be selected`, (await ev(`getComputedStyle(document.querySelector('.ny-q')).userSelect`)) === "text");
  check(`${tag} the card fits the screen`, await ev(`(() => { const r = document.getElementById('needsYou').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0; })()`));
  await shot(`${tag}-choice`);
  check(`${tag} taps are held off for a moment after the card appears`, (await ev(`__needsYou.armMs`)) >= 500);
  await ev(`(__needsYou.armMs = 60000, true)`); // still inside that moment
  await tap('.ny-btn[data-choice="1"]');
  await sleep(200);
  check(`${tag} a tap in the first moment is ignored`, (await calls("/answer/")).length === 0);
  await ev(`(__needsYou.armMs = 0, true)`); // the moment has passed
  await ev(`document.querySelector('.ny-btn[data-choice="1"]').focus()`);
  await key("Enter");
  await key(" ");
  await sleep(200);
  check(`${tag} Enter and Space are inert`, (await calls("/answer/")).length === 0);
  await ev(`document.activeElement.blur()`);
  await tap('.ny-btn[data-choice="3"]');
  await sleep(400);
  let c = await calls("/answer/");
  check(`${tag} a tap sends that one choice with the prompt's fingerprint`, c.length === 1 && JSON.parse(c[0].body).choice === 3 && JSON.parse(c[0].body).fingerprint === "fp-choice-1", JSON.stringify(c));
  check(`${tag} token only in the Authorization header`, c[0]?.headers?.Authorization === "Device tok-secret-123" && !c[0].url.includes("tok-secret"));
  check(`${tag} the card says Done with the option, then goes`, (await ev(`document.querySelector('#needsYou .ny-title')?.textContent`)) === "Done: No" && await ev(`!__toasts.some((t) => t.startsWith('Done'))`), await ev(`JSON.stringify(__toasts)`));
  await sleep(2800);
  check(`${tag} ... and is gone a moment later`, await ev(`document.getElementById('needsYou').hidden`));

  // a permission prompt in plain words: the first line
  // says who wants what, a hint, the raw command collapsed in a scrollable block, real options
  await ev(`(__calls.length = 0, true)`);
  await show(PLAIN);
  await sleep(100);
  check(`${tag} plain: the first line says who wants what`, (await ev(`document.querySelector('#needsYou .ny-title').textContent`))
    === "AtlasBot wants to run a command to query a database (q ...)");
  check(`${tag} plain: Claude's note and the hint, no "Do you want to proceed?"`, (await ev(`[...document.querySelectorAll('#needsYou .ny-q, #needsYou .ny-hint')].map(e => e.textContent).join('|')`))
    === "Find functions that call resolve_shelf_label|Looks read-only: the query only reads (SELECT).");
  check(`${tag} plain: the command is collapsed, whole, in a scrollable block`, await ev(`(() => { const d = document.querySelector('#needsYou details.ny-more'); const p = d?.querySelector('pre.ny-ctx'); return !!d && !d.open && d.querySelector('summary').textContent === 'Show the command' && p.textContent === ${JSON.stringify(PLAIN.about.command)} && getComputedStyle(p).overflowY === 'auto'; })()`));
  check(`${tag} plain: buttons are exactly the options`, (await ev(`[...document.querySelectorAll('#needsYou .ny-btn')].map(b => b.dataset.choice + ':' + b.textContent).join('|')`)) === "1:Yes|2:No");
  await shot(`${tag}-plain`);
  await ev(`(__needsYou.armMs = 0, true)`);
  await tap('.ny-btn[data-choice="2"]');
  await sleep(400);
  c = await calls("/answer/");
  check(`${tag} plain: No sends choice 2 with its fingerprint`, c.length === 1 && JSON.parse(c[0].body).choice === 2 && JSON.parse(c[0].body).fingerprint === "fp-plain", JSON.stringify(c));
  await sleep(2800);
  await ev(`(__calls.length = 0, true)`);

  // a question: a free-text field, Cancel, what the terminal printed
  await ev(`(__calls.length = 0, __answer = { status: 200, body: { taken: true, label: "Purple", key: "text", said: "· Which colour do you like? → Purple", screen: { state: "empty", kind: "box" } } }, true)`);
  await show(QUESTION);
  await sleep(100);
  check(`${tag} question: options, a text field with Send, a note on hidden options, Cancel`, (await ev(`[...document.querySelectorAll('#needsYou .ny-btn')].map(b => b.dataset.choice || b.dataset.act).join('|') + '|' + !!document.querySelector('#needsYou input.ny-text') + '|' + /2 more options are off screen/.test(document.querySelector('#needsYou .ny-note')?.textContent || '')`))
    === "1|2|3|send-text|5|cancel|true|true");
  await shot(`${tag}-question`);
  await tap('#needsYou .ny-btn[data-act="send-text"]');
  await sleep(300);
  check(`${tag} Send with an empty field sends nothing`, (await calls("/answer/")).length === 0);
  await tap('#needsYou input.ny-text');
  await cdp("Input.insertText", { text: "Purple ink" });
  await key(" ");
  await key("Enter");
  await sleep(300);
  check(`${tag} Space types in the field; Enter there sends nothing`, (await ev(`document.querySelector('#needsYou input.ny-text').value`)) === "Purple ink " && (await calls("/answer/")).length === 0);
  await tap('#needsYou .ny-btn[data-act="send-text"]');
  await sleep(400);
  c = await calls("/answer/");
  check(`${tag} Send types the answer into that option`, c.length === 1 && JSON.parse(c[0].body).choice === 4 && JSON.parse(c[0].body).text === "Purple ink" && JSON.parse(c[0].body).fingerprint === "fp-question", JSON.stringify(c));
  check(`${tag} and the card says what the terminal printed`, /The terminal says: · Which colour do you like\? → Purple/.test(await ev(`document.getElementById('needsYou').textContent`)));
  await shot(`${tag}-question-done`);
  await ev(`(__calls.length = 0, __answer = { status: 200, body: { taken: true, key: "escape", screen: { state: "empty", kind: "box" } } }, true)`);
  await show(QUESTION);
  await tap('#needsYou .ny-btn[data-act="cancel"]');
  await sleep(400);
  c = await calls("/answer/");
  check(`${tag} Cancel presses Escape on that prompt`, c.length === 1 && JSON.parse(c[0].body).key === "escape" && JSON.parse(c[0].body).fingerprint === "fp-question");
  check(`${tag} a permission prompt has no Cancel (it has No)`, await (async () => { await show(CHOICE); return ev(`!document.querySelector('#needsYou [data-act="cancel"]')`); })());

  // the prompt changed under the user: shown again, not answered
  await ev(`(__calls.length = 0, __answer = { status: 409, body: { detail: "the terminal no longer shows that prompt", code: "changed", screen: ${JSON.stringify(OTHER)} } }, true)`);
  await show(CHOICE);
  await tap('.ny-btn[data-choice="1"]');
  await sleep(400);
  check(`${tag} a changed prompt is shown again with a note`, (await ev(`document.querySelector('.ny-q').textContent + '|' + document.querySelector('.ny-status').textContent`)) === "Do you want to create poem.txt?|The terminal changed. Check it again.");
  await ev(`(__needsYou.armMs = 60000, true)`);
  await tap('.ny-btn[data-choice="1"]');
  await sleep(200);
  check(`${tag} and a tap right after the change is ignored`, (await calls("/answer/")).length === 1);
  await ev(`(__needsYou.armMs = 0, true)`);
  await ev(`(__answer = { status: 200, body: { taken: false, label: "Yes", screen: ${JSON.stringify(OTHER)} } }, true)`);
  await tap('.ny-btn[data-choice="1"]');
  await sleep(400);
  check(`${tag} an answer the terminal did not take says so`, /did not take it/.test(await ev(`document.querySelector('.ny-status').textContent`)));

  // hidden page: nothing is sent
  await ev(`(__calls.length = 0, __answer = { status: 200, body: { taken: true, screen: { state: "empty" } } }, true)`);
  await show(CHOICE);
  await ev(`(Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }), document.querySelector('.ny-btn[data-choice="1"]').click(), true)`);
  await sleep(200);
  check(`${tag} nothing is answered while the page is hidden`, (await calls("/answer/")).length === 0);
  await ev(`(delete document.visibilityState, true)`);

  // text left in the box (not the user's message on its way): a note in the page's flow
  await ev(`(__calls.length = 0, true)`);
  await show(TYPED);
  await sleep(100);
  check(`${tag} unsent text: a note, not the card`, await ev(`!document.getElementById('needsYouNote').hidden && document.getElementById('needsYou').hidden`));
  check(`${tag} the note: first words and two plain buttons`, (await ev(`document.querySelector('#needsYouNote .ny-q').textContent + '|' + [...document.querySelectorAll('#needsYouNote .ny-btn')].map(b => b.textContent).join('|')`))
    === "Unsent text in AtlasBot's terminal: «please remember to update the overdue list before...»|Send it|Clear it");
  check(`${tag} the note covers nothing: in the flow, below the transcript, above the status line`, await ev(`(() => {
    const n = document.getElementById('needsYouNote'), t = document.getElementById('transcript').getBoundingClientRect(), r = n.getBoundingClientRect(), st = document.querySelector('.status-row').getBoundingClientRect();
    const pos = getComputedStyle(n).position;
    return pos !== 'fixed' && pos !== 'absolute' && r.top >= t.bottom - 1 && r.bottom <= st.top + 1 && r.left >= 0 && r.right <= innerWidth;
  })()`));
  check(`${tag} neither button is the default or stands out`, await ev(`(() => { const [a, b] = document.querySelectorAll('#needsYouNote .ny-btn'); const s = (e) => getComputedStyle(e);
    return !a.classList.contains('ny-caution') && !b.classList.contains('ny-caution') && s(a).borderColor === s(b).borderColor && s(a).color === s(b).color && s(a).backgroundColor === s(b).backgroundColor && s(a).fontWeight === s(b).fontWeight && !document.activeElement?.closest?.('#needsYouNote'); })()`));
  check(`${tag} the message field still works with the note up`, await ev(`(() => { const i = document.getElementById('typeInput'); const b = i.getBoundingClientRect(); const top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2); return top === i || i.contains(top); })()`));
  await shot(`${tag}-typed`);
  await tap('#needsYouNote .ny-btn[data-act="clear"]');
  await sleep(200);
  check(`${tag} Clear it first shows all that will be lost, and sends nothing`, (await calls("/clear-input/")).length === 0 && (await ev(`document.querySelector('#needsYouNote .ny-lost')?.textContent`)) === TYPED.typed);
  check(`${tag} ... with Keep it and Clear it, both plain`, (await ev(`[...document.querySelectorAll('#needsYouNote .ny-btn')].map(b => b.textContent + (b.classList.contains('ny-caution') ? '!' : '')).join('|')`)) === "Keep it|Clear it");
  await shot(`${tag}-clear-confirm`);
  await tap('#needsYouNote .ny-btn[data-act="clear-confirm"]');
  await sleep(400);
  c = await calls("/clear-input/");
  check(`${tag} the second tap clears exactly that text`, c.length === 1 && JSON.parse(c[0].body).fingerprint === "fp-typed-1");
  check(`${tag} the note says Cleared in place; no card`, (await ev(`document.querySelector('#needsYouNote .ny-status')?.textContent`)) === "Cleared." && await ev(`document.getElementById('needsYou').hidden`));
  await show(TYPED);
  await tap('#needsYouNote .ny-btn[data-act="send"]');
  await sleep(400);
  c = await calls("/answer/");
  check(`${tag} Send it presses Enter on that text`, c.length === 1 && JSON.parse(c[0].body).key === "enter" && JSON.parse(c[0].body).fingerprint === "fp-typed-1");
  await ev(`(__needsYou.close(), true)`);

  // a prompt for a secret
  await show(SECRET);
  await sleep(100);
  check(`${tag} a sign-in prompt has no buttons, says it needs the Mac, shows the text`, await ev(`document.querySelectorAll('.ny-btn').length === 0 && document.querySelector('.ny-q').textContent === 'This needs you at the Mac.' && /Paste code here/.test(document.querySelector('.ny-ctx').textContent)`));
  await shot(`${tag}-mac`);
  await ev(`(__needsYou.close(), true)`);

  // restart from the session menu
  await ev(`(__calls.length = 0, true)`);
  if (mobile) await ev(`(document.querySelector('#sessionsBtn, #menuBtn, .drawer-open')?.click(), true)`);
  await sleep(300);
  await ev(`(document.querySelector('.session[data-sid="${SID}"]').parentElement.querySelector('.s-more').click(), true)`);
  await sleep(700);
  check(`${tag} the session menu has Restart`, (await ev(`document.querySelector('#ctlSheet [data-act="open-restart"]')?.textContent`)) === "Restart");
  check(`${tag} the model menu's restart note has a Restart button`, (await ev(`document.querySelector('#ctlSheet [data-act="model-restart"]')?.textContent`)) === "Restart AtlasBot", await ev(`document.querySelector('#ctlModels')?.textContent?.slice(0, 200)`));
  await shot(`${tag}-menu`);
  await ev(`(document.querySelector('#ctlSheet [data-act="open-restart"]').click(), true)`);
  await sleep(500);
  check(`${tag} the confirm sheet says what a restart does and that the conversation is kept`, /^Restart AtlasBot\?/.test(await ev(`document.querySelector('#rsSheet .ctl-title').textContent`)) && /closes AtlasBot's Claude Code and opens it again.*The conversation is kept\./.test(await ev(`document.querySelector('#rsSheet .rs-body').textContent`)));
  check(`${tag} nothing was asked of the Mac yet but the plan`, (await calls("/restart/")).length === 0);
  await shot(`${tag}-restart-confirm`);
  await tap('#rsSheet [data-act="restart"]');
  await sleep(500);
  c = await calls("/restart/");
  check(`${tag} Restart asks once, for now`, c.length === 1 && JSON.parse(c[0].body).mode === "now" && c[0].headers.Authorization === "Device tok-secret-123");
  check(`${tag} busy: two explicit choices, the interrupting one set apart`, (await ev(`[...document.querySelectorAll('#rsSheet .rs-actions button')].map(b => b.textContent + (b.classList.contains('danger') ? '!' : '')).join('|')`)) === "Cancel|Restart when it finishes its turn|Interrupt and restart!");
  await shot(`${tag}-restart-busy`);
  await ev(`([...document.querySelectorAll('#rsSheet .rs-actions button')][1].click(), true)`);
  await sleep(500);
  c = await calls("/restart/");
  check(`${tag} "when it finishes its turn" asks for that and offers Stop waiting`, c.length === 2 && JSON.parse(c[1].body).mode === "when_idle" && /Waiting for AtlasBot to finish its turn/.test(await ev(`document.querySelector('#rsSheet .rs-body').textContent`)) && (await ev(`document.querySelector('#rsSheet .rs-actions button').textContent`)) === "Stop waiting");
  await ev(`(__needsYou.closeRestart(), __plan = { can: false, kind: null, why: "This session was not started by Agent Operator. Restart it where it was started.", running: true }, __needsYou.openRestart("${SID}"), true)`);
  await sleep(500);
  check(`${tag} a session Agent Operator did not start: says so, only Close`, /not started by Agent Operator/.test(await ev(`document.querySelector('#rsSheet .rs-body').textContent`)) && (await ev(`[...document.querySelectorAll('#rsSheet .rs-actions button')].map(b => b.textContent).join('|')`)) === "Close");
  await ev(`(__needsYou.closeRestart(), true)`);

  // unpaired
  await load(false);
  await ev(`(__needsYou.open("${SID}"), true)`);
  await sleep(300);
  check(`${tag} unpaired: no answer buttons, a Pair button`, await ev(`document.querySelectorAll('.ny-btn').length === 0 && document.querySelector('.ny-pair')?.textContent === 'Pair this device'`));
  check(`${tag} unpaired: the terminal was not read`, (await ev(`__calls.length`)) === 0);
  await ev(`(__needsYou.close(), __needsYou.openRestart("${SID}"), true)`);
  await sleep(300);
  check(`${tag} unpaired: restart asks to pair first`, /Pair this device first/.test(await ev(`document.querySelector('#rsSheet .rs-body').textContent`)) && (await ev(`__calls.length`)) === 0);
}

ws.close();
cleanup();
console.log(fails ? `\n${fails} FAILED` : "\nall ok");
process.exit(fails ? 1 : 0);
