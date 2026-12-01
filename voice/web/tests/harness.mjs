// Shared plumbing for the headless checks (*.check.mjs). Three promises, so a check can trust
// what it reads on a shared, busy Mac:
//  - freePort(): a port the OS says is free right now (not a guess from a range other runs use)
//  - startMock(root, port): the mock bridge on that port, proven to be THIS run's by a per-run
//    token it serves at /mock/token; a mock that did not start, or a port answered by someone
//    else's server, throws instead of letting the check read another run's page
//  - launchChrome(bin, args, opts): headless Chrome, always muted, proven to be THIS run's by
//    its own stderr naming the debug port it listens on; killed and its temp profile removed on
//    exit
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  const a = [...args];
  if (!a.includes("--mute-audio")) a.splice(1, 0, "--mute-audio");
  const profile = a.find((x) => x.startsWith("--user-data-dir="))?.slice("--user-data-dir=".length);
  const port = a.find((x) => x.startsWith("--remote-debugging-port="))?.slice("--remote-debugging-port=".length);
  // stderr is read (and otherwise discarded): Chrome says there which port it listens on, which
  // proves the debug port is this child's and not another run's browser
  const proc = spawn(bin, a, { ...opts, stdio: ["ignore", "ignore", "pipe"] });
  let exited = false, said = "";
  proc.on("exit", () => { exited = true; });
  proc.stderr.on("data", (d) => {
    if (said.length < 20000) said += d;
  });
  process.on("exit", () => {
    try { proc.kill("SIGKILL"); } catch {}
    // only a profile this run made in the temp folder
    if (profile && profile.startsWith(tmpdir())) try { rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  });
  if (port) {
    const ok = await until(() => exited ? "exited" : said.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)?.[1], 30000);
    if (ok !== port) {
      try { proc.kill("SIGKILL"); } catch {}
      throw new Error(`Chrome on debug port ${port} is not this run's (${ok === "exited" ? "it did not start" : ok ? `it took ${ok}` : "no answer"})`);
    }
  }
  return proc;
}
