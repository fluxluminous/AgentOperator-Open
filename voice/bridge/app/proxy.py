"""Thin proxies to the local voice-service (mlx-audio on 127.0.0.1:8000)."""

from __future__ import annotations

import asyncio
import os

import httpx
from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel

from . import pace, site
from .reliabilitylog import VOICE_SERVICE as VOICE_SVC
from .voices import DEFAULT_VOICE, clamp_synth_speed, load_styles

VOICE_SERVICE_URL = os.environ.get("FLEETVOICE_VOICE_SERVICE", "http://127.0.0.1:8000")
TTS_MODEL = "prince-canuma/Kokoro-82M"
STT_MODEL = "mlx-community/parakeet-tdt-0.6b-v2"
STT_READ_TIMEOUT_S = 120.0  # a short clip; a long one gets more (stt_timeout_s)

router = APIRouter()
_client: httpx.AsyncClient | None = None


def client() -> httpx.AsyncClient:
    global _client
    if _client is None:
        _client = httpx.AsyncClient(base_url=VOICE_SERVICE_URL,
                                    timeout=httpx.Timeout(STT_READ_TIMEOUT_S, connect=2.0))
    return _client


async def close_client() -> None:
    global _client
    if _client is not None:
        await _client.aclose()
        _client = None


def _down(e: Exception) -> HTTPException:
    return HTTPException(
        status_code=503,
        detail=f"voice-service unavailable at {VOICE_SERVICE_URL} ({type(e).__name__}). "
               "Is com.agentoperator.voice running?",
    )


def _upstream_error(r: httpx.Response) -> HTTPException:
    return HTTPException(status_code=502,
                         detail=f"voice-service returned {r.status_code}: {r.text[:300]}")


def lang_code_for(voice: str, text: str = "") -> str:
    c = (voice or "a")[0].lower()
    c = c if c.isalpha() else "a"
    # A Chinese or Japanese voice reading plain Latin text (an accent): use the English
    # pipeline, the zh/ja G2P would drop the words. Other languages keep their own G2P.
    if c in "zj" and text and text.isascii():
        return "a"
    return c


async def voice_service_ok() -> bool:
    try:
        r = await client().get("/v1/models", timeout=2.0)
        return r.status_code == 200
    except Exception:
        return False


async def warm_up(retries: int = 20, delay: float = 15.0) -> None:
    """Load TTS and STT models in the voice-service so the first real turn is fast.

    One TTS call (wav) then one STT call on that wav. Retries while the
    service is down (e.g. bridge started before the voice-service).
    """
    import logging

    log = logging.getLogger("fleetvoice.warmup")
    import asyncio

    import time

    t0 = time.time()
    for attempt in range(retries):
        try:
            r = await client().post("/v1/audio/speech", json={
                "model": TTS_MODEL, "input": "Warming up.", "voice": DEFAULT_VOICE,
                "speed": 1.0, "lang_code": "a", "response_format": "wav"})
            r.raise_for_status()
            r2 = await client().post(
                "/v1/audio/transcriptions",
                files={"file": ("warmup.wav", r.content, "audio/wav")},
                data={"model": STT_MODEL, "response_format": "json"})
            r2.raise_for_status()
            log.info("voice-service warm (stt heard %r)", r2.json().get("text"))
            # Startup times (daily report): from the bridge's start to the Mac's voice service warm.
            from . import reliabilitylog
            reliabilitylog.note("voice-service-warm", ms=int((time.time() - t0) * 1000), attempts=attempt + 1)
            return
        except Exception as e:  # noqa: BLE001
            log.info("warm-up attempt %d failed: %r", attempt + 1, e)
            await asyncio.sleep(delay)


_wake_log = {"no_match": 0, "since": 0.0}


def _log_wake_miss() -> None:
    """Count standby clips that matched no wake phrase; one log line a minute at most,
    with the count only (never the words)."""
    import logging
    import time

    _wake_log["no_match"] += 1
    now = time.monotonic()
    if now - _wake_log["since"] >= 60:
        logging.getLogger("fleetvoice.wake").info("wake-check: no match x%d", _wake_log["no_match"])
        _wake_log.update(no_match=0, since=now)


# A Waiting for Hey miss with an exact agent name after its first words (wake.miss_prefix) is
# logged once per clip: the early checks of one open clip (wakeprobe.js, up to 8) and its final
# check would otherwise write the same line several times.
MISS_PREFIX_REPEAT_S = 15.0
_miss_prefix_seen = {"key": None, "at": -1e9}


def _log_standby_prefix(heard: str, targets: list[dict], phone: str = "") -> None:
    """Waiting for Hey: a clip that matched no wake phrase and no near miss, but whose first one or
    two words are followed by an exact agent name ("Slightly FitBot, ..."), gets a decision line
    with those words and the name (prefix=, never the rest), as a press has since 2026-12-09, so a
    misheard wake word can be measured (2026-12-09 6:25 PM: two "Silently FitBot" missed with
    no trace of how they were heard). Never fails a wake check."""
    import time

    try:
        from .wake import miss_prefix

        p = miss_prefix(heard, targets)
    except Exception:  # noqa: BLE001
        return
    if not p:
        return
    key = (p["prefix"], p["name"])
    now = time.monotonic()
    if key == _miss_prefix_seen["key"] and now - _miss_prefix_seen["at"] < MISS_PREFIX_REPEAT_S:
        return
    _miss_prefix_seen.update(key=key, at=now)
    _log_wake_decision("standby", "", None, {"reason": "no-wake", **p}, phone=phone)


def _arrival(request: Request, mt: dict) -> str:
    """Why a press counts as an arrival (the wake name must then be exact, wake.PRESS_ARRIVAL_MIN):
    "handoff" (a live handoff to the session the words are for, the bridge's own record),
    "rapid" or "handoff" from the page (meta.arrival: Lightning round brought him here), else ""."""
    sid = str(mt.get("session_id") or "")
    try:
        from .livehandoff import book_for

        h = book_for(request.app).current()
        if h and sid and (h.get("to") or {}).get("session_id") == sid:
            return "handoff"
    except Exception:  # noqa: BLE001  (never fail his words for the check)
        pass
    a = mt.get("arrival")
    return str(a)[:16] if a else ""


def _log_wake_decision(mode: str | None, arrival: str, m: dict | None, why: dict, near: dict | None = None,
                       phone: str = "") -> None:
    """One line per wake check of a held or open talk (2026-12-05): switch or not, the matched name,
    its score, and the reason. Never his message: only, since 2026-12-09, the measured mishearing
    of a wake word that opened it (heard="i only", wake.WAKE_MISHEARD), or on a press refused for
    no "hey" (or, since the evening of 2026-12-09, a Waiting for Hey miss: _log_standby_prefix) the
    one or two words before an exact agent name (prefix="i only", wake._near_prefix), so new
    mishearings can be counted."""
    import logging

    best = (near or {}).get("best") or {}
    heard = (m or {}).get("heard") or why.get("heard")
    logging.getLogger("fleetvoice.wake").info(
        "wake-decision: mode=%s arrival=%s switch=%s name=%s score=%.2f reason=%s fuzzy=%s %.2f%s%s%s%s",
        mode or "-", arrival or "-", "yes" if m and m.get("id") else "no",
        (m or {}).get("name") or why.get("name") or "-", float((m or {}).get("score") or why.get("score") or 0.0),
        why.get("reason") or ("match" if m else "none"), why.get("fuzzy_name") or "-", float(why.get("fuzzy") or 0.0),
        f" near={best.get('name')} {float(best.get('score') or 0):.2f}" if best else "",
        f' heard="{heard}"' if heard else "", f' prefix="{why["prefix"]}"' if why.get("prefix") else "",
        f" phone={phone}" if phone else "")


def _fix_names(text: str, targets: list[dict], session: str = "") -> str:
    """The words with misheard names spelled right: first the names list's exact heard_as forms
    (heardas), then misheard agent names (namefix); the words as heard on any error. Logs only
    which form became which name, never the message. Runs after the wake match, which sees the
    words as heard."""
    import logging

    from . import heardas, namefix

    try:
        text, _ = heardas.correct(text, session)
    except Exception:  # noqa: BLE001  (a spelling fix is a bonus: never fail the words for it)
        logging.getLogger("fleetvoice.wake").exception("heard-as fix")
    try:
        fixed, changes = namefix.correct_names(text, targets)
    except Exception:  # noqa: BLE001  (a spelling fix is a bonus: never fail the words for it)
        logging.getLogger("fleetvoice.wake").exception("name fix")
        return text
    if changes:
        logging.getLogger("fleetvoice.wake").info("name fix: %s", ", ".join(c["name"] for c in changes))
    return fixed


def _wake_trace(heard: str, targets: list[dict], m: dict | None, near: dict | None, for_wake: str) -> dict | None:
    """wake.wake_trace for a standby wake check; None on any error (a trace never fails a wake)."""
    from .wake import wake_trace

    try:
        return wake_trace(heard, targets, m, near, for_wake=for_wake)
    except Exception:  # noqa: BLE001
        import logging

        logging.getLogger("fleetvoice.wake").exception("wake trace")
        return None


def _wake_targets(raw: str | None) -> list[dict]:
    import json

    try:
        v = json.loads(raw) if raw else []
    except ValueError:
        return []
    return [t for t in v if isinstance(t, dict) and t.get("id") and isinstance(t.get("names"), list)][:200] \
        if isinstance(v, list) else []


class SttGate:
    """The voice service transcribes one clip at a time: a second request waits for the first
    (measured 2026-11-10: 974 ms alone, 2522 ms behind another). While he talks, the page asks
    for a live partial of the clip so far every 2.5 s; a final clip (the one that is sent, or a
    wake check) used to queue behind it, adding up to the partial's own time (1 s for 18 s of
    audio, 3 s for 40 s) to every send. Finals go first; a partial is skipped (empty text, the
    page keeps the live line it has) while a final waits or runs."""

    def __init__(self) -> None:
        self.lock = asyncio.Lock()
        self.finals = 0
        self.skipped = 0

    async def run(self, final: bool, fn):
        if not final and self.finals:
            self.skipped += 1
            return None
        if final:
            self.finals += 1
        try:
            async with self.lock:
                if not final and self.finals:  # a final arrived while this partial waited
                    self.skipped += 1
                    return None
                return await fn()
        finally:
            if final:
                self.finals -= 1


stt_gate = SttGate()


def _meta(raw: str | None) -> dict:
    import json

    try:
        v = json.loads(raw) if raw else None
    except ValueError:
        return {}
    return v if isinstance(v, dict) else {}


# The phone's own Push to Talk (PushToTalkLink.swift, a locked phone or the Action Button) asks
# /api/stt for the words (meta.mode "ptt", no wake targets) and then sends them itself to the
# session it talks to. A "Hey <agent>, ..." at the start of such a press is a wake (the owner,
# 2026-11-12): the bridge matches it here against its own roster and, when the same recording
# is sent (/send with utterance_id = meta.uid), sends the words after the name to that agent.
# A bare wake ("Hey FitBot", "Go to FitBot", "Show FitBot" and nothing else) switches him
# instead (the owner, 2026-12-09): nothing is sent, the switch waits for the page (ptt_bare_wake) and
# his next presses from the phone go to the new agent meanwhile (ptt_redirect).
PTT_WAKE_TTL_S = 600.0
_ptt_wakes: dict = {}  # uid -> {at, from, to, name, heard, rest}


def _note_ptt_wake(uid: str, sid: str, heard: str, m: dict, source: str = "") -> None:
    import time

    now = time.monotonic()
    for k in [k for k, v in _ptt_wakes.items() if now - v["at"] > PTT_WAKE_TTL_S]:
        _ptt_wakes.pop(k, None)
    while len(_ptt_wakes) >= 100:
        _ptt_wakes.pop(next(iter(_ptt_wakes)))
    _ptt_wakes[uid] = {"at": now, "from": sid, "to": m.get("id") or sid, "name": m.get("name"), "heard": heard,
                       "rest": m.get("rest") or "", "brief": bool(m.get("brief")), "named": bool(m.get("id")),
                       "bare": bare_wake(m), "goto": m.get("word") if m.get("goto") else "",
                       "source": source}


def bare_wake(m: dict | None) -> bool:
    """A clean bare wake: "Hey <agent>", "Go to <agent>" or "Show <agent>" and nothing after the
    name (wake.match_wake under the press rule, B-033 and V-155). Not "Quietly <agent>" or
    "Briefly <agent>" alone (via "word"): those stay his words, as before."""
    return bool(m and m.get("id") and not (m.get("rest") or "").strip() and m.get("via") in ("hey", "goto"))


_ptt_uids: dict = {}  # uid -> when: recordings the phone's own Push to Talk sends itself (meta.mode "ptt")


def _note_ptt_uid(uid: str) -> None:
    import time

    now = time.monotonic()
    for k in [k for k, v in _ptt_uids.items() if now - v > PTT_WAKE_TTL_S]:
        _ptt_uids.pop(k, None)
    while len(_ptt_uids) >= 200:
        _ptt_uids.pop(next(iter(_ptt_uids)))
    _ptt_uids[uid] = now


def _switches(app):
    return getattr(app.state, "switches", None)


def phone_current(app, sid: str) -> str:
    """The agent he is on for a press the phone sends to sid: the agent of a bare wake he said
    while away that the page has not applied yet (appswitch.SwitchBook.wake_for), else sid."""
    book = _switches(app)
    cmd = book.wake_for(sid) if book is not None and sid else None
    return str(cmd["session_id"]) if cmd else sid


def _phone_device(app, sid: str) -> str:
    """The phone whose page talks to sid (its last reported view, livehandoff page_view), else the
    phone page that reported last, else "" (the switch book's active device)."""
    try:
        from .livehandoff import book_for

        pages = book_for(app).pages
    except Exception:  # noqa: BLE001
        return ""
    phones = {k: v for k, v in pages.items() if v.get("kind") == "phone" and v.get("sid")}
    same = {k: v for k, v in phones.items() if v.get("sid") == sid}
    pool = same or phones
    if not pool:
        return ""
    return max(pool, key=lambda k: float(pool[k].get("sid_at") or 0))


_ptt_bare_done: dict = {}  # uid -> the answer given (the page later posts the same uid again: showSent)


def ptt_bare_wake(app, sid: str, uid: str | None, text: str) -> dict | None:
    """The /send answer for a press the phone sent itself whose whole recording was a bare wake
    ("Hey FitBot", "Go to FitBot", "Show FitBot"; the owner, 2026-12-09: [the owner's words, omitted]
    ), else None (send as before).
    Nothing goes to any agent. The switch is queued for his phone's page (appswitch wake "phone"):
    until the page applies it, his next presses from the phone go to the new agent (phone_current),
    and when he opens the app the page is on it. Said for the agent he is already on: nothing to do
    (or, for the phone's own agent, a switch still waiting is dropped: he went back)."""
    import logging
    import secrets
    import time

    if not uid:
        return None
    done = _ptt_bare_done.get(uid)
    if done:
        return {**done, "duplicate": True}
    w = _ptt_wakes.get(uid)
    if (not w or not w.get("bare") or time.monotonic() - w["at"] > PTT_WAKE_TTL_S or w["from"] != sid
            or " ".join(text.split()) != " ".join(w["heard"].split())):
        return None
    _ptt_wakes.pop(uid, None)
    book = _switches(app)
    was = phone_current(app, sid)
    to = str(w["to"])
    result = "same"
    if to == sid and was != sid:
        if book is not None:
            book.drop_wake(sid, "he said the phone's own agent")
        result = "back"
    elif to != was and book is not None:
        code, out = book.post(sid=to, device=_phone_device(app, sid), by="wake", name=w.get("name") or "",
                              wake="phone", from_sid=sid, goto=w.get("goto") or "")
        result = "queued" if code == 200 else f"refused-{out.get('code')}"
    elif to != was:
        result = "no-switch-book"
    logging.getLogger("fleetvoice.wake").info(
        "wake-decision: mode=ptt switch=%s name=%s reason=bare-%s from=%s to=%s away=phone source=%s result=%s",
        "yes" if result in ("queued", "back") else "no", w.get("name") or "-", "goto" if w.get("goto") else "hey",
        was[:8], to[:8], w.get("source") or "-", result)
    tid = f"wake-{secrets.token_hex(6)}"
    hub = getattr(app.state, "ptt", None)
    if hub is not None:
        try:
            hub.silence(tid, "bare wake switch")  # the phone waits for no reply (pttpush.ReplyPush.silence)
        except Exception:  # noqa: BLE001
            pass
    ans = {"turn_id": tid, "state": "delivered", "session_id": to,
           "wake_switch": {"to": to, "from": was, "name": w.get("name") or "", "result": result}}
    while len(_ptt_bare_done) >= 100:
        _ptt_bare_done.pop(next(iter(_ptt_bare_done)))
    _ptt_bare_done[uid] = ans
    return ans


def ptt_redirect(app, sid: str, uid: str | None) -> str:
    """Where a press the phone sent itself to sid goes: the agent of his bare wake still waiting
    for the page (phone_current), else sid. Only the phone's own sends (their recording came
    through /api/stt as "ptt"); the page's sends go where the page says."""
    import time

    at = _ptt_uids.get(uid or "")
    if at is None or time.monotonic() - at > PTT_WAKE_TTL_S:
        return sid
    return phone_current(app, sid)


_ptt_commands: dict = {}  # uid -> (at, heard): a native Push to Talk that began with the command wake word


def _note_ptt_command(uid: str, heard: str) -> None:
    import time

    now = time.monotonic()
    for k in [k for k, v in _ptt_commands.items() if now - v[0] > PTT_WAKE_TTL_S]:
        _ptt_commands.pop(k, None)
    while len(_ptt_commands) >= 100:
        _ptt_commands.pop(next(iter(_ptt_commands)))
    _ptt_commands[uid] = (now, heard)


def ptt_command(uid: str | None, text: str) -> bool:
    """True when this native Push to Talk send is a "Hey Command, ..." recording: it is never
    typed to an agent (the command needs the app open; the phone keeps it as not sent). Only
    the first send is refused: the same words sent again (Send on the page) go through."""
    import time

    w = _ptt_commands.get(uid or "")
    if not w or time.monotonic() - w[0] > PTT_WAKE_TTL_S or " ".join(text.split()) != " ".join(w[1].split()):
        return False
    _ptt_commands.pop(uid, None)  # refused once; a later Send of the same words (his choice) goes
    return True


def command_wake(request: Request) -> str:
    """The command wake word now (global setting commandWake; its default if unreadable)."""
    from pathlib import Path

    from .settings import SettingsStore
    from .wake import DEFAULT_COMMAND_WAKE

    try:
        m = getattr(request.app.state, "mgr", None)
        if m is None:
            return DEFAULT_COMMAND_WAKE
        return SettingsStore(Path(m.config_dir) / "settings.json").value("commandWake") or DEFAULT_COMMAND_WAKE
    except Exception:  # noqa: BLE001  (a broken settings file never blocks the words)
        return DEFAULT_COMMAND_WAKE


def ptt_wake_route(sid: str, uid: str | None, text: str) -> tuple[str, str, bool, bool] | None:
    """(session, words, brief, named) for a native Push to Talk send whose recording began with a
    wake and had words after it, else None (send as asked). A bare wake ("Hey operator" and
    nothing else) is not routed here: ptt_bare_wake switches him (2026-12-09; the page applies
    the switch when it is back, no phone build needed). brief: it began "Briefly" (brief.py):
    the message gets the one-line note; "Briefly, ..." with no name is for the session he is on
    (named False: main.send applies ptt_redirect)."""
    import time

    w = _ptt_wakes.get(uid or "")
    if not w or time.monotonic() - w["at"] > PTT_WAKE_TTL_S or w["from"] != sid:
        return None
    if " ".join(text.split()) != " ".join(w["heard"].split()) or not w["rest"]:
        return None
    _ptt_wakes.pop(uid, None)
    return w["to"], w["rest"], bool(w.get("brief")), bool(w.get("named", True))


async def _roster_targets(request: Request) -> list[dict]:
    from .wake import roster_targets

    m = getattr(request.app.state, "mgr", None)
    if m is None:
        return []
    try:
        return roster_targets(await m.roster())
    except Exception:  # noqa: BLE001  (a wake is a bonus: never fail the words for it)
        import logging

        logging.getLogger("fleetvoice.wake").exception("roster for a Push to Talk wake")
        return []


@router.post("/api/stt")
async def stt(request: Request, file: UploadFile | None = File(None), meta: str | None = Form(None),
              purpose: str | None = Form(None), wake: str | None = Form(None),
              text: str | None = Form(None), engine: str | None = Form(None)):
    """Speech to text. purpose=wake (standby listening): the clip is only checked for a
    wake phrase against the `wake` targets; the answer is {wake: {id, name, rest}} or
    {wake: null}, never the transcript (except a near miss of a wake phrase: {wake: null,
    near: {text, candidates, ...}}), and nothing is stored. Any other final clip may
    also carry `wake` targets: then {text, wake} (hands-free honours wake phrases too).

    Text from the phone (2026-11-11): `text` and `engine` ("parakeet" or "apple") and no
    file mean the iPhone app already transcribed the clip. Nothing is transcribed here; the
    same wake, near-wake and relay matching runs on the words (for Apple's recognizer a
    misheard first "hey" is allowed for, wake.phone_hey), and no audio sample is kept."""
    phone = file is None
    data = b""
    if phone:
        if text is None:
            raise HTTPException(400, "send an audio file, or text transcribed on the phone")
        engine = (engine or "phone")[:24]
    else:
        data = await file.read()
        if not data:
            raise HTTPException(400, "empty audio file")
    if purpose == "partial":
        if phone:
            return {"text": text.strip()}
        # A live partial: best effort, never ahead of a final (SttGate).
        heard = await stt_gate.run(False, lambda: _transcribe_now(data, file))
        return {"text": heard or "", **({} if heard is not None else {"skipped": True})}
    from .wake import match_wake, near_wake, phone_hey, wake_rule

    heard = text.strip() if phone else await _transcribe(data, file)
    # What the wake matcher sees (only differs for Apple's on-phone text).
    for_wake = phone_hey(heard, engine) if phone else heard
    mt = _meta(meta)
    # A press-started talk (hold, cut, ptt) or open listening: see wake.wake_rule.
    arrival = _arrival(request, mt) if purpose != "wake" and mt.get("mode") else ""
    rule = wake_rule(None if purpose == "wake" else mt.get("mode"), arrival=bool(arrival))
    press = bool(rule.get("press"))
    from .wake import command_wake_rest

    # "Hey Command, ...": a command, never a wake ("hey <agent>"), a near miss or a bare relay.
    # Only here is "tell X ..." looked for, in the words after the wake word.
    cmd = command_wake_rest(heard, command_wake(request)) if heard else None
    if cmd is not None:
        from .wake import match_relay

        targets = _wake_targets(wake) if wake else []
        relay = match_relay(cmd, targets) if cmd and targets else None
        if purpose == "wake":
            return {"wake": None, "command": {"text": heard, "relay": relay}}
        if not wake and mt.get("mode") == "ptt" and mt.get("uid"):
            _note_ptt_command(str(mt["uid"]), heard)
        return {"text": heard, "command": cmd, **({"relay": relay} if relay else {})}
    if purpose == "wake":
        targets = _wake_targets(wake)
        m = match_wake(for_wake, targets, **rule)
        near = None
        if m is None:
            _log_wake_miss()
            # A near miss ("high coin butter") comes back with its words so the page can
            # wake the one plausible target or ask; a clip that is not one stays here.
            near = near_wake(for_wake, targets)
            if near:
                near["text"] = heard
            else:
                _log_standby_prefix(for_wake, targets, phone=engine if phone else "")
        else:
            import logging

            logging.getLogger("fleetvoice.wake").info("wake-check: match %s (%.2f)%s", m["name"], m["score"],
                                                      f" on the phone ({engine})" if phone else "")
        if m or near:
            _log_wake_decision("standby", "", m, {"reason": f"via-{m.get('via')}" if m else "near"}, near,
                               phone=engine if phone else "")
        out = {"wake": m, **({"near": near} if near else {})}
        trace = _wake_trace(heard, targets, m, near, for_wake)
        if trace:
            # Words only for a clip that starts "hey"-like, and only the first three; any other
            # clip's trace is the stage and the scores (its words still never leave the bridge).
            if not trace.get("heyish"):
                trace.pop("w3", None)
            out["trace"] = trace
        return out
    out: dict = {"text": heard}
    if not wake and mt.get("mode") == "ptt" and mt.get("uid") and mt.get("session_id") and heard:
        # The phone's own Push to Talk: it sends the words itself (ptt_wake_route, ptt_bare_wake).
        _note_ptt_uid(str(mt["uid"]))
        psid = str(mt["session_id"])
        cur = phone_current(request.app, psid)
        parr, prule = arrival, rule
        if cur != psid:
            # A bare wake he said while away is not on the page yet: he is on cur (the arrival check is for it).
            parr = _arrival(request, {**mt, "session_id": cur})
            prule = wake_rule(mt.get("mode"), arrival=bool(parr))
        pwhy: dict = {}
        pm = match_wake(for_wake, await _roster_targets(request), **prule, why=pwhy)
        _log_wake_decision("ptt", parr, pm, pwhy, phone=engine if phone else "")
        if pm and (pm.get("id") or pm.get("brief")):
            _note_ptt_wake(str(mt["uid"]), psid, heard, pm, source=str(mt.get("source") or ""))
            import logging

            logging.getLogger("fleetvoice.wake").info("wake-check: Push to Talk wake %s (%.2f)", pm["name"], pm["score"])
    if wake:
        targets = _wake_targets(wake)
        why: dict = {}
        out["wake"] = match_wake(for_wake, targets, **rule, why=why)
        # Agent names misheard inside the message ("ask the fit bought") spelled right (namefix).
        sid = str(mt.get("session_id") or "")
        out["text"] = _fix_names(heard, targets, sid)
        if out["wake"] and out["wake"].get("rest"):
            out["wake"]["rest"] = _fix_names(out["wake"]["rest"], targets, sid)
        if out["wake"] is None:
            # "tell X ..." without the command wake word is a message (2026-11-22): no relay.
            near = near_wake(for_wake, targets, press=press, arrival=bool(arrival))
            if near:
                near["text"] = heard
                out["near"] = near
        if press or out["wake"] or out.get("near"):
            _log_wake_decision(mt.get("mode"), arrival, out["wake"], why, out.get("near"), phone=engine if phone else "")
    if meta and not phone:
        # A final utterance (not a live partial): keep the clip for noise analysis.
        import asyncio
        import json

        from . import samples

        try:
            m = json.loads(meta)
        except ValueError:
            m = None
        if isinstance(m, dict) and m.get("uid"):
            asyncio.get_running_loop().create_task(samples.store(data, m, heard))
    return out


async def _transcribe(data: bytes, file: UploadFile) -> str:
    return await stt_gate.run(True, lambda: _transcribe_now(data, file))


def stt_timeout_s(n_bytes: int) -> float:
    """How long the voice service may take on a clip (2026-12-10: a held button never ends on
    silence, up to 30 minutes, 57 MB at 16 kHz). 120 s plus 1 s per 4 s of audio: the service
    transcribes in 30 s chunks at about 1 s per 13 s of audio on redmac under load (proxy.py
    SttGate notes), so a long hold is never cut off by the timeout and its words are kept whole."""
    audio_s = max(0, int(n_bytes or 0)) / 32000  # 16 kHz, 16 bit mono; a 48 kHz clip only gets more time
    return STT_READ_TIMEOUT_S + audio_s / 4


async def _transcribe_now(data: bytes, file: UploadFile) -> str:
    files = {"file": (file.filename or "audio.wav", data,
                      file.content_type or "application/octet-stream")}
    form = {"model": STT_MODEL, "response_format": "json"}
    try:
        r = await client().post("/v1/audio/transcriptions", files=files, data=form,
                                timeout=httpx.Timeout(stt_timeout_s(len(data)), connect=2.0))
    except httpx.HTTPError as e:
        VOICE_SVC.failed("stt", type(e).__name__)  # one row when it stops answering (reliabilitylog.py)
        raise _down(e)
    VOICE_SVC.ok()
    if r.status_code != 200:
        raise _upstream_error(r)
    try:
        body = r.json()
        text = body.get("text", "") if isinstance(body, dict) else ""
    except ValueError:
        # Defensive: ndjson fallback, join any "text" fields.
        import json

        text = " ".join(
            (json.loads(ln).get("text") or "") for ln in r.text.splitlines() if ln.strip()
        )
    return (text or "").strip()


class TTSRequest(BaseModel):
    text: str
    voice: str | None = None
    speed: float | None = 1.0
    said: str | None = None  # the spoken log's id of the line this clip is for (web/spokenlog.js)
    path: str | None = None  # who asks: "page", "native-bgvoice", "native-ptt-reply" ... (spokenlog.py)


def resolve_voice(voice: str, request: Request) -> tuple[str, str]:
    """(voice to send to the voice-service, voice whose prefix picks the language).
    A saved blend ("my:<slug>") or inline mix ("mix:a=0.6,b=0.4") becomes a blended
    safetensors file; a missing saved blend falls back to the default voice."""
    from . import blend

    try:
        if voice.startswith("my:"):
            b = request.app.state.mgr.voices.blend(voice[3:])
            if not b:
                return DEFAULT_VOICE, DEFAULT_VOICE
            parts = blend.clean_parts(b["parts"])
        elif voice.startswith("mix:"):
            parts = blend.parse_mix(voice)
        else:
            return voice, voice
        path = blend.ensure_file(parts, request.app.state.mgr.config_dir / "blend-cache")
    except blend.BlendError as e:
        raise HTTPException(400, str(e))
    lead = max(parts, key=lambda p: p[1])[0]
    return str(path), lead


# ---------- synthesized clips: kept, shared, timed ----------
# 2026-11-12, the owner: [the owner's words, omitted]
# . The Mac was overloaded (load average 444 at 2:02 PM: a phone build
# plus about ten agents running tests); the phone's wait for its first clip went from a median
# of 0.9 s before 2 PM to 7 to 10 s after 2:10 PM, up to 60 s. The voice service makes one clip
# at a time and finishes a request even after the phone gave up on it, so a phone that asks
# again (its stall retry) must not add a second synthesis of the same words: a request for
# words already being made joins that synthesis, and a made clip is kept (by text, voice,
# speed, language), so a retry or a replay after a slow spell is answered at once. Every
# synthesis is timed with the load average in logs/tts.log.
TTS_CACHE_MAX = 200  # clips (a sentence is about 10 to 100 KB)
_tts_cache: "dict[tuple, bytes]" = {}
_tts_inflight: "dict[tuple, asyncio.Future]" = {}
TTS_LOG_MAX = 1 << 20


def _tts_log_path():
    from pathlib import Path

    p = os.environ.get("FLEETVOICE_TTS_LOG")
    return Path(p) if p else Path(__file__).resolve().parent.parent / "logs" / "tts.log"


def _tts_log(rec: dict) -> None:
    import json
    import time

    try:
        load1 = round(os.getloadavg()[0], 1)
    except OSError:
        load1 = None
    path = _tts_log_path()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.exists() and path.stat().st_size > TTS_LOG_MAX:
            os.replace(path, path.with_suffix(".log.1"))
        with open(path, "a") as f:
            f.write(json.dumps({"ts": round(time.time(), 3), "load1": load1, **rec}) + "\n")
    except OSError:
        pass


def tts_cache_clear() -> None:
    _tts_cache.clear()
    _tts_inflight.clear()


async def _synthesize(payload: dict, voice: str) -> bytes:
    try:
        r = await client().post("/v1/audio/speech", json=payload)
    except httpx.HTTPError as e:
        VOICE_SVC.failed("tts", type(e).__name__)
        raise _down(e)
    VOICE_SVC.ok()
    if r.status_code != 200:
        raise _upstream_error(r)
    if not r.content:
        raise HTTPException(502, f"voice-service returned no audio for voice {voice} "
                                 "(missing G2P dependencies for this language?)")
    return r.content


async def synth(text: str, voice: str, speed: float | None, request: Request, *, said: str | None = None,
                path: str = "tts", asked: str | None = None) -> Response:
    """One clip, from the cache, a synthesis under way or a new one. Every call is a row in the
    spoken log (spokenlog.py; the owner, Dec 10): the words, voice, how, and the caller's path and
    said id (asked: the words before spelling, when they differ)."""
    import time

    voice = voice or DEFAULT_VOICE
    send, lead = resolve_voice(voice, request)
    payload = {
        "model": TTS_MODEL,
        "input": text,
        "voice": send,
        "speed": clamp_synth_speed(speed if speed is not None else 1.0),
        "lang_code": lang_code_for(lead, text),
        "response_format": "mp3",
    }
    key = (text, send, payload["speed"], payload["lang_code"])
    t0 = time.monotonic()
    how = "hit"
    audio = _tts_cache.get(key)
    if audio is not None:
        _tts_cache[key] = _tts_cache.pop(key)  # most recently used last
    else:
        fut = _tts_inflight.get(key)
        how = "join" if fut else "made"
        if fut is None:
            fut = asyncio.ensure_future(_synthesize(payload, voice))
            _tts_inflight[key] = fut

            def landed(f: asyncio.Future, key=key) -> None:
                if _tts_inflight.get(key) is f:
                    del _tts_inflight[key]
                if not f.cancelled() and f.exception() is None:
                    _tts_cache[key] = f.result()
                    while len(_tts_cache) > TTS_CACHE_MAX:
                        del _tts_cache[next(iter(_tts_cache))]
            fut.add_done_callback(landed)
        try:
            # shield: a phone that hangs up does not cancel the synthesis others may share
            audio = await asyncio.shield(fut)
        except HTTPException as e:
            _tts_log({"ms": round((time.monotonic() - t0) * 1000), "chars": len(text), "how": how,
                      "status": e.status_code})
            _spoken_note(asked or text, text, voice, payload["speed"], how, round((time.monotonic() - t0) * 1000),
                         request, said, path, status=e.status_code)
            raise
    ms = round((time.monotonic() - t0) * 1000)
    if how != "hit":
        _tts_log({"ms": ms, "chars": len(text), "how": how})
    _spoken_note(asked or text, text, voice, payload["speed"], how, ms, request, said, path)
    return Response(content=audio, media_type="audio/mpeg",
                    headers={"Cache-Control": "no-store", "X-TTS-Ms": str(ms), "X-TTS-How": how})


def _spoken_note(asked: str, spelled: str, voice: str, speed, how: str, ms: int, request, said, path,
                 status: int | None = None) -> None:
    """The bridge's row in the spoken log (spokenlog.py): never fails or slows the clip."""
    try:
        from . import spokenlog

        client = getattr(request, "client", None)
        hdrs = getattr(request, "headers", None) or {}
        spokenlog.note_tts(asked, voice=voice, speed=speed, how=how, ms=ms, status=status, said=said, path=path,
                           spelled=spelled, ip=getattr(client, "host", None), ua=hdrs.get("user-agent"))
    except Exception:  # noqa: BLE001
        pass


@router.get("/api/pronounce")
async def pronounce():
    """The pronunciation dictionary the bridge read at start (voice/pronounce.txt) and the
    session and machine names it knows now, so the page's replays and its own lines
    (web/spoken.js) say names the way live replies do."""
    from .spoken import lexicon_text
    return Response(content=lexicon_text(), media_type="text/plain; charset=utf-8",
                    headers={"Cache-Control": "no-cache"})


@router.post("/api/tts")
async def tts(req: TTSRequest, request: Request):
    text = (req.text or "").strip()
    if not text:
        raise HTTPException(400, "text is empty")
    # Lines the page and the phone ask for themselves (a session's name, a name clip) are
    # spelled as replies are; a reply sentence is spelled already, and twice changes nothing.
    from .spoken import spell_for_speech
    return await synth(spell_for_speech(text), req.voice or DEFAULT_VOICE, req.speed, request,
                       said=(req.said or None), path=(req.path or "tts")[:40], asked=text)


class BlendPart(BaseModel):
    voice: str
    weight: float = 1.0


class BlendReq(BaseModel):
    parts: list[BlendPart]
    text: str | None = None
    speed: float | None = 1.0


@router.post("/api/voices/blend")
async def blend_preview(req: BlendReq, request: Request):
    """Speak a sample in a blend of 1 to 3 Kokoro voices (weights are normalised)."""
    from . import blend

    try:
        parts = blend.clean_parts([p.model_dump() for p in req.parts])
    except blend.BlendError as e:
        raise HTTPException(400, str(e))
    spec = "mix:" + ",".join(f"{v}={w}" for v, w in parts)
    return await synth((req.text or "").strip() or f"Hi {site.owner_name('there')}, this is my blended voice.",
                       spec, req.speed, request, path="blend-preview")


class SaveBlendReq(BaseModel):
    name: str
    parts: list[BlendPart]


@router.get("/api/voices/blends")
async def list_blends(request: Request):
    return {"data": request.app.state.mgr.voices.blends()}


@router.put("/api/voices/blends")
async def save_blend(req: SaveBlendReq, request: Request):
    from . import blend

    try:
        parts = blend.clean_parts([p.model_dump() for p in req.parts])
        blend.ensure_file(parts, request.app.state.mgr.config_dir / "blend-cache")  # validates voices exist
        return request.app.state.mgr.voices.save_blend(req.name, parts)
    except blend.BlendError as e:
        raise HTTPException(400, str(e))


@router.get("/api/voices/pack/{name}")
async def voice_pack(name: str):
    """A stock Kokoro voice's style vectors (raw float32), for the iPhone app to blend voices on the
    phone (the owner, 2026-12-05: [the owner's words, omitted]; NativeSpeaker.swift)."""
    from . import blend

    try:
        data = blend.pack_bytes(name)
    except blend.BlendError as e:
        raise HTTPException(404, str(e))
    return Response(content=data, media_type="application/octet-stream",
                    headers={"Cache-Control": "public, max-age=86400"})


@router.delete("/api/voices/blends/{slug}")
async def delete_blend(slug: str, request: Request):
    if not request.app.state.mgr.voices.delete_blend(slug):
        raise HTTPException(404, "no such saved voice")
    return {"deleted": slug}


@router.get("/api/voices")
async def voices(request: Request):
    try:
        r = await client().get("/v1/audio/voices", params={"model": TTS_MODEL})
    except httpx.HTTPError as e:
        raise _down(e)
    if r.status_code != 200:
        raise _upstream_error(r)
    body = r.json()
    styles = load_styles()
    body["data"] = [{**v, "style": styles.get(v.get("id"), "")} for v in (body.get("data") or [])] + [
        {"id": b["id"], "name": b["name"], "custom": True, "parts": b["parts"], "style": b["style"]}
        for b in request.app.state.mgr.voices.blends()]
    return JSONResponse(body)


QUOTA_URL = os.environ.get("FLEETVOICE_QUOTA_URL", "http://127.0.0.1:8878/api/quota")


async def _fetch_quota() -> dict:
    try:
        async with httpx.AsyncClient(timeout=5) as c:
            r = await c.get(QUOTA_URL)
        r.raise_for_status()
        data = r.json()
    except Exception as e:  # noqa: BLE001
        raise HTTPException(503, f"usage not available: {e}")
    data.pop("cache", None)  # local file path, not for the page
    try:
        pace.record(data)
    except OSError:
        pass
    return data


@router.get("/api/quota")
async def quota():
    """Plan usage from the fleet dashboard (fleet.py quota, cached there for 10 min)."""
    return await _fetch_quota()


@router.get("/api/quota/pace")
async def quota_pace():
    """Burn rate and projection per scope, with a one-line sentence the voice can read."""
    return pace.compute(await _fetch_quota())
