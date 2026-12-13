// talkback.js: talk-back muted means silent, every path (the owner, 2026-11-17: [the owner's words, omitted]
//
// ).
//
// Before, mute only held back replies that spoke by themselves. Everything marked `force`
// still spoke: a tap on a reply's text, a long press on it (read from here), its play
// button, "repeat that", and Play from AirPods or the lock screen (a headset that reconnects
// sends Play, which read 21 unheard sentences aloud on 2026-11-17 at 12:59 PM, muted). The
// phone's own lock screen replies (Push to Talk pushes from the bridge) never knew about it.
//
// Now: muted, nothing is said on this device except a sound test he taps in Settings (a voice
// preview, the name check after saving nicknames). The page tells the bridge (POST
// /api/ptt/talkback, paired devices only) so a locked phone gets no spoken reply pushed
// either, and the shell (Action button settings, talkBack) so its own background speakers
// stay quiet too.

import { deviceToken } from "./locktalk.js";

/** Does mute stop this line? Only a Settings sound test (preview, nameCheck) gets through. */
export function mutedBlocks(muted, meta = {}) {
  return Boolean(muted) && !meta?.preview && !meta?.nameCheck;
}

/** Tell the bridge this phone's talk-back state (best effort; no pairing token: nothing). */
export async function reportTalkBack(muted, { token = deviceToken(), fetchImpl = globalThis.fetch } = {}) {
  if (!token || typeof fetchImpl !== "function") return false;
  try {
    const r = await fetchImpl("api/ptt/talkback", {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Device ${token}` },
      body: JSON.stringify({ muted: Boolean(muted) }),
      cache: "no-store",
    });
    return r.ok;
  } catch {
    return false;
  }
}
