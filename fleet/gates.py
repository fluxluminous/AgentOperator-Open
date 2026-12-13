"""gates: named "not until <something happens>" records, held by the fleet clock (Dec 8, 2026).

Why (the owner, 2026-12-08, on the proposal [the owner's words, omitted]
): "Yeah, that sounds awesome." Code,
not an agent, decides when a gated item comes back: an agent hands the fleet a gate and the loops
or asks that wait on it, and the fleet releases them when the gate opens.

Kinds:
  signal  released by code with no agent, from what the fleet already observes: he arrives at or
          leaves a saved place (the voice bridge's place events), a named fleet session comes
          online, a Mac comes online. Spec ("on"): "arrive shop", "leave home", "session ZestFX",
          "session ZestFX@bluemac", "mac bluemac".
  owner   only he knows ("the boards arrived"): any agent he tells calls gate_open with his words,
          which the fleet checks (grade confirmed, recent). Not owner-only: an agent may open it
          with hard, checkable evidence instead (an email receipt, a payment record), written into
          the record. Spec: optional words saying what he will report.
  loop    another agent's loop closes. Spec: "<agent>/L-n" or "<agent>@<machine>/L-n".
  event   an owner event an agent reports (ownerevents.py, Dec 12, 2026): opened by code the moment
          a matching event is reported (or at creation, when one was reported in the last 7 days).
          Spec: "received from <person> [on <channel>]" or "settled_by_owner <person> [on
          <channel>]"; the person is matched by id, as loops are. The check-back stays the fallback.
Every gate has a check-back time (required; three days at 9:00 AM by default): if it is still
closed then, the fleet wakes the agent that made it, once, to ask him one quick question, and sets
the next check-back one period later (never sooner than a day): one check-back per period.

Names are fleet-wide (one gate per name among the closed ones): he should be able to say "the
boards arrived" to any agent and reach the one gate, whoever made it. A second agent that creates
a closed gate's name joins it instead of making a twin. Matching (match()): exact after folding
case, spacing and punctuation; else the same content words (light stemming: "boards have
arrived" = "boards arrived" = "the board arrives"); else one gate whose words all appear in what
was said (two words at least). More than one candidate, or a gate that shares only some words
with what was said: none is chosen and the candidates are returned, so the agent asks him which.

Store (the operator's Mac, next to the ask ledger): ~/.agentoperator/fleet/gates.json
  {"v": 1, "next": n, "gates": {"G-n": gate}}; gate: {"id", "name", "key" (folded), "words"
  (stemmed), "kind", "on" (the spec as given), "release" (parsed spec), "owner_only", "context",
  "check_back" (epoch), "check_back_local", "period_s", "created", "created_by" {"name",
  "machine", "session"}, "joined" [{"name", "machine", "at"}], "state": closed|opened|cancelled,
  "opened" {"at", "how": signal|owner_words|evidence|loop, "words"?, "grade"?, "evidence"?,
  "who"?}, "cancelled" {"at", "who", "reason"}, "checkbacks" [{"at", "n"}], "asks" [A-n],
  "last_check" {kind: epoch}, "note" (why a signal could not be read, once)}
Pure: no I/O; fleet.py does the store, the signals and the messages.
"""

from __future__ import annotations

import re

KINDS = ("signal", "owner", "loop", "event")
STATES = ("closed", "opened", "cancelled")
NAME_MAX = 80
MIN_PERIOD_S = 86400.0        # check-backs never come more often than once a day
DEFAULT_CHECK_BACK = "in 3 days"  # read by whenparse, then moved to the day start (9:00 AM)
EVIDENCE_MIN = 12
_STOP = frozenset("the a an my our his her its their this that these those have has had is are "
                  "was were been be being after when until once till gate for of to from at in on "
                  "and or by with all".split())


def fold(name: str) -> str:
    """Case, spacing and punctuation folded: the exact-match key."""
    return " ".join(re.findall(r"[a-z0-9]+", str(name or "").casefold()))


def _stem(w: str) -> str:
    for suf in ("ing", "ed", "es", "s", "e"):
        if w.endswith(suf) and len(w) - len(suf) >= 3:
            return w[:-len(suf)]
    return w


def words(name: str) -> list:
    """The content words, stemmed and sorted ("the boards have arrived" -> ["arriv", "board"])."""
    return sorted({_stem(w) for w in fold(name).split() if w not in _STOP})


def clean_name(name: str) -> str:
    v = " ".join(str(name or "").split()).strip("\"'“”‘’ .")
    return v[:NAME_MAX]


def match(gates: list, said: str, states=("closed",)) -> dict:
    """{"gate": one gate} or {"candidates": [gates]} (several: ask him which) or {} (none).
    gates: records; only those in states are considered."""
    pool = [g for g in gates or [] if isinstance(g, dict) and g.get("state") in states]
    key = fold(said)
    if not key:
        return {}
    hit = [g for g in pool if g.get("key") == key]
    if len(hit) == 1:
        return {"gate": hit[0]}
    if len(hit) > 1:
        return {"candidates": hit}
    sw = set(words(said))
    if not sw:
        return {}
    same = [g for g in pool if set(g.get("words") or words(g.get("name"))) == sw]
    if len(same) == 1:
        return {"gate": same[0]}
    if len(same) > 1:
        return {"candidates": same}
    within = [g for g in pool if len(set(g.get("words") or [])) >= 2
              and set(g.get("words") or []) <= sw]
    if len(within) == 1:
        return {"gate": within[0]}
    if len(within) > 1:
        return {"candidates": within}
    near = [g for g in pool if sw & set(g.get("words") or [])]
    if near:  # only some words in common: never chosen, offered so he can say which
        return {"candidates": near, "partial": True}
    return {}


def same(gates: list, name: str, states=("closed",)) -> list:
    """The gates that ARE this name (exact after folding, or the same content words): what a
    new gate joins instead of doubling. Never the looser rules of match()."""
    key, ws = fold(name), words(name)
    return [g for g in gates or [] if isinstance(g, dict) and g.get("state") in states
            and (g.get("key") == key or (ws and (g.get("words") or words(g.get("name"))) == ws))]


def parse_on(kind: str, on: str) -> dict:
    """The release spec for kind from its words. Raises ValueError with a plain reason."""
    k = str(kind or "").strip().lower()
    v = " ".join(str(on or "").split())
    if k not in KINDS:
        raise ValueError(f"kind is one of {', '.join(KINDS)}")
    if k == "owner":
        return {"what": v[:200]}
    if k == "event":
        import ownerevents
        return {"event": ownerevents.parse_condition(v)}
    if k == "loop":
        m = re.match(r"^([A-Za-z0-9_.\- ]+?)(?:@([A-Za-z0-9_.\-]+))?\s*/\s*L\s*-?\s*(\d+)$", v)
        if not m:
            raise ValueError("for a loop gate, on is <agent>/L-<n> (or <agent>@<machine>/L-<n>), "
                             "the loop whose close opens it")
        return {"agent": m.group(1).strip(), "machine": m.group(2) or "", "loop": f"L-{int(m.group(3))}"}
    m = re.match(r"(?i)^(arrive|arrives|arrival|enter|at|leave|leaves|exit)\s+(?:at\s+|from\s+)?(.+)$", v)
    if m:
        ev = "leave" if m.group(1).lower() in ("leave", "leaves", "exit") else "arrive"
        return {"signal": "place", "event": ev, "place": m.group(2).strip().lower()[:40]}
    m = re.match(r"(?i)^session\s+([A-Za-z0-9_.\- ]+?)(?:@([A-Za-z0-9_.\-]+))?$", v)
    if m:
        return {"signal": "session", "session": m.group(1).strip(), "machine": m.group(2) or ""}
    m = re.match(r"(?i)^(?:mac|machine)\s+([A-Za-z0-9_.\-]+)$", v)
    if m:
        return {"signal": "mac", "machine": m.group(1)}
    raise ValueError("for a signal gate, on is one of: arrive <place>, leave <place>, session "
                     "<name> (or <name>@<mac>), mac <name>. Anything else the fleet cannot see "
                     "(an email, a payment) is an owner gate, opened by an agent with evidence.")


def on_words(g: dict) -> str:
    """What opens it, in plain words."""
    r = g.get("release") or {}
    k = g.get("kind")
    if k == "loop":
        return f"{r.get('agent')}{'@' + r['machine'] if r.get('machine') else ''}/{r.get('loop')} closes"
    if k == "event":
        import ownerevents
        return ownerevents.condition_words(r.get("event") or {})
    if k == "owner":
        return ("he says so" + (f" ({r['what']})" if r.get("what") else "")
                + ("" if g.get("owner_only") else ", or an agent shows hard evidence"))
    if r.get("signal") == "place":
        return f"he {'arrives at' if r.get('event') == 'arrive' else 'leaves'} {r.get('place')}"
    if r.get("signal") == "session":
        return f"session {r.get('session')}{'@' + r['machine'] if r.get('machine') else ''} comes online"
    if r.get("signal") == "mac":
        return f"Mac {r.get('machine')} comes online"
    return "?"


def new_gate(gid: str, name: str, kind: str, on: str, release: dict, check_back: float,
             check_back_local: str, now: float, created_by: dict, owner_only: bool = None,
             context: str = "") -> dict:
    nm = clean_name(name)
    oo = (kind == "owner") if owner_only is None else bool(owner_only)
    return {"id": gid, "name": nm, "key": fold(nm), "words": words(nm), "kind": kind,
            "on": " ".join(str(on or "").split())[:200], "release": release, "owner_only": oo,
            "context": str(context or "")[:40], "check_back": float(check_back),
            "check_back_local": check_back_local,
            "period_s": max(MIN_PERIOD_S, float(check_back) - float(now)), "created": float(now),
            "created_by": dict(created_by or {}), "joined": [], "state": "closed", "opened": None,
            "cancelled": None, "checkbacks": [], "asks": [], "last_check": {}}


def next_id(doc: dict) -> str:
    n = 1
    try:
        n = max(1, int(doc.get("next") or 1))
    except (TypeError, ValueError):
        pass
    while f"G-{n}" in (doc.get("gates") or {}):
        n += 1
    doc["next"] = n + 1
    return f"G-{n}"


def next_check_back(g: dict, fired_at: float) -> float:
    """One period after this check-back fired, never sooner than a day."""
    return float(fired_at) + max(MIN_PERIOD_S, float(g.get("period_s") or MIN_PERIOD_S))


def is_creator(g: dict, name: str) -> bool:
    return str((g.get("created_by") or {}).get("name") or "").casefold() == str(name or "").casefold()


def agents_of(g: dict) -> list:
    """(name, machine) of the creator and every agent that joined, once each."""
    out, seen = [], set()
    for who in [g.get("created_by") or {}] + list(g.get("joined") or []):
        k = (str(who.get("name") or "").casefold(), str(who.get("machine") or "").casefold())
        if k[0] and k not in seen:
            seen.add(k)
            out.append((who.get("name"), who.get("machine") or ""))
    return out


def public(g: dict, words_of=None) -> dict:
    """The gate as the tools show it. words_of(epoch) -> readback words."""
    out = {"id": g.get("id"), "name": g.get("name"), "kind": g.get("kind"), "opens_when": on_words(g),
           "state": g.get("state"), "created_by": (g.get("created_by") or {}).get("name"),
           "owner_only": bool(g.get("owner_only"))}
    if g.get("joined"):
        out["joined"] = [j.get("name") for j in g["joined"]]
    if g.get("context"):
        out["context"] = g["context"]
    if g.get("state") == "closed" and g.get("check_back"):
        out["check_back"] = words_of(g["check_back"]) if words_of else g.get("check_back_local")
    if g.get("opened"):
        o = g["opened"]
        out["opened"] = {k: o[k] for k in ("how", "words", "evidence", "who") if o.get(k)}
        if words_of and o.get("at"):
            out["opened"]["at"] = words_of(o["at"])
    if g.get("asks"):
        out["asks"] = list(g["asks"])
    if g.get("note"):
        out["note"] = g["note"]
    return out


# ---- texts to agents (fleet messages; nothing here is spoken or shown to the owner) -----------------

def opened_text(g: dict, now_words: str, how_words: str, loops: list, asks: list, owner: str) -> str:
    """To each agent with something waiting on the gate (and its creator): the real time, the
    gate, who or what opened it, and what came back."""
    parts = [f"[clock] It is now {now_words}. The gate '{g.get('name')}' ({g.get('id')}) opened: "
             f"{how_words}."]
    if loops:
        ls = ", ".join(f"{lp.get('id')} ({str(lp.get('title') or '')[:60]})" for lp in loops)
        parts.append(f"Your loops that waited on it are back in {owner}'s round now if they wait "
                     f"on him, and back on your list: {ls}. Take the `Gate:` line off each when you "
                     "pick it up.")
    if asks:
        parts.append(f"Your asks that waited on it are open again: {', '.join(asks)}. If one still "
                     f"matters, ask {owner} again (ask_owner).")
    if not loops and not asks:
        parts.append("Nothing of yours waited on it; it is closed for good now.")
    return " ".join(parts)


def checkback_text(g: dict, now_words: str, next_words: str, owner: str, loops: list) -> str:
    """To the gate's creator at its check-back time, while it is still closed."""
    ctx = g.get("context") or "voice"
    ls = (f" Waiting on it: {', '.join(str(lp.get('ref') or lp.get('id')) for lp in loops)}."
          if loops else "")
    return (f"[clock] It is now {now_words}. Your gate '{g.get('name')}' ({g.get('id')}) is still "
            f"closed; it opens when {on_words(g)}.{ls} Ask {owner} one quick question about it "
            f"now, in your own words, through ask_owner (shape quick, context {ctx}; the three "
            "lines: what it is, what you checked, what you propose). If he says it happened, "
            "open it with gate_open and his words; if it no longer matters, gate_cancel it. "
            f"The fleet checks back again {next_words} if it is still closed.")


def cancelled_text(g: dict, now_words: str, how_words: str, loops: list, asks: list, owner: str) -> str:
    """To each agent with something waiting on a gate its maker cancelled."""
    parts = [f"[clock] It is now {now_words}. The gate '{g.get('name')}' ({g.get('id')}) was "
             f"cancelled: {how_words}."]
    if loops:
        ls = ", ".join(f"{lp.get('id')} ({str(lp.get('title') or '')[:60]})" for lp in loops)
        parts.append(f"Your loops that waited on it no longer wait and are back in {owner}'s round "
                     f"if they wait on him: {ls}. Take the `Gate:` line off each, or give it another "
                     "gate or a Deferred until time.")
    if asks:
        parts.append(f"Your asks that waited on it are open again: {', '.join(asks)}.")
    if not loops and not asks:
        parts.append("Nothing of yours waited on it.")
    return " ".join(parts)
