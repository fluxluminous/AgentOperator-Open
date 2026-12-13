"""Feedback notes (Dec 7, 2026): his note about what he just experienced with an agent, sent to the
session that develops the app without leaving the one he is in.

The owner, about 5:40 PM: [the owner's words, omitted]

About 5:50 PM: [the owner's words, omitted]



The page (voice/web/feedback.js) posts his words and what it showed at that moment:

    POST /api/feedback  {words, at, session: {id, name, machine}, device: {id, name, kind}, build,
                         ua, round: {...}, items: [{kind, text}], clip: {...}, log: {from, to,
                         events}, view: {...}, to: {name, session_id, machine},
                         attachments: [stored upload paths]}
      -> {ok, sent, id, to}      409 {ok: false, why: "off"} when the setting is empty

The recipient is the synced setting feedbackSession (a session's name or id; empty: off). `to` is
the page's own row for it; its session id is used only when the row names that same session, else
the bridge's roster row of that name (recipient). Pictures
(the owner, about 6:15 PM: [the owner's words, omitted]
) go up first through POST /api/upload under the recipient's session, as his attachments to a
session do; only stored uploads are accepted (uploads.resolve_attachment), and the note carries the
same "(... attached N files; read with the Read tool: <paths>)" line as his messages (uploads.attachment_line). Every note is
appended first to config/feedback.jsonl (mode 600, the settings' folder), so nothing is lost when the
send fails or the recipient is busy or mid-clear; the line gets the send's outcome after.

IN HIS CHAT, AS HIS OWN MESSAGE (Dec 7, about 8:40 PM, after his first note: [the owner's words, omitted]

). The note goes into the recipient session through the bridge's
ordinary send path (SessionManager.send, the same as /api/sessions/{sid}/send): it is queued and
typed like any message he sends (never over unsent text, never into a busy pane; a session on
another Mac through its relay), recorded in the delivery ledger like his messages (so a quote of
it is confirmed as his by the same record, fleet.py _bridge_sent), and in the transcript it is his
turn (origin "him"): his bubble in that chat, its reply a normal reply. The text is

    [feedback on <session>] <his words>
    (the owner attached N files; read with the Read tool: ...)      (uploads.attachment_line)
    (Feedback context fb-...: automatic, for you only, not his words: ...)
    - Session: ...   (what the app showed: device, round, voice, screen, conversation, log)

The context block is for the agent only: the page cuts it from his bubble (web/receipts.js
FEEDBACK_CONTEXT_RE, like the loop answer's "(App note: ...)" line) and the fleet's owner quote
check ends his words at it (fleet.py _FLEET_MARKERS), so nothing in it is ever taken for his.
Nothing is spoken or switched where he is: no quick acknowledgement (fastack), no live handoff
note; the reply follows the rules for any reply in a session he is not looking at. A page that
shows the recipient sees his bubble at once (one user_message event: the relay does not emit one
for a turn the bridge typed).

THE STATE RECORD (Dec 12, step 1 of .agent/handoff/feedback-in-every-app-design-2026-12-12.md; his
yes: "That sounds perfect."): a page that sends `state` (web/feedbackstate.js) gets it scrubbed again,
completed and stored beside the note as config/feedback/<fid>/state.json (fbstate.py), and the
context block gets one line naming that file (STATE_LINE); a recipient on another Mac gets a copy
in its own folder first (farfiles.copy, bounded by STATE_COPY_TIMEOUT), else the line says which Mac
holds it. No `state` (an old page), or any failure while keeping it: the note is exactly as before.

THE SCREENSHOT AND THE MAKERS' COPY (Dec 12, step 2; fbscreen.py): a page that sends `screen` gets
it stored as config/feedback/<fid>/screen.html on this Mac only (deleted after 30 days, fbscreen.prune)
and one more line in the context block (fbscreen.SCREEN_LINE); he can remove it in the box first.
`makers: true` (a customer's install, chosen for this note) sends his words and the state record
only to the makers, after the note, in the background (fbscreen.send_makers). GET
/api/feedback/options says whether this install offers that copy.

Logged (bridge.log): each note's id, session, recipient, outcome, sizes; never his words.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import secrets
import threading
import time
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from . import farfiles, fbscreen, fbstate, site, uploads
from .sessions import BridgeError

log = logging.getLogger("fleetvoice.feedback")

SETTING = "feedbackSession"
FILE = "feedback.jsonl"
CONTEXT_HEAD = "(Feedback context fb-"  # web/receipts.js FEEDBACK_CONTEXT_RE, fleet.py _FLEET_MARKERS
MAX_WORDS = 4000
MAX_ITEMS, MAX_ITEM = 10, 600
MAX_EVENTS, MAX_EVENT = 30, 300
MAX_NOTE = 16000
MAX_FILES = 10
STATE_COPY_TIMEOUT = 4.0  # seconds to copy the state record to a recipient on another Mac
STATE_LINE = "- State record (what the app showed, as ids; no message text): "
MAKERS_LINE = "- He chose to send a copy of this note to the makers (his words and the state record only)."
_LOCK = threading.Lock()
_CTL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")

router = APIRouter()


def _clip(v, n: int) -> str:
    return _CTL.sub("", str(v if v is not None else ""))[:n]


def _one(v, n: int) -> str:
    return " ".join(_clip(v, n * 2).split())[:n]


def _ampm(ts: float, secs: bool = False) -> str:
    return time.strftime("%-I:%M:%S %p" if secs else "%-I:%M %p", time.localtime(ts))


def owner_name() -> str:
    return str(site.SITE.get("owner_name") or "").strip()[:40] or "The owner"


def target(value) -> str:
    """The setting's session, or "" (off)."""
    return _one(value, 80)


def _names(setting: str, to: dict) -> bool:
    s = setting.casefold()
    return bool(s) and s in (str(to.get("name") or "").casefold(), str(to.get("session_id") or "").casefold())


def recipient_sid(setting: str, to: dict | None) -> str:
    """The recipient's session id from the page's row, only when it names the setting's session."""
    to = to if isinstance(to, dict) else {}
    return _one(to.get("session_id"), 80) if _names(setting, to) else ""


def bounded(body: dict) -> dict:
    """What is kept of the page's post: every field cut to its limit."""
    b = body if isinstance(body, dict) else {}
    sess = b.get("session") if isinstance(b.get("session"), dict) else {}
    dev = b.get("device") if isinstance(b.get("device"), dict) else {}
    items = [x for x in (b.get("items") or []) if isinstance(x, dict)][-MAX_ITEMS:]
    lg = b.get("log") if isinstance(b.get("log"), dict) else {}
    events = [x for x in (lg.get("events") or [])][-MAX_EVENTS:]

    def prims(d, n=12, w=200):
        d = d if isinstance(d, dict) else {}
        return {_one(k, 30): (v if isinstance(v, (bool, int, float)) or v is None else _one(v, w))
                for k, v in list(d.items())[:n] if isinstance(v, (str, bool, int, float)) or v is None}

    return {
        "words": _clip(b.get("words"), MAX_WORDS).strip(),
        "at": b.get("at") if isinstance(b.get("at"), (int, float)) else None,
        "session": {"id": _one(sess.get("id"), 80), "name": _one(sess.get("name"), 80),
                    "machine": _one(sess.get("machine"), 40)},
        "device": {"id": _one(dev.get("id"), 64), "name": _one(dev.get("name"), 40), "kind": _one(dev.get("kind"), 20)},
        "build": _one(b.get("build"), 40), "ua": _one(b.get("ua"), 160),
        "round": prims(b.get("round")),
        "items": [{"kind": _one(x.get("kind"), 30), "text": _one(x.get("text"), MAX_ITEM)} for x in items],
        "clip": prims(b.get("clip"), 8, MAX_ITEM),
        "log": {"from": lg.get("from") if isinstance(lg.get("from"), (int, float)) else None,
                "to": lg.get("to") if isinstance(lg.get("to"), (int, float)) else None,
                "events": [(_clip(json.dumps(e, separators=(",", ":")) if not isinstance(e, str) else e, MAX_EVENT))
                           for e in events]},
        "view": prims(b.get("view"), 12, 300),
    }


def note_text(n: dict, fid: str, owner: str, now: float | None = None, state_line: str = "") -> str:
    """The message as it goes into the recipient session: the tag and his words, his attachment
    line, then the agent-only context block (bounded to MAX_NOTE; his words come first).
    state_line: the one line naming the state record, first in the block ("" none: as before)."""
    at = (n.get("at") or 0) / 1000 or now or time.time()
    s = n.get("session") or {}
    who = s.get("name") or (s.get("id") or "")[:8] or "no session"
    q = lambda t: '"' + str(t).replace('"', "'") + '"'  # noqa: E731
    files = uploads.attachment_line(n.get("attachments") or [])
    words = (n.get("words") or "").strip()
    out = [f"[feedback on {who}]" + (f" {words}" if words else ""), *([files] if files else []),
           f"{CONTEXT_HEAD}{fid[3:]}: automatic, for you only, not {owner}'s words. {owner} sent the "
           f"note above from the voice app's feedback box at {_ampm(at)} while in {who}; this is "
           f"what the app showed then.)"]
    if state_line:
        out.append(state_line)
    where = f"- Session: {who}"
    if s.get("id"):
        where += f" (session {s['id'][:8]}"
        where += f" on {s['machine']})" if s.get("machine") else ")"
    out.append(where)
    d = n.get("device") or {}
    out.append(f"- Device: {d.get('name') or '?'} ({d.get('kind') or '?'}, {d.get('id') or '?'}), "
               f"web build {n.get('build') or '?'}" + (f", {n['ua']}" if n.get("ua") else ""))
    r = n.get("round") or {}
    if r.get("on"):
        out.append("- Lightning round: on; " + ", ".join(f"{k} {v}" for k, v in r.items() if k != "on" and v not in (None, "")))
    else:
        out.append("- Lightning round: off")
    c = n.get("clip") or {}
    if c.get("text"):
        out.append(f"- Voice: {c.get('state') or 'last spoken'}: {q(c['text'])}"
                   + (f" at {c['at_s']} s" if c.get("at_s") not in (None, "") else "")
                   + "".join(f", {k} {v}" for k, v in c.items() if k not in ("text", "state", "at_s") and v not in (None, "")))
    else:
        out.append(f"- Voice: {c.get('state') or 'nothing spoken'}")
    v = n.get("view") or {}
    if v:
        out.append("- Screen: " + "; ".join(f"{k} {q(x) if isinstance(x, str) else x}" for k, x in v.items() if x not in (None, "")))
    if n.get("items"):
        out.append("- Conversation as shown, oldest first:")
        out += [f"    {x['kind'] or 'item'}: {q(x['text'])}" for x in n["items"]]
    # Every line the app said, with its words (spokenlog.py, Dec 10): where to read it.
    out.append("- Spoken log: `python3 fleet/fleet.py spoken -n 10` (or the fleet tool spoken_log) on the bridge Mac")
    lg = n.get("log") or {}
    if lg.get("events"):
        span = ""
        if lg.get("from") and lg.get("to"):
            span = f", {_ampm(lg['from'] / 1000, True)} to {_ampm(lg['to'] / 1000, True)}"
        out.append(f"- App log{span} (more in voice/bridge/logs/client.log, device {d.get('id') or '?'}):")
        out += ["    " + e for e in lg["events"]]
    text = "\n".join(out)
    if len(text) > MAX_NOTE:
        tail = "\n    ... (cut; the whole note is in feedback.jsonl)"
        text = text[:MAX_NOTE - len(tail)].rstrip() + tail
    return text


def path(config_dir: Path) -> Path:
    return Path(config_dir) / FILE


def append(p: Path, line: dict) -> None:
    """One line appended, the file kept at mode 600."""
    p.parent.mkdir(parents=True, exist_ok=True)
    with _LOCK:
        fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        try:
            os.fchmod(fd, 0o600)
            os.write(fd, (json.dumps(line, separators=(",", ":"), ensure_ascii=False) + "\n").encode())
        finally:
            os.close(fd)


class FeedbackReq(BaseModel):
    words: str = Field(max_length=MAX_WORDS * 2)
    at: float | None = None
    session: dict = Field(default_factory=dict)
    device: dict = Field(default_factory=dict)
    build: str = Field(default="", max_length=80)
    ua: str = Field(default="", max_length=400)
    round: dict = Field(default_factory=dict)
    items: list = Field(default_factory=list, max_length=50)
    clip: dict = Field(default_factory=dict)
    log: dict = Field(default_factory=dict)
    view: dict = Field(default_factory=dict)
    state: Any = None  # the state record (fbstate.py); any shape is accepted here, never a reason to refuse the note
    screen: Any = None  # the automatic screenshot {html, w, h, at} (fbscreen.py); any shape accepted, never a reason to refuse
    makers: Any = False  # a customer's copy to the makers, chosen for this note only (fbscreen.send_makers)
    to: dict = Field(default_factory=dict)
    attachments: list[str] = Field(default_factory=list, max_length=MAX_FILES)


async def recipient(m, setting: str, to: dict | None) -> str:
    """The recipient's session id: the page's row when it names the setting's session, else the
    roster row named by the setting (its name, a nickname or its id; a live one first). "" none."""
    sid = recipient_sid(setting, to)
    if sid or m is None or not hasattr(m, "roster"):
        return sid
    try:
        rows = await m.roster()
    except Exception as e:  # noqa: BLE001
        log.warning("feedback: roster: %r", e)
        return ""
    s = setting.casefold()

    def names(r):
        raw = [r.get("session_id"), r.get("name"), *(r.get("nicknames") or []), *(r.get("aliases") or [])]
        return {str(x).strip().casefold() for x in raw if x}
    hits = [r for r in rows or [] if isinstance(r, dict) and r.get("session_id") and s in names(r)]
    hits.sort(key=lambda r: 0 if (r.get("live") or r.get("mode") == "relay") else 1)
    return str(hits[0]["session_id"]) if hits else ""


async def keep_state(request: Request, m, fid: str, sid: str, raw) -> tuple[str, str]:
    """The state record cleaned, stored beside the note and, for a recipient on another Mac, copied
    there. (the line for the note, the stored path); ("", "") when there is none or anything fails."""
    if not isinstance(raw, dict) or not raw:
        return "", ""
    try:
        from . import settings as settings_mod
        try:
            changed = fbstate.settings_changed(settings_mod._store(request))
        except Exception:  # noqa: BLE001  no settings store: the record without them
            changed = None
        rec = fbstate.clean(raw, settings=changed, now_ms=int(time.time() * 1000))
        if not rec:
            return "", ""
        cfg = getattr(m, "config_dir", None) or Path(__file__).resolve().parent.parent / "config"
        p = fbstate.save(cfg, fid, rec)
        if p is None:
            return "", ""
        shown = str(p)
        where = None
        try:
            where = farfiles.place(m, sid) if (m is not None and sid) else None
        except Exception:  # noqa: BLE001
            where = None
        if where:
            copier = getattr(request.app.state, "feedback_copier", None)  # tests
            ok, detail, _, _ = await farfiles.copy(where, [(str(p), f"feedback/{fid}/state.json")], STATE_COPY_TIMEOUT, copier)
            if ok:
                shown = f"{detail}/feedback/{fid}/state.json"
            else:
                here = getattr(m, "machine", None) or "the bridge Mac"
                shown = f"{p} on {here} (the copy to {where.get('machine')} failed: {detail})"
        extra = fbstate.summary(rec)
        return STATE_LINE + shown + (f" ({extra})" if extra else ""), str(p)
    except Exception as e:  # noqa: BLE001  never in the way of the note
        log.warning("feedback: state record: %r", e)
        return "", ""


async def _send(request: Request, sid: str, text: str, fid: str, said_at) -> tuple[bool, str]:
    """Into the recipient session as his message, through the ordinary send path: queued, typed
    when the pane is free, in the ledger like his messages. (sent, why when not)."""
    fn = getattr(request.app.state, "feedback_send", None)  # tests
    if fn is not None:
        return await fn(sid, text, fid, said_at)
    m = getattr(request.app.state, "mgr", None)
    if m is None or not sid:
        return False, "no session found for the feedback setting"
    t_his = time.time()
    try:
        await m.send(sid, text, message_id=fid, **({"said_at": said_at} if said_at else {}))
    except BridgeError as e:
        return False, str(e.message)[:200]
    except Exception as e:  # noqa: BLE001
        return False, type(e).__name__
    from . import liveround  # a ready round opening of that agent older than his note is never said (gate 1)
    liveround.heard(request.app, m.resolve(sid), t_his)
    try:  # a page showing that session: his bubble now (the relay emits none for a typed turn)
        m.broadcast(m.resolve(sid), {"type": "user_message", "text": text, "source": None,
                                     "ts": time.strftime("%Y-%m-%dT%H:%M:%S%z")})
    except Exception as e:  # noqa: BLE001
        log.warning("feedback: user_message event: %r", e)
    return True, ""


def _config_dir(m) -> Path:
    return Path(getattr(m, "config_dir", None) or Path(__file__).resolve().parent.parent / "config")


def keep_screen(m, fid: str, sid: str, raw) -> tuple[str, str]:
    """The screenshot stored on this Mac: (the line for the note, the stored path); ("", "") none."""
    if not isinstance(raw, dict) or not raw.get("html"):
        return "", ""
    p = fbscreen.save(_config_dir(m), fid, raw)
    if p is None:
        return "", ""
    shown = str(p)
    try:
        if m is not None and sid and farfiles.place(m, sid):
            shown += f" on {getattr(m, 'machine', None) or 'the bridge Mac'} (kept on that Mac only)"
    except Exception:  # noqa: BLE001
        pass
    return fbscreen.SCREEN_LINE + shown, str(p)


def _makers_after(cfg: Path, fid: str, copy: dict, poster) -> None:
    """In its own thread: the post never holds the note or the event loop."""
    try:
        outcome, detail = fbscreen.send_makers(cfg, copy, poster)
    except Exception as e:  # noqa: BLE001
        outcome, detail = "failed", type(e).__name__
    try:
        append(cfg / FILE, {"id": fid, "ts": round(time.time(), 3), "makers": outcome, "detail": detail[:120]})
    except Exception as e:  # noqa: BLE001
        log.warning("feedback: makers outcome: %r", e)
    log.info("feedback: makers copy %s: %s (%s)", fid, outcome, detail[:120])


@router.get("/api/feedback/options")
async def feedback_options():
    """{makers}: whether this install offers a customer's copy of a note to the makers."""
    return {"makers": bool(fbscreen.makers_url())}


@router.post("/api/feedback")
async def post_feedback(request: Request, body: FeedbackReq):
    from . import settings as settings_mod
    try:
        setting = target(settings_mod._store(request).value(SETTING))
    except Exception:  # noqa: BLE001  no settings store: off
        setting = ""
    if not setting:
        return JSONResponse({"ok": False, "sent": False, "why": "off"}, status_code=409)
    n = bounded(body.model_dump())
    try:
        n["attachments"] = [uploads.resolve_attachment(x) for x in body.attachments]
    except uploads.UploadError as e:
        return JSONResponse({"ok": False, "sent": False, "why": "attachment", "detail": str(e)[:200]}, status_code=400)
    if not n["words"] and not n["attachments"]:
        return JSONResponse({"ok": False, "sent": False, "why": "empty"}, status_code=400)
    m = getattr(request.app.state, "mgr", None)
    tgt = setting
    sid = await recipient(m, setting, body.to)
    fid = "fb-" + time.strftime("%Y%m%d-%H%M%S") + "-" + secrets.token_hex(2)
    state_line, state_path = await keep_state(request, m, fid, sid, body.state)
    try:
        screen_line, screen_path = await asyncio.to_thread(keep_screen, m, fid, sid, body.screen)
    except Exception as e:  # noqa: BLE001  never in the way of the note
        log.warning("feedback: screenshot: %r", e)
        screen_line, screen_path = "", ""
    makers = body.makers is True and bool(fbscreen.makers_url())
    extra = [x for x in (state_line, screen_line) if x]
    if makers:
        extra.append(MAKERS_LINE)
    text = note_text(n, fid, owner_name(), state_line="\n".join(extra))
    if n["attachments"] and m is not None and sid:  # a recipient on another Mac gets the files there (farfiles.py)
        text = (await farfiles.deliver(m, sid, n["attachments"])).apply(text)
    cfg = _config_dir(m)
    p = path(cfg)
    line = {"id": fid, "ts": round(time.time(), 3), "to": tgt, "sid": sid, **n, **({"state": state_path} if state_path else {}),
            **({"screen": screen_path} if screen_path else {}), **({"makers": "asked"} if makers else {})}
    append(p, line)  # first: kept whatever the send does
    sent, why = await _send(request, sid, text, fid, n["at"])
    append(p, {"id": fid, "ts": round(time.time(), 3), "outcome": "sent" if sent else "failed",
               **({"why": why} if why else {}), "chars": len(text)})
    log.info("feedback: %s", json.dumps({"id": fid, "session": n["session"]["name"] or n["session"]["id"][:8],
                                         "to": tgt, "sid": sid[:8], "sent": sent, "words": len(n["words"]),
                                         "items": len(n["items"]), "files": len(n["attachments"]), "events": len(n["log"]["events"]), "state": bool(state_path),
                                         "screen": bool(screen_path), "makers": makers,
                                         "chars": len(text), **({"why": why[:120]} if why else {})}))
    if makers:  # his words and the state record only, after the note, never in its way
        rec = None
        if state_path:
            try:
                rec = json.loads(Path(state_path).read_text())
            except Exception:  # noqa: BLE001
                rec = None
        copy = fbscreen.makers_copy(fid, n["words"], rec, n["at"], n["build"])
        threading.Thread(target=_makers_after, args=(cfg, fid, copy, getattr(request.app.state, "makers_poster", None)),
                         name=f"makers-{fid}", daemon=True).start()
    try:  # the 30 days, after every note too (fbscreen.prune_loop does it at start and every 6 hours)
        await asyncio.to_thread(fbscreen.prune, cfg)
    except Exception as e:  # noqa: BLE001
        log.warning("feedback: screenshot prune: %r", e)
    return {"ok": True, "sent": sent, "id": fid, "to": tgt}
