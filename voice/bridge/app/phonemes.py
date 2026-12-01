"""The Mac's word-to-sound step for the phone: phonemes inside each sentence event.

The Mac's word-to-sound step is trusted over our own attempts at the same thing, which are
dropped. Sending audio from the Mac adds latency and needs a good connection, so audio is not
made on the Mac.

So the audio stays on the phone, and only the word-to-sound step moves: every sentence event
gets "ph", the phonemes misaki makes for it on the Mac (the same code the Mac's voice speaks
with, voice-service/g2p_worker.py), and the phone's Kokoro speaks them as they are
(FluidAudio synthesizeFromPhonemes). No new request: the phonemes ride in the event that
already carries the text, a few hundred bytes. Cost on the Mac, measured on 1,445
real lines: 3.4 ms median, 7 ms p90, 14 ms p99 a sentence. The phone skips its own step instead
(about 5 ms median on this Mac's CPU).

Nothing depends on it: the event keeps its spelled "text" (what an older installed phone build
and the phone's own fallback read), and "ph" is simply absent when the worker is
starting, gone, slow (over TIMEOUT_S) or turned off (FLEETVOICE_PHONEMES=0). Pages and phone
builds that do not know "ph" ignore it.
"""

from __future__ import annotations

import json
import logging
import os
import subprocess
import threading
import time
from pathlib import Path

from . import spoken

log = logging.getLogger("bridge.phonemes")

VOICE_DIR = Path(__file__).resolve().parents[2]
WORKER = VOICE_DIR / "voice-service" / "g2p_worker.py"
PYTHON = Path(os.environ.get("FLEETVOICE_G2P_PYTHON", VOICE_DIR / "voice-service" / ".venv" / "bin" / "python"))
TIMEOUT_S = 0.12  # p99 is 14 ms; past this the sentence goes without phonemes
RETRY_S = 60.0  # a worker that died is started again at most this often
MAX_CHUNK = 510  # Kokoro's phonemes per pass (both engines)


def enabled() -> bool:
    return os.environ.get("FLEETVOICE_PHONEMES", "1") != "0"


class Worker:
    """One long-lived g2p_worker.py: JSON lines in and out, answers matched by id."""

    def __init__(self, python: Path = PYTHON, script: Path = WORKER):
        self.python, self.script = python, script
        self.proc: subprocess.Popen | None = None
        self.ready = threading.Event()
        self.lock = threading.Lock()
        self.waiting: dict[int, tuple[threading.Event, list]] = {}
        self.next_id = 0
        self.started_at = 0.0
        self.stats = {"ok": 0, "slow": 0, "failed": 0, "ms_total": 0.0}

    # -- life ---------------------------------------------------------------------------------
    def start(self) -> bool:
        """Start the worker if it is not running (returns at once; ready() says when it is warm)."""
        with self.lock:
            if self.proc is not None and self.proc.poll() is None:
                return True
            if time.monotonic() - self.started_at < RETRY_S and self.started_at:
                return False
            self.started_at = time.monotonic()
            self.ready.clear()
            if not (self.python.exists() and self.script.exists()):
                log.warning("phonemes: no worker (%s, %s)", self.python, self.script)
                return False
            try:
                self.proc = subprocess.Popen(
                    [str(self.python), "-I", str(self.script)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL, text=True, encoding="utf-8", bufsize=1,
                    env={**os.environ, "HF_HUB_OFFLINE": "1", "TOKENIZERS_PARALLELISM": "false"})
            except OSError as e:
                log.warning("phonemes: worker did not start: %s", e)
                self.proc = None
                return False
            threading.Thread(target=self._read, args=(self.proc,), name="g2p-read", daemon=True).start()
            return True

    def stop(self) -> None:
        with self.lock:
            p, self.proc = self.proc, None
        self.ready.clear()
        if p is not None:
            try:
                p.stdin.close()
                p.terminate()
            except (OSError, ValueError):
                pass

    def _read(self, proc: subprocess.Popen) -> None:
        for line in proc.stdout:
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if msg.get("ready"):
                self.ready.set()
                threading.Thread(target=self._learn_words, name="g2p-words", daemon=True).start()
                continue
            with self.lock:
                w = self.waiting.pop(msg.get("id"), None)
            if w is not None:
                w[1].append(msg)
                w[0].set()
        self.ready.clear()
        log.warning("phonemes: worker exited (%s)", proc.poll())

    def _learn_words(self) -> None:
        """The dictionary's entries for the Mac's step, as misaki's own override: the phonemes of
        each spoken form ("nyo kee" -> njˈOki), asked once when the worker is warm."""
        ipa = {}
        for word, say in spoken.g2p_entries().items():
            ps = self.phonemize(say, timeout=2.0)
            if ps and len(ps) == 1:
                ipa[word] = ps[0].strip(" .,;:!?")
        spoken.set_g2p_phonemes(ipa)
        log.info("phonemes: worker ready, %d dictionary words", len(ipa))

    # -- asking -------------------------------------------------------------------------------
    def phonemize(self, text: str, lang: str = "a", timeout: float = TIMEOUT_S) -> list[str] | None:
        """misaki's phonemes for `text` (one string a 510-phoneme pass), or None."""
        if not text.strip() or not self.ready.is_set():
            return None
        t0 = time.monotonic()
        done, box = threading.Event(), []
        with self.lock:
            p = self.proc
            if p is None or p.poll() is not None:
                return None
            self.next_id += 1
            rid = self.next_id
            self.waiting[rid] = (done, box)
            try:
                p.stdin.write(json.dumps({"id": rid, "t": text, "l": lang}, ensure_ascii=False) + "\n")
                p.stdin.flush()
            except (OSError, ValueError):
                self.waiting.pop(rid, None)
                return None
        if not done.wait(timeout):
            with self.lock:
                self.waiting.pop(rid, None)
            self.stats["slow"] += 1
            return None
        msg = box[0]
        ps = msg.get("ps")
        if not isinstance(ps, list) or not ps or not all(isinstance(x, str) and 0 < len(x) <= MAX_CHUNK for x in ps):
            self.stats["failed"] += 1
            return None
        self.stats["ok"] += 1
        self.stats["ms_total"] += (time.monotonic() - t0) * 1000
        return ps


_worker = Worker()
_wanted = False  # start() was called (the bridge, not a test that only builds events)


def start() -> None:
    """At bridge start (main.lifespan): the worker warms up in the background (about 4 s)."""
    global _wanted
    if enabled():
        _wanted = True
        _worker.start()


def stop() -> None:
    _worker.stop()


def fields(sentence: str) -> dict:
    """{"ph": [...]} for a sentence event, or {} (then the phone reads the text itself).
    A chunker sentence (chunker.Spoken) is phonemized from its unspelled form."""
    if not (enabled() and _wanted):
        return {}
    w = _worker
    if not w.ready.is_set():
        if w.proc is None or w.proc.poll() is not None:
            w.start()  # gone: started again (at most once a minute)
        return {}
    plain = getattr(sentence, "plain", None)
    ps = w.phonemize(spoken.spell_for_g2p(plain if plain is not None else str(sentence)))
    return {"ph": ps} if ps else {}


def status() -> dict:
    s = _worker.stats
    n = s["ok"]
    return {"enabled": enabled(), "ready": _worker.ready.is_set(), "ok": n, "slow": s["slow"],
            "failed": s["failed"], "mean_ms": round(s["ms_total"] / n, 1) if n else None}
