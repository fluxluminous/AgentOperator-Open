// newagent.js: the "New agent" sheet. Creates a fleet agent (a persona) from the app, with no
// terminal: a name, the Mac it runs on, the permission mode it starts in, the folder it works
// in, a model and an optional first instruction. Bridge side: bridge/app/newagent.py.
//
// The permission modes are not listed here: the bridge asks the chosen Mac which ones its
// Claude has (GET api/personas/modes) and which one to preselect, the same as the last agent.
// This file only gives the modes it knows plain words; one it has never heard of still shows,
// under Claude's own name for it.
//
// Only a paired device can create (approvals.js holds the pairing): tapping Create on a paired
// device is the approval, so no second prompt follows. An unpaired device sees why and a Pair
// button. If the agent does not start, the sheet shows what its screen said.
//
// One switch says whether the agent reads email, messages or web pages from other people (on by
// default: safe by default, the owner 2026-12-12). Such an agent asks him before risky steps once
// that protection is on for its Mac (F-148, fleet outside_text). Off is his own choice, made by
// the paired tap on Create like everything else here.
//
// The sheet is built from ENTRIES. The second one, "Add an existing session", lists the Claude
// Code sessions on the chosen Mac (made in the Claude desktop app or a terminal) by their own
// Claude name, newest first. One that is not open anywhere is added with one tap (same paired
// gate as Create); one that is open somewhere says where, and is not taken over.

import { call, deviceAuth, isPaired } from "./approvals.js";
import { notAddableText } from "./attachable.js";

export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

/** What he typed, made into a valid agent name as he types: spaces become dashes. */
export function tidyName(raw) {
  return String(raw || "").replace(/\s+/g, "-").replace(/[^A-Za-z0-9._-]/g, "").replace(/^[._-]+/, "").slice(0, 40);
}

/** Why Create is not ready, or "" when it is. */
export function problem({ name, cwd, names = [] } = {}) {
  if (!name) return "Give the agent a name.";
  if (!NAME_RE.test(name)) return "Use letters, digits, dot, dash or underscore.";
  if (names.some((n) => String(n).toLowerCase() === name.toLowerCase())) return "That name is already in use.";
  if (!cwd) return "Choose a folder.";
  return "";
}

/** The newest model first in line: the one preselected. models = {top, more}. */
export function newestModel(models) {
  const all = [...(models?.top || []), ...(models?.more || [])].filter((m) => m?.id);
  if (!all.length) return "";
  const dated = all.filter((m) => m.created_at).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  return (dated[0] || all[0]).id;
}

/** [the owner's words, omitted] -> "garden", with the full path kept for the smaller line. */
export function folderName(path) {
  const parts = String(path || "").split("/").filter(Boolean);
  return parts[parts.length - 1] || "/";
}

/** Plain words for the permission modes Claude has today, in the order they are offered:
 *  the most careful first, working without asking last. "manual" and "default" are one mode
 *  (Claude renamed it), so a Mac only ever lists one of them. */
const ASKS = { label: "Ask before risky actions", hint: "It stops and asks before it changes files or runs commands. You answer here or on the Mac." };
export const MODE_TEXT = {
  manual: ASKS,
  default: ASKS,
  plan: { label: "Plan first, change nothing", hint: "It reads and proposes a plan. It changes nothing until you approve the plan." },
  acceptEdits: { label: "Edit files without asking", hint: "It changes files in its folder freely and still asks before it runs commands." },
  auto: { label: "Decide for itself when to ask", hint: "Claude checks each action itself and stops only for the ones it judges risky." },
  dontAsk: { label: "Never ask, skip what is not allowed", hint: "It does only what its settings already allow and refuses everything else without asking you." },
  bypassPermissions: { label: "Work without asking", hint: "It never stops to ask. Choose this only for folders you are happy for it to change.", warn: true },
};
const MODE_ORDER = Object.keys(MODE_TEXT);

/** "someNewMode" -> "Some new mode": a mode this app has no words for yet. */
function plainName(id) {
  const t = String(id).replace(/[_-]+/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** The picker's rows for the modes one Mac's Claude has: [{id, label, hint, warn}]. Known
 *  modes in MODE_ORDER; unknown ones after them, before working without asking. */
export function modeOptions(modes) {
  const ids = [...new Set((modes || []).filter((m) => typeof m === "string" && m))];
  const rank = (id) => (id === "bypassPermissions" ? 1e6 : MODE_ORDER.includes(id) ? MODE_ORDER.indexOf(id) : 1e5);
  return ids.map((id, i) => ({ id, i })).sort((a, b) => rank(a.id) - rank(b.id) || a.i - b.i).map(({ id }) => {
    const t = MODE_TEXT[id];
    return t ? { id, label: t.label, hint: t.hint, warn: Boolean(t.warn) }
      : { id, label: plainName(id), hint: "A newer Claude mode this app has no description for yet.", warn: false };
  });
}

/** Why this mode is the one preselected, in a sentence. info = the bridge's answer
 *  ({machine, source, from, from_machine}). */
export function modeSource(info) {
  if (!info) return "";
  const who = info.from ? `, ${info.from}` : "";
  if (info.source === "last_created") {
    const where = info.from_machine && info.from_machine !== info.machine ? ` on ${info.from_machine}` : "";
    return `Same as your last agent${who}${where}.`;
  }
  if (info.source === "last_started") return `Same as the last agent started on ${info.machine}${who}.`;
  return info.machine ? `The default on ${info.machine}.` : "";
}

/** "today 3:42 PM", "yesterday 9:05 AM", "Nov 9, 3:42 PM": when a session was last used. */
export function lastUsedText(ms, now = Date.now()) {
  if (!ms) return "";
  const d = new Date(ms);
  const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
  const day = (x) => new Date(x).toDateString();
  if (day(ms) === day(now)) return `today ${time}`;
  if (day(ms) === day(now - 86400000)) return `yesterday ${time}`;
  return `${d.toLocaleDateString("en-US", { month: "short", day: "numeric" })}, ${time}`;
}

/** The list split for the sheet: ready to add, and the rest (open somewhere, or blocked), each
 *  newest first. */
export function splitAdoptable(rows) {
  const all = [...(rows || [])].sort((a, b) => (b.last_active || 0) - (a.last_active || 0));
  return { ready: all.filter((r) => r.addable), blocked: all.filter((r) => !r.addable) };
}

/** The outside-text switch's words (F-148): for anyone, never the technical names. */
export const OUTSIDE_TEXT_LABEL = "This agent reads email, messages or web pages from other people";
/** The one line under the switch: what it means for him, on this Mac today. guardOn: the Mac
 *  has the protection on (the bridge's guard_on); unknown counts as off. */
export function outsideTextHint(on, guardOn) {
  if (!on) return "No extra questions. Choose this only if it never reads them.";
  return guardOn ? "It asks you before risky steps." : "It will ask you before risky steps once that protection is on for this Mac.";
}

export const ADOPT_NOTE = "Adding one keeps its name and its permission setting. It stays in the Claude desktop app's list too.";
export const ADOPT_CAUTION = "While it is in Agent Operator, talk to it here or in the Claude phone app. Don't open it in the Claude desktop app at the same time: two copies would split the conversation.";


function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function field(label, control, hint) {
  const row = el("label", "na-field");
  row.append(el("span", "na-label", label), control);
  if (hint) row.append(el("span", "hint", hint));
  return row;
}

/**
 * Mount the sheet (index.html #newAgentSheet, opened by #newAgentBtn).
 * opts: { machines() -> {local, machines}, models() -> {top, more}, names() -> [string],
 *         openPairing(), onCreated(result) }. Returns { open, close }.
 */
export function mountNewAgent(opts = {}) {
  const o = { machines: async () => ({ machines: [] }), models: async () => ({ top: [] }), names: () => [], openPairing() {}, onCreated() {}, ...opts };
  const sheet = document.getElementById("newAgentSheet");
  const body = document.getElementById("newAgentBody");
  if (!sheet || !body) return { open() {}, close() {} };
  // mode: the chosen permission mode ("" = Claude's own default, when the Mac lists none);
  // modes: the bridge's answer for st.machine, null while it is being asked; modeTouched:
  // he picked one himself, so a change of Mac keeps it when that Mac has it.
  const st = { name: "", machine: "", cwd: "", model: "", prompt: "", mode: "", modes: null, modeTouched: false, busy: false, browse: null, machines: [], models: null,
    entry: "new", existing: null, outsideText: true };

  const close = () => {
    if (!st.busy) sheet.hidden = true;
  };
  document.getElementById("newAgentClose")?.addEventListener("click", close);
  sheet.addEventListener("click", (e) => e.target === sheet && close());
  window.addEventListener("agentoperator:pairing", () => !sheet.hidden && render());

  async function get(path) {
    try {
      return await call("GET", path, { headers: deviceAuth() });
    } catch {
      return { status: 0, body: null };
    }
  }

  // ---------- unpaired ----------
  function renderUnpaired() {
    body.append(el("p", "na-lead", "Pair this device first."),
      el("p", "hint", "Only a paired device can create agents. You pair once: this device shows a short code and you confirm it on your Mac."));
    const b = el("button", "btn", "Pair this device");
    b.type = "button";
    b.id = "newAgentPair";
    b.addEventListener("click", () => o.openPairing());
    body.append(b);
  }

  // ---------- folder browser ----------
  async function browse(path) {
    st.browse = { loading: true, path: path || "", dirs: [], recent: [], parent: "", error: "" };
    renderFolder();
    const q = `machine=${encodeURIComponent(st.machine)}${path ? `&path=${encodeURIComponent(path)}` : ""}`;
    const r = await get(`api/dirs?${q}`);
    if (r.status === 401) return render();
    st.browse = r.status === 200 ? { ...r.body, loading: false, error: "" }
      : { loading: false, path: path || "", dirs: [], recent: [], parent: "", error: r.body?.detail || "Couldn't reach the Mac. Try again." };
    renderFolder();
  }

  function pick(path) {
    st.cwd = path;
    st.browse = null;
    renderFolder();
    sync();
  }

  function renderFolder() {
    const box = body.querySelector(".na-folder");
    if (!box) return;
    box.textContent = "";
    const b = st.browse;
    if (!b) {
      const btn = el("button", "btn ghost na-choose", st.cwd ? folderName(st.cwd) : "Choose folder");
      btn.type = "button";
      btn.addEventListener("click", () => browse(st.cwd || ""));
      box.append(btn);
      if (st.cwd) box.append(el("span", "hint na-path", st.cwd));
      return;
    }
    const panel = el("div", "na-browser");
    if (b.loading) {
      panel.append(el("p", "hint", "Loading folders..."));
      return box.append(panel);
    }
    if (b.error) {
      panel.append(el("p", "na-error", b.error));
      const again = el("button", "btn small ghost", "Try again");
      again.type = "button";
      again.addEventListener("click", () => browse(b.path));
      panel.append(again);
      return box.append(panel);
    }
    const head = el("div", "na-browser-head");
    const up = el("button", "btn small ghost na-up", "Up");
    up.type = "button";
    up.disabled = !b.parent;
    up.addEventListener("click", () => browse(b.parent));
    head.append(up, el("span", "na-here", b.path));
    panel.append(head);
    if (b.recent?.length) {
      panel.append(el("p", "na-sub", "Recent"));
      for (const p of b.recent) {
        const row = el("button", "na-dir na-recent");
        row.type = "button";
        row.append(el("span", "", folderName(p)), el("span", "hint", p));
        row.addEventListener("click", () => pick(p));
        panel.append(row);
      }
      panel.append(el("p", "na-sub", "Folders"));
    }
    if (!b.dirs.length) panel.append(el("p", "hint", "No folders inside this one."));
    for (const d of b.dirs) {
      const row = el("button", "na-dir", d);
      row.type = "button";
      row.dataset.dir = d;
      row.addEventListener("click", () => browse(`${b.path.replace(/\/$/, "")}/${d}`));
      panel.append(row);
    }
    const foot = el("div", "na-browser-foot");
    const use = el("button", "btn small na-use", `Use ${folderName(b.path)}`);
    use.type = "button";
    use.addEventListener("click", () => pick(b.path));
    const mk = el("button", "btn small ghost na-mkdir", "New folder");
    mk.type = "button";
    mk.addEventListener("click", () => newFolder(panel, b));
    foot.append(use, mk);
    panel.append(foot);
    box.append(panel);
  }

  function newFolder(panel, b) {
    if (panel.querySelector(".na-newdir")) return;
    const row = el("div", "na-newdir");
    const inp = el("input");
    inp.type = "text";
    inp.maxLength = 60;
    inp.placeholder = "New folder name";
    inp.autocomplete = "off";
    const ok = el("button", "btn small", "Make");
    ok.type = "button";
    const msg = el("p", "na-error");
    ok.addEventListener("click", async () => {
      const name = inp.value.trim();
      if (!name) return;
      ok.disabled = true;
      let r;
      try {
        r = await call("POST", "api/dirs", { json: { machine: st.machine, path: b.path, name }, headers: deviceAuth() });
      } catch {
        r = { status: 0 };
      }
      if (r.status === 201) return pick(r.body.path);
      ok.disabled = false;
      msg.textContent = r.body?.detail || "Couldn't make the folder. Try again.";
    });
    row.append(inp, ok);
    panel.append(row, msg);
    inp.focus();
  }

  // ---------- permission mode ----------
  /** Ask the bridge which modes the chosen Mac has and which is preselected. */
  async function loadModes() {
    const mach = st.machine;
    st.modes = null;
    renderModes();
    sync();
    const r = await get(`api/personas/modes?machine=${encodeURIComponent(mach)}`);
    if (mach !== st.machine) return; // he moved to another Mac meanwhile
    if (r.status === 401) return render();
    st.modes = r.status === 200 && Array.isArray(r.body?.modes) ? r.body : { machine: mach, modes: [], selected: "", failed: true };
    const ids = st.modes.modes;
    if (!st.modeTouched || !ids.includes(st.mode)) {
      st.mode = ids.includes(st.modes.selected) ? st.modes.selected : "";
      st.modeTouched = false;
    }
    if (!sheet.hidden) {
      renderModes();
      renderOutside();
      sync();
    }
  }

  // ---------- reads outside text ----------
  function renderOutside() {
    const box = body.querySelector(".na-outside");
    if (!box) return;
    box.textContent = "";
    const row = el("label", "na-switch");
    const sw = el("input");
    Object.assign(sw, { type: "checkbox", id: "newAgentOutside", checked: st.outsideText });
    sw.addEventListener("change", () => {
      st.outsideText = sw.checked;
      renderOutside();
    });
    const t = el("span", "na-switch-text");
    t.append(el("span", "", OUTSIDE_TEXT_LABEL), el("span", "hint na-outside-hint", outsideTextHint(st.outsideText, st.modes?.guard_on === true)));
    row.append(sw, t);
    box.append(row);
  }

  function renderModes() {
    const box = body.querySelector(".na-mode");
    if (!box) return;
    box.textContent = "";
    const sel = el("select");
    sel.id = "newAgentPermission";
    sel.setAttribute("aria-label", "Permissions");
    if (!st.modes) {
      sel.append(el("option", "", "Checking this Mac..."));
      sel.disabled = true;
      return box.append(sel);
    }
    const rows = modeOptions(st.modes.modes);
    if (!rows.length) { // that Mac could not say: no choice is offered and no mode is sent
      const op = el("option", "", "Claude's own default on this Mac");
      op.value = "";
      sel.append(op);
      sel.disabled = true;
      return box.append(sel, el("span", "hint na-mode-hint", "This Mac could not list its permission modes, so the agent starts the way Claude is set up there."));
    }
    for (const m of rows) {
      const op = el("option", "", m.label);
      op.value = m.id;
      sel.append(op);
    }
    sel.value = st.mode;
    const now = rows.find((m) => m.id === st.mode) || rows[0];
    const hint = el("span", `hint na-mode-hint${now.warn ? " na-mode-warn" : ""}`, now.hint);
    const why = !st.modeTouched && st.mode === st.modes.selected ? modeSource(st.modes) : "";
    const real = el("span", "hint na-mode-real", `${why ? why + " " : ""}Claude's name for this mode: `);
    real.append(el("code", "na-mode-id", now.id));
    sel.addEventListener("change", () => {
      st.mode = sel.value;
      st.modeTouched = true;
      renderModes();
    });
    box.append(sel, hint, real);
  }

  // ---------- the form ----------
  function sync() {
    const why = problem({ name: st.name, cwd: st.cwd, names: o.names() }) || (st.modes ? "" : "Checking this Mac's permission modes.");
    const btn = body.querySelector(".na-create");
    if (btn) btn.disabled = Boolean(why) || st.busy;
    const note = body.querySelector(".na-why");
    if (note) note.textContent = st.busy ? "" : st.name || st.cwd ? why : "";
  }

  function renderForm() {
    const name = el("input");
    name.type = "text";
    name.id = "newAgentName";
    name.maxLength = 40;
    name.autocomplete = "off";
    name.autocapitalize = "off";
    name.spellcheck = false;
    name.placeholder = "For example Garden";
    name.value = st.name;
    name.addEventListener("input", () => {
      const t = tidyName(name.value);
      if (t !== name.value) name.value = t;
      st.name = t;
      sync();
    });

    const mac = el("select");
    mac.id = "newAgentMachine";
    for (const m of st.machines) {
      const op = el("option", "", `${m.emoji ? m.emoji + " " : ""}${m.display || m.machine}${m.machine === st.local ? " (this Mac)" : ""}`);
      op.value = m.machine;
      mac.append(op);
    }
    mac.value = st.machine;
    mac.addEventListener("change", () => {
      st.machine = mac.value;
      st.cwd = "";
      st.browse = null;
      renderFolder();
      loadModes(); // each Mac has its own Claude, so its own list
    });

    const model = el("select");
    model.id = "newAgentModel";
    const addModels = (list, parent) => {
      for (const m of list || []) {
        const op = el("option", "", m.label || m.id);
        op.value = m.id;
        parent.append(op);
      }
    };
    addModels(st.models?.top, model);
    if (st.models?.more?.length) {
      const g = el("optgroup");
      g.label = "More";
      addModels(st.models.more, g);
      model.append(g);
    }
    model.value = st.model;
    model.addEventListener("change", () => (st.model = model.value));

    const prompt = el("textarea");
    prompt.id = "newAgentPrompt";
    prompt.rows = 3;
    prompt.maxLength = 4000;
    prompt.placeholder = "Optional. What should it do first?";
    prompt.value = st.prompt;
    prompt.addEventListener("input", () => (st.prompt = prompt.value));

    const folder = el("div", "na-folder");
    const create = el("button", "btn na-create", "Create agent");
    create.type = "button";
    create.addEventListener("click", submit);
    const folderRow = el("div", "na-field");
    folderRow.append(el("span", "na-label", "Folder"), folder, el("span", "hint", "Where the agent works. It can read and change files there."));
    const permRow = el("div", "na-field");
    permRow.append(el("span", "na-label", "Permissions"), el("div", "na-mode"));
    body.append(
      field("Name", name, "Its name everywhere: in this list, on the Mac and when you say it."),
      field("Mac", mac),
      permRow,
      el("div", "na-field na-outside"),
      folderRow,
      field("Model", model),
      field("First instruction", prompt),
      el("p", "na-why hint"),
      create,
      el("div", "na-result"),
    );
    renderFolder();
    renderModes();
    renderOutside();
    sync();
  }

  async function submit() {
    if (st.busy || !st.modes || problem({ name: st.name, cwd: st.cwd, names: o.names() })) return;
    st.busy = true;
    sync();
    const out = body.querySelector(".na-result");
    out.textContent = "";
    out.append(el("p", "hint na-wait", `Starting ${st.name} on ${st.machine}. This can take up to a minute.`));
    let r;
    try {
      r = await call("POST", "api/personas", { headers: deviceAuth(),
        json: { name: st.name, machine: st.machine, cwd: st.cwd, model: st.model, prompt: st.prompt.trim(), permission_mode: st.mode, outside_text: st.outsideText } });
    } catch {
      r = { status: 0 };
    }
    st.busy = false;
    if (r.status === 201) {
      const made = r.body;
      Object.assign(st, { name: "", prompt: "", cwd: "", browse: null, modeTouched: false, outsideText: true });
      sheet.hidden = true;
      return o.onCreated(made);
    }
    if (r.status === 401) return render(); // unpaired since the sheet opened
    out.textContent = "";
    out.append(el("p", "na-error", r.status === 0 ? "Couldn't reach the Mac. Nothing was created. Try again." : r.body?.detail || "The agent was not created."));
    if (r.body?.screen) {
      out.append(el("p", "hint", "What its screen showed:"), el("pre", "na-screen", r.body.screen));
    }
    sync();
  }

  // ---------- add an existing session ----------
  async function loadExisting() {
    const machine = st.machine;
    st.existing = { machine, loading: true, rows: [], checked: true, error: "", adding: "", failed: null };
    renderExistingList();
    const r = await get(`api/adoptable?machine=${encodeURIComponent(machine)}`);
    if (r.status === 401) return render();
    if (st.machine !== machine || st.entry !== "existing") return; // he moved on meanwhile
    st.existing = r.status === 200
      ? { machine, loading: false, rows: r.body.sessions || [], checked: r.body.checked !== false, error: "", adding: "", failed: null }
      : { machine, loading: false, rows: [], checked: true, error: r.body?.detail || "Couldn't reach the Mac. Try again.", adding: "", failed: null };
    renderExistingList();
  }

  function macLabel(machine) {
    const m = st.machines.find((x) => x.machine === machine);
    return m ? m.display || m.machine : machine;
  }

  function renderExisting() {
    const mac = el("select");
    mac.id = "newAgentExistingMachine";
    for (const m of st.machines) {
      const op = el("option", "", `${m.emoji ? m.emoji + " " : ""}${m.display || m.machine}${m.machine === st.local ? " (this Mac)" : ""}`);
      op.value = m.machine;
      mac.append(op);
    }
    mac.value = st.machine;
    mac.addEventListener("change", () => {
      st.machine = mac.value;
      st.cwd = "";
      st.browse = null;
      loadExisting();
    });
    body.append(
      field("Mac", mac),
      el("p", "hint na-adopt-note", ADOPT_NOTE),
      el("p", "hint na-adopt-caution", ADOPT_CAUTION),
      el("div", "na-existing"),
    );
    if (st.existing?.machine === st.machine && !st.existing.error) renderExistingList();
    else loadExisting();
  }

  function sessionRow(r, ready) {
    const row = el("div", `na-session${ready ? "" : " na-blocked"}`);
    row.dataset.sid = r.session_id;
    const text = el("div", "na-session-text");
    text.append(el("span", "na-session-name", r.name || r.session_id.slice(0, 8)));
    const bits = [r.cwd ? folderName(r.cwd) : "", lastUsedText(r.last_active) && `last used ${lastUsedText(r.last_active)}`,
      r.started_in === "desktop" ? "from the Claude desktop app" : ""].filter(Boolean);
    text.append(el("span", "hint", bits.join(" · ")));
    const ex = st.existing;
    const failedHere = ex.failed?.sid === r.session_id; // its error below says the same, once
    if (!ready && !failedHere) text.append(el("span", "na-session-why", notAddableText(r)));
    row.append(text);
    if (ready) {
      const add = el("button", "btn small na-add", "Add");
      add.type = "button";
      add.disabled = Boolean(st.existing.adding);
      add.addEventListener("click", () => adopt(r));
      row.append(add);
    }
    if (ex.adding === r.session_id) row.append(el("p", "hint na-wait", `Adding ${r.name}. This can take up to a minute.`));
    if (failedHere) {
      row.append(el("p", "na-error", ex.failed.detail));
      if (ex.failed.screen) row.append(el("p", "hint", "What its screen showed:"), el("pre", "na-screen", ex.failed.screen));
    }
    return row;
  }

  function renderExistingList() {
    const box = body.querySelector(".na-existing");
    const ex = st.existing;
    if (!box || !ex) return;
    box.textContent = "";
    if (ex.loading) return box.append(el("p", "hint", `Looking for sessions on ${macLabel(ex.machine)}...`));
    const again = () => {
      const b = el("button", "btn small ghost na-again", "Try again");
      b.type = "button";
      b.addEventListener("click", loadExisting);
      return b;
    };
    if (ex.error) return box.append(el("p", "na-error", ex.error), again());
    if (!ex.checked) box.append(el("p", "na-error", `Couldn't check which sessions are open on ${macLabel(ex.machine)}, so none can be added right now.`), again());
    const { ready, blocked } = splitAdoptable(ex.rows);
    if (!ready.length && !blocked.length) {
      return box.append(el("p", "hint na-empty", `No other Claude sessions on ${macLabel(ex.machine)} from the last 30 days.`));
    }
    if (ready.length) {
      box.append(el("p", "na-sub", "Ready to add"));
      for (const r of ready) box.append(sessionRow(r, true));
    }
    if (blocked.length) {
      box.append(el("p", "na-sub", ex.checked ? "Open somewhere else, or can't be added" : "Not checked"));
      for (const r of blocked) box.append(sessionRow(r, false));
    }
  }

  async function adopt(r) {
    const ex = st.existing;
    if (!ex || ex.adding || st.busy) return;
    ex.adding = r.session_id;
    ex.failed = null;
    st.busy = true;
    renderExistingList();
    let res;
    try {
      res = await call("POST", "api/adopt", { headers: deviceAuth(), json: { machine: ex.machine, session_id: r.session_id, name: r.name || "" } });
    } catch {
      res = { status: 0 };
    }
    st.busy = false;
    ex.adding = "";
    if (res.status === 201) {
      st.existing = null;
      sheet.hidden = true;
      return o.onCreated({ ...res.body, created: res.body.created || r.name });
    }
    if (res.status === 401) return render();
    ex.failed = { sid: r.session_id, detail: res.status === 0 ? "Couldn't reach the Mac. Nothing was added. Try again." : res.body?.detail || "It was not added.",
      screen: res.body?.screen || "" };
    if (res.body?.open) { // it opened somewhere since the list was made: show it as such
      ex.rows = ex.rows.map((x) => (x.session_id === r.session_id ? { ...x, addable: false, open: true, where: res.body.open, reason: res.body.detail } : x));
    }
    renderExistingList();
  }

  const ENTRIES = [
    { id: "new", label: "New agent", render: renderForm },
    { id: "existing", label: "Add an existing session", render: renderExisting },
  ];

  async function load() {
    const [mach, models] = await Promise.all([o.machines().catch(() => null), o.models().catch(() => null)]);
    st.machines = mach?.machines?.length ? mach.machines : st.machines;
    st.local = mach?.local || st.local || "";
    if (!st.machine || !st.machines.some((m) => m.machine === st.machine)) st.machine = st.local || st.machines[0]?.machine || "";
    st.models = models || st.models;
    const ids = [...(st.models?.top || []), ...(st.models?.more || [])].map((m) => m.id);
    if (!ids.includes(st.model)) st.model = newestModel(st.models);
    st.modeTouched = false; // every opening starts from the last agent's mode again
    loadModes(); // not waited for: the form shows at once and the picker fills in when the Mac answers
  }

  function render() {
    body.textContent = "";
    if (!isPaired()) return renderUnpaired();
    const cur = ENTRIES.find((e) => e.id === st.entry) || ENTRIES[0];
    if (ENTRIES.length > 1) {
      const tabs = el("div", "na-entries");
      tabs.setAttribute("role", "tablist");
      for (const e of ENTRIES) {
        const b = el("button", `btn small ${e === cur ? "na-entry-on" : "ghost"}`, e.label);
        b.type = "button";
        b.dataset.entry = e.id;
        b.setAttribute("role", "tab");
        b.setAttribute("aria-selected", String(e === cur));
        b.addEventListener("click", () => {
          if (st.busy || e === cur) return;
          st.entry = e.id;
          render();
        });
        tabs.append(b);
      }
      body.append(tabs);
    }
    cur.render();
  }

  async function open() {
    sheet.hidden = false;
    body.textContent = "";
    st.existing = null; // sessions open and close all the time: ask the Mac again
    if (!isPaired()) return renderUnpaired();
    body.append(el("p", "hint", "Loading..."));
    await load();
    if (!sheet.hidden) render();
  }

  document.getElementById("newAgentBtn")?.addEventListener("click", open);
  const api = { open, close, state: st };
  window.__newAgent = api;
  return api;
}
