// node web/tests/bootretry.test.mjs: index.html's classic boot script loads the page again when a
// module of the app could not be fetched (Dec 9, 7:26 PM: 24 modules answered 500 right after a
// bridge restart and that page never started), and (Dec 10, I-071) whenever the app has not
// started 12 s after load, for good, spaced a minute or more. Runs the real inline script with fakes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { stallGapMs, STALL_KEY } from "../stallwatch.js";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const classic = html.match(/<script>([\s\S]*?)<\/script>/)[1];
assert.match(html, /<script>[\s\S]*?<\/script>\s*<script type="module" src="app\.js"><\/script>/,
  "the boot script comes before the app module, so it hears the module's error");
assert.match(html, /<span id="netPill" class="net-pill" hidden>reconnecting<\/span>/, "the existing pill, its approved word");
assert.match(html, /<div id="linkBanner" class="link-banner"/, "the existing link banner");
assert.match(classic, /"fleetvoice\.stallReload"/, "the same streak key as stallwatch.js");
assert.equal(STALL_KEY, "fleetvoice.stallReload");

const NOT_STARTED = "The app did not start. Pull down to reload; if it persists, tell the operator.";
const QUICK = [1500, 3000, 6000, 12000];

/** One page load: the classic script run against a fresh window that shares sessionStorage. */
function boot(storage, { clock = { t: 1_000_000 }, health = "ok", native = null, typed = "", local = {} } = {}) {
  const listeners = {};
  const docListeners = {};
  let timers = [];
  let nextId = 1;
  const toasts = [];
  const logged = [];
  const pill = { hidden: true };
  const banner = { hidden: true, textContent: "" };
  const field = { value: typed };
  const box = { children: [], appendChild(el) { toasts.push(el.textContent); this.children.push(el); }, get firstChild() { return { remove() {} }; } };
  const page = { reloads: 0, recovers: [] };
  const win = {
    addEventListener: (t, fn) => ((listeners[t] ||= []).push(fn)),
    __fvBooted: false,
    fvNative: native ? { recoverNetwork: (why) => (page.recovers.push(why), Promise.resolve(native === "ok")) } : undefined,
  };
  const doc = {
    visibilityState: "visible",
    addEventListener: (t, fn) => ((docListeners[t] ||= []).push(fn)),
    getElementById: (id) => (id === "toasts" ? box : id === "netPill" ? pill : id === "linkBanner" ? banner : id === "typeInput" ? field : null),
    createElement: () => ({ addEventListener() {}, remove() {}, textContent: "", className: "" }),
  };
  const ctx = {
    window: win,
    document: doc,
    sessionStorage: {
      getItem: (k) => (k in storage ? storage[k] : null),
      setItem: (k, v) => { storage[k] = String(v); },
      removeItem: (k) => { delete storage[k]; },
    },
    localStorage: {
      getItem: (k) => (k in local ? local[k] : null),
      setItem: (k, v) => { local[k] = String(v); },
    },
    location: { reload: () => { page.reloads++; } },
    fetch: (url, opts) => {
      if (url === "api/clientlog") {
        logged.push({ url, body: JSON.parse(opts.body) });
        return health === "down" ? Promise.reject(new Error("down")) : Promise.resolve({ ok: true });
      }
      return health === "ok" ? Promise.resolve({ ok: true }) : Promise.reject(new Error("timed out"));
    },
    AbortController: class { constructor() { this.signal = {}; } abort() {} },
    setTimeout: (fn, ms) => { const id = nextId++; timers.push({ id, fn, ms, at: clock.t + ms }); return id; },
    clearTimeout: (id) => { timers = timers.filter((t) => t.id !== id); },
    setInterval: () => 0,
    console: { error() {} },
    Date: { now: () => clock.t },
    JSON, String, Math, Promise, Boolean, Array,
  };
  vm.runInNewContext(classic, ctx);
  const fire = (type, ev) => (listeners[type] || []).forEach((fn) => fn(ev));
  const fireDoc = (type) => (docListeners[type] || []).forEach((fn) => fn());
  /** Run the timers due by now + ms (in order), moving the clock; settle promises after each. */
  const advance = async (ms) => {
    const end = clock.t + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const t = timers[0];
      if (!t || t.at > end) break;
      timers.shift();
      clock.t = Math.max(clock.t, t.at);
      t.fn();
      for (let i = 0; i < 5; i++) await Promise.resolve();
    }
    clock.t = end;
  };
  const pending = () => timers.map((t) => t.ms);
  return { win, doc, pill, banner, toasts, logged, page, fire, fireDoc, advance, pending, clock, local };
}

const moduleError = { target: { tagName: "SCRIPT", type: "module", src: "http://h/v/abc/app.js" } };

{ // a failed module: "reconnecting", a reload after a short wait, growing each time (unchanged)
  const storage = {};
  const clock = { t: 1_000_000 };
  for (let i = 0; i < 4; i++) {
    const p = boot(storage, { clock });
    p.fire("error", moduleError);
    assert.equal(p.pill.hidden, false, `try ${i + 1}: the reconnecting pill shows`);
    assert.deepEqual(p.toasts, [], "no error line while it tries again");
    p.fire("error", moduleError); // a second error event in the same load: one reload only
    await p.advance(QUICK[i] - 1);
    assert.equal(p.page.reloads, 0, `try ${i + 1}: not before ${QUICK[i]} ms`);
    await p.advance(1);
    assert.equal(p.page.reloads, 1, `try ${i + 1}: one reload at ${QUICK[i]} ms`);
    await p.advance(20000); // the stall watch stays quiet while that reload is coming (inside the 3 min window)
    assert.equal(p.page.reloads, 1);
    assert.deepEqual(p.toasts, []);
    assert.equal(p.logged[0].body.events[0].ev, "boot-module-failed");
    assert.equal(p.logged[0].body.events[0].src, "app.js");
    assert.equal(p.logged[0].url, "api/clientlog", "relative: the page's /v/<hash>/ base");
  }
  // After the four quick tries: the plain line, and (new) it does not give up for good.
  const last = boot(storage, { clock });
  last.fire("error", moduleError);
  assert.ok(last.toasts.includes(NOT_STARTED), "the line it always showed");
  assert.equal(last.logged[0].body.events[0].giveUp, true);
  await last.advance(11999);
  assert.equal(last.page.reloads, 0, "no reload before the 12 s stall look");
  await last.advance(1);
  assert.equal(last.page.reloads, 1, "the stall watch loads the page again (Dec 10: never dead for good)");
  assert.equal(last.banner.textContent, "Reconnecting to the Mac");
  assert.equal(last.banner.hidden, false);
  assert.equal(JSON.parse(storage[STALL_KEY]).n, 1);
}

{ // a page that starts clears the count, so a later failure gets its tries again
  const storage = {};
  const a = boot(storage);
  a.fire("error", moduleError);
  assert.ok(storage["fleetvoice.bootRetry"]);
  const b = boot(storage);
  b.win.__fvBooted = true;
  await b.advance(60000);
  assert.equal(storage["fleetvoice.bootRetry"], undefined, "booted: the count is cleared");
  assert.deepEqual(b.toasts, []);
  assert.equal(b.page.reloads, 0, "a started app is the app's own business (app.js stall watch)");
  assert.equal(b.logged.length, 0);
}

{ // a count older than the window starts over
  const storage = { "fleetvoice.bootRetry": JSON.stringify({ first: Date.now() - 10 * 60 * 1000, n: 4 }) };
  const p = boot(storage, { clock: { t: Date.now() } });
  p.fire("error", moduleError);
  await p.advance(1500);
  assert.equal(p.page.reloads, 1, "an old count does not stop a new try");
}

{ // a page that is already running never reloads for a late module error; images and plain errors as before
  const p = boot({});
  p.win.__fvBooted = true;
  p.fire("error", moduleError);
  p.fire("error", { target: { tagName: "IMG" } });
  assert.deepEqual(p.toasts, []);
  p.fire("error", { target: null, message: "x is undefined", filename: "a/app.js", lineno: 3 });
  assert.deepEqual(p.toasts, ["Something went wrong. Reload if the app acts oddly."]);
  await p.advance(60000);
  assert.equal(p.page.reloads, 0);
}

{ // Dec 10: no module failed, the app never started (a module hanging on a dead connection):
  // at 12 s the banner, a look at the Mac, and a reload; logged.
  const storage = {};
  const p = boot(storage);
  await p.advance(5000);
  assert.deepEqual(p.toasts, [], "no early 'did not start' line any more: the 12 s watch says reconnecting");
  await p.advance(6999);
  assert.equal(p.page.reloads, 0);
  await p.advance(1);
  assert.equal(p.page.reloads, 1);
  assert.equal(p.banner.textContent, "Reconnecting to the Mac");
  const ev = p.logged.find((l) => l.body.events[0].ev === "boot-stall").body.events[0];
  assert.equal(ev.why, "load");
  assert.equal(ev.reachable, true);
  assert.equal(ev.n, 0);
}

{ // backoff: reloads in a row are spaced 1, 2, 4, 5, 5 minutes; never faster than once a minute
  const storage = {};
  const clock = { t: 5_000_000 };
  const reloadsAt = [];
  for (let i = 0; i < 6; i++) {
    const p = boot(storage, { clock });
    for (let s = 0; s < 400 && p.page.reloads === 0; s++) await p.advance(1000);
    assert.equal(p.page.reloads, 1, `load ${i + 1} reloads in the end`);
    reloadsAt.push(clock.t);
  }
  const gaps = reloadsAt.slice(1).map((t, i) => t - reloadsAt[i]);
  for (const [i, g] of gaps.entries()) {
    assert.ok(g >= stallGapMs(i + 1), `gap ${i + 1} is ${g} ms, at least ${stallGapMs(i + 1)}`);
    assert.ok(g >= 60000, "never faster than about once a minute");
    assert.ok(g <= stallGapMs(i + 1) + 13000, `gap ${i + 1} is not much longer than its rule`);
  }
  assert.equal(stallGapMs(5), 300000, "capped at 5 minutes");
}

{ // the Mac does not answer: no reload into an error page; it looks again every 15 s, and the
  // log line waits in the backlog for app.js to send
  const p = boot({}, { health: "down" });
  await p.advance(12000);
  assert.equal(p.page.reloads, 0);
  assert.ok(p.pending().includes(15000), "looks again in 15 s");
  const kept = JSON.parse(p.local["fleetvoice.logBacklog"] || "[]");
  assert.equal(kept[0].ev, "boot-stall");
  assert.equal(kept[0].reachable, false);
}

{ // the Mac app: a fresh network process and page from the shell, even when the Mac did not answer
  const p = boot({}, { health: "down", native: "ok" });
  await p.advance(12000);
  assert.deepEqual(p.page.recovers, ["boot-stall"]);
  assert.equal(p.page.reloads, 0, "the shell reloads, the page does not");
  const old = boot({}, { native: "no" }); // a shell that could not: the page reloads itself
  await old.advance(12000);
  assert.equal(old.page.reloads, 1);
}

{ // never with text in the message field; a hidden page waits for the return
  const p = boot({}, { typed: "half a message" });
  await p.advance(60000);
  assert.equal(p.page.reloads, 0, "unsent text holds it");
  const h = boot({});
  h.doc.visibilityState = "hidden";
  await h.advance(60000);
  assert.equal(h.page.reloads, 0, "hidden: no reload");
  h.doc.visibilityState = "visible";
  h.fireDoc("visibilitychange");
  await h.advance(10);
  assert.equal(h.page.reloads, 1, "back in the window: at once");
}

{ // an online event after the first 12 s looks at once; before it, the 12 s look stands
  const storage = {};
  const p = boot(storage, { health: "down" });
  await p.advance(12000); // unreachable: next look in 15 s
  p.fire("online");
  await p.advance(10);
  assert.equal(p.logged.filter((l) => l.body.events[0].ev === "boot-stall").length + JSON.parse(p.local["fleetvoice.logBacklog"] || "[]").length >= 2, true, "online looked again at once");
}

console.log("bootretry ok");
