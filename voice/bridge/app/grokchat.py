"""The Grok Bot chat, read only, for the Grokbot stop (V-181, 2026-12-18).

His words (2026-12-18, docs/private/quotes/voice-app.md V-181.1): Grok Bot makes heavy use of its chat, so he
must be able to read it on the Grokbot stop.

Source: the Grok Bot desktop app's own local store on this Mac,
`~/Library/Application Support/Grok Bot/sand-client-persistence/`. Each file there is one JSON
"slice"; its name is the slice key in base32 (lower case, no padding). A chat is the slice
`...transcript.replicas.<agentId>` ({"value": {"entries": [...]}}), the roster slice
`...roster.last-roster` names the agents. The app writes the chat within about a second of each
message, so the Bot's written replies and the call's hand overs show while the call runs; the
spoken turns of a call (his words as Grok heard them, Grok's spoken words) are written as one
"voice-call" entry when the call is hung up, so they show from then on.

Rules: read only (open for reading, never written, never locked); parsed again only when the file
changed (mtime and size); nothing of the chat logged (counts only); every string is outside text,
for display only: it is never handed to an agent. Off unless grokEnabled.

Which chat: the one written most recently (a call writes its hand overs and the Bot's replies into
the chat it is in), else the app's last selected agent.
"""
from __future__ import annotations

import base64
import json
import time
from pathlib import Path

ENABLED = "grokEnabled"
MAX_ITEMS = 80        # the newest items served
MAX_TEXT = 6000       # characters of one item shown (the rest cut, said so)
OPEN_CALL_S = 30 * 60  # a call's channel with no end entry, written to within this: a call is open
SLICE = "sand.client.slice."


def store_dir() -> Path:
    return Path.home() / "Library" / "Application Support" / "Grok Bot" / "sand-client-persistence"


def slice_key(fname: str) -> str | None:
    """The slice key of a store file name (base32 of the key, lower case, no padding)."""
    if not fname.endswith(".blob"):
        return None
    s = fname[:-5].upper()
    try:
        return base64.b32decode(s + "=" * (-len(s) % 8)).decode("utf-8")
    except Exception:  # noqa: BLE001  not one of the app's slices
        return None


def _read_json(path: Path):
    try:
        with open(path, "rb") as f:  # read only
            return json.loads(f.read().decode("utf-8"))
    except Exception:  # noqa: BLE001  half written or gone: the caller keeps what it had
        return None


def _slices(d: Path) -> dict:
    out = {}
    try:
        names = [p.name for p in d.iterdir()]
    except OSError:
        return out
    for n in names:
        k = slice_key(n)
        if k and k.startswith(SLICE):
            out[k] = d / n
    return out


def _cut(text) -> str:
    t = str(text or "").strip()
    return t if len(t) <= MAX_TEXT else t[:MAX_TEXT].rstrip() + " ... (cut here; the rest is in Grok Bot)"


def _ms(v) -> int | None:
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def items_of(entries: list) -> list[dict]:
    """The chat's entries as display items, oldest first: {k, side: "him"|"grok", who, text, at (ms)}.
    side "him": what he typed in Grok Bot, or said on a call (as Grok heard it); side "grok": what
    the Bot wrote, what Grok said on a call, and the call's hand overs to the Bot."""
    out: list[dict] = []
    for e in entries or []:
        if not isinstance(e, dict):
            continue
        kind, at, eid = e.get("kind"), _ms(e.get("timestampMs")), str(e.get("id") or "")
        if kind == "message":
            text = _cut(e.get("content"))
            if not text:
                continue
            from_call = str(e.get("channel") or "").startswith("voice:") or e.get("channelSender") == "the call"
            if e.get("role") == "user" and not from_call:
                out.append({"k": eid, "side": "him", "who": "You in Grok Bot", "text": text, "at": at})
            else:
                out.append({"k": eid, "side": "grok", "who": "Grok call, to the Bot" if from_call else "Grok Bot",
                            "text": text, "at": at, "note": from_call})
        elif kind == "send-message":
            m = e.get("message") or {}
            typ = m.get("type")
            if typ == "text":
                text = _cut(m.get("content"))
            elif typ == "widget":
                w = m.get("widget") or {}
                opts = [str((o or {}).get("label") or (o or {}).get("value") or "") if isinstance(o, dict) else str(o)
                        for o in (w.get("options") or [])]
                text = _cut(str(w.get("prompt") or "") + ("\n" + " / ".join(o for o in opts if o) if opts else "")
                            + (f"\nAnswered: {e.get('respondedValue')}" if e.get("respondedValue") else ""))
            elif typ == "email-draft":
                text = _cut("Email draft: " + str((m.get("draft") or {}).get("subject") or "(no subject)"))
            else:
                text = ""
            if text:
                out.append({"k": eid, "side": "grok", "who": "Grok Bot", "text": text, "at": at})
        elif kind == "voice-call":
            conv = e.get("conversation") or {}
            for i, t in enumerate(conv.get("turns") or []):
                if not isinstance(t, dict):
                    continue
                text = _cut(t.get("text"))
                if not text:
                    continue
                him = t.get("speaker") == "user"
                out.append({"k": f"{eid}#{t.get('id') or i}", "side": "him" if him else "grok",
                            "who": "You on the call" if him else "Grok on the call", "text": text,
                            "at": _ms(t.get("atMs")) or at})
    out = [i for i in out if i.get("at")]
    out.sort(key=lambda i: i["at"])
    return out


def open_call(entries: list, now_ms: int) -> bool:
    """A call writing into this chat now: a call channel's hand over with no end entry for it yet,
    written to in the last half hour."""
    ended, last = set(), {}
    for e in entries or []:
        if not isinstance(e, dict):
            continue
        if e.get("kind") == "voice-call":
            ended.add(str((e.get("call") or {}).get("callId") or ""))
        ch = str(e.get("channel") or "")
        if ch.startswith("voice:"):
            last[ch[6:]] = max(last.get(ch[6:], 0), _ms(e.get("timestampMs")) or 0)
    return any(c not in ended and now_ms - t < OPEN_CALL_S * 1000 for c, t in last.items())


class Reader:
    """Parses the chosen chat only when its file changed."""

    def __init__(self, d: Path | None = None, now=time.time):
        self.d = d
        self.now = now
        self._key = None
        self._val = None

    def read(self) -> dict:
        d = self.d or store_dir()
        sl = _slices(d)
        reps = {k.rsplit(".", 1)[-1]: p for k, p in sl.items() if ".transcript.replicas." in k}
        if not reps:
            return {"found": False, "items": [], "name": "", "open": False}

        def mt(p):
            try:
                return p.stat().st_mtime_ns
            except OSError:
                return 0
        agent = max(reps, key=lambda a: mt(reps[a]))
        if len({mt(p) for p in reps.values()}) == 1 and len(reps) > 1:  # no newer one: the app's last selected
            for k, p in sl.items():
                if k.endswith(".selection.last-agent"):
                    a = ((_read_json(p) or {}).get("value") or {}).get("agentId")
                    if a in reps:
                        agent = a
        path = reps[agent]
        try:
            st = path.stat()
            key = (str(path), st.st_mtime_ns, st.st_size)
        except OSError:
            key = None
        if key is not None and key == self._key and self._val is not None:
            val = self._val
        else:
            data = _read_json(path)
            entries = ((data or {}).get("value") or {}).get("entries")
            if not isinstance(entries, list):
                if self._val is not None and self._val.get("agent") == agent:
                    val = self._val  # half written: keep the last good read
                else:
                    return {"found": True, "items": [], "name": _name(sl, agent), "open": False}
            else:
                val = {"agent": agent, "entries": entries, "items": items_of(entries)}
                self._key, self._val = key, val
        return {"found": True, "name": _name(sl, agent), "items": val["items"][-MAX_ITEMS:],
                "open": open_call(val["entries"], int(self.now() * 1000))}


def _name(sl: dict, agent: str) -> str:
    for k, p in sl.items():
        if k.endswith(".roster.last-roster"):
            for r in ((_read_json(p) or {}).get("value") or {}).get("rows") or []:
                if isinstance(r, dict) and r.get("id") == agent:
                    return str(r.get("name") or "")[:60]
    return ""


READER = Reader()


def served(get) -> dict:
    """What GET /api/grok/chat answers, from a settings reader get(key)."""
    if get(ENABLED) is not True:
        return {"on": False, "why": "Grok is switched off (grokEnabled).", "items": []}
    r = READER.read()
    if not r["found"]:
        return {"on": True, "found": False, "items": [], "why": "No Grok Bot chat on this Mac yet."}
    return {"on": True, "found": True, "name": r["name"] or "Grok Bot", "open": r["open"], "items": r["items"]}
