"""ownerevents: owner events, reported by an agent, acted on by code (Dec 12, 2026).

Why (the owner, Dec 12, about 6:15 PM): [the owner's words, omitted]


And about 6:25 PM: [the owner's words, omitted]



The model is the fleet clock: an agent hands the fleet what happened, code does the rest.

Types:
  settled_by_owner  he settled something himself with a person (his own reply, a call, a visit).
                    Code finds every OPEN loop, on every Mac, that waits on him and names that
                    person (match_rows), holds it out of his round and his counts (loopfeed reason
                    settled-by-owner), adds one dated note to it (loop_note's path) and sends its
                    agent ONE fleet message. The hold ends when the agent calls loop_confirm (a new
                    Confirmed line), when the loop closes, or after HOLD_HOURS (then the loop comes
                    back and the event is logged as unanswered by that agent).
  received          something he or an agent waits on arrived from a person. Opens every closed
                    fleet gate whose condition names it (gates.py kind "event"), and tells the agent
                    of each loop that waits on `external: <that person>` with no gate (no hold).

Fields (no message text, privacy first): person (a name), channel (channels()), when (ISO 8601 or
epoch; empty is now), item (the reporter's own item or thread id), about (at most ABOUT_WORDS
words: the subject, never message text), reporter (fleet-verified, never typed). quote: a short
quote of his own reply on settled_by_owner (one line, at most QUOTE_MAX characters, cut at a
word), carried into the note and the message. His yes, Dec 12, about 6:45 PM: [the owner's words, omitted]
On by default; fleet/config.json "owner_events": {"allow_quote":
false} turns it off. A received event never carries the other person's words (quote dropped).

Matching (Dec 12, pm, after the prior-art research: match by keys, never by loose names).
  Ids first: each person has a stable id (person_id: "person:<folded-name>", derived from the names
  list's canonical entry, or from the reported full name when the list does not hold the person).
  A loop's `- Person: <name or id>[, ...]` line resolves to ids; a `- Thread: <id>` line is a second
  key, equal to the event's item. A loop WITH a key matches by key only.
  Fallback for loops without keys (all of them on Dec 12): only a full name of two words or more,
  whole words, case-insensitive, in the title or Question line, and only when the event resolved to
  exactly one person id (a names-list name or a multi-word heard_as form, or the reported full name).
  Never a first name alone: on Dec 9 two people sharing a first name paired unrelated loops.
  Each match row says how it matched (person-id, thread-id, name-fallback). The only effect is
  "needs recheck": never a close, never a reopen.

Pure: no I/O and no clock. fleet.py keeps the store (owner-events.json on the operator's Mac), the
log (owner-events.jsonl, mode 600), the roll-up, the notes and the messages.
"""

from __future__ import annotations

import hashlib
import re
from datetime import datetime, timezone

TYPES = ("settled_by_owner", "received")
# Channels are data (Dec 12): the product's neutral set below; an extension may give its own whole
# set (fleet/extensions.py data key "ownerevents.vocab": {"channels": [...], "aliases": {...},
# "words": {...}}), read once per process. channels() / channel_words() are what the code uses.
_VOCAB = {
    "channels": ("email", "message", "chat", "in person", "phone", "other"),
    "aliases": {"in_person": "in person", "in-person": "in person", "inperson": "in person",
                "person": "in person", "visit": "in person", "mail": "email", "text": "message",
                "call": "phone"},
    "words": {"email": "email", "message": "a message", "chat": "a chat", "in person": "in person",
              "phone": "a phone call", "other": "another channel"},
}
_vocab_cache = None


def _vocab() -> dict:
    global _vocab_cache
    if _vocab_cache is None:
        v = None
        try:
            import extensions
            v = extensions.data("ownerevents.vocab", None)
        except Exception:  # noqa: BLE001  an extension never stops the product
            v = None
        if not (isinstance(v, dict) and v.get("channels")):
            v = _VOCAB
        _vocab_cache = {"channels": tuple(str(c) for c in v["channels"]),
                        "aliases": dict(v.get("aliases") or {}), "words": dict(v.get("words") or {})}
    return _vocab_cache


def channels() -> tuple:
    return _vocab()["channels"]


ABOUT_WORDS = 12
QUOTE_MAX = 200         # his own reply, one line, cut at a word (his yes, Dec 12, about 6:45 PM)
PERSON_MAX = 60
ITEM_MAX = 120
HOLD_HOURS = 12
REASON = "settled-by-owner"
KEEP_DAYS = 30          # events and holds older than this leave the store (the log keeps them)
PASS_EVERY_S = 300      # the release pass reads the roll-up at most this often while holds are active


def fold(s) -> str:
    return " ".join(re.findall(r"[a-z0-9']+", str(s or "").casefold()))


def one_line(s, n: int) -> str:
    return " ".join(str(s or "").split())[:n]


def cut_words(s, n: int) -> str:
    """One line of at most n characters, cut at a word ("..." when cut)."""
    t = " ".join(str(s or "").split())
    if len(t) <= n:
        return t
    return t[:n - 3].rsplit(" ", 1)[0].rstrip(" ,;:") + "..."


def channel_of(v) -> str:
    c = " ".join(str(v or "").strip().lower().replace("_", " ").split())
    al = _vocab()["aliases"]
    c = al.get(c.replace(" ", "_"), al.get(c, c))
    return c if c in channels() else ""


def when_of(v, now: float) -> float:
    """Epoch seconds from ISO 8601 (with or without a zone; no zone is this Mac's) or an epoch
    number; empty is now. Raises ValueError with an example."""
    s = str(v or "").strip()
    if not s:
        return float(now)
    try:
        t = float(s)
        return t / 1000.0 if t > 1e11 else t
    except ValueError:
        pass
    try:
        d = datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        raise ValueError("when: ISO 8601 such as 2026-12-09T15:29:45-07:00, or epoch seconds; "
                         "empty for now") from None
    return d.timestamp() if d.tzinfo else d.astimezone().timestamp()


def validate(fields: dict, now: float, allow_quote: bool = False) -> dict:
    """The event record from what an agent passed (without id and reporter). Raises ValueError
    with a plain reason. A quote is kept only with allow_quote; quote_dropped says it was given."""
    f = fields or {}
    typ = str(f.get("type") or "").strip().lower().replace("-", "_").replace(" ", "_")
    if typ == "settled":
        typ = "settled_by_owner"
    if typ not in TYPES:
        raise ValueError(f"type is one of {', '.join(TYPES)}")
    person = one_line(f.get("person"), PERSON_MAX + 1)
    if not fold(person):
        raise ValueError("person: the person's name, as written (full name when you know it)")
    if len(person) > PERSON_MAX or re.search(r"@|://|\d[\d\s().+-]{5,}\d", person):
        raise ValueError("person: a name only (no email, phone number or link), at most 60 characters")
    ch = channel_of(f.get("channel"))
    if not ch:
        raise ValueError(f"channel is one of {', '.join(channels())}")
    about = one_line(f.get("about"), 400)
    if len(about.split()) > ABOUT_WORDS:
        raise ValueError(f"about: at most {ABOUT_WORDS} words, the subject only (never message text)")
    item = one_line(f.get("item"), ITEM_MAX)
    at = when_of(f.get("when"), now)
    if at > now + 300:
        raise ValueError("when is in the future: give the time it happened")
    out = {"type": typ, "person": person, "channel": ch, "when": at, "item": item, "about": about}
    q = cut_words(f.get("quote"), QUOTE_MAX)
    if q:
        if allow_quote and typ == "settled_by_owner":  # only his own words, never another person's
            out["quote"] = q
        else:
            out["quote_dropped"] = True
    return out


def key_of(ev: dict, reporter: str) -> str:
    """The dedupe key of an event (source plus source id, the CloudEvents way): reporter, type,
    item or thread id, and the minute it happened; with no item id, the person and channel too.
    The same report twice is one row and does nothing the second time."""
    parts = [fold(reporter), ev.get("type"), thread_key(ev.get("item")),
             str(int(float(ev.get("when") or 0) // 60))]
    if not ev.get("item"):
        parts += [fold(ev.get("person")), ev.get("channel")]
    return hashlib.sha1("|".join(str(p) for p in parts).encode()).hexdigest()[:24]


# ---- people: ids first, a narrow name fallback --------------------------------------------------

def person_id(name) -> str:
    """The stable id of a person: "person:" plus the canonical name folded and joined with dashes
    ("Clara Hale" -> "person:clara-hale"). The names list has no ids of its own; its store key
    is the folded name, so this id is derived from the canonical (names-list) entry, or from the
    reported full name when the list does not hold the person. A spelling corrected in the names
    list gives a new id (see the handoff)."""
    f = fold(name)
    return "person:" + "-".join(f.replace("'", "").split()) if f else ""


def _persons(entries) -> list:
    return [e for e in entries or [] if isinstance(e, dict) and str(e.get("kind") or "") == "person"
            and fold(e.get("name"))]


def _entry_forms(e) -> set:
    out = {fold(e.get("name"))}
    for h in e.get("heard_as") or []:
        if len(fold(h).split()) >= 2:  # a one-word mishearing is too loose to match by
            out.add(fold(h))
    return out


def resolve(name, entries=()) -> dict:
    """{"id", "name" (canonical), "forms" (folded full names, two words or more), "listed" (in the
    names list), "why"} for a name as written; id "" when it does not resolve to exactly one
    person. Literal ids ("person:clara-hale") pass through. A listed person resolves by its name
    or a multi-word heard_as form; an unlisted name resolves only when it has two words or more.
    A first name alone never resolves to a person unless the names list holds exactly that
    one-word name for exactly one person."""
    raw = one_line(name, PERSON_MAX)
    if raw.lower().startswith("person:"):
        pid = "person:" + "-".join(re.findall(r"[a-z0-9]+", raw[7:].lower()))
        hit = [e for e in _persons(entries) if person_id(e.get("name")) == pid]
        return {"id": pid, "name": hit[0]["name"] if hit else raw,
                "forms": sorted(_entry_forms(hit[0])) if hit else [], "listed": bool(hit), "why": "id"}
    f = fold(raw)
    if not f:
        return {"id": "", "name": raw, "forms": [], "listed": False, "why": "empty"}
    hit = [e for e in _persons(entries) if f in _entry_forms(e)]
    if len(hit) == 1:
        forms = {x for x in _entry_forms(hit[0]) if len(x.split()) >= 2}
        return {"id": person_id(hit[0]["name"]), "name": hit[0]["name"], "forms": sorted(forms),
                "listed": True, "why": "names list"}
    if len(hit) > 1:
        return {"id": "", "name": raw, "forms": [], "listed": True, "why": "several people in the names list"}
    if len(f.split()) >= 2:
        return {"id": person_id(raw), "name": raw, "forms": [f], "listed": False,
                "why": "full name, not in the names list"}
    return {"id": "", "name": raw, "forms": [], "listed": False,
            "why": "one word that the names list does not hold as one person"}


def person_values(raw) -> list:
    """A Person line's names: "Clara Hale, person:owen-x" -> ["Clara Hale", "person:owen-x"]."""
    return [one_line(x, PERSON_MAX) for x in re.split(r"[,;]| and ", str(raw or "")) if fold(x)]


def loop_keys(row: dict, entries=()) -> dict:
    """{"persons": {id}, "threads": {folded thread ids}} from a loop's Person and Thread lines."""
    ps = {resolve(v, entries)["id"] for v in person_values(row.get("person"))}
    ts = {thread_key(v) for v in re.split(r"[,;\s]+", str(row.get("thread") or "")) if thread_key(v)}
    return {"persons": {p for p in ps if p}, "threads": ts}


def thread_key(v) -> str:
    """A thread or item id compared as written, case folded ("whatsapp:wa-1" and "wa-1" differ)."""
    return " ".join(str(v or "").split()).strip("`'\"").casefold()


def _words_re(form: str) -> re.Pattern:
    return re.compile(r"(?<![A-Za-z0-9'])" + r"[\s\-]+".join(re.escape(w) for w in form.split())
                      + r"(?![A-Za-z0-9])", re.I)


def name_in(text, forms) -> bool:
    t = str(text or "")
    return bool(t) and any(_words_re(f).search(t) for f in forms or [] if len(f.split()) >= 2)


def match_row(row: dict, who: dict, item: str = "", entries=()) -> tuple:
    """(how, reason) when this loop is about the event, else ("", ""). Keys first: a loop with a
    Person or Thread line matches only by them (how "person-id" or "thread-id"). A loop with no key
    matches only by a full name of two words or more, whole words, in its title or Question line,
    and only when the event resolved to one person id (how "name-fallback")."""
    keys = loop_keys(row, entries)
    if keys["persons"] or keys["threads"]:
        if item and thread_key(item) in keys["threads"]:
            return "thread-id", f"its Thread line is {item}"
        if who.get("id") and who["id"] in keys["persons"]:
            return "person-id", f"its Person line is {who['id']}"
        return "", ""
    if not who.get("id"):
        return "", ""
    for field, label in (("title", "title"), ("question", "Question line")):
        if name_in(row.get(field), who.get("forms")):
            return "name-fallback", f"full name {who.get('name')} in its {label} (no Person line)"
    return "", ""


def external_name(raw) -> str:
    """The name of a `Waits on: external: <name> (reason)` value, else ""."""
    m = re.match(r"(?i)^\s*external\s*[:\-]?\s*(.*)$", str(raw or ""))
    if not m:
        return ""
    return re.sub(r"\s*\(.*$", "", m.group(1)).strip(" .")


def match_external(row: dict, who: dict, item: str = "", entries=()) -> tuple:
    """(how, reason) when a loop waiting on `external: <name>` waits on the event's person: by its
    Person or Thread keys when it has them, else by the external name resolving to the same id."""
    name = external_name(row.get("waits_on"))
    if not name:
        return "", ""
    keys = loop_keys(row, entries)
    if keys["persons"] or keys["threads"]:
        return match_row(row, who, item, entries)
    r = resolve(name, entries)
    if who.get("id") and r["id"] == who["id"]:
        return "name-fallback", f"waits on external: {name}"
    return "", ""


def ref_parts(row: dict) -> tuple:
    ref = str(row.get("ref") or "")
    agent, _, lid = ref.rpartition("/")
    return ref, agent, str(row.get("machine") or ""), lid


def loop_key(machine: str, ref: str) -> str:
    """A loop's key in the ledger tables: "<machine>:<agent>/L-<n>"."""
    return f"{str(machine or '').casefold()}:{ref}"


def match_rows(rows: list, who: dict, item: str = "", entries=(), skip_agent: str = "",
               external: bool = False) -> list:
    """[{"ref", "agent", "machine", "id", "title", "how", "reason", "confirmed"}] for each open row
    the event is about (external: loops waiting on external: <person>, those with a Gate line left
    out: the gate decides). skip_agent: the reporter's own loops are left out (it knows)."""
    out = []
    for r in rows or []:
        if not isinstance(r, dict) or str(r.get("status") or "open") not in ("open", ""):
            continue
        ref, agent, machine, lid = ref_parts(r)
        if not agent or not lid or (skip_agent and agent.casefold() == skip_agent.casefold()):
            continue
        if external and r.get("gate"):
            continue
        how, why = (match_external if external else match_row)(r, who, item, entries)
        if how:
            out.append({"ref": ref, "agent": agent, "machine": machine, "id": lid,
                        "title": one_line(r.get("title"), 120), "how": how, "reason": why,
                        "confirmed": one_line(r.get("confirmed_raw"), 300)})
    return out


# ---- holds ------------------------------------------------------------------------------------

ACTIVE = "needs-recheck"


def hold_active(h: dict, row, now: float) -> bool:
    """Still holds this row: needs-recheck, before its end, and no new Confirmed line since."""
    if not isinstance(h, dict) or h.get("state") != ACTIVE or now >= float(h.get("until") or 0):
        return False
    if not isinstance(row, dict):
        return False
    return one_line(row.get("confirmed_raw"), 300) == (h.get("conf") or "")


def release_of(h: dict, row, now: float, machine_down: bool) -> str:
    """The state an active hold moves to now ("released-confirm", "released-close", "timed-out"),
    or "" (still held, or its Mac cannot be read: never released on what the fleet cannot see,
    except by time)."""
    if not isinstance(h, dict) or h.get("state") != ACTIVE:
        return ""
    if now >= float(h.get("until") or 0):
        return "timed-out"
    if machine_down:
        return ""
    if row is None:
        return "released-close"
    if one_line(row.get("confirmed_raw"), 300) != (h.get("conf") or ""):
        return "released-confirm"
    return ""


# ---- words ------------------------------------------------------------------------------------

def channel_words(ch: str) -> str:
    return _vocab()["words"].get(ch, ch)


def _how(ev: dict) -> str:
    ch = ev.get("channel")
    return "in person" if ch == "in person" else f"by {channel_words(ch)}" if ch == "phone" \
        else f"on {channel_words(ch)}"


def _quote(ev: dict, owner: str) -> str:
    q = ev.get("quote")
    return f" He wrote: \"{q}\"." if q and ev.get("type") == "settled_by_owner" else ""


def settled_text(ev: dict, owner: str, now_words: str, when_words: str, until_words: str,
                 loops: list) -> str:
    """The ONE fleet message to an agent whose loops an event held."""
    about = f" about \"{ev['about']}\"" if ev.get("about") else ""
    ls = "; ".join(f"{m['id']} ({m['title'][:60]}; matched: {m['reason']})" for m in loops)
    return (f"[owner event] It is now {now_words}. {owner} settled something himself with "
            f"{ev['person']} {_how(ev)}, {when_words}{about} (reported by {ev.get('reporter')}, "
            f"event {ev.get('id')}).{_quote(ev, owner)} Your open loops on {owner} that name {ev['person']}: {ls}. "
            f"Each is held out of {owner}'s round and his counts until you recheck it: if his own "
            "contact settled it, close it; if it still needs him, call loop_confirm saying what you "
            f"checked. Unchecked, it comes back on its own at {until_words}. A note is on each loop.")


def note_text(ev: dict, owner: str, when_words: str) -> str:
    about = f" about \"{ev['about']}\"" if ev.get("about") else ""
    return (f"[owner event {ev.get('id')}] {owner} settled something himself with {ev['person']} "
            f"{_how(ev)}, {when_words}{about}, reported by {ev.get('reporter')}.{_quote(ev, owner)} Held "
            f"out of his round until you close this loop or call loop_confirm, at most {HOLD_HOURS} "
            "hours.")[:500]


def received_text(ev: dict, owner: str, now_words: str, when_words: str, loops: list) -> str:
    """The fleet message to an agent whose external loops name the sender (no hold)."""
    about = f" about \"{ev['about']}\"" if ev.get("about") else ""
    ls = "; ".join(f"{m['id']} ({m['title'][:60]})" for m in loops)
    return (f"[owner event] It is now {now_words}. Something arrived from {ev['person']} "
            f"{_how(ev)}, {when_words}{about} (reported by {ev.get('reporter')}, event "
            f"{ev.get('id')}). Your loops that wait on external: {ev['person']}: {ls}. Recheck "
            "them now: close what it settles, and update the rest.")


# ---- gate conditions (gates.py kind "event") ---------------------------------------------------

def parse_condition(on: str) -> dict:
    """{"type", "person", "channel"} from "received from <person> [on <channel>]" or
    "settled_by_owner <person> [on <channel>]". Raises ValueError with the forms."""
    v = " ".join(str(on or "").split()).strip(" .")
    m = re.match(r"(?i)^(received(?:\s+from)?|from|settled(?:[\s_]by[\s_]owner)?(?:\s+with)?)\s+(.+?)"
                 r"(?:\s+(?:on|via|by)\s+([A-Za-z][A-Za-z _\-]*))?$", v)
    if not m:
        raise ValueError("for an event gate, on is \"received from <person> [on <channel>]\" or "
                         "\"settled_by_owner <person> [on <channel>]\"")
    typ = "received" if m.group(1).lower().startswith(("received", "from")) else "settled_by_owner"
    person = one_line(m.group(2), PERSON_MAX)
    ch = ""
    if m.group(3):
        ch = channel_of(m.group(3))
        if not ch:
            raise ValueError(f"channel is one of {', '.join(channels())}")
    if not fold(person):
        raise ValueError("name the person the gate waits on")
    return {"type": typ, "person": person, "channel": ch}


def condition_words(c: dict) -> str:
    on = f" on {channel_words(c['channel'])}" if c.get("channel") else ""
    if c.get("type") == "received":
        return f"something arrives from {c.get('person')}{on} (an agent reports it)"
    return f"he settles it himself with {c.get('person')}{on} (an agent reports it)"


def condition_hit(c: dict, ev: dict, entries=()) -> bool:
    """An event meets a gate's condition: same type, the channel if the gate names one, and the
    same person id (the gate's person and the event's person resolve to the same id)."""
    if not isinstance(c, dict) or c.get("type") != ev.get("type"):
        return False
    if c.get("channel") and c["channel"] != ev.get("channel"):
        return False
    pid = ev.get("person_id") or resolve(ev.get("person"), entries)["id"]
    return bool(pid) and resolve(c.get("person"), entries)["id"] == pid


def public(ev: dict, words_of=None) -> dict:
    out = {k: ev.get(k) for k in ("id", "type", "person", "channel", "item", "about", "reporter")
           if ev.get(k)}
    if words_of:
        out["when"] = words_of(ev.get("when"))
        out["reported"] = words_of(ev.get("at"))
    for k in ("matched", "held", "told", "noted", "gates_opened", "duplicates", "quote_dropped"):
        if ev.get(k):
            out[k] = ev[k]
    return out


def utc_iso(t: float) -> str:
    return datetime.fromtimestamp(float(t), timezone.utc).isoformat(timespec="seconds")
