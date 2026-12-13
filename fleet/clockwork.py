"""clockwork: what the fleet clock does with deferrals and scheduled conversations (Dec 8, 2026).

The owner, 2026-12-08: [the owner's words, omitted]
The loop feed and the ask
ledger stay the source of truth for whether an item is back (they compare its time with the real
clock in code); the clock entry here is the wake: at the moment it ends, the owning agent gets one
fleet message with the real time written out, saying which item is back and why. The agent is told
only; it decides nothing about time.

Kinds (registered in fleet.py _clockwork_register; store and firing in clock.py):
  loop-deferral  each Mac, one per open loop with a Deferred until in the future. Reconciled with
                 the loop files on every tick (reconcile()): an entry whose loop no longer has that
                 deferral is cancelled, a deferral with no entry gets one, so a hand edit never
                 strands an entry. key "loop-deferral:<machine>:<agent>:<L-n>:<until>@<created>",
                 payload {"base" (the key without @created), "loop", "title", "until", "time",
                 "by", "reason", "waits_on"}. A base that already fired is never added again.
  ask-deferral   the operator's Mac, one per deferred ask with a time (owner_answered or his own
                 reply); the ledger flips the ask back to open once, whichever comes first (its own
                 heartbeat or this entry).
  talk           the operator's Mac: "talk with the owner about X at <time>", made only with his own
                 words, checked (grade confirmed). At the time the agent is woken to raise it now.
  gate-checkback the operator's Mac: a closed gate's check-back (gates.py).
Every clock tick also runs, outside the entries (fleet.py _clockwork_minute): reconcile() on each
Mac when a loop file changed (and every 10 minutes), and on the operator's Mac the gate signals
and whether a scheduled conversation reached him.
Pure: no I/O.
"""

from __future__ import annotations

KIND_LOOP = "loop-deferral"
KIND_ASK = "ask-deferral"
KIND_TALK = "talk"
KIND_CHECKBACK = "gate-checkback"
TALK_WATCH_S = 24 * 3600      # how long the fleet looks for the ask a scheduled conversation raised
TOPIC_MAX = 200


def loop_base(machine: str, agent: str, loop_id: str, until: str, hhmm: str = "") -> str:
    return f"{KIND_LOOP}:{str(machine).casefold()}:{str(agent).casefold()}:{loop_id}:{until}" + \
        (f" {hhmm}" if hhmm else "")


def reconcile(parsed: dict, machine: str, entries: list, now: float, epoch, known=None) -> tuple:
    """(to_add, to_cancel) for this Mac's loop-deferral entries.
    parsed: {agent: [parsed loops]} for the agents whose file was read (a file that could not be
    read is left out, and its entries are kept). known: every agent name on this Mac (None: the
    keys of parsed); an entry of an agent no longer here is cancelled. entries: this Mac's
    loop-deferral entries, any state. epoch(until, hhmm) -> when that deferral ends.
    to_add: [{"key", "at", "target", "payload"}]; to_cancel: [entry ids]."""
    want = {}
    for agent, loops in (parsed or {}).items():
        for lp in loops or []:
            if lp.get("status") != "open" or not lp.get("deferred_until"):
                continue
            try:
                at = float(epoch(lp["deferred_until"], lp.get("deferred_time") or ""))
            except (TypeError, ValueError):
                continue
            if at <= now:
                continue  # its time has come already: the feed has it back, nothing to wake
            base = loop_base(machine, agent, lp.get("id"), lp["deferred_until"], lp.get("deferred_time") or "")
            want[base] = {"at": at, "target": {"agent": agent, "machine": machine, "loop": lp.get("id")},
                          "payload": {"base": base, "loop": lp.get("id"),
                                      "title": str(lp.get("title") or "")[:120],
                                      "until": lp["deferred_until"], "time": lp.get("deferred_time") or "",
                                      "by": lp.get("deferred_by") or "",
                                      "reason": str(lp.get("deferred_reason") or "")[:200],
                                      "waits_on": ((lp.get("waits_on") or {}).get("kind") or "")}}
    names = {str(a).casefold() for a in (known if known is not None else parsed or {})}
    read = {str(a).casefold() for a in parsed or {}}
    seen, cancel = set(), []
    for e in entries or []:
        base = (e.get("payload") or {}).get("base") or ""
        agent = str((e.get("target") or {}).get("agent") or "").casefold()
        if e.get("state") in ("pending", "firing"):
            if base in want:
                seen.add(base)
            elif e.get("state") == "pending" and (agent in read or agent not in names):
                cancel.append(e["id"])
        elif e.get("state") in ("fired", "missed") and base in want:
            seen.add(base)  # this deferral already woke its agent once: never again
    add = [dict(v, key=f"{b}@{int(now)}") for b, v in sorted(want.items()) if b not in seen]
    return add, cancel


def back_text(now_words: str, agent: str, owner: str, items: list) -> str:
    """To the agent whose loops' deferrals ended now. items: [{"loop", "title", "until_words",
    "by", "reason", "waits_on"}]."""
    one = len(items) == 1
    lines = []
    for it in items:
        who = f"by {it['by']}" if it.get("by") else ""
        why = it.get("reason") or ""
        extra = "; ".join(x for x in (who, why) if x)
        lines.append(f"{it.get('loop')} ({str(it.get('title') or '')[:80]}), deferred until "
                     f"{it.get('until_words')}{' (' + extra + ')' if extra else ''}")
    on_him = any(it.get("waits_on") == "owner" for it in items)
    return (f"[clock] It is now {now_words}. The deferral of your loop{'' if one else 's'} "
            f"{'; '.join(lines)} ended: {'it is' if one else 'they are'} back on your list"
            + (f", and back in {owner}'s round where {'it waits' if one else 'they wait'} on him"
               if on_him else "")
            + ". Take the Deferred until line off when you pick it up (loop_defer with until ''), "
              "or set a new time with loop_defer if he put it off again. The fleet keeps the time; "
              "you do not need to track it.")


def talk_text(now_words: str, owner: str, topic: str, eid: str, set_words: str, quote: str,
              context: str) -> str:
    """To the agent at the time it scheduled a conversation with him."""
    return (f"[clock] It is now {now_words}. You scheduled this time to talk with {owner} about: "
            f"{topic} ({eid}, set {set_words}; his words then: '{quote}'). Raise it with him now, "
            f"do not wait for him to call you: call ask_owner with that topic as the ask, shape "
            f"conversation, priority 2, a headline of two to six words naming it, context "
            f"{context or 'voice'}, and did saying why it needs a back-and-forth. The operator "
            "brings it to him through his round.")
