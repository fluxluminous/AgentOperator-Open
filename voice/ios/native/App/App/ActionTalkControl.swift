// ActionTalkControl.swift: the Talk button as an iOS 18 control (2026-11-11), for the Lock Screen's
// two bottom corners, Control Center and the Action button. Compiled into the app and into the
// widget extension AgentOperatorLive (add-live-target.rb), which builds with AO_LIVE_EXTENSION.
//
// Apple: a control's action is an App Intent; a LiveActivityIntent run from a control launches
// the app process without opening the app (AppIntents, LiveActivityIntent). So the intents below
// adopt LiveActivityIntent (the talk one also AudioRecordingIntent, as ActionTalkIntent) and run
// in the app, where ActionTalk.press is the same state machine, cues and recording as the Action
// button: tap starts, a later tap stops and sends, a quick second tap cancels.
// authenticationPolicy alwaysAllowed: runs locked, no Face ID.
// A button, not a toggle: a toggle's state would come from the extension, which cannot see the
// app's state without an App Group (a new capability); the Live Activity already shows
// "Recording" and its timer on the Lock Screen while it records.

import AppIntents
import Foundation
#if AO_LIVE_EXTENSION
import SwiftUI
import WidgetKit
#endif

/// Shown by iOS when a tap could not start (the failure cue has already played).
struct TalkControlError: Error, CustomLocalizedStringResourceConvertible {
    let message: String
    var localizedStringResource: LocalizedStringResource { "\(message)" }
}

@available(iOS 18.0, *)
struct TalkControlIntent: AudioRecordingIntent, LiveActivityIntent {
    static let title: LocalizedStringResource = "Talk to agent"
    static let description = IntentDescription("Tap to start recording, tap again to send, tap twice quickly to cancel.")
    static let openAppWhenRun = false
    static let authenticationPolicy = IntentAuthenticationPolicy.alwaysAllowed
    static let isDiscoverable = false // the control's own; Shortcuts has "Talk button pressed"

    @MainActor
    func perform() async throws -> some IntentResult {
        let message: String?
        #if AO_LIVE_EXTENSION
        message = "Open Agent Operator once, then try again." // never expected: the system runs it in the app
        #else
        let r = await ActionTalk.shared.press(via: "control")
        TalkControlIntent.last = r
        message = TalkControlPure.message(for: r)
        #endif
        if let message { throw TalkControlError(message: message) }
        return .result()
    }

    #if !AO_LIVE_EXTENSION
    /// The last tap's outcome (the simulator check reads it through the plugin).
    @MainActor static var last: ActionOutcome?
    #endif
}

@available(iOS 18.0, *)
struct CancelTalkControlIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Cancel talking"
    static let description = IntentDescription("Throw away the recording in progress.")
    static let openAppWhenRun = false
    static let authenticationPolicy = IntentAuthenticationPolicy.alwaysAllowed
    static let isDiscoverable = false

    @MainActor
    func perform() async throws -> some IntentResult {
        #if !AO_LIVE_EXTENSION
        _ = ActionTalk.shared.cancel(why: "cancel-control")
        #endif
        return .result()
    }
}

#if AO_LIVE_EXTENSION
@available(iOS 18.0, *)
struct TalkControl: ControlWidget {
    static let kind = "com.example.agentoperator.control.talk"

    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: Self.kind) {
            ControlWidgetButton(action: TalkControlIntent()) {
                Label("Talk to agent", systemImage: "mic")
            }
        }
        .displayName("Talk to agent")
        .description("Tap to record, tap again to send, tap twice quickly to cancel. Works locked.")
    }
}

@available(iOS 18.0, *)
struct CancelTalkControl: ControlWidget {
    static let kind = "com.example.agentoperator.control.cancel"

    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: Self.kind) {
            ControlWidgetButton(action: CancelTalkControlIntent()) {
                Label("Cancel talking", systemImage: "xmark.circle")
            }
        }
        .displayName("Cancel talking")
        .description("Throw away the recording in progress.")
    }
}
#endif
