"""An agent plays the owner named app sounds by voice (L-192, Dec 12, 2026).

Until then only the Settings sound list could play
a sound, by touch.

    POST /api/play_sounds            {items: [{sound, label?}], session_id, by, name?, device?}
    GET  /api/play_sounds/names      the names an agent may play
    POST /api/play_sounds/ack/{id}   {device, status: playing | waiting | refused | done, ...} (the page)

The fleet tool play_sounds (fleet/playsounds.py) posts here. The bridge checks the items and that the
caller is the session he is with (the page of his device shows it) or one he spoke to in the last
RECENT_S, then sends {type: "play_sounds"} to the pages; only the page of the named device (default:
the one he is using) plays it (voice/web/playsounds.js): each label in the calling agent's voice,
then the sound through the cue player as in use, with a short gap. The POST waits up to WAIT_S for
the page's first answer (playing, waiting for a reply to end, or refused and why) and then for its
end (DONE_WAIT_S), so the agent's own reply comes after the sounds, never over them. No answer in
WAIT_S: the app is in the background or the phone is locked; the page never plays a command older
than 15 s, so nothing surprises him later. Changes no setting.

    POST /api/play_sound             {sound, by, event_id?, session_id?, name?, device?}

One named sound on an event of the agent's own (L-299, Dec 16, 2026: the fleet tool play_sound; first
use: The Mailman plays message_sent once per confirmed send). No spoken label, and allowed on a turn
he did not start (no RECENT_S check). The same page path and refusals (mute, app not in front, he is
talking), but the call returns at the page's first answer, never waiting for the end. One sound per
agent (by) per CUE_GAP_S, and an event_id plays at most once (the last EVENT_KEEP kept).
"""

from __future__ import annotations

import asyncio
import logging
import re
import secrets
import time
from typing import Callable

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

log = logging.getLogger("fleetvoice.playsounds")
router = APIRouter()

# The page's catalog (voice/web/playsounds.js soundNames(); tests/playsounds.test.mjs keeps them equal):
# the Settings sound list, the round end sounds (roundEndSound a, b, c), the round cleared sounds
# (roundCompleteSound) and the round on or off sounds (roundToggleSound).
SOUND_NAMES = (
    "listen_start", "listen_stop", "sending", "received", "shh", "cancel", "send_retry", "send_failed",
    "link_up", "link_down", "link_failed", "btn_press", "btn_release", "btn_nothing", "wake", "brief",
    "handsfree_on", "handsfree_off", "typed", "needs", "alert", "pause", "resume",
    "round_end_a", "round_end_b", "round_end_c",
    "round_complete_a", "round_complete_b", "round_complete_c", "round_complete_d", "round_complete_e",
    "round_complete_f", "round_complete_g", "round_complete_h",
    "round_toggle_e", "round_toggle_i", "round_toggle_j", "round_toggle_k", "round_toggle_l",
    "round_toggle_m", "round_toggle_n", "round_toggle_o", "round_toggle_p",
    "message_sent", "message_sent_a", "message_sent_b", "message_sent_c", "message_sent_d",
    "message_sent_e", "message_sent_f", "message_sent_g",
)
SETTINGS = {"round_end_": "roundEndSound", "round_complete_": "roundCompleteSound", "round_toggle_": "roundToggleSound"}
MAX_ITEMS = 6
LABEL_MAX = 40
RECENT_S = 5 * 60.0   # he spoke to the caller this recently: it may play to him
WAIT_S = 3.0          # the page's first answer
DONE_WAIT_S = 45.0    # its end: up to 20 s waiting for a reply to end, up to 20 s of sounds
CUE_GAP_S = 5.0       # play_sound: at most one sound per agent in this many seconds
EVENT_KEEP = 2000     # play_sound: event ids remembered, so the same event never plays twice
_DEV = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")

WHY_WORDS = {
    "away": "His app is not in front (in the background or the phone is locked), so nothing was played.",
    "muted": "His app is muted, so nothing was played.",
    "cues_off": "His app sounds are turned off, so nothing was played.",
    "talking": "He is talking right now, so nothing was played. Try again after he has finished.",
    "busy": "Another set of sounds is playing.",
    "speaking": "A reply was still being said after 20 seconds, so nothing was played.",
    "too_long": "That would take over 20 seconds: play fewer sounds, or shorter labels.",
    "too_many": f"At most {MAX_ITEMS} sounds at a time.",
    "unknown_sound": "One of the sounds is not a name the app has (list them first).",
    "no_items": "No sounds were given.",
    "too_soon": f"One sound per agent every {int(CUE_GAP_S)} seconds; this one was skipped.",
    "already_played": "That event_id was already played once; it is never played twice.",
}


def _clip(v, n: int) -> str:
    return re.sub(r"[\x00-\x1f\x7f]", " ", str(v or "")).strip()[:n]


def setting_of(name: str) -> dict:
    """The setting a sound is a choice of: {setting, value}, or {} for a plain cue."""
    for pre, key in SETTINGS.items():
        if name.startswith(pre):
            return {"setting": key, "value": name[len(pre):]}
    return {}


def check_items(items) -> tuple[list | None, dict | None]:
    """The items cleaned, or a refusal {code, message}."""
    if not isinstance(items, list) or not items:
        return None, {"code": "bad_args", "message": "Give items: a list of {sound, label}."}
    if len(items) > MAX_ITEMS:
        return None, {"code": "too_many", "message": WHY_WORDS["too_many"]}
    out = []
    for it in items:
        it = it if isinstance(it, dict) else {"sound": it}
        name = str(it.get("sound") or "").strip()
        if name not in SOUND_NAMES:
            return None, {"code": "unknown_sound", "message": f"{name[:40] or 'A blank name'} is not a sound the app has. "
                                                              "Names: GET /api/play_sounds/names (play_sounds list_only=true)."}
        out.append({"sound": name, "label": _clip(it.get("label"), LABEL_MAX)})
    return out, None


class SoundBook:
    """Play commands waiting for the page's answers."""

    def __init__(self, broadcast: Callable[[dict], int], active_device: Callable[[], dict] = lambda: {},
                 with_him: Callable[[str, str], str] = lambda sid, dev: "", wait: float = WAIT_S,
                 done_wait: float = DONE_WAIT_S):
        self.broadcast, self.active_device, self.with_him = broadcast, active_device, with_him
        self.wait, self.done_wait = wait, done_wait
        self.cmds: dict[str, dict] = {}  # id -> {device, first: Future, done: Future}
        self.cue_last: dict[str, float] = {}  # play_sound: agent -> when its last sound was taken
        self.events: dict[str, float] = {}  # play_sound: "agent|event_id" -> when (insertion order, capped)
        self.clock = time.monotonic

    async def cue(self, sound: str, by: str, event_id: str = "", sid: str = "", name: str = "",
                  device: str = "") -> tuple[int, dict]:
        """One named sound, no label, on the agent's own event (play_sound). Returns at the page's first
        answer: {ok, status: playing | waiting} or a refusal {code, message}."""
        clean, err = check_items([{"sound": str(sound or "").strip()}])
        if err:
            return 400, {"ok": False, **err}
        who = _clip(by, 80)
        if not who:
            return 400, {"ok": False, "code": "bad_args", "message": "Identify yourself: pass by (your name)."}
        key = who.casefold()
        ev_key = f"{key}|{_clip(event_id, 200)}" if str(event_id or "").strip() else ""
        if ev_key and ev_key in self.events:
            return 200, {"ok": False, "code": "already_played", "message": WHY_WORDS["already_played"]}
        now = self.clock()
        if now - self.cue_last.get(key, -1e9) < CUE_GAP_S:
            return 429, {"ok": False, "code": "too_soon", "message": WHY_WORDS["too_soon"]}
        dev = str(device or "").strip() or str((self.active_device() or {}).get("id") or "")
        if not dev:
            return 409, {"ok": False, "code": "no_device", "message": "No device is in use right now."}
        if not _DEV.match(dev):
            return 400, {"ok": False, "code": "bad_args", "message": "bad device id"}
        self.cue_last[key] = now
        if ev_key:
            self.events[ev_key] = now
            while len(self.events) > EVENT_KEEP:
                self.events.pop(next(iter(self.events)))
        cid = secrets.token_hex(8)
        loop = asyncio.get_running_loop()
        rec = {"device": dev, "first": loop.create_future(), "done": loop.create_future()}
        self.cmds[cid] = rec
        ev = {"type": "play_sounds", "id": cid, "device": dev, "items": clean, "sid": _clip(sid, 128), "by": who,
              "name": _clip(name, 80), "cue": True, "at": int(time.time() * 1000)}
        try:
            n = self.broadcast(ev) or 0
            log.info("cue %s for %s by %s%s: %s: %d pages", cid, dev, who, f" (event {event_id})" if ev_key else "",
                     clean[0]["sound"], n)
            if not n:
                return 409, {"ok": False, "code": "no_page", "message": "His app is not open on any device right now."}
            try:
                first = await asyncio.wait_for(asyncio.shield(rec["first"]), self.wait)
            except asyncio.TimeoutError:
                return 409, {"ok": False, "code": "no_answer",
                             "message": "The app did not answer: it is probably in the background or the phone is "
                                        "locked. Nothing will play later."}
            if first.get("status") == "refused":
                why = str(first.get("why") or "refused")
                return 409, {"ok": False, "code": why, "message": WHY_WORDS.get(why, "The app refused it.")}
            return 200, {"ok": True, "status": "done" if first.get("status") == "done" else str(first.get("status") or "playing"),
                         "sound": clean[0]["sound"], "device": dev}
        finally:
            self.cmds.pop(cid, None)

    async def play(self, items, sid: str = "", by: str = "", name: str = "", device: str = "") -> tuple[int, dict]:
        clean, err = check_items(items)
        if err:
            return 400, {"ok": False, **err}
        sid = _clip(sid, 128)
        if not sid:
            return 403, {"ok": False, "code": "not_with_him",
                         "message": "Only the session he is talking with can play him sounds; this call has no session."}
        dev = str(device or "").strip() or str((self.active_device() or {}).get("id") or "")
        if not dev:
            return 409, {"ok": False, "code": "no_device", "message": "No device is in use right now."}
        if not _DEV.match(dev):
            return 400, {"ok": False, "code": "bad_args", "message": "bad device id"}
        how = self.with_him(sid, dev)
        if not how:
            return 403, {"ok": False, "code": "not_with_him",
                         "message": "He is not with you: play sounds only while he is on your session or has spoken "
                                    f"to you in the last {int(RECENT_S // 60)} minutes."}
        cid = secrets.token_hex(8)
        loop = asyncio.get_running_loop()
        rec = {"device": dev, "first": loop.create_future(), "done": loop.create_future()}
        self.cmds[cid] = rec
        ev = {"type": "play_sounds", "id": cid, "device": dev, "items": clean, "sid": sid, "by": _clip(by, 80) or "agent",
              "name": _clip(name, 80), "at": int(time.time() * 1000)}
        try:
            n = self.broadcast(ev) or 0
            log.info("play %s for %s by %s (%s, %s): %s: %d pages", cid, dev, ev["by"], ev["name"] or sid[:8], how,
                     ", ".join(f"{i['sound']}" + (f" '{i['label']}'" if i["label"] else "") for i in clean), n)
            if not n:
                return 409, {"ok": False, "code": "no_page", "message": "His app is not open on any device right now."}
            try:
                first = await asyncio.wait_for(asyncio.shield(rec["first"]), self.wait)
            except asyncio.TimeoutError:
                log.info("play %s: no answer from %s in %.0f s", cid, dev, self.wait)
                return 409, {"ok": False, "code": "no_answer",
                             "message": "The app did not answer: it is probably in the background or the phone is "
                                        "locked. Nothing will play later."}
            if first.get("status") == "refused":
                why = str(first.get("why") or "refused")
                log.info("play %s: refused by the page: %s", cid, why)
                return 409, {"ok": False, "code": why, "message": WHY_WORDS.get(why, "The app refused it.")}
            waited = first.get("status") == "waiting"
            try:
                done = await asyncio.wait_for(asyncio.shield(rec["done"]), self.done_wait)
            except asyncio.TimeoutError:
                return 200, {"ok": True, "status": "playing", "waited": waited, "device": dev,
                             "note": "Still playing when this answer was given."}
            played = [str(x) for x in (done.get("played") or []) if str(x) in SOUND_NAMES]
            stopped = str(done.get("stopped") or "")
            log.info("play %s: done, played %s%s", cid, ",".join(played) or "nothing", f", stopped: {stopped}" if stopped else "")
            out = {"ok": True, "status": "done", "played": played, "waited": waited, "device": dev}
            if stopped:
                out["stopped"] = stopped
                out["message"] = WHY_WORDS.get(stopped, "It stopped early.") if not played else \
                    ("He started talking, so it stopped early." if stopped == "talking" else "It stopped early.")
            return 200, out
        finally:
            self.cmds.pop(cid, None)

    def ack(self, cid: str, device: str, body: dict) -> bool:
        rec = self.cmds.get(str(cid or ""))
        if not rec or rec["device"] != str(device or ""):
            return False
        fut = rec["done"] if body.get("status") == "done" else rec["first"]
        if not fut.done():
            fut.set_result(dict(body))
        if body.get("status") == "done" and not rec["first"].done():
            rec["first"].set_result(dict(body))
        return True


def with_him_from(app) -> Callable[[str, str], str]:
    """Is sid the session he is with: "viewing" (his device's page shows it), "spoke" (he spoke to it in
    the last RECENT_S), else ""."""
    def check(sid: str, device: str) -> str:
        from . import livehandoff
        hb = livehandoff.book_for(app)
        if hb.viewing(device) == sid:
            return "viewing"
        at = (hb.talks.get(sid) or {}).get("at")
        if at and hb.clock() - float(at) < RECENT_S:
            return "spoke"
        return ""
    return check


def wire(app, broadcast: Callable[[dict], int], active_device: Callable[[], dict]) -> SoundBook:
    app.state.sounds = SoundBook(broadcast, active_device, with_him_from(app))
    return app.state.sounds


async def _body(request: Request) -> dict:
    try:
        b = await request.json()
    except ValueError:
        b = {}
    return b if isinstance(b, dict) else {}


@router.get("/api/play_sounds/names")
async def play_sounds_names():
    return {"ok": True, "names": [{"sound": n, **setting_of(n)} for n in SOUND_NAMES], "max_items": MAX_ITEMS,
            "label_max": LABEL_MAX}


@router.post("/api/play_sounds")
async def play_sounds_post(request: Request):
    b = await _body(request)
    code, out = await request.app.state.sounds.play(b.get("items"), sid=str(b.get("session_id") or ""),
                                                    by=str(b.get("by") or ""), name=str(b.get("name") or ""),
                                                    device=str(b.get("device") or ""))
    return JSONResponse(status_code=code, content=out)


@router.post("/api/play_sound")
async def play_sound_post(request: Request):
    b = await _body(request)
    code, out = await request.app.state.sounds.cue(str(b.get("sound") or ""), by=str(b.get("by") or ""),
                                                   event_id=str(b.get("event_id") or ""),
                                                   sid=str(b.get("session_id") or ""), name=str(b.get("name") or ""),
                                                   device=str(b.get("device") or ""))
    return JSONResponse(status_code=code, content=out)


@router.post("/api/play_sounds/ack/{cid}")
async def play_sounds_ack(cid: str, request: Request):
    b = await _body(request)
    return {"ok": request.app.state.sounds.ack(cid, str(b.get("device") or ""), b)}
