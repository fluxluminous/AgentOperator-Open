"""Who waits on him, by the fleet's word and by what this bridge offers the page (L-299, Dec 17).

Four hunts in a day
went through the page's code; this is the one place that answers it at once, per agent:

    GET /api/waiters          {now, agents: [{sid, name, machine, fleet, offers, kinds, why}]}
    GET /api/waiters?text=1   one line per agent: "Name (mac): fleet says waiting yes · bridge offers no · why"

fleet ("fleet says waiting"): the fleet's own rule. The turn's Stop said wait=yes and he has not
prompted there since (row fleet_waits, sessions.py _fold_fleet_wait, as fleet.py _is_waiting), a
prompt or menu on its terminal (needs_attention), or an ask open in the ask ledger (asks.json).
offers also counts the row's ledger_ask (sessions.py ledger_open), the same field the page's openItems
turns into an "ask" stop, so a fleet yes with an open ask can no longer be an offer no.
page ("page line"): whether the page's last reported open list (its `open-items` log) held the agent.
offers ("bridge offers"): a reason the page's open list (web rapidfire.js openItems) builds from
what this bridge sends: a prompt, a verdict (state blocked, its need newer than his last message),
an ask in GET api/attention, or a latest reply that asks him and is unheard, unseen and newer than
his last message there. The page's own marks (settled, done, read, its Flow group, the operator
left out) come after this; the page logs `pool-differs` when its line lacks an agent offered here.
Read only. Rows: the public roster (hidden agents left out, as the page sees it).
"""
from __future__ import annotations

import json
import time
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.responses import PlainTextResponse

BACKLOG_S = 48 * 3600.0  # the page's BACKLOG_MS


def _ms(v) -> float:
    try:
        x = float(v or 0)
    except (TypeError, ValueError):
        return 0.0
    return x * 1000 if 0 < x < 1e11 else x


def open_asks(ledger: dict) -> dict:
    """{sid: [ask text]} of the asks open in the ledger (not deferred)."""
    out: dict = {}
    asks = (ledger or {}).get("asks") or {}
    for a in asks.values() if isinstance(asks, dict) else asks or []:
        if isinstance(a, dict) and a.get("state") == "open" and a.get("sid"):
            out.setdefault(a["sid"], []).append(str(a.get("text") or "")[:160])
    return out


def _reply_asks(x: dict) -> bool:
    texts = [t for t in (x.get("texts") or []) if t]
    if x.get("declared") == "needs":
        return True
    return x.get("declared") in (None, "") and bool(texts) and texts[-1].rstrip().endswith("?")


def latest_reply(rows: list) -> dict | None:
    """The newest ended reply with words that is not a say- or handoff- turn (rapidfire.js latestForHim)."""
    last = None
    for x in sorted(rows or [], key=lambda r: float(r.get("t0") or r.get("ts") or 0)):
        turn = str(x.get("turn_id") or "")
        if not turn or turn.startswith(("say-", "handoff-")) or x.get("ended") is False or x.get("quiet") is True:
            continue
        if not [t for t in (x.get("texts") or []) if t]:
            continue
        last = x
    return last


def offers(r: dict, receipts: list, attn_sids: set, now: float) -> tuple[list, str]:
    """(kinds this bridge offers the page for row r, why not when none)."""
    sid = r.get("session_id")
    ua = _ms(r.get("last_user_active"))
    kinds = []
    if r.get("state") == "needs_attention":
        kinds.append("prompt")
    need = str(r.get("need") or "").strip()
    if r.get("state") == "blocked" and need and not need.lower().startswith("agent:"):
        at = _ms(r.get("verdict_at")) or _ms(r.get("last_active"))
        if not ua or at > ua:
            kinds.append("verdict")
    if sid in attn_sids or r.get("ledger_ask"):
        kinds.append("ask")  # the page's openItems: an attention item, or the row's ledger_ask (Dec 17)
    why = ""
    x = latest_reply(receipts)
    if x is not None:
        at = _ms(x.get("t0") or x.get("ts"))
        n = int(x.get("sentences") or len([t for t in x.get("texts") or [] if t]) or 0)
        heard = int(x.get("heard") or 0)
        if not _reply_asks(x):
            why = f"last reply {x.get('declared') or 'unmarked'}, asks nothing"
        elif now * 1000 - at > BACKLOG_S * 1000:
            why = "last reply older than 48 hours"
        elif ua and ua >= at:
            why = "his message there after the reply"
        elif x.get("seen") is True:
            why = "reply seen on a screen"
        elif heard and heard * 2 >= n:
            why = f"reply heard {heard} of {n}"
        else:
            kinds.append("reply")
    else:
        why = "no reply in the receipts"
    if not kinds:
        if r.get("state") not in ("blocked", "needs_attention"):
            why = f"state {r.get('state')}, no verdict; {why}"
    return kinds, why


def page_line(log_dir: Path, max_bytes: int = 3_000_000) -> dict:
    """The page's last reported line: {ip, ts, sids: set of 8-char ids} from the newest `open-items`
    event in client.log (the page logs it whenever its open list changes), or {} with none."""
    best: dict = {}
    for name in ("client.log.1", "client.log"):
        try:
            p = Path(log_dir) / name
            size = p.stat().st_size
            with open(p, "rb") as f:
                f.seek(max(0, size - max_bytes))
                lines = f.read().splitlines()
        except OSError:
            continue
        for line in lines:
            if b'"open-items"' not in line:
                continue
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            for e in rec.get("events") or []:
                if isinstance(e, dict) and e.get("ev") == "open-items":
                    t = float(e.get("t") or 0) / 1000.0 or float(rec.get("ts") or 0)
                    if t >= best.get("ts", 0):
                        best = {"ip": rec.get("ip"), "ts": t, "sids": {str(x.get("sid") or "")[:8] for x in e.get("list") or []}}
    return best


def table(rows: list, receipts: dict, ledger: dict, attention: list, now: float | None = None, line: dict | None = None) -> list:
    """One entry per live agent the page can see: fleet says waiting, bridge offers, why."""
    now = time.time() if now is None else now
    asks = open_asks(ledger)
    attn_sids = {it.get("sid") for it in attention or [] if isinstance(it, dict) and not (it.get("done") and it.get("done") != "folded")}
    out = []
    for r in rows or []:
        sid = r.get("session_id")
        if not sid or r.get("state") == "closed" or r.get("internal"):
            continue
        fw = r.get("fleet_waits") or {}
        fleet = []
        if fw:
            fleet.append("waits: " + str(fw.get("ask") or "yes")[:120])
        if r.get("state") == "needs_attention":
            fleet.append("prompt on its terminal")
        if asks.get(sid):
            fleet.append(f"{len(asks[sid])} open ask(s): " + asks[sid][-1][:100])
        kinds, why = offers(r, (receipts or {}).get(sid) or [], attn_sids, now)
        if kinds and not fleet and "verdict" in kinds:
            # The fleet's waiting rule reads only its Stop (wait=yes), the ledger and a prompt; this verdict
            # is the triage of the turn's last reply (attn-cache "blocked"), e.g. after the fleet poked it
            # to bring him its need (Sketch2CNC, Dec 17, 5:27 PM).
            why = "verdict from the fleet's triage of its last reply (attn-cache), its Stop did not say wait=yes"
        if not r.get("attachable"):
            why = (why + "; " if why else "") + "not attachable (the page never offers it)"
        out.append({"sid": sid, "name": r.get("name"), "machine": r.get("machine"), "fleet": bool(fleet),
                    "fleet_why": fleet, "offers": bool(kinds) and bool(r.get("attachable")), "kinds": kinds,
                    "why": why if (not kinds or not fleet) else "",
                    "page": (str(sid)[:8] in line["sids"]) if line else None})
    out.sort(key=lambda e: (not e["fleet"], e["offers"], str(e["machine"]), str(e["name"])))
    return out


def as_text(entries: list) -> str:
    yn = lambda b: "yes" if b else "no"  # noqa: E731
    lines = []
    for e in entries:
        if not e["fleet"] and not e["offers"]:
            continue
        reason = "; ".join(e["fleet_why"]) if e["fleet"] else ""
        lines.append(f"{e['name']} ({e['machine']}): fleet says waiting {yn(e['fleet'])} · bridge offers "
                     f"{yn(e['offers'])}{' (' + '+'.join(e['kinds']) + ')' if e['kinds'] else ''}"
                     f"{' · page line ' + yn(e['page']) if e.get('page') is not None else ''}"
                     f"{' · ' + e['why'] if e['why'] else ''}{' · ' + reason if reason else ''}")
    return "\n".join(lines) + "\n"


def _ledger() -> dict:
    from .attention import fleet_dir
    try:
        d = json.loads(Path(fleet_dir() / "asks.json").read_text())
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


router = APIRouter()


@router.get("/api/waiters")
async def get_waiters(request: Request, text: int = 0):
    from .sessions import public_rows
    from . import attention as attention_mod
    m = request.app.state.mgr
    rows = public_rows(await m.roster(False))
    rec = (m.receipts.latest() or {}).get("sessions") or {}
    try:
        attn = attention_mod.listing(attention_mod._store(request), time.time(), attention_mod.mode(request)).get("items") or []
    except Exception:  # noqa: BLE001  read only: no attention list, no asks from it
        attn = []
    line = page_line(Path(__file__).resolve().parent.parent / "logs")
    entries = table(rows, rec, _ledger(), attn, line=line)
    if text:
        head = (f"page line from {line.get('ip')} at {time.strftime('%H:%M:%S', time.localtime(line['ts']))} "
                "(the page's last open list; the agent on screen and left-out agents are never in it)\n") if line else ""
        return PlainTextResponse(head + as_text(entries))
    return {"now": time.time(), "page_line": {"ip": line.get("ip"), "ts": line.get("ts")} if line else None, "agents": entries}
