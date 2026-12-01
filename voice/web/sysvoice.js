// The system voice: the one voice the app itself speaks in ("Send it, or cancel?",
// command confirmations, a failed send; a send in progress is never spoken),
// so app lines never sound like an agent. Agent replies keep their own voices, and so do the
// "From earlier:" / "To your latest:" prefaces (said as part of the reply: unheard.js prefacePlan).
// Chosen in Settings > System voice; saved on the bridge (voice defaults, so every device
// gets it) and cached on this device (works with a bridge that does not know it yet).

export const SYSTEM_VOICE_DEFAULT = "bm_fable";

/** The voice id to use: the bridge's choice, else this device's, else the default. A saved
 *  choice that is no longer in the voice list (a deleted blend) falls back to the default. */
export function resolveSystemVoice({ bridge = null, local = null, ids = [] } = {}) {
  const want = bridge || local || SYSTEM_VOICE_DEFAULT;
  if (ids.length && !ids.includes(want)) return ids.includes(SYSTEM_VOICE_DEFAULT) ? SYSTEM_VOICE_DEFAULT : want;
  return want;
}

/** Voice and speed for one queued line: system lines (meta.sysVoice) use the system voice
 *  at normal speed, everything else the session's own. */
export function voiceForLine(meta, sessionVoice, systemVoiceId) {
  return meta?.sysVoice ? { voice: systemVoiceId || SYSTEM_VOICE_DEFAULT, speed: 1 } : sessionVoice;
}
