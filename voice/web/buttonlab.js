// buttonlab.js: "Talk buttons" inside Settings > Bluetooth lab (iPhone app only).
//
// The user's own steps for a Bluetooth talk button, on the native ButtonLink module
// (voice/ios/native/App/App/ButtonLink*.swift, Capacitor.Plugins.ButtonLink):
//  - Find my button (a short scan) and suggestions: devices that look like buttons, known ones
//    (KNOWN_BUTTONS) on top by product name, usable without learning. Never
//    connected until the user taps "Use as my button" and then Allow in the phone's own dialog.
//  - "Use as my button" also on every row of the lab's scan list (blelab.js scanRowExtra).
//  - The user's buttons: connected or not, recognised or not, Learn a button, Forget.
//  - Learn a button: press and release it 3 times; the app finds the signal, saves a
//    profile for that device and button, and the button mapping (Settings > Bluetooth buttons)
//    opens.
// Agents have no way in here: nothing on this screen is reachable from the bridge.
// Without the plugin nothing here runs.

export const CONNECT_TITLE = "Connect a button"; // its Settings section, outside the Developer box
export const PRESSES = 3;

/** Known talk buttons by advertised name: the same table as the app's ButtonProfiles
 *  (ButtonLinkPure.swift builtinJSON; tests/buttonlab.test.mjs checks they match). The page uses it
 *  to put known buttons at the top of the lists, by their product name, also on a shell that
 *  predates a profile. Using one needs no learning on a shell that has its profile. */
export const KNOWN_BUTTONS = [
  { id: "pryme-smart", label: "Pryme BT-PTT-Z-SMART", names: ["PTT-M"], service: "FFE0" },
  { id: "pryme-z", label: "Pryme BT-PTT-Z / ZU / Super Mini / Ring", names: ["PTT-Z", "PTT-U"], service: "FFE0" },
  { id: "btech-bs-ptt", label: "BTECH BS-PTT", names: ["PTT-1"], service: "FFE0" },
  { id: "klein-blu-ptt", label: "Klein Blu-PTT / B02PTT", names: ["Blu-PTT", "B02PTT", "CODA"], service: "89A8591D-BB19-485B-9F59-58492BC33E24" },
  { id: "blueparrott", label: "BlueParrott / Jabra button", names: ["BlueParrott"], service: "95665A00-8704-11E5-960C-0002A5D5C51B" },
  { id: "anytone-bp02", label: "AnyTone BP-02", names: ["BP-02", "ANYTONE"], service: "FF01" },
  { id: "pinetime-ao", label: "PineTime (Agent Operator firmware)", names: ["InfiniTime", "Pinetime-JF"], service: "A0A00000-6167-4F70-9E2D-506954696D65" },
  { id: "omi-cv1", label: "Omi pendant", names: ["Omi"], service: "23BA7924-0000-1000-7450-346EAC492E92" },
  { id: "generic-ffe0", label: "Generic Zello button (PTT-Z01, YPC21)", names: ["PTT-Z01"], service: "FFE0" },
];

/** Short 16-bit form for Bluetooth base UUIDs, upper case otherwise (ButtonProfiles.norm). */
export function normUuid(u) {
  const s = String(u || "").trim().toUpperCase();
  if (s.length === 36 && s.startsWith("0000") && s.endsWith("-0000-1000-8000-00805F9B34FB")) return s.slice(4, 8);
  return s.startsWith("0X") ? s.slice(2) : s;
}

/** The known button for an advertised name (longest prefix wins, case ignored), or, with no
 *  name match, the one whose service is advertised and unique to it. Null: unknown. */
export function knownButton(name, services = [], list = KNOWN_BUTTONS) {
  const n = String(name || "").toUpperCase();
  let best = null;
  let len = 0;
  for (const p of list) {
    for (const pre of p.names) {
      if (pre && n.startsWith(pre.toUpperCase()) && pre.length > len) {
        best = p;
        len = pre.length;
      }
    }
  }
  if (best) return best;
  const adv = new Set((services || []).map(normUuid));
  const bySvc = list.filter((p) => adv.has(normUuid(p.service)));
  return bySvc.length === 1 ? bySvc[0] : null;
}

/** A scanned or suggested device's product name: the app's match first, else the page's. */
export function knownLabel(d) {
  return (d && (d.profile || knownButton(d.name, d.services)?.label)) || "";
}

/** Known buttons first (in their order), then the rest as they came. A new array. */
export function knownFirst(list = []) {
  return [...list.filter((d) => knownLabel(d)), ...list.filter((d) => !knownLabel(d))];
}

/** One line for one of the owner's buttons. */
export function buttonLine(d) {
  if (!d) return "";
  const how = { confirmed: "recognised", guessed: "recognised (untested profile)", learned: "learned" }[d.confidence] || "not recognised: learn its buttons";
  const parts = [d.connected ? "Connected" : "Not connected (press it to wake it)", how];
  if (d.pairing) parts.push("asked to pair: tap Pair if iOS asks");
  else if (d.problem && d.confidence !== "none") parts.push(d.problem);
  return parts.join(", ") + ".";
}

/** The talk mic choices while an Omi pendant is linked (native TalkMic, setTalkMic). */
export const TALK_MICS = [
  { value: "pendant", label: "Pendant" },
  { value: "headset", label: "Headset or phone" },
];

/** What an Omi pendant can do with the firmware it runs, and which mic a talk uses. d.pendant:
 *  {firmware: unknown | stock | custom, holds}, d.talkMic, d.micLive (the app's status). */
export function pendantLine(d) {
  const p = d?.pendant;
  if (!p) return "";
  const fw = {
    custom: "Pendant firmware: hold to talk, presses and taps after release all work.",
    stock: "Stock Omi firmware: single and double press only, no hold to talk (a 3 s hold switches it off).",
  }[p.firmware] || "Press it once to see what its firmware can do.";
  let mic = "";
  if (d.talkMic === "headset") mic = "Talks use the headset or phone mic.";
  else if (d.talkMic === "pendant") mic = d.micLive ? "Talks use the pendant's mic." : "Talks use the pendant's mic once its audio arrives (the phone's until then).";
  return [fw, mic, "Keep the Omi app closed: the pendant talks to one app at a time."].filter(Boolean).join(" ");
}

/** One suggested device: a known one by its product name first ("BTECH BS-PTT · PTT-1 ·
 *  ready, no learning · -60 dBm"), an unknown one by its advertised name. */
export function suggestionLine(s) {
  const known = knownLabel(s);
  return [known || s?.name || "(no name)", known ? s?.name : "", known ? "ready, no learning" : "", s?.rssi ? `${s.rssi} dBm` : ""].filter(Boolean).join(" · ");
}

/** What to say while learning or after it. */
export function learnText(ev, asked = PRESSES) {
  if (!ev) return "";
  const n = ev.asked || asked;
  switch (ev.phase) {
    case "listening":
      return `Press and release ${ev.label || "the button"} ${n} times, holding each about a second.`;
    case "progress":
      return `${Math.min(ev.presses || 0, n)} of ${n} presses.`;
    case "done":
      return `Learned ${ev.label || "the button"}.${ev.note ? ` ${ev.note}` : ""} Now choose what it does.`;
    case "failed":
      return ev.message || "No button found. Try again.";
    case "cancelled":
      return "Learning cancelled.";
    default:
      return "";
  }
}

/** Learn choices for one device: its buttons, then a new one. */
export function learnChoices(d) {
  return [...(d?.buttons || []).map((b) => ({ key: b.key, label: b.label || b.key })), { key: "", label: "Another button" }];
}

/**
 * ctx: settingsCard(), flash(text), clog(ev, d), openMapping(). Returns null without the plugin.
 * The block has its own Settings section (#buttonConnectSection, "Connect a button"), right after
 * the Buttons grid: adding the owner's button is a user action, so it stays out of the Developer box
 * that holds the rest of the Bluetooth lab (devbox.js).
 */
export function mountButtonLab(ctx, P = globalThis.window?.Capacitor?.Plugins?.ButtonLink) {
  if (!P || typeof P.status !== "function" || typeof P.use !== "function") return null;
  let status = null;
  let note = "";
  const log = (ev, d = {}) => {
    try {
      ctx.clog?.(ev, d);
    } catch {}
  };
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const btn = (label, onClick, cls = "btn small") => {
    const b = el("button", cls, label);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  };

  function host() {
    const card = ctx.settingsCard?.();
    if (!card) return null;
    let sec = card.querySelector("#buttonConnectSection");
    if (!sec) {
      sec = el("section");
      sec.id = "buttonConnectSection";
      sec.appendChild(el("h3", "", CONNECT_TITLE));
      const box = el("div");
      box.id = "btnLab";
      sec.appendChild(box);
      card.appendChild(sec);
    }
    const grid = card.querySelector("#buttonsSection");
    if (grid && grid.nextElementSibling !== sec) grid.after(sec); // under the Buttons grid
    return sec.querySelector("#btnLab");
  }

  function render() {
    const box = host();
    if (!box) return;
    box.textContent = "";
    box.appendChild(el("p", "hint", "Your button stays connected, also when the phone is locked. Agents cannot use it."));
    const ul = el("ul", "ble-list");
    for (const d of status?.devices || []) {
      const li = el("li");
      li.appendChild(el("span", "", `${d.name || "Button"}: ${buttonLine(d)}`));
      if (d.pendant) {
        li.appendChild(el("p", "hint", pendantLine(d)));
        if (typeof P.setTalkMic === "function") {
          const lab = el("label", "", "Talk mic ");
          const sel = el("select");
          sel.setAttribute("aria-label", "Talk mic");
          for (const m of TALK_MICS) {
            const o = el("option", "", m.label);
            o.value = m.value;
            sel.appendChild(o);
          }
          sel.value = d.talkMic === "headset" ? "headset" : "pendant";
          sel.addEventListener("change", () => setMic(sel.value));
          lab.appendChild(sel);
          li.appendChild(lab);
        }
      } else if (d.connected) {
        const sel = el("select");
        sel.setAttribute("aria-label", `Which button of ${d.name || "the button"} to learn`);
        for (const c of learnChoices(d)) {
          const o = el("option", "", c.label);
          o.value = c.key;
          sel.appendChild(o);
        }
        li.appendChild(sel);
        li.appendChild(btn("Learn a button", () => learn(d, sel.value, sel.selectedOptions?.[0]?.textContent)));
      }
      li.appendChild(btn("Forget", () => forget(d), "btn ghost small"));
      ul.appendChild(li);
    }
    if (!(status?.devices || []).length) ul.appendChild(el("li", "hint", "None yet."));
    box.appendChild(ul);
    if (status?.learning) {
      const row = el("div", "ble-row");
      row.appendChild(el("span", "ble-attention", note || learnText({ phase: "listening", ...status.learning })));
      row.appendChild(btn("Cancel", () => P.learnStop({ save: false }).catch(() => {}), "btn ghost small"));
      box.appendChild(row);
    } else if (note) box.appendChild(el("p", "hint ble-attention", note));
    const sug = (status?.suggested || []).filter((s) => !(status?.devices || []).some((d) => d.id === s.id));
    if (sug.length) {
      box.appendChild(el("p", "hint", "Looks like a talk button:"));
      const sl = el("ul", "ble-list");
      for (const s of knownFirst(sug)) {
        const li = el("li");
        li.appendChild(el("span", "", suggestionLine(s)));
        li.appendChild(btn("Use as my button", () => use(s)));
        sl.appendChild(li);
      }
      box.appendChild(sl);
    }
    const row = el("div", "ble-row");
    const find = btn(status?.finding ? "Looking..." : "Find my button", findNow);
    find.disabled = Boolean(status?.finding);
    row.appendChild(find);
    box.appendChild(row);
  }

  async function refresh() {
    try {
      status = await P.status();
    } catch {
      status = null;
    }
    render();
    return status;
  }

  async function use(d) {
    log("button-use", {});
    const r = await P.use({ id: d.id, name: d.name || "" }).catch((e) => ({ ok: false, message: String(e?.message || e) }));
    if (!r?.ok) ctx.flash?.(r?.message || "Not added.");
    else ctx.flash?.(`${d.name || "Button"} is your talk button. Press it once to connect.`);
    refresh();
  }

  async function setMic(mic) {
    await P.setTalkMic?.({ mic }).catch(() => {});
    log("button-talk-mic", { mic });
    refresh();
  }

  async function forget(d) {
    await P.forget({ id: d.id }).catch(() => {});
    log("button-forget", {});
    refresh();
  }

  async function findNow() {
    await P.find?.().catch(() => {});
    refresh();
  }

  async function learn(d, key, label) {
    note = "";
    const r = await P.learnStart({ id: d.id, key: key || "", label: key ? label || "" : "", presses: PRESSES }).catch((e) => ({ ok: false, message: String(e?.message || e) }));
    if (!r?.ok) ctx.flash?.(r?.message || "Could not start learning.");
    refresh();
  }

  P.addListener?.("devices", (s) => {
    if (s && Array.isArray(s.devices)) status = s;
    render();
  });
  P.addListener?.("learn", (ev) => {
    note = learnText(ev);
    log("button-learn", { phase: ev?.phase, presses: ev?.presses });
    if (ev?.phase === "done") {
      ctx.flash?.(note);
      ctx.openMapping?.();
    }
    refresh();
  });
  P.addListener?.("pairing", (ev) => {
    note = ev?.message || "";
    ctx.flash?.(note);
    render();
  });
  document.addEventListener?.("visibilitychange", () => document.visibilityState === "visible" && refresh());
  refresh();

  return {
    refresh,
    render,
    /** The lab redrew its section: draw this block once if it is not there yet. */
    ensure() {
      if (!ctx.settingsCard?.()?.querySelector("#btnLab")) render();
    },
    /** For blelab.js: the scan list with known buttons on top, and a row's product name. */
    sortRows: knownFirst,
    rowLabel: (d) => (d?.blocked ? "" : knownLabel(d)),
    /** For blelab.js: a "Use as my button" button on a scan row (none for blocked ones or the owner's own). */
    rowButton(d) {
      if (!d?.id || d.blocked || (status?.devices || []).some((x) => x.id === d.id)) return null;
      return btn("Use as my button", () => use(d), "btn ghost small");
    },
    get status() {
      return status;
    },
  };
}
