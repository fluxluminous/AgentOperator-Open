#!/usr/bin/env node
// bundle-web.mjs: a store copy (AO_STORE_BUILD=1) carries the web page inside the app (App Store
// 2.5.2: no code downloaded after review). build.sh runs this before `cap sync`, which copies
// www/ into the app as public/; the in-app proxy (LinkBundle in LinkPure.swift) then serves these
// files itself and sends only /api/ (data and the event streams) to the user's Mac.
//
//   node scripts/bundle-web.mjs <voice/web> <voice/ios/www/app>   write the bundle
//   node scripts/bundle-web.mjs --clean <voice/ios/www/app>       remove it (his own copy)
//
// www/app is generated and git-ignored: nothing here is committed. index.html gets
// <meta name="ao-bundle" content="<web version>">, which is how the page knows it is bundled
// (voice/web/bundlefit.js: the version handshake, and the version in its hello to the Mac).
// His own copy has no www/app and loads the page live from his Mac, exactly as before.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Folders and files of voice/web that are not part of the page. */
const SKIP_DIRS = new Set(["tests", "dev", "node_modules"]);
const skipFile = (name) => name.startsWith(".") || name.endsWith(".md") || name.endsWith(".py");

/** Every file of the page, relative paths, sorted. */
export function pageFiles(webDir) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) {
        if (!SKIP_DIRS.has(name) && !name.startsWith(".")) walk(p);
      } else if (st.isFile() && !skipFile(name)) out.push(relative(webDir, p).split(sep).join("/"));
    }
  };
  walk(webDir);
  return out;
}

/** The page's version: a hash of every file's path and bytes (10 hex digits). */
export function webVersion(webDir, files = pageFiles(webDir)) {
  const h = createHash("sha256");
  for (const f of files) h.update(f + "\0").update(readFileSync(join(webDir, f))).update("\0");
  return h.digest("hex").slice(0, 10);
}

/** index.html with the bundle mark (once). */
export function stampIndex(html, version) {
  const clean = html.replace(/\s*<meta name="ao-bundle"[^>]*>/g, "");
  if (!/<head>/i.test(clean)) throw new Error("index.html has no <head>");
  return clean.replace(/<head>/i, `<head>\n  <meta name="ao-bundle" content="${version}">`);
}

/** Write the bundle into outDir (replaced whole). Returns {version, files}. */
export function bundleWeb(webDir, outDir) {
  const files = pageFiles(webDir);
  if (!files.includes("index.html") || !files.includes("app.js")) throw new Error(`no web page in ${webDir}`);
  const version = webVersion(webDir, files);
  rmSync(outDir, { recursive: true, force: true });
  for (const f of files) {
    const to = join(outDir, f);
    mkdirSync(join(to, ".."), { recursive: true });
    cpSync(join(webDir, f), to);
  }
  writeFileSync(join(outDir, "index.html"), stampIndex(readFileSync(join(webDir, "index.html"), "utf8"), version));
  return { version, files: files.length };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [a, b] = process.argv.slice(2);
  if (a === "--clean" && b) {
    if (existsSync(b)) rmSync(b, { recursive: true, force: true });
  } else if (a && b) {
    const r = bundleWeb(a, b);
    console.log(`bundle-web: ${r.files} files, web version ${r.version}, in ${b}`);
  } else {
    console.error("usage: bundle-web.mjs <web dir> <out dir> | --clean <out dir>");
    process.exit(2);
  }
}
