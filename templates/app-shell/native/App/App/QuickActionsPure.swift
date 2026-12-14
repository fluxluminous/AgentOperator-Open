import Foundation

// Home Screen quick actions (template piece 3), the rules without UIKit: a quick action that
// launched or woke the app is handed to the page once. While no page listens (a cold launch: the
// page is still loading) it is held until the page asks with QuickActions.take(), the same way
// PhoneAlerts holds a tapped notification. Foundation only (tests/test-quickactions.sh).

struct QuickAction: Equatable {
    let type: String
    let userInfo: [String: String]

    init(type: String, userInfo: [String: String] = [:]) {
        self.type = type
        self.userInfo = userInfo
    }

    /// From a UIApplicationShortcutItem's type and userInfo: only string values pass.
    static func from(type: String, userInfo: [String: Any]?) -> QuickAction? {
        guard !type.isEmpty else { return nil }
        var info: [String: String] = [:]
        for (k, v) in userInfo ?? [:] { if let s = v as? String { info[k] = s } }
        return QuickAction(type: type, userInfo: info)
    }

    /// What the page receives: {type, userInfo, route?}. `route` is userInfo["route"], a page
    /// address in the app (for example "#/log?mode=camera").
    var payload: [String: Any] {
        var d: [String: Any] = ["type": type, "userInfo": userInfo]
        if let r = userInfo["route"], !r.isEmpty { d["route"] = r }
        return d
    }
}

final class QuickActionInbox {
    /// A held action older than this is dropped: the page that asks so late is not the one
    /// he opened with that tap (a reload hours later must not open the camera by itself).
    static let holdS: Double = 300

    private let lock = NSLock()
    private var held: QuickAction?
    private var heldAt: Double = 0
    /// The plugin: true when a page listener took the action.
    var emit: ((QuickAction) -> Bool)?

    init() {}

    /// A quick action arrived (cold or warm). Goes to the page's listener when there is one,
    /// otherwise it is held; a newer one replaces an older one (his last tap wins).
    /// Returns true when the page got it now.
    @discardableResult
    func deliver(_ a: QuickAction, now: Double) -> Bool {
        if emit?(a) == true {
            lock.lock(); held = nil; lock.unlock()
            return true
        }
        lock.lock(); held = a; heldAt = now; lock.unlock()
        return false
    }

    /// The page, at boot and on every return to front: the held action, once.
    func take(now: Double) -> QuickAction? {
        lock.lock(); defer { lock.unlock() }
        guard let a = held else { return nil }
        held = nil
        return now - heldAt <= Self.holdS ? a : nil
    }
}
