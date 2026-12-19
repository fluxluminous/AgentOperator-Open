#!/bin/bash
# Unit test of ButtonActionsPure.swift (the one button catalogue: Bluetooth button pickers and the
# Action button's slots), compiled on its own with a test main (macOS, swiftc; no Xcode project,
# no simulator). Then the parity check: the table, the defaults and every action's places must be
# the same as voice/web/buttonactions.js (needs node).
#   ios/scripts/test-buttonactions.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
{
    cat "$IOS/native/App/App/ButtonActionsPure.swift"
    cat <<'SWIFT'
var fails = 0
func check(_ ok: Bool, _ what: String) { print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }

let all = ButtonActions.all
check(all.count >= 25, "the table parses (\(all.count) actions)")
check(Set(all.map(\.id)).count == all.count, "ids are unique")
let need = ["talk", "toggle", "send", "sendQuiet", "cancel", "text", "stop", "repeat", "pin1", "pin2", "pin3", "operator", "lastSpoke", "next", "prev", "handsfree", "micoff", "flashlight", "none"]
check(need.allSatisfy { ButtonActions.action($0) != nil }, "every action he asked for is there")
check(all.allSatisfy { ["yes", "switch", "no"].contains($0.locked) }, "each says whether it works locked")
check(all.filter { $0.locked != "yes" }.allSatisfy { $0.note.count > 20 }, "each that cannot (or needs the switch) says so in words")
check(ButtonActions.allowed("talk", "hold") && !ButtonActions.allowed("talk", "press"), "hold to talk: hold only")
check(ButtonActions.allowed("toggle", "press") && !ButtonActions.allowed("toggle", "hold"), "tap to start: press only")
check(!ButtonActions.allowed("flashlight", "press") && !ButtonActions.allowed("flashlight", "hold") && ButtonActions.slot("flashlight") != nil,
      "flashlight: the Action button's Shortcut only")
check(!ButtonActions.allowed("none", "press") && !ButtonActions.allowed(nil, "hold") && !ButtonActions.allowed("fly", "press"), "nothing, nil and unknown: not an action")
check(["send", "sendQuiet", "cancel", "text"].allSatisfy { ButtonActions.action($0)?.dictation == true }, "the four dictation actions are marked")
check(ButtonActions.action("text")?.locked == "no" && ButtonActions.action("handsfree")?.locked == "no" && ButtonActions.action("micoff")?.locked == "no",
      "text field, hands-free and mic: need the app open")
check(ButtonActions.action("cancel")?.locked == "yes" && ButtonActions.action("sendQuiet")?.locked == "yes" && ButtonActions.action("next")?.locked == "yes",
      "cancel, send silently and next pinned agent: also locked")

// Defaults
var d = ButtonActions.defaults(keys: ["ptt", "ch_up", "ch_down"], main: "ptt")
check(d["ptt"] == ButtonPair(press: nil, hold: "talk") && d["ch_up"] == ButtonPair(press: "playPrev", hold: "speedDown", presses: ["2": "msgPrev"]) && d["ch_down"] == ButtonPair(press: "playNext", hold: "speedUp", presses: ["2": "msgNext"]),
      "the SMART: hold to talk, Left goes back (hold: slower), Right skips forward (hold: faster) (2026-11-19)")
check(ButtonActions.defaultPress(2, role: "side") == nil && ButtonActions.defaultPress(5, role: "side") == nil && ButtonActions.defaultPress(2) == "nextUrgent",
      "side keys: every count from 2 up is Nothing by default; a talk button's double press: pinned agent 1")
check(ButtonActions.allowed("speedUp", "press") && ButtonActions.allowed("speedDown", "hold"), "speed steps: on a press or a hold")
d = ButtonActions.defaults(keys: ["ptt"], main: "ptt")
check(d == ["ptt": ButtonPair(press: nil, hold: "talk")], "one button: as before (hold to talk only)")
d = ButtonActions.defaults(keys: ["a", "b", "c", "e"], main: nil)
check(d["a"]?.hold == "talk" && d["b"]?.press == "playPrev" && d["c"]?.press == "playNext" && d["e"] == ButtonPair(press: nil, hold: nil), "no main: the first talks; a fourth does nothing")

// Slots
check(ButtonActions.slotOrder == ["current", "agent", "pin", "lastSpoke", "operator", "flashlight", "stop", "repeat", "cancel"], "slot kinds in order")
check(ButtonActions.slot("stop")?.word == "Stop" && ButtonActions.slot("operator")?.agent == true, "slot words and agents")

print(ButtonActions.parityLine())
print(fails == 0 ? "PASS" : "FAILED \(fails)")
exit(fails == 0 ? 0 : 1)
SWIFT
} > "$TMP/main.swift"
xcrun swiftc -O -o "$TMP/t" "$TMP/main.swift"
"$TMP/t" | tee "$TMP/out.txt"
SWIFT_PARITY="$(grep '^PARITY ' "$TMP/out.txt")"
JS_PARITY="$(cd "$IOS/../web" && node --input-type=module -e 'import { parityLine } from "./buttonactions.js"; console.log(parityLine());')"
if [ "$SWIFT_PARITY" = "$JS_PARITY" ]; then
    echo "ok   the catalogue, its places and the defaults: Swift and buttonactions.js agree"
else
    echo "FAIL Swift and buttonactions.js disagree"
    echo "  swift: $SWIFT_PARITY"
    echo "  js:    $JS_PARITY"
    exit 1
fi
