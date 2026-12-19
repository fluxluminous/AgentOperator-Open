"""Push to Talk replies on a locked phone (2026-11-12).

His words reach the agent from the Lock Screen already (PushToTalkLink.swift sends them
natively). The reply could not be spoken: iOS gives a suspended Push to Talk app no way to
wake up except an Apple push of type `pushtotalk`. This file is the bridge's half:

1. The phone registers its channel's ephemeral push token (POST /api/ptt/token, paired
   device only). The token has to be read back to send to it, so it is kept in
   config/ptt_tokens.json with mode 0600 (gitignored), never logged (a short hash at most).
2. After a native send from the Lock Screen whose reply the phone would speak (not quiet,
   not owned by BgVoice), the phone says so: POST /api/ptt/await {session_id, turn_id}. The
   answer says whether a push will come (`push`); without a key the phone keeps today's
   behaviour (its own 25 s reply watcher) and nothing is recorded here.
3. When that turn's turn_end goes by (every reply passes mgr.broadcast; `tap` listens),
   and the phone is still away, ONE push goes out (apns.py): no words in it, only the
   agent's name as the speaker, the session and the turn. The phone wakes, iOS makes the
   agent the active speaker, the app fetches the sentences (GET /api/ptt/reply/{turn_id})
   and plays them through the channel's audio session, then clears the speaker.
   "Away": the phone has not said it is back (DELETE /api/ptt/await at app active) and no
   stream from its address has pinged since the reply was ready (a live page pings every
   5 s; it would speak the reply itself). Turns the phone did not await (routine, agent,
   background, typed at the Mac) never get a push.
4. Talk-back muted on the phone (2026-11-17): the page says so (POST /api/ptt/talkback
   {muted}, paired device only; kept in config/ptt_talkback.json). While muted no push goes
   out and /api/ptt/reply has no sentences, so a locked phone never speaks a reply. The await
   still answers {push: true}: the phone's own 25 s watcher (which would speak) stays off.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import secrets
import time
from collections import OrderedDict, deque
from pathlib import Path
from typing import Awaitable, Callable

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from . import apns
from .devices import require_device
from .voicepace import paced_speed

log = logging.getLogger("fleetvoice.pttpush")

DEFAULT_BUNDLE = "com.example.agentoperator"
AWAIT_TTL_S = 30 * 60      # an await older than this is forgotten (the reply is old news)
PRESENCE_GRACE_S = 12.0    # a page alive in front pings every 5 s; this long settles it
MAX_TURNS = 64             # recent turns kept in memory (sentences for the reply route)
MAX_SENTENCES = 400
NOT_HIS = ("routine", "agent", "relay")

_TOKEN = re.compile(r"^[0-9a-f]{32,256}$")
_TURN = re.compile(r"^[A-Za-z0-9_-]{4,64}$")
_SID = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")
_BUNDLE = re.compile(r"^[A-Za-z0-9.-]{3,155}$")
_CHANNEL = re.compile(r"^[0-9A-Fa-f-]{36}$")


def fingerprint(token: str) -> str:
    """Enough to tell two tokens apart in a log; nothing usable."""
    return hashlib.sha256(token.encode()).hexdigest()[:8]


def clean_name(name: str | None) -> str:
    n = re.sub(r"[^\w .'()-]", "", str(name or ""), flags=re.UNICODE).strip()
    return (n or "Operator")[:40]


def load_config(path: Path) -> dict:
    try:
        d = json.loads(Path(path).read_text())
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


class TokenStore:
    """config/ptt_tokens.json: {device_id: {token, environment, bundle, channel, updated}},
    written 0600. Read back to send, so not hashed; never logged."""

    def __init__(self, path: Path):
        self.path = Path(path)
        self.tokens: dict[str, dict] = {}
        try:
            d = json.loads(self.path.read_text())
            if isinstance(d, dict):
                self.tokens = {k: v for k, v in d.items() if isinstance(v, dict) and _TOKEN.match(str(v.get("token", "")))}
        except (OSError, ValueError):
            self.tokens = {}

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump(self.tokens, f, indent=1)
        os.chmod(tmp, 0o600)  # an older tmp file kept its mode through O_CREAT
        os.replace(tmp, self.path)

    def set(self, dev_id: str, token: str, environment: str, bundle: str, channel: str | None) -> bool:
        """True when it changed."""
        old = self.tokens.get(dev_id) or {}
        rec = {"token": token, "environment": environment, "bundle": bundle, "channel": channel or "",
               "updated": time.time()}
        changed = any(old.get(k) != rec[k] for k in ("token", "environment", "bundle", "channel"))
        self.tokens[dev_id] = rec if changed else {**old, "updated": rec["updated"]}
        self._save()
        return changed

    def get(self, dev_id: str) -> dict | None:
        return self.tokens.get(dev_id)

    def remove(self, dev_id: str) -> bool:
        if self.tokens.pop(dev_id, None) is None:
            return False
        self._save()
        return True


class MuteStore:
    """config/ptt_talkback.json: {device_id: {muted, updated}}. The phone's talk-back switch, as
    its page last reported it (talkback.js). Nothing secret in it."""

    def __init__(self, path: Path | None):
        self.path = Path(path) if path else None
        self.devices: dict[str, dict] = {}
        if self.path:
            try:
                d = json.loads(self.path.read_text())
                if isinstance(d, dict):
                    self.devices = {k: v for k, v in d.items() if isinstance(v, dict) and isinstance(v.get("muted"), bool)}
            except (OSError, ValueError):
                self.devices = {}

    def muted(self, dev_id: str | None) -> bool:
        return bool(dev_id and (self.devices.get(dev_id) or {}).get("muted"))

    def set(self, dev_id: str, muted: bool) -> bool:
        """True when it changed."""
        changed = self.muted(dev_id) != bool(muted)
        self.devices[dev_id] = {"muted": bool(muted), "updated": time.time()}
        if self.path:
            try:
                self.path.parent.mkdir(parents=True, exist_ok=True)
                tmp = self.path.with_suffix(".tmp")
                tmp.write_text(json.dumps(self.devices, indent=1))
                os.replace(tmp, self.path)
            except OSError:
                log.exception("ptt talkback: could not save")
        return changed


class ReplyPush:
    def __init__(self, mgr, devices, tokens: TokenStore, sender: apns.ApnsSender,
                 presence: Callable[..., float | None] | None = None,
                 bundle_id: str = DEFAULT_BUNDLE, clock: Callable[[], float] = time.time,
                 sleep: Callable[[float], Awaitable] = asyncio.sleep, grace: float = PRESENCE_GRACE_S,
                 mutes: MuteStore | None = None):
        self.mgr = mgr
        self.mutes = mutes or MuteStore(None)
        self.devices = devices
        self.tokens = tokens
        self.sender = sender
        self.presence = presence or (lambda ip, sids=None: None)
        self.bundle_id = bundle_id
        self.clock = clock
        self.sleep = sleep
        self.grace = grace
        self.awaits: dict[str, dict] = {}            # turn_id -> {dev, ip, sid, name, at, pushed}
        self.turns: OrderedDict[str, dict] = OrderedDict()  # turn_id -> {sid, sentences, text, origin, ended_at}
        self.pushed: OrderedDict[str, dict] = OrderedDict()  # turn_id -> outcome (never two per turn)
        self.back: dict[str, float] = {}             # device -> when it said it is in front again
        self.polled_skips: OrderedDict[str, str] = OrderedDict()  # turn_id -> why a polled reply is not spoken
        self.recent: deque = deque(maxlen=20)        # outcomes for /api/ptt/status (no words, no tokens)
        self.tasks: set[asyncio.Task] = set()

    # -- events (from mgr.broadcast, in the event loop) --------------------------------
    def _turn(self, tid: str, sid: str) -> dict:
        t = self.turns.get(tid)
        if t is None:
            t = self.turns[tid] = {"sid": sid, "sentences": {}, "text": "", "origin": None, "ended_at": None}
            while len(self.turns) > MAX_TURNS:
                old = next((k for k in self.turns if k not in self.awaits), None)
                if old is None:
                    break
                self.turns.pop(old)
        else:
            self.turns.move_to_end(tid)
        return t

    def on_event(self, sid: str, ev: dict) -> None:
        kind = ev.get("type")
        if kind not in ("turn_start", "sentence", "turn_end"):
            return
        tid = str(ev.get("turn_id") or "")
        if not tid:
            return
        t = self._turn(tid, sid)
        if ev.get("origin"):
            t["origin"] = str(ev["origin"])
        if ev.get("quiet"):
            t["quiet"] = True  # a quiet reply (quietmode.py): never pushed, never spoken locked
        if ev.get("attention"):
            t["attention"] = True
        if str(ev.get("declared") or "").lower() == "ack":
            # A declared [ack] (web/acksilent.js, Dec 6: "Yes, to both."): shown, never spoken,
            # also on the locked phone. Set by any event of the turn (behind a headline, turn_end).
            t["ack"] = True
        if kind == "sentence":
            i = ev.get("index")
            if isinstance(i, int) and not isinstance(i, bool) and len(t["sentences"]) < MAX_SENTENCES:
                t["sentences"][i] = str(ev.get("text") or "")[:4000]
        elif kind == "turn_end":
            if t["ended_at"] is not None:
                return  # a second turn_end for the same turn (follower and relay): nothing new
            t["ended_at"] = self.clock()
            t["text"] = str(ev.get("text") or "")[:20000]
            t["sid"] = str(ev.get("session_id") or sid)
            if tid in self.awaits:
                self._spawn(self._deliver(tid))

    def _spawn(self, coro) -> None:
        task = asyncio.get_running_loop().create_task(coro)
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)

    # -- the phone ------------------------------------------------------------------------
    def _sweep(self) -> None:
        now = self.clock()
        for tid in [k for k, a in self.awaits.items() if now - a["at"] > AWAIT_TTL_S]:
            self.awaits.pop(tid, None)
        while len(self.pushed) > 200:
            self.pushed.popitem(last=False)

    def wait_for(self, dev: str, ip: str | None, sid: str, tid: str, name: str, poll: bool = False) -> None:
        """The phone sent turn `tid` from the Lock Screen and is away: push when it ends.
        poll: the phone's always-on mic keeps the app running, so it asks for the reply itself
        (GET /api/ptt/reply/{turn}); the same checks run when the turn ends, but instead of a push
        the reply is marked ready (or skipped, with why). No push, so iOS never activates a Push
        to Talk session, whose end would stop the always-on mic."""
        self._sweep()
        if self.mutes.muted(dev):
            if poll:
                self._skip_poll(tid, "talk-back muted")
            return self._note(tid, "skipped", why="talk-back muted")
        if tid in self.awaits or tid in self.pushed:
            return  # the phone asked again (a retry): one push per reply
        self.awaits[tid] = {"dev": dev, "ip": ip, "sid": sid, "name": clean_name(name), "at": self.clock(),
                            "pushed": False, "poll": poll, "ready": False}
        t = self.turns.get(tid)
        if t is not None and t["ended_at"] is not None:  # a quick reply: already done
            self._spawn(self._deliver(tid))

    def came_back(self, dev: str) -> int:
        """The app is in front again: its page speaks what comes; awaits not pushed yet go."""
        self.back[dev] = self.clock()
        gone = [k for k, a in self.awaits.items() if a["dev"] == dev and not a["pushed"]]
        for k in gone:
            self.awaits.pop(k, None)
        return len(gone)

    def _note(self, tid: str, outcome: str, **extra) -> None:
        rec = {"turn": tid, "outcome": outcome, "at": self.clock(), **extra}
        self.recent.append(rec)
        log.info("ptt reply push %s: %s %s", tid, outcome, extra or "")

    def _away(self, a: dict) -> bool:
        return self.back.get(a["dev"], 0.0) <= a["at"]

    def _skip_poll(self, tid: str, why: str) -> None:
        """A polled await that will not be spoken: the phone's poll gets {skip: why} and stops."""
        self.polled_skips[tid] = why
        while len(self.polled_skips) > 200:
            self.polled_skips.popitem(last=False)

    def _drop(self, tid: str, why: str) -> None:
        a = self.awaits.pop(tid, None)
        if a and a.get("poll"):
            self._skip_poll(tid, why)
        self._note(tid, "skipped", why=why)

    async def _deliver(self, tid: str) -> None:
        a, t = self.awaits.get(tid), self.turns.get(tid)
        if not a or not t or t["ended_at"] is None or tid in self.pushed:
            return
        if t.get("quiet"):
            return self._drop(tid, "quiet reply")
        if t.get("ack"):
            return self._drop(tid, "ack reply")
        if t["origin"] in NOT_HIS and not t.get("attention"):
            return self._drop(tid, "not his turn")
        if not t["sentences"] and not t["text"].strip():
            return self._drop(tid, "nothing to say")
        ended = t["ended_at"]
        # Only a stream on this reply's own session speaks it (the page or BgVoice): a page
        # alive in the background on another agent does not (2026-11-22, 11:03 PM: he picked
        # Operator with the button from another app, the page stayed on Operator Lab, and the
        # reply was skipped as "phone connected" and never spoken).
        sids = self._sids(a["sid"], t["sid"])
        last = self.presence(a["ip"], sids) or 0.0
        if last > ended - self.grace:
            # A stream from the phone was alive just now: give it the grace to show it still is
            # (a ping after the reply was ready). A frozen page or a dead socket never pings.
            await self.sleep(max(0.0, ended + self.grace - self.clock()))
            if (self.presence(a["ip"], sids) or 0.0) > ended:
                return self._drop(tid, "phone connected")
        a = self.awaits.get(tid)
        if not a or tid in self.pushed:
            return
        if not self._away(a):
            return self._drop(tid, "phone back in front")
        if self.mutes.muted(a["dev"]):  # muted while the reply was being made
            return self._drop(tid, "talk-back muted")
        if a.get("poll"):
            # The phone asks for it itself (its always-on mic keeps the app running): no push.
            self.pushed[tid] = {"state": "polled", "at": self.clock()}
            a["pushed"] = True
            a["ready"] = True
            return self._note(tid, "ready", how="poll")
        tok = self.tokens.get(a["dev"])
        if not tok:
            return self._note(tid, "skipped", why="no push token")
        if not any(d.get("id") == a["dev"] for d in self.devices.list()):
            self.tokens.remove(a["dev"])
            return self._note(tid, "skipped", why="device no longer paired")
        self.pushed[tid] = {"state": "sending", "at": self.clock()}  # before the await: never two
        a["pushed"] = True
        payload = {"aps": {}, "activeSpeaker": a["name"], "sid": t["sid"], "turn": tid}
        res = await self.sender.send_ptt(tok["token"], tok.get("environment", "production"),
                                         tok.get("bundle") or self.bundle_id, payload)
        self.pushed[tid] = {"state": "sent" if res.ok else "failed", "at": self.clock(), **res.view()}
        cur = self.tokens.get(a["dev"])
        if res.drop_token and cur and cur["token"] == tok["token"]:  # not a newer one sent meanwhile
            self.tokens.remove(a["dev"])
        self._note(tid, "sent" if res.ok else "failed", status=res.status, reason=res.reason,
                   token=fingerprint(tok["token"]), **({"dropped_token": True} if res.drop_token else {}))

    def _sids(self, *sids: str) -> set[str]:
        """The reply's session ids, each also as the session it now resolves to (an alias)."""
        out = {s for s in sids if s}
        resolve = getattr(self.mgr, "resolve", None)
        if resolve:
            for s in list(out):
                try:
                    out.add(resolve(s))
                except Exception:  # noqa: BLE001 - the raw id still counts
                    pass
        return out

    def silence(self, tid: str, why: str) -> None:
        """A turn id that has no reply (a bare wake from the phone, proxy.ptt_bare_wake): its
        await is answered without a push or a poll, so the phone neither waits nor speaks."""
        self.pushed[tid] = {"outcome": "skipped", "why": why}
        self._skip_poll(tid, why)
        self._sweep()
        self._note(tid, "skipped", why=why)

    def silenced(self, tid: str) -> bool:
        return (self.pushed.get(tid) or {}).get("outcome") == "skipped" and tid in self.polled_skips

    def reply_for(self, dev: str, tid: str) -> dict | None:
        a, t = self.awaits.get(tid), self.turns.get(tid)
        if not a and tid in self.polled_skips:
            return {"turn_id": tid, "skip": self.polled_skips[tid], "sentences": []}
        if not a or a["dev"] != dev or not t or t["ended_at"] is None:
            return None
        if a.get("poll") and not a.get("ready"):
            return None  # polled: not until the checks above have run (the page may speak it)
        muted = self.mutes.muted(dev)  # a push already out when he muted: nothing to say
        sents = [] if muted else [{"index": i, "text": s} for i, s in sorted(t["sentences"].items()) if s.strip()]
        out = {"turn_id": tid, "session_id": t["sid"], "name": a["name"], "sentences": sents,
               "text": "" if muted else t["text"][:8000], **({"muted": True} if muted else {})}
        try:
            v = self.mgr.voices.get(t["sid"], self.mgr.cwd_for(t["sid"]))
            out.update(voice=v.get("voice"), speed=paced_speed(self.mgr, v.get("voice"), v.get("speed")))
        except Exception:  # noqa: BLE001 - the phone falls back to the defaults
            pass
        return out

    async def close(self) -> None:
        for task in list(self.tasks):
            task.cancel()
        await self.sender.close()


def tap(mgr, hub: ReplyPush) -> None:
    """Every event a session broadcasts also reaches the hub (sessions.py and relay.py all
    call mgr.broadcast). The instance's broadcast is wrapped once; the hub is looked up per
    call, so a later wire() replaces it."""
    mgr._ptt_hub = hub
    if getattr(mgr, "_ptt_tapped", False):
        return
    orig = mgr.broadcast

    def broadcast(sid: str, event: dict) -> None:
        orig(sid, event)
        h = getattr(mgr, "_ptt_hub", None)
        if h is not None:
            try:
                h.on_event(sid, event)
            except Exception:  # noqa: BLE001 - a push problem never breaks a stream
                log.exception("ptt reply push: event failed")
    mgr.broadcast = broadcast
    mgr._ptt_tapped = True


def presence_from(registry) -> Callable[..., float | None]:
    """When an open stream from this address last spoke (connect, hello or a 5 s ping), from
    the bridge's client registry (clients.py). sids: only streams watching one of these
    sessions count."""
    def last(ip: str | None, sids=None) -> float | None:
        if not ip:
            return None
        if sids is not None:
            want = set(sids)
            ts = [s["lastSeen"] for (i, sid), s in list(registry.streams.items())
                  if i == ip and sid in want and s.get("n", 0) > 0]
            return max(ts) if ts else None
        ts = [c.get("lastSeen") or 0.0 for c in list(registry.clients.values())
              if c.get("ip") == ip and c.get("connected")]
        return max(ts) if ts else None
    return last


def wire(mgr, devices, presence=None, sender: apns.ApnsSender | None = None) -> ReplyPush:
    cfg_path = Path(mgr.config_dir) / "ptt_push.json"
    cfg = load_config(cfg_path)
    sender = sender or apns.ApnsSender(apns.KeySource(cfg_path))
    hub = ReplyPush(mgr, devices, TokenStore(Path(mgr.config_dir) / "ptt_tokens.json"), sender,
                    presence=presence, bundle_id=str(cfg.get("bundle_id") or DEFAULT_BUNDLE),
                    mutes=MuteStore(Path(mgr.config_dir) / "ptt_talkback.json"))
    tap(mgr, hub)
    return hub


# ---------------------------------------------------------------------------------------
# Routes (paired device only)
# ---------------------------------------------------------------------------------------

router = APIRouter()


def _hub(request: Request) -> ReplyPush | None:
    return getattr(request.app.state, "ptt", None)


def _unpaired() -> JSONResponse:
    return JSONResponse(status_code=401, content={"detail": "this device is not paired"})


def _bad(msg: str) -> JSONResponse:
    return JSONResponse(status_code=400, content={"detail": msg})


class TokenReq(BaseModel):
    token: str
    environment: str = "production"
    bundle: str = DEFAULT_BUNDLE
    channel: str | None = None


@router.post("/api/ptt/token")
async def ptt_token(req: TokenReq, request: Request):
    """The phone's Push to Talk ephemeral token (hex), sent whenever iOS gives a new one."""
    me = require_device(request)
    if not me:
        return _unpaired()
    hub = _hub(request)
    if hub is None:
        return JSONResponse(status_code=503, content={"detail": "push to talk replies are not wired"})
    tok = req.token.strip().lower()
    env = req.environment.strip().lower()
    if not _TOKEN.match(tok):
        return _bad("token must be hex")
    if env not in ("production", "development"):
        return _bad("environment must be production or development")
    if not _BUNDLE.match(req.bundle) or req.bundle != hub.bundle_id:
        return _bad("unknown app")
    if req.channel and not _CHANNEL.match(req.channel):
        return _bad("bad channel id")
    changed = hub.tokens.set(me["id"], tok, env, req.bundle, req.channel)
    if changed:
        log.info("ptt push token for device %s (%s, %s)", me["id"], env, fingerprint(tok))
    st = await hub.sender.status()
    return {"ok": True, "changed": changed, "push": st["configured"]}


@router.delete("/api/ptt/token")
async def ptt_token_delete(request: Request):
    """The switch went off or the channel was left: no more pushes to this phone."""
    me = require_device(request)
    if not me:
        return _unpaired()
    hub = _hub(request)
    removed = bool(hub and hub.tokens.remove(me["id"]))
    if hub:
        hub.came_back(me["id"])
    return {"ok": True, "removed": removed}


class AwaitReq(BaseModel):
    session_id: str
    turn_id: str
    name: str | None = None
    deliver: str = "push"  # "poll": the phone asks for the reply itself (its always-on mic keeps it running)


@router.post("/api/ptt/await")
async def ptt_await(req: AwaitReq, request: Request):
    """A Lock Screen message was sent natively and the phone is away: push its reply.
    {push: false} (no key, no token): the phone keeps its own watcher, as before.
    deliver "poll" (the always-on mic, 2026-11-19): no push; answers {poll: true} and the phone
    polls GET /api/ptt/reply/{turn} (404 until ready, then the sentences or {skip: why})."""
    me = require_device(request)
    if not me:
        return _unpaired()
    hub = _hub(request)
    if hub is None:
        return {"push": False, "why": "not wired"}
    if not _TURN.match(req.turn_id) or not _SID.match(req.session_id):
        return _bad("bad session or turn id")
    if hub.silenced(req.turn_id) and req.deliver != "poll":
        # Nothing will be said (a bare wake: proxy.ptt_bare_wake): "push" keeps the phone's own
        # 25 s watcher off, and no push ever comes.
        return {"push": True, "why": "nothing to say"}
    if req.deliver == "poll":
        hub.wait_for(me["id"], request.client.host if request.client else None, req.session_id, req.turn_id,
                     req.name or "", poll=True)
        return {"push": False, "poll": True}
    st = await hub.sender.status()
    if not st["configured"]:
        return {"push": False, "why": st["why"]}
    if not hub.tokens.get(me["id"]):
        return {"push": False, "why": "no push token from this phone yet"}
    hub.wait_for(me["id"], request.client.host if request.client else None, req.session_id, req.turn_id,
                 req.name or "")
    return {"push": True}


class TalkBackReq(BaseModel):
    muted: bool


@router.post("/api/ptt/talkback")
async def ptt_talkback(req: TalkBackReq, request: Request):
    """The phone's talk-back switch (talkback.js): muted, no reply is pushed to it or spoken
    from a push. Sent on every toggle and at each page load."""
    me = require_device(request)
    if not me:
        return _unpaired()
    hub = _hub(request)
    if hub is None:
        return {"ok": False, "why": "not wired"}
    changed = hub.mutes.set(me["id"], req.muted)
    if changed:
        log.info("ptt talk-back for device %s: %s", me["id"], "muted" if req.muted else "on")
    return {"ok": True, "muted": req.muted, "changed": changed}


@router.delete("/api/ptt/await")
async def ptt_back(request: Request):
    """The app is in front again (its page speaks replies now)."""
    me = require_device(request)
    if not me:
        return _unpaired()
    hub = _hub(request)
    return {"ok": True, "cancelled": hub.came_back(me["id"]) if hub else 0}


@router.get("/api/ptt/reply/{turn_id}")
async def ptt_reply(turn_id: str, request: Request):
    """The reply a push woke the phone for: its sentences (the bridge's own split, so the
    phone's heard receipts match the page's) and the session's voice and speed."""
    me = require_device(request)
    if not me:
        return _unpaired()
    hub = _hub(request)
    out = hub.reply_for(me["id"], turn_id) if hub else None
    if out is None:
        return JSONResponse(status_code=404, content={"detail": "no such reply for this device"})
    return JSONResponse(out, headers={"Cache-Control": "no-store"})


@router.get("/api/ptt/status")
async def ptt_status(request: Request):
    """Configured or not (and why), whether this phone has a token, recent outcomes. Never a
    token or a word of a reply."""
    me = require_device(request)
    host = request.client.host if request.client else ""
    if not me and host not in ("127.0.0.1", "::1", "localhost", "testclient"):
        return _unpaired()
    hub = _hub(request)
    if hub is None:
        return {"configured": False, "why": "not wired"}
    st = await hub.sender.status()
    tok = hub.tokens.get(me["id"]) if me else None
    return {**st, "token": bool(tok), "environment": tok.get("environment") if tok else None,
            "muted": hub.mutes.muted(me["id"]) if me else None,
            "devices_with_token": len(hub.tokens.tokens), "awaiting": len(hub.awaits),
            "recent": list(hub.recent)[-10:]}


# ---------------------------------------------------------------------------------------
# Command line (the owner's checks once the key exists): python -m app.pttpush status|test
# ---------------------------------------------------------------------------------------

def _cli(argv: list[str]) -> int:
    import argparse
    bridge = Path(__file__).resolve().parent.parent
    ap = argparse.ArgumentParser(prog="python -m app.pttpush")
    ap.add_argument("cmd", choices=["status", "test"])
    ap.add_argument("--config", default=os.environ.get("FLEETVOICE_CONFIG_DIR", str(bridge / "config")))
    ap.add_argument("--device", help="device id (default: the only one with a token)")
    ap.add_argument("--yes", action="store_true", help="test: really send one push")
    a = ap.parse_args(argv)
    cfg_dir = Path(a.config)
    cfg = load_config(cfg_dir / "ptt_push.json")
    sender = apns.ApnsSender(apns.KeySource(cfg_dir / "ptt_push.json"))
    tokens = TokenStore(cfg_dir / "ptt_tokens.json")
    st = asyncio.run(sender.status())
    print(f"configured: {st['configured']} ({st['why']}); transport: {st['transport']}")
    print("phones with a token: " + (", ".join(f"{k} ({v.get('environment')})" for k, v in tokens.tokens.items()) or "none"))
    if a.cmd == "status":
        return 0 if st["configured"] else 1
    dev = a.device or (next(iter(tokens.tokens)) if len(tokens.tokens) == 1 else None)
    tok = tokens.get(dev) if dev else None
    if not tok:
        print("no token for that device (lock screen talk must be on in the app first: pair a button, or Retry in Settings > Lock screen)")
        return 2
    if not a.yes:
        print(f"would send one test push to {dev}; add --yes to send it")
        return 0
    payload = {"aps": {}, "activeSpeaker": "Agent Operator", "test": True, "turn": "test-" + secrets.token_hex(4)}
    res = asyncio.run(sender.send_ptt(tok["token"], tok.get("environment", "production"),
                                      tok.get("bundle") or str(cfg.get("bundle_id") or DEFAULT_BUNDLE), payload))
    print(json.dumps(res.view()))
    return 0 if res.ok else 3


if __name__ == "__main__":
    import sys
    raise SystemExit(_cli(sys.argv[1:]))
