// api.js: thin client for the Agent Operator bridge (Contract B). All URLs are relative
// so the page works at any origin or path prefix (localhost, tailscale serve, etc).
import { clientInfo } from "./clientinfo.js";
import { backoffMs, connectTimeoutMs, FG_DEBOUNCE_MS, FG_PONG_MS, FG_RELOAD_MS, FG_RETRY_MS, HEARTBEAT_TICK_MS, linkState, PING_EVERY_MS, pongMissing, pongOverdue, reconnectAction, watchdogStep } from "./reconnect.js";


// A REQUEST THAT HANGS FOREVER (Dec 10, 11:15 AM, bluemac's Mac app on "Starting..." with no
// sessions): boot() waits for its first reads (sessions, voices, pins, settings) and none of them
// had a timeout, so one request on a dead connection held the whole start, and the 15 s and 20 s
// refreshes were only set up after it. Every GET without its own signal now gives up after
// GET_TIMEOUT_MS: the aborted request lets WebKit drop its connection and the caller retries.
export const GET_TIMEOUT_MS = 20000;
/** An AbortSignal that fires after ms (AbortSignal.timeout where the WebView has it). */
export function timeoutSignal(ms) {
  if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) return AbortSignal.timeout(ms);
  if (typeof AbortController === "undefined") return undefined;
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), ms);
  return ctl.signal;
}
// When the bridge last answered an HTTP request of this page (any status: an answer proves the
// connection works). The stall watch (stallwatch.js) reads it.
let answeredAt = 0;
export const lastAnswerAt = () => answeredAt;
export function noteAnswer(at = Date.now()) {
  answeredAt = Math.max(answeredAt, at);
}

// A PAIRED DEVICE NAMES ITSELF ON HIS SENDS (L-203 step 2, Dec 12, 2026): the token pairing gave this
// page (approvals.js keeps it under the same key) goes in the Authorization header of every request
// that records his words (send, feedback, a round's answer, a loop dismissal), so the bridge can
// record the send as from a paired device (bridge sendorigin.py). Nothing is refused without it: an
// unpaired page sends as before and is only logged. Never in a URL or a log.
export const DEVICE_TOKEN_KEY = "agentoperator.deviceToken"; // = approvals.js TOKEN_KEY (pinned by a test)
/** {Authorization} for a paired page, else {}. */
export function pairedAuth(storage = globalThis.localStorage) {
  let t = "";
  try {
    t = (storage && storage.getItem(DEVICE_TOKEN_KEY)) || "";
  } catch {}
  return t ? { Authorization: `Device ${t}` } : {};
}
/** fetch init with pairedAuth() added to its headers (a caller's own Authorization wins). */
export function withPairedAuth(init = {}, storage = globalThis.localStorage) {
  return { ...init, headers: { ...pairedAuth(storage), ...(init.headers || {}) } };
}

async function req(method, path, { json, body, signal, raw = false, headers = null } = {}) {
  const init = { method, signal: signal ?? (method === "GET" ? timeoutSignal(GET_TIMEOUT_MS) : undefined), headers: { ...(headers || {}) } };
  if (json !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(json);
  } else if (body !== undefined) {
    init.body = body;
  }
  const res = await fetch(path, init);
  noteAnswer();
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

// A REQUEST THAT NEVER ANSWERS (Dec 6, 2:22 PM): the page's link to the Mac went dead without an
// error (no request of the page reached the bridge from 2:21:40 to 2:24:19), and the check of his
// words (api/stt) waited with no end: no retry, no "Kept" line, his two messages shown as if sent.
// A final transcription now gives up after these, so the retry (withNetworkRetry) takes over on a
// fresh connection and his bubble says it is kept. Partials and standby checks are unchanged.
export const STT_TEXT_TIMEOUT_MS = 20000; // words from the phone: the bridge only matches wake phrases
export const STT_AUDIO_TIMEOUT_MS = 90000; // audio: the Mac transcribes it (a long clip under load)
// A long hold (2026-12-10: a held button never ends on silence, up to 30 minutes) is a big clip:
// 32 bytes a ms at 16 kHz, 57 MB for 30 minutes, which needs time to go up and to be transcribed
// (about 1 s per 13 s of audio on redmac under load). So a final clip gets one more second per
// second of audio over the 90 s, never a timeout that retries a long message forever.
export function sttAudioTimeoutMs(bytes) {
  const n = Number(bytes);
  return STT_AUDIO_TIMEOUT_MS + (Number.isFinite(n) && n > 0 ? Math.round(n / 32) : 0);
}
const sttTimeout = (ms) => (typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined);
const finalTimeout = (purpose, bytes = 0) => (purpose === "partial" || purpose === "wake" ? undefined : sttTimeout(sttAudioTimeoutMs(bytes)));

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
  /** Mute or unmute a session (mute.js; bridge main.py mute_session, fleet mute.py): {ok, muted, leader, note}. */
  muteSession(id, muted) {
    return req("POST", `api/sessions/${enc(id)}/mute`, { json: { muted: Boolean(muted) }, signal: timeoutSignal(65000) });
  },
  /** Poke agents (poke.js; bridge poke.py): {group, left_out} -> {ok, poked, recent, skipped}. */
  poke(body) {
    return req("POST", "api/poke", { json: body, signal: timeoutSignal(10000) });
  },
  attach(id) {
    // boot() waits for this when it reopens his last session: never forever (Dec 10)
    return req("POST", `api/sessions/${enc(id)}/attach`, { signal: timeoutSignal(GET_TIMEOUT_MS) });
  },
  detach(id) {
    return req("POST", `api/sessions/${enc(id)}/detach`);
  },
  /** utteranceId: one id per recording; the bridge ignores a repeat of the same id.
   *  messageId: one id per message (typed or spoken); the bridge never types an id twice.
   *  A post that hangs gives up after 20 s (the outbox posts it again, same id); signal: the
   *  outbox's own end for this attempt (delivery.js SEND_TIMEOUT_MS, 8 s), used instead.
   *  brief: a "Briefly" message (the bridge adds the one-line note, bridge/app/brief.py).
   *  saidAt: when he said or typed it (ms); a message that arrives late is dated for the session
   *  (bridge/app/latenote.py). An older bridge ignores it.
   *  talkAt: when his talk or typing for it began (ms): the bridge's send cut starts there, so a
   *  reply that came while he was recording is not before his message (bridge pilesum.py sent_cut). */
  send(id, text, utteranceId = null, attachments = [], messageId = null, { brief = false, saidAt = null, talkAt = null, signal = null } = {}) {
    const json = { text };
    if (utteranceId) json.utterance_id = utteranceId;
    if (messageId) json.message_id = messageId;
    if (attachments.length) json.attachments = attachments;
    if (brief) json.brief = true;
    if (Number.isFinite(saidAt) && saidAt > 0) json.said_at = Math.round(saidAt);
    if (Number.isFinite(talkAt) && talkAt > 0) json.talk_at = Math.round(talkAt);
    return req("POST", `api/sessions/${enc(id)}/send`, { json, signal: signal || timeoutSignal(20000), headers: pairedAuth() });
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
  /** The Grok Bot chat for the Grokbot stop (bridge app/grokchat.py): {on, found, name, open, items}. */
  grokChat() {
    return req("GET", "api/grok/chat");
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
  /** A feedback note (feedback.js, bridge feedback.py): his words and what the app showed. */
  feedback(body) {
    return req("POST", "api/feedback", { json: body, headers: pairedAuth() });
  },
  /** {makers}: whether a customer's install offers a copy of a note to the makers (feedback.py). */
  feedbackOptions() {
    return req("GET", "api/feedback/options", { headers: pairedAuth() });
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
  /** The fleet's names list for the phone's transcriber (dictnames.js): {ok, names, count}. */
  dictationNames() {
    return req("GET", "api/dictation-names");
  },
  /** The dictionary screen (dictscreen.js, bridge app/dictionary.py): {ok, entries: [{heard, meant, learned}]}. */
  dictionary() {
    return req("GET", "api/dictionary");
  },
  /** Add to the dictionary: {heard, meant, learned} -> {ok, meant, heard, note?}. */
  dictionaryAdd(body) {
    return req("POST", "api/dictionary", { json: body });
  },
  dictionaryRemove(body) {
    return req("POST", "api/dictionary/remove", { json: body });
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
  setActiveDevice(device_id, name, kind = "") {
    return req("POST", "api/device/active", { json: { device_id, name, ...(kind ? { kind } : {}) } });
  },
  activeDevice() {
    return req("GET", "api/device/active");
  },
  deviceHello(report) {
    return req("POST", "api/device/hello", { json: report });
  },
  activity(client, recording, voice, talk) {
    return req("POST", "api/activity", { json: { client, recording, ...(voice == null ? {} : { voice }), ...(talk == null ? {} : { talk }) } });
  },
  /** His "Update now" while a deploy waits for its quiet gap (deploywait.js): a paired device only. */
  releaseDeploy(client, auth) {
    return req("POST", "api/deploy/release", { json: { client }, headers: auth });
  },
  clientLog(body) {
    // A post that hangs would hold its batch forever (neither sent nor kept): it fails after 15 s,
    // so the batch goes back into the backlog and is sent once the link is back (Dec 10).
    return req("POST", "api/clientlog", { json: body, signal: timeoutSignal(15000) });
  },
  /** A batch of the spoken log (spokenlog.js): {device, version, dropped, recs}. Its own endpoint,
   *  never client.log: the records carry the words said (bridge spokenlog.py). */
  spoken(body) {
    return req("POST", "api/spoken", { json: body });
  },
  receipts(id) {
    return req("GET", `api/sessions/${enc(id)}/receipts`);
  },
  /** Every session's receipts in one request (bridge receipts.py latest; Lightning round's
   *  backlog). etag: the last answer's; unchanged since: {status: 304}. Else {status: 200, etag,
   *  version, sessions: {sid: rows}} (rows as receipts(id)). An error throws (err.status 404: a
   *  bridge without the route). */
  async receiptsLatest(etag = "") {
    const res = await fetch("api/receipts/latest", {
      headers: etag ? { "If-None-Match": etag } : {},
      cache: "no-store", // our own If-None-Match, so a 304 reaches us (not the browser's cache)
      signal: AbortSignal.timeout?.(15000),
    });
    noteAnswer();
    if (res.status === 304) return { status: 304, etag };
    if (!res.ok) {
      const err = new Error(`GET api/receipts/latest failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    const j = await res.json();
    return { status: 200, etag: res.headers.get("etag") || "", version: j?.version || "", sessions: j?.sessions || {}, unheard: j?.unheard || null };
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
    const data = await req("POST", "api/stt", { body: fd, signal: signal ?? finalTimeout(purpose, wav?.size) });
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
    const data = await req("POST", "api/stt", { body: fd, signal: signal ?? finalTimeout(purpose, wav?.size) });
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
    const data = await req("POST", "api/stt", { body: fd, signal: signal ?? sttTimeout(STT_TEXT_TIMEOUT_MS) });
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
  /** Text to speech. Returns an audio Blob. said: the spoken log's id of the line it is for (the
   *  bridge's record of the clip carries it, spokenlog.js), when known. */
  // cause: why the iPhone app asked the Mac (phonetts.js macAskCause), kept in the path.
  async tts(text, voice, speed, signal, said = null, cause = null) {
    const path = (said ? "page" : "page-ahead") + (cause ? `:${cause}` : "");
    const res = await req("POST", "api/tts", { json: { text, voice, speed, path: path.slice(0, 40), ...(said ? { said } : {}) }, signal, raw: true });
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
 * Make before break (2026-11-19): a socket in doubt (a ping unanswered) is not closed. It is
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
    // deliver every event twice (seen 2026-11-09 00:50). The spare only waits, and is dropped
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
    // another app, 2026-11-09 14:27): give up on it and try again.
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
   * stalls for seconds and comes back (2026-11-19). */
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
    const n = this.retry++;
    const delay = backoffMs(n); // quick return after a bridge restart
    this.onStatus("retry", { n: n + 1, ms: delay, downMs: this._closedAt ? Date.now() - this._closedAt : 0 }); // every retry is logged (A10)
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
