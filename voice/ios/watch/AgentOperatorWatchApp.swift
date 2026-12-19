// AgentOperatorWatchApp.swift: the Apple Watch companion of the Agent Operator iPhone app.
// M1 (2026-11-10): one big Talk button that opens and sends a message to the session on the
// iPhone's screen, with a wrist haptic for each, and a Probe screen that records what the
// iPhone allows while locked or in the background (PhoneWatchLink.swift logs every result to
// the bridge: voice/scripts/app-events.sh --since 30m --ev watch,lock-probe).
// Built and embedded by voice/ios/scripts/add-watch-target.rb (target AgentOperatorWatch).

import SwiftUI
import WatchKit

@main
struct AgentOperatorWatchApp: App {
    @StateObject private var link = WatchLink.shared

    init() {
        WatchLink.shared.activate()
    }

    var body: some Scene {
        WindowGroup {
            NavigationStack {
                ContentView()
            }
            .environmentObject(link)
        }
    }
}

struct ContentView: View {
    @EnvironmentObject var link: WatchLink

    var body: some View {
        VStack(spacing: 6) {
            TalkButton(talk: link.talk, onStart: link.start, onStop: link.stop)
            Text(link.status)
                .font(.footnote)
                .multilineTextAlignment(.center)
                .lineLimit(2)
                .minimumScaleFactor(0.7)
            // A store copy (watch Info.plist AOStoreBuild, patch-native.py with AO_STORE_BUILD=1) has no
            // Probe: it is a test screen (App Store prep, StoreRulesPure.swift on the phone).
            if !(Bundle.main.infoDictionary?["AOStoreBuild"] as? Bool ?? false) {
                NavigationLink("Probe") { ProbeView() }
                    .font(.footnote)
                    .buttonStyle(.borderless)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 4)
        .navigationTitle(link.reachable ? "Operator" : "Operator (no iPhone)")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// The big button. It only ever calls onStart or onStop (never a toggle message):
///   M1  a tap calls onStart, the next tap onStop
///   M2  press down calls onStart, release calls onStop: a DragGesture(minimumDistance: 0)
///       (or a ButtonStyle reading configuration.isPressed) on this view; a short press stays
///       a tap. Nothing else changes.
struct TalkButton: View {
    let talk: WatchLink.Talk
    let onStart: () -> Void
    let onStop: () -> Void

    private var listening: Bool { talk == .listening || talk == .starting }

    var body: some View {
        Button {
            switch talk {
            case .idle: onStart()
            case .listening: onStop()
            case .starting, .stopping: break // waiting for the iPhone
            }
        } label: {
            ZStack {
                Circle().fill(listening ? Color.red : Color.accentColor)
                VStack(spacing: 2) {
                    Image(systemName: listening ? "stop.fill" : "mic.fill")
                        .font(.system(size: 34, weight: .semibold))
                    Text(label).font(.footnote.weight(.semibold))
                }
                .foregroundStyle(.white)
            }
        }
        .buttonStyle(.plain)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .aspectRatio(1, contentMode: .fit)
        .accessibilityLabel(listening ? "Send" : "Talk")
    }

    private var label: String {
        switch talk {
        case .idle: return "Talk"
        case .starting: return "..."
        case .listening: return "Send"
        case .stopping: return "Sending"
        }
    }
}

/// The lock probe. The owner presses; the iPhone logs. Nothing to read off or report.
struct ProbeView: View {
    @EnvironmentObject var link: WatchLink

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                Button("Probe mic now") { link.probe() }
                Text("Keep on iPhone").font(.footnote).foregroundStyle(.secondary)
                HStack(spacing: 4) {
                    keepButton("Off", "off")
                    keepButton("Audio", "play")
                    keepButton("Mic", "mic")
                }
                Text(link.probeResult)
                    .font(.caption2)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .navigationTitle("Probe")
    }

    private func keepButton(_ title: String, _ mode: String) -> some View {
        Button(title) { link.setKeep(mode) }
            .font(.footnote)
            .tint(link.keep == mode ? .accentColor : .gray)
    }
}
