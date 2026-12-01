// AgentOperatorLive.swift: the widget extension (target AgentOperatorLive, added by
// ios/scripts/add-live-target.rb) that draws the Action button's Live Activity (the recording
// state and its timer on the Lock Screen and in the Dynamic Island) and offers the iOS 18
// controls "Talk to agent" and "Cancel talking" (App/ActionTalkControl.swift). No widgets.
// The attributes type is shared with the app (App/ActionTalkActivity.swift).

import ActivityKit
import SwiftUI
import WidgetKit

@main
struct AgentOperatorLiveBundle: WidgetBundle {
    var body: some Widget {
        ActionTalkLiveActivity()
        if #available(iOS 18.0, *) {
            TalkControl()
            CancelTalkControl()
        }
    }
}

struct ActionTalkLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: ActionTalkAttributes.self) { ctx in
            HStack(spacing: 10) {
                Image(systemName: icon(ctx.state.phase))
                    .foregroundStyle(tint(ctx.state.phase))
                Text(ctx.state.label)
                    .font(.headline)
                Spacer()
                if ctx.state.phase == "recording" {
                    Text(timerInterval: ctx.state.since...Date.distantFuture, countsDown: false)
                        .monospacedDigit()
                        .frame(maxWidth: 70, alignment: .trailing)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .activityBackgroundTint(Color.black.opacity(0.6))
        } dynamicIsland: { ctx in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Image(systemName: icon(ctx.state.phase)).foregroundStyle(tint(ctx.state.phase))
                }
                DynamicIslandExpandedRegion(.center) {
                    Text(ctx.state.label)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    if ctx.state.phase == "recording" {
                        Text(timerInterval: ctx.state.since...Date.distantFuture, countsDown: false).monospacedDigit()
                    }
                }
            } compactLeading: {
                Image(systemName: icon(ctx.state.phase)).foregroundStyle(tint(ctx.state.phase))
            } compactTrailing: {
                if ctx.state.phase == "recording" {
                    Text(timerInterval: ctx.state.since...Date.distantFuture, countsDown: false)
                        .monospacedDigit()
                        .frame(maxWidth: 44)
                } else {
                    Text(short(ctx.state.phase))
                }
            } minimal: {
                Image(systemName: icon(ctx.state.phase)).foregroundStyle(tint(ctx.state.phase))
            }
        }
    }
}

private func short(_ phase: String) -> String {
    switch phase {
    case "sent": return "Sent"
    case "cancelled": return "Off"
    case "sending": return "..."
    default: return "!"
    }
}

private func icon(_ phase: String) -> String {
    switch phase {
    case "recording": return "mic.fill"
    case "sending": return "arrow.up.circle"
    case "sent": return "checkmark.circle"
    case "cancelled": return "xmark.circle"
    default: return "exclamationmark.triangle"
    }
}

private func tint(_ phase: String) -> Color {
    phase == "recording" ? .orange : phase == "failed" ? .red : .white
}
