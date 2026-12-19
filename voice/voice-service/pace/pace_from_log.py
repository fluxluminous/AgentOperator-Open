#!/usr/bin/env python3
"""Recompute the same-pace table from what the phone really speaks (no audio is made).

The owner, 2026-12-18, on The Bright Beacon (bf_alice): its voice is
(docs/private/quotes/voice-app.md, V-036.5). measure_pace.py reads one passage per voice
on the Mac; this reads the phone's clip log instead (voice/bridge/logs/client.log*, ev
"tts-local": chars, sec, voice or blend) and gives every voice with enough clips its own factor
(a blend under its my: name, its own measured value). The rule is voice/bridge/app/voicepace.py
log_factors. Writes the same two files as measure_pace.py:
  voice/bridge/config/voice_pace.json   ("factor" = Mac value, overridden by "log")
  voice/web/voicepace-data.js
Run (cheap, reads text only):
  python3 voice/voice-service/pace/pace_from_log.py [--logs FILE ...] [--min-n 20] [--dry-run]
"""
import argparse
import gzip
import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "voice" / "bridge"))
from app import voicepace  # noqa: E402


def events(paths):
    for p in paths:
        op = gzip.open if str(p).endswith(".gz") else open
        try:
            fh = op(p, "rt", errors="replace")
        except OSError:
            continue
        with fh:
            for line in fh:
                if "tts-local" not in line:
                    continue
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                yield from rec.get("events") or []


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--logs", nargs="*", help="client logs (default: voice/bridge/logs/client.log*)")
    ap.add_argument("--min-n", type=int, default=20)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    paths = args.logs or sorted((ROOT / "voice/bridge/logs").glob("client.log*"))
    out_json = ROOT / "voice/bridge/config/voice_pace.json"
    data = json.loads(out_json.read_text())
    mac = data.get("mac_factor") or data["factor"]
    logged = voicepace.log_factors(voicepace.clip_samples(events(paths)), mac, args.min_n)
    for v, row in logged.items():
        print(f"{v:20s} n={row['n']:4d} {row['cps']:6.2f} chars/s  factor {mac.get(v, '-')} -> {row['factor']}")
    if args.dry_run or not logged:
        return 0
    data["mac_factor"] = dict(sorted(mac.items()))
    data["log"] = logged
    data["log_made"] = time.strftime("%Y-%m-%d")
    data["factor"] = dict(sorted({**mac, **{v: r["factor"] for v, r in logged.items()}}.items()))
    out_json.write_text(json.dumps(data, indent=1) + "\n")
    js = ROOT / "voice/web/voicepace-data.js"
    js.write_text("// Made by voice/voice-service/pace/measure_pace.py and pace_from_log.py (do not edit; rerun them).\n"
                  f"// Each Kokoro voice's pace over the median; voices in daily use from the phone's clip log, {data['log_made']}.\n"
                  f"export const PACE = {json.dumps(data['factor'], indent=1)};\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
