// extensions.js: the page's extension loader and registry (extensions/README.md).
//
// An extension's page module is extensions/<name>/web/index.js, served by the bridge at
// /x/<name>/index.js and listed by GET api/extensions ({loaded, errors, web: [urls]}). At start the
// page calls loadExtensions(): it reads that list, imports each module and calls its
// register(api). The list round waits for extensionsReady before it first runs; boot never waits
// for it, and a missing, slow or broken extension only leaves its own additions out (each failure
// is logged as "extensions-error" and kept in extensionErrors()). With no extension the product
// works as it is: the only list feed is the built-in one (listround.js "todos").
//
// The API an extension's register(api) is given:
//   api.name                        the extension's name (from its URL, /x/<name>/...)
//   api.listFeed(name, hooks)       the page side of a list feed the bridge serves under the same name
//                                   (GET api/listround <name>). Hooks, all optional:
//     tag: string                   the item's tag: its said-wrapper "[<tag> <id>] said: <words>"
//                                   (presented.js), its presented kind and its coloured bolt's kind
//                                   (kindcounts.js). Default: the feed's name.
//     loopKind: string              its items' kind as named to an agent asked to prepare them
//                                   (liveround.js listStops). Default: tag.
//     section: string               the open loops list's section title (app.js). Default: the name.
//     start: string                 that section's Start row label. Default: "Start".
//     agent: string                 the agent named on its rows when the item is not a fleet loop
//                                   (loopslist.js feedRows). Default: the feed's own `agent`.
//     rowLine(item) -> string       the line shown on its rows. Default: item.line.
//     color: string                 the CSS colour of its coloured bolt on an agent's row (app.js
//                                   paintRowLoops). Default: none (the .s-kind-<tag> rule, if any).
//     order: number                 where its bolt stands (lower: further left) and its turn in a
//                                   woven pass (listmix.js). Default 0; ties keep registration order.
//     title(item, clip) -> string   the item's short title in a prepare message (liveround.js
//                                   listStops; clip(text, max) shortens). Default: item.title.
//     batch(feed) -> number         items read in one batch of the list round before "more" (the
//                                   feed object as the bridge sent it). Default: all of them.
//     lines(item, base) -> lines    what is said for an item, [{text, part, copy?}], in order. base:
//                                   the product's own ([{text: item.line, part: "line"}]). Called
//                                   before every reading of the item (listround.js itemLines).
//     parts: string[]               line parts besides "line" that are the item itself: heard to
//                                   their end they are remembered ({id, hash, part}) until his next
//                                   words (ctx.heard in decide), and shown they present the item
//                                   joined to its line (presented.js fromListLine).
//     answer(raw, {item, askDay, now}) -> {decision, arg?} | null
//                                   his words at an item of this feed as one decision; null: not
//                                   understood (asked again once). askDay: ctx.askDay(true) was
//                                   called for this item. Default: stop, skip, repeat, more only.
//     decide(d, ctx) -> boolean     a decision other than stop, skip, repeat and more: true when the
//                                   hook dealt with it; false or absent: it is posted (POST
//                                   api/listround/answer) and the round goes on. ctx:
//                                     item, text, voice (spoken, not typed), heard, now
//                                     post(d, {heard}) -> Promise<boolean>   the answer to the bridge
//                                     next(why?)       on to the next item
//                                     say(lines)       speak lines ({text, part}) for this item
//                                     answer()         wait for his answer (no line)
//                                     askDay(on)       his next words may be a day (answer's askDay)
//                                     arm({decision, line, recheck(fresh) -> {ok, why}, ms,
//                                          cancelLine})
//                                                      an armed action with a spoken undo: the
//                                                      round reads the feed again, recheck(the item
//                                                      as it is now) must pass, `line` is said, and
//                                                      once it was heard to its end the decision is
//                                                      posted after `ms` unless he speaks or presses
//                                                      anything first; cancelled, refused, cut or
//                                                      failed it says `cancelLine`. Leaving a stop
//                                                      cancels it, never posts it.
//                                     waitChange({id, hash, lines(item)})
//                                                      wait (polling the feed) for a new version of
//                                                      the item (another hash), then read lines(it);
//                                                      none in time: on to the next item
//                                     log(event, fields)   the client log (ids, never words)
//     body(item, d, {heard}) -> object   extra fields of its answer body (they win over the
//                                   product's: feed, id, decision, arg, heard "").
//     holdSaid: boolean             at a list stop, words that went on to his conversation also
//                                   hold the item out of the round (POST {feed, id, hash,
//                                   decision: "said"}).
//     postSaid: boolean             in the list round on its own, words it cannot place go to the
//                                   feed's agent as decision "said" (the built-in to-dos do).
//   api.prefAlias(from, to)         a value stored under the old page pref key `from` is read as
//                                   `to` while `to` has none (app.js prefs.get).
//   api.wrapper(tag)                "[<tag> <id>] said:" counts as tagged words (presented.js)
//                                   without a list feed of its own.
//   api.lib                         the product's pure helpers: normWords(text),
//                                   commonAnswer(raw) (stop, skip, repeat, more or null),
//                                   looksLikeDate(words), resolveDate(words, now), dateWords(iso)
//                                   (listround.js).
//   api.log(event, fields)          the client log.
// Node tests call registerExtension(mod, name) directly and reset() between cases.

const builtins = new Map(); // the product's own list feeds (listround.js): name -> hooks
const feeds = new Map(); // the extensions' list feeds: name -> hooks
const wrappers = new Set();
const aliases = new Map(); // old pref key -> new
const errors = [];
const loaded = [];
/** The product's helpers handed to extensions (filled by listround.js when it loads). */
export const lib = {};
export const provideLib = (o) => Object.assign(lib, o || {});

/** A product list feed (listround.js). Never replaced by an extension. */
export function builtinFeed(name, hooks = {}) {
  builtins.set(String(name), { ...hooks, name: String(name) });
}

/** An extension's list feed (see the header). A name the product owns is refused. */
export function listFeed(name, hooks = {}, from = "") {
  const n = String(name || "").trim();
  if (!n || builtins.has(n)) {
    errors.push({ name: from, error: `listFeed ${n || "(no name)"} refused` });
    return false;
  }
  feeds.set(n, { ...hooks, name: n, from });
  return true;
}

/** Every list feed's name, the product's first, in registration order. */
export const listFeeds = () => [...builtins.keys(), ...feeds.keys()];
/** A feed's hooks, or null when no feed of that name is registered. */
export const feedHooks = (name) => builtins.get(String(name)) || feeds.get(String(name)) || null;
/** A feed's item tag (its said-wrapper, presented kind and bolt kind). */
export const tagOf = (name) => feedHooks(name)?.tag || String(name || "");
/** A feed's items' loop kind as named to agents. */
export const loopKindOf = (name) => feedHooks(name)?.loopKind || tagOf(name);
/** The feed whose items carry tag, or "". */
export const feedOfTag = (tag) => listFeeds().find((f) => tagOf(f) === String(tag)) || "";
/** The feeds in bolt order (order, then registration order). */
export const feedsByOrder = () =>
  listFeeds()
    .map((f, i) => ({ f, i, o: Number(feedHooks(f)?.order) || 0 }))
    .sort((a, b) => a.o - b.o || a.i - b.i)
    .map((x) => x.f);
/** The said-wrapper tags: every feed's tag, then the extra wrappers. */
export const wrapperTags = () => [...new Set([...listFeeds().map(tagOf), ...wrappers])];

export function prefAlias(from, to) {
  if (from && to && from !== to) aliases.set(String(from), String(to));
}
/** The old keys read as key (prefAlias), newest registration last. */
export const aliasesOf = (key) => [...aliases].filter(([, to]) => to === key).map(([from]) => from);

export const extensionErrors = () => [...errors];
export const extensionsLoaded = () => [...loaded];

let logFn = () => {};

/** Calls mod.register(api) for an extension named name; never throws. */
export function registerExtension(mod, name = "") {
  const n = String(name || "");
  const api = {
    name: n,
    lib,
    listFeed: (f, hooks) => listFeed(f, hooks, n),
    prefAlias,
    wrapper: (tag) => tag && wrappers.add(String(tag)),
    log: (ev, f) => logFn(ev, f),
  };
  try {
    if (typeof mod?.register !== "function") throw new Error("no register(api)");
    mod.register(api);
    loaded.push(n);
    return true;
  } catch (err) {
    errors.push({ name: n, error: String(err?.message || err).slice(0, 200) });
    logFn("extensions-error", { name: n, error: String(err?.message || err).slice(0, 120) });
    return false;
  }
}

/** Every extension registration forgotten (tests). */
export function reset() {
  feeds.clear();
  wrappers.clear();
  aliases.clear();
  errors.length = 0;
  loaded.length = 0;
}

let ready = null;
let release = () => {};
/** Resolves once the extensions listed at start were imported and registered (or failed). */
export const extensionsReady = new Promise((r) => (release = r));

/** The extension's name from its URL (/x/<name>/...). */
export const nameOfUrl = (u) => (String(u || "").match(/(?:^|\/)x\/([^/]+)\//) || [])[1] || "";

/** Read api/extensions and register every listed page module; resolves extensionsReady. Never
 *  throws; resolves after timeoutMs at the latest (a late module still registers when it comes). */
export function loadExtensions({ fetcher = (...a) => fetch(...a), importer = (u) => import(u), base = globalThis.document?.baseURI || "", log = () => {}, timeoutMs = 5000 } = {}) {
  if (ready) return ready;
  logFn = log;
  const run = (async () => {
    let list = null;
    try {
      const r = await fetcher("api/extensions", { cache: "no-store" });
      list = r.ok ? await r.json() : null;
    } catch (err) {
      log("extensions-error", { name: "", error: String(err?.message || err).slice(0, 120) });
    }
    const urls = Array.isArray(list?.web) ? list.web.filter((u) => typeof u === "string" && u) : [];
    for (const u of urls) {
      const name = nameOfUrl(u);
      try {
        const href = base ? new URL(u.replace(/^\/+/, ""), base).href : u;
        registerExtension(await importer(href), name);
      } catch (err) {
        errors.push({ name, error: String(err?.message || err).slice(0, 200) });
        log("extensions-error", { name, error: String(err?.message || err).slice(0, 120) });
      }
    }
    log("extensions-loaded", { loaded: [...loaded], errors: errors.length, feeds: listFeeds() });
  })().catch(() => {});
  const late = new Promise((r) => setTimeout(r, timeoutMs)?.unref?.());
  ready = Promise.race([run, late]).then(() => release());
  return ready;
}
