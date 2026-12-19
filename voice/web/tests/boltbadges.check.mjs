// Headless check: the two badges on the Lightning round bolt (index.html #rapidFireBtn), drawn the
// way the app draws them, at phone, iPad and Mac widths, in every state.
// ("2 🤖").
// Dec 16 (H-071): the total back at the bolt's top right, this agent's badge at the upper right of its name.
//  Each state is a copy of the real header (same classes, same CSS, ids taken off so the app never
//  redraws it), stacked on the page: off with a count, on with a count, caught up, the selected
//  round of 2 with a count, of 1, of 12, of 99+. Checked in each: the group pill sits below the
//  bolt's drawn path and inside the header, clear of the neighbouring controls, with fully rounded
//  ends; the count's top and left edges are the button's (top and right until Dec 12); the agent's
//  badge has the top and right edges, a lighter colour, never touches the count or the bolt's drawn
//  glyph, and hides with the Sessions list open; the button keeps its size and place.
//   node web/tests/boltbadges.check.mjs                 (needs Chrome and node 22)
//   SHOTS=after node web/tests/boltbadges.check.mjs     (also writes bolt-badges-after-<w>.png
//                                                         to .agent/handoff/)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as round from "../agentround.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHOTS = join(root, "..", "..", ".agent", "handoff");
const TAG = process.env.SHOTS || "";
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
// The group badge's text, as app.js renderRapid writes it: "2 🤖" since Dec 9 12:50 PM ("2 agents"
// that morning, the digit alone before). Fails on the old text.
const text = (n) => round.badgeText(n);
const BOT = round.BOT || "";

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("bb")}`,
  "--mute-audio", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
process.on("exit", () => { mock.kill(); chrome.kill(); });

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
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
  return r.result?.result?.value;
};
const waitFor = async (expr, ms = 15000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(120)) if (await ev(expr)) return true;
  return false;
};

// [name, pressed, count text, group n (0: none), caught up, this agent's count text]
const STATES = [
  ["off, 14 in all, 3 here", false, "14", 0, false, "3"],
  ["on, 13 in all, 3 here", true, "13", 0, false, "3"],
  ["off, 3 waiting", false, "3", 0, false, ""],
  ["on, 3 waiting", true, "3", 0, false, ""],
  ["on, caught up", true, "", 0, true, ""],
  ["group of 2, 3 waiting, 1 here", true, "3", 2, false, "1"],
  ["group of 1", true, "", 1, false, ""],
  ["group of 9", true, "", 9, false, ""],
  ["group of 12, 14 waiting, 12 here", true, "14", 12, false, "12"],
  ["off, 99 in all, 99 here", false, "99", 0, false, "99"],
  ["on, 99+ in all, 12 here", true, "99+", 0, false, "12"],
  ["group of 99+, 99+ waiting, 99+ here", true, "99+", 100, false, "99+"],
];

// Builds the gallery: one copy of the header per state, the real one hidden. Returns the geometry.
const build = (states) => `(() => {
  const real = document.querySelector("header.topbar");
  document.querySelectorAll(".bb-gallery").forEach((g) => g.remove());
  const gal = document.createElement("div");
  gal.className = "bb-gallery";
  gal.style.cssText = "position:fixed;inset:0;z-index:99999;background:var(--bg, #111);overflow:auto";
  const out = [];
  for (const [name, pressed, count, n, caught, mine] of ${JSON.stringify(states)}) {
    const h = real.cloneNode(true);
    h.querySelectorAll("[id]").forEach((e) => { e.dataset.was = e.id; e.removeAttribute("id"); });
    h.style.display = "flex";
    gal.appendChild(h);
    const pick = (was) => h.querySelector('[data-was="' + was + '"]');
    pick("activeName").querySelector(".an-text").textContent = "DeskBot"; // the agent's badge sits beside it (Dec 16)
    pick("quotaPill").textContent = matchMedia("(max-width: 600px)").matches ? "5h 42%\\n31% ctx" : "5h 42% · 7d 18% · 31% ctx"; // as renderUsagePill: two lines on a phone
    const b = pick("rapidFireBtn"), c = pick("rapidCount"), one = pick("rapidOne"), ag = pick("rapidAgentCount");
    ag.textContent = mine; ag.hidden = !mine;
    b.setAttribute("aria-pressed", pressed ? "true" : "false");
    b.classList.toggle("caught-up", caught);
    b.classList.toggle("one-agent", n > 0);
    c.textContent = count; c.hidden = !count;
    const t = n ? ${JSON.stringify("__TEXT__")}[n] : "", bot = ${JSON.stringify("__BOT__")};
    if (bot && t.endsWith(bot)) { // as app.js renderRapid: the digits, then the emoji in its own span
      const s = document.createElement("span"); s.className = "rapid-bot"; s.textContent = bot;
      one.replaceChildren(t.slice(0, t.length - bot.length), s);
    } else one.textContent = t;
    one.hidden = !n;
    out.push({ name, h, b, c, one, n, ag, nm: pick("activeName") });
  }
  document.body.appendChild(gal);
  const r = (e) => { const x = e.getBoundingClientRect(); return { l: x.left, t: x.top, r: x.right, b: x.bottom, w: x.width, h: x.height }; };
  // Does a badge cover any of the bolt's drawn glyph (fill when on, stroke always)? Sampled inside the
  // badge's rounded box, each point taken into the svg's own units.
  const onGlyph = (badge, b) => {
    if (!badge || badge.hidden) return false;
    const p = b.querySelector("path"), svg = b.querySelector("svg"), m = svg.getScreenCTM().inverse();
    const x = badge.getBoundingClientRect(), rad = x.height / 2, filled = getComputedStyle(svg).fill !== "none";
    for (let px = x.left; px <= x.right; px += 0.5) for (let py = x.top; py <= x.bottom; py += 0.5) {
      const cx = Math.min(Math.max(px, x.left + rad), x.right - rad), cy = x.top + rad;
      if (Math.hypot(px - cx, py - cy) > rad) continue; // outside the rounded ends
      const q = new DOMPoint(px, py).matrixTransform(m);
      if (p.isPointInStroke(q) || (filled && p.isPointInFill(q))) return true;
    }
    return false;
  };
  return out.map(({ name, h, b, c, one, n, ag, nm }) => {
    const sibs = [...h.children].filter((e) => e !== b && !e.contains(b) && getComputedStyle(e).display !== "none" && e.getBoundingClientRect().width > 0);
    const left = sibs.filter((e) => e.getBoundingClientRect().right <= b.getBoundingClientRect().left).pop();
    const right = sibs.find((e) => e.getBoundingClientRect().left >= b.getBoundingClientRect().right);
    const cs = getComputedStyle(one);
    const botEl = one.querySelector(".rapid-bot");
    let glyph = null; // the emoji's drawn box (its text range), not the span's line box
    if (botEl && !one.hidden) { const rg = document.createRange(); rg.selectNodeContents(botEl); glyph = r(rg); }
    const acs = getComputedStyle(ag), ccs = getComputedStyle(c);
    let nx = nm.nextElementSibling; // the control after the name (the name's box itself does not clip)
    while (nx && (getComputedStyle(nx).display === "none" || !nx.getBoundingClientRect().width)) nx = nx.nextElementSibling;
    return { name, n, nameText: r(nm.querySelector(".an-text")), afterName: nx ? r(nx) : null, agent: ag.hidden ? null : r(ag), agentText: ag.hidden ? "" : ag.textContent, agentBg: acs.backgroundColor, agentColor: acs.color, agentFont: acs.font, countBg: ccs.backgroundColor,
      countOnGlyph: onGlyph(c, b), agentOnGlyph: onGlyph(ag, b), header: r(h), btn: r(b), path: r(b.querySelector("path")), count: c.hidden ? null : r(c), one: one.hidden ? null : r(one), bot: botEl && !one.hidden ? r(botEl) : null, glyph,
      text: one.hidden ? "" : one.textContent, radius: parseFloat(cs.borderTopLeftRadius), oneFont: cs.font, countFont: getComputedStyle(c).font,
      oneBg: cs.backgroundColor, oneColor: cs.color, left: left ? r(left) : null, right: right ? r(right) : null };
  });
})()`;

await cdp("Page.enable");
await cdp("Runtime.enable");
const WIDTHS = [[320, true], [390, true], [820, true], [1280, false]];
for (const [w, mobile] of WIDTHS) {
  await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: 900, deviceScaleFactor: 2, mobile });
  await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
  check(`${w}: the app is up`, await waitFor(`!!document.getElementById("rapidFireBtn") && !!window.__fv`, 20000));
  await sleep(400);
  const texts = {};
  for (const [, , , n] of STATES) if (n) texts[n] = text(n);
  const g = await ev(build(STATES).replace(JSON.stringify("__TEXT__"), JSON.stringify(texts)).replace(JSON.stringify("__BOT__"), JSON.stringify(BOT)));
  await sleep(150);
  const base = g[0].btn;
  for (const s of g) {
    const at = `${w} ${s.name}:`;
    check(`${at} the button keeps its size (36 x 44)`, Math.abs(s.btn.w - 36) < 0.5 && Math.abs(s.btn.h - 44) < 0.5, JSON.stringify(s.btn));
    check(`${at} the button keeps its place`, Math.abs(s.btn.l - base.l) < 0.5, `${s.btn.l} vs ${base.l}`);
    // Since Dec 16 (H-071) the total is alone at the bolt's top right and this agent's badge is at the
    // upper right of the agent's name; a count wider than the button grows the row past both sides.
    const wide = s.count && s.count.w > s.btn.w;
    if (s.count) {
      check(`${at} the count's top is the bubble's top`, Math.abs(s.count.t - s.btn.t) < 0.5, `count ${s.count.t} button ${s.btn.t}`);
      if (!wide) check(`${at} the count's right is the bubble's right (top right again since Dec 16)`, Math.abs(s.count.r - s.btn.r) < 0.5, `count ${s.count.r} button ${s.btn.r}`);
      check(`${at} the count stays inside the header`, s.count.t >= s.header.t, JSON.stringify([s.count, s.header]));
      check(`${at} the count keeps its 15px size and amber`, Math.abs(s.count.h - 15) < 0.5 && s.countBg === "rgb(242, 184, 75)", `${s.count.h} ${s.countBg}`);
      if (s.left && !wide) check(`${at} the count clear of the control to its left`, s.count.l >= s.left.r, `${s.count.l} < ${s.left.r}`);
      if (s.right && !wide) check(`${at} the count clear of the control to its right`, s.count.r <= s.right.l + 1, `${s.count.r} > ${s.right.l}`);
      if (s.count.w <= 19) check(`${at} the count clear of the bolt's glyph`, !s.countOnGlyph);
    }
    if (s.agent) {
      check(`${at} this agent's badge reads "${s.agentText}"`, !!s.agentText);
      check(`${at} it follows the agent's name`, s.agent.l >= s.nameText.r - 0.5, `${s.agent.l} vs name ${s.nameText.r}`);
      check(`${at} at the top of the name's line`, s.agent.t <= s.nameText.t + 0.5 && s.agent.b > s.nameText.t, `${s.agent.t} vs name ${s.nameText.t}`);
      check(`${at} inside the header, clear of the control after the name`, s.agent.t >= s.header.t && (!s.afterName || s.agent.r <= s.afterName.l), JSON.stringify([s.agent, s.afterName, s.header]));
      check(`${at} same size and font as the count`, Math.abs(s.agent.h - 15) < 0.5 && s.agentFont === g[0].countFont, `${s.agent.h} ${s.agentFont}`);
      check(`${at} lighter than the count, dark text`, s.agentBg === "rgb(230, 233, 239)" && s.agentColor === "rgb(15, 17, 21)", `${s.agentBg} ${s.agentColor}`);
      if (s.count) check(`${at} the two badges do not touch`, s.count.r <= s.agent.l || s.agent.r <= s.count.l || s.agent.b <= s.count.t || s.count.b <= s.agent.t, JSON.stringify([s.count, s.agent]));
    }
    if (s.one) {
      check(`${at} the pill reads "${text(s.n)}"`, s.text === text(s.n), s.text);
      check(`${at} the pill is below the bolt's drawn path`, s.one.t >= s.path.b, `pill top ${s.one.t} bolt bottom ${s.path.b}`);
      check(`${at} the pill inside the header`, s.one.b <= s.header.b - 1 && s.one.l >= s.header.l, JSON.stringify([s.one, s.header]));
      // With the emoji instead of the word (Dec 9 12:50 PM) the pill fits the 36px button up to two
      // digits and never reaches a neighbour ("2 agents" was about 50px, past the 6px phone gaps).
      const over = Math.max(s.left ? s.left.r - s.one.l : 0, s.right ? s.one.r - s.right.l : 0);
      check(`${at} the pill clear of its neighbours (over by ${Math.max(0, over).toFixed(1)}px)`, over <= 0, `${over}`);
      if (s.n < 100) check(`${at} the pill within the button's width (${s.one.w.toFixed(1)} <= 36)`, s.one.w <= s.btn.w + 0.01, `${s.one.w}`);
      check(`${at} the pill keeps its 15px height`, Math.abs(s.one.h - 15) < 0.5, `${s.one.h}`);
      check(`${at} the robot emoji is drawn`, !!s.bot && !!s.glyph && s.glyph.w >= 8, JSON.stringify([s.bot, s.glyph]));
      if (s.glyph) {
        check(`${at} the emoji inside the pill (not clipped)`, s.glyph.t >= s.one.t - 0.5 && s.glyph.b <= s.one.b + 0.5 && s.glyph.r <= s.one.r && s.glyph.l >= s.one.l, JSON.stringify([s.glyph, s.one]));
        const mid = (s.glyph.t + s.glyph.b) / 2 - (s.one.t + s.one.b) / 2;
        check(`${at} the emoji centred on the pill (off by ${mid.toFixed(2)}px)`, Math.abs(mid) <= 1, `${mid}`);
      }
      check(`${at} a pill: fully rounded ends`, s.radius >= s.one.h / 2 - 0.01, `radius ${s.radius} height ${s.one.h}`);
      check(`${at} the pill's font and colours are the count's`, s.oneFont === g[0].countFont, `${s.oneFont} vs ${g[0].countFont}`);
      if (s.count) check(`${at} the pill and the count do not touch`, s.one.t >= s.count.b || s.one.r <= s.count.l, JSON.stringify([s.one, s.count]));
    }
    console.log(`     ${at} agent ${JSON.stringify(s.agent)} onGlyph ${s.countOnGlyph}/${s.agentOnGlyph}`);
    console.log(`     ${at} btn ${JSON.stringify(s.btn)} path.b ${s.path.b.toFixed(1)} count ${JSON.stringify(s.count)} pill ${JSON.stringify(s.one)} glyph ${JSON.stringify(s.glyph)} left.r ${s.left?.r} right.l ${s.right?.l} header.b ${s.header.b}`);
  }
  // The Sessions list open (phone): no agent is shown, so only the total.
  const listOpen = await ev(`(() => { document.body.classList.add("roster-open"); const g = document.querySelector(".bb-gallery"); const a = g.querySelector('[data-was="rapidAgentCount"]'), c = g.querySelector('[data-was="rapidCount"]'); const out = { agent: getComputedStyle(a).display, count: getComputedStyle(c).display }; document.body.classList.remove("roster-open"); return out; })()`);
  check(`${w}: with the Sessions list open only the total shows`, listOpen.agent === "none" && listOpen.count !== "none", JSON.stringify(listOpen));
  if (TAG) {
    const first = g[0], last = g[g.length - 1];
    const x = Math.max(0, first.btn.l - 110), y = first.header.t, wd = Math.min(w - x, 36 + 220), ht = last.header.b - first.header.t;
    const s = await cdp("Page.captureScreenshot", { format: "png", clip: { x, y, width: wd, height: ht, scale: 2 } });
    writeFileSync(join(SHOTS, `bolt-badges-${TAG}-${w}.png`), Buffer.from(s.result.data, "base64"));
    console.log(`     wrote bolt-badges-${TAG}-${w}.png`);
  }
}

console.log(fails ? `\n${fails} FAILED` : "\nall ok");
process.exit(fails ? 1 : 0);
