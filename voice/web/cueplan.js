// cueplan.js: whether the listening and thinking loops play on this route, and how loud
// (2026-11-30). Pure, node tested (tests/cueplan.test.mjs). The phone's twin is CueLoud in
// ios/native/App/App/SpeakerGatePure.swift (same ports, same table, same numbers).
//
// The owner, by voice while driving (2026-11-30): [the owner's words, omitted]
//
//
// 
//
// Routes (the shell's audioRoute outputs, the speaker gate's port names, routewatch.js):
//   headset  a personal headset, the microphone does not hear what it plays: Headphones (wired),
//            BluetoothA2DPOutput, BluetoothHFP, BluetoothLE (AirPods and other Bluetooth
//            headsets), USBAudio. Any of these among the outputs wins.
//   open     a loudspeaker the microphone hears: Speaker and Receiver (the phone itself),
//            CarAudio (CarPlay: the car's speakers and the car's microphone), AirPlay and LineOut
//            (a room speaker). The speaker gate counts CarAudio, AirPlay and LineOut as
//            "headset" because they are not the phone's speaker (nothing to hold); here they are
//            open air, so the listening sound would be recorded.
//   unknown  no route known (a browser, the Mac, a shell that has not reported one): as before.
// Not knowable by type: a car joined by plain Bluetooth (not CarPlay) reports BluetoothHFP like
// a headset, so it counts as one.
//
// The table (loop x route x driving -> play, gain in dB on the samples):
//   listening  headset          play, 0          (driving: +listeningDb)
//   listening  open             silent           (driving or not)
//   listening  unknown          play, 0          (driving: 0; the route is not known to be a headset)
//   thinking   headset          play, 0          (driving: +thinkingDb)
//   thinking   open             play, +thinkingDb
//   thinking   unknown          play, 0          (driving: +thinkingDb)
// Both "open" and "driving" give +thinkingDb once, not twice. The gain is a plain factor on the
// same samples (pitch and character stay), applied before the system volume (which still
// rules), and the loop's peak never passes LOUD_PEAK_MAX_DB. Every other cue (the start bloop
// listen_start, listen_stop, sending, cancel, the fail thud, ...) is untouched.

import { portType } from "./routewatch.js";

export const PERSONAL_PORTS = new Set(["Headphones", "BluetoothA2DPOutput", "BluetoothHFP", "BluetoothLE", "USBAudio"]);
export const OPEN_PORTS = new Set(["Speaker", "Receiver", "CarAudio", "AirPlay", "LineOut"]);

/** The louder cases, in dB (about +6 dB: the pads peak at -44 and -45 dBFS at the default cue
 *  level, so there is far more clean headroom than this). Hidden settings tune the two loops
 *  (cueLouderThinkingDb, cueLouderListeningDb, 0 to LOUDER_MAX_DB; not in the UI). The limit is
 *  30 dB (2026-12-01, owner in the car on AirPods: [the owner's words, omitted]): the pads sit
 *  about 35 dB under the spoken reply on average, and LOUD_PEAK_MAX_DB still caps every peak. */
export const LOUDER = {
  thinkingSpeakerDb: 6, // thinking on an open route (the phone's speaker, CarPlay, AirPlay)
  thinkingDrivingDb: 6, // thinking in driving mode on any route
  listeningDrivingDb: 6, // listening in driving mode on a headset
};
export const LOUDER_MAX_DB = 30;
/** No louder loop peaks above this (the same ceiling as the pad handed to the shell). */
export const LOUD_PEAK_MAX_DB = -12;

/** A tunable in dB as used: a number from 0 to LOUDER_MAX_DB, else the fallback. */
export function clampLouderDb(v, fallback) {
  if (v === null || v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(LOUDER_MAX_DB, Math.max(0, n)) : fallback;
}

/** "headset" | "open" | "unknown" for a shell audioRoute ({outputs: [port]}) or null. */
export function cueRoute(info) {
  const outs = (Array.isArray(info?.outputs) ? info.outputs : []).map(portType);
  if (outs.some((o) => PERSONAL_PORTS.has(o))) return "headset";
  if (outs.some((o) => OPEN_PORTS.has(o))) return "open";
  return "unknown";
}

/** {play, gainDb} for one loop. loop: "listening" | "thinking"; route: cueRoute's answer;
 *  thinkingDb / listeningDb: the tunables (LOUDER's by default). */
export function cuePlan(loop, { route = "unknown", driving = false, thinkingDb = null, listeningDb = null } = {}) {
  if (loop === "listening") {
    if (route === "open") return { play: false, gainDb: 0 };
    const db = clampLouderDb(listeningDb, LOUDER.listeningDrivingDb);
    return { play: true, gainDb: driving && route === "headset" ? db : 0 };
  }
  if (loop === "thinking") {
    const db = route === "open" ? clampLouderDb(thinkingDb, LOUDER.thinkingSpeakerDb) : clampLouderDb(thinkingDb, LOUDER.thinkingDrivingDb);
    return { play: true, gainDb: route === "open" || driving ? db : 0 };
  }
  return { play: true, gainDb: 0 };
}

/** The factor on the samples for gainDb, never lifting a peak of `peak` (linear) past
 *  LOUD_PEAK_MAX_DB, never below 1. */
export function louderFactor(gainDb, peak) {
  const want = Math.pow(10, Math.max(0, Number(gainDb) || 0) / 20);
  if (!(peak > 0)) return 1;
  return Math.max(1, Math.min(want, Math.pow(10, LOUD_PEAK_MAX_DB / 20) / peak));
}
