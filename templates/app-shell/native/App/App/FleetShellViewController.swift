import UIKit
import Capacitor

// The template's shell view controller. Today it registers the template's plugins and the app's
// own (FleetAppHooks.plugins()); the generalised parts of the voice app's shell (fvNative, crash
// and lifecycle log, offline page, reload after WebKit ends the page) are lifted in here later
// (app-kit spec, step 2), without any audio hook.

class FleetShellViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        bridge?.registerPluginInstance(QuickActionsPlugin()) // Capacitor.Plugins.QuickActions (QuickActions.swift)
        for p in FleetAppHooks.plugins() {
            if let plugin = p as? CAPPlugin { bridge?.registerPluginInstance(plugin) } // the app's own plugins
        }
    }
}
