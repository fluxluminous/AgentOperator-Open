"""The Mac's word-to-sound step (G2P), for the phone to speak from.

The Mac's word-to-sound step is the single source; no separate code tries to do the same
thing. The phone makes its own audio
(Kokoro-82M in Core ML, FluidAudio) but its own G2P is weaker than the Mac's (no number
reading, a small guessing model for unknown words). So the bridge asks this process for the
phonemes of each spoken sentence and sends them inside the same sentence event that already
carries the text; the phone feeds them straight to its model (synthesizeFromPhonemes).

This is the very same code the voice service speaks with: mlx-audio's KokoroPipeline with no
model (its "quiet" mode), which runs misaki's G2P (spaCy tagging, num2words, the gold and
silver dictionaries, espeak-ng for the rest) and the same 510-phoneme chunking and flap
rule. Both engines use the same 114-symbol vocab (checked 2026-11-18), so the phone hears
exactly what the Mac would have said.

Run with the voice service's own Python (.venv), started and fed by bridge app/phonemes.py.
One JSON object a line on stdin, one answer a line on stdout:
  {"id": 7, "t": "macOS 15.8.3 is out.", "l": "a"}  ->  {"id": 7, "ps": ["mˌækˌOˈɛs ..."]}
  any failure                                      ->  {"id": 7, "err": "..."}
"l" is the voice's language letter ("a" American, "b" British). The first line out is
{"ready": true} once the pipeline is warm (about 4 s).
"""

from __future__ import annotations

import json
import logging
import sys
import warnings

REPO_ID = "prince-canuma/Kokoro-82M"  # only named; nothing is loaded with model=False


def main() -> None:
    warnings.filterwarnings("ignore")
    logging.disable(logging.WARNING)
    from mlx_audio.tts.models.kokoro.pipeline import KokoroPipeline

    pipes: dict[str, KokoroPipeline] = {}

    def pipe(lang: str) -> KokoroPipeline:
        if lang not in pipes:
            pipes[lang] = KokoroPipeline(lang_code=lang, model=False, repo_id=REPO_ID)
        return pipes[lang]

    list(pipe("a")("Ready.", voice="af_heart"))  # load spaCy and the dictionaries now
    out = sys.stdout
    out.write(json.dumps({"ready": True}) + "\n")
    out.flush()
    for line in sys.stdin:
        try:
            req = json.loads(line)
        except ValueError:
            continue
        rid = req.get("id")
        try:
            lang = req.get("l") or "a"
            if lang not in ("a", "b"):
                raise ValueError(f"no English G2P for {lang!r}")
            ps = [r.phonemes for r in pipe(lang)(str(req.get("t") or ""), voice="af_heart") if r.phonemes]
            ans = {"id": rid, "ps": ps}
        except Exception as e:  # noqa: BLE001 - any failure: the phone reads the text itself
            ans = {"id": rid, "err": f"{type(e).__name__}: {e}"[:200]}
        out.write(json.dumps(ans, ensure_ascii=False) + "\n")
        out.flush()


if __name__ == "__main__":
    main()
