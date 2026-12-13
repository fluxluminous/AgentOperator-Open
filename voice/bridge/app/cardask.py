"""Ask about a prompt card (L-211, the owner, Dec 9, 2026): a small text chat with the operator inside
any pop-up card, without leaving the session he is in.

His words, 4:47 AM: [the owner's words, omitted]

4:48 AM: "It doesn't need to be by voice. It should just be a text interface
for the pop-up cards, so you don't need to change what session you are in, you're just having a
chat".

    POST /api/cardask            {card: {...}, question, thread: [{q, a}], device: {...}}
                                 -> {ok, id, state: "sending"}   (paired device only; 401, 429)
    GET  /api/cardask/{id}       -> {ok, id, state: sending | waiting | answered | failed, answer?, why?, secs}
    POST /api/cardask/{id}/close {why}  (the card was answered, closed or went: the thread is over)

HOW IT GETS THERE AND BACK (no second messaging system, no model route of its own):
- There: one ordinary fleet message (`fleet.py msg <operator session> <text> prompt-card
  --priority 1 --wake`, the bridge's own way to message an agent: listround.py, livehandoff.py).
  It lands in the operator's inbox and wakes it (held while the owner is mid-conversation with it, as
  every fleet message to the operator is). The text carries the card's whole context, his question,
  the thread so far, and a firm instruction: explain in two or three short plain sentences,
  recommend only if asked, never answer the prompt and never act on it, reply [quiet] with a tag.
- Back: the operator's reply is an ordinary turn of its session. The bridge already follows every
  session it relays (relay.py Follower) and hands every event to SessionManager.taps; this module's
  tap reads each finished reply (turn_end) for "[card-answer ca-<id>]" and takes the text after the
  tag as the answer. The session is attached first (SessionManager.attach: a relay only reads its
  transcript), so a reply is never missed for want of a follower.
- Never his turn: nothing goes through SessionManager.send, so the delivery ledger gets no entry
  (Lightning round's talk_sids holds an agent's loops only for his ledger entries, loopfeed.py),
  nothing is his bubble in the operator's chat, and nothing switches where he is. The reply starts
  with [quiet], so the operator's chat shows it folded as background and it is never spoken; the
  answer reaches the card only through GET /api/cardask/{id}, nothing is broadcast.

States: sending (the fleet message is on its way), waiting (in the operator's inbox), answered,
failed with a code the page says in plain words: unreachable (the message did not go), no_operator
(no operator session), no_answer (nothing within NO_ANSWER_S; an answer that comes later, up to
LATE_S, still lands). The card's own buttons never wait for any of it.

Logged: config/cardask.jsonl (mode 600, as feedback.jsonl): every question and answer with its id,
the device, the card (family, kind, who, Mac, prompt key, title), the time and the outcome; bridge.log
gets the ids, sizes and outcomes only.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import secrets
import time
from collections import OrderedDict, deque
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from . import devices, quietmode
from .feedback import append, owner_name

log = logging.getLogger("fleetvoice.cardask")

OPERATOR = "operator"             # the fleet persona that answers
LABEL = "prompt-card"             # the sender label the operator sees
FILE = "cardask.jsonl"
NO_ANSWER_S = 180.0               # waiting this long: failed, no_answer (a later answer still lands)
LATE_S = 900.0                    # how long a question is kept and its answer still taken
KEEP = 100                        # questions kept in memory
RATE_MAX, RATE_WINDOW = 6, 60.0   # questions per device per minute
MAX_Q = 1000                      # his question
MAX_A = 1500                      # the answer shown on the card
MAX_FIELD, MAX_LINES, MAX_OPTS, MAX_THREAD = 600, 40, 12, 6
MAX_TEXT = 7000                   # the whole message to the operator
MAX_THREAD_TEXT = 3000            # the earlier questions and answers in it
SEND_TIMEOUT = 90.0
TAG = "card-answer"
_TAG_RX = re.compile(r"\[card-answer (ca-[0-9a-f]{8})\]")
_MARKER = re.compile(r"^\s*\[(?:quiet|news|ack|needs you|attention)\]\s*$", re.I)
_CTL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")

router = APIRouter()


def _one(v, n: int) -> str:
    return " ".join(_CTL.sub(" ", str(v if v is not None else "")).split())[:n]


def _block(v, n: int) -> str:
    """Text with its line breaks kept (a command, the screen's lines), cut to n characters."""
    t = _CTL.sub("", str(v if v is not None else "").replace("\t", "    ")).strip("\n")
    lines = t.split("\n")[:MAX_LINES]
    t = "\n".join(lines)
    return t if len(t) <= n else t[:n - 3].rstrip() + "..."


def bounded_card(c) -> dict:
    """The page's card context, every field cut to its limit. family: terminal | approval | mac_dialog."""
    c = c if isinstance(c, dict) else {}
    opts = [o for o in (c.get("options") or []) if isinstance(o, dict)][:MAX_OPTS]
    return {
        "family": _one(c.get("family"), 20) or "terminal",
        "kind": _one(c.get("kind"), 30),
        "key": _one(c.get("key"), 120),
        "sid": _one(c.get("sid"), 80),
        "who": _one(c.get("who"), 80),
        "machine": _one(c.get("machine"), 40),
        "title": _one(c.get("title"), 300),
        "text": [_one(t, MAX_FIELD) for t in (c.get("text") or []) if str(t or "").strip()][:8],
        "options": [{"label": _one(o.get("label"), 160), "about": _one(o.get("about"), 300),
                     **({"usual": True} if o.get("usual") is True else {})} for o in opts if str(o.get("label") or "").strip()],
        "details": _block(c.get("details"), 2500),
    }


def bounded_thread(t) -> list:
    return [{"q": _one(x.get("q"), MAX_Q), "a": _one(x.get("a"), MAX_A)}
            for x in (t if isinstance(t, list) else []) if isinstance(x, dict) and x.get("q")][-MAX_THREAD:]


FAMILY = {"terminal": "a prompt on an agent's terminal", "approval": "a fleet approval request",
          "mac_dialog": "a macOS system dialog on a Mac"}


def operator_text(card: dict, question: str, thread: list, aid: str, owner: str) -> str:
    """The fleet message to the operator: the instruction, the reply shape, the card, his question."""
    who = card.get("who") or "an agent"
    where = f" on {card['machine']}" if card.get("machine") else ""
    out = [
        f"[card question {aid}] {owner} is looking at a pop-up card in the voice app and asks you about it "
        f"in a small text chat on the card. He stays in the session he is in; nothing is spoken.",
        "Explain only. Answer in two or three short plain sentences, no jargon. Recommend an option only if "
        "he asks which one to pick. Never answer the prompt yourself and never act on it: no keys, no "
        "answer_terminal_prompt, no approvals, no messages to anyone about it. He answers it with the card's "
        "own buttons.",
        "Reply in this turn with exactly these lines and nothing else (the app shows only what follows the "
        "tag, as text on the card; the [quiet] line keeps it out of his voice):",
        "[quiet]",
        f"[{TAG} {aid}]",
        "<your answer>",
        f"(Card context {aid}: automatic, from the app, not his words.)",
        f"- Card: {FAMILY.get(card.get('family'), 'a pop-up card')}" + (f" ({card['kind']})" if card.get("kind") else "")
        + f", raised by {who}{where}",
    ]
    if card.get("title"):
        out.append(f"- Title: {card['title']}")
    for t in card.get("text") or []:
        out.append(f"- Shown: {t}")
    if card.get("options"):
        out.append("- Its buttons, in order:")
        for i, o in enumerate(card["options"], 1):
            line = f"    {i}. {o['label']}"
            if o.get("about"):
                line += f": {o['about']}"
            if o.get("usual"):
                line += " (marked: usually this one)"
            out.append(line)
    tail = []
    # The newest exchanges that fit in MAX_THREAD_TEXT: an old one gives way first.
    kept, size = [], 0
    for x in reversed(thread or []):
        n = len(x.get("q") or "") + len(x.get("a") or "") + 40
        if kept and size + n > MAX_THREAD_TEXT:
            break
        kept.insert(0, x)
        size += n
    thread = kept
    if thread:
        tail.append("Earlier on this card:")
        for x in thread:
            tail.append(f"    He asked: {x['q']}")
            if x.get("a"):
                tail.append(f"    You answered: {x['a']}")
    tail.append(f'His question, typed on the card: "{question}"')
    details = card.get("details") or ""
    if details:
        # The card's actual text gives way first: the instruction and his question are always whole.
        room = MAX_TEXT - len("\n".join(out + tail)) - 120
        block = "\n".join("    " + ln for ln in details.split("\n")[:MAX_LINES])
        if len(block) > room:
            block = block[:max(0, room)].rstrip() + "\n    ... (cut)"
        out.append("- The actual text (the screen, the command or the request):")
        out.append(block)
    return "\n".join(out + tail)


def extract(text: str) -> dict:
    """{ask id: answer} from one finished reply of the operator: the text after each tag up to the
    next tag, without marker lines ([quiet], ...), plain and capped."""
    parts = _TAG_RX.split(str(text or ""))
    out = {}
    for i in range(1, len(parts) - 1, 2):
        body = "\n".join(ln for ln in parts[i + 1].split("\n") if not _MARKER.match(ln)).strip()
        body = re.sub(r"\n{3,}", "\n\n", body)
        if body:
            out[parts[i]] = body if len(body) <= MAX_A else body[:MAX_A - 3].rstrip() + "..."
    return out


class Book:
    """The questions in flight, and the SessionManager tap that takes the operator's answers."""

    cardask_tap = True

    def __init__(self, path: Path | None = None, now=time.time):
        self.path = path
        self.now = now
        self.asks: OrderedDict = OrderedDict()
        self.rate: dict = {}
        self.tasks: set = set()

    def record(self, line: dict) -> None:
        if self.path is None:
            return
        try:
            append(self.path, {"ts": round(self.now(), 3), **line})
        except OSError as e:
            log.warning("cardask: log: %r", e)

    def rate_ok(self, dev: str) -> bool:
        q = self.rate.setdefault(dev, deque())
        t = self.now()
        while q and t - q[0] > RATE_WINDOW:
            q.popleft()
        if len(q) >= RATE_MAX:
            return False
        q.append(t)
        return True

    def new(self, card: dict, question: str, device: dict) -> dict:
        aid = "ca-" + secrets.token_hex(4)
        while aid in self.asks:
            aid = "ca-" + secrets.token_hex(4)
        r = {"id": aid, "state": "sending", "at": self.now(), "card": card, "device": device}
        self.asks[aid] = r
        while len(self.asks) > KEEP:
            self.asks.popitem(last=False)
        return r

    def public(self, r: dict) -> dict:
        state, why = r["state"], r.get("why")
        if state == "waiting" and self.now() - (r.get("sent_at") or r["at"]) > NO_ANSWER_S:
            state, why = "failed", "no_answer"
        out = {"ok": True, "id": r["id"], "state": state, "secs": round(self.now() - r["at"])}
        if state == "answered":
            out["answer"] = r["answer"]
        if state == "failed":
            out["why"] = why or "unreachable"
        return out

    def __call__(self, sid: str, ev: dict) -> None:
        """Every event of every session (SessionManager.broadcast): a finished reply with a tag."""
        if not isinstance(ev, dict) or ev.get("type") != "turn_end" or "[card-answer ca-" not in str(ev.get("text") or ""):
            return
        for aid, answer in extract(ev.get("text") or "").items():
            r = self.asks.get(aid)
            if not r or r["state"] == "answered":
                continue
            if r.get("to") and sid != r["to"]:
                log.warning("cardask %s: tagged reply from %s, not the operator %s; ignored", aid, sid[:8], r["to"][:8])
                continue
            if self.now() - r["at"] > LATE_S:
                continue
            r.update(state="answered", answer=answer, answered_at=self.now())
            secs = round(self.now() - r["at"], 1)
            closed = r.get("closed")
            self.record({"id": aid, "event": "answered", "answer": answer, "secs": secs,
                         **({"after_close": closed} if closed else {})})
            log.info("cardask %s answered in %.1f s (%d chars)%s", aid, secs, len(answer),
                     f", after the card {closed}" if closed else "")


def book_for(app) -> Book:
    b = getattr(app.state, "cardask", None)
    if b is None:
        m = getattr(app.state, "mgr", None)
        cfg = getattr(m, "config_dir", None)
        b = app.state.cardask = Book(Path(cfg) / FILE if cfg else None)
        taps = getattr(m, "taps", None)
        if isinstance(taps, list) and not any(getattr(t, "cardask_tap", False) for t in taps):
            taps.append(b)
    return b


def operator_row(rows: list) -> dict | None:
    """The operator's session in the roster: persona "operator" (or its folder or name), its main
    session first, then a live one, then the newest."""
    hits = [r for r in rows or [] if isinstance(r, dict) and r.get("session_id") and r.get("state") != "closed"
            and not r.get("archived")
            and (str(r.get("persona") or "").casefold() == OPERATOR or quietmode.is_operator(r.get("cwd"), r.get("name")))]
    if not hits:
        return None
    hits.sort(key=lambda r: (not r.get("persona_main"), not r.get("live"), -(r.get("last_active") or 0)))
    return hits[0]


async def _fleet_msg(m, machine: str, args: list) -> tuple[int, str]:
    from . import newagent
    target = None
    if machine and machine.casefold() != str(getattr(m, "machine", "") or "").casefold():
        target = next((v for k, v in (m.hosts_loader() or {}).items() if k.casefold() == machine.casefold()), None)
        if not target:
            return 1, f"unknown Mac {machine}"
    return await newagent.fleet_exec(target, machine or getattr(m, "machine", ""), args, SEND_TIMEOUT)


async def send(app, r: dict, text: str) -> None:
    """The fleet message to the operator, in the background; the record's state follows."""
    b = book_for(app)
    m = getattr(app.state, "mgr", None)
    fn = getattr(app.state, "cardask_send", None)  # tests
    try:
        if fn is not None:
            ok, why, sid = await fn(r, text)
        else:
            ok, why, sid = await _send_real(m, text)
    except Exception as e:  # noqa: BLE001
        ok, why, sid = False, "unreachable", ""
        log.warning("cardask %s: send failed: %r", r["id"], e)
    if sid:
        r["to"] = sid
    if ok:
        r.update(state="waiting", sent_at=b.now())
    else:
        r.update(state="failed", why=why or "unreachable")
    b.record({"id": r["id"], "event": "sent" if ok else "failed", **({"why": r.get("why")} if not ok else {}),
              **({"to": sid} if sid else {})})
    log.info("cardask %s: %s%s", r["id"], "sent to the operator" if ok else "not sent", "" if ok else f" ({r.get('why')})")


async def _send_real(m, text: str) -> tuple[bool, str, str]:
    if m is None:
        return False, "unreachable", ""
    try:
        rows = await m.roster()
    except Exception as e:  # noqa: BLE001
        log.warning("cardask: roster: %r", e)
        rows = []
    row = operator_row(rows)
    if not row:
        return False, "no_operator", ""
    sid = row["session_id"]
    try:
        await m.attach(sid)  # its reply is read from its transcript: make sure a follower runs
    except Exception as e:  # noqa: BLE001 - the message still goes; the answer may then not be seen
        log.warning("cardask: could not follow the operator session %s: %r", sid[:8], e)
    rc, out = await _fleet_msg(m, row.get("machine") or "", ["msg", sid, text, LABEL, "--priority", "1", "--wake"])
    res = {}
    for line in reversed((out or "").strip().splitlines()):
        try:
            res = json.loads(line)
            break
        except ValueError:
            continue
    if rc != 0 or not isinstance(res, dict) or res.get("error"):
        log.warning("cardask: fleet msg failed (rc %s): %s", rc, str((res or {}).get("error") or out)[-200:])
        return False, "unreachable", sid
    return True, "", str(res.get("to") or sid)


class AskReq(BaseModel):
    card: dict = Field(default_factory=dict)
    question: str = Field(max_length=MAX_Q * 2)
    thread: list = Field(default_factory=list, max_length=20)
    device: dict = Field(default_factory=dict)


@router.post("/api/cardask")
async def ask(request: Request, body: AskReq):
    dev = devices.require_device(request) if getattr(request.app.state, "devices", None) else None
    if not dev:
        return JSONResponse({"ok": False, "why": "unpaired"}, status_code=401)
    q = _one(body.question, MAX_Q)
    if not q:
        return JSONResponse({"ok": False, "why": "empty"}, status_code=400)
    b = book_for(request.app)
    if not b.rate_ok(str(dev.get("id") or "")):
        return JSONResponse({"ok": False, "why": "too_many"}, status_code=429)
    card, thread = bounded_card(body.card), bounded_thread(body.thread)
    device = {"id": _one(dev.get("id"), 64), "name": _one(dev.get("name"), 40)}
    r = b.new(card, q, device)
    b.record({"id": r["id"], "event": "asked", "device": device,
              "card": {k: card[k] for k in ("family", "kind", "who", "machine", "key", "sid", "title")},
              "question": q, "thread": len(thread)})
    log.info("cardask %s: asked from %s about a %s %s card of %s (%d chars, thread %d)", r["id"], device["name"] or device["id"],
             card["family"], card["kind"] or "-", card["who"] or "-", len(q), len(thread))
    text = operator_text(card, q, thread, r["id"], owner_name())
    task = asyncio.get_running_loop().create_task(send(request.app, r, text))
    b.tasks.add(task)
    task.add_done_callback(b.tasks.discard)
    # A quick send (the usual case on this Mac) answers with its outcome; a slow one (a wake
    # being typed, another Mac) goes on in the background and the page polls.
    await asyncio.wait({task}, timeout=1.5)
    return {"ok": True, "id": r["id"], "state": r["state"], **({"why": r["why"]} if r.get("why") else {})}


@router.get("/api/cardask/{aid}")
async def status(aid: str, request: Request):
    dev = devices.require_device(request) if getattr(request.app.state, "devices", None) else None
    if not dev:
        return JSONResponse({"ok": False, "why": "unpaired"}, status_code=401)
    r = book_for(request.app).asks.get(aid)
    if not r:
        return JSONResponse({"ok": False, "why": "unknown"}, status_code=404)
    return book_for(request.app).public(r)


class CloseReq(BaseModel):
    why: str = Field(default="closed", max_length=40)


@router.post("/api/cardask/{aid}/close")
async def close(aid: str, request: Request, body: CloseReq):
    dev = devices.require_device(request) if getattr(request.app.state, "devices", None) else None
    if not dev:
        return JSONResponse({"ok": False, "why": "unpaired"}, status_code=401)
    b = book_for(request.app)
    r = b.asks.get(aid)
    if not r:
        return {"ok": True, "known": False}
    if not r.get("closed"):
        r["closed"] = _one(body.why, 40) or "closed"
        b.record({"id": aid, "event": "closed", "why": r["closed"], "state": b.public(r)["state"]})
    return {"ok": True}
