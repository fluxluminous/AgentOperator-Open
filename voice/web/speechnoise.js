// speechnoise.js: what is only noise when heard, said short. The page's half of one rule set;
// the bridge's half is chunker.py (clean_for_speech) and the two say the same words.
//
// A reply's link was once read digit by digit; long numbers, links and terminal commands are
// never spoken as such. Rules:
//   a URL (http, https, www, a bare domain with a path)  "link to example.com" (links.js)
//   inline code that is a terminal command               "a command"
//   a git remote (git@github.com:me/repo.git)            "a git address"
//   a path                                               its file name, or "a file path"
//   a UUID                                               "an id"
//   a hex id or hash                                     its first four characters
//   a run of 7 or more digits                            "a long number"
// Years, prices, times, percentages, speeds and ordinary inline code words are kept. The
// same stand-in said again right after is said once. Only speech changes; the shown text
// never does, and the read-along finds a sentence with a stand-in by skipping the span it
// stands for (replay.js locateSentence).

const COMMANDS = new Set([
  "git", "ssh", "scp", "rsync", "cd", "ls", "cat", "rm", "mv", "cp", "mkdir", "touch", "ln",
  "npm", "npx", "node", "yarn", "pnpm", "pip", "pip3", "python", "python3", "pytest", "uv",
  "brew", "curl", "wget", "sudo", "chmod", "chown", "grep", "rg", "find", "sed", "awk",
  "launchctl", "tail", "head", "open", "kill", "pkill", "ps", "docker", "make", "swift",
  "xcodebuild", "xcrun", "defaults", "echo", "export", "source", "bash", "sh", "zsh",
  "tailscale", "gh", "cargo", "go", "osascript", "security", "plutil", "codesign", "claude",
]);

export const STAND_INS = ["a link", "a long number", "an id", "a command", "a file path", "a git address", "an image"];
/** A stand-in as spoken, for matching ("link to example.com" or one of STAND_INS). */
export const STAND_IN_SRC = String.raw`link to [\w.-]*\w|` + STAND_INS.join("|");

const TLDS = "com|org|net|io|dev|ai|co|gov|edu|xyz|us|uk";
const WWW_URL = new RegExp(String.raw`(?<![\w@./-])(?:www\.[^\s<>()\[\]]*|(?:[a-z0-9-]+\.)+(?:${TLDS})\/[^\s<>()\[\]]*)[^\s<>()\[\].,;:!?'"]`, "gi");
const GIT_REMOTE = /(?<![\w.-])[\w.-]+@[\w-]+(?:\.[\w-]+)+:[\w./~-]+/g;
// chunker.py _PATH: /a/b, ~/a, ./a; a/b/c; a/b.py
const PATH = /(?<![\w/.:~-])(?:(?:~|\.{1,2})?\/[\w.@+-]+(?:\/[\w.@+-]+)*\/?|[\w.@+-]+(?:\/[\w.@+-]+){2,}\/?|[\w@+-]+\/[\w@+-]+\.[A-Za-z]\w{0,7})(?![\w/])/g;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX = /\b(?:0x[0-9a-fA-F]{7,}|(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,})\b/g;
// A dotted build number (261118.1023) is a long number too (chunker.py _LONG_NUMBER).
const LONG_NUMBER = /(?<![\w$€£¥+.,/])(?:\d{7,}|\d{5,}\.\d{3,})(?![\w%]|[.,]\d)/g;
const INLINE_CODE = /`([^`\n]+)`/g;
// The same link said twice in a row is said once; nothing else merges, never across "and".
const REPEAT = /\b(link to [\w.-]+)(?:[\s,;]+\1\b)+/gi;
const ONLY = new RegExp(String.raw`^(?:${STAND_IN_SRC})[.,;:!?]?$`, "i");

/** The site a host belongs to: "app.example.com" is "example.com", "news.example.co.uk" "example.co.uk". */
export function siteName(host) {
  const parts = String(host || "").toLowerCase().replace(/\.$/, "").split(".").filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  const keep = parts[parts.length - 1].length === 2 && parts[parts.length - 2].length <= 3 ? 3 : 2;
  return parts.slice(-keep).join(".");
}

/** Inline code that is a terminal command (`ssh -T git@github.com`, `npm test`, `./run.sh --now`).
 *  A word or a name (`main`, `lockCueMode`) is not. chunker.py is_command says the same. */
export function isCommand(code) {
  const c = String(code || "").trim();
  const words = c.split(/\s+/);
  if (words.length < 2) return false;
  const first = words[0].replace(/^\$+/, "").trim() || words[1];
  if (c.startsWith("$ ") || COMMANDS.has(first) || /\.(?:sh|py|js|mjs|rb)$/.test(first)) return true;
  // A bare ">" (`count > 0`) or a slash in the first word (a path with a space) is not a command.
  return words.slice(1).some((w) => /^--?[A-Za-z]/.test(w)) || /\||&&|~\//.test(c);
}

/** Commands in inline code say "a command"; any other inline code is left for the rest. */
export function speakCode(text) {
  return String(text ?? "").replace(INLINE_CODE, (m, code) => (isCommand(code) ? "a command" : m));
}

/** A path says its file name, or "a file path". Two or three plain words or numbers with slashes
 *  are not a path ("workmac/studiomac/travelmac" was said "travelmac", 11/18/2026 "2026"): a word list
 *  says each word, a date is left for spoken.js. chunker.py _spoken_path. */
function spokenPath(p) {
  const bare = p.replace(/\.+$/, ""); // a sentence's full stop is not part of a word list
  const parts = bare.split("/");
  if (!"/~.".includes(p[0]) && !bare.endsWith("/") && parts.length <= 3 && parts.every((x) => /^[A-Za-z0-9@+-]+$/.test(x))) {
    return parts.every((x) => /^\d+$/.test(x)) ? p : parts.join(", ") + p.slice(bare.length);
  }
  const name = p.replace(/\/+$/, "").split("/").pop();
  HEX.lastIndex = 0;
  UUID.lastIndex = 0;
  if (!/^\w[\w.+-]{0,39}$/.test(name) || /\d{5,}/.test(name) || HEX.test(name) || UUID.test(name)) return "a file path";
  return name;
}

function spokenWww(raw) {
  let host = "";
  try {
    host = new URL("http://" + raw).hostname;
  } catch {}
  host = siteName(host);
  return host ? `link to ${host}` : "a link";
}

/** Everything after links (links.js speakLinks): www and bare-domain URLs, git remotes, paths,
 *  ids and long numbers, then repeats said once. */
export function speakNoise(text) {
  let s = String(text ?? "");
  s = s.replace(WWW_URL, spokenWww);
  s = s.replace(GIT_REMOTE, "a git address");
  s = s.replace(PATH, spokenPath);
  s = s.replace(UUID, "an id");
  s = s.replace(HEX, (h) => (h.toLowerCase().startsWith("0x") ? h.slice(0, 6) : h.slice(0, 4)));
  s = s.replace(LONG_NUMBER, "a long number");
  s = s.replace(REPEAT, "$1");
  return s.replace(/[ \t]+([.,;:!?])/g, "$1");
}

/** A spoken piece that is nothing but a stand-in ("link to example.com.", "a long number"). */
export function standInOnly(text) {
  return ONLY.test(String(text ?? "").trim());
}
