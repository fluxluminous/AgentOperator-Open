#!/usr/bin/env python3
"""The fixture that proves the phone blends voices exactly as the bridge does (2026-12-06).

The phone (NativeSpeakerPure.swift cleanParts / mix) must make the same style vectors as the
bridge's blend code (voice/bridge/app/blend.py clean_parts / blend_bytes). This script runs the
bridge's own code on one sample recipe and writes what the Swift test compares against:

    ios/scripts/make-blend-fixture.py            -> ios/scripts/fixtures/blend-sketch-maker.json
    ios/scripts/make-blend-fixture.py --full DIR -> DIR/<voice>.bin for each part, DIR/bridge.bin

The JSON keeps a few rows of each component and of the bridge's blend (every float as its exact
32-bit pattern), the recipe as saved and as cleaned, and the sha256 of the whole blend. --full
writes the whole vectors (0.5 MB each) for test-phonetts.sh to compare all 130,560 floats when the
Mac has the Kokoro voices; nothing is downloaded (the bridge's local Hugging Face cache only).
"""

import hashlib
import json
import struct
import sys
from array import array
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent.parent / "bridge"))
from app import blend  # noqa: E402  (the bridge's own code, standard library only)

# A sample saved blend (voices.json "blends" -> "sketch-maker", Sketch Maker): three Kokoro voices.
RECIPE = {"id": "my:sketch-maker", "parts": [["am_michael", 0.5], ["am_fenrir", 0.3], ["bm_george", 0.2]]}
ROWS = [0, 1, 2, 17, 63, 255, 508, 509]
COLS = 256


def floats(b: bytes) -> array:
    a = array("f")
    a.frombytes(b)
    if sys.byteorder == "big":
        a.byteswap()
    return a


def bits(vals) -> list:
    return [struct.unpack("<I", struct.pack("<f", x))[0] for x in vals]


def main() -> None:
    vdir = blend.voices_dir()
    parts = blend.clean_parts(RECIPE["parts"])
    body = blend.blend_bytes(parts, vdir)
    n = struct.unpack("<Q", body[:8])[0]
    mixed = floats(body[8 + n:])
    if "--full" in sys.argv:
        out = Path(sys.argv[sys.argv.index("--full") + 1])
        out.mkdir(parents=True, exist_ok=True)
        for v, _ in parts:
            (out / f"{v}.bin").write_bytes(blend.pack_bytes(v, vdir))
        (out / "bridge.bin").write_bytes(mixed.tobytes())
        (out / "recipe.json").write_text(json.dumps({"raw": RECIPE["parts"], "clean": parts}))
        print(f"wrote {len(parts)} parts and the bridge's blend ({len(mixed)} floats) to {out}")
        return
    comps = {v: floats(blend.pack_bytes(v, vdir)) for v, _ in parts}
    fx = {
        "about": "Bridge blend of a sample recipe (voice/bridge/app/blend.py), for test-phonetts.sh. Floats are float32 bit patterns.",
        "id": RECIPE["id"],
        "raw": RECIPE["parts"],
        "clean": [[v, w] for v, w in parts],
        "cols": COLS,
        "rows": ROWS,
        "components": {v: [bits(a[r * COLS:(r + 1) * COLS]) for r in ROWS] for v, a in comps.items()},
        "blended": [bits(mixed[r * COLS:(r + 1) * COLS]) for r in ROWS],
        "count": len(mixed),
        "sha256": hashlib.sha256(mixed.tobytes()).hexdigest(),
    }
    dest = HERE / "fixtures" / "blend-sketch-maker.json"
    dest.parent.mkdir(exist_ok=True)
    dest.write_text(json.dumps(fx, separators=(",", ":")) + "\n")
    print(f"wrote {dest} ({dest.stat().st_size} bytes, {len(ROWS)} rows, sha256 {fx['sha256'][:12]})")


if __name__ == "__main__":
    main()
