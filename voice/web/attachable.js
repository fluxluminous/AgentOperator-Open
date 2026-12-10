// attachable.js: whether a roster row can be opened here, and one plain sentence when it cannot.
// The sentence never starts with "Name:" because iOS reads "MabelPantry: Not attachable..." as a
// URL with scheme "mabelpantry" and copies it URL-encoded ("mabelpantry:%20Not%20attachable...").

export function isAttachable(s) {
  return s.attachable === true;
}

/** One plain English sentence saying why `s` cannot be opened here ("" if it can).
 *  name: who to call it ("MabelPantry", or "It" under the name in the roster). */
export function notAttachableText(s, name) {
  if (isAttachable(s)) return "";
  const who = name || s.name || "This session";
  const reason = String(s.reason || "");
  const remote = /^on (\S+?), open outside tmux/.exec(reason);
  // Plain words: the person never needs to know about tmux. A session open in a window the
  // app cannot reach is one the person opened themselves; the operator can bring it in.
  if (remote) return `${who} is open in a window on ${s.machine_display || s.machine || remote[1]} that the app can't reach. Ask the operator to bring it in.`;
  if (s.owner === "terminal") return `${who} is open in a window the app can't reach. Ask the operator to bring it in.`;
  if (reason === "cwd missing") return `${who} isn't on this Mac.`;
  return `${who} can't be opened here.`;
}

const OPEN_WHERE = {
  desktop: "It is open in the Claude desktop app right now. Quit the Claude desktop app, then add it.",
  terminal: "It is open in a terminal right now. Close it there, then add it.",
  program: "Another program on this Mac is running it right now.",
};

/** Why an existing Claude session (the "Add an existing session" list) cannot be added now, in
 *  one plain sentence, or "" when it can. Open somewhere means it is never taken over: a second
 *  copy would split the conversation. No terminal words. */
export function notAddableText(row) {
  if (!row || row.addable) return "";
  if (row.open && OPEN_WHERE[row.where]) return OPEN_WHERE[row.where];
  return String(row.reason || "") || "It can't be added right now.";
}
