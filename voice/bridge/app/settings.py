"""App settings held on the bridge, so agents can read and set them for the owner (fleet MCP
app_settings / set_app_setting) and every device of the owner's sees the same ones.

  GET /api/settings                 {schema, scopes: {"global": {...}, "device:<id>": {...},
                                     "session:<sid>": {...}}}; each key {value, updated, by}
  PUT /api/settings                 {scope, values: {key: value | null}, by?, device?}
                                     null takes the key back to the app's default (kept as
                                     {value: null, updated}, so devices follow the reset)
  PUT /api/settings/native          {device, status, result?}: the iPhone page's report of the
                                     shell's own settings (Connection screen, keep awake;
                                     voice/web/link.js). Answers {pending: {key: value}}: an
                                     agent's change for the page to apply and report back

The shell's own settings (NATIVE_KEYS: linkEnabled, linkMode, keepAwake) are the phone's truth:
the report keeps them and the read-only linkStatus (with the paired Macs); a change by anyone but
the page itself is checked by link_refusal (a route that could cut the phone off is refused, 409
unsafe) and kept pending until the phone applies it (applied, or error with what was asked).

Only the keys in SCHEMA exist, each in one kind of scope: "global" (every device), "device"
(one phone or Mac, by the page's device id) or "session" (one session). The page
(voice/web/settings.js) still keeps its own copy in localStorage: it works the same with an old
bridge or none, pushes what was changed on it, and takes what changed here.

Not settable here, ever: anything that gates safety (pairing, approvals, the Bluetooth write
allow list, permission modes, device trust). Those keys are refused with 403 by name, and no
other key outside SCHEMA is accepted. Voice and speed already live on the bridge
(/api/voices/defaults, /api/sessions/{id}/voice) and are not duplicated here.

Every change is logged to config/settings_log.jsonl: when, scope, key, old, new, and who
("agent:<sender>" from the fleet tools, the device id from the page).
"""

from __future__ import annotations

import json
import math
import os
import re
import threading
import time
from pathlib import Path

SCHEMA: dict[str, dict] = {
    "rosterSort": {"scope": "global", "type": "enum", "values": ["attention", "recent", "mine", "name", "machine"],
                   "default": "attention", "label": "Sessions list order"},
    "showTest": {"scope": "global", "type": "bool", "default": False,
                 "label": "Show test sessions (closed or finished scratch sessions) in the list"},
    "wakeEndPhrases": {"scope": "global", "type": "phrases", "default": ["send it", "over", "that's all", "end message"],
                       "label": "Wake words: phrases that end and send a spoken message"},
    "wakeLeavePhrases": {"scope": "global", "type": "phrases", "default": ["standby", "that's all for now"],
                         "label": "Wake words: phrases that end a conversation (back to Waiting for Hey)"},
    "commandWake": {"scope": "global", "type": "text", "max": 40, "default": "Hey Command",
                    "label": "Command wake word: only a message that starts with it is a command (tell, switch, "
                             "voice, mute ...); every other message goes to the agent word for word"},
    "userName": {"scope": "global", "type": "text", "max": 40, "default": "The owner",
                 "label": "Their name, as agents' greetings say it ({name})"},
    "wakeSendPauseSec": {"scope": "global", "type": "number", "min": 1.5, "max": 6, "default": 2.5,
                         "label": "Wake words: seconds of silence that send an addressed message"},
    "wakeSilenceSec": {"scope": "global", "type": "number", "min": 2, "max": 120, "default": 20,
                       "label": "Wake words: seconds of silence before an empty dictation gives up"},
    "wakeNamePauseSec": {"scope": "global", "type": "number", "min": 0.5, "max": 2.5, "step": 0.1, "default": 1.0,
                         "label": "Wake words: seconds of silence after \"Hey <name>\" before the agent says its name "
                                  "(talk on sooner and it stays silent; the wake tone alone confirms the switch)"},
    "sttMode": {"scope": "device", "type": "enum", "values": ["mac", "parakeet", "apple"], "default": "mac",
                "label": "Transcription: on the Mac, or on the phone (parakeet, apple; iPhone app only)"},
    "pauseSec": {"scope": "device", "type": "number", "min": 1, "max": 5, "step": 0.5, "default": 2.5,
                 "label": "Hands-free: seconds of silence that end an utterance"},
    "viewReturnSec": {"scope": "global", "type": "number", "min": 3, "max": 120, "default": 20,
                      "label": "Reading along: seconds after their own scroll before the view returns to the spoken words"},
    "drivingMode": {"scope": "global", "type": "bool", "default": False,
                    "label": "Driving mode: every message from the app asks for spoken replies of at most two "
                             "sentences, and navigation phrases in their dictation are treated as background audio"},
    "drivingAuto": {"scope": "global", "type": "bool", "default": True,
                    "label": "Driving mode follows the iPhone's motion (on by default): the phone turns drivingMode on "
                             "when it is sure the car is moving and off a few minutes after the drive. Off: drivingMode "
                             "stays as set by hand (an agent or a Shortcut)"},
    "shareSeenStateWithAgents": {"scope": "global", "type": "bool", "default": False,
                                 "label": "Tell agents what I've seen or heard of their replies (the \"has not seen "
                                          "or heard\" flag on messages, and the session_receipts tool); off by default"},
    "readAll": {"scope": "session", "type": "bool", "default": True,
                "label": "Read every reply of this session aloud"},
    "backgroundReplies": {"scope": "session", "type": "enum", "values": ["quiet", "normal"], "default": None,
                          "label": "Background replies (to turns the owner did not start, such as a fleet message): quiet "
                                   "(not spoken, no notice, folded into one line) or normal; unset: quiet. The first "
                                   "answer to their own exchange minutes after their turn is spoken. An agent's first "
                                   "line [quiet] or [attention] overrides it (quietmode.py)"},
    "blockedVoice": {"scope": "global", "type": "bool", "default": True,
                     "label": "Trial: when a session becomes blocked on a permission prompt, the system voice says "
                              "\"<name> is blocked and needs you.\" once, only when nothing else is being said "
                              "(never over a reply or while the owner talks); not in the Settings screen (web/blockedvoice.js)"},
    "liveHandoff": {"scope": "global", "type": "bool", "default": True,
                    "label": "Trial: live handoff. An agent passes the owner to another session (fleet hand_to), which talks "
                             "with them itself until it calls hand_back or the owner says \"next\" or \"back to the operator\" "
                             "as the whole utterance; not in the Settings screen (livehandoff.py, web/livehandoff.js)"},
    "phoneAlerts": {"scope": "device", "type": "bool", "default": True,
                    "label": "Pop-ups for attention alerts (priority 2 and 3) on this device: who it is from and a short "
                             "line, a tap opens that session. Silent: never a sound or a voice. In quiet hours "
                             "only priority 3; priority 2 waits until 8 AM (phonealerts.py)"},
    "pressSounds": {"scope": "device", "type": "bool", "default": True,
                    "label": "Remote buttons (Bluetooth, Flic): a short sound when a press and its release are taken, a soft thud when nothing came of it"},
    "doublePressNext": {"scope": "device", "type": "bool", "default": True,
                        "label": "Bluetooth talk button and on-screen mic: while an agent is speaking (playing, not paused), "
                                 "a double press goes to the next message, whatever the double press is set to; paused or "
                                 "nothing speaking, it does what the double press is set to. Off: always what it is set to"},
    "buttonHoldBackSec": {"scope": "device", "type": "number", "min": 0, "max": 4, "step": 0.5, "default": 0.5,
                          "label": "Remote button: seconds a talk waits after release, so a tap can send it silently or two taps cancel it (0: send at once)"},
    "buttonMap": {"scope": "device", "type": "buttonmap", "default": None,
                  "label": "What each Bluetooth button does: per button a press and a hold action, and what 2 or more quick "
                           "presses do (presses; a talk button's default: n presses pick pinned agent n - 1, and while an agent is "
                           "speaking a double press goes to the next message (doublePressNext); a side button's: nothing; "
                           "iPhone app only)"},
    "lockTalkPath": {"scope": "global", "type": "bool", "default": True,
                     "label": "Internal: lock screen talk (Apple Push to Talk) for paired buttons on the phone; false turns "
                              "it off everywhere (a kill flag, not shown in the app)"},
    "talkMuted": {"scope": "device", "type": "bool", "default": False,
                  "label": "Muted: mic and voice off on this device. Nothing is spoken (replies show as text), and the "
                           "microphone is closed: wake word, hands-free and the always-on mic stop, and a talk press records "
                           "nothing. Unmuting brings back the mic state from before"},
    "outsideCapture": {"scope": "device", "type": "enum", "values": ["always", "ptt"], "default": "always",
                       "label": "Bluetooth button outside the app (iPhone): always (the always-on mic: once the app has "
                                "been opened it keeps the mic on, the orange dot stays lit and it uses some battery; a press "
                                "records at once with no Apple chimes; the audio is dropped on the phone unless a press or a "
                                "listening mode is on) or ptt (Apple Push to Talk for every press, as before)"},
    "alwaysOnMic": {"scope": "device", "type": "enum", "values": ["phone", "headset"], "default": "phone",
                    "label": "Which mic the always-on mic uses (iPhone): phone (the iPhone's own mic; AirPods stay in "
                             "high-quality music mode) or headset (the headset's mic; AirPods switch to call quality while it runs)"},
    "audioLock": {"scope": "device", "type": "enum", "values": ["call", "callPlain", "callSolo"],
                  "default": "call",
                  "label": "iPhone build 18 and later: the one audio setup the app holds steadily while it is on (never "
                           "changed by a press, a reply or the background). call (Standard, the default): AirPods mic, AirPods "
                           "in call quality, other apps' music keeps playing at call quality, echo cancelling. callPlain "
                           "(No echo cancelling): lets Maps speak directions; driving mode switches to it and back to the "
                           "mode before when it turns off (noisy places transcribe worse). "
                           "callSolo (Call mode, app audio only): like Standard, other apps' music stops, AirPods presses talk"},
    "lockCueMode": {"scope": "global", "type": "enum", "values": ["vp", "standard", "begin"], "default": "standard",
                    "label": "Internal: how a locked Bluetooth press's recording engine plays the listening sound (vp: voice "
                             "processing on; standard: the thirteenth build's engine; begin: vp started at the begin of the "
                             "transmission). Fourteenth iPhone build and later; not shown in the app"},
    "lockListenGainDb": {"scope": "global", "type": "number", "min": 0, "max": 30, "default": 0,
                         "label": "Internal: plain gain in dB on the listening tone while a locked press transmits (iOS "
                                  "plays app audio about 30 dB quieter on the speaker then). Same samples and pitch, only "
                                  "louder; peak capped at -12 dBFS. 0 matches the in-app level. Sixteenth iPhone build and "
                                  "later; not shown in the app"},
    "lockThinkingGainDb": {"scope": "global", "type": "number", "min": 0, "max": 33, "default": 0,
                           "label": "Internal: plain gain in dB on the original thinking pad handed to the app while it "
                                    "is away (same pitch and sound, only louder; peak capped at -12 dBFS). 0 matches "
                                    "the in-app level; not shown in the app"},
    "lockTalkHoldSec": {"scope": "global", "type": "number", "min": 0, "max": 3600, "default": 600,
                        "label": "Internal: after a lock screen talk transmission the agent stays the channel's speaker "
                                 "this many seconds past the last use, so iOS keeps the audio session and the headset "
                                 "with the phone; 0 turns it off (not shown in the app)"},
    # Page settings that used to be this device's own (Settings > Listening, Thinking
    # sound, Connection lost sound): now synced like the others, so agents can read and set them.
    "speakHere": {"scope": "device", "type": "bool", "default": False,
                  "label": "Speak on this device always, even when the owner last used another"},
    "bargeIn": {"scope": "device", "type": "bool", "default": True,
                "label": "Barge-in: talking over a reply stops it"},
    "interruptOnSpeak": {"scope": "device", "type": "bool", "default": False,
                         "label": "Barge-in also interrupts the session's turn"},
    "cuesOn": {"scope": "device", "type": "bool", "default": True,
               "label": "Play sounds while waiting (tick, chime and the thinking sound)"},
    "cuesDb": {"scope": "device", "type": "number", "min": -36, "max": -6, "step": 1, "default": -24,
               "label": "Volume of the app's short sounds, in dB"},
    "listenSound": {"scope": "device", "type": "bool", "default": True,
                    "label": "Soft listening sound while the owner is being recorded"},
    "backOnlineSay": {"scope": "device", "type": "bool", "default": True,
                      "label": "After the Mac was out of reach, one short spoken line if something was waiting"},
    "linkLostSec": {"scope": "device", "type": "number", "min": 5, "max": 60, "step": 5, "default": 10,
                    "label": "Connection lost sound: seconds out of reach before it plays"},
    # The iPhone shell's own Connection screen (LinkShell.swift). The phone is the truth: the page
    # reports these (PUT /api/settings/native, voice/web/link.js); an agent's change is kept
    # pending until the page applies it through Capacitor.Plugins.Link and reports back.
    "linkEnabled": {"scope": "device", "type": "bool", "default": False, "native": "link",
                    "label": "iPhone app, Connection screen: Connect without Tailscale. It takes effect the next "
                             "time the app starts. An agent's change is pending until the phone applies it; turning "
                             "it off is refused while the phone reports Tailscale not answering, and turning it on "
                             "with the route on link only follows linkMode's rule"},
    "linkMode": {"scope": "device", "type": "enum", "values": ["auto", "tailscale", "link"], "default": "auto",
                 "native": "link",
                 "label": "iPhone app, Connection screen: the route while Connect without Tailscale is on. auto "
                          "(Tailscale when it answers, else the link), tailscale (Tailscale only), link (the link "
                          "only, no fallback). Agents: link is refused unless a Mac is paired and the phone reported "
                          "the link connected in the last 5 minutes; tailscale is refused while the phone reports "
                          "Tailscale not answering. Pending until the phone applies it"},
    "linkStatus": {"scope": "device", "type": "report", "readonly": True, "default": None, "native": "link",
                   "label": "iPhone app, read only: the phone's own report of its connection: switch (stored), "
                            "enabled (running this launch), mode, state (link: off, connecting, direct, relayed, "
                            "refused, down), route (the last one used), tailscale (answering), line, and macs (the "
                            "paired Macs, the first in use), and from iPhone builds with AppControl.shellSettings: "
                            "keepAwake, lockProbe, bridgeURLSet (iOS Settings app). Pairing and removing a Mac and "
                            "the bridge URL stay theirs, on the phone"},
    "keepAwake": {"scope": "device", "type": "bool", "default": True, "native": "shell",
                  "label": "iPhone app (iOS Settings > Agent Operator): keep the screen awake while the app is open. "
                           "Needs an iPhone build with AppControl.setShellSetting (a newer build); an older "
                           "build does not report it and the bridge refuses the change. Pending until applied"},
}

# Native keys the page applies (link.js) and reports; their entries may carry pending, applied, error.
NATIVE_KEYS = {"linkEnabled": "switch", "linkMode": "mode", "keepAwake": "keepAwake"}  # key -> report field
ROUTE_KEYS = ("linkEnabled", "linkMode")  # the ones that can cut the phone off (link_refusal)
LINK_UP = ("direct", "relayed")
LINK_FRESH_SEC = 300  # a "link connected" report older than this does not count
READONLY_TEXT = ("{key} is read only: the phone reports it. Pairing and removing a paired Mac stay in "
                 "The owner's hands, on the phone (the Connection screen).")

# The one button catalogue (voice/web/buttonactions.js, the same table as the app's
# ButtonActionsPure.swift): which action may go on a press or a hold. Read from the page's file
# between its catalogue markers, so the three never drift (web/tests/buttonactions.test.mjs).
BUTTON_TARGETS = ("screen", "operator", "last")
# The multi-press gap floor (buttonmap.js GAP_MIN_MS): the owner's Pryme's presses reach the phone on a
# 390 ms grid, so a fast double press measures a 390 ms gap; under 450 it would split in two.
BUTTON_GAP_MIN = 450
_CATALOGUE_JS = Path(__file__).resolve().parents[2] / "web" / "buttonactions.js"


def load_button_catalogue(path: Path = _CATALOGUE_JS) -> dict | None:
    try:
        m = re.search(r"// catalogue:begin\nexport const CATALOGUE = (.*?);\n// catalogue:end", path.read_text(), re.S)
        cat = json.loads(m.group(1)) if m else None
    except (OSError, ValueError):
        return None
    return cat if isinstance(cat, dict) and isinstance(cat.get("actions"), list) else None


BUTTON_CATALOGUE = load_button_catalogue()
if BUTTON_CATALOGUE:
    # Agents read the choices from the schema (fleet app_buttons): id, words, where, locked.
    SCHEMA["buttonMap"]["actions"] = [
        {k: a.get(k) for k in ("id", "label", "group", "press", "hold", "locked", "note")}
        for a in BUTTON_CATALOGUE["actions"] if a.get("id") != "none" and (a.get("press") or a.get("hold"))]
    SCHEMA["buttonMap"]["targets"] = list(BUTTON_TARGETS)
    # Press counts on a talk button (buttonactions.js defaultPress): the defaults, and what else fits.
    SCHEMA["buttonMap"]["presses"] = {
        "counts": "2 to 10 quick presses of any button (a talk button's and a side button's defaults differ)",
        "values": "any press action id, agent:<session id> for one agent, or null for nothing",
    }

# Safety gates: never settable through the store, whatever the caller.
SAFETY = re.compile(r"pair|approv|permission|allow|trust|grant|token|secret|auth|^ble|bluetooth|^devices?$|unlock|"
                    r"skip|danger", re.I)
SAFETY_TEXT = ("{key} gates safety (pairing, approvals, the Bluetooth allow list, permission modes, "
               "device trust): only the owner changes it, in the app or on the Mac. It is not a setting here.")
ELSEWHERE = {"voice": "set_default_voice or set_session_voice (/api/voices/defaults, /api/sessions/{id}/voice)",
             "speed": "set_default_voice or set_session_voice (/api/voices/defaults, /api/sessions/{id}/voice)",
             "systemVoice": "set_default_voice (/api/voices/defaults)",
             "greeting": "set_session_voice (/api/sessions/{id}/voice)",
             "pins": "pin_session (/api/roster/pins)",
             "nicknames": "set_session_nicknames"}

MAX_PHRASES = 12
MAX_PHRASE = 40
SCOPE_RE = re.compile(r"^(global|device:[A-Za-z0-9_.-]{1,64}|session:[A-Za-z0-9_-]{1,64})$")


class SettingError(Exception):
    def __init__(self, status: int, code: str, message: str, **extra):
        super().__init__(message)
        self.status, self.code, self.message, self.extra = status, code, message, extra

    def body(self) -> dict:
        return {"ok": False, "code": self.code, "message": self.message, "detail": self.message, **self.extra}


def scope_kind(scope: str) -> str:
    return scope.split(":", 1)[0]


def _norm_phrase(s: str) -> str:
    """As the page's wake.js norm: lower case, letters, digits, apostrophes, single spaces."""
    s = re.sub(r"[^a-z0-9' ]+", " ", str(s).lower().replace("’", "'"))
    return " ".join(s.split())


def check_value(key: str, value):
    """The value as stored, or raises SettingError (400) in plain words."""
    spec = SCHEMA[key]
    t = spec["type"]
    bad = lambda why: SettingError(400, "bad_value", f"{key}: {why}", key=key)  # noqa: E731
    if t == "bool":
        if not isinstance(value, bool):
            raise bad("true or false.")
        return value
    if t == "enum":
        if value not in spec["values"]:
            raise bad(f"one of {', '.join(spec['values'])}.")
        return value
    if t == "number":
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
            raise bad(f"a number from {spec['min']} to {spec['max']}.")
        if not spec["min"] <= value <= spec["max"]:
            raise bad(f"from {spec['min']} to {spec['max']} (got {value}).")
        v = float(value)
        if spec.get("step"):
            v = round(round(v / spec["step"]) * spec["step"], 6)  # 0.7, not 0.7000000000000001
        return int(v) if isinstance(value, int) and v.is_integer() else v
    if t == "text":
        if not isinstance(value, str) or any(ord(c) < 32 or ord(c) == 127 for c in value):
            raise bad("one line of plain text.")
        v = " ".join(value.split())
        if not v or len(v) > spec["max"]:
            raise bad(f"1 to {spec['max']} characters.")
        return v
    if t == "phrases":
        if isinstance(value, str):
            value = re.split(r"[,;\n]", value)
        if not isinstance(value, list) or not all(isinstance(x, str) for x in value):
            raise bad("a list of short phrases.")
        out = []
        for x in value:
            n = _norm_phrase(x)
            if n and n not in out:
                out.append(n)
        if not out or len(out) > MAX_PHRASES or any(len(x) > MAX_PHRASE for x in out):
            raise bad(f"1 to {MAX_PHRASES} phrases, each up to {MAX_PHRASE} characters.")
        return out
    if t == "buttonmap":
        return check_button_map(value, bad)
    raise bad("unknown type")  # pragma: no cover


MAX_BUTTON_DEVICES = 8
MAX_BUTTONS = 16
_PLAIN = re.compile(r"^[A-Za-z0-9_.:|-]{1,80}$")


MAX_PRESSES = 10
_AGENT_PICK = re.compile(r"^agent:[A-Za-z0-9_.:-]{1,80}$")


# Press count defaults, version 2 (buttonmap.js PRESS_DEFAULTS_V): n >= 2
# presses pick pinned agent n - 1. Version 1 (a map without "pv": 2) meant a double press swaps to
# the previous agent where "2" was not stored; such a map keeps that, written out, as it comes in
# (check_button_map) or as the bridge starts (SettingsStore.migrate_press_defaults).
PRESS_DEFAULTS_V = 2
V1_PRESSES = {"2": "swap"}
TALK_HOLDS = {"talk", "quiet"}  # buttonactions.js TALK_IDS: a button whose hold talks counts presses


def default_press(n: int, role: str = "talk"):
    """What n quick presses do by default (buttonactions.js defaultPress): on a talk button n >= 2
    picks pinned agent n - 1 (the catalogue's defaults.presses, then the rule); on a side button
    (its hold does not talk) every count is nothing until set."""
    if role != "talk":
        return None
    d = ((BUTTON_CATALOGUE or {}).get("defaults") or {}).get("presses") or {}
    if str(n) in d:
        return d[str(n)]
    return f"pin{n - 1}" if 3 <= n <= MAX_PRESSES else None


if BUTTON_CATALOGUE:
    SCHEMA["buttonMap"]["presses"]["defaults"] = {str(n): default_press(n) for n in range(2, MAX_PRESSES + 1)}
    SCHEMA["buttonMap"]["presses"]["sideDefaults"] = {str(n): None for n in range(2, MAX_PRESSES + 1)}


def check_presses(value, allowed_press, bad, role: str = "talk"):
    """A talk button's press counts (buttonmap.js cleanPresses): {"2": id, ...} for 2 to 10
    presses; an id is a press action, "agent:<session id>", or None (Nothing). A count set to
    its default is not stored. None or {}: all default."""
    if value in (None, {}):
        return None
    if not isinstance(value, dict):
        raise bad('presses is {"2": action, "3": action, ...} (2 to 10 quick presses).')
    out = {}
    for k, v in value.items():
        if not str(k).isdigit() or not 2 <= int(k) <= MAX_PRESSES or str(int(k)) != str(k):
            raise bad(f"presses: '{k}' is not a press count (2 to {MAX_PRESSES}).")
        if v in ("", "none"):
            v = None
        if v is not None and not (isinstance(v, str) and (v in allowed_press or _AGENT_PICK.match(v))):
            raise bad(f"'{v}' cannot go on {k} presses. Allowed: a press action ({', '.join(sorted(allowed_press))}), "
                      "agent:<session id>, or none.")
        if v != default_press(int(k), role):
            out[str(int(k))] = v
    return out or None


def check_button_map(value, bad):
    """The page's button map (buttonmap.js normalizeMap shape), checked against the catalogue:
    {target, gapMs, devices: {<device id>: {name, buttons: {<key>: {press, hold}}}}}. An action
    not allowed in its place is refused by name (the page would silently drop it)."""
    cat = BUTTON_CATALOGUE
    if not cat:
        raise bad("the bridge cannot read the button catalogue (voice/web/buttonactions.js), so it takes no change.")
    allowed = {w: {a["id"] for a in cat["actions"] if a.get(w) and a["id"] != "none"} for w in ("press", "hold")}
    if not isinstance(value, dict):
        raise bad("an object: {target, gapMs, devices: {<device id>: {name, buttons: {<key>: {press, hold}}}}}.")
    target = value.get("target", "screen")
    if target not in BUTTON_TARGETS:
        raise bad(f"target is one of {', '.join(BUTTON_TARGETS)}.")
    gap = value.get("gapMs", BUTTON_GAP_MIN)
    if isinstance(gap, bool) or not isinstance(gap, (int, float)) or not math.isfinite(gap):
        raise bad(f"gapMs is a number of milliseconds ({BUTTON_GAP_MIN} to 800).")
    devices = value.get("devices", {})
    if not isinstance(devices, dict) or len(devices) > MAX_BUTTON_DEVICES:
        raise bad(f"devices is an object of at most {MAX_BUTTON_DEVICES} devices.")
    out = {"target": target, "gapMs": int(min(800, max(BUTTON_GAP_MIN, round(gap)))), "pv": PRESS_DEFAULTS_V, "devices": {}}
    for did, d in devices.items():
        if not _PLAIN.match(str(did)) or not isinstance(d, dict):
            raise bad("a device is {<device id>: {name, buttons}}.")
        name = d.get("name", "")
        if not isinstance(name, str) or len(name) > 80 or any(ord(c) < 32 for c in name):
            raise bad("a device name is one line, up to 80 characters.")
        buttons = d.get("buttons", {})
        if not isinstance(buttons, dict) or len(buttons) > MAX_BUTTONS:
            raise bad(f"buttons is an object of at most {MAX_BUTTONS} buttons.")
        clean = {}
        for key, b in buttons.items():
            if not _PLAIN.match(str(key)) or not isinstance(b, dict):
                raise bad("a button is {<key>: {press, hold}}.")
            pair = {}
            for where in ("press", "hold"):
                a = b.get(where)
                if a in (None, "", "none"):
                    pair[where] = None
                elif not isinstance(a, str) or a not in allowed[where]:
                    raise bad(f"'{a}' cannot go on a button's {where}. Allowed: {', '.join(sorted(allowed[where]))}.")
                else:
                    pair[where] = a
            raw = b.get("presses")
            if value.get("pv") != PRESS_DEFAULTS_V and pair["hold"] in TALK_HOLDS:
                # Saved under version 1: its unstored counts meant version 1's defaults.
                raw = {**V1_PRESSES, **raw} if isinstance(raw, dict) else dict(V1_PRESSES) if raw in (None, {}) else raw
            presses = check_presses(raw, allowed["press"], bad, "talk" if pair["hold"] in TALK_HOLDS else "side")
            if presses:
                pair["presses"] = presses
            clean[str(key)] = pair
        out["devices"][str(did)] = {"name": name, "buttons": clean}
    return out


def clean_link_report(st) -> dict | None:
    """The phone's Link.status() (LinkShell.swift LinkPlugin.full) as stored: known fields only,
    short. None when it is not a report at all."""
    if not isinstance(st, dict):
        return None
    out = {}
    for k in ("switch", "enabled", "tailscale", "keepAwake", "lockProbe", "bridgeURLSet"):
        if isinstance(st.get(k), bool):
            out[k] = st[k]
    if st.get("mode") in SCHEMA["linkMode"]["values"]:
        out["mode"] = st["mode"]
    for k, n in (("state", 20), ("route", 20), ("line", 120)):
        if isinstance(st.get(k), str):
            out[k] = st[k][:n]
    if isinstance(st.get("rtt_ms"), (int, float)) and not isinstance(st.get("rtt_ms"), bool):
        out["rtt_ms"] = int(st["rtt_ms"])
    if isinstance(st.get("macs"), list):
        out["macs"] = [{"id": str(m.get("id", ""))[:80], "name": str(m.get("name", ""))[:80]}
                       for m in st["macs"][:8] if isinstance(m, dict)]
    return out if "switch" in out or "mode" in out else None


def link_refusal(key: str, value, report: dict | None, now_ms: int) -> str | None:
    """Why an agent may not make this Connection change now (one sentence), or None. The rule
    (voice/web/link.js linkRefusal says the same, checked again on the phone with its live state):
      - link only (the switch on and linkMode link) needs a paired Mac and the link reported
        connected (direct or relayed) in the last LINK_FRESH_SEC; link only has no fallback
      - the switch off, or Tailscale only, is refused while the phone reports Tailscale not answering
      - nothing is known until the phone has reported once
    A reset (value None) means the default (switch off, auto). A shell key (keepAwake) is refused
    only when the phone's report does not carry it (an iPhone build without the method)."""
    if key not in ROUTE_KEYS:
        if not report or key not in report:
            return "This phone's app does not report it yet (it needs a newer iPhone build)."
        return None
    if value is None:
        value = SCHEMA[key]["default"]
    if not report:
        return "The phone has not reported its Connection settings yet (the iPhone app reports them when it opens)."
    on = value if key == "linkEnabled" else bool(report.get("switch"))
    mode = value if key == "linkMode" else report.get("mode", "auto")
    if on and mode == "link":
        if not report.get("macs"):
            return "Link only needs a paired Mac, and this phone has none: it would lose the Mac."
        fresh = now_ms - int(report.get("at") or 0) <= LINK_FRESH_SEC * 1000
        if report.get("state") not in LINK_UP or not fresh:
            return (f"Link only has no fallback, and the phone has not reported the link connected in the last "
                    f"{LINK_FRESH_SEC // 60} minutes (state {report.get('state') or 'unknown'}).")
    if report.get("tailscale") is False and ((key == "linkEnabled" and value is False) or (on and mode == "tailscale")):
        return "The phone reports Tailscale not answering: this change would leave it only Tailscale, and cut it off."
    return None


def check_key(key: str, scope: str) -> None:
    if key in SCHEMA:
        if SCHEMA[key].get("readonly"):
            raise SettingError(403, "read_only", READONLY_TEXT.format(key=key), key=key)
        want = SCHEMA[key]["scope"]
        if scope_kind(scope) != want:
            raise SettingError(400, "wrong_scope", f"{key} is a {want} setting"
                               + (f" (scope {want}:<id>)." if want != "global" else " (scope global)."), key=key)
        return
    if SAFETY.search(key):
        raise SettingError(403, "safety", SAFETY_TEXT.format(key=key), key=key)
    if key in ELSEWHERE:
        raise SettingError(400, "elsewhere", f"{key} is not kept here; use {ELSEWHERE[key]}.", key=key)
    raise SettingError(400, "unknown_key", f"No setting '{key}'. Settable: {', '.join(SCHEMA)}.", key=key)


class SettingsStore:
    """config/settings.json: {scope: {key: {"value", "updated" (ms, this bridge's clock), "by"}}}."""

    def __init__(self, path: Path, log_path: Path | None = None, now=time.time):
        self.path = Path(path)
        self.log_path = Path(log_path) if log_path else self.path.with_name("settings_log.jsonl")
        self.now = now
        self._lock = threading.Lock()

    def _load(self) -> dict:
        try:
            d = json.loads(self.path.read_text())
        except (OSError, ValueError):
            return {}
        if not isinstance(d, dict):
            return {}
        return {s: v for s, v in d.items() if SCOPE_RE.match(str(s)) and isinstance(v, dict)}

    def _save(self, d: dict) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(d, indent=1, ensure_ascii=False))
        os.replace(tmp, self.path)

    def value(self, key: str, scope: str = "global"):
        """One key's value now: the stored one, else the schema's default (a reset is the default)."""
        v = (self._load().get(scope) or {}).get(key)
        if isinstance(v, dict) and v.get("value") is not None:
            return v["value"]
        return SCHEMA.get(key, {}).get("default")

    def get(self, scope: str | None = None) -> dict:
        d = self._load()
        if scope:
            d = {scope: d.get(scope, {})}
        return {"schema": SCHEMA, "scopes": d}

    def put(self, scope: str, values: dict, by: str, from_device: bool = False) -> dict:
        """All or nothing: every key is checked before anything is written. from_device: the
        page itself (its own device's values); anyone else's change to a native key (NATIVE_KEYS)
        is checked by link_refusal and kept pending until the phone applies it."""
        if not SCOPE_RE.match(str(scope or "")):
            raise SettingError(400, "bad_scope", "scope is global, device:<device id> or session:<session id>.")
        if not isinstance(values, dict) or not values:
            raise SettingError(400, "bad_args", "values: {key: value}, at least one.")
        clean = {}
        for k, v in values.items():
            check_key(str(k), scope)
            clean[k] = None if v is None else check_value(k, v)
        with self._lock:
            d = self._load()
            cur = d.setdefault(scope, {})
            ms = int(self.now() * 1000)
            report = (cur.get("linkStatus") or {}).get("value")
            for k, v in clean.items():
                if k in NATIVE_KEYS and not from_device and (cur.get(k) or {}).get("value") != v:
                    why = link_refusal(k, v, report, ms)
                    if why:
                        if not cur:
                            d.pop(scope, None)
                        raise SettingError(409, "unsafe", f"{k}: {why} Not changed.", key=k)
            changed, lines = [], []
            for k, v in clean.items():
                old = cur.get(k)
                if (old.get("value") == v) if old is not None else v is None:
                    continue  # no change: no stamp, no log line
                # A reset keeps its entry with value null (a tombstone with its own stamp), so a
                # device tells "reset to the default" from "the bridge lost it" (then it re-seeds).
                cur[k] = {"value": v, "updated": max(ms, int((old or {}).get("updated") or 0) + 1), "by": by}
                if k in NATIVE_KEYS and not from_device:
                    cur[k]["pending"] = True  # the phone applies it when next in contact (link.js)
                changed.append(k)
                lines.append({"ts": round(self.now(), 3), "scope": scope, "key": k,
                              "old": (old or {}).get("value"), "new": v, "by": by})
            if not cur:
                d.pop(scope, None)  # nothing was written to a new scope
            if changed:
                self._save(d)
                self._log(lines)
            return {"ok": True, "scope": scope, "changed": changed, "values": {k: cur.get(k) for k in clean}}

    def report_native(self, device: str, status, result=None) -> dict:
        """The phone's Connection report (PUT /api/settings/native from link.js): kept as the
        device's linkStatus, and each native key reconciled with it:
          - pending (an agent's change) and the phone now has that value: applied
          - pending and the phone says it could not apply it (result {key: {ok: false, error}}):
            the value goes back to what the phone has, with the error and who asked
          - not pending and the phone has another value: the owner changed it on the phone; taken
        Returns {ok, changed, pending: {key: value}} (what the page should apply now)."""
        scope = f"device:{device}"
        if not SCOPE_RE.match(scope):
            raise SettingError(400, "bad_scope", "device: the page's device id.")
        rep = clean_link_report(status)
        if rep is None:
            raise SettingError(400, "bad_value", "status: the phone's Link.status() (switch, mode, state, ...).")
        result = result if isinstance(result, dict) else {}
        with self._lock:
            d = self._load()
            cur = d.setdefault(scope, {})
            ms = int(self.now() * 1000)
            by = device[:80]
            rep["at"] = ms
            old_rep = (cur.get("linkStatus") or {}).get("value") or {}
            cur["linkStatus"] = {"value": rep, "updated": ms, "by": by}
            changed, lines = [], []
            same = {k: v for k, v in old_rep.items() if k not in ("at", "line", "rtt_ms")} == \
                {k: v for k, v in rep.items() if k not in ("at", "line", "rtt_ms")}
            if not same:
                changed.append("linkStatus")
            for key, field in NATIVE_KEYS.items():
                if field not in rep:
                    continue
                actual = rep[field]
                e = cur.get(key)
                want = SCHEMA[key]["default"] if not e or e.get("value") is None else e["value"]
                stamp = max(ms, int((e or {}).get("updated") or 0) + 1)
                res = result.get(key) if isinstance(result.get(key), dict) else {}
                if e and e.get("pending"):
                    if want == actual:
                        cur[key] = {**e, "applied": ms}
                        cur[key].pop("pending", None)
                        lines.append({"key": key, "old": e.get("value"), "new": actual, "by": by,
                                      "note": f"applied on the phone (asked by {e.get('by')})"})
                    elif res.get("ok") is False:
                        err = str(res.get("error") or "the phone did not apply it")[:200]
                        cur[key] = {"value": actual, "updated": stamp, "by": by, "error": err,
                                    "refused": {"value": e.get("value"), "by": e.get("by")}}
                        lines.append({"key": key, "old": e.get("value"), "new": actual, "by": by,
                                      "note": f"not applied on the phone: {err}"})
                    else:
                        continue  # still to be applied
                    changed.append(key)
                elif want != actual or not e:
                    cur[key] = {"value": actual, "updated": stamp, "by": by}
                    if e and want != actual:
                        lines.append({"key": key, "old": want, "new": actual, "by": by, "note": "changed on the phone"})
                    changed.append(key)
            self._save(d)
            if lines:
                self._log([{"ts": round(self.now(), 3), "scope": scope, **x} for x in lines])
            pending = {k: cur[k].get("value") for k in NATIVE_KEYS if (cur.get(k) or {}).get("pending")}
            pending = {k: (SCHEMA[k]["default"] if v is None else v) for k, v in pending.items()}
            return {"ok": True, "changed": changed, "pending": pending,
                    "values": {k: cur.get(k) for k in (*NATIVE_KEYS, "linkStatus")}}

    def migrate_press_defaults(self) -> list[str]:
        """Once per stored map: a button map saved under press defaults version 1 (no "pv") keeps
        its double press = swap, written out (check_button_map does it). Returns the scopes changed."""
        with self._lock:
            d = self._load()
            ms = int(self.now() * 1000)
            changed, lines = [], []
            for scope, keys in d.items():
                e = keys.get("buttonMap")
                v = e.get("value") if isinstance(e, dict) else None
                if not isinstance(v, dict) or v.get("pv") == PRESS_DEFAULTS_V:
                    continue
                try:
                    new = check_value("buttonMap", v)
                except SettingError:
                    continue
                keys["buttonMap"] = {"value": new, "updated": max(ms, int(e.get("updated") or 0) + 1), "by": "migration:press-defaults-v2"}
                changed.append(scope)
                lines.append({"ts": round(self.now(), 3), "scope": scope, "key": "buttonMap", "old": v, "new": new, "by": "migration:press-defaults-v2"})
            if changed:
                self._save(d)
                self._log(lines)
            return changed

    def migrate_audio_lock(self) -> list[str]:
        """The music audio locks (the iPhone's own mic) are gone: a device that saved
        music or musicSolo comes up as call. Returns the scopes changed."""
        with self._lock:
            d = self._load()
            ms = int(self.now() * 1000)
            changed, lines = [], []
            for scope, keys in d.items():
                e = keys.get("audioLock")
                v = e.get("value") if isinstance(e, dict) else None
                if v not in ("music", "musicSolo"):
                    continue
                keys["audioLock"] = {"value": "call", "updated": max(ms, int(e.get("updated") or 0) + 1), "by": "migration:audio-lock-no-music"}
                changed.append(scope)
                lines.append({"ts": round(self.now(), 3), "scope": scope, "key": "audioLock", "old": v, "new": "call", "by": "migration:audio-lock-no-music"})
            if changed:
                self._save(d)
                self._log(lines)
            return changed

    def _log(self, lines: list[dict]) -> None:
        try:
            with self.log_path.open("a") as f:
                for x in lines:
                    f.write(json.dumps(x, ensure_ascii=False) + "\n")
        except OSError:
            pass


# ---------------------------------------------------------------------------------------
# Routes. The store above is stdlib only: the web mock server (voice/web/dev/mock_server.py)
# serves it from a Python without FastAPI.
try:
    from fastapi import APIRouter, Request
    from fastapi.responses import JSONResponse
    from pydantic import BaseModel, Field
except ImportError:  # pragma: no cover
    router = None
else:
    router = APIRouter()

    def _store(request: Request) -> SettingsStore:
        s = getattr(request.app.state, "settings", None)
        path = request.app.state.mgr.config_dir / "settings.json"
        if s is None or s.path != path:  # the file the manager reads (driving.is_on) too
            s = request.app.state.settings = SettingsStore(path)
            s.migrate_press_defaults()  # once per stored map (pv): maps saved before keep their double press
            s.migrate_audio_lock()  # music and musicSolo are gone: a saved one comes up as call
        return s

    class PutReq(BaseModel):
        scope: str = Field(max_length=80)
        values: dict
        by: str | None = Field(default=None, max_length=80)  # "agent:<sender>" from the fleet tools
        device: str | None = Field(default=None, max_length=80)  # the page's device id

    @router.get("/api/settings")
    async def get_settings(request: Request, scope: str | None = None):
        return JSONResponse(_store(request).get(scope), headers={"Cache-Control": "no-store"})

    @router.put("/api/settings")
    async def put_settings(req: PutReq, request: Request):
        by = (req.by or req.device or (request.client.host if request.client else "") or "?")[:80]
        try:
            # The page's own push (device, no by) is the device's truth; anyone else's change to a
            # native key is checked for safety and stays pending until the phone applies it.
            out = _store(request).put(req.scope, req.values, by,
                                      from_device=bool(req.device) and not req.by and req.scope == f"device:{req.device}")
        except SettingError as e:
            return JSONResponse(status_code=e.status, content=e.body())
        announce(request, out.get("changed") or [])
        return out

    class NativeReq(BaseModel):
        device: str = Field(max_length=80)
        status: dict
        result: dict | None = None  # {key: {ok, error}} after the page tried a pending change

    @router.put("/api/settings/native")
    async def put_native(req: NativeReq, request: Request):
        """The iPhone page's report of the shell's own Connection settings (voice/web/link.js)."""
        try:
            out = _store(request).report_native(req.device, req.status, req.result)
        except SettingError as e:
            return JSONResponse(status_code=e.status, content=e.body())
        announce(request, [k for k in out.get("changed") or [] if k != "linkStatus"])
        return out

    def announce(request: Request, changed: list) -> None:
        """Pages sync at once (not at their next roster load) when a setting changed: an agent's,
        another device's or a Shortcut's change shows within a second."""
        m = getattr(request.app.state, "mgr", None)
        if changed and m is not None:
            try:
                m.broadcast_all({"type": "settings_changed", "keys": list(changed)})
            except Exception:  # never fail a saved setting over a page notice
                pass
