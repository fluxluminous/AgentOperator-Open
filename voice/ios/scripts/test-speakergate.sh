#!/bin/bash
# The one speaker gate on the phone (SpeakerGatePure.swift), 2026-11-30: his AirPods came out in
# the shower, "Play on this phone" was never pressed, and the operator's [attention] message
# played out loud. Two parts:
#  1. The decision, compiled alone for macOS: hold on headset -> speaker, no expiry, only his
#     choice (phone, or a dictated send said after the hold began) or the headset back ends it,
#     a touch is not a choice, 8:34 to 8:44 AM replayed.
#  2. Every sound start in the app's Swift sources (AVAudioPlayer / AVAudioPlayerNode play(),
#     AudioServicesPlaySystemSound of a sound) asks SpeakerGuard.shared.allows earlier in its
#     function, or carries "speaker-gate: exempt (why)" on its line. A new path fails here.
#   ios/scripts/test-speakergate.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
APP="$IOS/native/App/App"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp "$APP/SpeakerGatePure.swift" "$TMP/"
cat > "$TMP/main.swift" <<'SWIFT'
import Foundation

var fails = 0
var n = 0
func check(_ ok: Bool, _ what: String) { n += 1; print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }

// 8:34 to 8:44 AM, Mon 2026-11-30 (his client.log), replayed.
var g = SpeakerGate()
check(g.route(.headset, headsetBefore: false, now: 0) == .none, "AirPods in: nothing")
check(g.allows(.headset), "AirPods: everything plays")
check(g.route(.builtin, headsetBefore: true, now: 100) == .hold, "8:34:28 device gone, output the speaker: hold")
check(!g.allows(.builtin), "held: nothing starts on the speaker")
check(g.choose("tap") == .none && g.holding, "8:35:08 a swipe on the page is not a choice")
check(g.choose("key") == .none && g.choose("typed") == .none && g.holding, "a key, typed text: not a choice")
check(!g.allows(.builtin), "8:35:13 the shell's voice asks: refused")
check(!g.allows(.builtin), "8:36:52 the operator's [attention] reply asks: refused")
check(g.route(.builtin, headsetBefore: false, now: 800) == .none && g.holding, "11 minutes later, another speaker report: still held (no expiry)")
check(!g.allows(.builtin), "no expiry: 10 minutes and more, still refused")
check(g.route(.headset, headsetBefore: false, now: 1000) == .release("headset"), "8:44:49 AirPods back: released")
check(g.allows(.headset) && !g.accepted, "back on the AirPods: plays, no choice remembered")

// His choices.
g = SpeakerGate()
_ = g.route(.headset, now: 0)
_ = g.route(.builtin, now: 10)
check(g.holding, "headset gone (route only, headsetBefore from the last route): hold")
check(g.choose("phone") == .release("phone"), "Play on this phone: released")
check(g.allows(.builtin) && g.accepted, "the speaker is his choice now")
check(g.route(.builtin, headsetBefore: true, now: 20) == .none, "accepted: another loss report does not hold")
_ = g.route(.headset, now: 30)
check(!g.accepted, "a headset back clears the choice")
check(g.route(.builtin, headsetBefore: true, now: 40) == .hold, "and the next loss holds again")
check(g.choose("voice", saidAt: 35) == .none && g.holding, "words said before the hold (a kept recording sent later): still held")
check(g.choose("voice", saidAt: 45) == .release("voice"), "a dictated send said after the hold: released")
check(g.allows(.builtin), "then the speaker plays")

// Voice with no hold: nothing remembered.
g = SpeakerGate()
_ = g.route(.headset, now: 0)
check(g.choose("voice", saidAt: 1) == .none && !g.accepted, "a send with no hold changes nothing")
check(g.route(.builtin, headsetBefore: true, now: 2) == .hold, "the next loss still holds")

// Not the speaker: never held.
g = SpeakerGate()
_ = g.route(.headset, now: 0)
check(g.route(.other, headsetBefore: true, now: 1) == .none && !g.holding, "headset to nothing (between routes): no hold")
check(g.route(.builtin, headsetBefore: false, now: 2) == .none, "then the speaker with no headset just before: no hold")
g = SpeakerGate()
_ = g.route(.headset, now: 0)
_ = g.route(.builtin, now: 1)
check(g.allows(.headset) && g.allows(.other), "held, but the output is a headset or other: plays")

// Speaker from launch: nothing holds. The switch off: nothing holds.
g = SpeakerGate()
check(g.route(.builtin, headsetBefore: false, now: 0) == .none && g.allows(.builtin), "speaker from the start: plays")
g = SpeakerGate()
_ = g.route(.headset, now: 0)
check(g.route(.builtin, headsetBefore: true, now: 1, guardOn: false) == .none && g.allows(.builtin), "routeGuard off: no hold")

// Every producer has a line in the list.
check(SpeakerPaths.producers.count >= 11, "the sound paths are listed (\(SpeakerPaths.producers.count))")

// The loops by route and driving mode (CueLoud, 2026-11-30; the page's cueplan.js, same table).
for p in ["Headphones", "BluetoothA2DPOutput", "BluetoothHFP", "BluetoothLE", "USBAudio"] { check(CueLoud.route([p]) == .headset, "\(p): a headset") }
for p in ["Speaker", "Receiver", "CarAudio", "AirPlay", "LineOut"] { check(CueLoud.route([p]) == .open, "\(p): a loudspeaker the mic hears") }
check(CueLoud.route(["Speaker", "BluetoothHFP"]) == .headset, "a headset among the outputs wins")
check(CueLoud.route([]) == .unknown && CueLoud.route(["HDMI"]) == .unknown, "nothing or unknown: unknown")
let L = CueLoud.listeningDrivingDb, T = CueLoud.thinkingSpeakerDb, D = CueLoud.thinkingDrivingDb
check(L == 6 && T == 6 && D == 6, "about +6 dB to start")
let table: [(CueLoop, CueRoute, Bool, Bool, Double)] = [
    (.listening, .headset, false, true, 0), (.listening, .headset, true, true, L),
    (.listening, .open, false, false, 0), (.listening, .open, true, false, 0),
    (.listening, .unknown, false, true, 0), (.listening, .unknown, true, true, 0),
    (.thinking, .headset, false, true, 0), (.thinking, .headset, true, true, D),
    (.thinking, .open, false, true, T), (.thinking, .open, true, true, T),
    (.thinking, .unknown, false, true, 0), (.thinking, .unknown, true, true, D),
]
for (loop, route, driving, play, db) in table {
    let p = CueLoud.plan(loop, route: route, driving: driving)
    check(p.play == play && p.gainDb == db, "\(loop) \(route) driving=\(driving): play \(play), +\(db) dB")
}
check(CueLoud.plan(.thinking, route: .open, driving: false, thinkingDb: 9).gainDb == 9, "the thinking tunable")
check(CueLoud.plan(.listening, route: .headset, driving: true, listeningDb: 40).gainDb == 30, "tunables clamp at 30 dB")
check(CueLoud.plan(.listening, route: .headset, driving: true, listeningDb: -2).gainDb == 0, "and at 0")
check(CueLoud.plan(.thinking, route: .headset, driving: true, thinkingDb: .nan).gainDb == D, "a bad tunable: the default")

print("\(n - fails)/\(n) passed")
exit(fails == 0 ? 0 : 1)
SWIFT
cd "$TMP"
nice -n 19 swiftc -O -o gate main.swift SpeakerGatePure.swift 2>&1 | grep -v "^$" || true
./gate

# 2. The static scan of every sound start.
python3 - "$APP" <<'PY'
import os, re, sys
app = sys.argv[1]
start = re.compile(r'(\.play\(\)|AudioServicesPlaySystemSound\()')
not_sound = re.compile(r'kSystemSoundID_Vibrate|AudioServicesPlaySystemSound\((1519|1521)\)')
bad = []
seen = 0
for f in sorted(os.listdir(app)):
    if not f.endswith('.swift') or f.endswith('Pure.swift') or f in ('SpeakerGate.swift',):
        continue
    lines = open(os.path.join(app, f)).read().split('\n')
    for i, line in enumerate(lines):
        code = line.split('//')[0]
        if not start.search(code) or not_sound.search(code):
            continue
        if 'el.play()' in code or '.catch(' in code:  # the shell's injected JavaScript
            continue
        seen += 1
        if 'speaker-gate: exempt (' in line:
            continue
        j = i
        while j > 0 and not re.search(r'\bfunc \w+', lines[j]):
            j -= 1
        if 'SpeakerGuard.shared.allows(' in '\n'.join(lines[j:i + 1]):
            continue
        bad.append(f'{f}:{i + 1}: {line.strip()}')
print(f'sound starts checked: {seen}')
if bad:
    print('FAIL sound starts with no speaker gate:')
    for b in bad:
        print('  ' + b)
    sys.exit(1)
print('ok   every sound start asks the speaker gate')
PY
# The VoiceCore player and the floor ask it too.
grep -q 'SpeakerGuard.shared.allows("voicecore:' "$APP/AgentAudio.swift" || { echo "FAIL NativeAudio.play has no gate"; exit 1; }
grep -q 'SpeakerGuard.shared.allows("floor:' "$APP/SpeechOwner.swift" || { echo "FAIL SpeechOwner.claim has no gate"; exit 1; }
grep -q 'SpeakerGuard.shared.choose("voice"' "$APP/PushToTalkLink.swift" || { echo "FAIL a native send is not his choice"; exit 1; }
echo "ok   VoiceCore, the floor and native sends are wired"
# The page's twin (web/cueplan.js) has the same port sets and the same numbers.
python3 - "$APP/SpeakerGatePure.swift" "$IOS/../web/cueplan.js" <<'PY'
import re, sys
sw, js = open(sys.argv[1]).read(), open(sys.argv[2]).read()
def swset(name): return set(re.findall(r'"(\w+)"', re.search(name + r': Set<String> = \[([^\]]*)\]', sw).group(1)))
def jsset(name): return set(re.findall(r'"(\w+)"', re.search(name + r' = new Set\(\[([^\]]*)\]', js).group(1)))
ok = swset('personalPorts') == jsset('PERSONAL_PORTS') and swset('openPorts') == jsset('OPEN_PORTS')
for a, b in [('thinkingSpeakerDb', 'thinkingSpeakerDb'), ('thinkingDrivingDb', 'thinkingDrivingDb'), ('listeningDrivingDb', 'listeningDrivingDb')]:
    x = float(re.search(r'static let ' + a + r' = ([\d.]+)', sw).group(1))
    y = float(re.search(b + r': ([\d.]+)', js).group(1))
    ok = ok and x == y
ok = ok and float(re.search(r'static let maxDb = ([\d.]+)', sw).group(1)) == float(re.search(r'LOUDER_MAX_DB = ([\d.]+)', js).group(1))
print(('ok   ' if ok else 'FAIL ') + 'CueLoud and web/cueplan.js agree (ports, gains, limit)')
sys.exit(0 if ok else 1)
PY
