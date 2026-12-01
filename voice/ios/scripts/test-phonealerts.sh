#!/bin/bash
# Unit test of phone alerts (PhoneAlertsPure.swift, 2026-11-26), compiled alone for macOS: parsing
# the bridge's list, the priority filter, the cursor, dedupe, age, the setting, the title, the
# notification id, the poll URL and the page's cursor hand-over.
#   ios/scripts/test-phonealerts.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp "$IOS/native/App/App/PhoneAlertsPure.swift" "$TMP/"
cat > "$TMP/main.swift" <<'SWIFT'
import Foundation

var fails = 0
var n = 0
func check(_ ok: Bool, _ what: String) { n += 1; print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }
typealias P = PhoneAlertsPure

let now = 1_800_000_000.0
func a(_ id: String, _ ago: Double, _ p: Int = 2, from: String = "Bot") -> PhoneAlert {
    PhoneAlert(id: id, ts: now - ago, priority: p, text: "t " + id, sid: "s1", from: from)
}

// MARK: parse
let parsed = P.parse(["alerts": [
    ["id": "a", "ts": now - 5, "priority": 3, "text": "hi", "sid": "s1", "from": "Bot"],
    ["id": "b", "ts": now - 4, "text": "no priority"],
    ["id": "", "ts": now, "text": "x"],
    ["id": "c", "text": "no ts"],
    ["id": "d", "ts": now, "text": ""],
    ["id": "e", "ts": "soon", "text": "x"],
]])
check(parsed.map { $0.id } == ["a", "b"], "parse: bad entries dropped")
check(parsed[0] == PhoneAlert(id: "a", ts: now - 5, priority: 3, text: "hi", sid: "s1", from: "Bot"), "parse: fields kept")
check(parsed[1].priority == 1 && parsed[1].sid == "" && parsed[1].from == "", "parse: missing priority is 1, missing names empty")
check(P.parse([:]).isEmpty && P.parse(["alerts": "x"]).isEmpty, "parse: no list, nothing")

// MARK: pick
var pk = P.pick([a("b", 10), a("a", 20), a("low", 5, 1), a("zero", 5, 0), a("hi", 2, 3)], cursor: 0, seen: [], enabled: true, now: now)
check(pk.post.map { $0.id } == ["a", "b", "hi"], "pick: priority 2 and 3 only, oldest first")
check(pk.cursor == now - 2 && pk.seen == ["a", "b", "hi"], "pick: cursor and seen move past what is posted")
let again = P.pick([a("b", 10), a("a", 20), a("hi", 2, 3)], cursor: pk.cursor, seen: pk.seen, enabled: true, now: now)
check(again.post.isEmpty && again.cursor == pk.cursor, "pick: each alert once")
check(P.pick([a("x", 5)], cursor: 0, seen: ["x"], enabled: true, now: now).post.isEmpty, "pick: a seen id is never posted again")
check(P.pick([a("x", 50)], cursor: now - 10, seen: [], enabled: true, now: now).post.isEmpty, "pick: at or before the cursor (the page showed it): not posted")
check(P.pick([a("old", P.maxAgeS + 1)], cursor: 0, seen: [], enabled: true, now: now).post.isEmpty, "pick: older than 30 minutes: not posted")
let off = P.pick([a("x", 5)], cursor: 3, seen: ["y"], enabled: false, now: now)
check(off.post.isEmpty && off.cursor == 3 && off.seen == ["y"], "pick: setting off posts nothing and changes nothing")
let many = (0..<250).map { a("m\($0)", Double(300 - $0)) }
pk = P.pick(many, cursor: 0, seen: [], enabled: true, now: now)
check(pk.post.count == 250 && pk.seen.count == P.seenMax && pk.seen.last == "m249", "pick: seen keeps the newest 200")

// MARK: words, ids, url, merge
check(P.title(a("x", 1)) == "Bot" && P.title(a("x", 1, from: "  ")) == "An agent", "title: who, else a plain label")
check(P.identifier(a("x", 1)) == "ao.alert.x", "identifier: one per alert")
let u = P.pollURL(base: URL(string: "http://mac.example:8010/")!, cursor: 12.5)
check(u?.absoluteString == "http://mac.example:8010/api/alerts?since=12.500000", "poll URL")
check(P.merge(cursor: 10, page: 20) == 20 && P.merge(cursor: 10, page: 5) == 10 && P.merge(cursor: 10, page: nil) == 10
      && P.merge(cursor: 10, page: .nan) == 10, "merge: the cursor only moves forward")

print(fails == 0 ? "PASS (\(n) checks)" : "FAIL \(fails) of \(n)")
exit(fails == 0 ? 0 : 1)
SWIFT
swiftc -O -o "$TMP/test" "$TMP/PhoneAlertsPure.swift" "$TMP/main.swift" 2>&1 | grep -v "^$" || true
"$TMP/test"
