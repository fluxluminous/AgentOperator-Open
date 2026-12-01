#!/usr/bin/env python3
"""fleet voice — a voice window into any persona. Half-duplex, local, free.

    voice.py <persona> [--machine <name>] [--voice af_heart] [--speed 1.1]
             [--wav <file>] [--once] [--no-mask]

The pane stays the owner of the conversation; this sidecar only adds audio:
mic -> Parakeet STT -> fleet wake (send-keys / ssh) -> Stop event ->
transcript tail -> Kokoro TTS. No SDK, no sockets, no conversation state —
the CLI owns the loop, so new Claude Code capability flows through untouched.

Interaction model (proven in the old app + Yad): mute-by-default half-duplex.
The mic is closed while the reply plays; speak after it finishes. Endpointing
is an RMS gate + silence timer. --wav injects a file instead of the mic
(testing / piping from other sources). Requires ./install_voice.sh once.
"""
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fleet  # routing, registry, transcript tail — the only conversation API

MODELS = Path.home() / ".agentoperator" / "voice-models"
STATUS = fleet.FLEET_DIR / "status.jsonl"
SAMPLE_RATE = 16_000
SILENCE_S = 1.2          # endpoint: this much quiet ends the utterance
RMS_GATE = 0.012         # below this is silence
MIN_UTTERANCE_S = 0.4    # shorter blobs are noise
MAX_UTTERANCE_S = 60.0
STYLE_HINT = " (voice mode: reply in 1-3 short plain sentences — no lists, no code, no headers)"

# Whisper-family hallucination phrases on silence (lifted from Hermes).
NOISE = {"thank you", "thanks for watching", "thank you for watching", "you",
         "bye", "thank you bye", "subscribe", "please subscribe", "the end",
         "silence", "so", "yeah", "uh", "um", "hmm", "okay", "."}


def log(msg: str) -> None:
    print(f"  {msg}", flush=True)


# --- audio out ---------------------------------------------------------------

def sanitize(text: str) -> str:
    """Markdown/code/URL/emoji -> speakable prose (Hermes-style)."""
    text = re.sub(r"```[\s\S]*?```", " code block. ", text)
    text = re.sub(r"`([^`]*)`", r"\1", text)
    text = re.sub(r"https?://\S+", "link", text)
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"^#{1,6}\s+", "", text, flags=re.M)
    text = re.sub(r"[*_>|#]", " ", text)
    text = re.sub(r"[\U0001F000-\U0001FAFF☀-➿]", " ", text)
    text = re.sub(r"\n{2,}", ". ", text)
    return re.sub(r"\s+", " ", text).strip()


class Speaker:
    def __init__(self, voice: str, speed: float):
        from kokoro_onnx import Kokoro
        self.k = Kokoro(str(MODELS / "kokoro-v1.0.onnx"), str(MODELS / "voices-v1.0.bin"))
        self.voice, self.speed = voice, speed

    def say(self, text: str) -> None:
        import soundfile as sf
        text = sanitize(text)
        if not text:
            return
        # Sentence-chunked so first audio starts while the rest synthesizes.
        chunks, cur = [], ""
        for part in re.split(r"(?<=[.!?])\s+", text):
            if len(cur) + len(part) > 220 and cur:
                chunks.append(cur)
                cur = part
            else:
                cur = f"{cur} {part}".strip()
        chunks.append(cur)
        procs, tmps = [], []
        for c in chunks:
            samples, sr = self.k.create(c, voice=self.voice, speed=self.speed)
            f = tempfile.NamedTemporaryFile(suffix=".wav", delete=False)
            sf.write(f.name, samples, sr)
            tmps.append(f.name)
            for p in procs:  # keep ordering: wait for previous chunk
                p.wait()
            procs = [subprocess.Popen(["afplay", f.name])]
        for p in procs:
            p.wait()
        for t in tmps:  # afplay is done; drop the per-chunk WAVs (delete=False leaks them)
            try:
                os.unlink(t)
            except OSError:
                pass


class Masker:
    """Soft tick while the agent works (Yad's latency masking, minimal form)."""

    def __init__(self, enabled: bool):
        self.proc = None
        self.path = None
        if not enabled:
            return
        import numpy as np
        import soundfile as sf
        tick = np.zeros(int(SAMPLE_RATE * 0.8), dtype="float32")
        t = np.arange(int(SAMPLE_RATE * 0.012))
        tick[: len(t)] = 0.05 * np.sin(2 * 3.14159 * 1300 * t / SAMPLE_RATE) \
            * np.exp(-t / (SAMPLE_RATE * 0.004))
        f = tempfile.NamedTemporaryFile(suffix=".wav", delete=False)
        sf.write(f.name, np.tile(tick, 4), SAMPLE_RATE)
        self.path = f.name

    def __enter__(self):
        if self.path:
            self.proc = subprocess.Popen(
                ["sh", "-c", f"while :; do afplay {self.path}; done"])
        return self

    def __exit__(self, *a):
        if self.proc:
            subprocess.run(["pkill", "-P", str(self.proc.pid)], capture_output=True)
            self.proc.kill()
        if self.path:
            try:
                os.unlink(self.path)
            except OSError:
                pass


# --- audio in ----------------------------------------------------------------

class Listener:
    def __init__(self):
        from parakeet_mlx import from_pretrained
        log("loading parakeet…")
        self.model = from_pretrained("mlx-community/parakeet-tdt-0.6b-v2")

    def transcribe_wav(self, path: str) -> str:
        text = self.model.transcribe(path).text.strip()
        return "" if text.lower().strip(".!?, ") in NOISE else text

    def listen(self) -> str:
        """Block until one utterance is captured and endpointed; return text."""
        import numpy as np
        import sounddevice as sd
        import soundfile as sf
        frames, voiced, quiet = [], False, 0.0
        block = int(SAMPLE_RATE * 0.1)
        with sd.InputStream(samplerate=SAMPLE_RATE, channels=1, dtype="float32",
                            blocksize=block) as stream:
            log("listening…")
            while True:
                data, _ = stream.read(block)
                rms = float(np.sqrt((data ** 2).mean()))
                if rms >= RMS_GATE:
                    voiced, quiet = True, 0.0
                    frames.append(data.copy())
                elif voiced:
                    quiet += 0.1
                    frames.append(data.copy())
                    if quiet >= SILENCE_S or len(frames) * 0.1 > MAX_UTTERANCE_S:
                        break
        audio = np.concatenate(frames)[:, 0]
        if len(audio) / SAMPLE_RATE - SILENCE_S < MIN_UTTERANCE_S:
            return ""
        f = tempfile.NamedTemporaryFile(suffix=".wav", delete=False)
        sf.write(f.name, audio, SAMPLE_RATE)
        try:
            return self.transcribe_wav(f.name)
        finally:
            try:
                os.unlink(f.name)
            except OSError:
                pass


# --- conversation plumbing (all borrowed from fleet) ---------------------------

def resolve(persona: str, machine: str) -> tuple:
    """-> (sid, entry_or_None, registered_voice). entry set = remote machine."""
    if machine and machine != fleet._this_machine():
        entry = fleet._hosts().get(machine)
        if not entry:
            sys.exit(f"unknown machine '{machine}'")
        reg = fleet._remote(entry, ["dump", "24"])
        for p in reg.get("personas", []):
            if p.get("name") == persona:
                return p["session_id"], entry, p.get("voice", "")
        sys.exit(f"no persona '{persona}' on {machine}")
    for sid, e in fleet._personas().items():
        if e.get("name") == persona:
            return sid, None, e.get("voice", "")
    sys.exit(f"no local persona '{persona}' (fleet.py create, or --machine)")


def send(sid: str, text: str, entry) -> None:
    if entry:
        fleet._remote(entry, ["wake", sid, text + STYLE_HINT, "voice"])
    else:
        fleet._wake(sid, text + STYLE_HINT, "voice")


def last_assistant(sid: str, entry) -> str:
    if entry:
        msgs = fleet._remote(entry, ["tail", sid, "3"])
    else:
        info = fleet._load_sessions().get(sid, {})
        if not info.get("transcript_path"):
            return ""
        msgs = fleet._transcript_tail(info["transcript_path"], 3)
    if isinstance(msgs, dict):  # error
        return ""
    for m in reversed(msgs):
        if m.get("role") == "assistant":
            return m.get("text", "")
    return ""


def await_reply(sid: str, entry, sent_at: float, timeout: float = 300) -> str:
    """Local: watch status.jsonl for the Stop event. Remote: poll the tail."""
    if entry:
        before = last_assistant(sid, entry)
        while time.time() - sent_at < timeout:
            time.sleep(1.2)  # cheap with ssh ControlMaster multiplexing
            now = last_assistant(sid, entry)
            if now and now != before:
                return now
        return ""
    pos = STATUS.stat().st_size if STATUS.exists() else 0
    while time.time() - sent_at < timeout:
        time.sleep(0.5)
        size = STATUS.stat().st_size if STATUS.exists() else 0
        if size < pos:  # status.jsonl hit its 5 MB rotation; re-read from the top
            pos = 0
        if size <= pos:
            continue
        with open(STATUS) as f:
            f.seek(pos)
            new = f.read()
        pos = size
        for line in new.splitlines():
            try:
                ev = json.loads(line)
            except json.JSONDecodeError:
                continue
            if ev.get("session_id") == sid and ev.get("event") == "Stop":
                return last_assistant(sid, None)
    return ""


# --- main loop -----------------------------------------------------------------

def main() -> None:
    argv = sys.argv[1:]
    opts = {"machine": "", "voice": "", "speed": "1.1", "wav": ""}
    for flag in opts:
        if f"--{flag}" in argv:
            i = argv.index(f"--{flag}")
            opts[flag] = argv[i + 1]
            argv = argv[:i] + argv[i + 2:]
    once = "--once" in argv or bool(opts["wav"])
    mask = "--no-mask" not in argv
    argv = [a for a in argv if not a.startswith("--")]
    if not argv:
        sys.exit(__doc__)
    persona = argv[0]

    sid, entry, reg_voice = resolve(persona, opts["machine"])
    # --voice beats the persona's registered voice beats the default.
    voice = opts["voice"] or reg_voice or "af_heart"
    where = opts["machine"] or "local"
    log(f"voice -> {persona} ({sid[:8]} · {where} · {voice})")
    listener = Listener()
    speaker = Speaker(voice, float(opts["speed"]))

    while True:
        if opts["wav"]:
            text = listener.transcribe_wav(opts["wav"])
        else:
            text = listener.listen()
        if not text:
            if once:
                return
            continue
        log(f"you: {text}")
        sent_at = time.time()
        send(sid, text, entry)
        with Masker(mask):
            reply = await_reply(sid, entry, sent_at)
        if reply:
            log(f"{persona}: {reply[:160]}")
            speaker.say(reply)
        else:
            speaker.say("No reply yet.")
        if once:
            return


if __name__ == "__main__":
    main()
