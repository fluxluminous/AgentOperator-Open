// places.js: Places, the page side (2026-11-22). Pure parts node tested (tests/places.test.mjs).
//
// Named places (the shop, home) live on the bridge (bridge app/places.py). The iPhone app's
// native module (Places.swift, Capacitor.Plugins.Places) watches them with iOS region
// monitoring and posts "arrived" / "left" to the bridge itself, also with the app closed. This
// page only:
//   - hands the bridge's list to the native module on load, when the app comes back to the
//     front, and when places change (places_changed on the stream),
//   - answers places_here (an agent's set_place here=true): one fix from the phone, posted to
//     api/places/fix,
//   - draws Settings > Places: the switch (off by default; turning it on is the only thing that
//     asks iOS for location), what iOS allows, the places, and "Save this spot as ...",
//   - and, on every paired device (with or without the native module), which agents may know
//     where he is: one switch per agent, all off by default (2026-11-23, the owner: [the owner's words, omitted]
//     ). The bridge keeps the list and enforces it; only a request
//     with this device's pairing token can change it (POST api/places/access). First on the
//     list, "All agents" (2026-12-07, off by default): every agent counts as allowed, and the
//     per-agent switches are kept as they are, so turning it off again changes nothing else.
// Each listed place also has "What agents should know here" (2026-12-08): the owner's note for every
// allowed agent, saved on change through POST api/places/{name}/note (paired device only, at
// most 500 characters). Plain text: set as a value, never as markup.
// Each listed place also has "What you can do here" (the owner, 2026-12-08, about 10 AM: [the owner's words, omitted]
// to a list of kinds of work he edits in Settings, seeded "Computer work" and "Hands-on work", each
// place ticking the ones possible there): one checkbox per kind in his list, saved on change
// through POST api/places/{name}/contexts (paired device only). The list itself is edited below the
// places on any paired device (add, rename by editing the name, remove) through POST api/workkinds.
// After each sync (and the switch) a paired iPhone tells the bridge whether it watches places
// (POST api/places/watch {device, enabled, auth}; GTD pass 1b): only then is "inside" trusted for
// where he is (bridge herenow.py); with none, his location counts as unknown.
// Logs carry place names and outcomes, never a coordinate (nor a note's text).

export const PLACES_HINT = "Your iPhone watches only these places (up to 20) and tells your Mac when you arrive or leave, "
  + "usually within a few minutes and about 100 to 200 m sharp. No history of where you go is kept, and your "
  + "location goes only to your own Mac.";

export const NOTE_LABEL = "What agents should know here";
export const NOTE_MAX = 500;
export const KINDS_LABEL = "What you can do here";
export const KINDS_HEAD = "Kinds of work";

/** The kinds a place has ticked now (the bridge's contexts: his own, else by the place's name). */
export function tickedKinds(place, kinds) {
  const have = new Set(Array.isArray(place?.contexts) ? place.contexts : []);
  return (kinds || []).map((k) => k.id).filter((id) => have.has(id));
}

/** The place's contexts after one checkbox: every kind ticked now, in his list's order. */
export function toggleKind(place, kinds, id, on) {
  const have = new Set(tickedKinds(place, kinds));
  if (on) have.add(id); else have.delete(id);
  return (kinds || []).map((k) => k.id).filter((x) => have.has(x));
}

export const ACCESS_HINT = "An agent switched on here can see when you arrive at or leave saved places, and can add or "
  + "change places. Agents that are off hear nothing and cannot read or change your places. Nobody is on until you "
  + "switch them on. Agents never see coordinates.";

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

/** The allow list entry for a roster row, as the bridge matches it (places.py entry_key). */
export function agentOf(row) {
  if (row?.persona) return { key: `p:${norm(row.persona)}`, name: String(row.persona), persona: String(row.persona), machine: row.machine || "" };
  if (row?.session_id && row.name && row.name_source === "claude") {
    return { key: `s:${row.session_id}`, name: String(row.name), session_id: String(row.session_id), machine: row.machine || "" };
  }
  return null; // an unnamed session: not offered (a name is how the owner knows which agent it is)
}

function keyOf(e) {
  if (e?.persona) return `p:${norm(e.persona)}`;
  if (e?.session_id) return `s:${e.session_id}`;
  return `n:${norm(e?.name)}`;
}

/** Settings > Places, the agents list: personas and named sessions from the roster, plus anyone
 *  already allowed who is not in the roster now (so it can be switched off), by name. */
export function agentChoices(rows, allowed) {
  const on = new Map((allowed || []).map((e) => [keyOf(e), e]));
  const out = new Map();
  for (const r of rows || []) {
    const a = agentOf(r);
    if (a && !out.has(a.key)) out.set(a.key, { ...a, allowed: on.has(a.key) });
  }
  for (const [key, e] of on) {
    if (!out.has(key)) out.set(key, { key, name: e.name || e.persona || e.session_id, persona: e.persona || "", session_id: e.session_id || "", machine: e.machine || "", allowed: true });
  }
  const list = [...out.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  const count = new Map();
  for (const a of list) count.set(norm(a.name), (count.get(norm(a.name)) || 0) + 1);
  return list.map((a) => ({ ...a, label: count.get(norm(a.name)) > 1 && a.machine ? `${a.name} (${a.machine})` : a.name }));
}

/** What iOS allows, in words, and whether a button to iOS Settings helps. */
export function statusWords(s) {
  if (!s || s.available === false) return { text: "This iPhone cannot watch places.", settings: false };
  if (!s.enabled) return { text: "Off. Turn it on to choose places your agents hear about.", settings: false };
  const watching = (s.watching || []).length ? ` Watching ${s.watching.join(", ")}.` : (s.places ? "" : " No places yet.");
  const queued = s.queued ? ` ${s.queued} waiting to reach your Mac.` : "";
  switch (s.auth) {
    case "always":
      return { text: `On.${watching}${queued}${s.precise === false ? " Precise Location is off, so alerts are rougher." : ""}`, settings: s.precise === false };
    case "whenInUse":
      return { text: `Location is allowed only while the app is open, so arrivals are missed when it is closed. Set Location to Always in iPhone Settings.${queued}`, settings: true };
    case "denied":
    case "restricted":
      return { text: "Location is off for Agent Operator. Turn it on in iPhone Settings (Always).", settings: true };
    default:
      return { text: "Waiting for your answer to the location question.", settings: false };
  }
}

/** A place name as the bridge keeps it (places.py clean_name), or "" when it cannot be one. */
export function cleanName(name) {
  const n = String(name || "").toLowerCase().replace(/’/g, "'").split(/\s+/).filter(Boolean).join(" ");
  return /^[a-z0-9][a-z0-9 '_-]{0,39}$/.test(n) && !["state", "event", "fix", "subscribe", "access"].includes(n) ? n : "";
}

/** The answer to places_here: the fix, or why there is none. */
export function fixBody(req, device, fix) {
  if (!fix || fix.error || typeof fix.lat !== "number" || typeof fix.lon !== "number") {
    return { req, device, error: String(fix?.error || "no fix").slice(0, 200) };
  }
  return { req, device, lat: fix.lat, lon: fix.lon, accuracy_m: fix.accuracy_m ?? null };
}

/** mountPlaces({plugin, deviceId, log, flash, section, auth, agents}) -> {sync, onEvent, render}.
 *  plugin null (a browser, the Mac app, or an iPhone build before Places): only the agents
 *  list. auth() -> {Authorization} for a paired device, else null; agents() -> roster rows. */
export function mountPlaces({ plugin, deviceId, log = () => {}, flash = () => {}, section = null, fetchFn = (...a) => fetch(...a),
  auth = () => null, agents = () => [] }) {
  let status = null;
  let list = [];
  let allowed = null; // null: not known (not paired, or the bridge did not answer)
  let allAgents = false; // The owner's "All agents" choice, as the bridge keeps it
  let kinds = []; // his kinds of work ([{id, name}], his order), as the bridge keeps them
  let kindsKnown = false; // the bridge sent the list (an older bridge does not: no editor)
  const json = async (method, path, body) => {
    const headers = { ...(auth() || {}), ...(body ? { "Content-Type": "application/json" } : {}) };
    const r = await fetchFn(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    let out = null;
    try { out = await r.json(); } catch {}
    if (!r.ok) throw Object.assign(new Error(out?.message || out?.detail || `HTTP ${r.status}`), { status: r.status, body: out });
    return out;
  };

  async function sync(why = "load") {
    if (!plugin && !auth()) return render(); // nothing to watch and nothing this device may read
    try {
      const got = await json("GET", "api/places");
      list = Array.isArray(got?.places) ? got.places : [];
      allowed = Array.isArray(got?.allowed) ? got.allowed : [];
      allAgents = got?.all_agents === true;
      if (Array.isArray(got?.kinds)) { kinds = got.kinds; kindsKnown = true; }
      if (plugin) {
        status = await plugin.sync({ places: list, device: deviceId });
        log("places-sync", { why, places: list.length, enabled: Boolean(status?.enabled), auth: status?.auth || null });
        await reportWatch();
      }
    } catch (e) {
      log("places-sync-fail", { why, status: e?.status || 0 });
    }
    render();
  }

  /** Settings opened: who is allowed now (another device may have changed it). */
  async function refresh() {
    if (!auth()) return render();
    try {
      const got = await json("GET", "api/places");
      list = Array.isArray(got?.places) ? got.places : list;
      allowed = Array.isArray(got?.allowed) ? got.allowed : [];
      allAgents = got?.all_agents === true;
      if (Array.isArray(got?.kinds)) { kinds = got.kinds; kindsKnown = true; }
    } catch (e) {
      log("places-refresh-fail", { status: e?.status || 0 });
    }
    render();
  }

  async function setAccess(agent, allow) {
    const { key, label, allowed: _was, ...who } = agent;
    try {
      const out = await json("POST", "api/places/access", { agent: who, allow, by: deviceId });
      allowed = Array.isArray(out?.allowed) ? out.allowed : allowed;
      if (typeof out?.all_agents === "boolean") allAgents = out.all_agents;
      log("places-access", { agent: agent.name, allow });
    } catch (e) {
      flash(`Not changed: ${e?.message || e}`);
    }
    render();
  }

  /** "All agents": the bridge keeps the per-agent list as it is. */
  async function setAll(allow) {
    try {
      const out = await json("POST", "api/places/access", { all_agents: true, allow, by: deviceId });
      if (typeof out?.all_agents === "boolean") allAgents = out.all_agents;
      allowed = Array.isArray(out?.allowed) ? out.allowed : allowed;
      log("places-access", { agent: "*", allow });
    } catch (e) {
      flash(`Not changed: ${e?.message || e}`);
    }
    render();
  }

  async function answerHere(ev) {
    if (!plugin) return; // this device cannot give a fix
    let st = status;
    try { st = await plugin.status(); } catch {}
    if (!st?.enabled) return; // Places off on this phone: another device may answer
    let fix = null;
    try { fix = await plugin.currentFix(); } catch (e) { fix = { error: String(e?.message || e) }; }
    const body = fixBody(ev.req, deviceId, fix);
    log("places-here", { place: ev.place || null, ok: !body.error, accuracy_m: body.accuracy_m ?? null });
    try { await json("POST", "api/places/fix", body); } catch {}
  }

  function onEvent(ev) {
    if (ev?.type === "places_changed") sync("changed");
    else if (ev?.type === "places_here") answerHere(ev);
  }

  /** This iPhone watches places or not (its switch, the Location permission): for the bridge's
   *  "where he is" (herenow.py). A paired device only; a failure changes nothing here. */
  async function reportWatch() {
    if (!plugin || !auth()) return;
    try {
      await json("POST", "api/places/watch", { device: deviceId, enabled: Boolean(status?.enabled), auth: String(status?.auth || "") });
    } catch (e) {
      log("places-watch-fail", { status: e?.status || 0 });
    }
  }

  async function setOn(on) {
    try {
      status = await (on ? plugin.enable() : plugin.disable());
      log("places-switch", { on, auth: status?.auth || null });
      if (!on) await reportWatch();
      if (on) await sync("switched on");
    } catch (e) {
      flash(`Places: ${e?.message || e}`);
    }
    render();
  }

  async function saveHere(name) {
    const n = cleanName(name);
    if (!n) return flash("A place name is 1 to 40 letters or digits.");
    flash("Finding where you are...");
    let fix;
    try { fix = await plugin.currentFix(); } catch (e) { fix = { error: String(e?.message || e) }; }
    if (!fix || fix.error) {
      log("places-save", { place: n, ok: false });
      return flash(`No location: ${fix?.error || "no fix"}`);
    }
    if (fix.accuracy_m > 300) return flash(`Location is only good to ${Math.round(fix.accuracy_m)} m. Try again with Wi-Fi on or outside.`);
    try {
      await json("PUT", `api/places/${encodeURIComponent(n)}`, { lat: fix.lat, lon: fix.lon, by: deviceId });
      log("places-save", { place: n, ok: true, accuracy_m: Math.round(fix.accuracy_m) });
      flash(`Saved ${n}`);
      await sync("saved");
    } catch (e) {
      flash(`Not saved: ${e?.message || e}`);
    }
  }

  async function saveNote(name, text) {
    try {
      const out = await json("POST", `api/places/${encodeURIComponent(name)}/note`, { note: String(text || "").slice(0, NOTE_MAX), by: deviceId });
      const p = list.find((x) => x.name === name);
      if (p) p.note = out?.note ?? "";
      log("places-note", { place: name, chars: (out?.note || "").length });
    } catch (e) {
      flash(`Not saved: ${e?.message || e}`);
    }
    render();
  }

  async function saveKinds(name, contexts) {
    try {
      const out = await json("POST", `api/places/${encodeURIComponent(name)}/contexts`, { contexts, by: deviceId });
      const p = list.find((x) => x.name === name);
      if (p) { p.contexts = Array.isArray(out?.contexts) ? out.contexts : contexts; p.contexts_said = true; }
      log("places-kinds", { place: name, kinds: contexts });
    } catch (e) {
      flash(`Not saved: ${e?.message || e}`);
    }
    render();
  }

  /** Add, rename or remove one of his kinds of work. */
  async function editKind(action, id, name) {
    try {
      const out = await json("POST", "api/workkinds", { action, id: id || "", name: name || "", by: deviceId });
      kinds = Array.isArray(out?.kinds) ? out.kinds : kinds;
      log("work-kinds", { action, id: out?.id || id || "" });
      if (action === "remove") await refresh(); // the bridge took it off every place
    } catch (e) {
      flash(`Not changed: ${e?.message || e}`);
    }
    render();
  }

  async function remove(name) {
    try {
      await json("DELETE", `api/places/${encodeURIComponent(name)}?by=${encodeURIComponent(deviceId)}`);
      log("places-remove", { place: name });
      await sync("removed");
    } catch (e) {
      flash(`Not removed: ${e?.message || e}`);
    }
  }

  /** Settings > Places: his kinds of work, each renamed in place or removed, and one to add. */
  function kindParts() {
    if (!auth() || !kindsKnown) return [];
    const el = (tag, props) => Object.assign(document.createElement(tag), props);
    const parts = [el("h4", { textContent: KINDS_HEAD })];
    for (const k of kinds) {
      const row = el("div", { className: "voice-row" });
      const name = el("input", { type: "text", className: "places-kind", maxLength: 40, autocomplete: "off", value: String(k.name || ""), ariaLabel: String(k.name || k.id) });
      name.addEventListener("change", () => (name.value.trim() && name.value.trim() !== k.name ? editKind("rename", k.id, name.value) : render()));
      const rm = el("button", { type: "button", className: "btn ghost small", textContent: "Remove" });
      rm.addEventListener("click", () => editKind("remove", k.id));
      row.append(name, rm);
      parts.push(row);
    }
    const add = el("div", { className: "voice-row" });
    const name = el("input", { type: "text", className: "places-kind", maxLength: 40, autocomplete: "off" });
    const go = el("button", { type: "button", className: "btn small", textContent: "Add" });
    go.addEventListener("click", () => (name.value.trim() ? editKind("add", "", name.value) : null));
    add.append(name, go);
    parts.push(add);
    return parts;
  }

  function accessParts() {
    const el = (tag, props) => Object.assign(document.createElement(tag), props);
    const parts = [el("h4", { textContent: "Agents that may know your location" }), el("p", { className: "hint", textContent: ACCESS_HINT })];
    if (!auth()) {
      parts.push(el("p", { className: "hint", textContent: "Only a paired device can choose this. Pair this device under Approvals." }));
      return parts;
    }
    if (allowed === null) {
      parts.push(el("p", { className: "hint", textContent: "Could not load who is allowed. It tries again the next time Settings opens." }));
      return parts;
    }
    const choices = agentChoices(agents(), allowed);
    const all = el("label", { className: "check places-agent" });
    const allCb = el("input", { type: "checkbox", checked: allAgents });
    allCb.addEventListener("change", () => setAll(allCb.checked));
    all.append(allCb, el("span", { textContent: "All agents" }));
    parts.push(all);
    if (!choices.length) parts.push(el("p", { className: "hint", textContent: "No agents yet." }));
    for (const a of choices) {
      const row = el("label", { className: "check places-agent" });
      const cb = el("input", { type: "checkbox", checked: a.allowed });
      cb.addEventListener("change", () => setAccess(a, cb.checked));
      row.append(cb, el("span", { textContent: a.label }));
      parts.push(row);
    }
    return parts;
  }

  /** One block per saved place: its name, "What agents should know here" and "What you can do here".
   * Shown wherever his paired Settings is open (the Mac, a browser, an iPhone with watching off), so
   * he can read and change a place's note and kinds without the phone in hand (L-187, 2026-12-13).
   * Remove stays with the phone that watches the places. */
  function placeRows(removable) {
    if (!removable && !auth()) return [];
    const parts = [];
    for (const p of list) {
      const row = Object.assign(document.createElement("div"), { className: "voice-row" });
      const label = Object.assign(document.createElement("span"), { textContent: `${p.name} (${p.radius_m} m)` });
      row.append(label);
      if (removable) {
        const rm = Object.assign(document.createElement("button"), { type: "button", className: "btn ghost small", textContent: "Remove" });
        rm.addEventListener("click", () => remove(p.name));
        row.append(rm);
      }
      const noteRow = Object.assign(document.createElement("div"), { className: "voice-row" });
      const noteId = `placeNote-${String(p.name).replace(/[^a-z0-9_-]/g, "_")}`;
      const noteLabel = Object.assign(document.createElement("label"), { htmlFor: noteId, textContent: NOTE_LABEL });
      const note = Object.assign(document.createElement("textarea"), { id: noteId, className: "places-note", rows: 2, maxLength: NOTE_MAX, value: String(p.note || "") });
      note.addEventListener("change", () => saveNote(p.name, note.value));
      noteRow.append(noteLabel, note);
      parts.push(row, noteRow);
      if (kinds.length && auth()) {
        const kindRow = Object.assign(document.createElement("div"), { className: "voice-row" });
        kindRow.append(Object.assign(document.createElement("span"), { textContent: KINDS_LABEL }));
        for (const k of kinds) {
          const lab = Object.assign(document.createElement("label"), { className: "check" });
          const kcb = Object.assign(document.createElement("input"), { type: "checkbox", checked: tickedKinds(p, kinds).includes(k.id) });
          kcb.addEventListener("change", () => saveKinds(p.name, toggleKind(p, kinds, k.id, kcb.checked)));
          lab.append(kcb, Object.assign(document.createElement("span"), { textContent: String(k.name || k.id) }));
          kindRow.append(lab);
        }
        parts.push(kindRow);
      }
    }
    return parts;
  }

  function render() {
    const box = typeof section === "function" ? section() : section;
    if (!box) return;
    const typing = globalThis.document?.activeElement?.classList;
    if (typing?.contains?.("places-note") || typing?.contains?.("places-kind")) return; // he is typing: kept until it saves
    box.hidden = false;
    const h = Object.assign(document.createElement("h3"), { textContent: "Places" });
    if (!plugin) {
      box.replaceChildren(h, ...placeRows(false), ...kindParts(), ...accessParts());
      return;
    }
    const sw = document.createElement("label");
    sw.className = "check";
    const cb = Object.assign(document.createElement("input"), { type: "checkbox", checked: Boolean(status?.enabled) });
    cb.addEventListener("change", () => setOn(cb.checked));
    sw.append(cb, " Watch my saved places on this iPhone");
    const w = statusWords(status);
    const st = Object.assign(document.createElement("p"), { className: "hint", textContent: w.text });
    const parts = [h, sw, st];
    if (w.settings) {
      const b = Object.assign(document.createElement("button"), { type: "button", className: "btn small", textContent: "Open iPhone Settings" });
      b.addEventListener("click", () => plugin.openSettings?.());
      parts.push(b);
    }
    parts.push(...placeRows(Boolean(status?.enabled)));
    if (status?.enabled) {
      const add = Object.assign(document.createElement("div"), { className: "voice-row" });
      const name = Object.assign(document.createElement("input"), { type: "text", placeholder: "shop", maxLength: 40, autocomplete: "off" });
      const save = Object.assign(document.createElement("button"), { type: "button", className: "btn small", textContent: "Save this spot" });
      save.addEventListener("click", () => saveHere(name.value));
      add.append(name, save);
      parts.push(add);
    }
    parts.push(Object.assign(document.createElement("p"), { className: "hint", textContent: PLACES_HINT }));
    box.replaceChildren(...parts, ...kindParts(), ...accessParts());
  }

  plugin?.addListener?.("status", (s) => { status = s; render(); });
  return { sync, onEvent, render, refresh };
}
