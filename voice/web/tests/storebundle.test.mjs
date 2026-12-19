// Run: node web/tests/storebundle.test.mjs
// A store copy carries the page inside the app (voice/ios/scripts/bundle-web.mjs) and the Mac sends
// data only (LinkBundle in voice/ios/native/App/App/LinkPure.swift serves files, forwards /api/).
// Static checks: the bundle holds the whole page, and nothing in it asks the Mac for code.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { bundleWeb, pageFiles, stampIndex } from "../../ios/scripts/bundle-web.mjs";
import { bundleInfo } from "../bundlefit.js";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = mkdtempSync(join(tmpdir(), "ao-storebundle-"));
let passed = 0;
const test = (n, f) => { f(); passed++; console.log(`ok - ${n}`); };

try {
  const r = bundleWeb(WEB, join(OUT, "app"));
  const APP = join(OUT, "app");
  const files = pageFiles(APP);
  const has = (rel) => existsSync(join(APP, rel));

  test("the bundle holds the page", () => {
    for (const f of ["index.html", "app.js", "styles.css", "api.js", "bundlefit.js", "link.js"]) assert.ok(has(f), f);
    assert.equal(r.files, files.length);
    assert.ok(files.length > 150, `only ${files.length} files`);
    assert.ok(!has("tests") && !has("dev"), "no tests or dev tools in the app");
  });

  test("index.html is marked as bundled, once, and the mark reads back", () => {
    const html = readFileSync(join(APP, "index.html"), "utf8");
    const marks = html.match(/<meta name="ao-bundle" content="([0-9a-f]{10})">/g) || [];
    assert.equal(marks.length, 1);
    assert.equal(stampIndex(html, r.version).match(/ao-bundle/g).length, 1, "stamping again keeps one mark");
    const v = /content="([0-9a-f]{10})"/.exec(marks[0])[1];
    assert.equal(v, r.version);
    assert.deepEqual(bundleInfo({ querySelector: () => ({ getAttribute: () => v }) }), { version: v });
    assert.doesNotMatch(html, /<base\s/i, "no base: relative paths stay on the in-app address");
  });

  test("the live page in the repo has no mark (his copy is unchanged)", () => {
    assert.doesNotMatch(readFileSync(join(WEB, "index.html"), "utf8"), /ao-bundle/);
  });

  /** Where a reference goes: "bundle" (a file of the page), "mac" (/api/, data only), or "outside". */
  const target = (ref, from) => {
    if (/^(data:|blob:|about:|#)/.test(ref)) return "inline";
    if (/^([a-z]+:)?\/\//i.test(ref)) return "outside";
    const path = ref.startsWith("/") ? ref.slice(1) : normalize(join(dirname(from), ref)).split("\\").join("/");
    if (path.startsWith("..")) return "outside";
    if (path === "api" || path.startsWith("api/")) return "mac";
    return "bundle";
  };

  test("index.html: every script and stylesheet comes from the bundle", () => {
    const html = readFileSync(join(APP, "index.html"), "utf8");
    const refs = [...html.matchAll(/<(script|link)\b[^>]*?\b(src|href)\s*=\s*"([^"]*)"/gi)].map((m) => m[3]);
    assert.ok(refs.includes("app.js") && refs.includes("styles.css"));
    for (const ref of refs) {
      const t = target(ref, "index.html");
      assert.ok(t === "inline" || (t === "bundle" && has(ref.replace(/^\//, "").split("?")[0])), `index.html loads ${ref} (${t})`);
    }
  });

  test("every module import comes from the bundle, never the Mac or the internet", () => {
    let n = 0;
    for (const f of files.filter((x) => /\.(m?js)$/.test(x) && !x.startsWith("vendor/"))) {
      const src = readFileSync(join(APP, f), "utf8");
      const refs = [...src.matchAll(/^\s*(?:import|export)\b[^"'`;]*?\bfrom\s*["']([^"']+)["']/gm), ...src.matchAll(/^\s*import\s*["']([^"']+)["']/gm),
        ...src.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]);
      for (const ref of refs) {
        n++;
        const t = target(ref, f);
        // dev/ (the mock server's stream) is imported only with ?mock, never in the app.
        if (ref.includes("dev/")) continue;
        assert.equal(t, "bundle", `${f} imports ${ref}`);
        const rel = normalize(join(dirname(f), ref)).split("\\").join("/");
        assert.ok(has(rel), `${f} imports ${ref}, which is not in the bundle`);
      }
    }
    assert.ok(n > 300, `only ${n} imports seen`);
  });

  test("every request the page writes out goes to /api/ (data, through the in-app proxy)", () => {
    for (const f of files.filter((x) => x.endsWith(".js") && !x.startsWith("vendor/"))) {
      const src = readFileSync(join(APP, f), "utf8");
      for (const m of src.matchAll(/\b(?:fetch|new EventSource)\(\s*(["'`])([^"'`$]*)/g)) {
        assert.ok(target(m[2], "index.html") === "mac", `${f}: fetch("${m[2]}...") is not a data path`);
      }
      assert.doesNotMatch(src, /\bimportScripts\(/, `${f} loads a worker script`);
    }
  });
} finally {
  rmSync(OUT, { recursive: true, force: true });
}

console.log(`${passed} passed`);
