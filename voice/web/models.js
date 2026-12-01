// models.js: the per-session model menu, laid out from the bridge's GET /api/models.
// The bridge discovers the models and groups them (newest of each family on top, the rest
// under "More models"); this only decides which row is the session's current model and
// whether the submenu starts open. Pure functions, so node tests can run them.

/** {family, version: [ints]} from a model id, or null. Mirrors the bridge's parse_model_id:
 *  claude-fable-5-2, claude-opus-5, claude-haiku-4-5-20251001, claude-opus-4-8[1m]. */
export function parseModelId(id) {
  if (typeof id !== "string" || !id) return null;
  const parts = id.trim().toLowerCase().replace(/\[[^\]]*\]$/, "").split("-");
  if (parts[0] === "claude") parts.shift();
  const family = [];
  const version = [];
  for (const p of parts) {
    if (/^\d{8}$/.test(p)) continue; // release date
    if (/^\d{1,3}$/.test(p)) version.push(Number(p));
    else if (/^[a-z]+$/.test(p)) family.push(p);
    else return null;
  }
  if (!family.length || !version.length) return null;
  return { family: family.join("-"), version };
}

/** "Fable 5.2" from an id (the label the CLI picker uses); the id itself if unparseable. */
export function prettyModel(id) {
  const p = parseModelId(id);
  if (!p) return id || "";
  const fam = p.family.split("-").map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
  return `${fam} ${p.version.join(".")}`;
}

/** True when two ids name the same model (ignores "[1m]", dates, case). */
export function sameModel(a, b) {
  const pa = parseModelId(a);
  const pb = parseModelId(b);
  if (!pa || !pb) return !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();
  return pa.family === pb.family && pa.version.join(".") === pb.version.join(".");
}

// Used only when /api/models cannot be reached at all: family names the bridge resolves to
// the newest of that family.
export const FALLBACK_MODELS = {
  top: [
    { id: "fable", label: "Fable" },
    { id: "opus", label: "Opus" },
    { id: "sonnet", label: "Sonnet" },
    { id: "haiku", label: "Haiku" },
  ],
  more: [],
  source: "client",
};

/** The menu for one session: {top, more: [{id, label, on, off}], moreOpen, moreLabel, current}.
 *  `on` marks the session's model wherever it sits; the submenu starts open when the
 *  session is on one of its models, so the check is visible without a tap, and the
 *  "More models" row names that model ("More models · Fable 5.1") even when closed.
 *  `off` is the bridge's per-session reason the session cannot switch to a model
 *  ({code, note}, from GET /api/models?session=), shown on the row, which is disabled. */
export function modelMenu(data, sessionModel) {
  const src = data && Array.isArray(data.top) && data.top.length ? data : FALLBACK_MODELS;
  const mark = (m) => ({
    id: m.id,
    label: m.label || prettyModel(m.id),
    on: !!sessionModel && (parseModelId(m.id) ? sameModel(m.id, sessionModel) : parseModelId(sessionModel)?.family === m.id),
    off: m.unavailable && m.unavailable.note ? m.unavailable : null,
  });
  const top = src.top.map(mark);
  const more = (src.more || []).map(mark);
  const cur = [...top, ...more].find((m) => m.on);
  const inMore = more.find((m) => m.on);
  return {
    top,
    more,
    moreOpen: !!inMore,
    moreLabel: inMore ? `More models · ${inMore.label}` : "More models",
    current: cur ? cur.label : sessionModel ? prettyModel(sessionModel) : "",
  };
}

/** One plain sentence for a failed session control (never "POST api/... failed (400)").
 *  The bridge words model refusals as "This session ..."; the session's name goes there. */
export function controlErrorText(err, name, action) {
  const who = name || "This session";
  const detail = String((err && err.detail) || "").trim();
  if (!detail) {
    return err && err.status ? `${who}: the ${action || "change"} did not go through.` : `Couldn't reach the Mac to change ${who}.`;
  }
  if (/^This session\b/.test(detail)) return detail.replace(/^This session/, who);
  const sentence = detail[0].toUpperCase() + detail.slice(1);
  return `${who}: ${/[.!?]$/.test(sentence) ? sentence : sentence + "."}`;
}
