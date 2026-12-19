#!/usr/bin/env python3
"""Measure each Kokoro voice's natural pace, so one speed setting sounds the same in every voice.


Every voice the app offers (the voice service's list, the same list the bridge's /api/voices
passes on) reads the same fixed passage at speed 1, one sentence per clip as the app speaks it,
with the same lang_code the bridge picks (proxy.lang_code_for). Each clip's leading and trailing
silence is trimmed; pace = words / seconds of speech. The factor is this voice's pace over the
median pace. Writes:
  voice/web/voicepace-data.js       (the page imports it)
  voice/bridge/config/voice_pace.json
Add a voice: rerun this (under nice -n 19 on the Mac that hosts the voice bridge):
  nice -n 19 python3 voice/voice-service/pace/measure_pace.py [--base http://127.0.0.1:8000]
"""
import argparse
import array
import io
import json
import statistics
import sys
import time
import urllib.request
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
MODEL = "prince-canuma/Kokoro-82M"
PASSAGE = [
    "The build finished a few minutes ago, and every test passed on the first try.",
    "I moved the settings page into its own file, so the main screen loads a little faster now.",
    "Before I land it, I would like you to check one thing for me.",
    "Should the new button sit beside the speed control, or would you rather keep it in the menu?",
    "Either way, I can have it ready before you get back to the shop this afternoon.",
]
WORDS = sum(len(s.split()) for s in PASSAGE)


def lang_code_for(voice: str, text: str) -> str:
    """voice/bridge/app/proxy.py lang_code_for, the same rule."""
    c = (voice or "a")[0].lower()
    c = c if c.isalpha() else "a"
    if c in "zj" and text.isascii():
        return "a"
    return c


def post(base: str, payload: dict) -> bytes:
    req = urllib.request.Request(f"{base}/v1/audio/speech", data=json.dumps(payload).encode(),
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=120) as r:
        return r.read()


def speech_seconds(wav_bytes: bytes, thresh_db: float = -40.0) -> float:
    """Length of the clip without its leading and trailing silence (peak in 10 ms windows
    below thresh_db relative to the clip's peak)."""
    with wave.open(io.BytesIO(wav_bytes)) as w:
        rate, width, ch = w.getframerate(), w.getsampwidth(), w.getnchannels()
        raw = w.readframes(w.getnframes())
    if width != 2:
        raise ValueError(f"expected 16-bit wav, got {width * 8}-bit")
    a = array.array("h", raw)
    if ch > 1:
        a = a[::ch]
    peak = max(1, max(abs(x) for x in a))
    lim = peak * 10 ** (thresh_db / 20)
    win = max(1, rate // 100)
    loud = [i for i in range(0, len(a), win) if max(abs(x) for x in a[i:i + win]) >= lim]
    if not loud:
        return 0.0
    return (loud[-1] + win - loud[0]) / rate


def measure(base: str, voice: str) -> float:
    secs = 0.0
    for s in PASSAGE:
        wav = post(base, {"model": MODEL, "input": s, "voice": voice, "speed": 1.0,
                          "lang_code": lang_code_for(voice, s), "response_format": "wav"})
        secs += speech_seconds(wav)
    return WORDS / secs


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:8000")
    ap.add_argument("--voices", nargs="*", help="only these (others keep their stored value)")
    args = ap.parse_args()
    with urllib.request.urlopen(f"{args.base}/v1/audio/voices?model={MODEL}", timeout=30) as r:
        offered = [v["id"] for v in json.load(r)["data"]]
    out_json = ROOT / "voice/bridge/config/voice_pace.json"
    old = json.loads(out_json.read_text()).get("wps", {}) if out_json.exists() else {}
    wps = {v: old[v] for v in offered if v in old and args.voices and v not in args.voices}
    for v in offered:
        if v in wps:
            continue
        t0 = time.monotonic()
        wps[v] = round(measure(args.base, v), 3)
        print(f"{v:16s} {wps[v]:.3f} words/s  ({time.monotonic() - t0:.1f} s)", flush=True)
    median = statistics.median(wps.values())
    factor = {v: round(p / median, 3) for v, p in sorted(wps.items())}
    data = {"made": time.strftime("%Y-%m-%d"), "by": "voice/voice-service/pace/measure_pace.py",
            "words": WORDS, "median_wps": round(median, 3), "wps": dict(sorted(wps.items())),
            "factor": factor}
    # Voices measured from the phone's clip log (pace_from_log.py) keep that value; rerun
    # pace_from_log.py after this to rescale them to the new Mac table.
    prev = json.loads(out_json.read_text()) if out_json.exists() else {}
    if prev.get("log"):
        data.update(mac_factor=factor, log=prev["log"], log_made=prev.get("log_made"),
                    factor=dict(sorted({**factor, **{v: r["factor"] for v, r in prev["log"].items()}}.items())))
        factor = data["factor"]
    out_json.write_text(json.dumps(data, indent=1) + "\n")
    js = ROOT / "voice/web/voicepace-data.js"
    js.write_text("// Made by voice/voice-service/pace/measure_pace.py (do not edit; rerun it to add a voice).\n"
                  f"// Each Kokoro voice's pace at speed 1 over the median ({median:.3f} words/s), {data['made']}.\n"
                  f"export const PACE = {json.dumps(factor, indent=1)};\n")
    print(f"median {median:.3f} words/s; slowest {min(factor, key=factor.get)} {min(factor.values())}, "
          f"fastest {max(factor, key=factor.get)} {max(factor.values())}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
