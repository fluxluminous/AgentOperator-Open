import UIKit
import Capacitor

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        ShellSettings.registerDefaults()
        StoreInstall.clearOldKeysOnce() // a store copy: keys left by a deleted earlier install are forgotten (StoreRulesPure.swift)
        LinkRuntime.shared.launch() // "Connect without Tailscale (test)": the local proxy, only when switched on (LinkShell.swift)
        AudioSessionGuard.shared.start() // playAndRecord (mixable until claimed) before WebKit touches audio
        PhoneWatchLink.shared.activate() // Apple Watch messages and the lock probe (PhoneWatchLink.swift)
        PushToTalkLink.shared.launch() // Push to Talk channel, if the switch is on (PushToTalkLink.swift)
        BLELab.launch(launchOptions) // Bluetooth lab: only when iOS relaunched us for Bluetooth (BLELab.swift)
        ButtonLink.launch() // his Bluetooth talk button: reconnect if he has one (ButtonLink.swift)
        OwnMicLink.shared.launch() // the own mic outside the app (setting outside_capture, default off; OwnMic.swift)
        PlacesLink.shared.launch() // Places: ready for a region crossing (iOS may relaunch us for one); never prompts (Places.swift)
        PhoneAlertsLink.shared.launch() // silent alert notifications; the delegate first, so a tap that launched us is kept (PhoneAlerts.swift)
        DrivingMotion.shared.launch() // driving mode from motion: catch up on what CoreMotion saw; never prompts at launch (Driving.swift)
        return true
    }

    func applicationWillResignActive(_ application: UIApplication) {
        // Sent when the application is about to move from active to inactive state. This can occur for certain types of temporary interruptions (such as an incoming phone call or SMS message) or when the user quits the application and it begins the transition to the background state.
        // Use this method to pause ongoing tasks, disable timers, and invalidate graphics rendering callbacks. Games should use this method to pause the game.
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        // Use this method to release shared resources, save user data, invalidate timers, and store enough application state information to restore your application to its current state in case it is terminated later.
        // If your application supports background execution, this method is called instead of applicationWillTerminate: when the user quits.
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        // Called as part of the transition from the background to the active state; here you can undo many of the changes made on entering the background.
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        ShellSettings.applyKeepAwake() // iOS Settings > Agent Operator > Keep screen awake
    }

    func applicationWillTerminate(_ application: UIApplication) {
        // Called when the application is about to terminate. Save data if appropriate. See also applicationDidEnterBackground:.
    }

    func application(_ application: UIApplication,
                     configurationForConnecting connectingSceneSession: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        // One page, on the phone only (ScenePage, MicRecoveryPure.swift): an external display
        // (an HDMI adapter) gets a scene with no delegate and no window, so iOS mirrors the phone.
        let role = connectingSceneSession.role
        guard ScenePage.opensPage(role: role.rawValue) else { return UISceneConfiguration(name: nil, sessionRole: role) }
        let config = UISceneConfiguration(name: "Default Configuration", sessionRole: role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}

/// A store copy's first launch after an install: the Keychain outlives a deleted app, so the link's
/// device key and the bridge device token of an earlier install are deleted before anything reads
/// them (LinkShell.swift LinkStore, PTTReplyPush.swift). UserDefaults, deleted with the app, holds
/// the flag. His own copy: nothing happens.
enum StoreInstall {
    static let services = ["com.example.agentoperator.link", "agentoperator.bridge-device-token"] // LinkStore.service, PTTReplyPush.service
    static func clearOldKeysOnce() {
        let d = UserDefaults.standard
        guard StoreRules.clearKeychainAtLaunch(installedFlag: d.bool(forKey: StoreRules.installedKey), store: ShellSettings.storeBuild) else { return }
        for s in services {
            SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: s] as CFDictionary)
        }
        d.set(true, forKey: StoreRules.installedKey)
    }
}
