// ActionTalkActivity.swift: the Live Activity a recording started by the Action button shows
// (Lock Screen and Dynamic Island). Compiled into the app (ActionTalk.swift starts and ends it)
// and into the widget extension AgentOperatorLive (voice/ios/live), which draws it.
// Apple requires it: an app that records through AudioRecordingIntent must show a Live
// Activity for as long as it records, or the recording stops (AppIntents docs).
// Nothing private on the Lock Screen: the state, the time and the agent's name (the owner,
// 2026-11-11: [the owner's words, omitted]), never words.

import ActivityKit
import Foundation

struct ActionTalkAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        /// recording | sending | sent | cancelled | failed
        var phase: String
        /// When the recording began (the timer counts from it).
        var since: Date
        /// The agent it goes to ("Talking to Operator"); nil: just "Recording".
        var name: String? = nil

        var label: String {
            let n = (name ?? "").trimmingCharacters(in: .whitespaces)
            switch phase {
            case "recording": return n.isEmpty ? "Recording" : "Talking to \(n)"
            case "sending": return n.isEmpty ? "Sending" : "Sending to \(n)"
            case "sent": return n.isEmpty ? "Sent" : "Sent to \(n)"
            case "cancelled": return "Cancelled"
            default: return "Not recorded"
            }
        }
    }
}
