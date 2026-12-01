// api.js: thin client for the Agent Operator bridge (Contract B). All URLs are relative
// so the page works at any origin or path prefix (localhost, tailscale serve, etc).
import { clientInfo } from "./clientinfo.js";
import { backoffMs, connectTimeoutMs, FG_DEBOUNCE_MS, FG_PONG_MS, FG_RELOAD_MS, FG_RETRY_MS, HEARTBEAT_TICK_MS, linkState, PING_EVERY_MS, pongMissing, pongOverdue, reconnectAction, watchdogStep } from "./reconnect.js";


async function req(method, path, { json, body, signal, raw = false } = {}) {
  const init = { method, signal, headers: {} };
  if (json !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(json);
  } else if (body !== undefined) {
    init.body = body;
  }
  const res = await fetch(path, init);
  if (!res.ok) {
    let detail = "";
    let parsed = null;
    try {
      const t = await res.text();
      try {
        const j = JSON.parse(t);
        detail = j.detail || j.message || j.error || t;
        if (typeof detail !== "string") detail = JSON.stringify(detail);
        parsed = j;
      } catch {
        detail = t;
      }
    } catch {}
    const err = new Error(`${method} ${path} failed (${res.status})${detail ? ": " + detail : ""}`);
    err.status = res.status;
    err.detail = detail;
    err.body = parsed; // the whole JSON answer (eg can_wait on a rename that must wait)
    throw err;
  }
  if (raw) return res;
  if (res.status === 204) return null;
  const ct = res.headers.get("content-type") || "";
  return ct.includes("json") ? res.json() : res.text();
}

const enc = encodeURIComponent;

// Response shapes (bridge/app, verified live):
//   GET /api/sessions                 -> bare list of roster rows (always has `attachable`)
//   GET /api/sessions/{id}/transcript -> bare list of {role, text, ts}; ts is an ISO 8601 string
//   GET /api/voices                   -> {data: [{id, name}]} (voice-service passthrough)
//   POST /api/sessions                -> 201 roster row with `session_id` known up front
const list = (d) => (Array.isArray(d) ? d : []);

export { isAttachable, notAttachableText } from "./attachable.js";

export const api = {
  async sessions() {
    return list(await req("GET", "api/sessions"));
  },
  /** cwd is optional; the bridge defaults it to ~/code/AgentOperator/voice/scratch/<name slug>. */
  createSession(name, cwd) {
    const body = { name };
    if (cwd) body.cwd = cwd;
    return req("POST", "api/sessions", { json: body });
  },
  attach(id) {
    return req("POST", `api/sessions/${enc(id)}/attach`);
  },
  detach(id) {
    return req("POST", `api/sessions/${enc(id)}/detach`);
  },
  /** utteranceId: one id per recording; the bridge ignores a repeat of the same id.
   *  messageId: one id per message (typed or spoken); the bridge never types an id twice.
   *  A post that hangs gives up after 20 s (the outbox posts it again, same id). */
  send(id, text, utteranceId = null, attachments = [], messageId = null) {
    const json = { text };
    if (utteranceId) json.utterance_id = utteranceId;
    if (messageId) json.message_id = messageId;
    if (attachments.length) json.attachments = attachments;
    return req("POST", `api/sessions/${enc(id)}/send`, { json, signal: AbortSignal.timeout?.(20000) });
  },
  /** What became of these messages: {items: {id: {state, code, reason, turn_id, session_id, ahead}}}.
   *  An old bridge answers 404 (no delivery truth: accepted counts as delivered). */
  delivery(ids) {
    return req("GET", `api/delivery?ids=${ids.map(enc).join(",")}`, { signal: AbortSignal.timeout?.(10000) });
  },
  control(id, action, value = null) {
    return req("POST", `api/sessions/${enc(id)}/control`, { json: { action, value } });
  },
  /** {top, more, source, fetched_at, stale}: the models the per-session picker offers. With
   *  a session id, entries that session cannot switch to carry `unavailable: {code, note}`. */
  models(refresh = false, sessionId = null) {
    const q = [refresh ? "refresh=1" : "", sessionId ? `session=${enc(sessionId)}` : ""].filter(Boolean).join("&");
    return req("GET", `api/models${q ? "?" + q : ""}`);
  },
  interrupt(id) {
    return req("POST", `api/sessions/${enc(id)}/interrupt`);
  },
  /** Stop the agent's current task (one Escape, guarded; bridge app/stoptask.py):
   *  {outcome, stopped, message, queued}. A refusal (a question on screen, a message being
   *  typed) throws with err.body = {code, message}. Waits up to ~15 s for the confirmation. */
  stopTask(id) {
    return req("POST", `api/sessions/${enc(id)}/stop`, { json: {}, signal: AbortSignal.timeout?.(20000) });
  },
  /** since: the newest item the page keeps (its ts): only the items from that one on (histcache.js). */
  async transcript(id, limit = 50, since = null) {
    return list(await req("GET", `api/sessions/${enc(id)}/transcript?limit=${limit}${since ? `&since=${encodeURIComponent(since)}` : ""}`));
  },
  async voices() {
    const data = await req("GET", "api/voices");
    return list(data?.data).map((v) => ({ id: v.id, name: v.name || v.id, custom: !!v.custom, parts: v.parts || null, style: v.style || "" }));
  },
  getVoice(id) {
    return req("GET", `api/sessions/${enc(id)}/voice`);
  },
  setVoice(id, voice, speed) {
    return req("PUT", `api/sessions/${enc(id)}/voice`, { json: { voice, speed } });
  },
  /** Resolves or fails within timeoutMs, so the header never sits on "voice ?". */
  async upload(sessionId, file) {
    const fd = new FormData();
    fd.append("file", file, file.name || "upload");
    return req("POST", `api/upload?session_id=${enc(sessionId || "unsorted")}`, { body: fd });
  },
  fleetUpdates() {
    return req("GET", "api/fleet/updates");
  },
  machines() {
    return req("GET", "api/machines");
  },
  setMachine(body) {
    return req("PUT", "api/machines", { json: body });
  },
  voiceDefaults() {
    return req("GET", "api/voices/defaults");
  },
  setVoiceDefaults(body) {
    return req("PUT", "api/voices/defaults", { json: body });
  },
  pins() {
    return req("GET", "api/roster/pins");
  },
  /** Settings shared through the bridge (settings.js): {schema, scopes}. */
  settings() {
    return req("GET", "api/settings");
  },
  setSettings(scope, values, device) {
    return req("PUT", "api/settings", { json: { scope, values, device } });
  },
  setPins(pins) {
    return req("PUT", "api/roster/pins", { json: { pins } });
  },
  quotaPace() {
    return req("GET", "api/quota/pace");
  },
  quota() {
    return req("GET", "api/quota");
  },
  /** Nicknames (up to 5) for a session; its name stays Claude's real name (names.js). Also
   *  sent as alternates so a bridge from before nicknames keeps them (as its alternates).
   *  A bridge older than spoken names answers 404. */
  setNicknames(id, nicknames, device) {
    return req("PUT", `api/sessions/${enc(id)}/name`, { json: { nicknames, name: null, alternates: nicknames, device } });
  },
  /** Rename a session in Claude itself (bridge rename.py). whenIdle: a running session that
   *  cannot take it now is renamed at its next idle moment ({queued: true, reason, until}).
   *  409 with body.can_wait: it cannot take it now. An older bridge answers 404 or 405. */
  renameSession(id, name, device, whenIdle = false) {
    return req("POST", `api/sessions/${enc(id)}/rename`, { json: { name, device, when_idle: whenIdle } });
  },
  cancelRename(id) {
    return req("DELETE", `api/sessions/${enc(id)}/rename`);
  },
  setActiveDevice(device_id, name) {
    return req("POST", "api/device/active", { json: { device_id, name } });
  },
  activeDevice() {
    return req("GET", "api/device/active");
  },
  deviceHello(report) {
    return req("POST", "api/device/hello", { json: report });
  },
  activity(client, recording) {
    return req("POST", "api/activity", { json: { client, recording } });
  },
  clientLog(body) {
    return req("POST", "api/clientlog", { json: body });
  },
  receipts(id) {
    return req("GET", `api/sessions/${enc(id)}/receipts`);
  },
  receipt(id, body) {
    return req("POST", `api/sessions/${enc(id)}/receipts`, { json: body });
  },
  health(timeoutMs = 2000) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    return req("GET", "api/health", { signal: ctl.signal }).finally(() => clearTimeout(t));
  },
  /** Speech to text. wav is a Blob (audio/wav). Returns the transcript string. */
  async stt(wav, signal, meta = null, purpose = null) {
    const fd = new FormData();
    fd.append("file", wav, "speech.wav");
    if (meta) fd.append("meta", JSON.stringify(meta)); // a final utterance: the bridge keeps the clip
    if (purpose) fd.append("purpose", purpose); // "partial": a live partial, skipped while a final waits
    const data = await req("POST", "api/stt", { body: fd, signal });
    return (typeof data === "string" ? data : data?.text || "").trim();
  },
  /** Speech to text with wake phrases: {text, wake}. purpose "wake" (standby): the bridge
   * answers only {wake: {id, name, rest} | null}, never the transcript, and keeps nothing.
   * wake: the targets ([{id, names, label, machine}]) it may match. */
  async sttWake(wav, { signal, meta = null, purpose = null, wake = null } = {}) {
    const fd = new FormData();
    fd.append("file", wav, "speech.wav");
    if (meta) fd.append("meta", JSON.stringify(meta));
    if (purpose) fd.append("purpose", purpose);
    if (wake) fd.append("wake", JSON.stringify(wake));
    const data = await req("POST", "api/stt", { body: fd, signal });
    return { text: String(data?.text || "").trim(), wake: data?.wake || null, near: data?.near || null, relay: data?.relay || null };
  },
  /** As sttWake, for words already transcribed on the phone (phonestt.js): only the text goes
   * up, the bridge runs the same wake, near-wake and relay matching on it. engine: "parakeet"
   * or "apple". A bridge without the text path answers 422 (the caller sends the audio). */
  async sttText(text, { engine, signal, meta = null, purpose = null, wake = null } = {}) {
    const fd = new FormData();
    fd.append("text", String(text || ""));
    fd.append("engine", engine || "phone");
    if (meta) fd.append("meta", JSON.stringify(meta));
    if (purpose) fd.append("purpose", purpose);
    if (wake) fd.append("wake", JSON.stringify(wake));
    const data = await req("POST", "api/stt", { body: fd, signal });
    return { text: String(data?.text || "").trim(), wake: data?.wake || null, near: data?.near || null, relay: data?.relay || null };
  },
  /** Keep a phone-transcribed clip on the Mac for checking (bridge sttdebug.py, the last 20,
   * owner-only). wav null: only add to the kept clip's meta (the Mac's words). */
  sttDebug(uid, wav, meta) {
    const fd = new FormData();
    fd.append("uid", uid);
    fd.append("meta", JSON.stringify(meta || {}));
    if (wav) fd.append("file", wav, "clip.wav");
    return req("POST", "api/stt-debug", { body: fd });
  },
  /** {context_tokens, context_window, model}: the session's live context size. */
  context(id) {
    return req("GET", `api/sessions/${enc(id)}/context`);
  },
  /** What the page did with a kept utterance sample (sent, ignored-noise, ...). */
  sampleOutcome(uid, outcome, detail = null) {
    return req("POST", "api/samples/outcome", { json: { uid, outcome, detail } });
  },
  /** Saved blends ("My voices"): parts = [{voice, weight}]. */
  saveBlend(name, parts) {
    return req("PUT", "api/voices/blends", { json: { name, parts } });
  },
  deleteBlend(slug) {
    return req("DELETE", `api/voices/blends/${enc(slug)}`);
  },
  /** A sample spoken in a blend of voices. Returns an audio Blob. */
  async blendPreview(parts, signal) {
    const res = await req("POST", "api/voices/blend", { json: { parts }, signal, raw: true });
    return res.blob();
  },
  /** Text to speech. Returns an audio Blob. */
  async tts(text, voice, speed, signal) {
    const res = await req("POST", "api/tts", { json: { text, voice, speed }, signal, raw: true });
    const blob = await res.blob();
    try {
      // How long the Mac took and whether it was made, joined or kept (proxy.py synth).
      blob.ttsMs = Number(res.headers.get("x-tts-ms")) || null;
      blob.ttsHow = res.headers.get("x-tts-how");
    } catch {}
    return blob;
  },
};

/** Absolute ws(s):// URL for a session's event stream, relative to the page. */
export function streamUrl(id) {
  const u = new URL(`api/sessions/${enc(id)}/stream`, location.href);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.search = "";
  u.hash = "";
  return u.href;
}

/**
 * Live event stream for one session over WebSocket, with auto-reconnect.
 * Interface (shared with dev/mock_stream.js): new X(sessionId, onEvent, onStatus); close(); notifySend(text, turnId).
 * Optional (app.js calls them with ?.): reconnectNow(reason), foreground(reason), linkState().
 * Optional hook: stream.onAlive = () => ... is called on every message (pongs included), the
 * page's proof that the Mac is reachable (linkjudge.js).
 * onStatus(status, info): open {downMs?, revived?} | closed {code, reason, wasClean, since?}
 * | stale {reason, silentMs} | stall-ridden {ms, revived?} | reconnect {reason}
 * | connect-timeout {ms} | dead {reason, ms} (the foreground watchdog gave up: reload the page).
 *
 * Make before break: a socket in doubt (a ping unanswered) is not closed. It is
 * kept as the spare while a replacement connects beside it; whichever answers first stays and
 * the other is dropped, so only one socket ever delivers events. "closed" is said when the
 * socket really closed or its ping went unanswered for PONG_LIMIT_MS (since: when the silence
 * began), or, after a foreground probe, when the replacement takes over.
 */
export class BridgeStream {
  constructor(sessionId, onEvent, onStatus = () => {}) {
    this.sessionId = sessionId;
    this.onEvent = onEvent;
    this.onStatus = onStatus;
    this.onAlive = null;
    this.closed = false;
    this.retry = 0;
    this.isOpen = false;
    this._openWaiters = [];
    this._lastPong = 0; // the last message on the live socket
    this._pingOut = 0; // when the oldest unanswered ping went out, 0 when none
    this._lastPing = 0;
    this._spare = null; // the previous socket, still open, while its replacement connects
    this._spareReason = "";
    this._closedAt = 0; // when "closed" was said for this outage (0: not said)
    this._fgAt = 0;
    this._connect();
  }

  /** Resolves once the socket is open (or after timeoutMs, so a send is never blocked forever). */
  whenOpen(timeoutMs = 3000) {
    if (this.isOpen || this.closed) return Promise.resolve(this.isOpen);
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), timeoutMs);
      this._openWaiters.push(() => {
        clearTimeout(t);
        resolve(true);
      });
    });
  }

  /** The socket that carries the link right now (the spare while its replacement connects), or null. */
  _live() {
    if (!this.isOpen) return null;
    return this._spare || this.ws || null;
  }

  /** "open" | "connecting" | "closed" (the native shell's foreground probe reads it). */
  linkState() {
    const live = this._live();
    if (live) return linkState(live.readyState, true);
    return linkState(this.ws ? this.ws.readyState : null, false);
  }

  _detach() {
    const old = this.ws;
    this.ws = null;
    clearTimeout(this._connTimer);
    if (!old) return;
    old.onopen = old.onmessage = old.onclose = old.onerror = null;
    try {
      old.close();
    } catch {}
  }

  _dropSpare() {
    const old = this._spare;
    this._spare = null;
    if (!old) return;
    old.onopen = old.onmessage = old.onclose = old.onerror = null;
    try {
      old.close();
    } catch {}
  }

  /** A message on the live socket: the link is alive. */
  _onMessage(m) {
    const now = Date.now();
    // A ping that took a while: the link stalled and came back by itself.
    if (this._pingOut && now - this._pingOut >= FG_PONG_MS) this.onStatus("stall-ridden", { ms: now - this._pingOut });
    this._lastPong = now; // any message proves the link is alive
    this._pingOut = 0;
    try {
      this.onAlive?.();
    } catch {}
    let ev;
    try {
      ev = JSON.parse(m.data);
    } catch {
      return;
    }
    if (ev.type === "pong") {
      this._pongSeen = true; // this bridge answers pings: enforce the heartbeat
      return;
    }
    this.onEvent(ev);
  }

  _connect() {
    if (this.closed) return;
    // One socket at a time delivers events: an older one still connecting or half-open would
    // deliver every event twice (seen in a phone log). The spare only waits, and is dropped
    // the moment this one opens.
    this._detach();
    clearTimeout(this._timer);
    let ws;
    try {
      ws = new WebSocket(streamUrl(this.sessionId));
    } catch (err) {
      this.onStatus("error", err);
      return this._scheduleReconnect();
    }
    this.ws = ws;
    this._connectAt = Date.now();
    this._connMs = connectTimeoutMs(this.retry);
    // A connect attempt can hang in CONNECTING with no event at all (iPhone, back from
    // another app): give up on it and try again.
    this._connTimer = setTimeout(() => {
      if (this.ws !== ws || ws.readyState !== 0) return;
      this.onStatus("connect-timeout", { ms: Date.now() - this._connectAt });
      this._detach();
      this._scheduleReconnect();
    }, this._connMs);
    ws.onopen = () => {
      if (this.ws !== ws) return;
      clearTimeout(this._connTimer);
      const replaced = Boolean(this._spare) && this.isOpen; // the spare was in doubt, never said closed
      const reason = this._spareReason;
      this._dropSpare();
      if (replaced) {
        this.isOpen = false;
        this.onStatus("closed", { code: 0, reason, wasClean: false, replaced: true });
      }
      const downMs = this._closedAt ? Date.now() - this._closedAt : 0;
      this._closedAt = 0;
      this.retry = 0;
      this.isOpen = true;
      this._lastPong = Date.now();
      this._pingOut = 0;
      this._lastPing = Date.now();
      this._heartbeat();
      try {
        ws.send(JSON.stringify(clientInfo()));
      } catch {}
      this._openWaiters.splice(0).forEach((f) => f());
      this.onStatus("open", downMs && !replaced ? { downMs } : undefined);
    };
    this._wire(ws);
  }

  /** The handlers of the socket that carries the link. */
  _wire(ws) {
    ws.onmessage = (m) => {
      if (this.ws !== ws) return; // a replaced socket: ignore
      this._onMessage(m);
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return; // a replaced socket closing must not start another
      clearTimeout(this._connTimer);
      if (this.closed) return;
      // The replacement failed while the spare, in doubt, is still open: keep waiting on
      // both (the spare may answer; the heartbeat says when it is dead).
      if (this._spare && this.isOpen) {
        this.ws = null;
        return this._scheduleReconnect();
      }
      this.isOpen = false;
      if (!this._closedAt) this._closedAt = Date.now();
      this.onStatus("closed", { code: ev?.code, reason: ev?.reason, wasClean: ev?.wasClean });
      // Closed right after a return to the foreground: the old link died while away,
      // nothing to back off from (once; a bridge that is down gets the backoff).
      if (this._fgFast && Date.now() - this._fgAt < FG_RETRY_MS) {
        this._fgFast = false;
        this.retry = 0;
        this.onStatus("reconnect", { reason: "closed-after-foreground" });
        return this._connect();
      }
      this._scheduleReconnect();
    };
    ws.onerror = () => {}; // onclose follows
  }

  /** Keep this open socket as the spare and connect a replacement beside it. */
  _replace(reason) {
    const old = this.ws;
    if (!old || this._spare) return;
    this._spare = old;
    this._spareReason = reason;
    this.ws = null;
    old.onopen = null;
    old.onerror = () => {};
    old.onmessage = (m) => this._revive(old, m);
    old.onclose = () => {
      if (this._spare !== old) return;
      this._spare = null;
      if (this.closed || !this.isOpen) return;
      // It was dead after all, and its replacement is not open yet.
      this.isOpen = false;
      this._closedAt = Date.now();
      this.onStatus("closed", { code: 0, reason, wasClean: false });
      if (!this.ws) this._scheduleReconnect();
    };
    this.retry = 0;
    this.onStatus("reconnect", { reason });
    this._connect();
  }

  /** The spare answered before its replacement opened: the link was only slow. Keep it. */
  _revive(old, m) {
    if (this._spare !== old || this.closed) return;
    const declared = !this.isOpen;
    const ms = Date.now() - (this._pingOut || this._lastPong);
    this._spare = null;
    this._detach(); // the replacement attempt
    clearTimeout(this._timer);
    this.ws = old;
    this._wire(old);
    this.isOpen = true;
    this.retry = 0;
    this._pingOut = 0; // its length is said here, once
    this._heartbeat();
    if (declared) {
      const downMs = this._closedAt ? Date.now() - this._closedAt : 0;
      this._closedAt = 0;
      this._openWaiters.splice(0).forEach((f) => f());
      this.onStatus("open", { revived: true, downMs, ms });
    } else this.onStatus("stall-ridden", { ms, revived: true });
    this._onMessage(m);
  }

  /** A ping unanswered past PONG_LIMIT_MS: the link is dead even if the socket looks open.
   * Say closed (since the silence began), keep it as the spare, connect a replacement. */
  _declareDead(reason) {
    const since = this._pingOut || this._lastPong;
    const silentMs = Date.now() - this._lastPong;
    this.onStatus("stale", { reason, silentMs });
    this.isOpen = false;
    this._closedAt = since;
    this.onStatus("closed", { code: 0, reason, wasClean: false, since, silentMs });
    if (this._spare) return; // a replacement is already under way
    this._replace(reason);
  }

  /** Every second: a ping every 5 s on the live socket; a ping unanswered for 10 s (two more
   * went out meanwhile) means the link is dead. Not 3 s any more: on a relayed path the line
   * stalls for seconds and comes back. */
  _heartbeat() {
    clearInterval(this._hb);
    this._hb = setInterval(() => this._beat(), HEARTBEAT_TICK_MS);
  }

  _beat() {
    if (this.closed) return;
    const live = this._live();
    if (!live) return;
    const now = Date.now();
    if (pongOverdue({ pingOutAt: this._pingOut, now, pongSeen: this._pongSeen })) return this._declareDead("no-pong");
    if (live.readyState === 1 && now - this._lastPing >= PING_EVERY_MS) this._sendPing(live);
  }

  _sendPing(ws) {
    const now = Date.now();
    try {
      ws.send("ping");
    } catch {}
    this._lastPing = now;
    if (!this._pingOut) this._pingOut = now;
    return now;
  }

  /** A foreground probe: no message within 3 s opens a replacement beside the socket (it may
   * have died while the phone was away); whichever answers first stays. */
  _probe(reason) {
    const live = this._live();
    if (!live || live.readyState !== 1) return;
    const sentAt = this._sendPing(live);
    setTimeout(() => {
      if (this.closed || this._live() !== live || this._spare) return;
      if (pongMissing({ sentAt, lastMessageAt: this._lastPong, now: Date.now(), pongSeen: this._pongSeen })) this._replace(`no-pong-${reason}`);
    }, FG_PONG_MS);
  }

  /** Reconnect now (the browser is online again, the app is back). force: replace a socket
   * that is still connecting; probe: ping an open one. */
  reconnectNow(reason = "now", { force = false, probe = false } = {}) {
    const live = this._live();
    const ws = live || this.ws;
    const action = reconnectAction({
      closed: this.closed,
      readyState: ws ? ws.readyState : null,
      connectAgeMs: Date.now() - (this._connectAt || 0),
      timeoutMs: this._connMs || connectTimeoutMs(this.retry),
      force,
      probe,
    });
    if (action === "probe") return this._probe(reason);
    if (action !== "connect") return;
    clearTimeout(this._timer);
    this.retry = 0;
    this.onStatus("reconnect", { reason, readyState: ws ? ws.readyState : null });
    this._connect();
  }

  /** Back in the foreground (visible, pageshow, the shell's appActive, a timer gap): the
   * socket may be dead with no event, or stuck connecting. Reconnect at once unless it is
   * open (then probe it: no message in 3 s opens a replacement beside it); at 5 s replace an
   * attempt only if it is past its own timeout; at 30 s report "dead" so the page reloads. */
  foreground(reason = "foreground") {
    if (this.closed) return;
    const now = Date.now();
    if (now - this._fgAt < FG_DEBOUNCE_MS) return;
    this._fgAt = now;
    this._fgFast = true;
    this.reconnectNow(reason, { force: true, probe: true });
    clearTimeout(this._wd1);
    clearTimeout(this._wd2);
    const check = () => {
      if (this.closed) return;
      const step = watchdogStep(Date.now() - now, this.isOpen);
      if (step === "reconnect") this.reconnectNow("watchdog");
      else if (step === "reload") this.onStatus("dead", { reason: "watchdog", ms: Date.now() - now, link: this.linkState() });
    };
    this._wd1 = setTimeout(check, FG_RETRY_MS);
    this._wd2 = setTimeout(check, FG_RELOAD_MS);
  }

  _scheduleReconnect() {
    if (this.closed) return;
    clearTimeout(this._timer);
    const delay = backoffMs(this.retry++); // quick return after a bridge restart
    this._timer = setTimeout(() => this._connect(), delay);
  }

  notifySend() {}

  close() {
    this.closed = true;
    clearTimeout(this._timer);
    clearTimeout(this._connTimer);
    clearTimeout(this._wd1);
    clearTimeout(this._wd2);
    clearInterval(this._hb);
    this._dropSpare();
    try {
      this.ws?.close();
    } catch {}
  }
}
