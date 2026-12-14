import Foundation

// App launch hooks (template piece 1). An app built on the shell starts its own native work here,
// before any page loads, without editing the template's AppDelegate: it declares a type that
// conforms to FleetAppLaunchHook and names it under "native.launch_hooks" in its FleetApp.json.
// The patcher (tools/fleetapp_patch.py) writes FleetAppHookList.swift from that list.
//
// Why AppDelegate and not a plugin's load(): iOS may relaunch the app in the background (a
// HealthKit background delivery, a region crossing, a background task) with no web view at all,
// so a plugin's load() may never run. Work that must answer such a launch starts here; the
// plugin the page talks to is a thin face over it (returned from plugins()).
//
// Foundation only, so tests compile it alone for macOS (tests/test-hooks.sh).

protocol FleetAppLaunchHook {
    /// Once per process, from application(_:didFinishLaunchingWithOptions:), before any web view
    /// exists, also on a background launch. `options` are the launch options as iOS gave them.
    /// Must return quickly: start observers and register tasks, never wait on the network.
    static func launch(_ options: [AnyHashable: Any])
    /// Plugin objects (CAPPlugin subclasses) the shell registers on the page's bridge when it
    /// loads. Default: none.
    static func plugins() -> [AnyObject]
}

extension FleetAppLaunchHook {
    static func plugins() -> [AnyObject] { [] }
}

enum FleetAppHooks {
    private static let lock = NSLock()
    private static var launched = false

    /// AppDelegate: runs every listed hook once, in list order. Returns the names it ran (for the
    /// native log); a second call in the same process runs nothing and returns [].
    @discardableResult
    static func launch(_ options: [AnyHashable: Any] = [:],
                              hooks: [FleetAppLaunchHook.Type] = FleetAppHookList.all) -> [String] {
        lock.lock()
        if launched { lock.unlock(); return [] }
        launched = true
        lock.unlock()
        var ran: [String] = []
        for h in hooks {
            h.launch(options)
            ran.append(String(describing: h))
        }
        return ran
    }

    /// The shell view controller, when the page's bridge loads: every hook's plugins, in list order.
    static func plugins(hooks: [FleetAppLaunchHook.Type] = FleetAppHookList.all) -> [AnyObject] {
        hooks.flatMap { $0.plugins() }
    }

    /// Tests only: forget that launch ran.
    static func resetForTests() {
        lock.lock(); launched = false; lock.unlock()
    }
}
