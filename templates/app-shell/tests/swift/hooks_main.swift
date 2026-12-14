import Foundation
// Compiled with FleetAppHooks.swift, the patched FleetAppHookList.swift and the example's ExampleSync.swift.

var fails = 0
func check(_ ok: Bool, _ what: String) { print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }

enum First: FleetAppLaunchHook {
    static var order: [String] = []
    static func launch(_ options: [AnyHashable: Any]) { First.order.append("first") }
    static func plugins() -> [AnyObject] { [NSString(string: "p1")] }
}
enum Second: FleetAppLaunchHook {
    static func launch(_ options: [AnyHashable: Any]) { First.order.append("second") }
}

check(FleetAppHookList.all.count == 1, "the patched list names the example's hook")
let ran = FleetAppHooks.launch(["k": "v"])
check(ran == ["ExampleSync"], "launch runs the listed hook: \(ran)")
check((ExampleSync.launchedWith?["k"] as? String) == "v", "the hook gets the launch options")
check(FleetAppHooks.launch(["k": "w"]).isEmpty, "a second launch in the same process runs nothing")
check((ExampleSync.launchedWith?["k"] as? String) == "v", "the hook ran only once")
check(FleetAppHooks.plugins().isEmpty, "a hook without plugins adds none")

FleetAppHooks.resetForTests()
check(FleetAppHooks.launch([:], hooks: [First.self, Second.self]) == ["First", "Second"], "hooks run in list order")
check(First.order == ["first", "second"], "each hook ran once, in order")
let ps = FleetAppHooks.plugins(hooks: [Second.self, First.self])
check(ps.count == 1 && (ps[0] as? String) == "p1", "plugins come from every hook")

print(fails == 0 ? "ALL OK" : "\(fails) FAILED")
exit(fails == 0 ? 0 : 1)
