import Foundation

// The free week and the one-time unlock (2026-12-19, store copies only, AOStoreBuild).
// Apple's pattern for a trial in an app without a subscription (App Review Guideline 3.1.1, read
// 2026-12-19): a non-consumable at price 0 named "XX-day Trial", then a full-unlock
// non-consumable. Before the trial starts the app says how long it lasts, what stops when it ends
// and what the unlock costs. His own copies never see any of this and are always unlocked.
// The decision is here, alone, so it is unit tested (ios/scripts/test-purchase.sh); StoreKit is
// read in StorePurchase.swift and the screens are voice/web/purchase.js.

/// The one place the product ids live (they must match App Store Connect and AgentOperator.storekit).
enum PurchaseConfig {
    static let trialProductID = "trial7"   // "7-day Trial", non-consumable, price 0
    static let unlockProductID = "unlock"  // "Unlock for good", non-consumable, USD 9.99
    static let trialDays = 7
    static var productIDs: [String] { [trialProductID, unlockProductID] }
}

enum PurchaseState: String {
    case own                         // his own copy: always unlocked, nothing shown
    case beforeTrial = "before_trial" // the welcome with "Start your free week"
    case trial                       // the free week runs: a quiet line in Settings
    case trialOver = "trial_over"    // one screen: what the app does, unlock, restore
    case unlocked                    // bought (or restored): nothing shown
    case unreachable                 // the App Store did not answer: the app works as usual
}

/// What the app remembers from the last good answer, so a network fault never locks anyone out.
struct PurchaseMemory: Codable, Equatable {
    var unlocked = false
    var trialStart: Date? = nil
}

struct PurchaseFacts: Equatable {
    var store: Bool
    /// A verified, not refunded unlock transaction (Transaction.currentEntitlements).
    var unlocked = false
    /// The first verified trial transaction's original purchase date (Transaction.all), so a
    /// reinstall or a second iPhone does not restart the week.
    var trialStart: Date? = nil
    /// Both products came back from the App Store (Product.products(for:)).
    var reachable = false
    var remembered = PurchaseMemory()
}

struct PurchaseVerdict: Equatable {
    let state: PurchaseState
    let mayUse: Bool
    let daysLeft: Int?
    let trialEnds: Date?
}

enum PurchaseRules {
    static let day: TimeInterval = 86_400

    static func trialEnd(_ start: Date) -> Date { start.addingTimeInterval(Double(PurchaseConfig.trialDays) * day) }

    /// Whole days left, counted up: 6.2 days is "7 days left", the last hours are "1 day left".
    /// A clock set before the start counts as the full week.
    static func daysLeft(start: Date, now: Date) -> Int {
        let left = trialEnd(start).timeIntervalSince(now)
        if left <= 0 { return 0 }
        return min(PurchaseConfig.trialDays, Int((left / day).rounded(.up)))
    }

    static func earliest(_ a: Date?, _ b: Date?) -> Date? {
        switch (a, b) {
        case let (x?, y?): return min(x, y)
        case let (x?, nil): return x
        case let (nil, y?): return y
        default: return nil
        }
    }

    /// Generous by rule: only a real answer from the App Store (reachable) can lock the app.
    /// A remembered unlock counts while the store is out of reach; a live answer wins (a refund).
    static func decide(_ f: PurchaseFacts, now: Date) -> PurchaseVerdict {
        guard f.store else { return PurchaseVerdict(state: .own, mayUse: true, daysLeft: nil, trialEnds: nil) }
        if f.unlocked || (!f.reachable && f.remembered.unlocked) {
            return PurchaseVerdict(state: .unlocked, mayUse: true, daysLeft: nil, trialEnds: nil)
        }
        let start = earliest(f.trialStart, f.remembered.trialStart)
        if let start {
            let left = daysLeft(start: start, now: now)
            if left > 0 { return PurchaseVerdict(state: .trial, mayUse: true, daysLeft: left, trialEnds: trialEnd(start)) }
            if f.reachable { return PurchaseVerdict(state: .trialOver, mayUse: false, daysLeft: 0, trialEnds: trialEnd(start)) }
            return PurchaseVerdict(state: .unreachable, mayUse: true, daysLeft: 0, trialEnds: trialEnd(start))
        }
        if f.reachable { return PurchaseVerdict(state: .beforeTrial, mayUse: false, daysLeft: nil, trialEnds: nil) }
        return PurchaseVerdict(state: .unreachable, mayUse: true, daysLeft: nil, trialEnds: nil)
    }

    /// What to keep for next time: an unlock is kept until a live answer says otherwise; the
    /// trial start only ever moves earlier.
    static func remember(_ f: PurchaseFacts) -> PurchaseMemory {
        PurchaseMemory(unlocked: f.reachable ? f.unlocked : (f.unlocked || f.remembered.unlocked),
                       trialStart: earliest(f.trialStart, f.remembered.trialStart))
    }

    /// A purchase or restore result in one word for the page (purchase.js turns it into words).
    enum Outcome: String { case done, cancelled, pending, failed, unverified, unreachable }

    /// The state the page gets (Capacitor.Plugins.Purchase, event "state"). Prices are always
    /// StoreKit's localized displayPrice, never written here.
    static func wire(_ v: PurchaseVerdict, unlockPrice: String?, trialName: String?, outcome: Outcome? = nil) -> [String: Any] {
        var d: [String: Any] = ["state": v.state.rawValue, "mayUse": v.mayUse, "trialDays": PurchaseConfig.trialDays]
        if let n = v.daysLeft { d["daysLeft"] = n }
        if let e = v.trialEnds { d["trialEndsMs"] = Int(e.timeIntervalSince1970 * 1000) }
        if let p = unlockPrice, !p.isEmpty { d["price"] = p }
        if let t = trialName, !t.isEmpty { d["trialName"] = t }
        if let o = outcome { d["outcome"] = o.rawValue }
        return d
    }

    /// Loads voice/web/purchase.js into the page of a store copy (FleetVoiceShell adds it only
    /// when AOStoreBuild is set), the same way native-update.js is loaded: app.js needs no change.
    static let pageScript = """
    if (document.getElementById("settingsSheet") || document.getElementById("transcript")) {
      import(new URL("purchase.js", document.baseURI).href).catch(() => {});
    }
    """
}
