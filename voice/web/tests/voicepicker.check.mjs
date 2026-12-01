// Headless check: Voice and speed lives in the session menu ("..."), not on the main screen; the
// Speed there and the transport's quick Speed stay in sync and persist. The voice picker lists English voices grouped American / British,
// keeps other languages behind a collapsed "Other languages" disclosure (state remembered per
// device), and the blend section can save a blend that shows up under "My voices".
// Needs Chrome and node 22 (global WebSocket); starts the mock server itself.
//   node web/tests/voicepicker.check.mjs
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync } from "node:fs";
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
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "as-"))}`,
  "--autoplay-policy=no-user-gesture-required", "--mute-audio", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => { mock.kill(); chrome.kill(); };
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

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
await sleep(2500);
await ev(`(document.getElementById('rosterToggle').click(),0)`);
await sleep(500);
await ev(`document.querySelector('#sessionList button.session[data-sid]').click()`);
await sleep(1500);
const openMenu = async () => { await ev(`(document.getElementById('activeCtl').click(),0)`); await sleep(400); };
const inMenu = `(()=>{const sh=document.getElementById('ctlSheet'); return !!sh && sh.contains(document.getElementById('voiceSelect')) && sh.contains(document.getElementById('voiceSpeed')) && sh.contains(document.getElementById('previewBtn')) && sh.contains(document.getElementById('blendBox')) && sh.contains(document.getElementById('otherVoices'))})()`;
check("no Voice and speed line on the main screen", (await ev(`!document.getElementById('voiceToggle') && !document.querySelector('.controls #voicePanel:not([hidden] *)') && ![...document.querySelectorAll('.controls *')].some(e=>e.offsetParent && /Voice and speed/.test(e.textContent) && !e.children.length)`)) === true);
await openMenu();
check("session menu holds voice, speed, preview, other languages, blends", (await ev(inMenu)) === true);

const groups = `[...document.querySelectorAll('#voiceSelect optgroup')].map(g=>g.label+':'+[...g.children].map(o=>o.value).join('|'))`;
const g = await ev(groups);
check("main list has American and British only", g.length === 2 && g[0].startsWith("American:") && g[1].startsWith("British:"), JSON.stringify(g));
check("American holds af_/am_", await ev(`[...document.querySelectorAll('#voiceSelect optgroup')][0].children.length>0 && [...document.querySelectorAll('#voiceSelect optgroup')][0].label==='American' && [...document.querySelectorAll('#voiceSelect optgroup:first-child option')].every(o=>/^a[fm]_/.test(o.value))`));
check("British holds bf_/bm_", await ev(`[...document.querySelectorAll('#voiceSelect optgroup:nth-child(2) option')].every(o=>/^b[fm]_/.test(o.value))`));
check("no other language in the main list", await ev(`![...document.querySelectorAll('#voiceSelect option')].some(o=>/^[^ab]/.test(o.value)&&o.value!=='')`));
check("other languages disclosure is collapsed", (await ev(`document.getElementById('otherVoices').open`)) === false);
check("other list has fr/ja/zh", await ev(`[...document.querySelectorAll('#voiceSelectOther option')].map(o=>o.value).filter(Boolean).join()`) === "ff_siwis,jf_alpha,zf_xiaobei");
check("other list never opens empty: a 'Choose a voice' placeholder (W35)", await ev(`(()=>{const o=document.getElementById('voiceSelectOther'); return o.value==='' && o.options[o.selectedIndex]?.textContent==='Choose a voice'})()`));

await ev(`document.querySelector('#otherVoices summary').click()`);
await sleep(300);
check("tapping expands it", (await ev(`document.getElementById('otherVoices').open`)) === true);
check("expanded state saved per device", (await ev(`localStorage.getItem('fleetvoice.otherVoicesOpen')`)) === "true");
await cdp("Page.reload");
await sleep(2500);
await ev(`(document.getElementById('rosterToggle').click(),0)`);
await sleep(500);
await ev(`document.querySelector('#sessionList button.session[data-sid]').click()`);
await sleep(1500);
await openMenu();
check("still expanded after reload", (await ev(`document.getElementById('otherVoices').open`)) === true);
await ev(`document.querySelector('#otherVoices summary').click()`);
await sleep(300);
check("collapsing is remembered too", (await ev(`localStorage.getItem('fleetvoice.otherVoicesOpen')`)) === "false");

// Blend: two slots, save, and the new voice appears under My voices.
await ev(`(()=>{const d=document.getElementById('blendBox');d.open=true;})()`);
await sleep(200);
await ev(`(()=>{const s=document.querySelectorAll('#blendSlots select');s[0].value='af_heart';s[0].dispatchEvent(new Event('change'));s[1].value='bm_george';s[1].dispatchEvent(new Event('change'));
  const n=document.getElementById('blendName');n.value='Warm Mix';n.dispatchEvent(new Event('input'));document.getElementById('blendSave').click();})()`);
await sleep(1200);
const g2 = await ev(groups);
check("saved blend listed under My voices", g2[0] && g2[0].startsWith("My voices:my:warm-mix"), JSON.stringify(g2));
await ev(`(()=>{const s=document.getElementById('voiceSelect');s.value='my:warm-mix';s.dispatchEvent(new Event('change'));})()`);
await sleep(600);
check("a saved blend can be the session voice", (await ev(`document.getElementById('voiceSelect').value`)) === "my:warm-mix" && (await ev(`__fv.state.voiceBy[__fv.state.activeId].voice`)) === "my:warm-mix");

// Speed: the menu and the transport's quick Speed are one value, both ways, and it persists.
const setSel = (sel, v) => ev(`(()=>{const x=document.querySelector('${sel}'); x.value='${v}'; x.dispatchEvent(new Event('change',{bubbles:true})); return true})()`);
await setSel("#voiceSpeed", "1.5");
await sleep(300);
check("menu speed 1.5 updates the transport button", (await ev(`document.querySelector('#transport .tp-speed').value`)) === "1.5");
await ev(`(document.querySelector('#ctlSheet .ctl-close').click(),0)`);
await sleep(300);
check("Done parks the panel again (out of view)", (await ev(`document.getElementById('voicePark').contains(document.getElementById('voicePanel')) && !document.getElementById('ctlSheet')`)) === true);
await ev(`(document.querySelector('#transport .tp-speed').click(), document.querySelector('#speedDialog .sd-opt[data-speed="1.25"]').click(), document.querySelector('#speedDialog .sd-done').click(), true)`); // the Speed dialog
await sleep(300);
await openMenu();
check("transport speed 1.25 shows in the menu", (await ev(`document.getElementById('voiceSpeed').value`)) === "1.25");
await sleep(800); // the save is debounced 400 ms
await cdp("Page.reload");
await sleep(2500);
await ev(`(document.getElementById('rosterToggle').click(),0)`);
await sleep(500);
await ev(`document.querySelector('#sessionList button.session[data-sid]').click()`);
await sleep(1500);
await openMenu();
check("voice and speed persist across a reload", (await ev(`[document.getElementById('voiceSelect').value, document.getElementById('voiceSpeed').value].join()`)) === "my:warm-mix,1.25",
  await ev(`[document.getElementById('voiceSelect').value, document.getElementById('voiceSpeed').value].join()`));
await setSel("#voiceSpeed", "1");
await sleep(800);
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
