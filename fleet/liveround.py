"""Live Lightning round (L-240, 2026-12-09): the agents prepare their own openings, the fleet MCP side.

The owner, Dec 9, 2026, after the canned round (the app read each loop's stored Question: line itself,
To
"Yes, please."

So when he turns Lightning round on, the voice bridge (voice/bridge/app/liveround.py) asks every
agent with loops the round would offer, and every agent that owns items of his lists (OKRbot's
to-dos, any agent's Kind: to-do loop, any list kind an extension adds), all at once, to prepare.
So: `fleet.py round-prepare` sends
each one PREPARE (below) through the same path the round's refresh used (fleet.py _loops_tell: the
agent's inbox plus the safe automatic wake). The agent rechecks its loops, closes what is settled,
and calls round_ready(opening=..., loop=...) with one opening in its own words, or
round_ready(nothing=true). The bridge keeps it; the page brings him only to agents that are ready
and presents the opening as the agent's own reply, in its voice. His answer goes to the agent as an
ordinary message with an app note quoting the opening.

The message itself carries the whole instruction, so it works for an agent whose CLAUDE.md has no
rule about it yet (the Open loops block has one line on it, fleet/loops.py, rolled out only by
standard-rules). Registered by fleet.py build_mcp(), like livehandoff.py.
"""

from __future__ import annotations

import json
import re
from datetime import date
from typing import Callable

# The bridge's wait for an opening (voice/bridge/app/liveround.py READY_S): said to the agent in
# whole words, so it knows how quick to be.
WITHIN = "within a minute"
MAX_LOOPS_LISTED = 12
MAX_TITLE = 90
# A runaway guard only (the voice bridge's livehandoff.py MAX_OPENING): longer is refused, never cut.
# Until Dec 10, 2026 the opening was cut to 320 characters with "..." (long openings lost their ends;
MAX_OPENING = 20000

PREPARE = (
    "[lightning round: prepare] {user} just started Lightning round, live by voice. {what}{where}{counts} Do this now, "
    "{within}: 1. Recheck your records for each one (notes, memory, the ask ledger, recent messages). Close a "
    "loop that is done, answered, delegated or no longer waits on him, or fix its Waits on; edit only your own "
    "OPEN_LOOPS.md.{item_rule} 2. Pick the single most important "
    "thing you still need from him{fit}. 3. Call the fleet tool round_ready(opening=..., loop=...) with your "
    "opening for it: one or two short spoken sentences in your own words that he can answer cold with no "
    "other context. Do not introduce yourself or say your name: the app says your name right before your "
    "opening, so he would hear it twice (for example: \"Should I pay for "
    "the via fill, or re-lay the mic area?\"); loop is that loop's, ask's or item's id, such as L-3 or A-12. "
    "{nothing_rule} 4. Then your whole reply is two lines: [quiet] alone on the "
    "first line and Opening ready. (or: Nothing for him.) on the second, and stop; do not repeat the opening or ask him anything "
    "in that reply (the app presents your opening itself), and add nothing after Opening ready. (if a "
    "message of his own reaches you during this turn, answer it instead as an ordinary reply with its "
    "kind marker, and leave out [quiet] and Opening ready.). Do not message him or anyone, do not use "
    "ask_owner or hand_ready, and start no other work. When he reaches you, the app speaks your opening to "
    "him in your voice and shows it in your chat. His answer then comes to you as an ordinary message with "
    "an app note that quotes your opening; he moves on to the next agent as he sends it. Keep your reply "
    "short (it waits in your chat), then in that same turn call round_ready again with your next opening "
    "(anything more you need from him on this, or your most important other loop that still needs him), "
    "or round_ready(nothing=true) once none of your loops still counts; he gets it on a later pass."
)
# "Nothing" must be honest (the owner, Dec 10, 2026, about 12:20 PM, the bolt said 3, all three loops of
# Every loop named counts on his number until its agent settles it; round_ready(nothing)
# is refused (code unsettled) while one still counts, naming the loops left and the ways to settle them.
COUNTS = (" Every loop named here counts on his Lightning round number, and he can be brought to you for "
          "it, until you settle it.")
NOTHING_RULE = (
    "The loops you do not bring now stay counted and come on later passes. round_ready(nothing=true) is only "
    "for when none of your loops still counts: each one closed (done, answered, delegated, or it no longer "
    "waits on him), put off with loop_defer to a real date and a reason, given Status: someday only if he "
    "said so, or given Waits on someone else; the fleet refuses nothing while one still counts and names "
    "it. If he just told you he will do it later (today, tomorrow), call loop_defer with that time: that "
    "takes it out of his number honestly."
)
OLD_NOTE = (" A loop marked old has waited on him {days} days or more: lead with it unless something newer is "
            "more urgent; old things get wrapped up.")
REFUSED = (
    "Not kept: these loops of yours still count on {user}'s Lightning round number: {left}. You cannot hold "
    "a loop on him and also say nothing. For each one: give your opening for it now (round_ready(opening=..., "
    "loop=...); the others come on later passes), or settle it: close it if it is done, answered, delegated "
    "or no longer waits on him; put it off with loop_defer to a real date and a reason (if he just said "
    "later, use that time); give it Status: someday only if he said so; or fix its Waits on. Then call "
    "round_ready(nothing=true) again."
)
# Dec 9, 2026, 9:05 PM (the owner, in a round that had run dry with nine loops open on four agents)
# until then the last
# sentence said "you may call round_ready again", and no agent did, so after one pass nobody was
# ready. His answer's app note (web liveround.js NEXT_ASK) asks for the next opening too.


def _one(s, n: int) -> str:
    s = re.sub(r"\s+", " ", re.sub(r"[\x00-\x1f\x7f]", " ", str(s or ""))).strip()
    return s if len(s) <= n else s[: n - 3].rstrip() + "..."


def _opening(s) -> str:
    """The opening as given: line breaks kept (a draft in a copy block), never cut."""
    s = str(s or "").replace("\r\n", "\n").replace("\r", "\n")
    s = re.sub(r"[\x00-\x08\x0b-\x1f\x7f]", " ", s)
    return re.sub(r"\n{3,}", "\n\n", re.sub(r"[ \t]+\n", "\n", s)).strip()


OLD_DAYS = 30  # fleet/loopfeed.py OLD_DAYS: a loop open this long is marked old (Dec 10)
_MON = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")


def _since(v) -> tuple:
    """(days open, "Nov 2") from a loop's Since date (YYYY-MM-DD) as of today, or (None, "")."""
    m = re.match(r"^\s*(\d{4})-(\d{2})-(\d{2})", str(v or ""))
    if not m:
        return None, ""
    try:
        d = date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    except ValueError:
        return None, ""
    return max(0, (date.today() - d).days), f"{_MON[d.month - 1]} {d.day}"


def is_old(lp) -> bool:
    days, _ = _since((lp or {}).get("since")) if isinstance(lp, dict) else (None, "")
    return days is not None and days >= OLD_DAYS


def loops_text(loops: list) -> str:
    """'L-3 (Quarterly tax payments); L-7 (Mic area dowels)': the ids and titles, capped. A loop open
    OLD_DAYS or more says so ("old, open since Nov 2") and is named first (Dec 10: old things get
    wrapped up), the round's order kept otherwise."""
    loops = [lp for lp in (loops or []) if isinstance(lp, dict)]
    loops = [lp for lp in loops if is_old(lp)] + [lp for lp in loops if not is_old(lp)]
    parts = []
    for lp in loops[:MAX_LOOPS_LISTED]:
        lid = _one(lp.get("id"), 20)
        if not lid:
            continue
        title = _one(lp.get("title"), MAX_TITLE)
        if is_old(lp):
            title = f"{title}; old, open since {_since(lp.get('since'))[1]}" if title \
                else f"old, open since {_since(lp.get('since'))[1]}"
        parts.append(f"{lid} ({title})" if title else lid)
    more = len(loops or []) - MAX_LOOPS_LISTED
    if more > 0:
        parts.append(f"and {more} more")
    return "; ".join(parts) or "(your loops that wait on him)"


# His list items (the bridge's stop "items"): the app never reads them in the round; their agent
# presents the one it judges most important, in its own words. An extension may give its own words
# (text keys liveround.item_rule and liveround.items_intro).
ITEM_RULE = (
    " The app never reads these items to him itself: if one of them is the most important thing, your "
    "opening presents it in your own words with what he needs to decide. Nothing is done for him "
    "unless his answer is a clear yes to that exact step; when it is not clear, ask him."
)
ITEMS_INTRO = "These items of his to-do list are yours to bring him: {items}."


def _ext_text(key: str, default: str) -> str:
    """extensions.text(key, default), never raising."""
    try:
        import extensions
        return extensions.text(key, default)
    except Exception:  # noqa: BLE001  an extension never stops the round
        return default


def _list_kinds() -> tuple:
    """The list kinds an item may have: ("to-do", ...each extension's kind)."""
    try:
        import loops
        return loops.list_kind_names()
    except Exception:  # noqa: BLE001
        return ("to-do",)


def items_text(items: list) -> str:
    """'to-do clara-reply (Reply to Clara); to-do b-7 (Book the dentist)': kind, id, title, capped
    (a kind no list has reads as to-do)."""
    kinds = _list_kinds()
    parts = []
    for it in (items or [])[:MAX_LOOPS_LISTED]:
        if not isinstance(it, dict):
            continue
        iid = _one(it.get("id"), 60)
        if not iid:
            continue
        k = str(it.get("kind") or "").lower()
        kind = k if k in kinds else "to-do"
        title = _one(it.get("title"), MAX_TITLE)
        parts.append(f"{kind} {iid} ({title})" if title else f"{kind} {iid}")
    more = len(items or []) - MAX_LOOPS_LISTED
    if more > 0:
        parts.append(f"and {more} more")
    return "; ".join(parts)


# His open asks and hard blocks (the bridge's stop "asks"; Dec 9, 2026, late evening). Since 9:45 PM
# the round never says an ask's or a hard block's headline itself (nothing pre-written is read to him),
# so the agent with one is asked to prepare, first, and they are named here by id and short title. His
# answer in the agent's chat is recorded against the ask by the fleet itself (asks.py close_by_prompt,
# by "prompt") and his message clears a hard block (blocked_on_owner); owner_answered is the
# operator's tool only, so the agent is never told to call it.
ASK_RULE = (
    " A hard block comes first: if one is still open, your opening is about it. His answer comes to your "
    "chat, and the fleet records it against that ask itself (his message also clears a hard block): call "
    "unblocked() only if you can work again, blocked_on_owner again if you are still fully stopped, and "
    "ask_owner with a reason only if his answer leaves it open."
)


def asks_text(asks: list) -> str:
    """'hard block A-7 (Join the board to Wi-Fi); ask A-12 (The Zierick email); your last reply (...)'."""
    parts = []
    for a in (asks or [])[:MAX_LOOPS_LISTED]:
        if not isinstance(a, dict):
            continue
        kind = str(a.get("kind") or "").lower()
        title = _one(a.get("title"), MAX_TITLE)
        if kind == "waiting":
            parts.append(f"your last reply, which the fleet reads as waiting on him ({title})" if title
                         else "your last reply, which the fleet reads as waiting on him")
            continue
        aid = _one(a.get("id"), 20)
        if not aid:
            continue
        label = "hard block" if kind == "block" else "ask"
        parts.append(f"{label} {aid} ({title})" if title else f"{label} {aid}")
    return "; ".join(parts)


# Where he is now (the owner, Dec 10, 2026, about 10:35 AM, by voice in a Lightning round)
# The voice bridge words it (voice/bridge/app/herenow.py
# where: a coarse label, driving, at the shop, at home, at a saved place, out or unknown, and what he
# can and cannot do there; never a place name or coordinate) and sends it with each target as "where":
# {place, line}. Without it (an older bridge) the message is as before. FIT goes into step 2 unless the
# place is unknown (then nothing is ruled out).
MAX_WHERE = 600  # was 300; the Macs sentence (Dec 10, macplaces.py) rides on the same line
WHERE_PLACES = ("driving", "shop", "home", "place", "out", "unknown", "errands")  # errands: a run is on (L-254)
FIT = (" that he can settle where he is now. Never ask for anything that needs him somewhere else: if "
       "that is all you need from him, call round_ready(nothing=true) and keep the loop open with a "
       "bulleted Context line (such as `- Context: shop`), so the round brings it back when he is there")


def where_of(w) -> tuple:
    """(line, place) from the bridge's "where" ({place, line}); ("", "") when absent or malformed."""
    if not isinstance(w, dict):
        return "", ""
    line = _one(w.get("line"), MAX_WHERE)
    place = str(w.get("place") or "").strip().lower()
    if not line.startswith("Where he is now:") or place not in WHERE_PLACES:
        return "", ""
    return line, place


# The to-do purge (L-252, Dec 10, 2026; agreed with his to-do agent): the round for one agent (the
# selected round over one agent) brings ALL that agent's to-do loops, not only the quick ones; the
# bridge names them (purge true), and the agent goes through them with him one at a time.
PURGE = (" This is the round for you alone, and it is his to-do purge: the loops named include ALL your "
         "Kind: to-do loops (the bridge marks them). Go through them with him one at a time, most important "
         "first: each opening names one to-do in a few words and asks whether to do it (and when), date it, "
         "park it or delete it. Act on his answer before your next opening: do (keep it open with a Next "
         "line; Shape: quick if it takes two minutes or less), date (loop_defer to that date), park (Status: "
         "someday) or delete (close it with his words in the note). Then call round_ready with the next one.")


def prepare_text(user: str, name: str, loops: list, items: list | None = None,
                 asks: list | None = None, where: dict | None = None, purge: bool = False) -> str:
    """The prepare message to one agent (an instruction to the agent, never shown to him). items: his
    list items the agent owns (Dec 9, 7:55 PM), named next to its loops. asks: its
    open asks and hard blocks and a last reply waiting on him (Dec 9, late evening), named first.
    where: {place, line} from the voice bridge, where he is now (Dec 10). purge: the round for this
    agent alone brings all its to-do loops (PURGE, L-252)."""
    if purge:
        return _prepare_text(user, name, loops, items, asks, where).replace(
            " Do this now, ", PURGE + " Do this now, ", 1)
    return _prepare_text(user, name, loops, items, asks, where)


def _prepare_text(user: str, name: str, loops: list, items: list | None = None,
                  asks: list | None = None, where: dict | None = None) -> str:
    wl, wp = where_of(where)
    who = _one(name, 40) or "Your name"
    it = items_text(items or [])
    ak = asks_text(asks or [])
    lp = loops_text(loops) if (loops or not (it or ak)) else ""
    what = " ".join(x for x in (
        f"These wait on him now: {ak}." if ak else "",
        f"These open loops of yours wait on him: {lp}." if lp else "",
        _ext_text("liveround.items_intro", ITEMS_INTRO).replace("{items}", it) if it else "") if x)
    rule = (_ext_text("liveround.item_rule", ITEM_RULE).format(name=who) if it else "") + (ASK_RULE if ak else "")
    named = [x for x in (loops or []) if isinstance(x, dict) and x.get("id")]
    counts = (COUNTS + (OLD_NOTE.format(days=OLD_DAYS) if any(is_old(x) for x in named) else "")) if named else ""
    return PREPARE.format(user=_one(user, 40) or "the owner", what=what, within=WITHIN, name=who,
                          item_rule=rule, where=(" " + wl) if wl else "",
                          fit=FIT if wl and wp != "unknown" else "", counts=counts,
                          nothing_rule=NOTHING_RULE if named else
                          "If nothing needs him now, call round_ready(nothing=true) instead.")


# Poke agents (the owner, Dec 17, 2026)
# Sent by fleet.py poke (the voice bridge's
# poke.py). Self-explanatory, so it works on an agent whose CLAUDE.md has not had the rule yet. No round
# starts and he is moved nowhere: an agent that asks simply joins his line as any ask does.
POKE_MARK = "[poke: what do you need]"
POKE = (
    POKE_MARK + "\n{user} just pressed Poke agents in the app: he wants to be brought to every agent that needs "
    "him now. Do this at once: 1. Recheck your open loops (OPEN_LOOPS.md) and your unfinished work. 2. If "
    "anything needs him right now, ask it yourself through the fleet tool ask_owner (or blocked_on_owner if "
    "your work is fully stopped until he acts), as one short question he can answer cold by voice with no "
    "other context. Never restate an ask that is already open: it is already in his line. 3. If nothing "
    "needs him, your whole reply is two lines, [quiet] alone on the first and Nothing needed. on the second, "
    "and stop. Do not message him or anyone else about this poke and start no new work for it; then carry "
    "on with what you were doing."
)


def poke_text(user: str) -> str:
    """The poke message to one agent (an instruction to the agent, never shown to him)."""
    return POKE.format(user=_one(user, 40) or "The owner")


def _j(o) -> str:
    return json.dumps(o, separators=(",", ":"))


def still_text(left: list) -> str:
    """'L-3 (Board finish); L-7 (Mic area dowels)': the loops the bridge says still count."""
    parts = []
    for lp in (left or [])[:MAX_LOOPS_LISTED]:
        if isinstance(lp, dict) and lp.get("id"):
            t = _one(lp.get("title"), MAX_TITLE)
            parts.append(f"{_one(lp.get('id'), 20)} ({t})" if t else _one(lp.get("id"), 20))
    return "; ".join(parts) or "(your loops that wait on him)"


def register(mcp, http, caller: Callable[[str], dict], user: Callable[[], str] = None,
             still: Callable[[dict], list | None] = None):
    """http(method, path, body, timeout): the bridge call (fleet.py _ble). caller(sender): the fleet's
    record of who is calling (_calling_sender). still(me): the caller's own loops that still count on
    the owner's number, read from its own OPEN_LOOPS.md now ([{id, context?}], fleet.py _round_still),
    or None when the fleet cannot tell; sent with nothing=true so the bridge refuses a "nothing" that
    leaves a counted loop behind (Dec 10)."""

    def roster() -> list:
        rows = http("GET", "/api/sessions", None, 45)
        return rows if isinstance(rows, list) else []

    def who(sender: str) -> tuple:
        me = caller(sender) or {}
        sid = me.get("session_id") or ""
        rows = roster()
        if sid:
            hit = [r for r in rows if r.get("session_id") == sid]
            r = hit[0] if hit else {}
            return {"session_id": sid, "name": r.get("name") or me.get("name") or me.get("title") or "",
                    "machine": r.get("machine") or me.get("machine") or "",
                    "voice": r.get("voice") or "", "speed": r.get("speed")}, None
        label = str(sender or "").strip()
        if not label:
            return None, {"ok": False, "code": "bad_args",
                          "message": "The fleet could not tell which session you are: pass sender (your session id or name)."}
        low = label.casefold()
        hit = [r for r in rows if r.get("session_id") == label or str(r.get("name") or "").casefold() == low]
        if len(hit) != 1:
            return None, {"ok": False, "code": "unknown_sender",
                          "message": "The fleet could not tell which session you are: pass sender (your session id)."}
        r = hit[0]
        return {"session_id": r.get("session_id"), "name": r.get("name") or "", "machine": r.get("machine") or "",
                "voice": r.get("voice") or "", "speed": r.get("speed")}, None

    @mcp.tool()
    def round_ready(opening: str = "", loop: str = "", nothing: bool = False, sender: str = "",
                    new_because: str = "") -> str:
        """Lightning round: give the opening you were asked to prepare (a fleet message starting
        "[lightning round: prepare]"). opening: one or two short spoken sentences in your own words,
        with no introduction and without your name (the app says your name first; the owner, Dec 10, 2026:
        that he can answer cold, exactly as he should hear
        it: the app speaks it in your voice and shows it in your chat when the round reaches you, whole
        (a draft you propose may follow in a ```copy block; nothing is cut).
        loop: the id of the loop (L-3), ask or hard block (A-12) or list item it is about.
        nothing=true: none of your loops still counts on his number (you are left out of this round).
        Never ask again what he already answered, or what your last reply already told him: such an opening
        is refused (code repeat_answered quotes his answer and when; repeat_reply names your reply; repeat_last:
        your last answered opening said again). Use his
        answer, or ask only what is new, in new words. new_because: only after two such refusals of one
        prepare, one sentence saying what is new since his answer (said in front of your opening if short).
        It is refused while a loop the round named still counts (open, waiting on him, not deferred,
        not someday, not blocked by someone else, fitting where he is): the answer names those loops.
        Settle each (close it, loop_defer it to a real date with a reason, Status: someday only if he
        said so, or fix Waits on) or bring one as your opening; if he just said he will do it later,
        loop_defer it to that time. Then your whole reply is [quiet] alone on its line and Opening ready. under it
        (never the opening again: a question in that reply would be read as a second, separate
        question for him), and stop: his answer comes later as an ordinary message with an app note,
        which asks for your next opening: after a short reply, call it again in that same turn (or
        nothing=true once none of your loops still counts); he gets it on a later pass."""
        me, err = who(sender)
        if err:
            return _j(err)
        text = _opening(opening)
        if not nothing and not text:
            return _j({"ok": False, "code": "bad_args",
                       "message": "Give opening (one or two short spoken sentences), or nothing=true."})
        if not nothing and len(text) > MAX_OPENING:
            return _j({"ok": False, "code": "too_long",
                       "message": f"Your opening is longer than {MAX_OPENING} characters. Nothing was kept: give a "
                                  "shorter one (the long text can go in your chat, and the opening can point to it)."})
        body = {"caller": {k: me.get(k) for k in ("session_id", "name", "machine")},
                "opening": "" if nothing else text, "loop": _one(loop, 60),
                "nothing": bool(nothing), "voice": me.get("voice") or "", "speed": me.get("speed"),
                **({"new_because": _one(new_because, 400)} if str(new_because or "").strip() and not nothing else {})}
        if nothing and still is not None:
            try:
                left = still(caller(sender) or {})
            except Exception:  # noqa: BLE001  the fleet cannot tell: the bridge decides as before
                left = None
            if isinstance(left, list):
                body["still"] = [{k: str(x.get(k))[:60] for k in ("id", "context", "context_raw") if x.get(k)}
                                 for x in left if isinstance(x, dict) and x.get("id")][:60]
        out = http("POST", "/api/round/ready", body, 30)
        if not isinstance(out, dict):
            return _j({"ok": False, "code": "bad_answer", "message": "The voice bridge gave no answer."})
        if out.get("code") in ("http_404", "http_405"):
            return _j({"ok": False, "code": "bridge_needs_update",
                       "message": "The voice bridge does not know the live Lightning round yet. Your reply is "
                                  "[quiet] alone on its line and Opening not kept. under it, and stop."})
        if out.get("code") == "unsettled" or (isinstance(out.get("detail"), dict)
                                              and out["detail"].get("code") == "unsettled"):
            d = out if out.get("code") == "unsettled" else out["detail"]
            left = d.get("left") if isinstance(d.get("left"), list) else []
            return _j({"ok": False, "code": "unsettled", "left": [x.get("id") for x in left if isinstance(x, dict)],
                       "message": REFUSED.format(user=_one(user() if user else "", 40) or "the owner",
                                                 left=still_text(left))})
        if out.get("ok") is not True:
            # The re-ask gates (bridge roundgates.py, Dec 12) carry his earlier answer and when.
            extra = {k: out[k] for k in ("answer", "similar") if k in out}
            return _j({"ok": False, "code": out.get("code") or "refused",
                       "message": out.get("detail") or out.get("message") or "Not kept.", **extra})
        if nothing:
            return _j({"ok": True, "nothing": True,
                       "say": "Noted: you are left out of this round. Your whole reply is [quiet] alone on its "
                              "line and Nothing for him. under it, nothing after it, then stop. If a message of "
                              "his own reached you in this turn, answer it instead as an ordinary reply with "
                              "its kind marker."})
        return _j({"ok": True, "ready": True,
                   **({"warning": out["warning"]} if out.get("warning") else {}),
                   "say": "Kept: nothing is spoken yet. Your whole reply is [quiet] alone on its line and "
                          "Opening ready. under it (not the opening again, nothing after it), then stop and "
                          "wait for his answer. If a message of his own reached you in this turn, answer it "
                          "instead as an ordinary reply with its kind marker, without [quiet] and Opening ready."})

    return mcp
