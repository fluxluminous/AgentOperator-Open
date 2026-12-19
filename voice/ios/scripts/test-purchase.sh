#!/bin/bash
# Unit test of the free week and the one-time unlock (PurchasePure.swift, 2026-12-19), compiled
# alone for macOS: his own copy is always unlocked; a store copy starts before the trial, runs 7
# days from the trial transaction, locks only on a real App Store answer, and never locks a trial
# or paying user out when the store cannot be reached.
#   ios/scripts/test-purchase.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp "$IOS/native/App/App/PurchasePure.swift" "$TMP/"
cat > "$TMP/main.swift" <<'SWIFT'
import Foundation

var fails = 0
var n = 0
func check(_ ok: Bool, _ what: String) { n += 1; print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }
typealias R = PurchaseRules
let t0 = Date(timeIntervalSince1970: 1_800_000_000)
let day = 86_400.0
func at(_ days: Double) -> Date { t0.addingTimeInterval(days * day) }
func facts(_ store: Bool = true, unlocked: Bool = false, start: Date? = nil, reachable: Bool = true,
           mem: PurchaseMemory = PurchaseMemory()) -> PurchaseFacts {
    var f = PurchaseFacts(store: store)
    f.unlocked = unlocked; f.trialStart = start; f.reachable = reachable; f.remembered = mem
    return f
}

// Config: one place, Apple's naming.
check(PurchaseConfig.productIDs == ["trial7", "unlock"], "config: product ids trial7 and unlock")
check(PurchaseConfig.trialDays == 7, "config: seven days")

// His own copy: always unlocked, whatever StoreKit says.
let own = R.decide(facts(false, reachable: false), now: t0)
check(own.state == .own && own.mayUse, "own: always usable")
check(R.decide(facts(false, start: at(-30)), now: t0).mayUse, "own: an old trial changes nothing")

// Store copy.
let before = R.decide(facts(), now: t0)
check(before.state == .beforeTrial && !before.mayUse, "store: before the trial, the welcome")
let d0 = R.decide(facts(start: t0), now: t0)
check(d0.state == .trial && d0.mayUse && d0.daysLeft == 7, "store: day one, 7 days left")
check(R.decide(facts(start: t0), now: at(0.2)).daysLeft == 7, "store: hours in, still 7 days left")
check(R.decide(facts(start: t0), now: at(6.5)).daysLeft == 1, "store: last half day, 1 day left")
check(R.decide(facts(start: t0), now: at(6.99)).state == .trial, "store: still in the week")
let over = R.decide(facts(start: t0), now: at(7))
check(over.state == .trialOver && !over.mayUse && over.daysLeft == 0, "store: day 7 over, locked")
check(R.decide(facts(start: t0), now: at(-3)).daysLeft == 7, "store: clock before the start, full week")
check(R.decide(facts(start: t0), now: t0).trialEnds == at(7), "store: trial end date")
check(R.decide(facts(unlocked: true, start: t0), now: at(30)).state == .unlocked, "store: unlocked after the week")
check(R.decide(facts(unlocked: true), now: t0).state == .unlocked, "store: unlocked without a trial")

// Reinstall: the start comes from the transaction history; a remembered earlier start wins.
check(R.decide(facts(start: at(1), mem: PurchaseMemory(unlocked: false, trialStart: t0)), now: at(7.5)).state == .trialOver,
      "store: the earliest start counts")
check(R.decide(facts(start: nil, mem: PurchaseMemory(unlocked: false, trialStart: t0)), now: at(2)).state == .trial,
      "store: remembered start keeps the trial")

// The store cannot be reached: never locked out.
check(R.decide(facts(reachable: false), now: t0).state == .unreachable, "offline: no trial yet, usable")
check(R.decide(facts(reachable: false), now: t0).mayUse, "offline: no trial yet, mayUse")
check(R.decide(facts(start: t0, reachable: false), now: at(2)).state == .trial, "offline: the trial still runs")
check(R.decide(facts(start: t0, reachable: false), now: at(9)).mayUse, "offline: trial over is not locked")
check(R.decide(facts(reachable: false, mem: PurchaseMemory(unlocked: true, trialStart: nil)), now: at(40)).state == .unlocked,
      "offline: a remembered unlock counts")
check(R.decide(facts(start: t0, reachable: true, mem: PurchaseMemory(unlocked: true, trialStart: t0)), now: at(40)).state == .trialOver,
      "online: a live answer wins over memory (refund)")

// Memory.
check(R.remember(facts(unlocked: true, start: t0)) == PurchaseMemory(unlocked: true, trialStart: t0), "memory: keeps the unlock and start")
check(R.remember(facts(reachable: false, mem: PurchaseMemory(unlocked: true, trialStart: t0))).unlocked, "memory: offline keeps the unlock")
check(!R.remember(facts(reachable: true, mem: PurchaseMemory(unlocked: true, trialStart: nil))).unlocked, "memory: online refund clears it")
check(R.remember(facts(start: at(3), mem: PurchaseMemory(unlocked: false, trialStart: t0))).trialStart == t0, "memory: start only moves earlier")

// Wire.
let w = R.wire(d0, unlockPrice: "$9.99", trialName: "7-day Trial", outcome: .done)
check(w["state"] as? String == "trial" && w["daysLeft"] as? Int == 7 && w["mayUse"] as? Bool == true, "wire: state and days")
check(w["price"] as? String == "$9.99" && w["trialName"] as? String == "7-day Trial", "wire: StoreKit's price and name")
check(w["outcome"] as? String == "done", "wire: outcome")
check(w["trialEndsMs"] as? Int == Int(at(7).timeIntervalSince1970 * 1000), "wire: trial end in ms")
let w2 = R.wire(before, unlockPrice: nil, trialName: nil)
check(w2["state"] as? String == "before_trial" && w2["price"] == nil && w2["outcome"] == nil, "wire: no price when unknown")
check(R.wire(over, unlockPrice: "", trialName: nil)["state"] as? String == "trial_over", "wire: trial_over")
check(R.pageScript.contains("purchase.js"), "page script loads purchase.js")
check(!R.pageScript.contains("\u{2014}"), "no em dash")

print("\(n - fails)/\(n) passed")
exit(fails == 0 ? 0 : 1)
SWIFT
cd "$TMP" && swiftc -O -o purchase PurchasePure.swift main.swift && ./purchase
