// Shared plumbing for the headless checks (*.check.mjs). Three promises, so a check can trust
// what it reads on a shared, busy Mac:
//  - freePort(): a port the OS says is free right now (not a guess from a range other runs use)
//  - startMock(root, port): the mock bridge on that port, proven to be THIS run's by a per-run
//    token it serves at /mock/token; a mock that did not start, or a port answered by someone
//    else's server, throws instead of letting the check read another run's page
//  - launchChrome(bin, args, opts): headless Chrome, always muted, proven to be THIS run's by
//    its own stderr naming the debug port it listens on
//  - checkTemp(tag): a temp folder (a Chrome profile, a scratch folder) named aocheck-<tag>-...
//    in the system temp folder
// Whatever way a check ends (pass, fail, exception, its own timeout, Ctrl-C, SIGTERM from
// `timeout`, SIGALRM from run-checks.sh, even SIGKILL), its Chrome and mock server are stopped
// and its temp folders removed: in-process on exit and on signals, and by a small detached
// watcher per child that outlives the check. On start, aocheck-* folders older than 3 h that no running process names
// are swept, so a crashed run cannot pile up (Dec 7, 2026: 7.9 GB of profiles in two days).
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const TEMP_PREFIX = "aocheck-";
const SWEEP_AGE_MS = 3 * 3600 * 1000;
const owned = new Set(); // temp folders this run removes at the end
const browsers = new Set(); // Chrome children this run kills at the end
const inTemp = (p) => typeof p === "string" && p.startsWith(tmpdir() + sep);
const rmQuiet = (dir) => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {} };

let finished = false;
function finish() {
  if (finished) return;
  finished = true;
  for (const p of browsers) try { p.kill("SIGKILL"); } catch {}
  for (const d of owned) rmQuiet(d);
}
process.on("exit", finish);
// Without these a signal ends node with no "exit" event: Chrome orphaned, profile left behind
for (const [sig, n] of [["SIGINT", 2], ["SIGTERM", 15], ["SIGHUP", 1], ["SIGALRM", 14]]) {
  process.on(sig, () => process.exit(128 + n));
}

// Remove aocheck-* folders left by runs that died hard: older than 3 h and named by no running
// process (a live check's Chrome carries its profile path on its command line). Once per run.
let swept = false;
export function sweepStale(maxAgeMs = SWEEP_AGE_MS) {
  if (swept) return [];
  swept = true;
  const removed = [];
  try {
    const base = tmpdir();
    const names = readdirSync(base).filter((n) => n.startsWith(TEMP_PREFIX));
    if (!names.length) return removed;
    const running = execFileSync("ps", ["-axww", "-o", "command="], { encoding: "utf8", maxBuffer: 64 << 20 });
    for (const n of names) {
      const dir = join(base, n);
      let st;
      try { st = statSync(dir); } catch { continue; }
      if (!st.isDirectory() || Date.now() - st.mtimeMs < maxAgeMs || running.includes(dir)) continue;
      rmQuiet(dir);
      removed.push(dir);
    }
  } catch {}
  return removed;
}

export function checkTemp(tag) {
  sweepStale();
  const dir = mkdtempSync(join(tmpdir(), `${TEMP_PREFIX}${tag}-`));
  owned.add(dir);
  return dir;
}

// A detached watcher (its own session, so a killed process group does not take it along): when
// this node process is gone, stop the child if its command line still carries `mark` (so a reused
// pid is never touched; TERM, then KILL), then remove `dir`. Covers SIGKILL, which no handler
// sees. On a normal end the child is already gone and it only repeats the removal.
const REAPER = `node=$1 child=$2 mark=$3 dir=$4
while kill -0 "$node" 2>/dev/null; do sleep 2; done
alive() { ps -ww -o command= -p "$child" 2>/dev/null | grep -qF -- "$mark"; }
if alive; then
  kill -TERM "$child" 2>/dev/null; i=0; while alive && [ $i -lt 10 ]; do sleep 0.5; i=$((i+1)); done
  alive && kill -KILL "$child" 2>/dev/null; i=0; while alive && [ $i -lt 10 ]; do sleep 0.5; i=$((i+1)); done
fi
[ -n "$dir" ] || exit 0
sleep 1; rm -rf "$dir"; sleep 3; rm -rf "$dir"`;
function watchChild(proc, mark, dir = "") {
  if (!proc.pid || !mark || (dir && !inTemp(dir))) return;
  try {
    spawn("/bin/sh", ["-c", REAPER, "aocheck-reaper", String(process.pid), String(proc.pid), mark, dir], { detached: true, stdio: "ignore" }).unref();
  } catch {}
}

export function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.unref();
    s.on("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

// Poll fn() until it returns a truthy value or the deadline passes (generous by default: the
// Mac is shared and timing-sensitive jobs run beside the checks).
export async function until(fn, ms = 15000, every = 100) {
  const t0 = Date.now();
  for (;;) {
    let v;
    try { v = await fn(); } catch {}
    if (v) return v;
    if (Date.now() - t0 > ms) return undefined;
    await sleep(every);
  }
}

export async function startMock(root, port, extra = []) {
  const token = randomBytes(8).toString("hex");
  const proc = spawn("python3", [join(root, "dev/mock_server.py"), "--port", String(port), "--token", token, ...extra], { stdio: "ignore" });
  let exited = false;
  proc.on("exit", () => { exited = true; });
  process.on("exit", () => { try { proc.kill(); } catch {} });
  watchChild(proc, token);
  const got = await until(async () => {
    if (exited) return "exited";
    const r = await fetch(`http://127.0.0.1:${port}/mock/token`, { signal: AbortSignal.timeout(2000) });
    return (await r.json()).token ?? "none";
  }, 20000);
  if (got !== token) {
    try { proc.kill(); } catch {}
    throw new Error(`mock on port ${port} is not this run's (${got === "exited" ? "it did not start" : got ? "another server answered" : "no answer"})`);
  }
  return proc;
}

export async function launchChrome(bin, args, opts = { stdio: "ignore" }) {
  sweepStale();
  const a = [...args];
  if (!a.includes("--mute-audio")) a.splice(1, 0, "--mute-audio");
  const profile = a.find((x) => x.startsWith("--user-data-dir="))?.slice("--user-data-dir=".length);
  // the folder to remove: the checkTemp folder holding the profile, else the profile itself when
  // it is in the temp folder (never a profile elsewhere)
  const dir = [...owned].find((d) => profile === d || profile?.startsWith(d + sep)) ?? (inTemp(profile) ? profile : null);
  if (dir) owned.add(dir);
  const port = a.find((x) => x.startsWith("--remote-debugging-port="))?.slice("--remote-debugging-port=".length);
  // stderr is read (and otherwise discarded): Chrome says there which port it listens on, which
  // proves the debug port is this child's and not another run's browser
  const proc = spawn(bin, a, { ...opts, stdio: ["ignore", "ignore", "pipe"] });
  let exited = false, said = "";
  proc.on("exit", () => { exited = true; });
  proc.stderr.on("data", (d) => {
    if (said.length < 20000) said += d;
  });
  browsers.add(proc);
  proc.on("exit", () => browsers.delete(proc));
  if (dir) watchChild(proc, dir, dir);
  if (port) {
    const ok = await until(() => exited ? "exited" : said.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)?.[1], 30000);
    if (ok !== port) {
      try { proc.kill("SIGKILL"); } catch {}
      throw new Error(`Chrome on debug port ${port} is not this run's (${ok === "exited" ? "it did not start" : ok ? `it took ${ok}` : "no answer"})`);
    }
  }
  return proc;
}
