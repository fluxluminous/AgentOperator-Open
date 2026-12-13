// reconnect.js: pure decisions for the bridge WebSocket (BridgeStream in api.js).
//
// 2026-11-09 14:27: back from another app, the phone's socket closed 1006, the scheduled
// reconnect made a new WebSocket that sat in CONNECTING forever (no open, no close, no
// error), and every later "reconnect now" was skipped because a socket was "connecting".
// So: a connect attempt has a timeout, a return to the foreground replaces any socket that
// is not open, probes an open one with a ping, and a watchdog looks again later.
//
// 2026-11-19 (reconnect-causes-2026-11-19.md): through a Tailscale relay the path stalls for
// seconds at a time. A socket with no pong in 3 s was dropped and a new one connected through
// the same stall, timing out at 5 to 10 s (30 connect timeouts in 3 hours) and turning blips
// into long outages. Now: an open socket is dead only when a ping stays unanswered for
// PONG_LIMIT_MS (two more pings go out meanwhile); even then it is kept open beside its
// replacement and whichever answers first stays (make before break); a connect attempt gets
// 12 to 15 s; the foreground watchdog no longer replaces a young attempt.

export const CONNECT_TIMEOUT_MS = 12000; // a connect attempt with no open or close by then is dead
export const PING_EVERY_MS = 5000; // a ping on an open socket this often
export const PONG_LIMIT_MS = 10000; // a ping unanswered this long: the socket is dead (two missed pings)
export const HEARTBEAT_TICK_MS = 1000; // how often the heartbeat looks
export const FG_PONG_MS = 3000; // after a foreground ping: no message by then, open a replacement beside it
export const FG_RETRY_MS = 5000; // foreground watchdog: still not open, reconnect unless an attempt is young
export const FG_RELOAD_MS = 30000; // foreground watchdog: still not open, reload the page
export const FG_DEBOUNCE_MS = 1000; // visible, pageshow and the shell's appActive arrive together

// 2026-12-06 (A10; the owner, Dec 6: [the owner's words, omitted]
// ): the first retry after a close goes in 100 ms
// (was 400), doubling, and our own wait never passes 1 s (was 3 s). Tries after a close, in s
// from the drop: before 0.4, 1.0, 2.1, 3.7, 6.3, 9.3, 12.3 ...; now 0.1, 0.3, 0.7, 1.5, 2.5,
// 3.5 ... So a drop of under a second is back by about 1 s (was up to 2.1 s), and once the
// Mac answers again we wait at most 1 s for our next try (was up to 3 s). A closed socket
// costs the bridge nothing, so the faster tries are cheap; a hung attempt is still bounded by
// its connect timeout (12 to 15 s, unchanged: shorter ones failed on relayed paths, 2026-11-19).
export const RETRY_FIRST_MS = 100;
export const RETRY_CAP_MS = 1000;
export const LINK_DOWN_POLL_MS = 1000; // while requests to the Mac fail, a health look this often (was 3 s)

/** Delay before the next automatic reconnect after a close (quick after a bridge restart). */
export function backoffMs(retry) {
  return Math.min(RETRY_CAP_MS, RETRY_FIRST_MS * 2 ** retry);
}

/** How long one connect attempt may stay in CONNECTING (longer after repeated failures,
 * so a slow relayed link still gets through). */
export function connectTimeoutMs(retry) {
  return Math.min(15000, CONNECT_TIMEOUT_MS + retry * 1000);
}

/**
 * What a "reconnect now" should do with the current socket.
 *   closed: the stream was closed on purpose (session switch)
 *   readyState: the socket's readyState, or null when there is none
 *   connectAgeMs: how long the current socket has been connecting
 *   force: replace any socket that is not open (a return to the foreground, the watchdog)
 *   probe: ping an open socket to prove it is alive (a return to the foreground)
 * Returns "none" | "wait" | "probe" | "connect".
 */
export function reconnectAction({ closed = false, readyState = null, connectAgeMs = 0, force = false, probe = false, timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
  if (closed) return "none";
  if (readyState === 1) return probe ? "probe" : "none";
  if (readyState === 0) return force || connectAgeMs >= timeoutMs ? "connect" : "wait";
  return "connect"; // closing, closed or no socket at all
}

/** The foreground watchdog, elapsedMs after the return. "done" | "wait" | "reconnect" | "reload".
 * "reconnect" replaces only a dead or overdue attempt (reconnectAction without force). */
export function watchdogStep(elapsedMs, isOpen) {
  if (isOpen) return "done";
  if (elapsedMs >= FG_RELOAD_MS) return "reload";
  if (elapsedMs >= FG_RETRY_MS) return "reconnect";
  return "wait";
}

/** A foreground ping got no message back in time: the link is in doubt even if it looks open. */
export function pongMissing({ sentAt, lastMessageAt, now, pongSeen }) {
  return Boolean(pongSeen) && now - sentAt >= FG_PONG_MS && lastMessageAt < sentAt;
}

/** The oldest unanswered ping went out at pingOutAt (0: none out): past PONG_LIMIT_MS the
 * socket is dead. Only for a bridge that answers pings. */
export function pongOverdue({ pingOutAt, now, pongSeen }) {
  return Boolean(pongSeen) && pingOutAt > 0 && now - pingOutAt >= PONG_LIMIT_MS;
}

/** "open" | "connecting" | "closed" for the native shell's foreground probe. */
export function linkState(readyState, isOpen) {
  if (isOpen && readyState === 1) return "open";
  if (readyState === 0 || readyState === 1) return "connecting";
  return "closed";
}

// ---- the link banner (2026-11-18) ----
// On a lossy phone network (about 100 ms, 10 to 30% packet loss on the tailnet path to
// redmac) one health poll often misses its 2 s timeout and the next one, 3 s later,
// works: 50 of 74 "Can't reach the Mac" banners in two days lasted about 3 s, only 1 was
// a deploy. So: say nothing for a few seconds while the app retries by itself, then say it
// is reconnecting, and only a long drop says the Mac cannot be reached. A restart the
// bridge announced (a deploy) says "Updating" at once, even if requests fail meanwhile.
export const LINK_QUIET_MS = 8000; // a drop shorter than this shows nothing
export const LINK_LONG_MS = 30000; // from here on: "Can't reach the Mac"
export const LINK_UPDATING_MS = 60000; // an announced restart says "Updating" this long

/**
 * The banner under the header for the link to the Mac.
 *   since: when the link went down (the stream closed or requests began to fail), or 0 if up
 *   restartingAt: when the bridge announced a restart, or 0
 * Returns { text, recheckMs }: text "" shows nothing; recheckMs > 0 asks to look again then.
 */
export function linkBanner({ since = 0, restartingAt = 0, now = Date.now() } = {}) {
  if (!since) return { text: "", recheckMs: 0 };
  if (restartingAt && now - restartingAt < LINK_UPDATING_MS) {
    return { text: "Updating. Back in a moment", recheckMs: LINK_UPDATING_MS - (now - restartingAt) + 50 };
  }
  const down = now - since;
  if (down < LINK_QUIET_MS) return { text: "", recheckMs: LINK_QUIET_MS - down + 50 };
  if (down < LINK_LONG_MS) return { text: "Reconnecting to the Mac", recheckMs: LINK_LONG_MS - down + 50 };
  return { text: "Can't reach the Mac. Retrying", recheckMs: 0 };
}
