import UIKit
import Capacitor

// Home Screen quick actions (template piece 3). The items come from FleetApp.json
// "native.quick_actions"; the patcher writes them into Info.plist (UIApplicationShortcutItems).
// SceneDelegate hands a cold launch's item (connectionOptions.shortcutItem) and a warm one
// (windowScene(_:performActionFor:)) to QuickActionsLink. The page asks with
// Capacitor.Plugins.QuickActions.take() at boot and listens for "action" (web/quickactions.js).
// Rules and tests: QuickActionsPure.swift, tests/test-quickactions.sh.

final class QuickActionsLink {
    static let shared = QuickActionsLink()
    let inbox = QuickActionInbox()

    /// SceneDelegate: a quick action launched or woke the app. Returns true (handled).
    @discardableResult
    func handle(_ item: UIApplicationShortcutItem) -> Bool {
        guard let a = QuickAction.from(type: item.type, userInfo: item.userInfo) else { return false }
        inbox.deliver(a, now: Date().timeIntervalSince1970)
        return true
    }
}

@objc(QuickActionsPlugin)
public class QuickActionsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "QuickActionsPlugin"
    public let jsName = "QuickActions"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "take", returnType: CAPPluginReturnPromise),
    ]

    override public func load() {
        QuickActionsLink.shared.inbox.emit = { [weak self] a in
            guard let self, self.hasListeners("action") else { return false }
            self.notifyListeners("action", data: a.payload)
            return true
        }
    }

    /// {action?: {type, userInfo, route?}}: the action that launched the app, once.
    @objc func take(_ call: CAPPluginCall) {
        var d: [String: Any] = [:]
        if let a = QuickActionsLink.shared.inbox.take(now: Date().timeIntervalSince1970) { d["action"] = a.payload }
        call.resolve(d)
    }
}
