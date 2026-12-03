# Agent Operator on the Mac

One codebase: the Mac app is a Tauri 2 shell (WKWebView) around the same web client the
bridge serves from `web/`, like the iPhone app (docs/IOS.md). It loads
`https://studiomac.your-tailnet.ts.net:8444/`, so the web UX is exactly the web one and every
`scripts/deploy.sh` reaches the Mac app on its next load (an open window reloads into the new
`/v/<hash>/` version by itself).

## Why Tauri, not Electron

Tauri 2.12 (wry 0.57) implements WKUIDelegate's
`requestMediaCapturePermissionForOrigin` and grants capture by default, and the shell also sets
an explicit permission handler that allows the microphone. So `getUserMedia` in the bridge page
works with no per-load WebKit prompt; macOS asks its own microphone question once. That was
the only reason to fall back to Electron, and it does not apply. The app is about 6 MB
instead of about 250 MB, and WKWebView is the same engine as the iPhone shell, so the web
client's WebKit paths are exercised on both.

## Updating

| What changed | What to run | Reaches the Macs |
|---|---|---|
| `web/` or `bridge/` | `scripts/deploy.sh` (as today) | next load; an open window reloads into the new version by itself |
| anything under `desktop/` | `desktop/scripts/ship.sh` | after the install (relaunched if it was running) |

Shell updates should be rare. There is no auto-update of the shell itself.

## Scripts

- `desktop/scripts/ship.sh [--launch]`: build once, install on studiomac and workmac. The one to run.
- `desktop/scripts/build.sh`: `npx tauri build --bundles app` (release), then `codesign` with
  hardened runtime and `src-tauri/Entitlements.plist` (audio input, camera, network client).
  Identity: the first "Apple Development" certificate in the keychain (your own),
  else ad hoc; `FLEETVOICE_SIGN_ID` overrides, `-` forces ad hoc. A stable certificate matters:
  macOS ties the microphone grant to the signature, so ad hoc builds may ask again after
  each update. Output: `desktop/build/Agent Operator.app` and `AgentOperator.zip`.
- `desktop/scripts/install-local.sh [--launch]`: install on this Mac.
- `desktop/scripts/install-remote.sh [--launch]`: copy the zip and `install-app.sh` to another Mac
  over ssh and run it there (`FLEETVOICE_HOST=kitchenmac` for another Mac).
- `desktop/scripts/install-app.sh <zip> [--launch]`: runs on the target. Unzips next to the
  destination (`/Applications` if writable, else `~/Applications`), quits a running copy
  (Apple Event, then `pkill` after 5 s), swaps the bundle with two same-volume renames,
  re-registers it with Launch Services and reopens it if it was running.
- `desktop/scripts/selftest.sh [seconds]`: headless-ish check of the built app (see Verified).
- `desktop/scripts/make_icons.swift`: makes `icon.png` (the iOS icon in a macOS rounded square)
  and the menu bar template image from the iOS app icon; then `npx tauri icon` makes the rest.

Needs Rust (rustup) and Node; `build.sh` runs `npm install` in `desktop/` the first time.

## What the shell adds (desktop/src-tauri/src/lib.rs)

- Window: dark title bar, 480 x 860 the first time, size and position remembered
  (tauri-plugin-window-state). Closing the window hides it; quit from the menu bar icon or Cmd+Q.
  Clicking the Dock icon shows it again.
- Microphone: `NSMicrophoneUsageDescription` in `src-tauri/Info.plist`, the audio-input
  entitlement, and capture requests granted in the web view. The page's `getUserMedia` never
  shows a WebKit prompt; macOS asks once per app (System Settings > Privacy & Security >
  Microphone > Agent Operator). WebKit only starts capture for a focused, visible window, which
  is why the hotkey brings the window forward first.
- Occlusion detection is off for the web view (WKWebView `_setWindowOcclusionDetectionEnabled:`),
  so the page stays "visible" behind other windows or with the display asleep and hands-free
  listening and talk-back keep going. A hidden window (closed to the menu bar) is still
  hidden to the page.
- Global hotkey, default Option+Space (`hotkey` in the settings file, Tauri accelerator syntax
  such as `Alt+Space`, `Ctrl+Shift+Space`, `F13`): pressing it shows and focuses the window and
  starts talking; releasing sends. It is the page's own Space hold: the shell dispatches Space
  keydown/keyup to the document, so a quick tap toggles hands-free and Escape cancels, exactly
  like Space. A page that wants it directly can set `window.fvNative.onHotkey = (state) => { ...; return true }`
  (`state` is `"down"` or `"up"`). Carbon hotkey, no Accessibility permission needed.
- Menu bar icon (mic glyph): Show / Hide, Mute talk-back (clicks the page's mute button; the
  checkmark follows the page's state), the hotkey hint, Reload, Show in Dock (saved), Open
  Settings File, Quit.
- Offline: the window starts on a bundled loader (`desktop/www/index.html`) that goes to the
  bridge as soon as `api/health` answers; otherwise it says what is not answering (this Mac's
  Agent Operator service, or another Mac) and retries every
  10 s, with a Try again button. Once the page is up, the web client's own reconnect handles
  bridge restarts; menu bar Reload goes back through the loader.
- `window.fvNative` (same shape as iOS): `platform` ("macos"), `shellVersion`, `hotkey`,
  `haptic(kind)` (no-op on a Mac), `keepAwake(on)` (runs `caffeinate -di` while on), `onHotkey`.
  `window.FV_BRIDGE_URL` is set too. The bridge origin may call only the shell's three commands
  (keep_awake, mute_state, selftest_log), through a capability added at startup for the
  configured URL.

## Renamed (2026-11-08)

This was FleetVoice.app (`com.example.fleetvoice.mac`). It is now "Agent Operator.app"
(executable `AgentOperator`, bundle id `com.example.agentoperator.mac`). `install-app.sh`
quits and removes the old FleetVoice.app and copies its settings folder to the new one the first
time. macOS ties the microphone grant to the bundle id, so each Mac asks once more. The
`window.fvNative` hook and the `FLEETVOICE_*` / `FV_*` environment variables keep their legacy
names. The "Verified" section below describes runs under the old name.

## Settings

`~/Library/Application Support/com.example.agentoperator.mac/config.json`, written with
defaults on first run (menu bar, Open Settings File); quit and reopen after editing:

```json
{ "bridgeUrl": "http://127.0.0.1:8010/", "hotkey": "Alt+Space", "showDock": true,
  "dictation": { "enabled": false, "key": "fn", "autoPunctuate": true, "sttUrl": "" } }
```

`FLEETVOICE_URL=<url>` overrides the bridge URL for one run. The built-in default is the
Agent Operator service on the same Mac, `http://127.0.0.1:8010/`; a build can bake in another
with `AO_BRIDGE_URL=<url> scripts/build.sh` (read at compile time).

## Ready-made app for other Macs

`.github/workflows/ao-mac-release.yml` builds the app on a tag `ao-mac-vX.Y.Z` (Apple silicon,
signed ad hoc, not notarized) and attaches `AgentOperator.zip` and its `.sha256` to a release.
`voice/desktop/install.sh [--open]` downloads the release pinned in `voice/desktop/RELEASE`,
refuses it unless the sha256 matches, and installs `~/Applications/Agent Operator.app`
(replacing an older copy; no password). Because the signature is ad hoc, macOS asks for the
microphone again after each app update; web client updates need no new app.

## Installing on the other Macs

`desktop/scripts/ship.sh [--launch] [--no-build] [host ...]` builds once and installs on each
host: the arguments, else this Mac plus `mac.install_hosts` in `voice/config/site.json`
(for example studiomac, workmac, travelmac, kitchenmac). A host that does not answer ssh after 3 tries
(10 s each) gets a `SKIP` line and the rest go on; a summary ends the run. Only system tools are
used on the target (no Homebrew needed). `--no-build` reuses `desktop/build/AgentOperator.zip`.

Gatekeeper: the app is signed with the owner's Apple Development certificate, not notarized, so
`spctl --assess` says "rejected". That does not matter for these installs: `scp` copies carry
no quarantine flag (and `install-app.sh` clears it), so macOS opens the app with no dialog,
also on a Mac that never saw it. Only a copy downloaded through a browser, Mail or AirDrop would
be blocked; then System Settings > Privacy & Security > "Open Anyway" once.

Macs without a voice service (travelmac, kitchenmac): the web client already gets speech from the
bridge on studiomac, and dictation falls back from `127.0.0.1:8000` to the bridge's `api/stt`
over Tailscale (about 0.7 to 0.9 s for a short phrase). The first hold or hands-free on each
Mac shows the macOS microphone prompt once; dictation also needs Accessibility once, if the owner
turns it on there.

## Dictation (system-wide hold to dictate)

Separate from the Option+Space talk-to-operator hotkey. Hold the dictation key in any app, speak,
release: the text is pasted into the field you are in. Ships **off**: no key listener runs and
macOS is never asked for Accessibility until it is turned on from the menu bar.

- Menu bar > Dictation: "Enable dictation", a status line ("Off", "Hold fn (Globe) to
  dictate", "Recording (Esc cancels)", "Transcribing", "Needs Accessibility: click to open
  Settings", or the last error), "Dictation key" (fn (Globe), Right Option, Right Command, Right
  Control, Right Shift) and "Auto-punctuate". All saved in `config.json` under `dictation`.
- Turning it on explains why once (an alert), then macOS asks for Accessibility (System Settings
  > Privacy & Security > Accessibility > Agent Operator). The key listener starts as soon as it
  is granted; no restart.
- The key: default fn (Globe), caught with a CGEventTap on flagsChanged (keycode 63 with the
  secondary-fn flag). For fn, set System Settings > Keyboard > "Press 🌐 key to" to "Do Nothing" and
  turn off any other app bound to it. Right-hand modifiers are told from left ones by their
  device flag bits.
- Hold under 0.2 s: ignored. Another key or modifier while it is down (a shortcut, eg Right
  Option+Space): ignored. The Option+Space talk hotkey also aborts a dictation hold. Escape while
  recording cancels (cancel chime) and is not passed to the app.
- While recording: the web client's "received" tick, then a small pill at the bottom of the screen
  with a live level meter; on release the "typed" chime and "Transcribing". The pill is a
  non-activating panel, so focus never leaves the target field.
- Transcription: 16 kHz mono WAV to the local voice service
  `http://127.0.0.1:8000/v1/audio/transcriptions` (Parakeet), then the bridge's `api/stt` if that
  fails (other Macs); `sttUrl` overrides both. Parakeet punctuates and capitalises; with
  Auto-punctuate off the shell strips `. , ! ? ; :`.
- Paste: the text goes on the clipboard (marked transient so clipboard managers skip it), Cmd+V
  is posted, and 0.6 s later the previous clipboard (every item and type) is put back unless
  something else wrote to it meanwhile. Without Accessibility the text is left on the clipboard.
- How: `desktop/dictation/AODictation.swift`, a small Swift helper built by `build.sh` into
  `Contents/MacOS/AODictation` (sounds in `Contents/Resources/dictation/`), run by
  `src-tauri/src/dictation.rs` only while dictation is on (restarted if it dies, up to 3 times).
  As the app's child, its Accessibility and microphone use count as Agent Operator's.
- Tests: `desktop/scripts/dictation-selftest.sh` runs a `say` recording through the pipeline in
  the app and pastes into an empty TextEdit document (`--keys` instead holds fn with synthetic
  events, the WAV standing in for the mic). `dictation/postkeys.swift` posts the key events.

## Verified

How: `desktop/scripts/selftest.sh [seconds] [app]` launches the app through `open` with
`FV_SELFTEST` set, so the shell injects `src-tauri/src/selftest.js`, which reports over the
shell's IPC and prints `FVSELFTEST` lines, then the app quits. It checks the loader, the
bridge page booting (`window.__fvBooted`), roster rows, `window.fvNative`, `getUserMedia`, and
a hotkey hold through `fvNative._hotkey` (Escape cancels it, so nothing is sent).
`FV_SELFTEST_NOMIC=1` skips the microphone part; `FLEETVOICE_URL=...` points it elsewhere.

- Installed build on macOS 15 and macOS 26: the loader, then the bridge page, booted with its
  roster rows and "voice ok"; `fvNative.platform` is "macos" and the bridge page's IPC call is
  allowed. `getUserMedia` works with no WebKit prompt; the mic label goes Off, Holding (hotkey
  down), Off (Escape, release).
- Microphone grant: macOS asks once; a later rebuild signed with the same certificate is
  granted with no prompt.
- Global hotkey: Option+Space sent while another app is frontmost brings Agent Operator forward
  and WebKit opens and closes the microphone (a quick tap toggles hands-free, like Space).
- Offline: with `FLEETVOICE_URL=https://127.0.0.1:9/` the offline page shows "Retrying every
  10 s (tried 1 times)".
- Remote install: `install-remote.sh` and `ship.sh --no-build <host> ...` install over ssh with no
  Gatekeeper dialog, and the self-test over ssh (no mic) boots the page. A Mac that has never
  been asked for the microphone shows the macOS prompt on the first hold or hands-free.
- Dictation: the helper, run from a terminal that has Accessibility, pastes the transcript into
  an empty TextEdit document and restores the clipboard. With synthetic events on fn, a short
  tap and an fn+Space chord are ignored, Escape cancels, a hold of a few seconds is transcribed
  and pasted. Inside the app (`dictation-selftest.sh`) transcription works and the paste is
  refused until Agent Operator has Accessibility, which only the owner can grant. When the local
  speech service refuses, the self-test transcribes through the bridge.
- Not checked by hand: the Enable flow and its alert, a physical fn hold, the menu bar menu
  (Mute checkmark, Show in Dock), window position restore after a relaunch, a long physical
  Option+Space hold that sends, talk-back audio.

## Layout

```
desktop/
  package.json                 @tauri-apps/cli 2 (npx tauri)
  www/index.html               loader and offline page (the only bundled page)
  src-tauri/
    tauri.conf.json            bundle id com.example.agentoperator.mac, app bundle only
    Info.plist, Entitlements.plist
    src/lib.rs                 window, hotkey, tray, commands, settings
    src/fvnative.js            window.fvNative, injected into every page
    src/selftest.js            injected only with FV_SELFTEST
    src/dictation.rs           runs the dictation helper, menu bar Dictation section
  dictation/                   AODictation.swift (helper), Info.plist, postkeys.swift (tests)
    icons/                     from make_icons.swift + npx tauri icon
  scripts/                     build.sh, ship.sh, install-*.sh, selftest.sh, dictation-selftest.sh, make_icons.swift
```
