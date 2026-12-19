"""Grok voice pipe (F-182, experiment, off by default): the owner's push to talk carried live to
Grok's own voice mode on this Mac, and Grok's voice carried back to his phone.


Path: phone mic, only while his button is held (voice/web/grokvoice.js) -> this websocket
(/api/grok/voice, binary frames of 16 kHz mono signed 16 bit) -> the input device Grok listens to
(setting grokVoiceIn, default "BlackHole 2ch") -> a voice chat in the Grok Bot desktop app (its own
Settings > Microphone set once to that device) -> the output device Grok speaks into (grokVoiceOut,
default "BlackHole 16ch"; Grok Bot has no speaker choice and plays to the Mac's system output, so
that is switched for the call and put back after) -> captured -> back over the same websocket.

- Why the app's own microphone setting and not switching the Mac's default input: Grok Bot follows
  the system default input live during a call, so putting the default back after our call would
  hand a still open Grok call the Mac's real microphone (the room) and its replies the speakers.
- The switch and its put back live in one helper process (grokaudio hold) that the bridge feeds a
  pipe: when the call ends, or the bridge is killed hard and the kernel closes that pipe, the
  helper puts the Mac's devices back itself. A hold killed outright leaves a journal
  (~/.agentoperator/grok/hold.json) that the next call and the bridge's start put back.
- Never a Bluetooth headset (2026-12-18): the helper refuses a Bluetooth target and, when the
  device to put back is Bluetooth, puts back the Mac's built in speakers or microphone instead, so
  nothing of ours ever pulls his AirPods off his iPhone.

- Off unless both grokEnabled (the Grok experiment) and grokVoicePipe (this pipe) are on.
- Push to talk is enforced here too: audio that arrives while the phone has not said "talk on"
  is dropped, and between presses the device plays pure silence (grokaudio play), so Grok never
  hears the room or a stray frame.
- Device name "loopback" (either setting) uses LoopbackBackend: no device, what he says comes back
  as the reply after a short delay. It proves phone, websocket, gating and playback end to end
  without the virtual devices, which need his password to install.
- The real devices go through grokaudio (voice/bridge/tools/grokaudio.swift), built once with the
  system's swiftc into ~/.agentoperator/grok/bin. Reading the output device counts as using a
  microphone for macOS: one permission dialog the first time (warned in the handoff).
"""
from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
import time
from pathlib import Path

ENABLED = "grokEnabled"
PIPE = "grokVoicePipe"
IN_DEVICE = "grokVoiceIn"
OUT_DEVICE = "grokVoiceOut"
LOOPBACK = "loopback"
RATE = 16000
START_HINT = "Grok is not in a voice chat on the Mac yet. Start the voice chat in Grok Bot there."
SOURCE = Path(__file__).resolve().parents[1] / "tools" / "grokaudio.swift"


def allowed(get) -> tuple:
    """(on, why) from a settings reader get(key)."""
    if get(ENABLED) is not True:
        return False, "Grok is switched off (grokEnabled)."
    if get(PIPE) is not True:
        return False, "Grok's voice pipe is switched off (grokVoicePipe)."
    return True, ""


def helper_path() -> Path:
    return Path.home() / ".agentoperator" / "grok" / "bin" / "grokaudio"


def journal_path() -> Path:
    return helper_path().parent.parent / "hold.json"


def restore_leftover() -> bool:
    """At the bridge's start: put back the Mac's devices if a hold was killed outright. True when
    a journal was there. Never builds the helper and never touches a device without a journal."""
    j, exe = journal_path(), helper_path()
    if not j.is_file() or not exe.is_file():
        return False
    try:
        subprocess.run([str(exe), "restore", str(j)], stdin=subprocess.DEVNULL, capture_output=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        pass
    return True


def build_helper(timeout_s: int = 240) -> str:
    """The helper binary, built from SOURCE when missing or older. Empty when it cannot be."""
    out = helper_path()
    try:
        if out.is_file() and out.stat().st_mtime >= SOURCE.stat().st_mtime:
            return str(out)
        xcrun = shutil.which("xcrun")
        if not xcrun or not Path("/Library/Developer/CommandLineTools").exists() and \
                not Path("/Applications/Xcode.app").exists():
            return ""  # never let xcrun offer its tools installer (a dialog)
        out.parent.mkdir(parents=True, exist_ok=True)
        r = subprocess.run([xcrun, "swiftc", "-O", "-o", str(out), str(SOURCE)], stdin=subprocess.DEVNULL,
                           capture_output=True, timeout=timeout_s)
        return str(out) if r.returncode == 0 and out.is_file() else ""
    except (OSError, subprocess.SubprocessError):
        return ""


class LoopbackBackend:
    """No device: each talk comes back as the reply, delay_s after he lets go."""

    def __init__(self, delay_s: float = 0.3):
        self.delay_s = delay_s
        self.q: asyncio.Queue = asyncio.Queue()
        self.cur = bytearray()

    async def start(self) -> None:
        return None

    def write(self, pcm: bytes) -> None:
        self.cur += pcm

    def talk_end(self) -> None:
        said, self.cur = bytes(self.cur), bytearray()
        if said:
            asyncio.get_running_loop().call_later(self.delay_s, self.q.put_nowait, said)

    async def read(self) -> bytes:
        return await self.q.get()

    async def close(self) -> None:
        self.cur = bytearray()


class HelperBackend:
    """The real devices through grokaudio: play into in_dev, capture out_dev, and a hold that switches
    the Mac's output (and its input only with switch_input, the route not chosen; see the module
    note) for the call and always puts it back."""

    def __init__(self, in_dev: str, out_dev: str, exe: str = "", journal: str = "", switch_input: bool = False):
        self.in_dev, self.out_dev, self.exe = in_dev, out_dev, exe
        self.journal = journal or str(journal_path())
        self.switch_input = switch_input
        self.play = self.cap = self.hold = None
        self.listening = None  # was Grok already in a voice chat on in_dev when the call began

    async def _run(self, *args) -> str:
        p = await asyncio.create_subprocess_exec(self.exe, *args, stdin=subprocess.DEVNULL,
                                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        out, err = await asyncio.wait_for(p.communicate(), 10)
        if p.returncode:
            raise RuntimeError((err or b"").decode(errors="replace").strip() or "grokaudio failed")
        return out.decode().strip()

    async def start(self) -> None:
        self.exe = self.exe or await asyncio.to_thread(build_helper)
        if not self.exe:
            raise RuntimeError("the audio helper could not be built on this Mac")
        Path(self.journal).parent.mkdir(parents=True, exist_ok=True)
        await self._run("restore", self.journal)  # a hold killed outright earlier: put back first
        # Before our own player opens in_dev: is Grok Bot already listening to it (in a voice chat)?
        self.listening = (await self._run("running", self.in_dev)) == "1"
        self.hold = await asyncio.create_subprocess_exec(
            self.exe, "hold", self.in_dev if self.switch_input else "-", self.out_dev, self.journal,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            line = await asyncio.wait_for(self.hold.stdout.readline(), 10)
        except asyncio.TimeoutError:
            line = b""
        if line.strip() != b"ready":
            if self.hold.returncode is None:
                self.hold.kill()
            _, err = await self.hold.communicate()  # also closes its pipes
            self.hold = None
            raise RuntimeError(err.decode(errors="replace").strip() or "the Mac's audio could not be switched")
        self.play = await asyncio.create_subprocess_exec(self.exe, "play", self.in_dev, stdin=subprocess.PIPE,
                                                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.cap = await asyncio.create_subprocess_exec(self.exe, "capture", self.out_dev, stdin=subprocess.DEVNULL,
                                                        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)

    def write(self, pcm: bytes) -> None:
        if self.play and self.play.stdin and not self.play.stdin.is_closing():
            self.play.stdin.write(pcm)

    def talk_end(self) -> None:
        return None  # the helper plays silence by itself once his audio runs out

    async def read(self) -> bytes:
        data = await self.cap.stdout.read(3200) if self.cap else b""
        if not data:
            raise EOFError("capture ended")
        return data

    @staticmethod
    async def _end(p, grace: float = 3) -> None:
        if p is None:
            return
        if p.stdin and not p.stdin.is_closing():
            p.stdin.close()  # play ends by itself on end of input; hold puts the devices back
        try:
            await asyncio.wait_for(p.wait(), grace)
        except asyncio.TimeoutError:
            try:
                p.terminate()  # hold also puts back on TERM
                await asyncio.wait_for(p.wait(), grace)
            except (ProcessLookupError, asyncio.TimeoutError):
                try:
                    p.kill()
                except ProcessLookupError:
                    pass

    async def close(self) -> None:
        if self.cap and self.cap.returncode is None:
            try:
                self.cap.terminate()  # capture never ends by itself
            except ProcessLookupError:
                pass
        await self._end(self.play)
        await self._end(self.cap)
        await self._end(self.hold, grace=5)
        try:
            await self._run("restore", self.journal)  # only acts if the hold could not put back
        except Exception:
            pass


def backend_for(get):
    i = get(IN_DEVICE) or "BlackHole 2ch"
    o = get(OUT_DEVICE) or "BlackHole 16ch"
    if LOOPBACK in (str(i).lower(), str(o).lower()):
        return LoopbackBackend()
    return HelperBackend(i, o)


class Pipe:
    """One phone's call with Grok: push to talk gating between the websocket and a backend."""

    def __init__(self, backend, log=None):
        self.b = backend
        self.talking = False
        self.dropped = 0
        self.log = log or (lambda kind, **kw: None)

    def control(self, msg: dict) -> str:
        """A text message from the phone. Returns "leave" when the call should end."""
        t = msg.get("t")
        if t == "talk":
            on = bool(msg.get("on"))
            if self.talking and not on:
                self.b.talk_end()
            self.talking = on
            self.log("grok-voice-talk", on=on)
        elif t == "leave":
            return "leave"
        return ""

    def audio(self, pcm: bytes) -> None:
        if self.talking:
            self.b.write(pcm)
        else:
            self.dropped += 1  # mic closed: never reaches Grok

    async def run(self, ws) -> None:
        await self.b.start()
        await ws.send_text(json.dumps({"t": "ready", "rate": RATE}))
        if getattr(self.b, "listening", None) is False:  # the one step only he can do, said plainly
            await ws.send_text(json.dumps({"t": "hint", "why": START_HINT}))
        started = time.time()

        async def back():
            while True:
                await ws.send_bytes(await self.b.read())

        pump = asyncio.create_task(back())
        try:
            while True:
                m = await ws.receive()
                if m.get("type") == "websocket.disconnect":
                    break
                if m.get("bytes") is not None:
                    self.audio(m["bytes"])
                elif m.get("text"):
                    try:
                        msg = json.loads(m["text"])
                    except ValueError:
                        continue
                    if isinstance(msg, dict) and self.control(msg) == "leave":
                        break
        finally:
            pump.cancel()
            await self.b.close()
            self.log("grok-voice-end", seconds=round(time.time() - started, 1), dropped=self.dropped)
