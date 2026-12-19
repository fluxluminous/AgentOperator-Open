import Foundation
import StoreKit
import UIKit
import Capacitor

// The free week and the one-time unlock with StoreKit 2 (2026-12-19). Store copies only: the
// plugin is registered and the page module loaded only when AOStoreBuild is set
// (FleetVoiceShell.capacitorDidLoad); his own copies never touch StoreKit.
// - The trial starts only when the user taps "Start your free week" (purchase of the price 0
//   "7-day Trial"); never silently.
// - The trial start is the trial transaction's original purchase date, read from the
//   transaction history, so reinstalling or a second iPhone does not restart the week.
// - The last good answer is kept in UserDefaults: a network fault never locks a trial or paying
//   user out (PurchaseRules.decide).
// Decisions: PurchasePure.swift (ios/scripts/test-purchase.sh). Screens: voice/web/purchase.js.

@MainActor
final class StorePurchase {
    static let shared = StorePurchase()
    private static let memoryKey = "ao_purchase_memory"

    private var products: [String: Product] = [:]
    private var facts = PurchaseFacts(store: ShellSettings.storeBuild)
    private var updates: Task<Void, Never>?
    var emit: (([String: Any]) -> Void)?

    func start() {
        guard ShellSettings.storeBuild, updates == nil else { return }
        facts.remembered = Self.loadMemory()
        // Purchases finished elsewhere (Ask to Buy approved, another iPhone, a refund).
        updates = Task { [weak self] in
            for await result in StoreKit.Transaction.updates {
                if case .verified(let t) = result { await t.finish() }
                await self?.refresh()
            }
        }
        Task { await refresh() }
    }

    func state(outcome: PurchaseRules.Outcome? = nil) -> [String: Any] {
        PurchaseRules.wire(PurchaseRules.decide(facts, now: Date()),
                           unlockPrice: products[PurchaseConfig.unlockProductID]?.displayPrice,
                           trialName: products[PurchaseConfig.trialProductID]?.displayName,
                           outcome: outcome)
    }

    func refresh() async {
        do {
            let list = try await Product.products(for: PurchaseConfig.productIDs)
            products = Dictionary(list.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
            facts.reachable = PurchaseConfig.productIDs.allSatisfy { products[$0] != nil }
        } catch {
            facts.reachable = false
        }
        await readHistory()
        publish()
    }

    /// Entitlements and the trial start from the device's transaction history (works offline).
    private func readHistory() async {
        var unlocked = false
        var start: Date?
        for await result in StoreKit.Transaction.currentEntitlements {
            guard case .verified(let t) = result, t.revocationDate == nil else { continue }
            if t.productID == PurchaseConfig.unlockProductID { unlocked = true }
        }
        for await result in StoreKit.Transaction.all {
            guard case .verified(let t) = result, t.productID == PurchaseConfig.trialProductID else { continue }
            start = PurchaseRules.earliest(start, t.originalPurchaseDate)
        }
        facts.unlocked = unlocked
        facts.trialStart = start
        facts.remembered = PurchaseRules.remember(facts)
        Self.saveMemory(facts.remembered)
    }

    private func publish(_ outcome: PurchaseRules.Outcome? = nil) {
        emit?(state(outcome: outcome))
    }

    /// The user's tap: "Start your free week" (trial) or "Unlock for good" (unlock).
    func buy(_ id: String) async -> [String: Any] {
        if products[id] == nil { await refresh() }
        guard let product = products[id] else { return state(outcome: .unreachable) }
        var outcome: PurchaseRules.Outcome
        do {
            switch try await product.purchase() {
            case .success(let verification):
                if case .verified(let t) = verification { await t.finish(); outcome = .done } else { outcome = .unverified }
            case .userCancelled: outcome = .cancelled
            case .pending: outcome = .pending // Ask to Buy: Transaction.updates brings the answer
            @unknown default: outcome = .failed
            }
        } catch {
            outcome = .failed
        }
        await readHistory()
        publish(outcome)
        return state(outcome: outcome)
    }

    /// "Restore purchase": asks the App Store for this Apple Account's purchases (it may ask the
    /// user to sign in; that is the user's own tap).
    func restore() async -> [String: Any] {
        var outcome = PurchaseRules.Outcome.done
        do { try await AppStore.sync() } catch { outcome = .failed }
        await refresh()
        publish(outcome)
        return state(outcome: outcome)
    }

    private static func loadMemory() -> PurchaseMemory {
        guard let data = UserDefaults.standard.data(forKey: memoryKey),
              let m = try? JSONDecoder().decode(PurchaseMemory.self, from: data) else { return PurchaseMemory() }
        return m
    }

    private static func saveMemory(_ m: PurchaseMemory) {
        if let data = try? JSONEncoder().encode(m) { UserDefaults.standard.set(data, forKey: memoryKey) }
    }
}

/// Capacitor.Plugins.Purchase: state(), startTrial(), unlock(), restore(); event "state".
@objc(PurchasePlugin)
public class PurchasePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PurchasePlugin"
    public let jsName = "Purchase"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "state", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startTrial", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "unlock", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "restore", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "refresh", returnType: CAPPluginReturnPromise),
    ]

    override public func load() {
        Task { @MainActor [weak self] in
            StorePurchase.shared.emit = { d in self?.notifyListeners("state", data: d) }
            StorePurchase.shared.start()
        }
    }

    @objc func state(_ call: CAPPluginCall) {
        Task { @MainActor in call.resolve(StorePurchase.shared.state()) }
    }

    @objc func refresh(_ call: CAPPluginCall) {
        Task { @MainActor in
            await StorePurchase.shared.refresh()
            call.resolve(StorePurchase.shared.state())
        }
    }

    @objc func startTrial(_ call: CAPPluginCall) {
        Task { @MainActor in call.resolve(await StorePurchase.shared.buy(PurchaseConfig.trialProductID)) }
    }

    @objc func unlock(_ call: CAPPluginCall) {
        Task { @MainActor in call.resolve(await StorePurchase.shared.buy(PurchaseConfig.unlockProductID)) }
    }

    @objc func restore(_ call: CAPPluginCall) {
        Task { @MainActor in call.resolve(await StorePurchase.shared.restore()) }
    }
}
