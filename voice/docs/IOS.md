# Agent Operator on iPhone

One codebase: the iPhone app is a Capacitor shell (WKWebView) around the same web
client the bridge serves from `web/`. The shell loads the page from your Mac, through the phone
link (no address needed) or from a fixed HTTPS bridge address if `bridge_url` in
`voice/config/site.json` names one (for example a Tailscale name such as
`https://yourmac.your-tailnet.ts.net:8444`), so the web UX (mic button, hands-free, voice panel,
receipts, wait sounds) is exactly the web one.

## Build it yourself (first time)

Needs: Xcode (opened once), a paid Apple Developer Program membership signed in to Xcode
(Push to Talk and Apple push cannot be signed by a free personal team), Node.js with npm and
CocoaPods (`brew install node cocoapods`). No GitHub account: the one git pod (FluidAudio) is
fetched over SSH when there is a GitHub key, otherwise anonymously over https.

1. `cp voice/config/site.example.json voice/config/site.json`, then under `ios` set `team_id`
   (your 10-character team id), `bundle_id` (one you own) and `device` (the iPhone's name).
   Keep `"bridge_url": ""`: the app then starts at "Connect to your Mac" and reaches the Mac
   over the phone link. An address there is only for a bridge with a real HTTPS certificate.
2. Plug the iPhone in once, trust the Mac and turn on Developer Mode on the phone.
3. `voice/ios/scripts/ship.sh --local` builds (`npm ci`, `npx cap sync ios`, `pod install`,
   `xcodebuild`) and installs with devicectl. Automatic signing registers the bundle id and its
   extensions (`<bundle_id>.live`, `<bundle_id>.watchkitapp`).
4. On the Mac, choose "Connect an iPhone" on the dashboard and scan the code with the app.

Plain `ship.sh` (over the air, below) needs a bridge address with a real certificate and the
phone registered for ad hoc builds: for later updates, not the first install.

## Updating

| What changed | What to run | Reaches the phone |
|---|---|---|
| `web/` or `bridge/` | `scripts/deploy.sh` (as today) | next app load; an open app reloads into the new `/v/<hash>/` version by itself |
| anything under `ios/` (native code, plugins, `capacitor.config.json`, Info.plist) | `ios/scripts/ship.sh ["notes"]` | over the air: the app offers "Install app update"; or directly if the phone is on the bridge Mac's wifi or cable |

There is no separate OTA bundle: the bridge already serves the current web
client, with the versioned `/v/<hash>/` path and the reload-on-new-version hook, so every
web deploy is over the air. (Bundling the files in the app with a Capgo update feed would also
work, but Agent Operator cannot work without the bridge anyway, so loading from it is the same
pattern with one fewer moving part. See "Bundled mode" below if that ever changes.)

## Scripts (no Xcode window, ever)

- `ios/scripts/ship.sh ["notes"]`: publish over the air (below), then also install
  directly with devicectl if the phone happens to be reachable. For updates once the app is installed (it needs a bridge address with a real certificate); the first install is `--local`.
  `ship.sh --local [--launch]` is the old build plus devicectl install with retries.
- `ios/scripts/publish-ota.sh ["notes"]`: archive, export a signed .ipa and publish it to
  `voice/ios/ota/`, which the bridge serves at `<bridge URL>/native/` (see "Over-the-air
  native updates").
- `ios/scripts/build.sh`: `npx cap sync ios`, then `xcodebuild` Release for
  `generic/platform=iOS`, automatic signing, your team id, `-allowProvisioningUpdates`.
  `--sim` builds Debug for the simulator.
- `ios/scripts/install.sh [--launch]`: `xcrun devicectl device install app` to your
  iPhone (`FLEETVOICE_DEVICE=<id or name>` (legacy env name), else the device name set in the
  script, else the first paired iPhone). If the phone is not reachable over wifi it retries every 15 s for 10 minutes
  (`FLEETVOICE_TRIES`) and says to unlock it or plug in USB; a USB cable finishes it.
- `ios/scripts/simtest.sh ["session"] ["message"]`: headless end-to-end check in the
  simulator against the live bridge. It installs the Debug build, injects
  `ios/scripts/simtest.js` (via `SIMCTL_CHILD_FV_SELFTEST_JS`), which selects the
  scratch session (default "blue check"), sends a typed message, waits for the reply and
  the `/api/tts` fetches (muted), and prints `FVSELFTEST` lines plus PASS or FAIL.
  Screenshot in `ios/build/simtest.png`.
- `ios/scripts/patch-native.py`: re-applies the native changes after a fresh
  `npx cap add ios` (idempotent; build.sh runs it). After a fresh `cap add`, also copy
  back the one-line hooks: `AppDelegate.swift` calls `ShellSettings.registerDefaults()`,
  `AudioSessionGuard.shared.start()` and `PhoneWatchLink.shared.activate()`;
  `SceneDelegate.swift` uses `FleetVoiceViewController()` and applies keep-awake in
  `sceneDidBecomeActive`. Both open a page only for the phone's application scene
  (`ScenePage.opensPage`): an external display (an HDMI adapter) gets no delegate and no
  window, so iOS mirrors the phone instead of running a second page (2026-12-16, L-312).
- Apple Watch app (2026-11-10): sources in `ios/watch/`, target `AgentOperatorWatch` added by
  `ios/scripts/add-watch-target.rb` (build.sh runs it after `cap sync`; idempotent). The
  iPhone app embeds it only with `AO_WATCH=1` or site.json `"ios": {"watch": true}`, because
  device signing needs an Apple Watch registered on the team. iPhone side and the lock probe:
  `ios/native/App/App/PhoneWatchLink.swift`. Paired-simulator check:
  `ios/scripts/simtest-watch.sh`. Probe results: `scripts/app-events.sh --since 30m --ev watch,lock-probe`.
- CocoaPods, not SPM: Xcode's SPM download of the Capacitor binary hung on redmac,
  while the pods build from `node_modules` with no network.

## Transcription on the phone (ios/native/App/App/NativeTranscriber.swift, 2026-11-11)

Settings > Transcription (only with this shell): On the Mac (default) / On this phone
(Parakeet) / On this phone (Apple). Page side: `web/phonestt.js`; bridge: `/api/stt` with
`text` + `engine` and no file (proxy.py, wake.py `phone_hey`).

- Plugin `AgentSTT` (`status`, `prepare({engine, download})`, `transcribe({uid, engine, pcm,
  partial, context})`, `unload`, `remove`), events `transcript` and `engine`; the page finds
  it as `window.fvNative.stt`. It never opens the mic: the page passes the same 16 kHz clip
  it would upload (base64 Int16).
- Parakeet: FluidAudio (CocoaPods, `pod 'FluidAudio', :git => ..., :tag => 'v0.18.5'` in
  `native/App/Podfile`), model `FluidInference/parakeet-tdt-0.6b-v2-coreml` from Hugging Face
  (no account), about 460 MB in Application Support/FluidAudio/Models, excluded from backup.
  Downloaded only when he picks it, resumable; loaded lazily; unloaded on a memory warning.
  FluidAudio needs iOS 17: the deployment target is 17.0 (Podfile platform and pbxproj).
- CocoaPods builds FluidAudio without its NeMo text-normalization binary (a SwiftPM-only
  trait), so `pod install` downloads only the source. SwiftPM would fetch that xcframework
  from GitHub releases (it hung on redmac on 2026-11-10).
- Apple: SpeechAnalyzer + DictationTranscriber (iOS 26+), contextual strings = session names
  and his usual words. The system may download its English speech asset once.
- Simulator check: `ios/scripts/simtest-phone-stt.sh <16 kHz mono wav>` (mock bridge, no mic).
- Off switch without an app update: Settings > Transcription > On the Mac (or
  localStorage `fleetvoice.sttMode` = `"mac"`). Debug: `fleetvoice.sttCompare` = `"on"`.

## Speech on the phone (ios/native/App/App/NativeSpeaker.swift, 2026-11-11)

Settings > Voice (iPhone app only, right after Transcription): "On the Mac" (default) or "On
this phone". On the phone, Kokoro-82M runs in Core ML through FluidAudio (the pod already in
the Podfile for Parakeet; `KokoroAneManager`, English frontend): the model the Mac runs, the
same voice ids, and the speed is part of the synthesis as on the bridge (the live speed control
stays a playback rate on the clip). Only text comes from the Mac.

- One playback path. `web/phonetts.js` `phoneOrMac` is called by app.js `ttsCached` for a clip it
  does not have: the phone's `AgentTTS.synthesize({text, voice, speed})` returns a 24 kHz WAV
  (base64), which becomes a Blob exactly like the bridge's mp3. Queue, clip cache, pause, scrub,
  previous and next, highlight, speaking indicator, route hold: unchanged.
- Falls back to the Mac per sentence, said once per reason: the model is not downloaded or not
  loaded, it failed or took over 12 s, the voice is a blend (`my:`, `mix:`; blends are not made
  on the phone) or not an English voice. Never Apple's system voice.
- British voices (`bf_`, `bm_`) are made on the phone with the American pronunciation
  dictionary (FluidAudio's manager has no British one). `fleetvoice.ttsBritish = "mac"` in
  localStorage sends them to the Mac instead.
- Download: about 110 MB from Hugging Face (`FluidInference/kokoro-82m-coreml`), only on his
  choice in Settings, with progress and Retry; about 3 MB per voice on its first use. Stored in
  Application Support/fluidaudio/Models, excluded from backup. Loaded lazily, unloaded on a
  memory warning. "Delete the phone voice" shows in Mac mode.
- Background (`BgVoice.swift`): `NativeSpeaker.backgroundClip` makes the sentence on the phone
  when the setting says so; nil means the bridge as before. The mode lives in UserDefaults
  (`fv.tts.mode`, set by `AgentTTS.configure`) so it is known with the page frozen.
- Crash guard: FluidAudio warns that on iOS 26.4 and later Kokoro can crash inside Core ML
  after long use. A flag is set while a sentence is made; an app start that finds it set puts
  the setting back to the Mac and the page says so once (`tts-local-crashed`). Settings shows
  a caution line on those iOS versions.
- Telemetry (no words): `tts-local {ms, chars, voice, cached, where: phone|mac}` per clip made,
  `tts-first-audio {ms, where}` for the first clip of a run (asked to audible),
  `tts-local-fallback {why}`, `tts-local-failed`, `tts-local-engine {state}`, `tts-mode`; shell:
  `tts-local-load {ms, download, warmMs, memBeforeMB, memAfterMB, diskMB}`, `tts-local-memory`.
- Tests: `ios/scripts/test-phonetts.sh` (pure Swift), `web/tests/phonetts.test.mjs`,
  `web/tests/phonetts.check.mjs` (headless, faked AgentTTS), `ios/scripts/simtest-phone-tts.sh`
  (simulator, real model).

## Native microphone and playback (ios/native/App/App/AgentAudio.swift, 2026-11-09)

WKWebView manages the audio session for the page. WebKit's
`MediaSessionManagerCocoa::updateSessionState()` recomputes a category on every media
change (PlayAndRecord with mode videoChat while getUserMedia is live, Playback while an
`<audio>` is audible or has played audibly, Ambient when nothing is left) and calls
setCategory whenever the live session differs in category, mode, options or route-sharing
policy. Every switch mutes capture, and the shell restoring playAndRecord/voiceChat made
WebKit switch back again (client.log 2026-11-09 02:20 to 03:15: 121 route events, 2 Hz while
hidden). There is no public WKWebViewConfiguration or Capacitor key to stop it (WebKit's
`shouldManageAudioSessionCategory` and `categoryOverride` are internal), so the page no
longer uses WebKit audio in the foreground:

- Capacitor plugin `AgentAudio` (registered in `capacitorDidLoad`; the page sees
  `window.fvNative.capture` and `Capacitor.Plugins.AgentAudio`). One AVAudioEngine: input
  node with voice processing (echo cancellation against our own output), converted to
  16 kHz mono and sent as 512-sample frames (32 ms, one Silero frame), Int16 base64 in
  `frames` events, about 10 events a second (iOS taps deliver ~100 ms). Simulator: 31.5
  frames/s, page receives an event 4.6 ms (median) after native sends it, p95 6.9 ms, no
  drops, so the Capacitor bridge is fast enough (no loopback WebSocket).
- Playback: one player node + AVAudioUnitTimePitch per page player; play, pause, seek, rate
  (pitch kept, 0.5x to 4x), volume, loop; `player` events (started, ended). The page loads
  each clip once (`load`, base64) and plays it by key.
- The session stays as configured at launch (playAndRecord, voiceChat, defaultToSpeaker +
  allowBluetooth + allowBluetoothA2DP). The engine never sets the category. A configuration
  change that stops the engine restarts the same engine (enabling voice processing causes
  one right after the first start), a format change or failure rebuilds it; interruptions
  continue where playback was when they end.
- Background: WebKit suspends a page that is not playing WebKit media, so when the page is
  hidden it hands the playing clip (and the wait pad) to a real `<audio>` at the same
  position and calls `setOwner({native: false})`; the engine stops and the mic is off in the
  background. Visible again: the `<audio>` is paused (never emptied or
  dropped: that would make WebKit switch the category), native takes the session back and
  the clip continues natively. If the page cannot hand off, native yields by itself 3 s
  after the app enters the background.
- Background with a live mic (shells with `fvNative.capture.background`, 2026-11-11): if
  hands-free listening is on, or a clip or message is being said, the page does not hand
  off: it calls `background({keep: true})` (every 3 s while it runs), native keeps capturing
  and playing in the background and when locked, and keeps every frame (5 min backlog). On
  return the page drains `backlog({after: seq})` before live frames, then
  `background({keep: false})`. Once nothing is live, or after 10 min with no word from a
  frozen page, the ordinary hand-off happens. A recording cannot be started from the
  background (only Push to Talk or CallKit can). Off switch: localStorage
  `fleetvoice.bgKeep = "off"`. Check: `ios/scripts/simtest-native-audio.sh --background`.
- While native owns the session the shell restores its category only if something else
  changed it, once, a second later (client.log `native-category-restored`); the old
  restore-on-every-change is used only by a page that never engaged native audio.
- Web side: `web/native-engine.js` (NativeMic, HybridAudio, the hand-off), `web/vad.js`
  (detector and hold recorder on native frames; the bandpass is `Bandpass` in
  `web/noise.js`), `audio.js` and `cues.js` take `createAudio`. Browsers and the Mac app
  are unchanged (getUserMedia and `<audio>`).
- client.log: `native-audio-owner` (native or webkit, on every visibility change),
  `native-capture-start` (why, ms, input format, voice processing), `native-capture-stop`,
  `native-engine-restart` (why, count), `native-capture-interrupted` / `-resumed`,
  `native-capture-failed`, `native-category-restored`, and every 30 s
  `native-capture-stats`: fps (31.25 expected), drops (frames dropped natively because the
  page fell behind), gaps and gapMs (audio iOS did not deliver), lostEvents, latMs and
  latMaxMs (native to page), restarts, categoryRestores, category, mode.
- Kill switch: localStorage `fleetvoice.nativeAudio` = `off` (or `?nativeaudio=0`) goes back
  to getUserMedia and `<audio>` in the app (Safari Web Inspector on the phone).
- Simulator check: `ios/scripts/simtest-native-audio.sh [--no-build]` (mock bridge, no live
  bridge): detector frames, hold recorder, two sentences, pause/position/resume, wait pad,
  the background hand-off and back, and no getUserMedia, AudioContext or foreground
  `<audio>.play()` in the page. The simulator does not reproduce WebKit's session switching
  (it fakes PlayAndRecord), so the drop count must be read from the phone's client.log.

## Lock screen talk button (ios/native/App/App/PushToTalkLink.swift, 2026-11-11)

Apple's Push to Talk, off by default: Settings > "Lock screen talk button (test)" (web/locktalk.js,
shown only when the shell's `Capacitor.Plugins.PushToTalk` says it is supported). On joins one
channel named after the open session; iOS then shows a Talk button on the Lock Screen and in the
Dynamic Island, and wired or CarPlay play/pause buttons start and end a transmission. Each
transmission is recorded to a WAV file in Library/Application Support/ptt; the page takes it and
sends it as a normal message when it runs, else the app sends it itself (api/stt, then send with
message_id = the recording's uid, so it is never typed twice). Needs App.entitlements
(push-to-talk, aps-environment) and the push-to-talk background mode. Tests:
`ios/scripts/test-ptt.sh` (policy, store, WAV), `ios/scripts/simtest-ptt.sh` (simulated channel),
`web/tests/locktalk.test.mjs`. Telemetry: ptt-join, ptt-begin, ptt-audio-active, ptt-end, ptt-sent,
ptt-fail, ptt-reply.

### Replies on a locked phone by Apple push (PTTReplyPush.swift, bridge apns.py + pttpush.py, 2026-11-12)

The app sends the channel's ephemeral push token to the bridge (`POST api/ptt/token`, with the
pairing token the page hands over through `PushToTalk.setAuth`). After a native Lock Screen send it
asks for a push (`POST api/ptt/await`); when that reply is ready and the phone is still away the
bridge sends one APNs `pushtotalk` push (topic `<bundle id>.voip-ptt`, priority 10, expiry 0, no
words in it). iOS wakes the app with the agent as speaker; the app fetches the sentences
(`GET api/ptt/reply/<turn>`), plays them through the channel's session via api/tts, clears the
speaker and reports them heard. Needs an APNs auth key in this Mac's Keychain (secureShare
`apns-ptt-p8` and `apns-ptt-key-id`); without it the bridge says "not configured" and the old
25 s watcher runs. Check: `cd voice/bridge && .venv/bin/python -m app.pttpush status`. Tests:
`ios/scripts/test-pttpush.sh`, bridge `tests/test_apns.py`, `tests/test_pttpush.py`. Telemetry:
ptt-push-token, ptt-push-await, ptt-push-in, ptt-push-reply.

## Bluetooth lab (ios/native/App/App/BLELab.swift, BLELabCore.swift, 2026-11-11)

Agents explore BLE buttons and rings through the phone: fleet MCP tools `ble_*` -> bridge
(`voice/bridge/app/ble.py`, `POST /api/ble/cmd` waits for the answer) -> the page's long-poll
(`GET /api/ble/next`, `web/blelab.js`) -> `Capacitor.Plugins.BLELab` -> `BLELabEngine` -> the radio.
The answer goes back by `POST /api/ble/result/{id}`; the native log is uploaded to `POST /api/ble/log`.
Settings > "Bluetooth lab" (iPhone app only) shows status, the allow list, the live log and his own
5 s scan; while an agent drives Bluetooth the header says "<agent> is using this iPhone's Bluetooth" with Stop and a Dismiss (x) that only hides the line until a new session, a new connection or the first write.

Safety, enforced on the bridge and again natively: read-only unless the device is on the allow
list (only his Allow in the on-phone dialog adds it; `config/ble-devices.json` 0600 on the bridge,
UserDefaults `ble_allow` on the phone); medical, lock, car, payment and security-key devices are
listed by a scan but never connected (advertised services, names, and the services found after
connecting); a device that wants pairing stops all work with it; rate limits, per-command timeouts,
10 minute idle end; Stop refuses everything until he turns agents back on.

What iOS does not show us: HID (1812), Generic Access (1800) and Generic Attribute (1801) services
are hidden from apps, so a HID ring's key reports are not readable (only its other services, such as
battery or a vendor service); a peripheral connected to iOS as HID stops advertising, so the scan
also lists `retrieveConnectedPeripherals` for 180A, 180F and 1812; identifiers are per-phone UUIDs,
not MAC addresses; in the background a scan reports only devices advertising a service it asked for,
without duplicates; connections and notifications go on in the background (bluetooth-central), and
iOS relaunches the app for them after it ended the app itself, not after a force quit. iOS starts
pairing on its own when a characteristic needs encryption; we only learn it from the error, so the
system pairing alert may already be on screen when the lab stops.

Tests: `ios/scripts/test-blelab.sh` (the engine against a scripted fake radio, on the Mac),
`ios/scripts/simtest-blelab.sh` (simulator: the fake radio end to end, then the real radio, which
the simulator does not have), `voice/bridge/tests/test_ble.py`, `fleet/tests/test_ble.py`,
`web/tests/blelab.test.mjs`, `web/tests/blelab.check.mjs`.

### His talk button (ButtonLink.swift, ButtonLinkCore.swift, ButtonLinkPure.swift, 2026-11-11)

- One radio: `ButtonLinkEngine` is the lab engine's `peer`; the lab forwards every radio event
  to it. Devices he chose ("Use as my button", then Allow in the phone's own dialog; stored as
  `button_devices`, apart from the agents' write allow list) are the button's: the lab logs them
  but never discovers, pairing-stops or disconnects them (Stop included), and agents get `owned`.
- Connect, discover, subscribe to the profile's characteristic (ButtonProfiles; the SMART is
  FFE0/FFE1, 01 talk, 10/08 channel guessed), decode (ButtonDecoder), 40 ms debounce on release.
  Every disconnect re-arms a pending connect (no time limit, background too); launch connects
  saved buttons; state restoration rediscovers. No background scanning.
- What a button does (ButtonRunner, same rule as buttonmap.js): a talk hold with "Lock screen
  talk button (test)" on is a Push to Talk transmission (`talk(true, source: "ble", quiet:)`,
  background task held), also with the app in front; with it off, the page's hold (app in front
  only). Under 0.35 s: dropped (`discard`). Down first stops speaking (barge-in). Link lost
  mid-press: the transmission ends and keeps the words. Locked, only Stop speaking
  (`NativeAudio.pauseAllPlayers`, the reply experiment) and Cancel (`PushToTalkLink.discard`)
  run natively; Next agent, Repeat and Hands-free need the page and fail with the cue.
- Press counts on a talk button (buttonmap.js talkPressAction, ButtonLinkCore.swift run end):
  n quick presses do what Settings sets, by default pinned agent n - 1. While a reply is
  playing (not paused) at the first press, a double press goes to the next message, whatever it
  is set to (the owner, 2026-11-26); the device setting
  `doublePressNext` (on by default, Settings next to the press counts) turns that off. The page
  decides when it is in front (the mic button's double tap too, same counts); the app decides
  when the page is frozen, from NowPlaying's reply state and setMap's `doublePressNext`.
- Failure cue: two vibrations (plus an error haptic in front) and a `failed` page event when a
  press cannot record (switch off and page frozen, channel not joined, begin or capture failed).
- Learn a button (lab screen, buttonlab.js): subscribes to every notify characteristic but
  battery and standard ones, 3 press/release cycles, ends by itself 0.8 s after the last
  release (30 s cap), saves the device's profile, opens the mapping.
- Telemetry: `button-begin {lagMs}`, `button-live {downToLiveMs, capture}`, `button-end`,
  `button-fail {why}`, `button-connected`, `button-disconnected`, `button-learned`.
- Tests: `ios/scripts/test-buttonlink.sh` (fake Pryme over the real lab engine),
  `ios/scripts/simtest-buttonlink.sh` (simulator: FV_BLE_FAKE=buttons, FV_PTT_SIM=1,
  FV_BUTTON_AUTOALLOW=1).

## VoiceCore: one owner, engines that live as long as the app (AgentAudio.swift, 2026-11-11)

Shells with `fvNative.capture.core` (version 3). The header of AgentAudio.swift has the why.

- Two engines, each built once and kept: the duplex engine (input with voice processing, the
  16 kHz tap, player nodes) and an output-only engine for playback while the mic is off (a
  running voice-processing engine always records, so it would show the orange indicator).
  A capture start opens the gate on a running engine, or starts the same engine again. A
  capture stop with a reply playing moves the reply to the output engine. Playback never
  touches the input side.
- Idle policy (Mic off): `pause` (default; engine paused, configured and prepared),
  `stop` (engine.stop(), same engine started again), `release` (destroyed: the old cold
  start).
- Rebuilds go through one funnel (`coreRebuild`) with a reason, at least 2 s apart, only on
  evidence: media services reset, a start that throws, no input buffers while capturing
  (frame watchdog: 6 s for a first buffer, 2 s after; restart first, then rebuild, then the
  page is told `stalled`), a headset mode change, the page after 10 s without frames.
  Configuration changes, interruptions, category restores and returns start the same engine.
  The backlog and seq survive a rebuild.
- Page switches (localStorage, read at page start, passed with `AgentAudio.configure`, and
  remembered by the shell): `fleetvoice.voiceCore = "off"` (or `?voicecore=0`) runs the old
  engine code; `fleetvoice.micIdle` = pause | stop | release; `fleetvoice.headsetMode` =
  hfp (default, today) | echo (default mode, echo-cancelled built-in mic, headset output
  stays A2DP; iOS 18.2 on 2024+ iPhones) | hq (echo plus bluetoothHighQualityRecording,
  iOS 26, some AirPods, HFP fallback). Without echo-cancelled input, echo and hq fall back to
  hfp (configure answers `headsetActive`).
- Telemetry straight to the bridge (no words): `voicecore-press` (path warm, pause, stop,
  switch, cold; press to first input buffer ms), `voicecore-rebuild` (reason, engine age),
  `voicecore-restart`, `voicecore-stall`, `voicecore-interruption` (began, ended with ms),
  `voicecore-engine-end` (how long an engine lived), `voicecore-config`,
  `voicecore-page-restart`. Page: `native-core`, `native-capture-stalled`.
- Conversation live = call parity (2026-11-11, the owner):
  from a capture start (a press, Hey, hands-free) until Mic off is chosen (page
  `AgentAudio.conversation({live: false})`) or `fleetvoice.liveMinutes` (default 10, `off`)
  pass with no turn (capture start or stop, a reply starting or ending; a reply playing always
  counts; a reply never starts a conversation). While live the duplex engine keeps its
  voice-chat I/O running between turns, gate closed, like a VoIP call: foreground, background
  (the hidden page keeps native audio instead of handing off to WebKit) and locked. The mic
  indicator is on then, as in a call. The phone then holds the AirPods' call link, which a Mac's
  automatic switching does not take (20 refused takeovers logged while the phone held HFP).
  Not live: the idle policy (no indicator). Page state `conversation {live}`, bridge
  `voicecore-conversation`.
- Typing lets go of the mic (2026-11-11, the owner)
  the
  message field focused on a phone stops the page's capture (wake listening and hands-free
  pause) and calls `AgentAudio.typing({on: true})` (shells with `fvNative.capture.typing`):
  the duplex engine stops (no input in the app), the session stays active in the same category,
  a reply moves to the output engine and keeps playing, a reply arriving plays output-only, and
  in a live conversation with a headset the output engine renders silence to keep the link.
  The live clock waits while typing. Blur, Send, a press, a Bluetooth button or a Push to Talk
  transmission end it (`typing {on: false}`; a capture start or PTT ends it in the shell and
  the page is told by state `typing`); what was on comes back (hands-free only if it was on).
  A dictation interruption that never ended is resumed then. Older VoiceCore shells: the page
  stops its capture and ends the conversation instead. Switch `fleetvoice.typingMic` = on
  (default) | nohold (no silent hold) | off. Bridge `voicecore-typing`; page `typing-mic`.
  Simulator: `scripts/simtest-native-audio.sh --typing`. The keyboard's dictation itself can
  only be checked on the phone.
- Headset rules (2026-11-11, after his Macs took the AirPods seconds after the app went idle
  and 17 minutes of replies played on the phone speaker):
  - link hold (`fleetvoice.headsetHold` = minutes, default off | always): when no conversation is live, with a headset
    as the output and the mic off, the output engine renders silence (no mic, no orange dot),
    always in the foreground and this many minutes in the background, so the headset never
    looks idle to a Mac. Limit: a Mac with a live mic (score 501) still outranks a phone that
    only plays; only a live mic (HFP) or the AirPods setting "When Last Connected to This
    iPhone" beats that.
  - route guard (`fleetvoice.routeGuard`, default on): every route change and every return
    compares the outputs; headset to speaker without his asking (any reason, not only "device
    gone") pauses native playback and raises the shell's hold (`audioRouteLost` with previous,
    now and reason). Nothing starts on the speaker for 10 minutes after that (play answers
    `held`) unless a tap released the hold (`routeOK`, the speaker is his choice). The headset
    back within 30 s releases the hold by itself (`audioRouteBack`).
  - `route-change` straight to the bridge on every notification (reason, previous and new
    outputs and inputs with type, name, uid; engine, playing, capture, volume).
  - render heartbeat: `player {type: "rendering", id, frames, port, headset}` every 0.5 s while
    a clip plays; the page counts a clip audible only while frames advance.
  - the core never calls setActive(true) while the session is active (re-activation re-picks
    the route: the 0.5 to 1.5 s speaker blips with an HFP headset).
- Native consumers (on-phone transcription): `NativeAudio.shared.addFrameSink { pcm16, seq, t in }`.
- Push to Talk hook points: `systemActivatedSession`, `systemDeactivatedSession`,
  `systemReleasedSession` (see the MARK in AgentAudio.swift).
- Check: `ios/scripts/simtest-native-audio.sh --voicecore` (SIM=<udid> to pick a simulator).

## Background voice: the shell speaks while the page is away (BgVoice.swift, 2026-11-11)

Cause (his phone, build 2611111351): a page that handed its audio to WebKit on the way to the
background was frozen by iOS for the whole absence (thinking sound, stream, reply all stopped).
Two fixes:

- Page (d5119f1): it adopts the shell's conversation state at load, on return and from every
  `conversation()` answer (a reloaded page used to forget it), and update reloads wait while the
  app is hidden. The shell now also says the state on every `configure` (page attach).
- Shell (BgVoice.swift, BgVoicePure.swift; page side web/bgvoice.js): a page going hidden with a
  turn in flight or a reply playing hands the turn over (`BgVoice.arm`): the session, voice,
  speed and rate, the turn it waits for, what it had queued (the playing clip resumes from its
  VoiceCore buffer and position), the thinking loop as WAV, quiet turns, keys already spoken.
  The shell plays the thinking loop through VoiceCore's player, opens its own
  `/api/sessions/{sid}/stream`, fetches each sentence from `/api/tts` and plays it in order,
  once. The page says nothing while handed over (its loops are muted, its speech held) and
  forwards what its stream gets; back in front `BgVoice.disarm` answers the spoken
  `turn:index` keys, the page marks them spoken and heard and says only the rest.
- Rules: only the awaited turn (never a turn he did not start), confirm-only and muted say
  nothing, a play VoiceCore holds (headset gone) stops everything (nothing on the speaker).
- Keep-alive: real audio. A live conversation's voice-chat I/O holds the app between turns; while
  a turn is awaited the thinking loop renders; after the thinking cap (3 min) a silent loop
  holds it until the turn ends (at most 15 min). A silent loop is the documented way to stay
  running ("audio" background mode keeps an app running while it plays), but App Review treats
  silent audio played only to stay alive as misuse; this is an ad hoc personal build.
- Switches (localStorage): `fleetvoice.bgVoice` = `off` (or `?bgvoice=0`): nothing is handed
  over (the old behavior). `fleetvoice.bgSilentHold` = `off`: no silent loop after the cap.
- Telemetry: page `bg-enter {live, inflight, items, thinking, turnKnown}`, `bg-return {spoken,
  again, held, ms}`; shell `bgvoice-arm`, `bgvoice-thinking {on}`, `bgvoice-keepalive {on}`,
  `bgvoice-stream {connected|dropped|closed}`, `bgvoice-reply {sentences, firstAudioMs, why}`,
  `bgvoice-held`, `bgvoice-disarm`, and `bgvoice-alive {phase, s, armed, live, ...}` every 30 s
  in the background (armed or not): the last one says how long the app stayed alive.
- Tests: `ios/scripts/test-bgvoice.sh` (plan, macOS), `web/tests/bgvoice.test.mjs`,
  `web/tests/bgvoice.check.mjs` (headless, faked shell), `ios/scripts/simtest-native-audio.sh
  --bgvoice` (simulator; the mock bridge has a WebSocket for the shell and `POST /mock/turn`).

## Connect without Tailscale (test) (LinkPure.swift, LinkCore.swift, LinkShell.swift, 2026-11-11)

Off by default: with the switch off nothing below runs. The switch is in the app (Settings,
Connection, which opens the native Connection screen) and in the iOS Settings app. It takes
effect when the app next starts.

```
WKWebView -> http://127.0.0.1:48010 (LinkProxy, in the app)
                |- Tailscale route: TLS to the bridge URL (HTTP/1.1, bytes as they are)
                '- link route: one iroh stream per request -> ao-link on the Mac -> 127.0.0.1:8010
```

- **One page address for both routes.** With the switch on the page always loads from the
  proxy, and the proxy picks the route per connection: Automatic (Tailscale while it answers,
  otherwise the link; a failed Tailscale is re-checked every 20 s in the background), Tailscale
  only, Link only. Changing the route needs no reload. Web storage (settings, drafts, device
  id) and the outbox database are carried over once when the switch flips (`LinkCarry`).
- **The gate.** Any app on the phone can open a 127.0.0.1 port, so the first request on every
  connection must carry the proxy token (an HttpOnly cookie the shell sets for the web view and
  for its own URLSession requests) and `Host: 127.0.0.1:48010`. Anything else gets 403 and
  nothing is sent to the Mac.
- **Pairing.** At the Mac: `ao-link pair` shows a QR code (once, 5 minutes). On the phone:
  Connection, "Scan the code at the Mac" (the camera is asked for only then) or paste the code.
  The phone's key is made on first use and kept in the Keychain (this device only). Paired Macs
  are listed with Remove (forgets the Mac on the phone; `ao-link revoke` removes the phone at
  the Mac).
- **State for the page:** `fvnative` events `{type: "link", state: connecting | direct |
  relayed | refused | down, route, line}` and `Capacitor.Plugins.Link.status()`; `web/link.js`
  shows the line in Settings.
- **App updates** still install from the Tailscale address (`fvNative.otaBase`): iOS itself
  fetches the manifest over https.
- **iroh** comes in as a local pod (`ios/vendor/IrohLib`) around iroh-ffi v1.2.0 (iroh 1.4.1,
  the sidecar's version), downloaded by `scripts/fetch-iroh.sh` with pinned checksums. No
  Swift package resolution at build time.
- **Tests:** `scripts/test-link.sh` (unit checks of LinkPure.swift), `scripts/test-link.sh
  --e2e` (the same Swift code built for macOS, against the real sidecar and a stub bridge),
  `scripts/simtest-link.sh` (the app in the simulator, through the link, against the mock bridge).

## What the native shell adds (ios/native/App/App/FleetVoiceShell.swift)

- Audio session `playAndRecord` + `voiceChat` (speaker by default, Bluetooth HFP and
  A2DP), set at launch and restored whenever WebKit switches the category, so a live
  mic survives TTS playback (the Safari dropout bug). Interruptions and media resets
  re-apply it.
- Microphone permission asked once: iOS asks the system question the first time; the
  WebKit per-site prompt is answered "allow" for the bridge host every time after.
- Background audio (`UIBackgroundModes: audio`): a reply keeps speaking when the screen
  locks, and a live mic keeps listening (see Background with a live mic above).
- Keep screen awake: iOS Settings > Agent Operator > Keep screen awake (on by default).
- Bridge URL override: iOS Settings > Agent Operator > Bridge URL (empty = the tailnet URL).
- Plugins: `@capacitor/haptics`, `@capacitor-community/keep-awake`, `@capacitor/app`.
- `window.fvNative` for the web client: `platform` ("ios"), `shellVersion`,
  `haptic(kind)` with kind `send`, `typed`, `cancel`, `hold`, `swipe`, and
  `keepAwake(on)`. `window.Capacitor.isNativePlatform()` is true inside the app.
- Unreachable bridge: a bundled page (`ios/www/offline.html`) explains Tailscale and
  retries every 10 s.
- Art: `ios/scripts/make_art.swift` draws a voice waveform made of dots in the web
  accent (#5b9dff) on the web background (#0f1115); `patch-native.py` turns it into the
  full iPhone and iPad icon set, the launch screen and `www/nowplaying.png`.
- Lock-screen Now Playing: the page's Media Session metadata wins (web/mediasession.js
  sets per-bot art); if the page sets none the shell fills in "Agent Operator", the session
  name and the app art, and adds the art to page metadata that has no artwork.
- Safari Web Inspector works on the phone (Develop menu on the Mac).
- Images: the web client's "+" attach button and paste work as-is in WKWebView (iOS
  shows camera, photo library and files); the camera and photo usage strings are in
  Info.plist.

## Verified (2026-11-08)

- Simulator (`ios/scripts/simtest.sh`, live bridge): roster loaded (23 sessions,
  relay names), "blue check" selected, typed message answered "Blue. Check." in 3.1 s,
  two `/api/tts` clips fetched (22 KB each) and played, status back to idle;
  `window.Capacitor` and the Haptics plugin present. PASS.
- Device: Release build signed for your team, installed on ZestPhone16 with
  devicectl over wifi. Real mic, barge-in and background playback still need a
  hands-on check on the phone.

## Over-the-air native updates

No cable and no shared wifi needed: the phone only has to reach the bridge over Tailscale.

- `publish-ota.sh` archives a Release build with CFBundleVersion `YYMMDD.HHMM` (the
  publish time; latest.json `build` is the same as one number, YYMMDDHHMM), exports an
  ad hoc signed .ipa (method `release-testing`, Xcode's current name for ad hoc,
  automatic signing) and publishes `AgentOperator-<YYMMDDHHMM>.ipa` (last 3 kept),
  `manifest.xml` (itms-services: bundle id, build, title, .ipa URL, icons) and
  `latest.json` (`build`, `bundle_version`, `version`, `commit`, `notes`, `manifest`, `published`).
- Signing: ad hoc. Xcode's cloud-managed Apple Distribution certificate (ExampleStudio
  LLC) and its managed "iOS Team Ad Hoc Provisioning Profile" list the owner's iPhone (UDID
  `<your-device-udid>`, devicectl id `<devicectl-id>`); no get-task-allow. Lesson from
  2026-11-08: a development-signed export (method `debugging`, wildcard team profile,
  get-task-allow) downloaded completely over itms-services and was then dropped by iOS
  without an error, so development signing is not used for OTA (`AO_OTA_METHOD=debugging`
  still exports it). The first OTA build also had CFBundleVersion 2611082228, larger
  than a 32-bit integer; builds now use the two-part form. The script prints the profile,
  the UDIDs it covers, its expiry and get-task-allow. A new device must be registered
  first (plug it in once and run `ship.sh --local`, which lets Xcode add it).
- The origin is the Tailscale HTTPS URL with its Let's Encrypt certificate, which
  itms-services requires (no self-signed certs, no plain http).
- The bridge mounts `voice/ios/ota/` at `/native/` (`FLEETVOICE_NATIVE_DIR` overrides).
- In the app: the shell exposes `fvNative.shellBuild` and loads
  `voice/web/native-update.js` itself (no app.js change). It reads `/native/latest.json`
  on launch, on every return to the app and every 30 minutes; when the build is newer it
  shows a small "App update ready, Install" banner and an "iPhone app" section in
  Settings with "Install app update". Both open
  `itms-services://?action=download-manifest&url=<bridge>/native/manifest.xml`; iOS
  asks "Install Agent Operator?". The home screen icon then dims with a progress ring
  ("Loading..." then "Installing...") and becomes the new app; the running app closes.
  If iOS refuses, it says "Unable to Install "Agent Operator"" (Settings > General >
  VPN & Device Management shows the profile).
- Builds from before this change have no banner; open the link from `publish-ota.sh`'s
  output on the phone (Safari or a message) once.


### Which build is the phone running?

Clients send a hello (`shellBuild`, `webVersion`, user agent) when the WebSocket opens, and
the bridge records them in `bridge/logs/clients.json`. Run on the bridge Mac:

    voice/scripts/phone-build.sh

It prints one line per client: build, latest OTA build, up to date yes/NO/unknown, web
version, connected or offline, last seen. Same data as `GET /api/admin/clients` (local only).
`unknown` means the client has no native shell (a browser) or has not said hello yet; a shell
older than this feature shows `build=None` until it updates. client.log also has a
`client-info` event on each connect.

## Layout

```
ios/
  package.json, capacitor.config.json   Capacitor 8 (CocoaPods from node_modules; Pods/ is not committed)
  www/                                  offline fallback only
  native/App/App.xcodeproj              generated by `npx cap add ios`, then patched
  native/App/App/FleetVoiceShell.swift  the native additions above
  scripts/                              build.sh, install.sh, ship.sh, publish-ota.sh, simtest.sh, patch-native.py, make_art.swift (icon set, launch screen, Now Playing art)
```

Bundle id `com.example.agentoperator`, display name Agent Operator, iOS 17+ (since 2026-11-11, FluidAudio).

The earlier pure SwiftUI app is kept on the `voice-ios-swiftui-shelved` branch of this repo.

Renamed 2026-11-08 from FleetVoice (`com.example.fleetvoice`). A new bundle id is a
new app to iOS: the old FleetVoice icon stays on the phone until it is deleted by hand, and
the new app asks for the microphone again. `window.fvNative`, `FleetVoiceShell.swift` and
`FleetVoiceViewController` keep their legacy names (see docs/STATUS.md).

## Bundled mode (not used)

To ship `web/` inside the app with Capgo OTA, the web client would
need an API base URL instead of relative `api/...` paths (and an absolute `wss://` URL),
the bridge would need CORS for `capacitor://localhost`, and a POST-able
`/updates/latest.json` plus bundle zips published by `scripts/deploy.sh`.
