"""play_sounds, the fleet side (L-192, Dec 12, 2026): an agent plays the owner named app sounds, each after
a spoken label in its own voice, so he can choose a sound hands-free.


The voice bridge does the work (voice/bridge/app/playsounds.py, POST /api/play_sounds) and the page on
his device plays it (voice/web/playsounds.js). Registered by fleet.py build_mcp(), like errandstools.py;
`fleet.py play-sounds` is the same from a shell.

play_sound (L-299, Dec 16, 2026): one named sound on an event of the agent's own, no spoken label, on
a turn he did not start (first use: The Mailman plays message_sent once per confirmed send). Bridge
POST /api/play_sound: respects mute and his sounds-off setting, skipped with the app in the
background, one sound per agent every 5 seconds, an event_id plays at most once. From a shell or a
daemon: `fleet.py play-sounds --cue message_sent --sender NAME [--event ID]`.
"""

from __future__ import annotations

import json
from typing import Any, Callable

USAGE = ("usage: fleet.py play-sounds --list | fleet.py play-sounds [--sender NAME] [--device D] "
         "SOUND[=LABEL] ... (for example round_end_a='Option A' round_end_b='Option B') | "
         "fleet.py play-sounds --cue SOUND --sender NAME [--event ID] [--device D] (one sound, no label)")


def _j(o) -> str:
    return json.dumps(o, separators=(",", ":"))


def parse_items(args: list) -> list:
    """CLI words SOUND or SOUND=LABEL -> [{sound, label}]."""
    out = []
    for a in args:
        sound, _, label = str(a).partition("=")
        out.append({"sound": sound.strip(), "label": label.strip()})
    return out


def play(http, caller: Callable[[str], dict], items, sender: str, device: str = "", list_only: bool = False) -> dict:
    """The tool's work: the names (list_only), or the bridge's answer to a play."""
    if list_only:
        out = http("GET", "/api/play_sounds/names", None, 15)
        if isinstance(out, dict) and out.get("names"):
            out["note"] = ("round_end_a/b/c are the Lightning round end choices (setting roundEndSound a, b, c); "
                           "round_complete_* are roundCompleteSound, round_toggle_* roundToggleSound; the rest are "
                           "the Settings sound list.")
        return out if isinstance(out, dict) else {"ok": False, "code": "bad_answer", "message": "The bridge gave no list."}
    if not str(sender or "").strip():
        return {"ok": False, "code": "bad_args", "message": "Identify yourself: pass sender (your session id or persona name)."}
    me = caller(sender) or {}
    sid = str(me.get("session_id") or "")
    if not sid:
        return {"ok": False, "code": "not_with_him",
                "message": "This call does not come from a fleet session the bridge knows, so it cannot tell whether he "
                           "is with you. Call it from your own session."}
    if isinstance(items, str):
        try:
            items = json.loads(items)
        except ValueError:
            items = parse_items(items.split())
    body = {"items": items, "session_id": sid, "by": f"agent:{str(sender).strip()[:60]}",
            "name": str(me.get("name") or me.get("title") or sender)[:80], "device": str(device or "").strip()}
    out = http("POST", "/api/play_sounds", body, 60)
    if not isinstance(out, dict):
        return {"ok": False, "code": "bad_answer", "message": "The bridge gave no answer."}
    if "code" in out and "message" not in out and "detail" in out:
        out = dict(out, ok=False, message=out["detail"])
    if out.get("code") in ("http_404", "http_405"):
        return {"ok": False, "code": "bridge_needs_update",
                "message": "The voice bridge does not have play_sounds yet (it updates with the next deploy)."}
    return out


def cue(http, caller: Callable[[str], dict], sound: str, sender: str, event_id: str = "", device: str = "") -> dict:
    """play_sound's work: one named sound, no label, on the agent's own event."""
    if not str(sender or "").strip():
        return {"ok": False, "code": "bad_args", "message": "Identify yourself: pass sender (your persona name)."}
    me = caller(sender) or {}
    who = str(me.get("name") or me.get("title") or sender).strip()[:80]
    body = {"sound": str(sound or "").strip(), "by": who, "event_id": str(event_id or "").strip()[:200],
            "session_id": str(me.get("session_id") or ""), "name": who, "device": str(device or "").strip()}
    out = http("POST", "/api/play_sound", body, 15)
    if not isinstance(out, dict):
        return {"ok": False, "code": "bad_answer", "message": "The bridge gave no answer."}
    if "code" in out and "message" not in out and "detail" in out:
        out = dict(out, ok=False, message=out["detail"])
    if out.get("code") in ("http_404", "http_405"):
        return {"ok": False, "code": "bridge_needs_update",
                "message": "The voice bridge does not have play_sound yet (it updates with the next deploy)."}
    return out


def register(mcp, http, caller: Callable[[str], dict]):
    """http(method, path, body, timeout): the bridge call (fleet.py _ble). caller(sender): who is calling."""

    @mcp.tool()
    def play_sounds(sender: str, items: Any = None, device: str = "", list_only: bool = False) -> str:
        """Play the owner named app sounds on the device he is using, each after a short spoken label in
        your voice, so he can hear and choose sounds hands-free (for example the Lightning round end
        sound choices). items: up to 6 of {"sound": NAME, "label": "Option A"} (label optional, up to 40
        characters), about 20 seconds in all. Names are the app's own: list_only=true returns them
        (round_end_a/b/c are the setting roundEndSound a, b, c). It plays through the same path and
        volume as the sounds in use (AirPods, driving mode), respects mute, changes no setting, and is
        logged (client log and spoken log) with your name. Only on a turn he started or in answer to
        his request: the bridge refuses unless he is on your session or spoke to you in the last 5
        minutes. Refused with a plain reason when no device is in use, the app is not in front (in the
        background or locked: nothing plays later), he is talking, or the app is muted; while a reply
        is being said it waits for its end (up to 20 s). The call returns when the sounds are done
        (played: the names heard), so say your own reply after it, not before. Then ask him which he
        wants and set it with set_app_setting."""
        if list_only:
            return _j(play(http, caller, None, sender, list_only=True))
        return _j(play(http, caller, items, sender, device))

    @mcp.tool()
    def play_sound(sender: str, sound: str, event_id: str = "", device: str = "") -> str:
        """Play the owner one named app sound, with no spoken label, on the device he is using, when
        something of yours happens (for example message_sent when a message you sent for him is
        confirmed sent). Allowed on a turn he did not start. Skipped (a plain refusal, nothing later)
        when the app is muted, his app sounds are off, the app is in the background or the phone is
        locked, or he is talking; waits for a reply being said to end. One sound per agent every 5
        seconds (more are skipped, code too_soon). event_id (optional, your own id for the event, for
        example the message id): the same event_id never plays twice. Names: play_sounds
        list_only=true. Returns as soon as the app has it (status playing or waiting)."""
        return _j(cue(http, caller, sound, sender, event_id, device))


def cmd(argv: list, http, caller: Callable[[str], dict]) -> int:
    """fleet.py play-sounds: --list, or SOUND[=LABEL] ... [--sender NAME] [--device D]."""
    args, sender, device, cue_name, event_id = [], "", "", "", ""
    it = iter(argv)
    for a in it:
        if a == "--cue":
            cue_name = next(it, "")
        elif a == "--event":
            event_id = next(it, "")
        elif a == "--sender":
            sender = next(it, "")
        elif a == "--device":
            device = next(it, "")
        elif a in ("-h", "--help"):
            print(USAGE)
            return 0
        else:
            args.append(a)
    if cue_name:
        out = cue(http, caller, cue_name, sender, event_id, device)
        print(_j(out))
        return 0 if out.get("ok") else 1
    if "--list" in args:
        out = play(http, caller, None, sender, list_only=True)
        if out.get("names"):
            for n in out["names"]:
                print(n["sound"] + (f"  ({n['setting']} {n['value']})" if n.get("setting") else ""))
            return 0
        print(_j(out))
        return 1
    if not args:
        print(USAGE)
        return 2
    out = play(http, caller, parse_items(args), sender or "cli", device)
    print(_j(out))
    return 0 if out.get("ok") else 1
