import Foundation

// Example app's launch hook (tests and README). A real app starts its observers, registers its
// background tasks and resumes its upload queue here, then returns at once.

enum ExampleSync: FleetAppLaunchHook {
    static var launchedWith: [AnyHashable: Any]?

    static func launch(_ options: [AnyHashable: Any]) {
        launchedWith = options
    }
}
