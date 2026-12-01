"""Thin proxies to the local voice-service (mlx-audio on 127.0.0.1:8000)."""

from __future__ import annotations

import asyncio
import os

import httpx
from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel

from . import pace
from .voices import DEFAULT_VOICE, clamp_synth_speed, load_styles

VOICE_SERVICE_URL = os.environ.get("FLEETVOICE_VOICE_SERVICE", "http://127.0.0.1:8000")
TTS_MODEL = "prince-canuma/Kokoro-82M"
STT_MODEL = "mlx-community/parakeet-tdt-0.6b-v2"

router = APIRouter()
_client: httpx.AsyncClient | None = None


def client() -> httpx.AsyncClient:
    global _client
    if _client is None:
        _client = httpx.AsyncClient(base_url=VOICE_SERVICE_URL,
                                    timeout=httpx.Timeout(120.0, connect=2.0))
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


def _fix_names(text: str, targets: list[dict]) -> str:
    """The words with misheard agent names spelled right (namefix); the words as heard on any
    error. Logs only that a change was made and to which name, never the message."""
    import logging

    from . import namefix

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
    (measured: 974 ms alone, 2522 ms behind another). While the owner talks, the page asks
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
# session it talks to. A "Hey <agent>, ..." at the start of such a press is a wake: the
# bridge matches it here against its own roster and, when the same recording
# is sent (/send with utterance_id = meta.uid), sends the words after the name to that agent.
PTT_WAKE_TTL_S = 600.0
_ptt_wakes: dict = {}  # uid -> {at, from, to, name, heard, rest}


def _note_ptt_wake(uid: str, sid: str, heard: str, m: dict) -> None:
    import time

    now = time.monotonic()
    for k in [k for k, v in _ptt_wakes.items() if now - v["at"] > PTT_WAKE_TTL_S]:
        _ptt_wakes.pop(k, None)
    while len(_ptt_wakes) >= 100:
        _ptt_wakes.pop(next(iter(_ptt_wakes)))
    _ptt_wakes[uid] = {"at": now, "from": sid, "to": m["id"], "name": m.get("name"), "heard": heard,
                       "rest": m.get("rest") or ""}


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
    _ptt_commands.pop(uid, None)  # refused once; a later Send of the same words (the owner's choice) goes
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


def ptt_wake_route(sid: str, uid: str | None, text: str) -> tuple[str, str] | None:
    """(session, words) for a native Push to Talk send whose recording began with a wake, else
    None (send as asked). A bare wake ("Hey operator" and nothing else) is left as it is: the
    phone picks its Push to Talk agent itself (switching it needs the phone build)."""
    import time

    w = _ptt_wakes.get(uid or "")
    if not w or time.monotonic() - w["at"] > PTT_WAKE_TTL_S or w["from"] != sid:
        return None
    if " ".join(text.split()) != " ".join(w["heard"].split()) or not w["rest"]:
        return None
    _ptt_wakes.pop(uid, None)
    return w["to"], w["rest"]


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

    Text from the phone: `text` and `engine` ("parakeet" or "apple") and no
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
    rule = wake_rule(None if purpose == "wake" else mt.get("mode"))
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
            # A near miss ("high maple butter") comes back with its words so the page can
            # wake the one plausible target or ask; a clip that is not one stays here.
            near = near_wake(for_wake, targets)
            if near:
                near["text"] = heard
        else:
            import logging

            logging.getLogger("fleetvoice.wake").info("wake-check: match %s (%.2f)%s", m["name"], m["score"],
                                                      f" on the phone ({engine})" if phone else "")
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
        # The phone's own Push to Talk: it sends the words itself (ptt_wake_route).
        pm = match_wake(for_wake, await _roster_targets(request), **rule)
        if pm and pm.get("id"):
            _note_ptt_wake(str(mt["uid"]), str(mt["session_id"]), heard, pm)
            import logging

            logging.getLogger("fleetvoice.wake").info("wake-check: Push to Talk wake %s (%.2f)", pm["name"], pm["score"])
    if wake:
        targets = _wake_targets(wake)
        out["wake"] = match_wake(for_wake, targets, **rule)
        # Agent names misheard inside the message ("ask the atlas bought") spelled right (namefix).
        out["text"] = _fix_names(heard, targets)
        if out["wake"] and out["wake"].get("rest"):
            out["wake"]["rest"] = _fix_names(out["wake"]["rest"], targets)
        if out["wake"] is None:
            # "tell X ..." without the command wake word is a message: no relay.
            near = near_wake(for_wake, targets)
            if near:
                near["text"] = heard
                out["near"] = near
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


async def _transcribe_now(data: bytes, file: UploadFile) -> str:
    files = {"file": (file.filename or "audio.wav", data,
                      file.content_type or "application/octet-stream")}
    form = {"model": STT_MODEL, "response_format": "json"}
    try:
        r = await client().post("/v1/audio/transcriptions", files=files, data=form)
    except httpx.HTTPError as e:
        raise _down(e)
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
# Symptom once seen: replies not playing, the text stuck on "getting audio". The Mac was overloaded (load average 444 at 2:02 PM: a phone build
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
        raise _down(e)
    if r.status_code != 200:
        raise _upstream_error(r)
    if not r.content:
        raise HTTPException(502, f"voice-service returned no audio for voice {voice} "
                                 "(missing G2P dependencies for this language?)")
    return r.content


async def synth(text: str, voice: str, speed: float | None, request: Request) -> Response:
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
            raise
    ms = round((time.monotonic() - t0) * 1000)
    if how != "hit":
        _tts_log({"ms": ms, "chars": len(text), "how": how})
    return Response(content=audio, media_type="audio/mpeg",
                    headers={"Cache-Control": "no-store", "X-TTS-Ms": str(ms), "X-TTS-How": how})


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
    return await synth(spell_for_speech(text), req.voice or DEFAULT_VOICE, req.speed, request)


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
    return await synth((req.text or "").strip() or "Hi, this is my blended voice.",
                       spec, req.speed, request)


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
