// The chat mailbox (F-172 stage 1, 2026-12-13): the one public door between the owner's claude.ai
// chats and his fleet. Design: .agent/handoff/chat-to-fleet-messaging-design-2026-12-13.md.
//
// What it is: an MCP server (Streamable HTTP, JSON responses) with five tools, list_sessions,
// send_message, read_inbox, get_thread and send_conversation (stage 2, 2026-12-16: an agent's reply
// reaches the chat; a chat sends its conversation, or a past one it found, to a named agent on his
// request; nothing is logged on its own every turn), behind its own OAuth (DCR, PKCE S256, 1 hour access tokens, rotating refresh
// tokens). Nothing on any Mac is opened: the chat courier on the operator Mac (fleet/chatmail.py,
// a thread in the fleet dashboard) connects out to /mac/* with the Mac key, takes sign-ins and
// messages, and posts back approvals, delivery results and a names snapshot.
//
// The lock: the mailbox answers only the owner's own Claude accounts. A sign-in gets no token
// until the owner taps Allow on the approval card in the Agent Operator app (the courier raises
// it; only paired devices answer). At most three live accounts, one sign-in waiting at a time, a waiting sign-in expires in 10 minutes. Revoking an
// account kills its whole token family at once. Optional extra: ALLOWED_CIDRS limits /mcp,
// /token and /register to Anthropic's published outbound ranges.
//
// Storage: one Durable Object (one owner). Message text is kept at most seven days (his decision,
// 2026-12-13). No transcripts, memory or summaries come here: the snapshot is names and states.
//
// The logic here takes its store and clock from outside, so the same code runs in the Worker and
// in node's test runner (test/mailbox.test.mjs). Store: get, put, delete, list({prefix}) -> Map,
// the Durable Object storage API.

export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_S = 30 * 86400;
export const CODE_TTL_S = 120;
export const PENDING_TTL_S = 600;
export const MAX_ACCOUNTS = 3;
export const MAX_CLIENTS = 30;
export const TEXT_KEEP_S = 7 * 86400;
export const MAX_TEXT = 2000;
export const MAX_CONVO = 60000;        // one conversation (or one part of a long one)
export const MAX_REPLY = 1500;         // an agent's answer to his chat (the fleet checks it too)
export const THREAD_LAST = 6;
export const SEND_CAP = 10;            // per account
export const SEND_WINDOW_S = 600;      // ten minutes
export const REPEAT_WINDOW_S = 600;
export const MAC_FRESH_S = 75;         // the courier polls at least this often while it runs
export const LEASE_S = 120;            // a message handed to the courier comes back after this
export const SEND_WAIT_S = 20;         // how long send_message waits for the Mac's result
export const POLL_MAX_S = 25;
export const REDIRECTS = ["https://claude.ai/api/mcp/auth_callback",
                          "https://claude.com/api/mcp/auth_callback"];
const BROADCAST = new Set(["all", "everyone", "everybody", "every agent", "all agents", "the fleet"]);

const enc = new TextEncoder();

export async function sha256hex(s) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(String(s)));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256b64url(s) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(String(s)));
  return b64url(new Uint8Array(d));
}

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function token(n = 32) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return b64url(a);
}

function sameHex(a, b) {
  a = String(a || ""); b = String(b || "");
  if (!a || a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
}

function html(body, status = 200) {
  return new Response(body, { status, headers: {
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'" } });
}

function clean(s, n = 80) {
  return String(s ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, n);
}

export function normName(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function bigrams(s) {
  const out = new Map();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    out.set(g, (out.get(g) || 0) + 1);
  }
  return out;
}

function dice(a, b) {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const A = bigrams(a), B = bigrams(b);
  let hit = 0;
  for (const [g, n] of A) hit += Math.min(n, B.get(g) || 0);
  return (2 * hit) / (a.length - 1 + b.length - 1);
}

// The one agent a spoken name means: {pick} or {choices} (two close ones) or {none}.
export function matchName(asked, names) {
  const q = normName(asked);
  if (!q) return { none: true };
  const exact = names.filter((n) => normName(n.name) === q || normName(n.ref) === q);
  if (exact.length === 1) return { pick: exact[0] };
  if (exact.length > 1) return { choices: exact.slice(0, 2) };
  const scored = names.map((n) => {
    const k = normName(n.name);
    let s = dice(q, k);
    if (k.includes(q) || q.includes(k)) s = Math.max(s, 0.75);
    return { n, s };
  }).filter((x) => x.s >= 0.6).sort((a, b) => b.s - a.s);
  if (!scored.length) return { none: true };
  if (scored.length === 1 || scored[0].s - scored[1].s >= 0.15) return { pick: scored[0].n };
  return { choices: [scored[0].n, scored[1].n] };
}

export function clock(ts, tz) {
  try {
    return new Date(ts * 1000).toLocaleTimeString("en-US", {
      hour: "numeric", minute: "2-digit", timeZone: tz || "UTC" });
  } catch {
    return new Date(ts * 1000).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "UTC" });
  }
}

function inCidr(ip, cidr) {
  const [base, bitsS] = cidr.trim().split("/");
  const v6 = base.includes(":");
  if (v6 !== ip.includes(":")) return false;
  const toBits = (a) => {
    if (!v6) return a.split(".").map((x) => (+x).toString(2).padStart(8, "0")).join("");
    let parts = a.split("::");
    const head = parts[0] ? parts[0].split(":") : [];
    const tail = parts.length > 1 && parts[1] ? parts[1].split(":") : [];
    const mid = Array(8 - head.length - tail.length).fill("0");
    return [...head, ...mid, ...tail].map((h) => parseInt(h || "0", 16).toString(2).padStart(16, "0")).join("");
  };
  const bits = Number(bitsS ?? (v6 ? 128 : 32));
  try {
    return toBits(ip).slice(0, bits) === toBits(base).slice(0, bits);
  } catch {
    return false;
  }
}

export function ipAllowed(ip, cidrs) {
  const list = String(cidrs || "").split(",").map((c) => c.trim()).filter(Boolean);
  if (!list.length) return true;  // not configured: the OAuth lock alone
  return !!ip && list.some((c) => inCidr(ip, c));
}

const say = (s, n = 300) => clean(s, n);

const TOOLS = [
  {
    name: "list_sessions",
    description: "Who is around in the owner's agent fleet: the agents by name, grouped as working, " +
      "waiting on him, or idle. One short line. Use it before send_message when unsure of a name.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "Who is around", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "send_message",
    description: "Send one message to one named agent in the owner's fleet (use this, not Apple " +
      "Reminders, for 'tell the fleet'). The agent gets it in its inbox, marked as from his chat; it " +
      "may do ordinary work on it, but it never counts as his approval for sending to other people, " +
      "spending, deleting or any permission prompt. One agent per call, no broadcast. Returns one " +
      "sentence to read back as it is. The agent's answer comes back here: read it with read_inbox.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "The agent's name as he said it" },
        text: { type: "string", description: "The message, in his words where possible (2,000 characters at most)" },
      },
      required: ["to", "text"],
      additionalProperties: false,
    },
    annotations: { title: "Message an agent", readOnlyHint: false, destructiveHint: false,
                   idempotentHint: false, openWorldHint: false },
  },
  {
    name: "read_inbox",
    description: "The agents' answers to his chat messages that he has not read yet, oldest first, " +
      "one line each with who and when; then they count as read. Call it when he asks what came " +
      "back, whether an agent answered, or to check his chat inbox.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "Read agents' answers", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "get_thread",
    description: "The last few messages both ways between his chats and one named agent, oldest " +
      "first, read or not. Use it when he asks what he and an agent said.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", description: "The agent's name as he said it" } },
      required: ["name"],
      additionalProperties: false,
    },
    annotations: { title: "Thread with an agent", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "send_conversation",
    description: "Only when he asks for it: send this conversation, or a past one you found for " +
      "him, to one named agent, so it has the whole context. Put the conversation in text as a " +
      "transcript, his turns and yours labelled, as complete as you have it (60,000 characters at " +
      "most; a longer one goes in parts, the same title with part 1, part 2 and so on). The agent " +
      "gets it saved as a file to read, marked as from his chat; like send_message it approves " +
      "nothing. Never call it on your own or every turn. Returns one sentence to read back as it is.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "The agent's name as he said it" },
        title: { type: "string", description: "A short title for the conversation" },
        text: { type: "string", description: "The conversation as a transcript (60,000 characters at most)" },
        note: { type: "string", description: "What he wants the agent to do with it, in his words where possible (optional)" },
      },
      required: ["to", "title", "text"],
      additionalProperties: false,
    },
    annotations: { title: "Send a conversation to an agent", readOnlyHint: false, destructiveHint: false,
                   idempotentHint: false, openWorldHint: false },
  },
];

export class Mailbox {
  constructor(store, env = {}, now = () => Date.now() / 1000) {
    this.store = store;
    this.env = env;
    this.now = now;
    this.waiters = new Set();      // the courier's long polls
    this.results = new Map();      // message id -> resolve(result) for a waiting send_message
    this.lastPrune = 0;
  }

  // ------------------------------------------------------------------ entry
  async handle(request) {
    const url = new URL(request.url);
    const origin = url.origin;
    const p = url.pathname;
    const ip = request.headers.get("cf-connecting-ip") || "";
    await this.prune();
    if (p.startsWith("/mac/")) return this.mac(request, p);
    if (p === "/.well-known/oauth-protected-resource" || p === "/.well-known/oauth-protected-resource/mcp")
      return json({ resource: `${origin}/mcp`, authorization_servers: [origin],
                    bearer_methods_supported: ["header"] });
    if (p === "/.well-known/oauth-authorization-server")
      return json({ issuer: origin, authorization_endpoint: `${origin}/authorize`,
                    token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register`,
                    response_types_supported: ["code"],
                    grant_types_supported: ["authorization_code", "refresh_token"],
                    code_challenge_methods_supported: ["S256"],
                    token_endpoint_auth_methods_supported: ["none"] });
    if (p === "/authorize" && request.method === "GET") return this.authorize(url);
    if (p === "/authorize/status" && request.method === "GET") return this.authorizeStatus(url);
    if (["/mcp", "/token", "/register"].includes(p) && !ipAllowed(ip, this.env.ALLOWED_CIDRS))
      return json({ error: "forbidden" }, 403);
    if (p === "/register" && request.method === "POST") return this.register(request);
    if (p === "/token" && request.method === "POST") return this.tokenEndpoint(request);
    if (p === "/mcp") return this.mcp(request, origin);
    return json({ error: "not_found" }, 404);
  }

  async prune() {
    const t = this.now();
    if (t - this.lastPrune < 60) return;
    this.lastPrune = t;
    for (const pre of ["msg:", "reply:"])
      for (const [k, v] of await this.store.list({ prefix: pre }))
        if (t - (v.created || 0) > TEXT_KEEP_S) await this.store.delete(k);
    for (const pre of ["access:", "refresh:", "code:", "pending:"])
      for (const [k, v] of await this.store.list({ prefix: pre }))
        if ((v.expires || 0) < t && !(pre === "pending:" && v.status === "waiting")) await this.store.delete(k);
  }

  // ------------------------------------------------------------------ OAuth
  async register(request) {
    let b;
    try { b = await request.json(); } catch { return json({ error: "invalid_client_metadata" }, 400); }
    const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.map(String) : [];
    if (!uris.length || !uris.every((u) => REDIRECTS.includes(u)))
      return json({ error: "invalid_redirect_uri", error_description: "only Claude's own callback" }, 400);
    const clients = [...(await this.store.list({ prefix: "client:" })).entries()]
      .sort((a, b) => a[1].created - b[1].created);
    while (clients.length >= MAX_CLIENTS) await this.store.delete(clients.shift()[0]);
    const id = token(18);
    const rec = { client_id: id, redirect_uris: uris, client_name: clean(b.client_name, 60), created: this.now() };
    await this.store.put(`client:${id}`, rec);
    return json({ ...rec, token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"],
                  response_types: ["code"], client_id_issued_at: Math.floor(rec.created) }, 201);
  }

  async liveFamilies() {
    return [...(await this.store.list({ prefix: "family:" })).values()].filter((f) => f.live);
  }

  async waitingPending() {
    const t = this.now();
    return [...(await this.store.list({ prefix: "pending:" })).values()]
      .filter((x) => x.status === "waiting" && x.expires > t);
  }

  page(title, line, script = "") {
    return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<title>${title}</title><body style="font:18px -apple-system,sans-serif;margin:3em auto;max-width:28em;padding:0 1em">` +
      `<h2>${title}</h2><p id="m">${line}</p>${script}</body>`;
  }

  async authorize(url) {
    const q = url.searchParams;
    const client = await this.store.get(`client:${q.get("client_id")}`);
    const redirect = q.get("redirect_uri") || "";
    if (!client || !client.redirect_uris.includes(redirect))
      return html(this.page("Not connected", "This sign-in did not come from Claude. Nothing was connected."), 400);
    if (q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256" || !q.get("code_challenge"))
      return html(this.page("Not connected", "This sign-in is missing its security check. Nothing was connected."), 400);
    if ((await this.liveFamilies()).length >= MAX_ACCOUNTS)
      return html(this.page("Three accounts already",
        "Three Claude accounts are already connected. Remove one in Agent Operator first."), 409);
    if ((await this.waitingPending()).length)
      return html(this.page("Another sign-in is waiting",
        "Another Claude account is waiting for your OK. Answer that one first, then try again."), 409);
    const pid = token(24);
    await this.store.put(`pending:${pid}`, {
      pid, client_id: client.client_id, redirect_uri: redirect, code_challenge: q.get("code_challenge"),
      state: q.get("state") || "", created: this.now(), expires: this.now() + PENDING_TTL_S, status: "waiting" });
    this.wake();
    const mac = await this.store.get("mac");
    const fresh = mac && this.now() - mac.last_seen < MAC_FRESH_S;
    const line = fresh ? "Waiting for your OK in Agent Operator. Tap Allow on the card on your phone."
      : "Waiting for your OK in Agent Operator. Your Macs have not answered for a while; the card comes up when they are back. This waits ten minutes.";
    const script = `<script>const p=${JSON.stringify(pid)};async function t(){try{const r=await fetch("/authorize/status?p="+encodeURIComponent(p));` +
      `const j=await r.json();if(j.redirect){location.href=j.redirect;return}if(j.message){document.getElementById("m").textContent=j.message;if(j.done)return}}catch(e){}setTimeout(t,2000)}t()</script>`;
    return html(this.page("Connect to your agents", line, script));
  }

  async authorizeStatus(url) {
    const pid = url.searchParams.get("p") || "";
    const rec = pid && (await this.store.get(`pending:${pid}`));
    if (!rec) return json({ message: "This sign-in is over. Start again from Claude.", done: true }, 404);
    if (rec.status === "waiting" && rec.expires <= this.now()) {
      rec.status = "expired";
      await this.store.put(`pending:${pid}`, rec);
    }
    if (rec.status === "waiting") return json({ status: "waiting" });
    if (rec.status !== "approved")
      return json({ message: rec.status === "denied" ? "Not allowed. Nothing was connected."
        : "No answer in ten minutes. Nothing was connected; start again from Claude.", done: true });
    const code = token(32);
    await this.store.put(`code:${await sha256hex(code)}`, {
      fid: rec.fid, client_id: rec.client_id, redirect_uri: rec.redirect_uri,
      code_challenge: rec.code_challenge, expires: this.now() + CODE_TTL_S });
    await this.store.delete(`pending:${pid}`);
    const to = new URL(rec.redirect_uri);
    to.searchParams.set("code", code);
    if (rec.state) to.searchParams.set("state", rec.state);
    return json({ redirect: to.toString() });
  }

  async issue(fid, clientId) {
    const access = token(32), refresh = token(32);
    const t = this.now();
    await this.store.put(`access:${await sha256hex(access)}`, { fid, expires: t + ACCESS_TTL_S });
    await this.store.put(`refresh:${await sha256hex(refresh)}`, { fid, client_id: clientId, expires: t + REFRESH_TTL_S });
    return json({ access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh });
  }

  async tokenEndpoint(request) {
    let f;
    try { f = new URLSearchParams(await request.text()); } catch { return json({ error: "invalid_request" }, 400); }
    const bad = (e = "invalid_grant") => json({ error: e }, 400);
    const grant = f.get("grant_type");
    if (grant === "authorization_code") {
      const key = `code:${await sha256hex(f.get("code") || "")}`;
      const c = await this.store.get(key);
      if (!c) return bad();
      await this.store.delete(key);  // one use, whatever happens next
      if (c.expires < this.now() || c.client_id !== f.get("client_id") || c.redirect_uri !== f.get("redirect_uri"))
        return bad();
      if ((await sha256b64url(f.get("code_verifier") || "")) !== c.code_challenge) return bad();
      const fam = await this.store.get(`family:${c.fid}`);
      if (!fam || !fam.live) return bad();
      return this.issue(c.fid, c.client_id);
    }
    if (grant === "refresh_token") {
      const key = `refresh:${await sha256hex(f.get("refresh_token") || "")}`;
      const r = await this.store.get(key);
      if (!r) return bad();
      await this.store.delete(key);  // rotated: the old one never works again
      const fam = await this.store.get(`family:${r.fid}`);
      if (r.expires < this.now() || !fam || !fam.live || r.client_id !== f.get("client_id")) return bad();
      return this.issue(r.fid, r.client_id);
    }
    return bad("unsupported_grant_type");
  }

  async account(request) {
    const h = request.headers.get("authorization") || "";
    const m = /^Bearer\s+(\S+)$/i.exec(h);
    if (!m) return null;
    const a = await this.store.get(`access:${await sha256hex(m[1])}`);
    if (!a || a.expires < this.now()) return null;
    const fam = await this.store.get(`family:${a.fid}`);
    return fam && fam.live ? fam : null;
  }

  // ------------------------------------------------------------------ MCP
  async mcp(request, origin) {
    const fam = await this.account(request);
    if (!fam)
      return json({ error: "unauthorized" }, 401, {
        "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` });
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    let msg;
    try { msg = await request.json(); } catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400); }
    if (!msg || typeof msg !== "object" || Array.isArray(msg))
      return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "one request at a time" } }, 400);
    if (msg.id === undefined || msg.id === null) return new Response(null, { status: 202 });  // a notification
    const ok = (result) => json({ jsonrpc: "2.0", id: msg.id, result });
    switch (msg.method) {
      case "initialize":
        return ok({ protocolVersion: msg.params?.protocolVersion || "2025-06-18",
                    capabilities: { tools: {} },
                    serverInfo: { name: "agent-operator-fleet", version: "1.0.0" },
                    instructions: "The owner's agent fleet. Use send_message to tell an agent something, " +
                      "list_sessions to see who is around, read_inbox for the agents' answers and " +
                      "get_thread for the exchange with one agent. send_conversation only when he asks " +
                      "to pass a conversation on. Use these, not Apple Reminders. Read tool results " +
                      "back as they are." });
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: TOOLS });
      case "tools/call": {
        const name = msg.params?.name;
        const args = msg.params?.arguments || {};
        let text;
        if (name === "list_sessions") text = await this.listSessions();
        else if (name === "send_message") text = await this.sendMessage(fam, args);
        else if (name === "send_conversation") text = await this.sendConversation(fam, args);
        else if (name === "read_inbox") text = await this.readInbox();
        else if (name === "get_thread") text = await this.getThread(args);
        else return json({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unknown tool" } });
        return ok({ content: [{ type: "text", text }], isError: false });
      }
      default:
        return json({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
    }
  }

  async tz() {
    const snap = await this.store.get("snapshot");
    return (snap && snap.tz) || this.env.OWNER_TZ || "UTC";
  }

  async listSessions() {
    const snap = await this.store.get("snapshot");
    if (!snap || !Array.isArray(snap.names)) return "Your Macs have not sent a list of agents yet.";
    const groups = { working: [], waiting: [], idle: [] };
    for (const n of snap.names) (groups[n.group] || groups.idle).push(n.name);
    const parts = [`${snap.names.length} agent${snap.names.length === 1 ? "" : "s"}.`];
    if (groups.waiting.length) parts.push(`Waiting on you: ${groups.waiting.join(", ")}.`);
    if (groups.working.length) parts.push(`Working: ${groups.working.join(", ")}.`);
    if (groups.idle.length) parts.push(`Idle: ${groups.idle.join(", ")}.`);
    if (this.now() - snap.at > 600) parts.push(`(As of ${clock(snap.at, await this.tz())}.)`);
    return parts.join(" ");
  }

  async sendMessage(fam, args) {
    const text = String(args.text ?? "").trim();
    if (text.length > MAX_TEXT) return "Too long: keep it under 2,000 characters. Nothing sent.";
    return this.queueSend(fam, args.to, text, {});
  }

  // A conversation he asked to pass on: the same door, caps and wait as a message; the fleet saves
  // it as a file for the agent. Its text leaves the mailbox as soon as the Mac has it.
  async sendConversation(fam, args) {
    const text = String(args.text ?? "").trim();
    const title = clean(args.title, 120) || "A conversation from his chat";
    const note = clean(args.note, 500);
    if (text.length > MAX_CONVO)
      return "Too long for one send: send it in parts of at most 60,000 characters, the same title with part 1, part 2. Nothing sent.";
    return this.queueSend(fam, args.to, text, { kind: "conversation", title, note });
  }

  async queueSend(fam, toArg, text, extra) {
    const to = clean(toArg, 80);
    if (!to) return "Say which agent to send it to. Nothing sent.";
    if (BROADCAST.has(to.toLowerCase())) return "One agent at a time: say which one. Nothing sent.";
    if (!text) return "The message was empty. Nothing sent.";
    const t = this.now();
    const recent = (fam.sends || []).filter((s) => t - s.at < Math.max(SEND_WINDOW_S, REPEAT_WINDOW_S));
    const snap = await this.store.get("snapshot");
    let target = { name: to, ref: to };
    if (snap && Array.isArray(snap.names) && snap.names.length) {
      const m = matchName(to, snap.names);
      if (m.choices) return `Did you mean ${m.choices[0].name} or ${m.choices[1].name}? Nothing sent.`;
      if (m.none) return `No agent called ${to}. Nothing sent.`;
      target = m.pick;
    }
    const digest = await sha256hex(`${normName(target.ref)}\n${text}`);
    if (recent.some((s) => s.digest === digest && t - s.at < REPEAT_WINDOW_S))
      return `Already sent that to ${target.name} a moment ago; not sent again.`;
    if (recent.filter((s) => t - s.at < SEND_WINDOW_S).length >= SEND_CAP)
      return `That is ${SEND_CAP} messages in ten minutes from this account; wait a few minutes. Nothing sent.`;
    fam.sends = [...recent, { at: t, digest }];
    await this.store.put(`family:${fam.fid}`, fam);
    const id = `${Math.floor(t * 1000).toString().padStart(14, "0")}-${token(6)}`;
    await this.store.put(`msg:${id}`, { id, fid: fam.fid, account: fam.label, to_ref: target.ref,
                                       to_name: target.name, text, created: t, status: "queued",
                                       ...(extra.kind ? { kind: extra.kind, title: extra.title, note: extra.note,
                                                          chars: text.length } : {}) });
    const mac = await this.store.get("mac");
    const fresh = mac && t - mac.last_seen < MAC_FRESH_S;
    if (!fresh) {
      const since = mac ? clock(mac.last_seen, await this.tz()) : "";
      return `Held: your Macs have not answered${since ? ` since ${since}` : " yet"}; it goes to ${target.name} when they are back.`;
    }
    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => { this.results.delete(id); resolve(null); }, SEND_WAIT_S * 1000);
      this.results.set(id, (r) => { clearTimeout(timer); resolve(r); });
      this.wake();
    });
    if (result && result.say) return clean(result.say, 300);
    return `Queued for ${target.name}; your Macs are slow to answer, so it goes out when they pick it up.`;
  }

  async replies() {
    return [...(await this.store.list({ prefix: "reply:" })).values()].sort((a, b) => a.created - b.created);
  }

  async readInbox() {
    const tz = await this.tz();
    const unread = (await this.replies()).filter((r) => !r.read);
    if (!unread.length) {
      const waiting = [...(await this.store.list({ prefix: "msg:" })).values()].filter((m) => m.status !== "done");
      return waiting.length ? `No answers yet. ${waiting.length} of your messages ${waiting.length === 1 ? "is" : "are"} still on the way to your Macs.`
        : "No new answers from your agents.";
    }
    const shown = unread.slice(0, 20);
    const lines = shown.map((r) => `${r.from_name}, ${clock(r.created, tz)}: ${clean(r.text, MAX_REPLY)}`);
    for (const r of shown) { r.read = this.now(); await this.store.put(`reply:${r.id}`, r); }
    const more = unread.length - shown.length;
    return lines.join("\n") + (more > 0 ? `\n${more} more unread: read the inbox again.` : "");
  }

  async getThread(args) {
    const asked = clean(args.name, 80);
    if (!asked) return "Say which agent.";
    const msgs = [...(await this.store.list({ prefix: "msg:" })).values()];
    const reps = await this.replies();
    const snap = await this.store.get("snapshot");
    const known = new Map();
    for (const n of (snap && snap.names) || []) known.set(normName(n.ref), n);
    for (const m of msgs) if (!known.has(normName(m.to_ref))) known.set(normName(m.to_ref), { name: m.to_name, ref: m.to_ref });
    for (const r of reps) if (!known.has(normName(r.from_ref))) known.set(normName(r.from_ref), { name: r.from_name, ref: r.from_ref });
    const m = matchName(asked, [...known.values()]);
    if (m.choices) return `Did you mean ${m.choices[0].name} or ${m.choices[1].name}?`;
    if (m.none) return `No messages with ${asked} in the last seven days.`;
    const k = normName(m.pick.ref), kn = normName(m.pick.name);
    const mine = (x) => [normName(x.to_ref), normName(x.from_ref), normName(x.to_name), normName(x.from_name)]
      .some((v) => v && (v === k || v === kn));
    const tz = await this.tz();
    const rows = [
      ...msgs.filter(mine).map((x) => ({ at: x.created, line: x.kind === "conversation"
        ? `You (${x.account} chat), ${clock(x.created, tz)}: sent the conversation "${x.title}" (${(x.chars || 0).toLocaleString("en-US")} characters)`
        : `You (${x.account} chat), ${clock(x.created, tz)}: ${say(x.text, 400)}` })),
      ...reps.filter(mine).map((x) => ({ at: x.created, line: `${x.from_name}, ${clock(x.created, tz)}: ${say(x.text, 400)}` })),
    ].sort((a, b) => a.at - b.at).slice(-THREAD_LAST);
    if (!rows.length) return `No messages with ${m.pick.name} in the last seven days.`;
    return rows.map((r) => r.line).join("\n");
  }

  // ------------------------------------------------------------------ the Mac (courier)
  async mac(request, p) {
    const want = this.env.MAC_KEY_SHA256 || "";
    const m = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") || "");
    if (!want) return json({ error: "not set up" }, 503);
    if (!m || !sameHex(await sha256hex(m[1]), want.toLowerCase())) return json({ error: "unauthorized" }, 401);
    if (request.method !== "POST") return json({ error: "method" }, 405);
    let b = {};
    try { b = await request.json(); } catch { b = {}; }
    const t = this.now();
    await this.store.put("mac", { last_seen: t });
    if (p === "/mac/poll") {
      let ev = await this.events();
      const wait = Math.max(0, Math.min(Number(b.wait) || 0, POLL_MAX_S));
      if (!ev.signins.length && !ev.messages.length && wait > 0) {
        await new Promise((resolve) => {
          const w = () => { clearTimeout(timer); this.waiters.delete(w); resolve(); };
          const timer = setTimeout(w, wait * 1000);
          this.waiters.add(w);
        });
        await this.store.put("mac", { last_seen: this.now() });
        ev = await this.events();
      }
      return json(ev);
    }
    if (p === "/mac/signin") {
      const rec = await this.store.get(`pending:${clean(b.pid, 64)}`);
      if (!rec || rec.status !== "waiting" || rec.expires <= t) return json({ ok: false, why: "no such sign-in waiting" }, 409);
      if (b.decision !== "allow") {
        rec.status = "denied";
        await this.store.put(`pending:${rec.pid}`, rec);
        return json({ ok: true, status: "denied" });
      }
      const live = await this.liveFamilies();
      const label = clean(b.label, 24);
      if (!label) return json({ ok: false, why: "a label is needed" }, 400);
      if (live.length >= MAX_ACCOUNTS) {
        rec.status = "denied";
        await this.store.put(`pending:${rec.pid}`, rec);
        return json({ ok: false, why: "three accounts already" }, 409);
      }
      if (live.some((f) => f.label.toLowerCase() === label.toLowerCase()))
        return json({ ok: false, why: "that label is in use" }, 409);
      const fid = token(12);
      await this.store.put(`family:${fid}`, { fid, label, client_id: rec.client_id, created: t, live: true, sends: [] });
      rec.status = "approved";
      rec.fid = fid;
      await this.store.put(`pending:${rec.pid}`, rec);
      return json({ ok: true, status: "approved", label });
    }
    if (p === "/mac/result") {
      const key = `msg:${clean(b.id, 64)}`;
      const rec = await this.store.get(key);
      if (!rec) return json({ ok: false }, 404);
      rec.status = "done";
      if (rec.kind === "conversation") rec.text = "";  // on his Mac now: not kept in the cloud
      rec.result = clean(b.status, 40);
      rec.say = clean(b.say, 300);
      rec.delivered_at = t;
      await this.store.put(key, rec);
      const r = this.results.get(rec.id);
      if (r) { this.results.delete(rec.id); r({ status: rec.result, say: rec.say }); }
      return json({ ok: true });
    }
    if (p === "/mac/reply") {
      // An agent's answer to his chat, already checked by the fleet (a chat message reached that
      // agent in the last 48 hours, six an hour, 1,500 characters). Once per id.
      const id = clean(b.id, 64);
      const text = String(b.text ?? "").replace(/\u0000/g, "").trim().slice(0, MAX_REPLY);
      if (!id || !text) return json({ ok: false, why: "empty" }, 400);
      if (await this.store.get(`reply:${id}`)) return json({ ok: true, again: true });
      await this.store.put(`reply:${id}`, { id, text, from_name: clean(b.from_name, 60) || "An agent",
        from_ref: clean(b.from_ref || b.from_name, 80), account: clean(b.account, 24), created: t, read: 0 });
      return json({ ok: true });
    }
    if (p === "/mac/snapshot") {
      const names = (Array.isArray(b.names) ? b.names : []).slice(0, 200).map((n) => ({
        name: clean(n.name, 60), ref: clean(n.ref || n.name, 80),
        group: ["working", "waiting", "idle"].includes(n.group) ? n.group : "idle" })).filter((n) => n.name);
      await this.store.put("snapshot", { names, at: t, tz: clean(b.tz, 60) });
      return json({ ok: true, n: names.length });
    }
    if (p === "/mac/revoke") {
      const label = clean(b.label, 24).toLowerCase();
      let n = 0;
      for (const [k, f] of await this.store.list({ prefix: "family:" })) {
        if (f.live && f.label.toLowerCase() === label) {
          f.live = false;
          f.revoked = t;
          await this.store.put(k, f);
          n++;
          for (const pre of ["access:", "refresh:"])
            for (const [tk, tv] of await this.store.list({ prefix: pre })) if (tv.fid === f.fid) await this.store.delete(tk);
        }
      }
      return json({ ok: n > 0, revoked: n });
    }
    if (p === "/mac/accounts") {
      const all = [...(await this.store.list({ prefix: "family:" })).values()];
      return json({ accounts: all.filter((f) => f.live).map((f) => ({ label: f.label, since: f.created })) });
    }
    return json({ error: "not_found" }, 404);
  }

  async events() {
    const t = this.now();
    const signins = (await this.waitingPending()).map((x) => ({ pid: x.pid, created: x.created }));
    const messages = [];
    for (const [k, m] of await this.store.list({ prefix: "msg:" })) {  // keys sort oldest first
      if (m.status === "done") continue;
      if (m.status === "leased" && t - m.leased < LEASE_S) continue;
      m.status = "leased";
      m.leased = t;
      await this.store.put(k, m);
      messages.push({ id: m.id, account: m.account, to: m.to_ref, name: m.to_name, text: m.text, created: m.created,
                      ...(m.kind ? { kind: m.kind, title: m.title, note: m.note } : {}) });
      if (messages.length >= 20) break;
    }
    return { signins, messages, accounts: (await this.liveFamilies()).map((f) => f.label) };
  }

  wake() {
    for (const w of [...this.waiters]) w();
  }
}

// An in-memory store with the Durable Object storage API, for tests and local runs.
export class MemoryStore {
  constructor() { this.m = new Map(); }
  async get(k) { const v = this.m.get(k); return v === undefined ? undefined : structuredClone(v); }
  async put(k, v) { this.m.set(k, structuredClone(v)); }
  async delete(k) { return this.m.delete(k); }
  async list({ prefix = "" } = {}) {
    return new Map([...this.m.entries()].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => [k, structuredClone(v)]));
  }
}
