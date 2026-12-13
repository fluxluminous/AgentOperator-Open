// The page's extension loader and registry (extensions.js): boot never fails on a missing or broken
// extension, and what a module registers is what the product reads.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as ext from "../extensions.js";

const ok = (body) => ({ ok: true, json: async () => body });

test("registry: a feed's hooks, its tag, loop kind and order", () => {
  ext.reset();
  ext.builtinFeed("tasks", { tag: "task", loopKind: "task-loop" });
  assert.equal(ext.registerExtension({ register: (api) => api.listFeed("errands", { tag: "errand", order: -1 }) }, "demo"), true);
  assert.deepEqual(ext.listFeeds().slice(-2), ["tasks", "errands"]);
  assert.equal(ext.tagOf("errands"), "errand");
  assert.equal(ext.loopKindOf("errands"), "errand");
  assert.equal(ext.loopKindOf("tasks"), "task-loop");
  assert.equal(ext.feedOfTag("errand"), "errands");
  assert.equal(ext.feedsByOrder()[0], "errands");
  assert.ok(ext.wrapperTags().includes("errand"));
  assert.deepEqual(ext.extensionsLoaded(), ["demo"]);
  ext.reset();
  assert.equal(ext.feedHooks("errands"), null);
});

test("an extension may not replace a product feed; a broken one is recorded, never thrown", () => {
  ext.reset();
  ext.builtinFeed("tasks", {});
  assert.equal(ext.listFeed("tasks", { tag: "x" }, "demo"), false);
  assert.equal(ext.registerExtension({ register: () => { throw new Error("boom"); } }, "bad"), false);
  assert.equal(ext.registerExtension({}, "empty"), false);
  assert.equal(ext.extensionErrors().length, 3);
  ext.reset();
});

test("pref aliases", () => {
  ext.reset();
  ext.registerExtension({ register: (api) => api.prefAlias("oldKey", "newKey") }, "demo");
  assert.deepEqual(ext.aliasesOf("newKey"), ["oldKey"]);
  assert.deepEqual(ext.aliasesOf("other"), []);
  ext.reset();
});

test("nameOfUrl", () => {
  assert.equal(ext.nameOfUrl("/x/demo/index.js"), "demo");
  assert.equal(ext.nameOfUrl("x/demo/web.js"), "demo");
  assert.equal(ext.nameOfUrl("/other.js"), "");
});

test("loadExtensions: a failed list, a broken module and a good one; ready resolves", async () => {
  ext.reset();
  const logs = [];
  const imported = [];
  await ext.loadExtensions({
    fetcher: async () => ok({ loaded: ["good", "bad"], errors: [], web: ["/x/bad/index.js", "/x/good/index.js"] }),
    importer: async (u) => {
      imported.push(u);
      if (u.includes("/x/bad/")) throw new Error("syntax");
      return { register: (api) => api.listFeed("errands", { tag: "errand" }) };
    },
    base: "http://host/app/",
    log: (ev, f) => logs.push([ev, f]),
  });
  await ext.extensionsReady;
  assert.deepEqual(imported, ["http://host/app/x/bad/index.js", "http://host/app/x/good/index.js"]);
  assert.ok(ext.feedHooks("errands"));
  assert.equal(ext.extensionErrors()[0].name, "bad");
  assert.ok(logs.some(([ev]) => ev === "extensions-loaded"));
  ext.reset();
});
