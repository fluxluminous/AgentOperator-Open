// attach.js: attachments for the next message (camera, photo library with its videos, files,
// paste, drag and drop). Each file uploads right away; send() waits for them and returns the
// stored paths, which the bridge puts in the message so the session can Read them.

// A video adds one line after it per video, where its frames are (bridge videos.py note()):
// "(Video <path>: ... read them one by one with the Read tool.)". Bookkeeping too, never shown.
// The line names whoever sent it (the owner's configured name, or "the owner"): any name matches.
const ATTACH_RE = /\n?\([^()\n]{1,60} attached \d+ files?; read with the Read tool: ([^)]+)\)(?:\n\(Video \/[^\n]*\))*\s*$/;
const IMAGE_RE = /\.(jpe?g|png|gif|webp|heic|heif|bmp|tiff?)$/i;

/** Split a delivered user message into its text and the attached paths. */
export function splitAttachments(text) {
  const m = String(text || "").match(ATTACH_RE);
  if (!m) return { text, paths: [] };
  return { text: text.slice(0, m.index).trimEnd(), paths: m[1].trim().split(/\s+/) };
}

/** Bridge URL for a stored upload path (…/voice/uploads/<rel>). */
export function uploadUrl(path) {
  const i = String(path).indexOf("/uploads/");
  return i < 0 ? null : "api/uploads/" + path.slice(i + "/uploads/".length);
}

export function isImagePath(p) {
  return IMAGE_RE.test(p);
}

/** Thumbnails (images) or file chips under a message bubble. */
export function renderAttachmentStrip(items) {
  const box = document.createElement("div");
  box.className = "att-strip";
  for (const it of items) {
    if (it.image && it.src) {
      const a = document.createElement("a");
      a.href = it.href || it.src;
      a.target = "_blank";
      a.rel = "noopener";
      const img = document.createElement("img");
      img.src = it.src;
      img.alt = it.name || "attachment";
      img.loading = "lazy";
      a.appendChild(img);
      box.appendChild(a);
    } else {
      const chip = document.createElement(it.href ? "a" : "span");
      chip.className = "att-chip";
      if (it.href) {
        chip.href = it.href;
        chip.target = "_blank";
      }
      chip.textContent = it.name || "file";
      box.appendChild(chip);
    }
  }
  return box;
}

export class Attachments {
  /** upload(file) -> Promise<{path, url, image, name}>; onChange() re-renders. */
  constructor({ upload, onChange, onError }) {
    this.upload = upload;
    this.onChange = onChange;
    this.onError = onError;
    this.items = [];
  }

  get count() {
    return this.items.length;
  }

  add(files) {
    for (const file of files || []) {
      if (!file || !file.size) continue;
      const it = {
        id: Math.random().toString(36).slice(2),
        file,
        name: file.name || "pasted image",
        image: (file.type || "").startsWith("image/") || IMAGE_RE.test(file.name || ""),
        localUrl: null,
        status: "uploading",
        result: null,
      };
      if (it.image && !/heic|heif/i.test(file.type + file.name)) it.localUrl = URL.createObjectURL(file);
      it.promise = this.upload(file)
        .then((r) => {
          it.result = r;
          it.status = "done";
        })
        .catch((err) => {
          it.status = "error";
          it.error = err;
          this.onError?.(err, it);
        })
        .finally(() => this.onChange());
      this.items.push(it);
    }
    this.onChange();
  }

  remove(id) {
    const i = this.items.findIndex((x) => x.id === id);
    if (i < 0) return;
    const [it] = this.items.splice(i, 1);
    if (it.localUrl) URL.revokeObjectURL(it.localUrl);
    this.onChange();
  }

  /** Wait for uploads, clear the tray, and return what went up: [{path, url, image, name}]. */
  async take() {
    const items = this.items.splice(0);
    this.onChange();
    return settleItems(items);
  }

  /** Files that already went up back in the tray (a "Not sent" message put back): stored paths. */
  restore(paths) {
    for (const path of paths || []) {
      if (!path || this.items.some((x) => x.result?.path === path)) continue;
      const name = String(path).split("/").pop() || "file";
      const image = IMAGE_RE.test(path);
      const result = { path, url: uploadUrl(path), image, name };
      this.items.push({ id: Math.random().toString(36).slice(2), file: null, name, image, localUrl: null, status: "done", result, promise: Promise.resolve() });
    }
    this.onChange();
  }
}

/** Tray items taken (the live tray, or one set aside with a session he left): their uploads
 *  waited for, what went up returned as take() does. */
export async function settleItems(items) {
  await Promise.all((items || []).map((it) => it.promise));
  return (items || []).filter((it) => it.status === "done").map((it) => ({ ...it.result, localUrl: it.localUrl }));
}
