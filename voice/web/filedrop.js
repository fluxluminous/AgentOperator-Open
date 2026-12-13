// filedrop.js: drag files from Finder (or a browser) onto the conversation and they join the
// draft's attachments, the same tray the "+" button fills. Nothing is sent until Send.
// The owner (2026-11-16): [the owner's words, omitted].
// Only file drags count: dragged text or links keep their usual behavior. A file dropped
// anywhere else on the page is swallowed, so the page never navigates away to the file.

/** True when a drag carries files (Finder, Photos, a browser's image). */
export function dragHasFiles(dt) {
  if (!dt) return false;
  const types = dt.types ? [...dt.types] : [];
  return types.includes("Files");
}

/** Files of a drop or paste, skipping empty entries (a folder, a promise not yet written). */
export function filesOf(dt) {
  return [...(dt?.files || [])].filter((f) => f && f.size > 0);
}

/**
 * Make `zone` a file drop target. While files are dragged over it, `zone` gets the class
 * `file-over` (cleared on leave, on drop, or when dragover stops coming, which covers a drag
 * that leaves the window; browsers repeat dragover about every 350 ms while the pointer rests,
 * so the wait is longer than that). onFiles(files) gets the dropped files. Returns an uninstall function.
 */
export function installFileDrop({ zone, doc = zone.ownerDocument, onFiles, idleMs = 1200, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let timer = null;
  const off = () => {
    if (timer) clearTimer(timer);
    timer = null;
    zone.classList.remove("file-over");
  };
  const inZone = (e) => Boolean(e.target) && zone.contains(e.target);

  const onOver = (e) => {
    if (!dragHasFiles(e.dataTransfer)) return;
    if (e.fvClaimed) return off(); // a sidebar row takes it (sidedrop.js)
    e.preventDefault(); // a file drop is ours: never the browser's "open this file"
    const here = inZone(e);
    if (e.dataTransfer) e.dataTransfer.dropEffect = here ? "copy" : "none";
    if (!here) return off();
    zone.classList.add("file-over");
    if (timer) clearTimer(timer);
    timer = setTimer(off, idleMs);
  };
  const onLeave = (e) => {
    // Leaving for a child of the zone is not leaving; leaving the window has no relatedTarget.
    if (e.relatedTarget && zone.contains(e.relatedTarget)) return;
    off();
  };
  const onDrop = (e) => {
    if (!dragHasFiles(e.dataTransfer)) return;
    if (e.fvClaimed) return off(); // dropped on a sidebar row (sidedrop.js): that one is not ours
    e.preventDefault();
    const here = inZone(e);
    off();
    if (!here) return;
    const files = filesOf(e.dataTransfer);
    if (files.length) onFiles(files);
  };
  const onEnd = () => off();

  doc.addEventListener("dragenter", onOver);
  doc.addEventListener("dragover", onOver);
  doc.addEventListener("drop", onDrop);
  doc.addEventListener("dragend", onEnd);
  zone.addEventListener("dragleave", onLeave);
  return () => {
    off();
    doc.removeEventListener("dragenter", onOver);
    doc.removeEventListener("dragover", onOver);
    doc.removeEventListener("drop", onDrop);
    doc.removeEventListener("dragend", onEnd);
    zone.removeEventListener("dragleave", onLeave);
  };
}

/**
 * Cmd-V of an image (or a copied file) anywhere on the page attaches it, unless the focus is
 * in some other field that takes text (a rename box, a settings field): there a paste is theirs.
 */
export function pasteTakesFiles(e, field) {
  const files = filesOf(e.clipboardData);
  if (!files.length) return null;
  const t = e.target;
  if (t && t !== field) {
    const tag = (t.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || t.isContentEditable) return null;
  }
  return files;
}
