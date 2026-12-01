#!/bin/bash
# Unit test of Places (PlacesPure.swift, 2026-11-22), compiled alone for macOS: parsing the
# bridge's list, the region plan (start, stop, moved, foreign regions and the 20 cap), the
# radius floor, the fresh-fix accuracy, the event queue (repeats, age, cap, order), what a
# post's answer means, the event body (no coordinates), and the permission steps.
#   ios/scripts/test-places.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp "$IOS/native/App/App/PlacesPure.swift" "$TMP/"
cat > "$TMP/main.swift" <<'SWIFT'
import Foundation

var fails = 0
var n = 0
func check(_ ok: Bool, _ what: String) { n += 1; print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }
typealias P = PlacesPure

// MARK: parse
let raw: [[String: Any]] = [
    ["name": "trail", "lat": 10.1, "lon": 20.2, "radius_m": 150],
    ["name": "kitchen", "lat": 10, "lon": 20, "radius_m": 300.0],
    ["name": "trail", "lat": 1.0, "lon": 1.0],               // a second "trail": the first wins
    ["name": "bad lat", "lat": 95.0, "lon": 1.0],
    ["name": "no lon", "lat": 1.0],
    ["name": "", "lat": 1.0, "lon": 1.0],
    ["name": "flag", "lat": true, "lon": 1.0],
    ["name": "no radius", "lat": 10.0, "lon": 10.0],
]
let specs = P.parse(raw)
check(specs.map { $0.name } == ["kitchen", "no radius", "trail"], "parse: bad entries dropped, one per name, sorted")
check(specs.first { $0.name == "trail" }?.lat == 10.1 && specs.first { $0.name == "no radius" }?.radius == 150, "parse: values kept, radius defaults to 150")
let many = (0..<30).map { ["name": String(format: "p%02d", $0), "lat": 1.0, "lon": Double($0) / 100] as [String: Any] }
check(P.parse(many).count == 20 && P.parse(many).last?.name == "p19", "parse: at most 20, the same ones every time")

// MARK: identifiers
check(P.identifier("trail") == "ao.place.trail" && P.name(fromIdentifier: "ao.place.trail") == "trail", "identifier round trip")
check(P.name(fromIdentifier: "other.region") == nil && P.name(fromIdentifier: "ao.place.") == nil, "foreign regions are not ours")

// MARK: radius
check(P.radius(50, maxDistance: 1000) == 100 && P.radius(150, maxDistance: 1000) == 150 && P.radius(5000, maxDistance: 1000) == 1000, "radius: floor 100 m, ceiling the phone's maximum")
check(P.radius(150, maxDistance: -1) == 150, "radius: an unknown maximum (-1) does not cap to nothing")

// MARK: plan
let trail = PlaceSpec(name: "trail", lat: 10.1, lon: 20.2, radius: 150)
let kitchen = PlaceSpec(name: "kitchen", lat: 10.0, lon: 20.0, radius: 300)
var plan = P.plan(monitored: [:], wanted: [trail, kitchen])
check(plan.stop.isEmpty && plan.start.map { $0.name } == ["kitchen", "trail"], "plan: nothing yet, start both")
let mon: [String: PlaceSpec] = ["ao.place.trail": trail, "ao.place.kitchen": kitchen]
plan = P.plan(monitored: mon, wanted: [trail, kitchen])
check(plan == P.Plan(), "plan: already watching the same: nothing to do")
let moved = PlaceSpec(name: "trail", lat: 10.1001, lon: 20.2, radius: 150) // about 11 m north
plan = P.plan(monitored: mon, wanted: [moved, kitchen])
check(plan.stop == ["ao.place.trail"] && plan.start == [moved], "plan: a moved place is stopped and started again")
let wider = PlaceSpec(name: "trail", lat: 10.1, lon: 20.2, radius: 250)
plan = P.plan(monitored: mon, wanted: [wider, kitchen])
check(plan.stop == ["ao.place.trail"] && plan.start.map { $0.radius } == [250], "plan: a new radius is stopped and started again")
plan = P.plan(monitored: mon, wanted: [kitchen])
check(plan.stop == ["ao.place.trail"] && plan.start.isEmpty, "plan: a removed place is stopped")
plan = P.plan(monitored: mon, wanted: [])
check(plan.stop == ["ao.place.kitchen", "ao.place.trail"], "plan: Places emptied: every place of ours stopped")
let foreign = PlaceSpec(name: "x", lat: 0, lon: 0, radius: 0)
plan = P.plan(monitored: ["someone.else": foreign], wanted: [trail])
check(!plan.stop.contains("someone.else") && plan.start == [trail], "plan: a region not ours is never stopped")
var crowd: [String: PlaceSpec] = [:]
for i in 0..<18 { crowd["other.\(i)"] = foreign }
let wanted5 = (0..<5).map { PlaceSpec(name: "p\($0)", lat: 1, lon: Double($0), radius: 150) }
plan = P.plan(monitored: crowd, wanted: wanted5)
check(plan.start.count == 2, "plan: with 18 foreign regions only 2 of ours fit under iOS's 20")
let tiny = PlaceSpec(name: "tiny", lat: 1, lon: 1, radius: 20)
plan = P.plan(monitored: [:], wanted: [tiny], maxDistance: 1000)
check(plan.start.first?.radius == 100, "plan: a tiny radius goes to iOS as 100 m")
plan = P.plan(monitored: ["ao.place.tiny": PlaceSpec(name: "tiny", lat: 1, lon: 1, radius: 100)], wanted: [tiny], maxDistance: 1000)
check(plan == P.Plan(), "plan: the floored radius counts as the same (no restart every sync)")
check(abs(P.meters(10, 20, 10.001, 20) - 111.2) < 1, "meters: 0.001 degree of latitude is about 111 m")

// MARK: accuracy
check(P.accuracy(fixAgeSec: 30, horizontal: 42.4) == 42, "accuracy: a fresh fix's, rounded")
check(P.accuracy(fixAgeSec: 600, horizontal: 10) == nil, "accuracy: an old fix says nothing")
check(P.accuracy(fixAgeSec: nil, horizontal: 10) == nil && P.accuracy(fixAgeSec: 1, horizontal: -1) == nil, "accuracy: no fix or an invalid one: unknown")

// MARK: queue
let t0: Int64 = 1_800_000_000_000
var q: [PlaceEvent] = []
q = P.enqueue(q, PlaceEvent(place: "trail", kind: "enter", at: t0, accuracy: 30), nowMs: t0)
q = P.enqueue(q, PlaceEvent(place: "trail", kind: "enter", at: t0, accuracy: 30), nowMs: t0)
check(q.count == 1, "queue: an exact repeat is kept once")
q = P.enqueue(q, PlaceEvent(place: "trail", kind: "exit", at: t0 + 60_000, accuracy: nil), nowMs: t0 + 60_000)
q = P.enqueue(q, PlaceEvent(place: "kitchen", kind: "enter", at: t0 + 30_000, accuracy: nil), nowMs: t0 + 60_000)
check(q.map { $0.at } == [t0, t0 + 30_000, t0 + 60_000], "queue: in time order")
let later = t0 + P.maxEventAgeMs + 1
q = P.enqueue(q, PlaceEvent(place: "trail", kind: "enter", at: later, accuracy: nil), nowMs: later)
check(q.count == 3 && q.first?.at == t0 + 30_000, "queue: events older than three days go")
var big: [PlaceEvent] = []
for i in 0..<70 { big = P.enqueue(big, PlaceEvent(place: "p", kind: i % 2 == 0 ? "enter" : "exit", at: t0 + Int64(i) * 1000, accuracy: nil), nowMs: t0 + 70_000) }
check(big.count == 50 && big.first?.at == t0 + 20_000, "queue: the newest 50 are kept")

// MARK: outcome
check(P.outcome(status: 0, networkError: true) == .retry && P.outcome(status: 200, networkError: true) == .retry, "post: no answer (off the tailnet): retry")
check(P.outcome(status: 200, networkError: false) == .sent && P.outcome(status: 204, networkError: false) == .sent, "post: 2xx: sent")
check(P.outcome(status: 503, networkError: false) == .retry && P.outcome(status: 429, networkError: false) == .retry && P.outcome(status: 408, networkError: false) == .retry, "post: busy or failing bridge: retry")
check(P.outcome(status: 400, networkError: false) == .drop && P.outcome(status: 404, networkError: false) == .drop, "post: refused for good: dropped")

// MARK: body
let b = P.body(PlaceEvent(place: "trail", kind: "enter", at: t0, accuracy: 35), device: "dev-1")
check(b["place"] as? String == "trail" && b["kind"] as? String == "enter" && b["at"] as? Int64 == t0 && b["accuracy_m"] as? Double == 35 && b["device"] as? String == "dev-1", "body: place, kind, time, accuracy, device")
check(Set(b.keys) == ["device", "place", "kind", "at", "accuracy_m"], "body: no coordinates, nothing else")
check(P.body(PlaceEvent(place: "trail", kind: "exit", at: t0, accuracy: nil), device: "d")["accuracy_m"] == nil, "body: unknown accuracy left out")

// MARK: permission steps
check(P.authWord(0) == "notDetermined" && P.authWord(3) == "always" && P.authWord(4) == "whenInUse" && P.authWord(2) == "denied", "auth words")
check(P.nextAsk("notDetermined") == .whenInUse && P.nextAsk("whenInUse") == .always, "turning Places on: while in use first, then Always")
check(P.nextAsk("always") == .none && P.nextAsk("denied") == .none && P.nextAsk("restricted") == .none, "nothing to ask when already Always, or refused (iOS Settings only)")

print(fails == 0 ? "PASS (\(n) checks)" : "FAIL \(fails) of \(n)")
exit(fails == 0 ? 0 : 1)
SWIFT
swiftc -O -o "$TMP/test" "$TMP/PlacesPure.swift" "$TMP/main.swift" 2>&1 | grep -v "^$" || true
"$TMP/test"
