// The chat mailbox's logic (F-172 stage 1), run locally with node's own test runner. No
// Cloudflare, no network: the Durable Object store is MemoryStore and the clock is ours.
import test from "node:test";
import assert from "node:assert/strict";
import { Mailbox, MemoryStore, sha256hex, matchName, ipAllowed, MAX_ACCOUNTS, PENDING_TTL_S,
         TEXT_KEEP_S } from "../src/mailbox.js";

const O = "https://mailbox.example";
const CB = "https://claude.ai/api/mcp/auth_callback";
const MAC_KEY = "mac-key-for-tests-only";

async function rig(env = {}) {
  const clock = { t: 1_800_000_000 };
  const box = new Mailbox(new MemoryStore(), { MAC_KEY_SHA256: await sha256hex(MAC_KEY), ...env }, () => clock.t);
  const call = (path, init = {}) => box.handle(new Request(O + path, init));
  const mac = async (path, body = {}, key = MAC_KEY) =>
    call(path, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
                 body: JSON.stringify(body) });
  return { box, clock, call, mac };
}

async function b64urlSha(s) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return btoa(String.fromCharCode(...d)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function startSignin(r, verifier = "v".repeat(50)) {
  const reg = await (await r.call("/register", { method: "POST", body: JSON.stringify({ redirect_uris: [CB], client_name: "Claude" }) })).json();
  const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: CB,
    code_challenge: await b64urlSha(verifier), code_challenge_method: "S256", state: "st1" });
  const page = await r.call(`/authorize?${q}`);
  const body = await page.text();
  const pid = (/const p="([^"]+)"/.exec(body) || [])[1];
  return { client: reg.client_id, page, body, pid, verifier };
}

async function approve(r, s, label = "Personal") {
  const out = await (await r.mac("/mac/signin", { pid: s.pid, decision: "allow", label })).json();
  const st = await (await r.call(`/authorize/status?p=${s.pid}`)).json();
  return { out, st };
}

async function tokens(r, s, redirect) {
  const code = new URL(redirect).searchParams.get("code");
  const res = await r.call("/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: s.verifier,
                                client_id: s.client, redirect_uri: CB }).toString() });
  return { res, code };
}

async function connected(r, label = "Personal") {
  const s = await startSignin(r);
  const { st } = await approve(r, s, label);
  const { res } = await tokens(r, s, st.redirect);
  return { s, tok: await res.json() };
}

const rpc = (r, tok, method, params = {}, id = 1) => r.call("/mcp", { method: "POST",
  headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });

const tool = async (r, tok, name, args = {}) =>
  (await (await rpc(r, tok, "tools/call", { name, arguments: args })).json()).result.content[0].text;

test("an unauthenticated MCP request is refused with where to sign in", async () => {
  const r = await rig();
  const res = await r.call("/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  assert.equal(res.status, 401);
  assert.match(res.headers.get("www-authenticate"), /resource_metadata=".*oauth-protected-resource"/);
  const bad = await rpc(r, "made-up-token", "tools/list");
  assert.equal(bad.status, 401);
});

test("only Claude's own callback can register", async () => {
  const r = await rig();
  const res = await r.call("/register", { method: "POST", body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"] }) });
  assert.equal(res.status, 400);
});

test("an unapproved sign-in gets no token; a denied one never does", async () => {
  const r = await rig();
  const s = await startSignin(r);
  assert.ok(s.pid);
  assert.match(s.body, /Waiting for your OK in Agent Operator/);
  assert.deepEqual(await (await r.call(`/authorize/status?p=${s.pid}`)).json(), { status: "waiting" });
  // the courier sees it, but nothing is issued until the owner's tap comes back
  const ev = await (await r.mac("/mac/poll", {})).json();
  assert.equal(ev.signins.length, 1);
  const guess = await r.call("/token", { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code",
    code: s.pid, code_verifier: s.verifier, client_id: s.client, redirect_uri: CB }).toString() });
  assert.equal(guess.status, 400);
  await r.mac("/mac/signin", { pid: s.pid, decision: "deny" });
  const st = await (await r.call(`/authorize/status?p=${s.pid}`)).json();
  assert.equal(st.redirect, undefined);
  assert.match(st.message, /Not allowed/);
});

test("approved: PKCE is checked, the code works once, tokens rotate", async () => {
  const r = await rig();
  const s = await startSignin(r);
  const { out, st } = await approve(r, s);
  assert.equal(out.status, "approved");
  assert.match(st.redirect, /^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?code=.+&state=st1$/);
  const code = new URL(st.redirect).searchParams.get("code");
  const wrong = await r.call("/token", { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code",
    code, code_verifier: "w".repeat(50), client_id: s.client, redirect_uri: CB }).toString() });
  assert.equal(wrong.status, 400);
  // a failed try burns the code too
  const again = await tokens(r, s, st.redirect);
  assert.equal(again.res.status, 400);

  const s2 = await startSignin(r);
  const a2 = await approve(r, s2, "Work");
  const t2 = await (await tokens(r, s2, a2.st.redirect)).res.json();
  assert.ok(t2.access_token && t2.refresh_token);
  const list = await (await rpc(r, t2.access_token, "tools/list")).json();
  assert.deepEqual(list.result.tools.map((t) => t.name), ["list_sessions", "send_message"]);
  const ref = () => r.call("/token", { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token",
    refresh_token: t2.refresh_token, client_id: s2.client }).toString() });
  const r1 = await ref();
  assert.equal(r1.status, 200);
  assert.equal((await ref()).status, 400, "an old refresh token never works twice");
  r.clock.t += 3601;
  assert.equal((await rpc(r, t2.access_token, "tools/list")).status, 401, "access tokens last an hour");
});

test("three accounts at most, one sign-in waiting at a time, ten minutes to answer", async () => {
  const r = await rig();
  const first = await startSignin(r);
  const second = await startSignin(r);
  assert.equal(second.page.status, 409);
  assert.match(second.body, /Another Claude account is waiting/);
  r.clock.t += PENDING_TTL_S + 1;
  const late = await (await r.mac("/mac/signin", { pid: first.pid, decision: "allow", label: "Personal" })).json();
  assert.equal(late.ok, false);
  assert.match((await (await r.call(`/authorize/status?p=${first.pid}`)).json()).message, /No answer in ten minutes/);
  for (const label of ["Personal", "Work", "Shop"]) await connected(r, label);
  const fourth = await startSignin(r);
  assert.equal(fourth.page.status, 409);
  assert.match(fourth.body, /Three Claude accounts/);
  assert.equal(MAX_ACCOUNTS, 3);
});

test("revoking an account kills its tokens at once", async () => {
  const r = await rig();
  const { tok } = await connected(r, "Work");
  assert.equal((await rpc(r, tok.access_token, "tools/list")).status, 200);
  const out = await (await r.mac("/mac/revoke", { label: "work" })).json();
  assert.equal(out.revoked, 1);
  assert.equal((await rpc(r, tok.access_token, "tools/list")).status, 401);
  const acc = await (await r.mac("/mac/accounts")).json();
  assert.deepEqual(acc.accounts, []);
});

test("the Mac side needs the Mac key", async () => {
  const r = await rig();
  assert.equal((await r.mac("/mac/poll", {}, "wrong")).status, 401);
  const none = new Mailbox(new MemoryStore(), {}, () => 1);
  const res = await none.handle(new Request(O + "/mac/poll", { method: "POST", headers: { authorization: `Bearer ${MAC_KEY}` } }));
  assert.equal(res.status, 503);
});

test("a send while the Macs are away is held and handed over when they come back", async () => {
  const r = await rig();
  const { tok } = await connected(r, "Personal");
  r.clock.t += 3000;  // the Mac last polled long ago
  const say = await tool(r, tok.access_token, "send_message", { to: "Garden Planner", text: "start the board" });
  assert.match(say, /^Held: your Macs have not answered since .+; it goes to Garden Planner when they are back\.$/);
  const ev = await (await r.mac("/mac/poll", {})).json();
  assert.equal(ev.messages.length, 1);
  assert.equal(ev.messages[0].account, "Personal");
  assert.equal(ev.messages[0].text, "start the board");
  assert.equal((await (await r.mac("/mac/poll", {})).json()).messages.length, 0, "leased, not handed twice");
});

test("a send while the Mac is there waits for its one-sentence result", async () => {
  const r = await rig();
  const { tok } = await connected(r, "Personal");
  await r.mac("/mac/snapshot", { names: [{ name: "Garden Planner", ref: "garden1", group: "working" },
                                         { name: "Shop Site", ref: "shopsite", group: "idle" }], tz: "UTC" });
  const pending = tool(r, tok.access_token, "send_message", { to: "garden planner", text: "go" });
  const poll = await (await r.mac("/mac/poll", { wait: 5 })).json();
  assert.equal(poll.messages[0].to, "garden1");
  await r.mac("/mac/result", { id: poll.messages[0].id, status: "queued_busy",
                               say: "Sent to Garden Planner; it is busy and will see it when its turn ends." });
  assert.equal(await pending, "Sent to Garden Planner; it is busy and will see it when its turn ends.");
  assert.equal(await tool(r, tok.access_token, "list_sessions"), "2 agents. Working: Garden Planner. Idle: Shop Site.");
});

test("names: close matches ask, no broadcast, unknown names send nothing", async () => {
  const r = await rig();
  const { tok } = await connected(r);
  await r.mac("/mac/snapshot", { names: [{ name: "Garden Planner", ref: "v1" }, { name: "Garden Art", ref: "v2" }] });
  assert.match(await tool(r, tok.access_token, "send_message", { to: "Garden", text: "x" }),
               /^Did you mean Garden (Planner|Art) or Garden (Planner|Art)\? Nothing sent\.$/);
  assert.match(await tool(r, tok.access_token, "send_message", { to: "everyone", text: "x" }), /One agent at a time/);
  assert.match(await tool(r, tok.access_token, "send_message", { to: "Zebra", text: "x" }), /No agent called Zebra/);
  assert.equal((await (await r.mac("/mac/poll", {})).json()).messages.length, 0);
  assert.equal(matchName("gardn art", [{ name: "Garden Planner", ref: "a" }, { name: "Garden Art", ref: "b" }]).pick.ref, "b");
});

test("caps: size, ten in ten minutes, a repeat is dropped", async () => {
  const r = await rig();
  const { tok } = await connected(r);
  r.clock.t += 200;
  assert.match(await tool(r, tok.access_token, "send_message", { to: "A", text: "x".repeat(2001) }), /Too long/);
  assert.match(await tool(r, tok.access_token, "send_message", { to: "A", text: "same" }), /^Held/);
  assert.match(await tool(r, tok.access_token, "send_message", { to: "A", text: "same" }), /Already sent that/);
  for (let i = 0; i < 9; i++) await tool(r, tok.access_token, "send_message", { to: "A", text: `m${i}` });
  assert.match(await tool(r, tok.access_token, "send_message", { to: "A", text: "eleventh" }), /10 messages in ten minutes/);
  r.clock.t += 601;
  assert.match(await tool(r, tok.access_token, "send_message", { to: "A", text: "later" }), /^Held/);
});

test("message text is kept at most seven days", async () => {
  const r = await rig();
  const { tok } = await connected(r);
  r.clock.t += 3000;
  await tool(r, tok.access_token, "send_message", { to: "A", text: "old" });
  r.clock.t += TEXT_KEEP_S + 120;
  await r.call("/.well-known/oauth-authorization-server");
  assert.equal((await r.box.store.list({ prefix: "msg:" })).size, 0);
});

test("the optional address lock: only listed ranges reach /mcp", async () => {
  assert.equal(ipAllowed("160.79.104.10", "160.79.104.0/21"), true);
  assert.equal(ipAllowed("1.2.3.4", "160.79.104.0/21"), false);
  assert.equal(ipAllowed("2607:6bc0::10", "2607:6bc0::/48"), true);
  assert.equal(ipAllowed("1.2.3.4", ""), true);
  const r = await rig({ ALLOWED_CIDRS: "160.79.104.0/21" });
  const res = await r.call("/mcp", { method: "POST", headers: { "cf-connecting-ip": "1.2.3.4" }, body: "{}" });
  assert.equal(res.status, 403);
});
