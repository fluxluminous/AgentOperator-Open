"""Live handoff (trial): hand_to, hand_back, hand_prepare and hand_ready, the fleet
MCP side.

The operator stays the queue, but for a question from agent X the owner is put through to X
itself, which asks in its own voice and holds a real back-and-forth; the owner comes back on
"next" (or "back to the operator") or when X hands back. The owner can also ask any agent to
put another agent on the line: any session the owner is talking to may call hand_to.

Waiting for an agent to come up with its question is too slow, so an agent can be prepared
ahead: hand_prepare (or hand_to's next_agent) sends it PREPARE; it answers with
hand_ready(opening), which the bridge keeps and has spoken in its voice the instant the owner
arrives. At most two wait at a time (the bridge enforces it): waking a
big cold session costs real usage, so prepare the next one or two, never the whole queue.
Preparing never starts a session: only an agent live in a terminal pane is asked, by an inbox
nudge typed into that pane (message_session's wake, which never relaunches anything).

The state lives on the voice bridge (voice/bridge/app/livehandoff.py), which every Mac's fleet
reaches (ble_url) and which also sees the owner's words and the app's switches. This module resolves
names, wakes the agents and carries the summary:

    hand_to      bridge POST /api/handoff (switches the app, waits up to 15 s for it). A ready
                 opening: nothing more here (the page speaks it, the bridge leaves the agent a
                 quiet note). Still preparing: the bridge speaks it when it comes. Neither: a
                 wake with the full brief (INTRO); not reached, the bridge cancels and switches
                 back.
    hand_back    bridge POST /api/handoff/back (switches back), then a wake to the return session
                 with the summary. After the owner already said "next": the summary goes quietly.
    hand_prepare bridge POST /api/handoff/prepare, then PREPARE to the agent (unprepared again
                 when it does not land).
    hand_ready   bridge POST /api/handoff/ready with the agent's opening.

Names: when several live sessions share a name (a persona and a headless job in its folder, as
"MailBot" once was), the persona's own managed session wins (resolve()).
Return target: the session that started the chain. Registered by fleet.py build_mcp().
"""

from __future__ import annotations

import json
from typing import Callable

import apptools

RULES = (
    "Talk in short spoken sentences, one question at a time, and keep the conversation going as long as the owner "
    "keeps talking. When you have what you need, or the owner says \"next\" or \"back to {ret}\", say one short "
    "closing line, then call the fleet tool hand_back(summary=...) with one or two sentences of what was "
    "decided or is still open. If anything is still asked of you after that call, write only: Handed back. "
    "(it is never spoken). If the owner asks you to put another agent on, call hand_to(agent=..., topic=...). Do not "
    "use switch_app_session for this."
)
INTRO = (
    "[live handoff] {user} is being put through to you now, live by voice, about: {topic}. {by} passed them "
    "to you. Everything you write is spoken to them in your own voice. Start by saying who you are in a few "
    "words, then ask your question yourself. " + RULES
)
PREPARE = (
    "[live handoff: prepare] {user} will probably be put through to you in the next few minutes, live by "
    "voice, about: {topic}. {by} is lining it up. Get your opening ready now so it plays the moment the owner "
    "arrives: right away, call the fleet tool hand_ready(opening=...) with who you are in a few words plus "
    "your one question, one or two short spoken sentences (for example: \"{name} here. Should the poster use "
    "the teal logo or the orange one?\"). Look up only what you need for that question, briefly. Then write "
    "as your whole reply the line [quiet] and, under it, the same opening, and stop there: do not message "
    "them and start nothing else. When the owner is put through, a note tells you your opening was spoken; their "
    "answer comes with it. If nothing comes within 30 minutes, let it go."
)
BACK = (
    "[live handoff] {user} is back with you from {to}{topic}. {to}'s summary: {summary} Carry on with the "
    "next item, briefly. Put the line [attention] alone at the top of your reply so it is spoken to them."
)
LATE = "[live handoff] {to}'s summary{topic}, after {user} moved on: {summary}"
PASSED = "[live handoff] {to} passed {user} on to {nxt}{topic}. {to}'s summary so far: {summary}"
AFTER = "If the harness still asks you for output, write only: {word} (it is never spoken)."


def _j(o) -> str:
    return json.dumps(o, separators=(",", ":"))


def landed(out) -> bool:
    """The wake reached a live turn now (typed into its pane, queued by its CLI mid-turn, or a
    headless resume), not only its inbox."""
    if not isinstance(out, dict) or out.get("error"):
        return False
    if out.get("mode") == "resume":
        return True
    if out.get("mode") == "tmux":
        return out.get("delivered") is not False
    st = (out.get("wake") or {}).get("status") if isinstance(out.get("wake"), dict) else None
    return st in ("woken", "queued_busy")


def live_in_pane(row: dict) -> bool:
    """Running now in a terminal pane: a prepare nudge is typed there, nothing is started."""
    return bool(row.get("live")) and bool(row.get("pane") or row.get("mode") == "relay")


def resolve(rows: list, ref: str, machine: str = "", mains: frozenset | set = frozenset()) -> tuple:
    """apptools.pick, but when several sessions share the name the persona's own managed session
    wins: first the one the bridge marks persona_main (its registered id or pane), then one in
    this Mac's persona registry (mains), then the only one in a terminal pane. Still several:
    the ambiguous answer as before."""
    row, err = apptools.pick(rows, ref, machine)
    if not err or err.get("code") != "ambiguous":
        return row, err
    ids = [m.get("session_id") for m in err.get("matches") or []]
    hits = [r for r in rows if r.get("session_id") in ids and (not machine or r.get("machine") == machine)]
    for tier in (lambda r: r.get("persona_main") is True,
                 lambda r: r.get("session_id") in mains,
                 lambda r: bool(r.get("pane")) and r.get("attachable") is not False):
        top = [r for r in hits if tier(r)]
        if len(top) == 1:
            return top[0], None
        if top:
            hits = top
    return None, err


def register(mcp, http, caller: Callable[[str], dict], wake: Callable[..., str], message: Callable[..., str],
             this_machine: Callable[[], str] = lambda: "", user: Callable[[], str] = None,
             mains: Callable[[], set] = lambda: set()):
    """http(method, path, body, timeout): the bridge call (fleet.py _ble). caller(sender): the
    fleet's record of who is calling (_calling_sender). wake / message: the fleet's own
    wake_session / message_session tools (their JSON answer). user(): the owner's name for the
    briefs (default: the app's userName setting, else "the owner"). mains(): the session ids in
    this Mac's persona registry (a tie breaker for shared names)."""

    def default_user() -> str:
        got = http("GET", "/api/settings", None, 10)
        try:
            v = ((got.get("scopes") or {}).get("global") or {}).get("userName") or {}
            d = ((got.get("schema") or {}).get("userName") or {}).get("default")
            return str(v.get("value") or d or "").strip()[:40] or "the owner"
        except AttributeError:
            return "the owner"
    user = user or default_user

    def main_ids() -> set:
        try:
            return set(mains() or ())
        except Exception:  # noqa: BLE001  a broken registry only loses the tie breaker
            return set()

    def pick(rows: list, ref: str, machine: str = "") -> tuple:
        return resolve(rows, ref, machine, main_ids())

    def fleet_machine(row: dict) -> str:
        m = str(row.get("machine") or "")
        return "" if not m or m == this_machine() else m

    def who_row(rows: list, sender: str) -> tuple:
        """(row, error) for the caller: the session the fleet established, else its label."""
        me = caller(sender) or {}
        sid = me.get("session_id") or ""
        if sid:
            hit = [r for r in rows if r.get("session_id") == sid]
            if hit:
                return hit[0], None
            return {"session_id": sid, "name": me.get("name") or me.get("title") or sid[:8],
                    "machine": me.get("machine") or this_machine()}, None
        if not str(sender or "").strip():
            return None, {"ok": False, "code": "bad_args",
                          "message": "The fleet could not tell which session you are: pass sender (your session id or name)."}
        return pick(rows, sender)

    def slim(row: dict) -> dict:
        return {"session_id": row.get("session_id"), "name": row.get("name") or "", "machine": row.get("machine") or ""}

    def roster():
        rows = http("GET", "/api/sessions", None, 45)
        if not isinstance(rows, list):
            out = rows if isinstance(rows, dict) else {}
            return None, {"ok": False, "code": out.get("code") or "bad_answer",
                          "message": out.get("message") or "The voice bridge gave no session list."}
        return rows, None

    def bridge(method: str, path: str, body: dict = None, timeout: float = 40) -> dict:
        out = http(method, path, body, timeout)
        if not isinstance(out, dict):
            return {"ok": False, "code": "bad_answer", "message": "The voice bridge gave no answer."}
        if out.get("code") in ("http_404", "http_405"):
            return {"ok": False, "code": "bridge_needs_update", "message": apptools.OLD_BRIDGE}
        if out.get("ok") is False and "message" not in out:
            out = dict(out, message=out.get("detail") or out.get("code"))
        return out

    def parsed(s) -> dict:
        try:
            v = json.loads(s) if isinstance(s, str) else s
        except ValueError:
            return {"error": str(s)[:200]}
        return v if isinstance(v, dict) else {"error": str(v)[:200]}

    def topic_part(t: str) -> str:
        return f" (about {t})" if t else ""

    def prepare(rows: list, me: dict, ref: str, topic: str, machine: str, sender: str) -> dict:
        """Ask one agent ahead for its opening (hand_prepare, hand_to's next_agent)."""
        row, err = pick(rows, ref, machine)
        if err:
            return err
        name = row.get("name") or "That session"
        if row.get("session_id") == me.get("session_id"):
            return {"ok": False, "code": "self", "message": "That is you."}
        if not live_in_pane(row):
            return {"ok": False, "code": "not_live",
                    "message": f"{name} is not running in a terminal pane now. Preparing it would start a session, "
                               "so it was not prepared: its handoff starts cold."}
        topic = str(topic or "").strip()
        out = bridge("POST", "/api/handoff/prepare", {"to": slim(row), "caller": slim(me), "topic": topic})
        if out.get("ok") is not True:
            return out
        if out.get("status") == "already":
            return {"ok": True, "prepared": name, "status": "ready" if out.get("ready") else "asked already"}
        m = parsed(message(session_id=row["session_id"], machine=fleet_machine(row), sender=sender, wake=True,
                           message=PREPARE.format(user=user(), topic=topic or "a question you have for them",
                                                  by=me.get("name") or "Another agent", name=name)))
        if not landed(m):
            bridge("POST", "/api/handoff/unprepare", {"session_id": row["session_id"]})
            return {"ok": False, "code": "not_reached", "prepared": None,
                    "message": f"{name} could not be woken to prepare, so its handoff starts cold.",
                    "wake": (m.get("wake") or {}).get("status") if isinstance(m.get("wake"), dict) else m.get("error")}
        return {"ok": True, "prepared": name, "status": "asked"}

    @mcp.tool()
    def hand_to(agent: str, topic: str, sender: str = "", machine: str = "", summary: str = "",
                next_agent: str = "", next_topic: str = "", device: str = "") -> str:
        """Live handoff (trial): put the owner through to another agent so it talks with them itself,
        in its own voice, like passing a microphone. Use it when that agent has a question for them
        (the operator, going through its queue) or when the owner asks you to put someone on ("put Design Bot
        on the line"). Any session the owner is talking to may call it. In the same turn, first
        write one short line ("Design Bot has a question about the logo, putting you
        through."), then call hand_to as the last thing. If the harness still asks for output
        after it, write only "Handed over." (never spoken to them).
        agent: a name, nickname or id, on any Mac (machine if two share the name; a persona's own
        session wins over a job in its folder). topic: a few words, said to the agent. The app
        switches when your line has finished playing. If the agent was prepared ahead
        (hand_prepare or next_agent) its opening plays the instant the owner arrives; else it is woken
        with a brief to introduce itself and ask. The owner comes back when it calls hand_back, or when
        the owner says "next" or "back to the operator" as the whole utterance. The owner goes back to whoever
        started the chain: if you hold a handoff yourself and pass them on, the owner still goes back to
        the one who passed them to you (summary: what you learned so far, delivered quietly).
        next_agent / next_topic (optional): prepare the NEXT agent now (as hand_prepare), so its
        opening is ready when the owner gets there. One at a time: a cold wake of a big session costs
        real usage. device: a name or id from app_devices; empty means the one the owner uses now.
        An agent whose terminal shows a permission prompt or a question menu cannot talk, so the owner
        is not put through: code blocked_on_prompt, about (what it asks, in plain words). Then
        tell them in one line to answer its card first (Needs you), and hand over after that.
        Answer: ok, who the owner is with, who the owner returns to, applied (the app switched), opening."""
        rows, err = roster()
        if err:
            return _j(err)
        me, err = who_row(rows, sender)
        if err:
            return _j(err)
        row, err = pick(rows, agent, machine)
        if not err and row.get("attachable") is False:
            err = {"ok": False, "code": "not_reachable",
                   "message": f"{row.get('name') or 'That session'} cannot be opened in the app right now."}
        if err:
            return _j(err)
        did = ""
        if str(device or "").strip():
            got = http("GET", "/api/devices/status", None, 10)
            devs = got.get("devices") or [] if isinstance(got, dict) else []
            hit = [d for d in devs if d.get("device_id") == device or apptools._norm(d.get("name")) == apptools._norm(device)]
            if len(hit) != 1:
                return _j({"ok": False, "code": "unknown_device", "message": f"No single device '{device}'. app_devices lists them."})
            did = hit[0]["device_id"]
        out = bridge("POST", "/api/handoff", {"to": slim(row), "caller": slim(me), "topic": str(topic or "").strip(),
                                              "device": did, "by": f"agent:{(me.get('name') or 'agent')[:60]}"})
        if out.get("ok") is not True:
            return _j(out)
        h = out.get("handoff") or {}
        ret = h.get("ret") or slim(me)
        opening = out.get("opening")
        res = {"ok": True, "with": row.get("name"), "machine": row.get("machine"), "returns_to": ret.get("name"),
               "applied": bool(out.get("applied")), "handoff": h.get("id")}
        if opening == "ready":
            res["opening"] = "its prepared opening plays as the owner arrives"
        elif opening == "awaiting":
            res["opening"] = "it is still preparing: its opening plays when it is ready"
        else:
            brief = INTRO.format(user=user(), topic=str(topic or "").strip() or "a question you have for them",
                                 by=me.get("name") or "Another agent", ret=ret.get("name") or "the operator")
            w = parsed(wake(session_id=row["session_id"], message=brief, sender=sender, machine=fleet_machine(row)))
            if not landed(w):
                bridge("POST", "/api/handoff/cancel", {"id": h.get("id"), "why": "agent not reached"})
                return _j({"ok": False, "code": "not_reached",
                           "message": f"{row.get('name')} could not be woken for a live turn, so the owner was switched back. "
                                      "Relay its question yourself, or try again later.", "wake": w})
        if not res["applied"]:
            res["note"] = ("The app has not switched yet (in the background, or their phone is locked): it switches "
                           "when the app is in front within 60 seconds.")
        if out.get("passed") and str(summary or "").strip():
            message(session_id=ret["session_id"], machine=fleet_machine(ret), sender=sender, wake=False,
                    message=PASSED.format(to=me.get("name") or "An agent", user=user(), nxt=row.get("name"),
                                          topic=topic_part(h.get("topic") or ""), summary=str(summary).strip()))
        if str(next_agent or "").strip():
            res["next"] = prepare(rows, me, next_agent, next_topic, "", sender)
        res["say"] = "Nothing more: your line was said and the owner is with them now. " + AFTER.format(word="Handed over.")
        return _j(res)

    @mcp.tool()
    def hand_prepare(agent: str, topic: str, sender: str = "", machine: str = "") -> str:
        """Live handoff (trial): prepare an agent ahead, before you put the owner through to it with
        hand_to, so the owner is not left waiting while it thinks of its question. The agent is asked to
        call hand_ready(opening) with who it is plus its question; the opening is made in its
        voice and plays the instant the owner arrives. Use it for the FIRST agent of a queue while you
        are still talking with them (for the ones after, hand_to's next_agent does the same).
        Prepare the next one or two at most, never the whole queue: waking a big session costs
        real usage, and two may wait at a time. Only an agent running in a terminal pane is
        prepared (nothing is started). An opening waits 30 minutes; preparing it again with the
        same topic keeps it 30 minutes from then. Not prepared while its terminal shows a
        permission prompt or a menu (code blocked_on_prompt, about: what it asks): the owner answers
        its card first. agent, topic, machine: as for hand_to (use the same topic words).
        Answer: ok, prepared, status."""
        rows, err = roster()
        if err:
            return _j(err)
        me, err = who_row(rows, sender)
        if err:
            return _j(err)
        return _j(prepare(rows, me, agent, topic, machine, sender))

    @mcp.tool()
    def hand_ready(opening: str, sender: str = "") -> str:
        """Live handoff (trial): give the opening you were asked to prepare (a message starting
        "[live handoff: prepare]"). opening: who you are in a few words plus your one question,
        one or two short spoken sentences, exactly as the owner should hear it. It is spoken in your
        voice the moment the owner is put through to you. Then write the line [quiet] and, under it, the
        same opening as your whole reply, and stop: their answer comes later, with a note."""
        rows, err = roster()
        if err:
            rows = []
        me, err = who_row(rows, sender)
        if err:
            return _j(err)
        out = bridge("POST", "/api/handoff/ready", {"caller": slim(me), "opening": str(opening or "").strip(),
                                                    "voice": me.get("voice") or "", "speed": me.get("speed")})
        if out.get("ok") is not True:
            return _j(out)
        if out.get("live"):
            return _j({"ok": True, "live": True,
                       "say": "The owner is with you now and hears your opening this moment. Write the line [quiet] and, "
                              "under it, the same opening as your whole reply, then stop: their answer comes next."})
        return _j({"ok": True, "ready": True,
                   "say": "Kept: nothing is spoken yet. Write the line [quiet] and, under it, the same opening as "
                          "your whole reply, then stop and wait."})

    @mcp.tool()
    def hand_back(summary: str, sender: str = "") -> str:
        """Live handoff (trial): end a live handoff you hold and give the owner back (to the operator,
        or whoever passed them to you). Call it when you have what you need, or when the owner says "next"
        or "back to the operator": in the same turn, first write one short closing line, then call
        hand_back as the last thing. If the harness still asks for output after it, write only
        "Handed back." (never spoken to them). summary: one or two sentences of what was decided
        or is still open; it goes to the session the owner returns to, which carries on. If the owner already
        went back (the owner said "next", or switched away themselves), the summary still goes, quietly;
        but if the owner switched away and is back on your screen, the owner is returned as usual. The result
        says which ("returned"). Only the session holding the handoff can call it."""
        rows, err = roster()
        if err:
            rows = []
        me, err = who_row(rows, sender)
        if err:
            return _j(err)
        out = bridge("POST", "/api/handoff/back", {"caller": slim(me), "summary": str(summary or "").strip(),
                                                   "by": f"agent:{(me.get('name') or 'agent')[:60]}"})
        if out.get("ok") is not True:
            return _j(out)
        ret = out.get("ret") or {}
        to = me.get("name") or (out.get("to") or {}).get("name") or "the agent"
        text = str(summary or "").strip() or "(none given)"
        after = AFTER.format(word="Handed back.")
        if out.get("late"):
            m = parsed(message(session_id=ret.get("session_id"), machine=fleet_machine(ret), sender=sender, wake=False,
                               message=LATE.format(to=to, topic=topic_part(out.get("topic") or ""), user=user(), summary=text)))
            # Say the truth (it once claimed handed back when nothing moved): the owner was not moved.
            where = ("the app is on another session now" if out.get("why") == "elsewhere"
                     else "the app has not said which session it shows")
            return _j({"ok": True, "late": True, "returned": False, "summary_to": ret.get("name"),
                       "delivered": not m.get("error"),
                       "detail": f"The owner was NOT switched back: your handoff had already ended ({out.get('how') or 'ended'}) "
                                 f"and {where}. Your summary went quietly to {ret.get('name') or 'the return session'}.",
                       "say": "Nothing: the owner is not on the line with you. " + after})
        w = parsed(wake(session_id=ret.get("session_id"), machine=fleet_machine(ret), sender=sender,
                        message=BACK.format(user=user(), to=to, topic=topic_part(out.get("topic") or ""), summary=text)))
        res = {"ok": True, "returned": True, "back_to": ret.get("name"), "applied": out.get("applied"),
               "woken": landed(w), "say": "Nothing more: your turn is over. " + after}
        if out.get("late_return"):
            res["late_return"] = True  # it had ended when the owner left, but the owner was back on your screen
        if out.get("applied") is False:
            res["note_switch"] = "The app did not confirm the switch back (it may be in the background); it applies when the owner opens it."
        if not res["woken"]:
            res["note"] = f"{ret.get('name')} was not woken for a live turn; the summary waits in its inbox."
        return _j(res)

    return mcp
