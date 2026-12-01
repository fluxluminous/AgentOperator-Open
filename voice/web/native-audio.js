// native-audio.js: audio events from the iPhone shell (voice/ios), for app.js to wire in.
//
// When another app takes the audio (Maps prompt, phone call, Siri) the shell sends
//   {type: "audioInterrupted", reason}   mic and talk-back should pause
//   {type: "audioResumed", reason}       the other app is done: mic back on, continue speaking
//   {type: "audioRouteLost", previous}   headphones unplugged: playback holds until a tap
// The shell already holds and resumes on its own (pauses the playing <audio>, makes new
// play() calls wait, mutes mic tracks, suspends Web Audio), so this hook is only for the
// app's own state: status text, pausing the VAD cleanly, a transcript line.
//
// Wiring (one import and one call in app.js):
//   import { onNativeAudio } from "./native-audio.js";
//   onNativeAudio((ev) => { if (ev.type === "audioInterrupted") ...; if (ev.type === "audioResumed") ...; });
// To take over completely, set window.fvNative.handlesAudioInterruptions = true.
// Outside the shell (browser, desktop) nothing is ever sent.

export const inNativeShell = () => Boolean(window.fvNative);

export function onNativeAudio(handler) {
  const listener = (e) => {
    const ev = e.detail || {};
    if (ev.type === "audioInterrupted" || ev.type === "audioResumed" || ev.type === "audioRouteLost") handler(ev);
  };
  window.addEventListener("fvnative", listener);
  return () => window.removeEventListener("fvnative", listener);
}
