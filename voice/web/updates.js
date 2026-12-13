// Settings > Updates: one plain line per Mac from GET api/fleet/updates (each Mac's
// fleet/updater.py status, read by the bridge). Pure text helpers first, so node tests them.

const STALE_MS = 15 * 60 * 1000; // the updater checks every 2 minutes; older means it is not running

export function ago(iso, now = Date.now()) {
  const t = Date.parse(iso || "");
  if (!Number.isFinite(t)) return "";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

function voicePart(v) {
  if (!v || !v.state) return "";
  const at = v.commit ? ` ${v.commit}` : "";
  switch (v.state) {
    case "deployed": return v.message && v.message !== "deployed" && v.message !== "baseline" ? `voice app${at}: ${v.message}` : `voice app${at} deployed`;
    case "deploying": return v.stuck && v.message ? `voice app${at}: ${v.message}`  // fleet/updater.py flag_stuck_deploy
      : `voice app${at}: deploying (tests, then a quiet moment)`;
    case "deferred": return `voice app${at}: waiting for a quiet moment`;
    case "failed": return `voice app${at}: ${v.message || "deploy failed"}`;
    default: return `voice app${at}: ${v.state}`;
  }
}

/** {name, text, level} for one machine; level is "ok", "warn" or "bad". */
export function updateLine(m, now = Date.now()) {
  const name = m.display || m.machine;
  if (m.unreachable) return { name, text: "can't reach it right now", level: "warn" };
  if (!m.commit && !m.state) return { name, text: "no auto-update here yet", level: "warn" };
  const parts = [];
  let level = m.ok === false ? "bad" : "ok";
  if (m.state === "refused" || m.state === "rolled_back" || m.state === "error") {
    parts.push(`${m.commit || "?"}, ${m.message || m.state}`);
  } else {
    const when = m.updated_at ? `updated ${ago(m.updated_at, now)}` : "";
    parts.push([`up to date at ${m.commit}`, when].filter(Boolean).join(", "));
  }
  const checked = Date.parse(m.checked_at || "");
  if (Number.isFinite(checked) && now - checked > STALE_MS) {
    parts.push(`last checked ${ago(m.checked_at, now)}`);
    if (level === "ok") level = "warn";
  }
  if (m.note) parts.push(m.note);
  const v = voicePart(m.voice);
  if (v) {
    parts.push(v);
    if ((m.voice.state === "failed" || m.voice.stuck) && level === "ok") level = "warn";
  }
  return { name, text: parts.join(" · "), level };
}

export function renderUpdates(box, data, now = Date.now()) {
  box.textContent = "";
  for (const m of data?.machines || []) {
    const { name, text, level } = updateLine(m, now);
    const row = document.createElement("div");
    row.className = "update-row";
    row.dataset.level = level;
    const n = Object.assign(document.createElement("b"), { textContent: name });
    row.append(n, document.createTextNode(` ${text}`));
    box.append(row);
  }
}
