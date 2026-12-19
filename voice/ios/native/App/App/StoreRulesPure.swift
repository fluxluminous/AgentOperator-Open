import Foundation

// Store-only switches (2026-12-19, App Store prep step 1, .agent/handoff/store-switches-2026-12-19.md).
// A store copy (TestFlight or App Store) is built with AO_STORE_BUILD=1: patch-native.py writes
// Info.plist AOStoreBuild, read as ShellSettings.storeBuild. Every rule below returns today's
// behaviour when store is false, so the owner's own ad hoc and TestFlight builds do not change.
// Apple's rules behind them: 2.5.4 (background modes only for their purpose), 4.5.4 (push not
// required), 2.1 (no test features). Unit tested alone: ios/scripts/test-storerules.sh.

enum StoreRules {
    /// BgVoice: the silent loop that keeps the app alive after the thinking sound until a turn
    /// ends. A store copy never holds with silence (real, audible playback stays).
    static func silentHold(asked: Bool?, store: Bool) -> Bool { store ? false : (asked ?? true) }

    /// ActionReply: the volume 0 loop that keeps the session after an Action button send until
    /// the reply has been said (up to 15 min). Off in a store copy.
    static func silentKeepAlive(store: Bool) -> Bool { !store }

    /// PhoneAlerts: the 15 s poll of the bridge while the app runs in the background. Off in a
    /// store copy (alerts are seen when the app is opened).
    static func backgroundAlertPoll(store: Bool) -> Bool { !store }

    /// iOS Settings "Keep screen awake": on by default in his copy, off in a store copy (the
    /// user turns it on there himself, for example for hands-free listening).
    static func keepAwakeDefault(store: Bool) -> Bool { !store }

    /// Apple's Push to Talk (PushToTalkLink's ApplePTTDriver) needs an entitlement and the
    /// developer team's APNs key on the user's Mac: a store copy leaves it out.
    static func applePushToTalk(store: Bool) -> Bool { !store }

    /// outside_capture: "ptt" means Push to Talk, which a store copy does not have, so it records
    /// with the always-on mic ("always") whatever is stored.
    static func outsideCapture(_ stored: String?, store: Bool) -> String? { store ? "always" : stored }

    /// The Settings "Lock probe" (a test switch): never on in a store copy.
    static func lockProbe(_ on: Bool, store: Bool) -> Bool { on && !store }

    /// The Bluetooth lab: in a store copy agents cannot drive it (scan, connect, read, write);
    /// only the lab screen's own commands (source "owner", the owner's own token) and the
    /// clean-up op end_session go through.
    static func bleLabAllows(op: String, source: String, store: Bool) -> Bool {
        !store || source == "owner" || op == "end_session"
    }

    static let bleLabRefusal = "Agents cannot use Bluetooth in this copy of the app."

    /// The always-on mic with the app closed (store gaps, 2026-12-19): a store copy listens in the
    /// background only after the user turned "Listen with the app closed" on (the page's Settings,
    /// UserDefaults store_background_mic). With it off the mic runs only while the app is in front.
    /// His own copy: never foreground only (today's behaviour).
    static let backgroundMicKey = "store_background_mic"
    static func micForegroundOnly(backgroundOn: Bool, store: Bool) -> Bool { store && !backgroundOn }

    /// First launch after an install (store gaps): a store copy deletes link and bridge keys left in
    /// the Keychain by an earlier install, so deleting the app also forgets its pairings. The flag
    /// lives in UserDefaults, which iOS deletes with the app. His own copy keeps its keys.
    static let installedKey = "ao_installed"

    /// Location (Places): left out of a store copy for version 1.0 (the owner, 2026-12-19). No
    /// prompt, no region monitoring, no fix; patch-native.py drops both location purpose strings.
    static func locationAllowed(store: Bool) -> Bool { !store }
    static func clearKeychainAtLaunch(installedFlag: Bool, store: Bool) -> Bool { store && !installedFlag }
}
