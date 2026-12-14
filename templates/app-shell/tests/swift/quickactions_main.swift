import Foundation
// Compiled with QuickActionsPure.swift.

var fails = 0
func check(_ ok: Bool, _ what: String) { print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }

let a = QuickAction.from(type: "new-photo", userInfo: ["route": "#/new?mode=camera", "n": 3])!
check(a.userInfo == ["route": "#/new?mode=camera"], "only string userInfo values pass")
check((a.payload["route"] as? String) == "#/new?mode=camera", "payload carries the route")
check(QuickAction.from(type: "", userInfo: nil) == nil, "an empty type is no action")
check(QuickAction(type: "t").payload["route"] == nil, "no route when none was given")

// Cold launch: no page listener yet, so it is held until the page asks, once.
let inbox = QuickActionInbox()
check(inbox.deliver(a, now: 100) == false, "cold: nobody listens, held")
check(inbox.take(now: 101) == a, "the page's take() gets the held action")
check(inbox.take(now: 102) == nil, "and only once")

// Too late: a page that asks long after the tap does not act on it.
inbox.deliver(a, now: 100)
check(inbox.take(now: 100 + QuickActionInbox.holdS + 1) == nil, "an action held past holdS is dropped")
check(inbox.take(now: 100 + QuickActionInbox.holdS + 2) == nil, "and stays gone")

// His last tap wins while held.
let b = QuickAction(type: "today")
inbox.deliver(a, now: 200); inbox.deliver(b, now: 201)
check(inbox.take(now: 202) == b, "a newer held action replaces an older one")

// Warm: the page listens, it gets it now and nothing stays held.
var got: [QuickAction] = []
inbox.emit = { got.append($0); return true }
inbox.deliver(a, now: 300)
check(inbox.deliver(b, now: 301) == true, "warm: the listener takes it")
check(got == [a, b], "the listener got both, in order")
check(inbox.take(now: 302) == nil, "nothing held after a live delivery")

// Listener gone (page reloading): held again.
inbox.emit = { _ in false }
inbox.deliver(a, now: 400)
check(inbox.take(now: 401) == a, "no listener: held for the reloaded page")

print(fails == 0 ? "ALL OK" : "\(fails) FAILED")
exit(fails == 0 ? 0 : 1)
