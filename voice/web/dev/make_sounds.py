"""Generate the wait-cue sounds in web/sounds/ (run: python3 web/dev/make_sounds.py).

ambient.wav: 24 s soft pad (D major add9, detuned sine voices, slow swells, a slowly
  breathing upper partial instead of a filter sweep, a little band-limited air). Every
  component's frequency is a whole number of cycles per 24 s, so the file loops with
  no seam at all; no crossfade needed. RMS is set to about -25 dBFS, the same as the
  Kokoro speech, and the page plays it about 24 dB under that.
received.wav, typed.wav, cancel.wav: the old tick, two-note chime and falling notes, kept
  only for the desktop dictation build (voice/desktop/scripts/build.sh). The page's short
  cues are made in code since 2026-11-12 (web/palette.js); it reads none of these.
"""
import wave
from pathlib import Path

import numpy as np

OUT = Path(__file__).resolve().parent.parent / "sounds"
T = 24.0
SR_PAD = 16000
SR_CUE = 22050
rng = np.random.default_rng(7)


def write(path: Path, x: np.ndarray, sr: int) -> None:
    pcm = np.clip(x, -1, 1)
    pcm = (pcm * 32767).astype("<i2")
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm.tobytes())


def binf(f: float) -> float:
    """Nearest frequency with a whole number of cycles in T (keeps the loop seamless)."""
    return round(f * T) / T


def lfo(t, cycles, phase):
    return 0.5 + 0.5 * np.sin(2 * np.pi * cycles * t / T + phase)


def pad() -> np.ndarray:
    n = int(SR_PAD * T)
    t = np.arange(n) / SR_PAD
    x = np.zeros(n)
    # D2, A2, D3, F#3, A3, E4 (add9), with gentle weights
    voices = [(73.42, 0.55), (110.0, 0.8), (146.83, 0.9), (185.0, 0.6), (220.0, 0.7), (329.63, 0.35)]
    for i, (f0, amp) in enumerate(voices):
        swell = 0.6 + 0.4 * lfo(t, 1 + i % 3, rng.uniform(0, 2 * np.pi))
        bright = lfo(t, 1, rng.uniform(0, 2 * np.pi))  # slow "filter": breathes the 2nd partial
        for d in (-1, 0, 1):  # three voices a fraction of a hertz apart: slow chorus
            f = binf(f0) + d / T
            ph = rng.uniform(0, 2 * np.pi)
            x += amp * swell * np.sin(2 * np.pi * f * t + ph) / 3
            x += amp * swell * 0.12 * bright * np.sin(2 * np.pi * 2 * f * t + ph * 1.3) / 3
    # Air: periodic band-limited noise, 1/f, 250 to 1400 Hz, built in the frequency domain.
    spec = np.zeros(n // 2 + 1, complex)
    k = np.arange(len(spec))
    f = k / T
    band = (f > 250) & (f < 1400)
    spec[band] = (1 / np.sqrt(f[band])) * np.exp(1j * rng.uniform(0, 2 * np.pi, band.sum()))
    air = np.fft.irfft(spec, n)
    air *= 0.06 * np.sqrt((x ** 2).mean()) / np.sqrt((air ** 2).mean())
    x += air * (0.7 + 0.3 * lfo(t, 2, 0.3))
    x *= 10 ** (-25 / 20) / np.sqrt((x ** 2).mean())  # RMS -25 dBFS
    return x


def note(f, dur, sr, tau, amp=1.0):
    t = np.arange(int(sr * dur)) / sr
    env = np.minimum(1, t / 0.004) * np.exp(-t / tau)
    return amp * env * (np.sin(2 * np.pi * f * t) + 0.18 * np.sin(2 * np.pi * 2 * f * t))


def received() -> np.ndarray:
    x = note(1046.5, 0.09, SR_CUE, 0.018)  # C6, a soft wooden-ish tick
    return x * 10 ** (-14 / 20) / np.abs(x).max()


def typed() -> np.ndarray:
    a = note(659.25, 0.11, SR_CUE, 0.035)  # E5
    b = note(987.77, 0.11, SR_CUE, 0.04)   # B5
    x = np.zeros(int(SR_CUE * 0.185))
    x[: len(a)] += a
    off = int(SR_CUE * 0.07)
    x[off: off + len(b)] += b[: len(x) - off]
    x *= np.minimum(1, (len(x) - np.arange(len(x))) / (SR_CUE * 0.01))  # 10 ms tail fade
    return x * 10 ** (-14 / 20) / np.abs(x).max()


def cancel() -> np.ndarray:
    a = note(783.99, 0.1, SR_CUE, 0.03)   # G5
    b = note(523.25, 0.12, SR_CUE, 0.045)  # C5, falling: "dropped"
    x = np.zeros(int(SR_CUE * 0.19))
    x[: len(a)] += a
    off = int(SR_CUE * 0.065)
    x[off: off + len(b)] += b[: len(x) - off]
    x *= np.minimum(1, (len(x) - np.arange(len(x))) / (SR_CUE * 0.01))
    return x * 10 ** (-16 / 20) / np.abs(x).max()


def _norm_rms(x, db=-25.0):
    return x * 10 ** (db / 20) / np.sqrt((x ** 2).mean())


def pulse() -> np.ndarray:
    """Slow pulse: a soft A/E chord swelling every 2 s (12 pulses per 24 s loop)."""
    n = int(SR_PAD * T)
    t = np.arange(n) / SR_PAD
    x = sum(a * np.sin(2 * np.pi * binf(f) * t) for f, a in ((220.0, 1.0), (329.63, 0.6), (440.0, 0.25)))
    env = (0.5 - 0.5 * np.cos(2 * np.pi * 12 * t / T)) ** 2  # 12 whole pulses: seamless
    return _norm_rms(x * (0.15 + 0.85 * env))


def chimes() -> np.ndarray:
    """Gentle chimes: sparse pentatonic bell notes; decays wrap around the loop end."""
    n = int(SR_PAD * T)
    r = np.random.default_rng(11)
    x = np.zeros(n)
    notes = [523.25, 587.33, 659.25, 783.99, 880.0, 1046.5]
    tt = np.arange(int(SR_PAD * 4.0)) / SR_PAD
    for k in range(9):
        start = int((k * T / 9 + r.uniform(-0.4, 0.4)) * SR_PAD) % n
        f = notes[r.integers(len(notes))]
        bell = (np.sin(2 * np.pi * f * tt) + 0.3 * np.sin(2 * np.pi * 2.76 * f * tt)) * np.exp(-tt / 0.9)
        bell *= np.minimum(1, tt / 0.01)
        idx = (start + np.arange(len(tt))) % n  # wrap: no seam at the loop point
        np.add.at(x, idx, bell * r.uniform(0.5, 1.0))
    x = _norm_rms(x, -27)
    return x * min(1.0, 10 ** (-10 / 20) / np.abs(x).max())


def air() -> np.ndarray:
    """Airy noise bed: periodic band-limited soft noise with a slow swell."""
    n = int(SR_PAD * T)
    t = np.arange(n) / SR_PAD
    r = np.random.default_rng(5)
    spec = np.zeros(n // 2 + 1, complex)
    f = np.arange(len(spec)) / T
    band = (f > 150) & (f < 3500)
    spec[band] = (1 / np.sqrt(f[band])) * np.exp(1j * r.uniform(0, 2 * np.pi, band.sum()))
    x = np.fft.irfft(spec, n)
    return _norm_rms(x * (0.7 + 0.3 * lfo(t, 2, 0.0)))


if __name__ == "__main__":
    OUT.mkdir(exist_ok=True)
    p = pad()
    seam = abs(p[-1] - p[0])
    write(OUT / "ambient.wav", p, SR_PAD)
    write(OUT / "received.wav", received(), SR_CUE)
    write(OUT / "typed.wav", typed(), SR_CUE)
    write(OUT / "cancel.wav", cancel(), SR_CUE)
    # Other thinking sounds (Settings); the soft pad above stays the default.
    write(OUT / "pulse.wav", pulse(), SR_PAD)
    write(OUT / "chimes.wav", chimes(), SR_PAD)
    write(OUT / "air.wav", air(), SR_PAD)
    print(f"ambient {len(p) / SR_PAD:.1f} s, rms {20 * np.log10(np.sqrt((p ** 2).mean())):.1f} dBFS, "
          f"peak {20 * np.log10(np.abs(p).max()):.1f} dBFS, seam step {seam:.5f} "
          f"(typical step {np.abs(np.diff(p)).mean():.5f})")
