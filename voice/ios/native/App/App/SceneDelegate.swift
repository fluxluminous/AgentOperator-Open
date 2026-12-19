import UIKit
import Capacitor

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        // Never a second page (an external display scene): iOS mirrors the phone there (ScenePage).
        guard ScenePage.opensPage(role: session.role.rawValue), let windowScene = scene as? UIWindowScene else { return }

        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = FleetVoiceViewController()
        window?.makeKeyAndVisible()

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
        if let u = connectionOptions.urlContexts.first?.url { // opened by a scanned pairing code (LinkShell.swift)
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { LinkRuntime.shared.open(url: u) }
        }
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
        URLContexts.forEach { LinkRuntime.shared.open(url: $0.url) } // agentoperator://pair?... (LinkShell.swift)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        AppLifecycleLogger.shared.sceneActive()
        NativeAudio.shared.appBecameActive("scene active") // native audio starts what waited for this
        AudioSessionGuard.shared.resume(reason: "app active") // an interruption that ended without shouldResume
        AudioSessionGuard.shared.prewarm(reason: "app active") // first tap already warm
        ShellSettings.applyKeepAwake() // iOS Settings > Agent Operator > Keep screen awake
    }
}
