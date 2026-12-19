// images.js: images an agent's reply made or pointed to (bridge images.py: screenshots, plots,
// generated pictures, images it read). Thumbnails sit in the reply bubble in fixed square
// boxes, so the transcript never jumps as they load; a tap opens a full-screen viewer with
// pinch zoom and pan, swipe between that reply's images, tap or swipe down to close, and
// "Copy path". The bridge serves them only by an opaque token it minted for this session.
// Older bridges send no images: nothing here runs.

export const SHOW = 12; // thumbnails per reply; the rest behind a tappable "and N more"
export const MIN_SCALE = 1;
export const MAX_SCALE = 6;

// ---------- pure helpers (node tested) ----------
export const clampScale = (s) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, Number.isFinite(s) ? s : 1));

/** Pinch: the image point under the starting midpoint stays under the fingers' midpoint.
 *  start {scale, tx, ty, dist, mx, my} (midpoint relative to the stage centre); now {dist, mx, my}. */
export function pinchTo(start, now) {
  const scale = clampScale(start.scale * (now.dist / Math.max(1, start.dist)));
  const ix = (start.mx - start.tx) / start.scale;
  const iy = (start.my - start.ty) / start.scale;
  return { scale, tx: now.mx - ix * scale, ty: now.my - iy * scale };
}

/** Keep a zoomed image covering the stage: pan is limited to the overflow on each side. */
export function clampPan(tx, ty, scale, w, h) {
  const mx = Math.max(0, ((scale - 1) * w) / 2);
  const my = Math.max(0, ((scale - 1) * h) / 2);
  return { tx: Math.min(mx, Math.max(-mx, tx)), ty: Math.min(my, Math.max(-my, ty)) };
}

/** What a one-finger gesture meant when it ended: "tap", "next", "prev", "close" or null. */
export function gestureEnd({ dx, dy, dt, scale = 1 }) {
  const still = Math.hypot(dx, dy) < 10;
  if (still && dt < 400) return "tap";
  if (scale > 1.01) return null; // zoomed: a drag pans
  if (dy > 90 && dy > Math.abs(dx) * 1.2) return "close";
  if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.2) return dx < 0 ? "next" : "prev";
  return null;
}

/** "and 3 more" for a reply with more than SHOW images; "" otherwise. */
export function moreLabel(n, show = SHOW) {
  return n > show ? `and ${n - show} more` : "";
}

/** Placeholder words for an image that would not load. */
export function failText(img, status) {
  if (img?.machine && (status == null || status === 502 || status === 0)) return `Image on ${img.machine} could not be loaded`;
  if (status === 413) return "Image is too large to show";
  return "Image could not be loaded";
}

/** A token the bridge no longer knows (one minted before a restart, kept in the page or its
 *  history cache): the same URL can never load, so the history is asked for again instead. */
export const staleToken = (status, detail) => status === 404 && detail === "unknown image";

/** Event the page answers by reading the open chat's history again in full (fresh tokens). */
export const STALE_EVENT = "agent-images-stale";

/** Tokens already in a bubble's strip (a repeated "images" event changes nothing). */
export function sameImages(a, b) {
  return a.length === b.length && a.every((x, i) => x.token === b[i].token);
}

// ---------- thumbnails in a reply bubble ----------
/** Put a reply's images in its bubble (replacing an earlier strip of them), above its time. */
export function attachImages(bubble, images, { doc = document, copy } = {}) {
  const list = (images || []).filter((x) => x && x.token && x.thumb);
  if (!bubble || !list.length) return null;
  const old = bubble.querySelector(":scope > .agent-imgs:not(.agent-sent)");
  if (old?._images && sameImages(old._images, list)) return old;
  const strip = doc.createElement("div");
  strip.className = "att-strip agent-imgs"; // .att-strip: never part of the bubble's spoken text
  strip._images = list;
  list.slice(0, SHOW).forEach((img, i) => strip.append(thumbTile(doc, list, i, copy)));
  const more = moreLabel(list.length);
  if (more) {
    const b = doc.createElement("button");
    b.type = "button";
    b.className = "aimg-more";
    b.textContent = more;
    b.addEventListener("click", (e) => (e.stopPropagation(), openViewer(list, SHOW, { doc, copy })));
    strip.append(b);
  }
  const ts = bubble.querySelector(":scope > .ts");
  if (old) old.replaceWith(strip);
  else if (ts) ts.before(strip);
  else bubble.append(strip);
  return strip;
}

// ---------- files an agent sent on purpose ----------
// Claude Code's SendUserFile and the fleet's publish_file (bridge images.py sent_group): shown
// where they were sent in the reply, in the same boxes and viewer as the images above, a file
// that is not an image as the same chip his own attached files get (attach.js .att-chip), and
// the caption (the agent's own words) under them. One strip per send.

/** Rows the page can draw: images with a thumb, files with a url. */
export function sentParts(group) {
  const images = (group?.images || []).filter((x) => x && x.token && x.thumb);
  const files = (group?.files || []).filter((x) => x && x.token && x.url);
  return { images, files, caption: typeof group?.caption === "string" ? group.caption.trim() : "" };
}

/** Where a send's strip goes in its bubble: "top" (before the words) or "end" (after them). */
export const sentAt = (group) => (group?.at === "end" ? "end" : "top");

/** Put one send in a bubble. The same send again (by its call id) replaces its strip. */
export function attachSent(bubble, group, { doc = document, copy, at = sentAt(group) } = {}) {
  const { images, files, caption } = sentParts(group);
  if (!bubble || (!images.length && !files.length)) return null;
  const key = String(group.call || images.concat(files).map((x) => x.token).join(","));
  const old = [...bubble.querySelectorAll(":scope > .agent-sent")].find((x) => x.dataset.call === key);
  const strip = doc.createElement("div");
  strip.className = "att-strip agent-imgs agent-sent"; // .att-strip: never part of the bubble's spoken text
  strip.dataset.call = key;
  strip.dataset.at = at;
  strip._images = images;
  images.slice(0, SHOW).forEach((img, i) => strip.append(thumbTile(doc, images, i, copy)));
  const more = moreLabel(images.length);
  if (more) {
    const b = doc.createElement("button");
    b.type = "button";
    b.className = "aimg-more";
    b.textContent = more;
    b.addEventListener("click", (e) => (e.stopPropagation(), openViewer(images, SHOW, { doc, copy })));
    strip.append(b);
  }
  for (const f of files) {
    const chip = doc.createElement("a");
    chip.className = "att-chip";
    chip.href = f.url;
    chip.target = "_blank";
    chip.rel = "noopener";
    chip.textContent = f.name || "file";
    chip.title = f.path || f.name || "";
    for (const ev of ["pointerdown", "touchstart"]) chip.addEventListener(ev, (e) => e.stopPropagation(), { passive: true });
    chip.addEventListener("click", (e) => e.stopPropagation());
    strip.append(chip);
  }
  if (caption) {
    const c = doc.createElement("div");
    c.className = "aimg-caption";
    c.textContent = caption;
    strip.append(c);
  }
  if (old) old.replaceWith(strip);
  else if (at === "top") {
    const lead = [...bubble.querySelectorAll(":scope > .who, :scope > .src-tag, :scope > .agent-sent[data-at=top]")].pop();
    if (lead) lead.after(strip);
    else bubble.prepend(strip);
  } else {
    const ts = bubble.querySelector(":scope > .ts");
    if (ts) ts.before(strip);
    else bubble.append(strip);
  }
  return strip;
}

/** A bubble's sent strips, taken out before its words are drawn again (keepSent puts them back). */
export function takeSent(bubble) {
  const out = [...(bubble?.querySelectorAll(":scope > .agent-sent") || [])];
  out.forEach((x) => x.remove());
  return out;
}

/** Sent strips back in a bubble after its words were drawn again: "top" ones before the words
 *  (after its labels), "end" ones after them (before its time). */
export function keepSent(bubble, strips) {
  for (const s of strips || []) {
    if (s.dataset.at === "top") {
      const lead = [...bubble.querySelectorAll(":scope > .who, :scope > .src-tag, :scope > .agent-sent[data-at=top]")].pop();
      if (lead) lead.after(s);
      else bubble.prepend(s);
    } else {
      const ts = bubble.querySelector(":scope > .ts");
      if (ts) ts.before(s);
      else bubble.append(s);
    }
  }
}

function thumbTile(doc, list, i, copy) {
  const img = list[i];
  const tile = doc.createElement("div");
  tile.className = "aimg";
  const open = doc.createElement("button");
  open.type = "button";
  open.className = "aimg-open";
  open.title = img.name || "";
  open.setAttribute("aria-label", `Open image ${img.name || i + 1}`);
  const pic = doc.createElement("img");
  pic.alt = img.name || "image";
  pic.loading = "lazy";
  pic.decoding = "async";
  pic.draggable = false;
  pic.src = img.thumb;
  pic.addEventListener("load", () => tile.classList.add("loaded"));
  pic.addEventListener("error", () => showFail(doc, tile, img, () => {
    tile.replaceWith(thumbTile(doc, list, i, copy));
  }));
  open.append(pic);
  // Never a tap on the message (mark read, read-from-here, scrub): only the viewer.
  for (const ev of ["pointerdown", "touchstart"]) open.addEventListener(ev, (e) => e.stopPropagation(), { passive: true });
  open.addEventListener("click", (e) => {
    e.stopPropagation();
    openViewer(list, i, { doc, copy, from: open });
  });
  tile.append(open);
  return tile;
}

async function showFail(doc, tile, img, retry) {
  let status = 0;
  let detail = "";
  try {
    const r = await fetch(img.thumb, { cache: "no-store" });
    status = r.status;
    if (r.ok) status = 0;
    else detail = (await r.json().catch(() => ({})))?.detail || "";
  } catch {}
  // Dec 18 (Sketch2CNC's board renders): a deploy restarted the bridge and the tiles kept tokens
  // it no longer knew, Retry included. Such a tile asks the page for fresh ones by itself once,
  // and Retry asks again.
  const stale = staleToken(status, detail);
  const ask = (force) => doc.defaultView?.dispatchEvent(new CustomEvent(STALE_EVENT, { detail: { force } }));
  if (stale) ask(false);
  tile.classList.add("failed");
  tile.textContent = "";
  const box = doc.createElement("div");
  box.className = "aimg-fail";
  const t = doc.createElement("span");
  t.textContent = failText(img, status);
  const b = doc.createElement("button");
  b.type = "button";
  b.className = "aimg-retry";
  b.textContent = "Retry";
  b.addEventListener("click", (e) => (e.stopPropagation(), stale ? ask(true) : retry()));
  box.append(t, b);
  tile.append(box);
}

// ---------- save or share (Dec 17) ----------
// Dec 16, 3:35 PM: an agent's title image showed in his chat but he could not get it onto the phone.
// The viewer's Share button hands the picture to the phone's share sheet (Save Image, Messages, Files,
// AirDrop): an image an agent sent on purpose goes as its original file (v=orig), any other as the
// full view. Where no share sheet takes files (a desktop browser) it downloads instead.

/** The file name the picture is shared as: its own name with an extension that fits its type. */
export function shareName(name, type) {
  const ext = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp",
                "image/heic": "heic", "image/tiff": "tiff", "image/bmp": "bmp" }[type] || "";
  const base = String(name || "image").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 120) || "image";
  if (!ext || base.toLowerCase().endsWith(`.${ext}`) || (ext === "jpg" && /\.jpe?g$/i.test(base))) return base;
  return `${base.replace(/\.[a-z0-9]{2,5}$/i, "")}.${ext}`;
}

/** The address the Share button takes a picture from: a sent image's original, else its full view. */
export const shareUrl = (img) => img?.orig || img?.full || img?.thumb || "";

/** The picture's bytes for Share, fetched once per address (the viewer starts it when a picture
 *  shows, so his tap reaches the share sheet without a wait: iOS wants the share call close to the
 *  tap). Resolves to a Blob or null. */
export function fetchForShare(img, win = globalThis, cache = new Map()) {
  const url = shareUrl(img);
  if (!url) return Promise.resolve(null);
  if (!cache.has(url)) {
    const p = Promise.resolve()
      .then(() => win.fetch(url, { credentials: "same-origin" }))
      .then((r) => (r.ok ? r.blob() : null))
      .catch(() => null);
    p.then((b) => (p.blob = b));
    cache.set(url, p);
  }
  return cache.get(url);
}

/** Share (or download) one picture of the viewer. Returns "shared", "downloaded", "cancelled",
 *  "again" (the share sheet refused a call that came too long after the tap: the next tap goes)
 *  or "failed". win: the window (fetch, navigator, document, URL). */
export async function shareImage(img, win = globalThis, cache = new Map()) {
  const p = fetchForShare(img, win, cache);
  const blob = p.blob !== undefined ? p.blob : await p; // already here: no wait between tap and sheet
  if (!blob) return "failed";
  const name = shareName(img.name, blob.type);
  const nav = win.navigator;
  try {
    const file = new win.File([blob], name, { type: blob.type || "image/png" });
    if (nav?.canShare?.({ files: [file] }) && nav.share) {
      await nav.share({ files: [file] });
      return "shared";
    }
  } catch (e) {
    if (e?.name === "AbortError") return "cancelled"; // he closed the share sheet
    if (e?.name === "NotAllowedError") return "again";
  }
  try {
    const doc = win.document;
    const href = win.URL.createObjectURL(blob);
    const a = doc.createElement("a");
    a.href = href;
    a.download = name;
    doc.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => win.URL.revokeObjectURL(href), 60000);
    return "downloaded";
  } catch {
    return "failed";
  }
}

// ---------- the full-screen viewer ----------
let current = null;

/** Open the viewer on list[index]. Returns the viewer API (tests use it). */
export function openViewer(list, index = 0, { doc = document, copy, from = null } = {}) {
  current?.close();
  const win = doc.defaultView || globalThis;
  const reduce = () => Boolean(win.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  const root = doc.createElement("div");
  // .sheet: the app's edge swipe (switch session) and other gestures stand down while it is open.
  root.className = "sheet img-viewer";
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", "Image viewer");
  root.innerHTML =
    '<div class="iv-bar"><div class="iv-title"><span class="iv-name"></span><span class="iv-count"></span></div>' +
    '<button type="button" class="iv-share">Share</button>' +
    '<button type="button" class="iv-copy">Copy path</button>' +
    '<button type="button" class="iv-close" aria-label="Close">\u00d7</button></div>' +
    '<div class="iv-stage"><img class="iv-img" alt="" draggable="false"><div class="iv-msg" hidden></div></div>' +
    '<button type="button" class="iv-nav iv-prev" aria-label="Previous image">\u2039</button>' +
    '<button type="button" class="iv-nav iv-next" aria-label="Next image">\u203a</button>';
  const $ = (s) => root.querySelector(s);
  const stage = $(".iv-stage");
  const pic = $(".iv-img");
  const msg = $(".iv-msg");
  const v = { i: index, scale: 1, tx: 0, ty: 0, drag: 0, dragX: 0 };
  const shareCache = new Map(); // address -> the picture's bytes for Share (fetchForShare)

  const apply = (animate = false) => {
    pic.style.transition = animate && !reduce() ? "transform 160ms ease-out" : "none";
    pic.style.transform = `translate(${v.tx + v.dragX}px, ${v.ty + v.drag}px) scale(${v.scale})`;
    root.style.setProperty("--iv-fade", String(reduce() ? 1 : Math.max(0.35, 1 - Math.abs(v.drag) / 400)));
    root.dataset.scale = v.scale.toFixed(2);
  };
  const show = (i) => {
    v.i = (i + list.length) % list.length;
    Object.assign(v, { scale: 1, tx: 0, ty: 0, drag: 0, dragX: 0 });
    const img = list[v.i];
    msg.hidden = true;
    pic.hidden = false;
    pic.alt = img.name || "image";
    pic.src = img.full || img.thumb;
    $(".iv-name").textContent = img.name || "";
    $(".iv-count").textContent = list.length > 1 ? `${v.i + 1} of ${list.length}` : "";
    $(".iv-copy").hidden = !img.path;
    fetchForShare(img, win, shareCache); // ready before his tap on Share
    for (const b of root.querySelectorAll(".iv-nav")) b.hidden = list.length < 2;
    apply();
  };
  pic.addEventListener("error", () => {
    pic.hidden = true;
    msg.hidden = false;
    msg.textContent = failText(list[v.i], 502);
  });

  const close = () => {
    if (current !== api) return;
    current = null;
    doc.removeEventListener("keydown", onKey, true);
    root.remove();
    from?.focus?.({ preventScroll: true });
  };
  const zoomAt = (scale, mx = 0, my = 0) => {
    const r = stage.getBoundingClientRect();
    const p = pinchTo({ scale: v.scale, tx: v.tx, ty: v.ty, dist: 1, mx, my }, { dist: clampScale(scale) / v.scale, mx, my });
    Object.assign(v, p, clampPan(p.tx, p.ty, p.scale, r.width, r.height));
    apply(true);
  };
  const onKey = (e) => {
    const k = e.key;
    if (k === "Escape") close();
    else if (k === "ArrowRight") show(v.i + 1);
    else if (k === "ArrowLeft") show(v.i - 1);
    else if (k === "+" || k === "=") zoomAt(v.scale * 1.5);
    else if (k === "-") zoomAt(v.scale / 1.5);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  // Gestures: pointer events on the stage. Two fingers pinch; one finger pans when zoomed,
  // else swipes (sideways: next / previous, down: close); a still tap closes, a double tap zooms.
  const pts = new Map();
  let g = null;
  let tapTimer = null;
  let lastTap = 0;
  const center = (e) => {
    const r = stage.getBoundingClientRect();
    return { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 };
  };
  const pinchState = () => {
    const [a, b] = [...pts.values()];
    return { dist: Math.hypot(a.x - b.x, a.y - b.y), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
  };
  stage.addEventListener("pointerdown", (e) => {
    stage.setPointerCapture?.(e.pointerId);
    pts.set(e.pointerId, center(e));
    if (pts.size === 2) g = { pinch: { scale: v.scale, tx: v.tx, ty: v.ty, ...pinchState() }, moved: true };
    else if (pts.size === 1) g = { x: e.clientX, y: e.clientY, t0: performance.now(), tx: v.tx, ty: v.ty, moved: false };
  });
  stage.addEventListener("pointermove", (e) => {
    if (!pts.has(e.pointerId) || !g) return;
    pts.set(e.pointerId, center(e));
    const r = stage.getBoundingClientRect();
    if (g.pinch && pts.size >= 2) {
      const p = pinchTo(g.pinch, pinchState());
      Object.assign(v, p, clampPan(p.tx, p.ty, p.scale, r.width, r.height));
      return apply();
    }
    const dx = e.clientX - g.x;
    const dy = e.clientY - g.y;
    if (Math.hypot(dx, dy) > 10) g.moved = true;
    if (v.scale > 1.01) Object.assign(v, clampPan(g.tx + dx, g.ty + dy, v.scale, r.width, r.height));
    else if (!reduce()) {
      v.drag = dy > 0 && dy > Math.abs(dx) ? dy : 0; // the picture follows a swipe down
      v.dragX = Math.abs(dx) > Math.abs(dy) && list.length > 1 ? dx : 0;
    }
    apply();
  });
  const end = (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.delete(e.pointerId);
    if (!g) return;
    if (g.pinch) {
      if (pts.size === 0) g = null;
      else g = { x: e.clientX, y: e.clientY, t0: performance.now(), tx: v.tx, ty: v.ty, moved: true }; // one finger left: pan from here
      if (v.scale < 1.01) Object.assign(v, { scale: 1, tx: 0, ty: 0 });
      return apply(true);
    }
    const act = gestureEnd({ dx: e.clientX - g.x, dy: e.clientY - g.y, dt: performance.now() - g.t0, scale: v.scale });
    const at = center(e);
    g = null;
    v.drag = 0;
    v.dragX = 0;
    if (act === "close") return close();
    if (act === "next" || act === "prev") return show(v.i + (act === "next" ? 1 : -1));
    if (act === "tap") {
      const now = performance.now();
      if (now - lastTap < 300) {
        clearTimeout(tapTimer);
        lastTap = 0;
        return zoomAt(v.scale > 1.01 ? 1 : 2.5, at.x, at.y);
      }
      lastTap = now;
      if (v.scale <= 1.01) tapTimer = setTimeout(close, 300); // a single tap closes (unless a double tap)
    }
    apply(true);
  };
  stage.addEventListener("pointerup", end);
  stage.addEventListener("pointercancel", end);
  stage.addEventListener("wheel", (e) => {
    e.preventDefault();
    const p = center(e);
    zoomAt(v.scale * Math.exp(-e.deltaY / 300), p.x, p.y);
  }, { passive: false });
  // Nothing in here reaches the app's own gestures (mic, scrub, edge swipe, read-from-here).
  for (const ev of ["pointerdown", "pointermove", "pointerup", "touchstart", "touchmove", "touchend", "click", "contextmenu"]) {
    root.addEventListener(ev, (e) => e.stopPropagation());
  }

  $(".iv-close").addEventListener("click", close);
  $(".iv-prev").addEventListener("click", () => show(v.i - 1));
  $(".iv-next").addEventListener("click", () => show(v.i + 1));
  $(".iv-share").addEventListener("click", async (e) => {
    const b = e.currentTarget;
    if (b.disabled) return;
    b.disabled = true;
    const out = await shareImage(list[v.i], win, shareCache);
    b.disabled = false;
    const say = out === "failed" ? "Could not share" : out === "again" ? "Tap Share again" : "";
    if (say) (b.textContent = say), setTimeout(() => (b.textContent = "Share"), 2500);
  });
  $(".iv-copy").addEventListener("click", (e) => {
    const p = list[v.i]?.path;
    if (p) (copy || ((t) => win.navigator?.clipboard?.writeText?.(t)))(p, e.currentTarget);
  });
  doc.addEventListener("keydown", onKey, true);
  doc.body.append(root);
  show(index);
  $(".iv-close").focus({ preventScroll: true });
  const api = { root, close, show, zoomAt, state: v };
  current = api;
  return api;
}

/** The viewer that is open, if any (tests). */
export function openImageViewer() {
  return current;
}

/** The bubble of a turn's reply: its live bubble by turn id, else the last message when it is
 *  a reply with no images of its own (never another turn's bubble); else null. */
export function bubbleForTurn(root, turnId) {
  const esc = (s) => (globalThis.CSS?.escape ? CSS.escape(s) : String(s).replace(/["\\]/g, "\\$&"));
  if (turnId) {
    const el = root.querySelector(`.msg.assistant[data-turn-id="${esc(turnId)}"]`);
    if (el) return el;
  }
  const all = root.querySelectorAll(".msg");
  const last = all[all.length - 1];
  return last?.classList.contains("assistant") && !last.dataset.turnId && !last.querySelector(".agent-imgs") ? last : null;
}
