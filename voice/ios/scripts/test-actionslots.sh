#!/bin/bash
# Unit test of ActionSlotsPure.swift (the Action button's slots and press cycle), compiled on
# its own with a test main (macOS). Then the parity check: the slot kinds, limits and defaults
# must be the same in voice/web/actionslots.js (needs node).
#   ios/scripts/test-actionslots.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
{
    cat "$IOS/native/App/App/ButtonActionsPure.swift" # the slot kinds' labels and words (the one button catalogue)
    cat "$IOS/native/App/App/ActionSlotsPure.swift"
    cat <<'SWIFT'
var fails = 0
func check(_ ok: Bool, _ what: String) { print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }
typealias E = SlotCycle.Effect

// The default list, resolved: Current agent = A, Pinned agent 1 = B, Flashlight.
let abf = [ActionSlot(.current, sid: "A", name: "Operator"), ActionSlot(.pin, n: 1, sid: "B", name: "AtlasBot"), ActionSlot(.flashlight)]

// 1. One press, speak, press: sent to slot 1
var c = SlotCycle(settleMs: 1500, guardMs: 1500)
var s = c.press(at: 0, slots: abf, shortcut: true)
check(s.result == .recording && s.effects == [E.select(0)] && s.n == 1 && c.phase == .listening(0), "press 1: slot 1 is said and listens")
c.speech()
check(c.phase == .spoke(0), "he speaks: the recording is his message")
s = c.press(at: 6000, slots: abf, shortcut: true)
check(s.result == .sent && s.effects == [E.send] && c.phase == .idle, "press after speech: stop and send")
s = c.press(at: 6800, slots: abf, shortcut: true)
check(s.result == .ignored && s.effects.isEmpty && c.phase == .idle, "press right after a send: ignored")
s = c.press(at: 7501, slots: abf, shortcut: true)
check(s.result == .recording && s.n == 1, "after the guard: a new cycle from slot 1")
c.reset()

// 2. Cycling before speech, and wrap-around
c = SlotCycle()
_ = c.press(at: 0, slots: abf, shortcut: true)
s = c.press(at: 1200, slots: abf, shortcut: true)
check(s.result == .recording && s.effects == [E.drop, E.select(1)] && s.n == 2 && c.phase == .listening(1), "press 2 before speech: slot 1's recording dropped, slot 2 listens")
s = c.press(at: 5000, slots: abf, shortcut: true)
check(s.result == .flashlight && s.effects == [E.drop, E.select(2)] && c.phase == .lit(2), "press 3 (any time before speech): flashlight, answered at once")
s = c.press(at: 6000, slots: abf, shortcut: true)
check(s.result == .flashlight && s.effects == [E.select(0)] && c.phase == .listening(0) && s.n == 4,
      "press 4 within the settle time: wraps to slot 1 and answers flashlight again (the torch goes back)")
c.speech()
s = c.press(at: 9000, slots: abf, shortcut: true)
check(s.result == .sent, "then speech and a press: sent")

// 3. The flashlight kept: no press for the settle time
c = SlotCycle()
_ = c.press(at: 0, slots: abf, shortcut: true)
_ = c.press(at: 1000, slots: abf, shortcut: true)
s = c.press(at: 2000, slots: abf, shortcut: true)
check(s.result == .flashlight && c.deadline == 3500, "flashlight slot: deadline at the settle time")
check(c.tick(at: 3499) == nil && c.phase == .lit(2), "before the deadline: nothing")
check(c.tick(at: 3500) == nil && c.phase == .idle, "settled: the torch stays, the cycle is over (nothing more to run)")
s = c.press(at: 4000, slots: abf, shortcut: true)
check(s.result == .recording && s.effects == [E.select(0)] && s.n == 1, "a press after it settled: slot 1, the torch is left alone")
c.reset()
_ = c.press(at: 0, slots: abf, shortcut: true)
_ = c.press(at: 1000, slots: abf, shortcut: true)
_ = c.press(at: 2000, slots: abf, shortcut: true)
s = c.press(at: 3600, slots: abf, shortcut: true) // the host's timer never ran (app suspended)
check(s.result == .recording && s.n == 1, "late press with a lost timer: same as after the settle")

// 4. Without the Shortcut (the app's own Talk button, the Lock Screen control): flashlight skipped
c = SlotCycle()
_ = c.press(at: 0, slots: abf, shortcut: false)
_ = c.press(at: 1000, slots: abf, shortcut: false)
s = c.press(at: 2000, slots: abf, shortcut: false)
check(s.result == .recording && s.effects == [E.drop, E.select(0)], "no Shortcut: press 3 wraps to slot 1, never flashlight")
check(ActionSlots.usable(abf, shortcut: false) == [0, 1] && ActionSlots.usable(abf, shortcut: true) == [0, 1, 2], "usable slots with and without the Shortcut")

// 5. Action slots settle, then run
let acts = [ActionSlot(.current, sid: "A", name: "Operator"), ActionSlot(.stop), ActionSlot(.repeat), ActionSlot(.cancel)]
c = SlotCycle(settleMs: 1200)
_ = c.press(at: 0, slots: acts, shortcut: true)
s = c.press(at: 1000, slots: acts, shortcut: true)
check(s.result == .selected && s.effects == [E.drop, E.select(1)] && c.phase == .pending(1) && c.deadline == 2200, "action slot: selected, said, nothing recorded, runs at the settle time")
check(c.tick(at: 2000) == nil, "not yet")
var t = c.tick(at: 2200)
check(t?.effects == [E.run(1)] && c.phase == .idle, "settled: the action runs")
check(c.tick(at: 5000) == nil, "and only once")
c.reset()
_ = c.press(at: 0, slots: acts, shortcut: true)
_ = c.press(at: 1000, slots: acts, shortcut: true)
s = c.press(at: 2000, slots: acts, shortcut: true)
check(s.result == .selected && s.effects == [E.select(2)] && c.deadline == 3200, "a press before it settles: the next action, the first never ran")
s = c.press(at: 3000, slots: acts, shortcut: true)
check(s.effects == [E.select(3)], "and the next")
s = c.press(at: 4000, slots: acts, shortcut: true)
check(s.result == .recording && s.effects == [E.select(0)] && s.n == 5, "wraps from the last action to slot 1")
c.reset()
_ = c.press(at: 0, slots: acts, shortcut: true)
_ = c.press(at: 1000, slots: acts, shortcut: true)
s = c.press(at: 2300, slots: acts, shortcut: true)
check(s.result == .recording && s.n == 1 && c.phase == .listening(0), "a press after a settle whose timer was lost: a new cycle; the stale action does not run late")
check(c.tick(at: 2400) == nil, "no stale run")
// An action first in the list: one press, no recording
let stopFirst = [ActionSlot(.stop), ActionSlot(.current, sid: "A", name: "Operator")]
c = SlotCycle()
s = c.press(at: 0, slots: stopFirst, shortcut: true)
check(s.result == .selected && s.effects == [E.select(0)], "an action in slot 1: one press selects it")
t = c.tick(at: 1500)
check(t?.effects == [E.run(0)], "and it runs")

// 6. Nothing said: the host cancels by itself; a recording that ends by itself
c = SlotCycle()
_ = c.press(at: 0, slots: abf, shortcut: true)
c.ended(sent: false, at: 8000)
check(c.phase == .idle, "nothing said: cancelled by itself")
s = c.press(at: 8100, slots: abf, shortcut: true)
check(s.result == .recording && s.n == 1, "a press right after that cancel starts over (no guard)")
c.speech()
c.ended(sent: true, at: 15000)
s = c.press(at: 15400, slots: abf, shortcut: true)
check(s.result == .ignored, "a press racing an automatic send: ignored")
c.ended(sent: true, at: 99999)
check(c.sentAt == 15000, "ended with nothing open changes nothing")

c.reset(sentAt: 20000)
check(c.press(at: 20500, slots: abf, shortcut: true).result == .ignored, "reset after a send made another way: the guard applies")
c.reset()
check(c.press(at: 20600, slots: abf, shortcut: true).result == .recording, "reset after a send was taken back: no guard")

// 7. One slot only: a second press before speech cancels (as the old double press)
let one = [ActionSlot(.current, sid: "A", name: "Operator")]
c = SlotCycle()
_ = c.press(at: 0, slots: one, shortcut: true)
s = c.press(at: 900, slots: one, shortcut: true)
check(s.result == .cancelled && s.effects == [E.cancel] && c.phase == .idle, "one slot: press, press = cancel")
s = c.press(at: 1000, slots: one, shortcut: true)
check(s.result == .recording, "then a press records again")
let torch = [ActionSlot(.flashlight)]
c = SlotCycle()
s = c.press(at: 0, slots: torch, shortcut: true)
check(s.result == .flashlight && s.effects == [E.select(0)], "only the flashlight: press toggles")
s = c.press(at: 800, slots: torch, shortcut: true)
check(s.result == .flashlight && s.effects.isEmpty, "and each further press toggles it")
c = SlotCycle()
s = c.press(at: 0, slots: torch, shortcut: false)
check(s.result == .failed && s.effects == [E.none] && c.phase == .idle, "nothing usable: failed, with the failure cue")

// 8. Skips: agents without a session, the same session twice
let gaps = [ActionSlot(.current, sid: "A", name: "Operator"), ActionSlot(.pin, n: 1, sid: "A", name: "Operator"),
            ActionSlot(.pin, n: 2), ActionSlot(.agent, key: "p:writer", sid: "G", name: "WriterBot"), ActionSlot(.lastSpoke, sid: "")]
check(ActionSlots.usable(gaps, shortcut: true) == [0, 3], "same session twice and missing sessions are skipped")
c = SlotCycle()
_ = c.press(at: 0, slots: gaps, shortcut: true)
s = c.press(at: 1000, slots: gaps, shortcut: true)
check(s.effects == [E.drop, E.select(3)], "press 2 lands on the next usable slot")
s = c.press(at: 2000, slots: gaps, shortcut: true)
check(s.effects == [E.drop, E.select(0)], "and wraps")

// 9. A start that failed keeps the place; the list changing under the cycle
c = SlotCycle()
_ = c.press(at: 0, slots: acts, shortcut: true)
c.startFailed(at: 300)
check(c.phase == .passed(0) && c.deadline == 1800 && !c.recording, "mic refused: not recording, the place is kept")
s = c.press(at: 1200, slots: acts, shortcut: true)
check(s.result == .selected && s.effects == [E.select(1)], "a press soon after: the next slot (no drop), so actions stay reachable")
c.reset()
_ = c.press(at: 0, slots: acts, shortcut: true)
c.startFailed(at: 300)
s = c.press(at: 5000, slots: acts, shortcut: true)
check(s.result == .recording && s.n == 1, "a press later: slot 1 again")
c.reset()
_ = c.press(at: 0, slots: abf, shortcut: true)
_ = c.press(at: 1000, slots: abf, shortcut: true) // on slot 2 of 3
s = c.press(at: 2000, slots: one, shortcut: true) // the owner removed slots meanwhile
check(s.effects == [E.drop, E.select(0)] && c.phase == .listening(0), "list shortened mid-cycle: the next press wraps safely")
c.reset()
_ = c.press(at: 0, slots: abf, shortcut: true)
s = c.press(at: 1000, slots: [], shortcut: true)
check(s.result == .cancelled && s.effects == [E.cancel] && c.phase == .idle, "nothing usable any more while recording: cancelled")

// 10. Slot list: parsing, defaults, limits, edits by the page
check(ActionSlots.parse(nil) == ActionSlots.defaults && ActionSlots.parse([[String: Any]]()) == ActionSlots.defaults, "no list: the defaults")
check(ActionSlots.defaults.map(\.identity) == ["current", "pin:1", "flashlight"], "defaults: Current agent, Pinned agent 1, Flashlight")
let raw: [[String: Any]] = [
    ["kind": "pin", "n": 2, "sid": "B", "name": "AtlasBot", "voice": "af_sky", "speed": 9],
    ["kind": "nonsense"], ["kind": "pin", "n": 2], ["kind": "pin", "n": 0], ["kind": "agent"],
    ["kind": "agent", "key": "p:operator", "sid": "A", "name": "Operator"],
    ["kind": "flashlight", "sid": "zz"], ["kind": "flashlight"], ["kind": "stop"], ["kind": "repeat"], ["kind": "cancel"], ["kind": "current"],
]
let parsed = ActionSlots.parse(raw)
check(parsed.map(\.identity) == ["pin:2", "agent:p:operator", "flashlight", "stop", "repeat", "cancel"], "parse: unknown and bad dropped, duplicates once, at most six (\(parsed.map(\.identity)))")
check(parsed[0].sid == "B" && parsed[0].speed == 2 && parsed[0].voice == "af_sky" && parsed[2].sid == nil, "parse: agent fields kept and clamped; actions carry no session")
check(ActionSlots.parse(parsed.map(\.plain)) == parsed, "plain round trip")
check(parsed[0].spoken == "AtlasBot" && parsed[2].spoken == "Flashlight", "what is said: the agent's name, the action's word")
check(SlotKind.allCases.allSatisfy { $0.isAgent == $0.word.isEmpty }, "every action has a word; agents say their own name")

// 11. At the press the app's own facts win over the page's last sync
let synced = [ActionSlot(.current, sid: "A", name: "Operator", voice: "v", speed: 1.2), ActionSlot(.pin, n: 1, sid: "B", name: "AtlasBot"),
              ActionSlot(.pin, n: 3, sid: "Z", name: "Stale"), ActionSlot(.agent, key: "p:g", sid: "G", name: "WriterBot"), ActionSlot(.flashlight)]
var res = ActionSlots.resolve(synced, current: ("C", "TrailBot"), pins: [("P1", "Pinned one", "pv", 1.1), ("P2", "Pinned two", nil, nil)])
check(res[0].sid == "C" && res[0].name == "TrailBot" && res[0].voice == nil, "current agent: the app's talk target now (the old session's voice is not kept)")
check(res[1].sid == "P1" && res[1].name == "Pinned one" && res[1].voice == "pv", "pinned agent 1: the app's own pin list")
check(res[2].sid == nil, "a pin the app does not have: no session (skipped)")
check(res[3] == synced[3] && res[4] == synced[4], "a named agent and actions are as synced")
res = ActionSlots.resolve(synced, current: (nil, nil), pins: [])
check(res == synced, "the app knows nothing more: as synced")
res = ActionSlots.resolve(synced, current: ("A", "Operator"), pins: [])
check(res[0].voice == "v", "same session: its voice is kept")

// Parity line for the page (compared with actionslots.js below)
let kinds = SlotKind.allCases.map { "\($0.rawValue)|\($0.isAgent)|\($0.shortcutOnly)|\($0.label)|\($0.word)" }.joined(separator: ";")
print("PARITY kinds=\(kinds) max=\(ActionSlots.maxSlots) maxPin=\(ActionSlots.maxPin) defaults=\(ActionSlots.defaults.map(\.identity).joined(separator: ","))")

print(fails == 0 ? "PASS" : "FAILED \(fails)")
exit(fails == 0 ? 0 : 1)
SWIFT
} > "$TMP/main.swift"
xcrun swiftc -O -o "$TMP/t" "$TMP/main.swift"
"$TMP/t" | tee "$TMP/out.txt"
SWIFT_PARITY="$(grep '^PARITY ' "$TMP/out.txt")"
JS_PARITY="$(cd "$IOS/../web" && node --input-type=module -e '
import { KINDS, MAX_SLOTS, MAX_PIN, DEFAULT_SLOTS, slotValue } from "./actionslots.js";
const kinds = Object.entries(KINDS).map(([k, v]) => `${k}|${v.agent}|${Boolean(v.shortcutOnly)}|${v.label}|${v.word}`).join(";");
console.log(`PARITY kinds=${kinds} max=${MAX_SLOTS} maxPin=${MAX_PIN} defaults=${DEFAULT_SLOTS.map(slotValue).join(",")}`);
')"
if [ "$SWIFT_PARITY" = "$JS_PARITY" ]; then
    echo "ok   slot kinds, limits and defaults: Swift and actionslots.js agree"
else
    echo "FAIL Swift and actionslots.js disagree"
    echo "  swift: $SWIFT_PARITY"
    echo "  js:    $JS_PARITY"
    exit 1
fi
