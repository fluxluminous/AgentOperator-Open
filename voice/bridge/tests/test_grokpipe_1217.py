"""Grok voice pipe (F-182, 2026-12-17): push to talk gating, the loopback call end to end, and the
device helper driven through a fake grokaudio (file in, captured out). No audio device is touched."""
import asyncio
import json
import os
import stat

from app import grokpipe as G


class FakeWS:
    """The phone's end of /api/grok/voice: scripted messages in, everything sent recorded."""

    def __init__(self, script, wait_s=0.6):
        self.script = list(script)
        self.sent = []
        self.wait_s = wait_s

    async def send_text(self, t):
        self.sent.append(("text", json.loads(t)))

    async def send_bytes(self, b):
        self.sent.append(("bytes", b))

    async def receive(self):
        if self.script:
            m = self.script.pop(0)
            if isinstance(m, float):
                await asyncio.sleep(m)
                return await self.receive()
            if isinstance(m, bytes):
                return {"type": "websocket.receive", "bytes": m}
            return {"type": "websocket.receive", "text": json.dumps(m)}
        await asyncio.sleep(self.wait_s)
        return {"type": "websocket.disconnect"}


def test_allowed_needs_both_switches():
    assert G.allowed({}.get)[0] is False
    assert "grokEnabled" in G.allowed({}.get)[1]
    assert "grokVoicePipe" in G.allowed({"grokEnabled": True}.get)[1]
    assert G.allowed({"grokEnabled": True, "grokVoicePipe": True}.get) == (True, "")


def test_backend_choice():
    assert isinstance(G.backend_for({"grokVoiceIn": "loopback"}.get), G.LoopbackBackend)
    b = G.backend_for({}.get)
    assert isinstance(b, G.HelperBackend) and b.in_dev == "BlackHole 2ch" and b.out_dev == "BlackHole 16ch"


def test_loopback_call_push_to_talk():
    said = b"\x01\x02" * 800
    stray = b"\x09\x09" * 50
    ws = FakeWS([stray, {"t": "talk", "on": True}, said, {"t": "talk", "on": False}, stray])
    pipe = G.Pipe(G.LoopbackBackend(delay_s=0.05))
    asyncio.run(pipe.run(ws))
    assert ws.sent[0] == ("text", {"t": "ready", "rate": 16000})
    back = b"".join(b for k, b in ws.sent if k == "bytes")
    assert back == said            # what he said came back as the reply
    assert stray not in back       # mic closed: never reached Grok
    assert pipe.dropped == 2


def test_leave_ends_the_call():
    ws = FakeWS([{"t": "talk", "on": True}, b"\x00\x01", {"t": "leave"}, {"t": "talk", "on": True}])
    pipe = G.Pipe(G.LoopbackBackend(delay_s=0.01))
    asyncio.run(pipe.run(ws))
    assert ws.script == [{"t": "talk", "on": True}]  # nothing read after leave


FAKE = r"""#!/bin/sh
# A fake grokaudio: the Mac's default devices are the files in and out in $FAKE_DIR.
d="$FAKE_DIR"
putback() {  # restore JOURNAL: only while the default is still what the hold chose
  j="$1"; [ -f "$j" ] || return 0
  for k in in out; do
    if [ -f "$j.$k.set" ] && [ "$(cat "$d/$k")" = "$(cat "$j.$k.set")" ]; then cp "$j.$k.prev" "$d/$k"; fi
    rm -f "$j.$k.set" "$j.$k.prev"
  done
  rm -f "$j"
}
case "$1" in
  default-output) if [ -n "$2" ]; then echo "$2" > "$d/out"; fi; cat "$d/out" ;;
  default-input) if [ -n "$2" ]; then echo "$2" > "$d/in"; fi; cat "$d/in" ;;
  running) cat "$d/running" 2>/dev/null || echo 0 ;;
  restore) putback "$2" ;;
  hold)
    j="$4"; putback "$j"; : > "$j"
    if [ "$2" != "-" ]; then cp "$d/in" "$j.in.prev"; echo "$2" > "$j.in.set"; echo "$2" > "$d/in"; fi
    if [ "$3" != "-" ]; then cp "$d/out" "$j.out.prev"; echo "$3" > "$j.out.set"; echo "$3" > "$d/out"; fi
    trap 'putback "$j"; exit 0' TERM
    echo ready
    cat > /dev/null
    putback "$j" ;;
  play) echo "$2" > "$d/play.dev"; cat > "$d/played.raw" ;;
  capture) echo "$2" > "$d/cap.dev"; cat "$d/grok.raw"; sleep 2 ;;
esac
"""


def fake(tmp_path, running="0"):
    exe = tmp_path / "grokaudio"
    exe.write_text(FAKE)
    exe.chmod(exe.stat().st_mode | stat.S_IEXEC)
    (tmp_path / "out").write_text("MacBook Pro Speakers\n")
    (tmp_path / "in").write_text("MacBook Pro Microphone\n")
    (tmp_path / "running").write_text(running + "\n")
    os.environ["FAKE_DIR"] = str(tmp_path)
    return str(exe)


def dev(tmp_path, k):
    return (tmp_path / k).read_text().strip()


def test_helper_backend_file_in_captured_out(tmp_path):
    exe = fake(tmp_path)
    grok_says = bytes(range(256)) * 10
    (tmp_path / "grok.raw").write_bytes(grok_says)
    said = b"\x05\x06" * 400
    ws = FakeWS([{"t": "talk", "on": True}, said, {"t": "talk", "on": False}], wait_s=0.8)
    b = G.HelperBackend("BlackHole 2ch", "BlackHole 16ch", exe=exe, journal=str(tmp_path / "hold.json"))
    asyncio.run(G.Pipe(b).run(ws))
    assert (tmp_path / "play.dev").read_text().strip() == "BlackHole 2ch"
    assert (tmp_path / "cap.dev").read_text().strip() == "BlackHole 16ch"
    assert (tmp_path / "played.raw").read_bytes() == said          # his voice into Grok's mic
    assert b"".join(x for k, x in ws.sent if k == "bytes") == grok_says  # Grok's voice to the phone
    assert dev(tmp_path, "out") == "MacBook Pro Speakers"  # the Mac's output put back
    assert dev(tmp_path, "in") == "MacBook Pro Microphone"  # the input never touched (app setting route)
    assert not (tmp_path / "hold.json").exists()
    texts = [x for k, x in ws.sent if k == "text"]
    assert texts[0]["t"] == "ready" and texts[1] == {"t": "hint", "why": G.START_HINT}


def test_no_hint_when_grok_already_listens(tmp_path):
    exe = fake(tmp_path, running="1")
    (tmp_path / "grok.raw").write_bytes(b"")
    ws = FakeWS([], wait_s=0.3)
    asyncio.run(G.Pipe(G.HelperBackend("BlackHole 2ch", "BlackHole 16ch", exe=exe,
                                       journal=str(tmp_path / "hold.json"))).run(ws))
    assert [x["t"] for k, x in ws.sent if k == "text"] == ["ready"]


def test_hard_cut_the_hold_puts_back_by_itself(tmp_path):
    """The bridge killed hard: the kernel closes the hold's stdin and the hold puts back, no close()."""
    exe = fake(tmp_path)
    (tmp_path / "grok.raw").write_bytes(b"")

    async def go():
        b = G.HelperBackend("BlackHole 2ch", "BlackHole 16ch", exe=exe, journal=str(tmp_path / "hold.json"),
                            switch_input=True)
        await b.start()
        assert (dev(tmp_path, "in"), dev(tmp_path, "out")) == ("BlackHole 2ch", "BlackHole 16ch")
        b.hold.stdin.close()
        await asyncio.wait_for(b.hold.wait(), 5)
        assert (dev(tmp_path, "in"), dev(tmp_path, "out")) == ("MacBook Pro Microphone", "MacBook Pro Speakers")
        await b.close()  # the rest of the call ends cleanly after a lost hold
    asyncio.run(go())
    assert (dev(tmp_path, "in"), dev(tmp_path, "out")) == ("MacBook Pro Microphone", "MacBook Pro Speakers")
    assert not (tmp_path / "hold.json").exists()


def test_leftover_journal_put_back_and_his_own_change_kept(tmp_path, monkeypatch):
    """A hold killed outright left its journal: the next call (or the bridge's start) puts back,
    but never over a device he chose himself meanwhile."""
    exe = fake(tmp_path)
    j = tmp_path / "hold.json"
    j.write_text("{}")
    (tmp_path / "hold.json.out.prev").write_text("MacBook Pro Speakers\n")
    (tmp_path / "hold.json.out.set").write_text("BlackHole 16ch\n")
    (tmp_path / "out").write_text("BlackHole 16ch\n")
    (tmp_path / "hold.json.in.prev").write_text("MacBook Pro Microphone\n")
    (tmp_path / "hold.json.in.set").write_text("BlackHole 2ch\n")
    (tmp_path / "in").write_text("AirPods\n")  # he switched the input himself
    monkeypatch.setattr(G, "helper_path", lambda: tmp_path / "bin" / "grokaudio")
    monkeypatch.setattr(G, "journal_path", lambda: j)
    assert G.restore_leftover() is False  # no helper built: nothing runs
    (tmp_path / "bin").mkdir()
    os.symlink(exe, tmp_path / "bin" / "grokaudio")
    assert G.restore_leftover() is True
    assert dev(tmp_path, "out") == "MacBook Pro Speakers"
    assert dev(tmp_path, "in") == "AirPods"
    assert not j.exists()
    assert G.restore_leftover() is False  # nothing left: nothing touched


def test_hold_failure_is_said_plainly(tmp_path):
    exe = tmp_path / "grokaudio"
    exe.write_text('#!/bin/sh\ncase "$1" in running) echo 0;; hold) echo "no device named BlackHole 16ch" >&2; exit 3;; esac\n')
    exe.chmod(exe.stat().st_mode | stat.S_IEXEC)
    b = G.HelperBackend("BlackHole 2ch", "BlackHole 16ch", exe=str(exe), journal=str(tmp_path / "hold.json"))
    try:
        asyncio.run(b.start())
        raise AssertionError("start should fail")
    except RuntimeError as e:
        assert "no device named BlackHole 16ch" in str(e)
