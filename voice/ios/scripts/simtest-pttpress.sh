#!/bin/bash
# Simulator check of locked Push to Talk presses (sixteenth build, 2026-11-19): ten mixed presses,
# the dead-mic check after a release (the wedged-mic report), a transmission no press holds and a stop
# iOS does not answer (both injected), the listening tone on both engines, its level setting from
# the bridge, a press cut by an app kill (kept, shown with Put back and Delete, not sent) and the
# 5 minute cap. Scripted button radio (FV_BLE_FAKE=buttons), simulated channel (FV_PTT_SIM=1),
# mock bridge. Headless (simctl only). See simtest-pttpress.js.
#   ios/scripts/simtest-pttpress.sh [--no-build] [--no-cap]     (SIM=<udid> to choose the simulator)
#   OUTSIDE_CAPTURE=ptt: these presses use Push to Talk (the always-on mic is the default since build 17)
# Prints FVSELFTEST lines and the console checks, then PASS or FAIL.
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
WEB="$IOS/../web"
PORT="${MOCK_PORT:-8079}"
BUNDLE_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["appId"])' "$IOS/capacitor.config.json")"
CAP=1
for a in "$@"; do case "$a" in --no-cap) CAP=0 ;; esac; done
[ "${1:-}" = "--no-build" ] || "$IOS/scripts/build.sh" --sim
SIM="${SIM:?SIM=<udid> of a simulator of your own}"
xcrun simctl boot "$SIM" 2>/dev/null || true
xcrun simctl bootstatus "$SIM" -b >/dev/null
sleep 10
xcrun simctl install "$SIM" "$IOS/build/sim/Build/Products/Debug-iphonesimulator/App.app"
xcrun simctl privacy "$SIM" grant microphone "$BUNDLE_ID" || true
python3 "$WEB/dev/mock_server.py" --port "$PORT" >"$IOS/build/mock-pttpress.log" 2>&1 &
MOCK=$!
cleanup() {
    kill $MOCK 2>/dev/null || true
    xcrun simctl terminate "$SIM" "$BUNDLE_ID" 2>/dev/null || true
    for k in bridge_url button_devices button_map ptt_enabled ptt_user_left ptt_path_on ptt_cue_mode ptt_tone_gain_db ble_allow ble_stopped; do
        xcrun simctl spawn "$SIM" defaults delete "$BUNDLE_ID" "$k" 2>/dev/null || true
    done
    xcrun simctl shutdown "$SIM" 2>/dev/null || true
}
trap cleanup EXIT
sleep 1
xcrun simctl spawn "$SIM" defaults write "$BUNDLE_ID" bridge_url "http://127.0.0.1:$PORT/?mock=1"
say -o "$IOS/build/sim-sentence.wav" --data-format=LEI16@16000 "Check the build log please"
SPEECH="$(python3 -c 'import sys,base64,wave; w=wave.open(sys.argv[1]); print(base64.b64encode(w.readframes(w.getnframes())).decode())' "$IOS/build/sim-sentence.wav")"

# run <phase> <log> <seconds>: launch with that phase, wait for PASS/FAIL (or KILLME), stop it.
run() {
    local phase="$1" log="$2" secs="$3"
    : > "$log"
    SIMCTL_CHILD_FV_BLE_FAKE=buttons SIMCTL_CHILD_FV_PTT_SIM=1 SIMCTL_CHILD_FV_BUTTON_AUTOALLOW=1 \
    SIMCTL_CHILD_FV_SELFTEST_JS="window.FV_SPEECH_B64='$SPEECH'; window.FV_PHASE='$phase'; window.FV_OUTSIDE='${OUTSIDE_CAPTURE:-}';
$(cat "$IOS/scripts/simtest-pttpress.js")" \
        xcrun simctl launch --console-pty --terminate-running-process "$SIM" "$BUNDLE_ID" >"$log" 2>&1 &
    local pid=$!
    for _ in $(seq 1 "$secs"); do
        grep -qE "FVSELFTEST (PASS|FAIL [0-9]+$|KILLME)" "$log" && break
        sleep 1
    done
    xcrun simctl terminate "$SIM" "$BUNDLE_ID" 2>/dev/null || true # at KILLME: the app dies mid-press
    kill "$pid" 2>/dev/null || true
    sleep 2
}
B="$IOS/build"
run main "$B/simtest-pttpress-main.log" 600
run relaunch "$B/simtest-pttpress-relaunch.log" 120
if [ "$CAP" = 1 ]; then run cap "$B/simtest-pttpress-cap.log" 420; fi

set +e
python3 - "$B/simtest-pttpress-main.log" "$B/simtest-pttpress-relaunch.log" "$B/simtest-pttpress-cap.log" "$CAP" <<'PY'
import re, sys
logs, cap = sys.argv[1:4], sys.argv[4] == "1"
fails = []
def check(ok, msg):
    print(("ok   " if ok else "fail ") + msg)
    if not ok: fails.append(msg)
def segments(path):
    seg, out = "start", {"start": []}
    try: lines = open(path, errors="replace").read().splitlines()
    except FileNotFoundError: return out
    for l in lines:
        m = re.search(r"FVSELFTEST mark (.+)$", l)
        if m: seg = m.group(1).strip(); out[seg] = []; continue
        m = re.search(r"PushToTalk: (\S+) ?(.*)$", l)
        if m: out[seg].append((m.group(1), m.group(2)))
    return out
def kv(rest, k):
    m = re.search(r"(?:^| )" + re.escape(k) + r"=(\S+)", rest)
    return m.group(1) if m else None
def evs(seg, name): return [r for e, r in seg if e == name]
bad = ("ptt-restart", "ptt-orphan", "ptt-stuck", "ptt-open-ended", "ptt-end-stale")
S = segments(logs[0])
main = open(logs[0], errors="replace").read()
m = re.search(r"FVSELFTEST sendids (.*)$", main, re.M)
sent = set(m.group(1).split()) if m else set()
def late_begin(seg):
    order = [e for e, _ in seg]
    return "button-end" in order and "ptt-begin" in order[order.index("button-end"):]
print("console checks (main):")
pair = S.get("p4 hold", []) + S.get("p5 hold", [])
check(len(evs(pair, "ptt-begin")) == 2 and len(evs(pair, "ptt-end")) == 2 and len({kv(r, "uid") for r in evs(pair, "ptt-begin")}) == 2,
      "p4 released and p5 pressed at once: two transmissions, two ends")
for name, seg in S.items():
    if not re.match(r"p\d+ ", name): continue
    kind = name.split()[1]
    ts, tp = evs(seg, "tone-start"), evs(seg, "tone-stop")
    uids = [kv(r, "uid") for r in evs(seg, "ptt-begin")]
    if kind == "tap":
        # build 18, the tap gate (PTTTapGate): a quick tap never opens a transmission (no profile flip)
        check(not uids and not evs(seg, "ptt-end") and len(evs(seg, "ptt-tap-gated")) == 1,
              f"{name}: no transmission at all, the tap gate held it ({len(uids)} begins, {len(evs(seg, 'ptt-tap-gated'))} gated)")
    elif name not in ("p4 hold", "p5 hold"):
        check(len(uids) == 1 and len(evs(seg, "ptt-end")) == 1, f"{name}: its own begin and end ({len(uids)}, {len(evs(seg, 'ptt-end'))})")
    check(not late_begin(seg), f"{name}: no transmission begins after the release")
    if kind in ("hold", "long", "reply"):
        check(bool(uids) and uids[0] in sent, f"{name}: arrived as its own message")
    if kind in ("tap", "silent"):
        check(not any(u in sent for u in uids), f"{name}: nothing sent")
    stray = [e for e, _ in seg if e in bad]
    check(not stray, f"{name}: no restart, orphan, stuck or open-ended ({stray})")
    if kind in ("hold", "long", "reply", "silent"):
        order = [e for e, _ in seg]
        live = order.index("ptt-audio-active") if "ptt-audio-active" in order else 99
        first = order.index("tone-start") if "tone-start" in order else -1
        check(len(ts) == 1 and first > live and kv(ts[0], "inputMuted") == "false",
              f"{name}: one tone-start, after the capture went live, input unmuted ({len(ts)}: {ts[:1]})")
        check(any(kv(r, "why") == "release" and kv(r, "playedMs") not in (None, "0") for r in tp), f"{name}: tone-stop why release ({tp})")
    if kind == "tap":
        check(not ts, f"{name}: no tone ({ts})")
for hold in ("1450", "1650", "1850"):
    seg = S.get("dead " + hold, [])
    order = [e for e, _ in seg]
    begins = order.count("ptt-begin")
    restarts = evs(seg, "ptt-restart")
    print(f"     dead {hold}: {order}")
    check(not late_begin(seg), f"dead {hold}: no transmission begins after the release")
    check(begins <= 2 and "ptt-orphan" not in order and "ptt-open-ended" not in order and "ptt-stuck" not in order,
          f"dead {hold}: no orphan, stuck or open-ended; begins {begins}, restarts {len(restarts)} (a restart only while held)")
seg = S.get("orphan alone", [])
oe = evs(seg, "ptt-open-ended")
check(len(oe) == 1 and kv(oe[0], "why") == "unheld" and kv(oe[0], "held") == "no", f"orphan: ptt-open-ended why unheld held no ({oe})")
check(len(evs(seg, "ptt-stale")) == 1, "orphan: ptt-stale logged")
seg = S.get("orphan press", [])
check(len(evs(seg, "ptt-orphan")) == 1 and len(evs(seg, "ptt-stale")) == 1 and len(evs(seg, "ptt-begin")) == 2, f"orphan then press: ptt-orphan, ptt-stale, then the press's own begin ({[e for e, _ in seg if e.startswith('ptt-')]})")
na = evs(seg, "ptt-capture-noactivation")
print(f"     orphan then press: the press's capture began {kv(na[0], 'afterBeginMs') if na else 'with an activation'} ms after its begin (no activation behind a live session)")
seg = S.get("stuck", [])
st = [(kv(r, "afterStopMs"), kv(r, "force")) for r in evs(seg, "ptt-stuck")]
check(st == [("4000", "false"), ("8000", "true")], f"stuck: asked again at 4 s, ended by the app at 8 s ({st})")
check(len(evs(S.get("stuck next", []), "ptt-end-stale")) == 1, "stuck: iOS's late end ignored once (ptt-end-stale)")
for eng, how in (("capture", "capture"), ("frames", "engine")):
    seg = S.get(f"tone {eng} release", [])
    aa = evs(seg, "ptt-audio-active")
    ts, tp = evs(seg, "tone-start"), evs(seg, "tone-stop")
    print(f"     tone {eng}: audio-active {aa[:1]} tone-start {ts} tone-stop {tp}")
    check(len(aa) == 1 and kv(aa[0], "capture") == ("frames" if eng == "frames" else "engine"), f"{eng}: recorded on {'VoiceCore frames' if eng == 'frames' else 'its own engine'}")
    # iOS holds the input 3 s from before the down; the begin comes 250 ms after the down (the tap
    # gate, build 18), so the input is given about 2.75 s after the begin.
    check(len(ts) == 1 and kv(ts[0], "how") == how and kv(ts[0], "inputMuted") == "false" and int(kv(ts[0], "afterBeginMs") or 0) >= 2700,
          f"{eng}: tone-start how {how}, input unmuted, after iOS gave the input (afterBeginMs {kv(ts[0], 'afterBeginMs') if ts else None}, signal {kv(ts[0], 'signal') if ts else None})")
    check(len(tp) >= 1 and kv(tp[0], "why") == "release" and kv(tp[0], "how") == how, f"{eng}: tone-stop why release how {how}")
    tp = evs(S.get(f"tone {eng} cancel", []), "tone-stop")
    check(any(kv(r, "why") == "cancel" for r in tp), f"{eng}: tone-stop why cancel ({tp})")
for g, lvl in (("18", "-26"), ("0", "-44")):
    ts = evs(S.get(f"tone gain {g}", []), "tone-start")
    check(len(ts) == 1 and kv(ts[0], "level") == lvl and float(kv(ts[0], "gainDb") or -1) == float(g),
          f"tone gain {g} dB: tone-start level {lvl} dBFS ({[(kv(r, 'level'), kv(r, 'gainDb')) for r in ts]})")
check("FVSELFTEST PASS (main)" in main, "main phase JS checks passed")
rel = open(logs[1], errors="replace").read()
check(re.search(r"FVSELFTEST PASS$", rel, re.M) is not None, "relaunch phase JS checks passed")
if cap:
    c = segments(logs[2]).get("cap", [])
    oe = evs(c, "ptt-open-ended")
    check(len(oe) == 1 and kv(oe[0], "why") == "cap" and kv(oe[0], "held") == "yes", f"cap: ptt-open-ended why cap held yes ({oe})")
    check(re.search(r"FVSELFTEST PASS$", open(logs[2], errors="replace").read(), re.M) is not None, "cap phase JS checks passed")
print("FVSELFTEST " + ("FAIL " + str(len(fails)) if fails else "PASS") + " (console)")
sys.exit(1 if fails else 0)
PY
st=$?
for f in main relaunch cap; do
    [ -f "$B/simtest-pttpress-$f.log" ] && grep -E "FVSELFTEST (ok|fail|PASS|FAIL|press|sends|dead|orphan|stuck|notes|pending|held)" "$B/simtest-pttpress-$f.log" | sed 's/^.*FVSELFTEST/FVSELFTEST/'
done
exit $st
