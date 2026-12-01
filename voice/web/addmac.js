// addmac.js: the "Add a Mac" sheet. Joins another Mac to the fleet from the app, with no
// terminal: the owner names it and says how this Mac reaches it (account@name); the bridge does the
// steps and this sheet shows each one in plain words. Bridge side: bridge/app/addmac.py.
//
// Only a paired device can add a Mac (approvals.js holds the pairing). When a step needs the owner
// (that Mac's password once, a GitHub key, installing Claude Code, signing in to Claude) the
// sheet shows just that. A password or a sign-in code goes to the bridge once and is cleared
// from the page at once; nothing here stores it.

import { call, deviceAuth, isPaired } from "./approvals.js";

export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
export const TARGET_RE = /^(?:[A-Za-z0-9._-]{1,64}@)?[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;
const POLL_MS = 1200;

/** What the owner typed, made into a valid Mac name: lower case, spaces become dashes. */
export function tidyMacName(raw) {
  return String(raw || "").toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "").replace(/^-+/, "").slice(0, 31);
}

/** Why Add is not ready, or "" when it is. */
export function problem({ name, target } = {}) {
  if (!name) return "Give the Mac a name.";
  if (!NAME_RE.test(name)) return "Use letters, digits or dashes.";
  if (!target) return "Say how this Mac reaches it, for example studio@studiomac.";
  if (!TARGET_RE.test(target) || target.startsWith("-")) return "That is not a Mac name or account@name.";
  return "";
}

/** One plain line for where the add stands. */
export function summary(job) {
  if (!job) return "";
  const at = job.steps?.find((s) => s.state === "failed" || s.state === "needs" || s.state === "running");
  if (job.state === "done") return job.dry_run ? "Dry run done. Nothing was changed." : `${job.name} is in the fleet.`;
  if (job.state === "failed") return `Stopped at: ${at?.label || "a step"}.`;
  if (job.state === "cancelled") return "Cancelled.";
  if (job.state === "needs") return "Waiting for you.";
  return at ? `${at.label}...` : "Working...";
}

export const DOT = { ok: "ok", failed: "bad", needs: "wait", running: "busy", pending: "" };

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function button(text, cls, onClick, id) {
  const b = el("button", cls || "btn", text);
  b.type = "button";
  if (id) b.id = id;
  b.addEventListener("click", onClick);
  return b;
}
function field(label, control, hint) {
  const row = el("label", "na-field");
  row.append(el("span", "na-label", label), control);
  if (hint) row.append(el("span", "hint", hint));
  return row;
}

/**
 * Mount the sheet (index.html #addMacSheet, opened by #addMacBtn).
 * opts: { openPairing(), onAdded(job) }. Returns { open, close, state }.
 */
export function mountAddMac(opts = {}) {
  const o = { openPairing() {}, onAdded() {}, ...opts };
  const sheet = document.getElementById("addMacSheet");
  const body = document.getElementById("addMacBody");
  if (!sheet || !body) return { open() {}, close() {} };
  const st = { name: "", target: "", dry: false, job: null, busy: false, error: "", timer: 0, announced: "" };

  const close = () => {
    sheet.hidden = true;
    clearTimeout(st.timer);
  };
  document.getElementById("addMacClose")?.addEventListener("click", close);
  sheet.addEventListener("click", (e) => e.target === sheet && close());
  window.addEventListener("agentoperator:pairing", () => !sheet.hidden && render());

  async function req(method, path, json) {
    try {
      return await call(method, path, { json, headers: deviceAuth() });
    } catch {
      return { status: 0, body: null };
    }
  }

  function take(r) {
    if (r.status === 401) return render();
    if (r.body?.job || r.body?.steps) st.job = r.body.job || r.body;
    st.error = r.status === 0 ? "Couldn't reach the bridge. Try again." : r.body?.ok === false ? r.body.why || ""
      : r.status >= 400 ? r.body?.detail || "That did not work." : "";
    if (st.job?.state === "done" && !st.job.dry_run && st.announced !== st.job.id) {
      st.announced = st.job.id;
      o.onAdded(st.job);
    }
    render();
    poll();
  }

  function poll() {
    clearTimeout(st.timer);
    if (sheet.hidden || st.job?.state !== "running") return;
    st.timer = setTimeout(async () => {
      if (sheet.hidden || !st.job) return;
      const r = await req("GET", `api/macs/add/${st.job.id}`);
      if (r.status === 200) st.job = r.body;
      render();
      poll();
    }, POLL_MS);
  }

  async function answer(json) {
    if (st.busy || !st.job) return;
    st.busy = true;
    render();
    const r = await req("POST", `api/macs/add/${st.job.id}/answer`, json);
    st.busy = false;
    take(r);
  }

  // ---------- unpaired ----------
  function renderUnpaired() {
    body.append(el("p", "na-lead", "Pair this device first."),
      el("p", "hint", "Only a paired device can add a Mac. You pair once: this device shows a short code and you confirm it on your Mac."),
      button("Pair this device", "btn", () => o.openPairing(), "addMacPair"));
  }

  // ---------- the form ----------
  function sync() {
    const why = problem({ name: st.name, target: st.target });
    const b = body.querySelector(".am-start");
    if (b) b.disabled = Boolean(why) || st.busy;
    const note = body.querySelector(".na-why");
    if (note) note.textContent = st.name || st.target ? why : "";
  }

  function renderForm() {
    const name = el("input");
    Object.assign(name, { type: "text", id: "addMacName", maxLength: 31, autocomplete: "off", autocapitalize: "off", spellcheck: false, placeholder: "For example studio", value: st.name });
    name.addEventListener("input", () => {
      const t = tidyMacName(name.value);
      if (t !== name.value) name.value = t;
      st.name = t;
      sync();
    });
    const target = el("input");
    Object.assign(target, { type: "text", id: "addMacTarget", maxLength: 200, autocomplete: "off", autocapitalize: "off", spellcheck: false, placeholder: "account@studiomac", value: st.target });
    target.addEventListener("input", () => {
      st.target = target.value.trim();
      sync();
    });
    const dry = el("label", "na-perm");
    const box = el("input");
    Object.assign(box, { type: "checkbox", id: "addMacDry", checked: st.dry });
    box.addEventListener("change", () => (st.dry = box.checked));
    const t = el("span", "na-perm-text");
    t.append(el("span", "", "Only show what it would do"), el("span", "hint", "A dry run: the same checks, nothing is installed or changed."));
    dry.append(box, t);
    body.append(
      el("p", "hint", "Join another Mac to the fleet. It needs Remote Login turned on (System Settings, General, Sharing). If this Mac has no key there yet, you type that Mac's password here once."),
      field("Name", name, "What the fleet calls it."),
      field("How this Mac reaches it", target, "The Mac's network name, or its account and name, for example studio@studiomac."),
      dry,
      el("p", "na-why hint"),
      button("Add Mac", "btn am-start", start),
    );
    if (st.error) body.append(el("p", "na-error", st.error));
    sync();
  }

  async function start() {
    if (st.busy || problem({ name: st.name, target: st.target })) return;
    st.busy = true;
    sync();
    const r = await req("POST", "api/macs/add", { name: st.name, target: st.target, dry_run: st.dry });
    st.busy = false;
    take(r);
  }

  // ---------- a job ----------
  function renderSteps(job) {
    const list = el("ol", "am-steps");
    for (const s of job.steps || []) {
      if (s.state === "pending" && job.state !== "running") continue;
      const li = el("li", `am-step am-${s.state}`);
      li.dataset.step = s.id;
      const head = el("div", "am-step-head");
      head.append(el("span", `am-dot ${DOT[s.state] || ""}`), el("span", "am-label", s.label));
      li.append(head);
      if (s.say) li.append(el("p", "am-say", s.say));
      if (s.lines?.length) {
        const d = el("details", "am-lines");
        d.append(el("summary", "", "What it printed"), el("pre", "na-screen", s.lines.join("\n")));
        li.append(d);
      }
      list.append(li);
    }
    return list;
  }

  function renderNeed(job) {
    const n = job.need;
    if (!n) return null;
    const box = el("div", "am-need");
    box.dataset.kind = n.kind;
    const err = st.error ? el("p", "na-error", st.error) : null;
    if (n.kind === "password") {
      const pw = el("input");
      Object.assign(pw, { type: "password", id: "addMacPassword", autocomplete: "off", maxLength: 1024 });
      const go = button("Add this Mac's key", "btn am-go", () => {
        const v = pw.value;
        pw.value = "";
        if (v) answer({ kind: "password", password: v });
      });
      box.append(field(`Password for ${n.account ? `${n.account} on ` : ""}${n.host}`, pw,
        "Used once to add this Mac's key there, then dropped. Not kept, not logged."), go);
      box.append(el("p", "hint", "The key this Mac adds:"), el("pre", "na-screen am-key", n.key || ""));
    } else if (n.kind === "github_key") {
      if (!n.key) {
        box.append(el("p", "", "Make a read-only key for that Mac, then add it to GitHub."), button("Make a key for it", "btn am-go", () => answer({ kind: "github_key", action: "make" })));
      } else {
        box.append(el("p", "hint", "Its key (read only, for fetching Agent Operator):"), el("pre", "na-screen am-key", n.key));
        if (n.can_add) box.append(button("Add it to GitHub for me", "btn am-go", () => answer({ kind: "github_key", action: "add_for_me" })));
        if (n.link) {
          const a = el("a", "btn ghost", "Open GitHub");
          Object.assign(a, { href: n.link, target: "_blank", rel: "noopener" });
          box.append(a);
        }
        box.append(button("I added it, check again", "btn ghost am-check", () => answer({ kind: "github_key", action: "check" })));
      }
    } else if (n.kind === "install_claude") {
      box.append(el("p", "", "Install Claude Code there with Anthropic's own installer? It goes in that account's home folder; no administrator needed."),
        button("Install Claude Code", "btn am-go", () => answer({ kind: "install_claude" })));
    } else if (n.kind === "signin") {
      if (n.why) box.append(el("p", "hint", n.why));
      box.append(button("Sign in with my Claude account", "btn am-go", () => answer({ kind: "signin", method: "login" })),
        el("p", "hint", "Best: its agents then show in the Claude app."),
        button("Use a long-lived token", "btn ghost am-token", () => answer({ kind: "signin", method: "token" })),
        el("p", "hint", "Works when that Mac's own login cannot be used by its agents. Kept in that Mac's keychain."));
    } else if (n.kind === "signin_code") {
      const a = el("a", "btn am-open", "Open the sign-in page");
      Object.assign(a, { href: n.url, target: "_blank", rel: "noopener" });
      const code = el("input");
      Object.assign(code, { type: "text", id: "addMacCode", autocomplete: "off", autocapitalize: "off", spellcheck: false, maxLength: 600, placeholder: "Paste the code" });
      const go = button("Send code", "btn am-go", () => {
        const v = code.value.trim();
        code.value = "";
        if (v) answer({ kind: "signin_code", code: v });
      });
      box.append(el("p", "", "Sign in there, then paste the code it shows."), a, field("Code", code), go);
    }
    if (err) box.append(err);
    if (st.busy) box.querySelectorAll("button").forEach((b) => (b.disabled = true));
    return box;
  }

  function renderJob(job) {
    body.append(el("p", `na-lead am-summary am-${job.state}`, summary(job)));
    if (job.dry_run) body.append(el("p", "hint", "Dry run: nothing is installed or changed."));
    body.append(renderSteps(job));
    const need = renderNeed(job);
    if (need) body.append(need);
    else if (st.error) body.append(el("p", "na-error", st.error));
    const foot = el("div", "am-foot");
    if (job.state === "failed") foot.append(button("Try again", "btn am-retry", () => answer({ kind: "retry" })));
    if (job.state === "running" || job.state === "needs") {
      foot.append(button("Cancel", "btn ghost am-cancel", async () => take(await req("DELETE", `api/macs/add/${job.id}`))));
    } else {
      foot.append(button(job.state === "done" ? "Add another" : "Start over", "btn ghost am-again", () => {
        st.job = null;
        st.error = "";
        render();
      }));
    }
    body.append(foot);
  }

  function render() {
    body.textContent = "";
    if (!isPaired()) return renderUnpaired();
    if (st.job) return renderJob(st.job);
    renderForm();
  }

  async function open() {
    sheet.hidden = false;
    body.textContent = "";
    if (!isPaired()) return renderUnpaired();
    body.append(el("p", "hint", "Loading..."));
    const r = await req("GET", "api/macs/add");
    if (r.status === 401) return render();
    const j = r.body?.job;
    st.job = j && (j.state === "running" || j.state === "needs") ? j : st.job;
    st.error = "";
    if (!sheet.hidden) render();
    poll();
  }

  document.getElementById("addMacBtn")?.addEventListener("click", open);
  const api = { open, close, state: st };
  window.__addMac = api;
  return api;
}
