# Agent Operator web client

Static page served by the bridge at `http://127.0.0.1:8010/`.
Vanilla JS ES modules, no build step. All URLs are relative, so it also works behind
`tailscale serve` under HTTPS (the mic needs a secure context; localhost counts).

## Files
- `index.html`, `styles.css`: layout (roster drawer on phone width, big mic button).
- `app.js`: wiring: roster, active session, turn loop, barge-in, voice picker, status bar.
- `api.js`: REST client for the bridge plus `BridgeStream` (WS with auto-reconnect).
- `audio.js`: 16 kHz mono WAV encoder, linear resampler, `SpeechQueue` (ordered TTS playback, prefetch 2, flush).
- `vad.js`: `HandsFreeVAD` (Silero v5 via vad-web) and `PushToTalkRecorder` (raw capture, resampled to 16 kHz).
- `commands.js`: "switch to X" / "talk to X" parsing, fuzzy session matching, echo filter.
- `dev/`: development only, never loaded in production (see below).
- `tests/wav.test.mjs`, `tests/commands.test.mjs`: run each with node.

## Vendored libraries (offline, no CDN at runtime)
| File | Package | Source |
|---|---|---|
| `vendor/vad/bundle.min.js`, `bundle.min.js.LICENSE.txt`, `vad.worklet.bundle.min.js`, `silero_vad_v5.onnx` | `@ricky0123/vad-web@0.0.31` (ISC, published 2026-09-12) | `npm pack @ricky0123/vad-web@0.0.31`, files from `dist/` |
| `vendor/ort/ort.wasm.min.js`, `ort-wasm-simd-threaded.mjs`, `ort-wasm-simd-threaded.wasm` | `onnxruntime-web@1.22.0` (MIT) | `https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/<file>` |
| `vendor/qrcode/qrcode.mjs`, `LICENSE-qrcode.txt`, `LICENSE-dijkstrajs.txt` | `qrcode@1.5.4` `lib/core` and `dijkstrajs@1.0.3` (both MIT) | `node dev/make-qrcode-bundle.mjs <node_modules/qrcode> <node_modules/dijkstrajs>`; output checked module for module against the package (12 texts and levels identical) |

onnxruntime-web 1.22.0 is the version compiled into vad-web 0.0.31's `bundle.min.js`, so the
wasm must match it. `ort.wasm.min.js` only provides the global `ort` the UMD bundle expects.
Upgrading: bump both together and check the version string inside `bundle.min.js`.

SHA-256:
```
4b3f72db78dc5f65c0ba9047a9033581e15fe57810a3ac5742aca274d1702e1f  vendor/vad/bundle.min.js
8a48fdc7429948a2fde3d29a84bb1a64c1f67b4ba578ccaa7548b7f989f06a74  vendor/vad/vad.worklet.bundle.min.js
2623a2953f6ff3d2c1e61740c6cdb7168133479b267dfef114a4a3cc5bdd788f  vendor/vad/silero_vad_v5.onnx
65e09376df69107e881b5c34d2d37aed333a366b6d941073ec518168e269b87d  vendor/ort/ort.wasm.min.js
30dd851d9c00622940500f71ddd2ff8820c5cb65270816080175b958705385a8  vendor/ort/ort-wasm-simd-threaded.mjs
71aef04959c5c1b6de461b6538e2058e306610034a85aad2742d0c7fd4533fe4  vendor/ort/ort-wasm-simd-threaded.wasm
```

## Using it
- Pick a session (greyed ones are open in a terminal). "New scratch session" creates one under `~/code/AgentOperator/voice/scratch/<name>`.
- One mic button, tap or hold (a press under 250 ms is a tap). Label shows Off / Listening / Holding.
  - Tap while Off: hands-free listening; a pause of about 0.7 s ends and sends the utterance. Tap again to stop.
  - Hold while Off (button, touch, or Space on desktop): records the whole hold, pauses never send, sends on release, back to Off (mic released).
  - Hold while Listening: auto-send is suspended for the hold (the VAD's own frames are recorded, no second mic stream), sends on release, then hands-free carries on.
  - Recording starts at press time, so the first word is kept while tap vs hold is decided. Holding over a reply cuts it (barge-in).
- Say "Hey Command, switch to DesignBot" or "Hey Command, talk to voice test" to change target. The command is not sent to any session; without "Hey Command" the words are an ordinary message (docs/VOICE-COMMANDS.md).
- Barge-in (on by default): speaking while it talks stops playback and drops the rest of that reply. "Interrupt session on speak" also stops the session's turn. On speakers without headphones the mic can hear the reply; an echo filter drops transcripts that match recent speech, but headphones work best (or turn barge-in off).
- Voice and speed: in the session menu (the "..." beside the session name): voice, speed, preview, other languages, blends. The quick Speed beside the status is the same value. Saved on the bridge per session and per project dir. Voice commands: "speak faster", "speak slower", "normal speed", "use voice Nova", "change voice to George" (confirmed in the new voice, not sent to the session).
- Hands-free sends after 2.5 s of silence (panel "Send after", 1 to 5 s; "wait longer", "wait less", "set pause to 3 seconds"); the button shows a countdown during a pause.
- A quick tap on the text is play and pause (`web/taptoggle.js`): while a reply speaks, a tap anywhere on the transcript pauses it; while paused, a tap on that reply resumes mid-sentence and a tap on another reply plays that one from the tapped word; with nothing playing, a tap on a reply plays it from there. Drags, scrolls, long-presses (selection, read from here), double taps, links, buttons and images are not taps. The bubble's play button and the transport bar do the same things.
- Mute button next to the mic: hold it 1 s to mute (a red bar fills it), hold 1 s again to unmute (`web/mutehold.js`); a short tap only highlights the hint. The phone pulses from the touch until the release or the full hold, then gives one strong tap at the change (iPhone app: the Haptics plugin; a browser: `navigator.vibrate`). Muted silences the voice and keeps replies text-only ("mute" / "unmute" by voice act at once); a reply speaking at mute is paused where it is, stays paused at unmute, and Play goes on from there (`web/mutemic.js` muteAction).
- Wait sounds: tick on send, chime when a relay session got the text, quiet pad while waiting (panel "Wait sound"). Regenerate with `python3 web/dev/make_sounds.py`.
- The text box sends typed messages through the same path (switch commands work there too).

## Development without the bridge
```
python3 web/dev/mock_server.py          # serves web/ and fakes /api/* on 127.0.0.1:8020
open "http://127.0.0.1:8020/?mock=1"     # ?mock=1 swaps the WS stream for dev/mock_stream.js
node web/tests/wav.test.mjs
```
The mock TTS returns short beeps whose length tracks the sentence, and mock STT cycles through
fixed phrases (including "Switch to DesignBot.").

## Phone access later (not set up here)
`tailscale serve --bg --https=8444 http://127.0.0.1:8010` then open
`https://studiomac.your-tailnet.ts.net:8444/`. Do not use Tailscale Funnel; pick a free port.
