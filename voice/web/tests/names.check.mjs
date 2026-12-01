// Headless check: names and nicknames. From the session's "..." menu at phone size (393 x 852):
// the real name read-only with the hint to rename it in Claude; a migrated custom spoken name
// shows as a nickname and wakes it; nickname warnings (close, prefix, an app word, another
// session's real name) and a taken nickname blocking Save; save (said back in the session's
// voice); the list keeps the real name; wake targets use real name and nicknames; "Test it"
// with a faked recognition (match, near miss, add what it heard); after a reload; on create.
// Needs Chrome and node 22; starts the mock server itself.
//   node web/tests/names.check.mjs        (NAME_SHOT=/path.png saves screenshots)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, rmSync } from "node:fs";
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
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const profile = mkdtempSync(join(tmpdir(), "names-"));
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--autoplay-policy=no-user-gesture-required", "--mute-audio", "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => { mock.kill(); chrome.kill(); try { rmSync(profile, { recursive: true, force: true }); } catch {} };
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
const ttsLog = async () => (await fetch(`${BASE}/mock/tts-log`)).json();



const rowNames = () => ev(`[...document.querySelectorAll('#sessionList button.session .s-name')].map(n=>n.textContent)`);
const openSheet = async (name) => {
  await ev(`(()=>{const b=[...document.querySelectorAll('#sessionList li')].find(li=>li.querySelector('.s-name')?.textContent===${JSON.stringify(name)});b.querySelector('.s-more').click()})()`);
  await sleep(300);
};
const type = async (id, value) => {
  await ev(`(()=>{const i=document.getElementById('${id}');i.value=${JSON.stringify(value)};i.dispatchEvent(new Event('input'))})()`);
  await sleep(100);
};
const msgs = () => ev(`[...document.querySelectorAll('#nameMsgs li')].map(l=>l.className+': '+l.textContent)`);
const stt = (text) => fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text }) });
const renames = async () => (await fetch(`${BASE}/mock/renames`)).json();
const shot = async (suffix) => {
  if (!process.env.NAME_SHOT) return;
  const r = await cdp("Page.captureScreenshot", { format: "png" });
  (await import("node:fs")).writeFileSync(process.env.NAME_SHOT.replace(/\.png$/, `${suffix}.png`), Buffer.from(r.result.data, "base64"));
};

async function open() {
  await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
  await sleep(2500);
  await ev(`document.body.classList.add('roster-open')`);
  await sleep(300);
}

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
// An old session_names.json: AtlasBot had the custom spoken name "Bram" with alternate "brahm".
await fetch(`${BASE}/mock/names`, { method: "POST", body: JSON.stringify({ names: { "persona:studiomac:atlasbot": { name: "Bram", alternates: ["brahm"], label: "AtlasBot" } } }) });
await open();
check("TrailBot listed", (await rowNames()).includes("TrailBot"));
check("migrated: AtlasBot keeps its real name", (await rowNames()).includes("AtlasBot") && !(await rowNames()).includes("Bram"));
await openSheet("AtlasBot");
check("migrated: the custom name is a nickname", (await ev(`document.querySelector('#ctlName .name-now')?.textContent`)) === "Hey AtlasBot (also Bram, brahm)",
  await ev(`document.querySelector('#ctlName .name-now')?.textContent`));
await shot("-menu");
// A fleet persona whose name in Claude is only the auto one: the sheet says the name is fleet's.
await ev(`document.getElementById('ctlNicknames').click()`);
await sleep(300);
check("persona: the sheet says the name is from fleet", (await ev(`document.getElementById('nameReal')?.textContent`)) === "AtlasBot"
  && (await ev(`document.getElementById('nameHint')?.textContent`)) === "Name from fleet. Rename sets it in Claude; add nicknames here.");
await shot("-fleet");
await ev(`document.querySelector('#nameSheet .ctl-close').click()`);
await sleep(200);
await openSheet("AtlasBot");
await ev(`document.querySelector('.ctl-close')?.click()`);
await sleep(200);
check("wake by nickname: targets", await ev(`(()=>{const t=__fv.currentWakeTargets().find(t=>t.id==="55555555-aaaa-4bbb-8ccc-000000000005");const n=(t?.names||[]).map(x=>x.toLowerCase());return n.includes("bram")&&n.includes("atlasbot")})()`), JSON.stringify(await ev(`__fv.currentWakeTargets()`)));
const wk = await ev(`(async()=>{const fd=new FormData();fd.append('text','Hey Bram, what did you find');fd.append('engine','apple');fd.append('purpose','wake');fd.append('wake',JSON.stringify(__fv.currentWakeTargets()));return (await fetch('/api/stt',{method:'POST',body:fd})).json()})()`);
check("bridge matcher: Hey Bram wakes AtlasBot", wk?.wake?.id === "55555555-aaaa-4bbb-8ccc-000000000005", JSON.stringify(wk));

// Nicknames from the "..." menu.
await openSheet("TrailBot");
check("sheet shows the real name", (await ev(`document.querySelector('#ctlName .name-now')?.textContent`)) === "Hey TrailBot");
check("menu has Rename and Nicknames", (await ev(`document.getElementById('ctlNicknames')?.textContent`)) === "Nicknames" && (await ev(`document.getElementById('ctlRename')?.textContent`)) === "Rename");
await ev(`document.getElementById('ctlNicknames').click()`);
await sleep(300);
check("nicknames sheet open", await ev(`Boolean(document.getElementById('nameSheet')) && !document.getElementById('ctlSheet')`));
check("real name read-only with the hint", (await ev(`document.getElementById('nameReal')?.textContent`)) === "TrailBot" && !(await ev(`Boolean(document.querySelector('#nameSheet #nameReal input, #nameInput'))`))
  && (await ev(`document.getElementById('nameHint')?.textContent`)) === "Name from Claude. Rename changes it there too; add nicknames here.");
check("five optional nickname fields, none required", (await ev(`document.querySelectorAll('#nameSheet input.name-alt').length`)) === 5 && (await ev(`document.getElementById('nameSave').disabled`)));

await type("nameNick0", "AtlasBox");
let m = await msgs();
check("close nickname warned, not blocked", m.some((x) => x.startsWith("name-warn") && x.includes("AtlasBot")) && !(await ev(`document.getElementById('nameSave').disabled`)), JSON.stringify(m));
check("suggests a nickname instead", m.some((x) => x.startsWith("name-hint") && /nickname/.test(x)));
await shot("-warn");
await type("nameNick0", "Atlas");
m = await msgs();
check("prefix warned", m.some((x) => /"Atlas" is the start of "AtlasBot"/.test(x)), JSON.stringify(m));
await type("nameNick0", "b-r-a-m");
m = await msgs();
check("a nickname another session has blocks Save", m.some((x) => x.startsWith("name-err") && x.includes("AtlasBot")) && (await ev(`document.getElementById('nameSave').disabled`)), JSON.stringify(m));
await type("nameNick0", "atlas-bot");
m = await msgs();
check("another session's real name: warned, not blocked", m.some((x) => x.startsWith("name-warn") && /is AtlasBot's name/.test(x)) && !(await ev(`document.getElementById('nameSave').disabled`)), JSON.stringify(m));
await type("nameNick0", "Over");
m = await msgs();
check("app command warned", m.some((x) => /a word the app listens for/.test(x)), JSON.stringify(m));

await type("nameNick0", "Juniper");
await type("nameNick1", "Juno Purr");
const tts0 = (await ttsLog()).length;
await ev(`document.getElementById('nameSave').click()`);
await sleep(1200);
const rn = (await renames()).at(-1);
check("saved on the bridge with the device", rn?.name === "TrailBot" && /^dev-/.test(rn.by || "") && rn.nicknames.join() === "Juniper,Juno Purr", JSON.stringify(rn));
const said = (await ttsLog()).slice(tts0).find((x) => x.text === "I'm TrailBot. Also Juniper, Juno Purr.");
check("says name and nicknames back in that session's voice", said?.voice === "bf_emma", JSON.stringify((await ttsLog()).slice(tts0)));
check("list keeps the real name", (await rowNames()).includes("TrailBot") && !(await rowNames()).includes("Juniper"));
check("wake targets: real name and nicknames", await ev(`(()=>{const s=__fv.state.sessions.find(s=>s.name==='TrailBot');return s && ['TrailBot','Juniper','Juno Purr'].every(n=>[s.name,...s.aliases].includes(n))})()`));

// Test it: a faked recognition result through the normal path (the mock's /api/stt and the bridge matcher).
const fakePcm = `new Float32Array(16000)`;
await stt("Hey TrailBot.");
await ev(`__fv.nameTest(${fakePcm})`);
check("test: the real name matches", (await ev(`document.getElementById('nameTestOut').dataset.result`)) === "match", await ev(`document.getElementById('nameTestOut').textContent`));
await stt("Hey Juniper.");
await ev(`__fv.nameTest(${fakePcm})`);
check("test: a nickname matches", (await ev(`document.getElementById('nameTestOut').dataset.result`)) === "match", await ev(`document.getElementById('nameTestOut').textContent`));
await stt("Hey Jupiter.");
await ev(`__fv.nameTest(${fakePcm})`);
const out = await ev(`document.getElementById('nameTestOut').textContent`);
check("test: near miss shows what it heard", /Heard "Hey Jupiter"/.test(out) && /does not wake/.test(out), out);
check("test: offers to add it", (await ev(`(()=>{const b=document.getElementById('nameAddAlt');return !b.hidden && b.textContent})()`)) === 'Add "Jupiter" as a nickname');
await shot("-test");
await ev(`document.getElementById('nameAddAlt').click()`);
await sleep(1200);
check("added as a nickname", (await renames()).at(-1)?.nicknames.join() === "Juniper,Juno Purr,Jupiter", JSON.stringify((await renames()).at(-1)));
await ev(`__fv.nameTest(${fakePcm})`);
check("test: now it matches", (await ev(`document.getElementById('nameTestOut').dataset.result`)) === "match");
await stt(null);

// Reload: the bridge keeps them.
await open();
check("real name after reload", (await rowNames()).includes("TrailBot"));
await openSheet("TrailBot");
check("nicknames after reload", (await ev(`document.querySelector('#ctlName .name-now')?.textContent`)) === "Hey TrailBot (also Juniper, Juno Purr, Jupiter)");
await ev(`document.querySelector('.ctl-close')?.click()`);
await sleep(200);

// Offered when a session is created.
await ev(`(()=>{document.getElementById('newSessionName').value='Pumpkin';document.getElementById('newSessionForm').requestSubmit()})()`);
await sleep(2500);
check("new session offers nicknames", (await ev(`document.querySelector('#nameSheet .ctl-title')?.textContent`)) === "Nicknames for Pumpkin");
await ev(`document.querySelector('#nameSheet .ctl-close')?.click()`);

console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
