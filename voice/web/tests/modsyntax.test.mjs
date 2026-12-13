// Every page module (voice/web/*.js) parses as an ES module, the way the browser loads it.
// Dec 6, 2026: fa17e446 added `const updateVoice` beside the old `function updateVoice`. A module
// refuses a second declaration, so the page did not load at all, but `node --check app.js` parses
// a .js file as a script and passed it. Each module is copied to a .mjs and checked as a module, so a
// duplicate declaration or any other syntax error fails the web test set (and so the deploy).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const files = readdirSync(web).filter((f) => f.endsWith(".js")).sort();
assert.ok(files.includes("app.js") && files.length > 50, `page modules found: ${files.length}`);

const tmp = mkdtempSync(join(tmpdir(), "modsyntax-"));
const bad = [];
try {
  for (const f of files) {
    const copy = join(tmp, f.replace(/\.js$/, ".mjs"));
    copyFileSync(join(web, f), copy);
    const r = spawnSync(process.execPath, ["--check", copy], { encoding: "utf8" });
    if (r.status !== 0) bad.push(`${f}: ${(r.stderr || "").split("\n").filter(Boolean).slice(0, 4).join(" | ")}`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// The check itself catches the Dec 6 break (a const and a function of one name).
{
  const t = mkdtempSync(join(tmpdir(), "modsyntax-self-"));
  try {
    const p = join(t, "dup.mjs");
    writeFileSync(p, "const a = 1;\nfunction a() {}\nexport {};\n");
    assert.notEqual(spawnSync(process.execPath, ["--check", p]).status, 0, "a duplicate declaration fails the module check");
  } finally {
    rmSync(t, { recursive: true, force: true });
  }
}

assert.deepEqual(bad, [], `modules that do not parse as ES modules:\n${bad.join("\n")}`);
console.log(`modsyntax: ${files.length} page modules parse as ES modules`);
