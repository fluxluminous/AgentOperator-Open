"""namecheck: every fleet agent keeps the name it is expected to have, and its voice follows it.


That night a Claude account change made copies of sessions under new ids. Claude titled each
copy "<first prompt> (Branch)", and the first prompt was the fleet's wake nudge; the copies also
came back on the default voice (voice, speed and greeting are kept by session id here).

How it works (no new timer: it rides the roster pass, which the page asks for every few
seconds and which every start, resume, copy, move, adopt and Remote Control reconnect shows up
in, on every Mac this bridge probes):
- The expected name is the agent's registry "title" (fleet/agentnames.py; each Mac's revive
  pass writes it). display_names (sessions.py) shows it instead of a name nobody chose, so the
  app never shows the garbled one, and hands this module its "check" facts.
- verdict "fix" (the nudge, a "(Branch)" copy title, Claude's automatic name): renamed through
  the app's own rename route, "rename when it is idle" (rename.py): typed only into an idle pane
  with an empty box, never over a menu (Claude's account menu included) or his typed text;
  otherwise queued for the next idle moment (15 minutes), and asked again RETRY_S later.
- verdict "differs" (a name a person may have chosen, "ZestFX redmac"): left alone, reported.
- Voice, speed and greeting: VoiceStore.follow (voices.py), matched by persona plus Mac (and
  the Mac it moved from, the id it replaced, the folder it left). Nicknames, pins and keep-long
  are keyed by persona already (names.py name_key, pins.py, fleet keep-long.json) and follow it.

Every correction is written to config/session_actions.jsonl with who ("name-check") and why. A
rename that cannot be applied, a voice another agent holds and a differing name go quietly to
the OperatorLab session's inbox (priority 0, no wake), once a day per case, never to his phone.
A differing name is reported once per distinct mismatch (session, Claude name, expected name),
then not again until one of the three changes or DIFFERS_EVERY_S (7 days) passes: the same note
each day cost the receiving agent a turn for nothing (the owner, 2026-12-14). What was reported
is kept in the fleet's state folder (SHARED_STATE), so every bridge process on this Mac shares it
and a restart does not send it again.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import sys
import time
from pathlib import Path

from . import attention
from . import rename as rename_mod

log = logging.getLogger("fleetvoice.namecheck")

REPORT_TO = "OperatorLab"
BY = rename_mod.NAME_CHECK
RETRY_S = 10 * 60.0           # a correction that was refused or expired is asked again after this
REPORT_EVERY_S = 24 * 3600.0  # one quiet report per case per day
DIFFERS_EVERY_S = 7 * 24 * 3600.0  # one report per distinct differing name per week
STATE_FILE = "namecheck.json"  # the older per-bridge record (config/), still read
SHARED_STATE = Path.home() / ".agentoperator" / "fleet" / "namecheck-reported.json"  # tests replace it
FLEET_PY = Path(__file__).resolve().parents[3] / "fleet" / "fleet.py"


def _an():
    return attention._load("agentnames")


async def _fleet_msg(text: str) -> None:
    """fleet.py msg OperatorLab <text> name-check --priority 0 --no-wake --kind note: a note in its
    inbox, held for its next real turn (no wake, no nudge, no stale-inbox raise)."""
    p = await asyncio.create_subprocess_exec(
        sys.executable, str(FLEET_PY), "msg", REPORT_TO, text, BY, "--priority", "0", "--no-wake",
        "--kind", "note",
        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL, start_new_session=True)
    try:
        await asyncio.wait_for(p.wait(), 60)
    except asyncio.TimeoutError:
        p.kill()


send = _fleet_msg  # tests replace it


def _bg(coro) -> None:
    try:
        asyncio.get_running_loop().create_task(coro)
    except RuntimeError:  # no loop (a sync caller): nothing to schedule on
        coro.close()


def _read(path: Path) -> dict:
    try:
        d = json.loads(path.read_text()).get("reported") or {}
    except (OSError, ValueError, AttributeError):
        return {}
    return {k: float(t) for k, t in d.items() if isinstance(t, (int, float))} if isinstance(d, dict) else {}


def _state(mgr) -> dict:
    st = getattr(mgr, "_namecheck", None)
    if st is None:
        reported = _read(mgr.config_dir / STATE_FILE) if getattr(mgr, "config_dir", None) else {}
        reported.update(_read(SHARED_STATE))
        st = mgr._namecheck = {"tried": {}, "reported": reported}
    return st


def report(mgr, key: str, text: str, every: float = REPORT_EVERY_S, legacy: str | None = None) -> bool:
    """Tell OperatorLab quietly, once per key per `every` seconds. True when sent.
    legacy: the same case under its older key (sent before the key changed), counted as sent."""
    st = _state(mgr)
    now = time.time()

    def recent(rep: dict) -> bool:
        return any(now - float(rep.get(k) or 0) < every for k in (key, legacy) if k)
    if recent(st["reported"]):
        return False
    shared = _read(SHARED_STATE)  # another bridge process on this Mac may have sent it meanwhile
    st["reported"].update({k: t for k, t in shared.items() if t > float(st["reported"].get(k) or 0)})
    if recent(st["reported"]):
        return False
    keep = max(REPORT_EVERY_S, DIFFERS_EVERY_S)
    st["reported"] = {k: t for k, t in st["reported"].items() if now - float(t or 0) < keep}
    st["reported"][key] = now
    try:
        SHARED_STATE.parent.mkdir(parents=True, exist_ok=True)
        tmp = SHARED_STATE.with_name(f"{SHARED_STATE.name}.{os.getpid()}.tmp")
        tmp.write_text(json.dumps({"reported": st["reported"]}))
        os.replace(tmp, SHARED_STATE)
    except OSError as e:
        log.warning("namecheck state write failed: %r", e)
    log.info("report to %s: %s", REPORT_TO, text)
    _bg(send(f"[name check] {text}"))
    return True


def _label(r: dict) -> str:
    return f"{r.get('persona') or r.get('name') or r.get('session_id', '')[:8]} on {r.get('machine') or '?'}"


def run(mgr, rows: list[dict]) -> None:
    """The roster pass. Never raises; always removes the rows' "name_check" facts."""
    try:
        _run(mgr, rows)
    except Exception as e:  # noqa: BLE001  a roster read never fails over the name check
        log.warning("name check failed: %r", e)
    finally:
        for r in rows:
            r.pop("name_check", None)


def _run(mgr, rows: list[dict]) -> None:
    checks = [(r, r["name_check"]) for r in rows if r.get("live") and isinstance(r.get("name_check"), dict)]
    if not checks:
        return
    an = _an()
    default = (mgr.voices.defaults or {}).get("voice")
    for r, c in checks:
        carry(mgr, r, c, rows, default)
        want = c.get("expected")
        if not want:
            continue
        r["expected_name"] = want
        # own: the agent's other own names, only when a person set the expected name in the Mac's
        # name map (display_names): then "OperatorLab" is corrected to "The Surveyor" (L-212).
        v = an.verdict(c.get("claude") or "", c.get("source"), want,
                       folder=os.path.basename((r.get("cwd") or "").rstrip("/")), persona=r.get("persona") or "",
                       own=c.get("own") or ())
        if v == "fix":
            fix(mgr, r, want, c.get("claude") or "")
        elif v == "differs":
            # once per distinct mismatch: again only when the session, either name changes, or a week passes
            report(mgr, f"differs:{r.get('machine')}:{r['session_id']}:{c.get('claude')}:{want}",
                   f"{_label(r)} is named {c.get('claude')!r} in Claude, but its expected name is {want!r}. "
                   "Left alone: a person may have chosen it. If the expected name is right, rename it; if the "
                   "Claude name is right, add it to that Mac's fleet/config.json \"account\": {\"names\": ...}.",
                   every=DIFFERS_EVERY_S, legacy=f"differs:{r.get('machine')}:{r['session_id']}:{c.get('claude')}")


def _why(an, claude: str) -> str:
    if an.garbled(claude):
        if not claude.strip():
            return "it had no name"
        ps = an._panesend()
        if ps.fleet_typed(claude):
            return "its title was the fleet's own typed message"
        if ps.branch_title(claude):
            return "its title was a copied session's automatic \"(Branch)\" title"
        return "its title was not a name (too long or more than one line)"
    return "its title was Claude's automatic name, or another of its own names"


def fix(mgr, r: dict, want: str, claude: str) -> None:
    """Ask for the rename once per RETRY_S per session; never while one already waits."""
    sid = r["session_id"]
    if sid in rename_mod._queue(mgr):
        return  # waiting for its idle moment
    st = _state(mgr)
    now = time.time()
    if now - float(st["tried"].get(sid) or 0) < RETRY_S:
        return
    st["tried"][sid] = now
    last = getattr(mgr, "rename_results", {}).get(sid) or {}
    if last.get("by") == BY and last.get("outcome") in ("failed", "expired") and last.get("name") == want:
        report(mgr, f"gave_up:{sid}:{want}:{last.get('outcome')}",
               f"{_label(r)} could not be renamed from {claude[:80]!r} to {want!r}: {last.get('reason')}. "
               "The app shows the expected name meanwhile, and the check asks again every "
               f"{int(RETRY_S // 60)} minutes.")
    _bg(_correct(mgr, sid, want, claude, f"{_why(_an(), claude)}: {claude[:60]!r}", _label(r)))


async def _correct(mgr, sid: str, want: str, claude: str, why: str, label: str) -> None:
    try:
        out = await rename_mod.rename(mgr, sid, want, by=BY, when_idle=True, why=why)
    except rename_mod.RenameError as e:
        report(mgr, f"refused:{sid}:{want}:{e.code}",
               f"{label} could not be renamed from {claude[:80]!r} to {want!r}: {e.message}")
        return
    except Exception as e:  # noqa: BLE001
        log.warning("name check rename %s failed: %r", sid, e)
        return
    log.info("name check %s: %r -> %r (%s): %s", sid[:8], claude[:80], want, why,
             "queued for its next idle moment" if out.get("queued") else out.get("route") or "done")


def _taken(rows: list[dict], r: dict, default: str | None) -> set:
    """Voices other agents speak in (the live rows of another persona), not the default voice."""
    me = (r.get("persona") or "").casefold()
    return {x.get("voice") for x in rows if x is not r and x.get("live") and x.get("voice")
            and x.get("voice") != default and (x.get("persona") or "").casefold() != me}


def carry(mgr, r: dict, c: dict, rows: list[dict], default: str | None = None) -> None:
    """The agent's voice, speed and greeting onto a new session id (VoiceStore.follow)."""
    persona = r.get("persona")
    if not persona:
        return
    machine = r.get("machine") or getattr(mgr, "machine", "")
    old_cwd = c.get("moved_from_cwd")
    if old_cwd is None and machine == getattr(mgr, "machine", None):
        try:
            mf = (mgr._load_dict(mgr.personas_path).get(r["session_id"]) or {}).get("moved_from")
            old_cwd = mf.get("cwd") if isinstance(mf, dict) else None
        except Exception:  # noqa: BLE001
            old_cwd = None
    out = mgr.voices.follow(r["session_id"], r.get("cwd"), machine, persona, moved_from=r.get("moved_from"),
                            replaces=c.get("replaces"), old_cwd=old_cwd, taken=_taken(rows, r, default))
    if not out:
        return
    v = mgr.voices.get(r["session_id"], r.get("cwd"))
    r["voice"], r["speed"], r["greeting"] = v["voice"], v["speed"], v.get("greeting")
    rename_mod.audit(mgr, "voice_follow", r["session_id"], BY, "carried" if not out.get("conflict") else "partial",
                     persona=persona, machine=machine, source=out.get("source_key"), voice=out.get("voice"),
                     speed=out.get("speed"), conflict=out.get("conflict"),
                     reason="it came back under a new session id (copy, move, restart) without its voice")
    if out.get("conflict"):
        report(mgr, f"voice:{machine}:{persona}:{out['conflict']}",
               f"{_label(r)} came back under a new session id; its voice {out['conflict']} is now used by another "
               "agent, so it was not given back (no two agents share a voice). Pick it a free voice (app_voices).")
