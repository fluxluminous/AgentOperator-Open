"""account: move a Mac (or the fleet) to another Claude account and bring every session back
on Remote Control under its proper name. `fleet.py account status|reconnect|switch|code`.

The owner, Dec 6, 2026: [the owner's words, omitted]
[the owner's words, omitted]
"have it be the case that whoever initiates the switch and this skill has another agent
trigger its own restart and connection to remote control". [the owner's words, omitted]


The lessons it is built on are in .claude/skills/account-switch/SKILL.md:
- The sign-in is per Mac: one /login moves every session on that Mac.
- Remote Control drops on every session and does not reconnect itself. A bare
  /remote-control gives a generated title; only /remote-control <Name> gives the real one.
- A connected session is renamed by: /remote-control Enter, Up Up, check the cursor is on
  "Disconnect this session" (Escape if not), Enter, then /remote-control <Name> Enter, and
  "/remote-control is active" shows.
- <Name> is the agent's expected name (agentnames.py, the fleet's one rule): the name map
  fleet/config.json "account": {"names": {...}}, else its Claude title when that is one of its
  own names (renamed after launch), else the title on its registry entry, else the value after
  --remote-control (or --name) in its launch command, else the fleet's "so-<Name>" tmux session.
- Only a pane that is idle (no "esc to interrupt") with an empty input box is typed into,
  never the caller's own pane: that one goes to another agent on the same Mac.

Safety: nothing here reads a token or prints the sign-in code. The code (the owner's own input,
relayed) goes into the pane through tmux's stdin (load-buffer -), never argv, a log, a file
we keep, or any output. Every pane text this reads is matched in accountpane.py, which
fails closed. All I/O goes through `IO`, which the tests replace with a fake tmux.
"""

from __future__ import annotations

import getpass
import json
import os
import re
import secrets
import shlex
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import accountpane as ap  # noqa: E402
import agentnames as an  # noqa: E402
import panesend as ps  # noqa: E402
import ownername  # noqa: E402
import restart as rs  # noqa: E402


def _ext_text(key: str, default: str) -> str:
    """extensions.text(key, default): a fleet's own words for a named line, never raising."""
    try:
        import extensions
        return extensions.text(key, default)
    except Exception:  # noqa: BLE001
        return default

TYPE_WAIT = 6.0       # seconds for typed text to show in the box
DIALOG_WAIT = 10.0    # for the /remote-control dialog to open
DISCONNECT_WAIT = 20.0
ACTIVE_WAIT = 40.0    # for "/remote-control is active"
LOGIN_SCREEN_WAIT = 20.0
LOGIN_LINK_WAIT = 40.0
LOGIN_RESULT_WAIT = 90.0
CODE_WAIT = 900.0     # for the owner's code (15 minutes)
SETTLE_AFTER_LOGIN = 8.0  # for every session to print its disconnect notice
RETRY_EVERY = 5.0     # --wait: seconds between tries of skipped sessions
POLL = 0.5

def after_list(owner: str | None = None) -> list[str]:
    """What is left to do after a switch, naming the owner from settings."""
    who = (ownername.called("the owner") if owner is None else owner) or "the owner"
    return [
        f"[{who}] Phone and desktop Claude apps: sign in to the new account to see the sessions.",
        f"[{who}] claude.ai connectors (Gmail, Drive, Calendar, Asana, Fireflies): connect again on the new account.",
        f"[{who}] Claude in Chrome extension: pair again with the new account.",
        _ext_text("account.timed_jobs", "[agent] Timed claude jobs (agent timers, 8 AM audit, pile summaries): "
                  "watch their next run's log for an auth error."),
        f"[{who}] Check once in the Claude app that the sessions show under their proper names.",
    ]


def rollback(owner: str | None = None) -> list[str]:
    """How to undo a switch, naming the owner from settings."""
    who = (ownername.called("") if owner is None else owner) or "The owner"
    return [
        "Rollback is the same switch the other way: `fleet.py account switch --host <Mac> --expect <old email>`.",
        f"{who} signs in to the OLD account in the browser when the link comes; nothing else differs.",
        "Afterwards every session is reconnected with /remote-control <Name> (never bare), as in a switch.",
    ]


AFTER_LIST = after_list()
ROLLBACK = rollback()
# The owner's own words on why the helper agent runs the last step, said after the handoff (a fleet's
# extension sets them: text "account.handoff_words"); none in the product.
OWNER_HANDOFF_WORDS = ""


# ---------------------------------------------------------------- I/O
class IO(rs.IO):
    """tmux, ps, Claude's per-process records and the two account fields of ~/.claude.json."""

    home: Path | None = None  # tests point it at a temp folder

    def _home(self) -> Path:
        return self.home or Path.home()

    def agents(self):
        """Never the `claude` CLI here (it reads the keychain): Claude's own records only."""
        d = self._home() / ".claude" / "sessions"
        return rs.agents_from_session_files(d) if d.is_dir() else None

    def cli_agents(self):
        return None

    def records(self) -> dict[int, dict]:
        """{pid: Claude's own record} from ~/.claude/sessions/<pid>.json."""
        out = {}
        for f in (self._home() / ".claude" / "sessions").glob("*.json"):
            try:
                d = json.loads(f.read_text())
                out[int(d.get("pid") or f.stem)] = d
            except (OSError, ValueError):
                pass
        return out

    def registry(self) -> dict:
        """This Mac's persona registry (~/.agentoperator/fleet/personas.json): its "title" is
        each agent's expected name (agentnames.py)."""
        try:
            d = json.loads((self._home() / ".agentoperator" / "fleet" / "personas.json").read_text())
            return d if isinstance(d, dict) else {}
        except (OSError, ValueError):
            return {}

    def account(self) -> dict:
        """{email, org} only. The file holds things that must never be printed."""
        try:
            a = json.loads((self._home() / ".claude.json").read_text()).get("oauthAccount") or {}
        except (OSError, ValueError, AttributeError):
            a = {}
        return {"email": str(a.get("emailAddress") or ""), "org": str(a.get("organizationName") or "")}

    def tmux_stdin(self, data: str, *args: str) -> int:
        """tmux with `data` on stdin (load-buffer -): the code never reaches argv."""
        try:
            r = subprocess.run([self.tmux_bin, *args], input=data, capture_output=True, text=True, timeout=10)
        except (OSError, subprocess.TimeoutExpired):
            return 1
        return r.returncode

    def machine(self) -> str:
        import platform
        return platform.node().split(".")[0].lower()


# ---------------------------------------------------------------- log
SECRET_KEYS = {"code", "link", "url", "token", "screen", "text"}


def make_log(path: Path, machine: str, who: str):
    """log(event, **fields): one JSON line per step into the fleet log. Fields that could
    carry a secret or pane text are dropped by name, whatever the caller passes."""
    def log(event: str, **kw):
        row = {"ts": round(time.time(), 3), "event": event, "machine": machine, "who": who}
        row.update({k: (v[:300] if isinstance(v, str) else v) for k, v in kw.items()
                    if k not in SECRET_KEYS and v not in (None, "", [], {})})
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("a") as f:
                f.write(json.dumps(row) + "\n")
        except OSError:
            pass
    return log


def _nolog(event: str, **kw):
    pass


# ---------------------------------------------------------------- reading the Mac
def launch_name(cmd: str) -> str:
    """The value after --remote-control (or --rc, --name) in a launch command, else ""."""
    try:
        argv = shlex.split(cmd)
    except ValueError:
        argv = cmd.split()
    for flag in ("--remote-control", "--rc", "--name"):
        for i, a in enumerate(argv):
            if a == flag and i + 1 < len(argv) and not argv[i + 1].startswith("-"):
                return argv[i + 1]
            if a.startswith(flag + "="):
                return a.split("=", 1)[1]
    return ""


def proper_name(launch: str, tmux: str, names: dict | None, entry: dict | None = None,
                live: str = "") -> str:
    """The name the owner uses: agentnames.expected, the fleet's one rule for an agent's name (the
    name map by launch name, tmux session or persona, case ignored; then its Claude title when
    that is one of its own names, so a session renamed after launch, CoinBot launched under
    its folder's name, keeps it; the title on its registry entry; the launch name; "so-<Name>")."""
    return an.expected(entry, launch, tmux, "", names, live)


def capture(io: IO, pane: str, history: bool = False, joined: bool = False) -> str:
    args = ["capture-pane", "-p", "-t", pane]
    if joined:
        args.insert(2, "-J")
    if history:
        args += ["-S", "-3000"]
    else:
        args.insert(2, "-e")
    rc, out = io.tmux(*args)
    return out if rc == 0 else ""


def own_pane(io: IO, procs=None, pid: int | None = None, env=None) -> str:
    """The tmux pane the caller runs in: TMUX_PANE, else the pane whose claude process is an
    ancestor of this process. '' when none."""
    env = os.environ if env is None else env
    procs = io.procs() if procs is None else procs
    parent = {p: pp for p, pp, _ in procs}
    chain, p = set(), pid or os.getpid()
    for _ in range(40):
        if not p or p in chain:
            break
        chain.add(p)
        p = parent.get(p)
    for pane, info in rs.panes(io).items():
        if set(rs.pane_claude_pids(info["pid"], procs)) & chain:
            return pane
    return str(env.get("TMUX_PANE") or "")


def _words(s) -> str:
    return " ".join(str(s or "").split())


# A name with a space is typed whole: `/remote-control The Surveyor` at a pane answered
# "/remote-control is active" and the Claude app's title read "The Surveyor" (seen by the operator,
# Dec 12, 2026; it was refused from Dec 9 while that was unverified). Every reconnect, one word or
# several, is checked the same way: "is active" shows, and the pane's echoed command reads back the
# whole name. Only a name that cannot be typed as one line is refused, before the pane is touched.
UNTYPABLE = "untypable_name"


def typable(name: str) -> str:
    """'' when `/remote-control <name>` may be typed into a pane, else why not."""
    raw = str(name or "")
    if not raw.strip():
        return "the name is empty, so nothing was typed"
    if any(ord(c) < 32 or ord(c) == 127 for c in raw):
        return (f'"{_words(raw)}" holds a line break or control character, so nothing was typed. Bring '
                "it back with a fleet restart, or fix the name in the name map")
    return ""


def needs(rc: str, last: str | None, name: str) -> str:
    """What a session needs: ok | reconnect (Remote Control off) | rename (on, under a
    generated title: the last /remote-control was bare) | named_differently (on, under a
    name someone typed that is not the launch name: left alone, add it to the name map) |
    no_name (no name to give it) | unknown."""
    if not name:
        return "no_name"
    if rc == "disconnected":
        return "reconnect"
    if rc == "active":
        if last is None or _words(last) == _words(name):
            return "ok"
        return "rename" if last == "" else "named_differently"
    return "unknown"


def sessions(io: IO, names: dict | None = None, self_pane: str = "") -> list[dict]:
    """One row per tmux pane that runs claude. No pane text leaves this function."""
    procs = io.procs()
    cmds = {p: c for p, _, c in procs}
    recs = io.records()
    reg = io.registry() if hasattr(io, "registry") else {}
    rows = []
    for pane, info in sorted(rs.panes(io).items(), key=lambda kv: kv[1]["session"]):
        pids = rs.pane_claude_pids(info["pid"], procs)
        if not pids:
            continue
        pid = pids[0]
        rec = recs.get(pid) or {}
        launch = launch_name(cmds.get(pid, ""))
        sid = str(rec.get("sessionId") or "")
        entry = reg.get(sid) if isinstance(reg.get(sid), dict) else None
        name = proper_name(launch, info["session"], names, entry, str(rec.get("name") or ""))
        screen = capture(io, pane)
        scroll = capture(io, pane, history=True)
        rc = ap.rc_state(scroll)
        if rc == "unknown" and rec:
            rc = "active" if rec.get("bridgeSessionId") else "disconnected"
        last = ap.last_rc_command(scroll)
        busy = ap.busy(screen) or str(rec.get("status") or "").lower() in ("busy", "working")
        rows.append({"tmux": info["session"], "pane": pane, "pid": pid,
                     "session_id": str(rec.get("sessionId") or ""), "name": name, "launch_name": launch,
                     "busy": busy, "input": ap.box(screen) if screen else "unknown", "rc": rc,
                     "last_rc": None if last is None else ("/remote-control " + last).strip(),
                     "needs": needs(rc, last, name), "self": pane == self_pane})
    return rows


def status(io: IO, names: dict | None = None, self_pane: str = "") -> dict:
    return {"machine": io.machine(), "account": io.account(), "sessions": sessions(io, names, self_pane)}


def table(st: dict) -> str:
    a = st.get("account") or {}
    out = [f"{st.get('machine')}: {a.get('email') or '(none)'} | {a.get('org') or '(none)'}"]
    if st.get("error"):
        return out[0] + f"  ({st['error']})"
    out.append(f"  {'tmux session':<18}{'name':<16}{'state':<14}{'remote control':<15}needs")
    for r in st.get("sessions") or []:
        state = ("busy" if r["busy"] else "idle") + "/" + r["input"]
        out.append(f"  {r['tmux']:<18}{(r['name'] or '-'):<16}{state:<14}{r['rc']:<15}{r['needs']}"
                   + ("  (you)" if r.get("self") else ""))
    if not st.get("sessions"):
        out.append("  (no tmux pane runs claude)")
    return "\n".join(out)


# ---------------------------------------------------------------- typing, carefully
class Stop(Exception):
    """A step did not see what it expected; nothing more is typed in that pane."""


def _wait(io: IO, pane: str, ok, timeout: float, history: bool = False) -> str | None:
    end = io.now() + timeout
    while True:
        s = capture(io, pane, history=history)
        if s and ok(s):
            return s
        if io.now() >= end:
            return None
        io.sleep(POLL)


def _type(io: IO, pane: str, text: str) -> None:
    """Type a short command and check the box holds exactly it (never Enter otherwise)."""
    if io.tmux("send-keys", "-t", pane, "-l", text)[0] != 0:
        raise Stop("tmux could not type into the pane")
    if _wait(io, pane, lambda s: ap.box_holds_exactly(s, text), TYPE_WAIT) is None:
        raise Stop(f'the box did not show exactly "{text}" after typing; nothing was submitted, '
                   "clear the box by hand")


def _key(io: IO, pane: str, *keys: str) -> None:
    for k in keys:
        if io.tmux("send-keys", "-t", pane, k)[0] != 0:
            raise Stop(f"tmux could not press {k}")
        io.sleep(0.3)


def ready(io: IO, row: dict) -> str:
    """'' when the pane may be typed into now, else why not (busy | unsent_text | menu |
    self). Read twice (restart.quiet_prompt) so a streaming reply is never taken for idle."""
    if row.get("self"):
        return "self"
    screen = capture(io, row["pane"])
    if not screen:
        return "unreadable"
    if ap.busy(screen):
        return "busy"
    st = ap.box(screen)
    if st == "typed":
        return "unsent_text"
    if st != "empty":
        return "menu"
    if not rs.quiet_prompt(row["pane"], screen, io):
        return "busy"
    return ""


def _disconnect(io: IO, pane: str, steps: list) -> None:
    """/remote-control, Up Up, check "Disconnect this session" is selected, Enter. A pane
    that was already off connects on the bare command instead of opening the dialog (its
    notice had not been drawn yet): then it is now on, so the dialog is opened once more."""
    for attempt in (1, 2):
        scroll = capture(io, pane, history=True)
        n_off, n_on = ap.count(scroll, ap.RC_DISCONNECTED), ap.count(scroll, ap.RC_ACTIVE)
        _type(io, pane, "/remote-control")
        _key(io, pane, "Enter")
        steps.append("typed /remote-control")
        hit = _wait(io, pane, lambda s: ap.rc_dialog(capture(io, pane)) or ap.count(s, ap.RC_ACTIVE) > n_on,
                    DIALOG_WAIT, history=True)
        if hit is None:
            raise Stop("the Remote Control dialog did not open (Disconnect this session / Continue)")
        if ap.rc_dialog(capture(io, pane)):
            break
        steps.append("it was off and connected on the bare command; disconnecting that")
        if attempt == 2:
            raise Stop("the Remote Control dialog did not open on the second try")
        if _wait(io, pane, lambda s: ap.box(s) == "empty" and not ap.busy(s), TYPE_WAIT) is None:
            raise Stop("the input box did not come back after connecting")
    _key(io, pane, "Up", "Up")
    if not ap.disconnect_selected(capture(io, pane)):
        _key(io, pane, "Escape")
        raise Stop('the cursor was not on "Disconnect this session" after Up Up; '
                   "pressed Escape, nothing was chosen")
    _key(io, pane, "Enter")
    steps.append("disconnected")
    if _wait(io, pane, lambda s: ap.rc_state(s) == "disconnected"
             and ap.count(s, ap.RC_DISCONNECTED) > n_off, DISCONNECT_WAIT, history=True) is None:
        raise Stop('"Remote Control disconnected" did not show after Disconnect')
    if _wait(io, pane, lambda s: ap.box(s) == "empty", TYPE_WAIT) is None:
        raise Stop("the input box did not come back after Disconnect")


def reconnect_pane(io: IO, row: dict) -> dict:
    """Bring one pane to "/remote-control is active" under row["name"]. Caller checked ready().
    {outcome: done | failed, why, steps}."""
    pane, name = row["pane"], row["name"]
    steps = []
    try:
        why = typable(name)  # before anything is typed: never disconnect what cannot be renamed
        if why:
            raise Stop(why)
        scroll = capture(io, pane, history=True)
        state = ap.rc_state(scroll)
        if state == "unknown":
            state = row.get("rc") or "unknown"
        if state == "active":
            _disconnect(io, pane, steps)
        elif state != "disconnected":
            raise Stop("could not tell whether Remote Control is on in this pane")
        scroll = capture(io, pane, history=True)
        n_on = ap.count(scroll, ap.RC_ACTIVE)
        cmd = f"/remote-control {name}"
        _type(io, pane, cmd)
        _key(io, pane, "Enter")
        steps.append(f"typed {cmd}")
        hit = _wait(io, pane, lambda s: ap.rc_dialog(capture(io, pane)) or (
            ap.rc_state(s) == "active" and ap.count(s, ap.RC_ACTIVE) > n_on), ACTIVE_WAIT, history=True)
        if hit is None:
            raise Stop('"/remote-control is active" did not show')
        if ap.rc_dialog(capture(io, pane)):
            _key(io, pane, "Escape")
            raise Stop("it was still connected (the dialog opened); pressed Escape")
        read = ap.last_rc_command(capture(io, pane, history=True))
        if _words(read) != _words(name):  # the whole name, one word or several
            raise Stop(f'"/remote-control is active" showed, but the pane reads /remote-control {read or ""} '
                       f'instead of {_words(name)}; check the title in the Claude app')
        steps.append(f"checked the pane reads /remote-control {_words(name)}")
        return {"outcome": "done", "steps": steps}
    except Stop as e:
        return {"outcome": "failed", "why": str(e), "steps": steps}


def pick_helper(rows: list[dict], self_row: dict | None, operator: str = "operator") -> dict | None:
    """Who reconnects the caller's own pane: the operator on this Mac, or when the caller IS
    the operator (or the operator is not here) any other idle agent with an empty box."""
    op = operator.casefold()
    caller_is_op = bool(self_row) and (self_row.get("name") or "").casefold() == op
    others = [r for r in rows if not r.get("self") and r.get("session_id")]
    if not caller_is_op:
        hit = next((r for r in others if (r.get("name") or r.get("tmux") or "").casefold() == op), None)
        if hit:
            return hit
    return next((r for r in others if not r["busy"] and r["input"] == "empty"), None)


def handoff_text(row: dict) -> str:
    """The skill's message for the helper agent, for the caller's own pane."""
    t, n = row["tmux"], row["name"]
    return (f"Account switch, last step for me ({t}, {n}). After my current turn ends: check my pane is idle "
            f'(no "esc to interrupt") and the input box is empty (not unsent text). Easiest: run '
            f"`python3 fleet/fleet.py account reconnect --session {t}` (it checks all of this and does the "
            f"sequence). By hand, in tmux session {t}: if Remote Control is on under a wrong name, type "
            f'/remote-control, Up Up, check the cursor is on "Disconnect this session", Enter, wait for '
            f'"Remote Control disconnected."; then type "/remote-control {n}" and Enter. Confirm the pane '
            f'prints "/remote-control is active". Never type mid-turn or over unsent text. Reply to me by '
            f"fleet message with what the pane printed." + _handoff_words())


def _handoff_words() -> str:
    """The owner's own words after the handoff text, when a fleet's extension gives them."""
    words = _ext_text("account.handoff_words", OWNER_HANDOFF_WORDS).strip()
    return f" {ownername.called('The owner')}, Dec 6, 2026: \"{words}\"." if words else ""


def reconnect(io: IO, names: dict | None = None, self_pane: str = "", session: str = "",
              dry_run: bool = False, wait: float = 0.0, force: bool = False, log=_nolog,
              operator: str = "operator", lock_dir=None) -> dict:
    """Reconnect every session of this Mac that needs it (or only `session`: tmux name,
    pane id or session name). {machine, done, skipped, failed, ok, handoff}."""
    rows = sessions(io, names, self_pane)
    if session:
        key = session.casefold()
        rows_t = [r for r in rows if key in (r["tmux"].casefold(), r["pane"].casefold(),
                                             (r["name"] or "").casefold(), r["session_id"].casefold())]
        if not rows_t:
            log("account-reconnect-none", session=session)
            return {"machine": io.machine(), "error": f"no claude session {session} on {io.machine()}"}
    else:
        rows_t = rows
    out = {"machine": io.machine(), "done": [], "skipped": [], "failed": [], "ok": [], "handoff": None,
           "dry_run": dry_run}
    todo = []
    for r in rows_t:
        want = "rename" if force and r["needs"] in ("ok", "named_differently") else r["needs"]
        if want == "ok":
            out["ok"].append(r["tmux"])
            continue
        if want == "named_differently":
            out["skipped"].append({"tmux": r["tmux"], "name": r["name"], "why": want,
                                   "detail": f"it runs as {r['last_rc']}, not {r['name']}; add it to "
                                             'fleet/config.json "account": {"names": {...}} or pass --force'})
            log("account-reconnect-skip", tmux=r["tmux"], name=r["name"], why=want)
            continue
        if want in ("no_name", "unknown"):
            why = ("no Remote Control name in its launch command or the name map" if want == "no_name"
                   else "could not tell whether Remote Control is on")
            out["skipped"].append({"tmux": r["tmux"], "why": want, "detail": why})
            log("account-reconnect-skip", tmux=r["tmux"], name=r["name"], why=want)
            continue
        why = typable(r["name"])
        if why:  # --force too, and the caller's own pane: no handoff to type it either
            out["skipped"].append({"tmux": r["tmux"], "name": r["name"], "why": UNTYPABLE, "detail": why})
            log("account-reconnect-skip", tmux=r["tmux"], name=r["name"], why=UNTYPABLE)
            continue
        if r.get("self"):
            out["handoff"] = {"tmux": r["tmux"], "name": r["name"], "text": handoff_text(r)}
            helper = pick_helper(rows, r, operator)
            out["handoff"]["helper"] = ({"tmux": helper["tmux"], "name": helper["name"],
                                         "session_id": helper["session_id"]} if helper else None)
            log("account-reconnect-self", tmux=r["tmux"], name=r["name"],
                why="the caller's own pane is done by another agent",
                helper=(helper or {}).get("name") or (helper or {}).get("tmux") or "none")
            continue
        todo.append(dict(r, needs=want))
    if dry_run:
        out["would"] = [{"tmux": r["tmux"], "name": r["name"], "needs": r["needs"]} for r in todo]
        log("account-reconnect-plan", count=len(todo), tmux=[r["tmux"] for r in todo])
        return out
    end = io.now() + max(0.0, wait)
    while todo:
        later = []
        for r in todo:
            why = ready(io, r)
            if why:
                later.append((r, why))
                continue
            with ps.pane_lock(r["pane"], timeout=10, lock_dir=lock_dir) as held:
                if not held:
                    later.append((r, "pane_locked"))
                    continue
                log("account-reconnect-start", tmux=r["tmux"], name=r["name"], needs=r["needs"])
                res = reconnect_pane(io, r)
            if res["outcome"] == "done":
                out["done"].append({"tmux": r["tmux"], "name": r["name"]})
                log("account-reconnect-done", tmux=r["tmux"], name=r["name"], steps=res["steps"])
            else:
                out["failed"].append({"tmux": r["tmux"], "name": r["name"], "why": res["why"]})
                log("account-reconnect-failed", tmux=r["tmux"], name=r["name"], why=res["why"])
        todo = [r for r, _ in later]
        if not todo or io.now() >= end:
            for r, why in later:
                out["skipped"].append({"tmux": r["tmux"], "name": r["name"], "why": why,
                                       "detail": "retry later (or pass --wait SECONDS)"})
                log("account-reconnect-skip", tmux=r["tmux"], name=r["name"], why=why)
            break
        io.sleep(RETRY_EVERY)
    return out


# ---------------------------------------------------------------- /login in one pane
def login_start(io: IO, row: dict, log=_nolog) -> dict:
    """Type /login in an idle pane, take the subscription sign-in, and read the sign-in
    link. {ok, link} or {ok: False, why, manual}. The link is returned, never logged."""
    pane, t = row["pane"], row["tmux"]
    manual = (f"Finish by hand: in tmux session {t} on {io.machine()}, the /login screen may be open; "
              "complete the sign-in there (or press Escape and type /login yourself).")
    why = ready(io, row)
    if why:
        return {"ok": False, "why": f"session {t} is not ready ({why})", "manual": ""}
    try:
        _type(io, pane, "/login")
        _key(io, pane, "Enter")
        log("account-login-typed", tmux=t)
        s = _wait(io, pane, lambda x: ap.login_menu(x) or ap.code_prompt(x)
                  or bool(ap.login_link(capture(io, pane, history=True, joined=True))), LOGIN_SCREEN_WAIT)
        if s is None:
            raise Stop('the /login screen was not recognised (no "Select login method", sign-in link or '
                       '"Paste code here" prompt)')
        if ap.login_menu(s):
            if not ap.subscription_selected(s):
                raise Stop('the login menu cursor was not on "Claude account with subscription"')
            _key(io, pane, "Enter")
            log("account-login-method", tmux=t, method="subscription")
        s = _wait(io, pane, lambda x: ap.code_prompt(x)
                  and bool(ap.login_link(capture(io, pane, history=True, joined=True))), LOGIN_LINK_WAIT)
        if s is None:
            raise Stop('the sign-in link and the "Paste code here" prompt did not both show')
        link = ap.login_link(capture(io, pane, history=True, joined=True))
        log("account-login-link", tmux=t, link_len=len(link or ""))
        return {"ok": True, "link": link}
    except Stop as e:
        log("account-login-failed", tmux=t, why=str(e))
        return {"ok": False, "why": str(e), "manual": manual}


def valid_code(code: str) -> bool:
    return bool(code) and len(code) < 600 and "\n" not in code and code.isprintable()


def login_code(io: IO, row: dict, code: str, log=_nolog) -> dict:
    """Paste the owner's code into the /login prompt (through tmux's stdin, never argv) and wait
    for "Login successful". {ok, why}. The code is never logged, stored or returned."""
    pane, t = row["pane"], row["tmux"]
    code = (code or "").strip()
    try:
        if not valid_code(code):
            raise Stop("the code was empty or not one line")
        s = capture(io, pane)
        if not ap.code_prompt(s):
            raise Stop('the "Paste code here" prompt is not showing in that pane any more')
        ok0, bad0 = ap.login_marks(capture(io, pane, history=True))
        buf = f"ao-acct-{secrets.token_hex(4)}"
        if io.tmux_stdin(code, "load-buffer", "-b", buf, "-") != 0:
            raise Stop("tmux could not take the code")
        code = ""  # cleared: from here on only the tmux buffer (deleted by -d) holds it
        if io.tmux("paste-buffer", "-d", "-b", buf, "-t", pane)[0] != 0:
            io.tmux("delete-buffer", "-b", buf)
            raise Stop("tmux could not paste the code")
        io.sleep(0.3)
        _key(io, pane, "Enter")
        log("account-login-code-entered", tmux=t)
        s = _wait(io, pane, lambda x: ap.login_marks(x) != (ok0, bad0), LOGIN_RESULT_WAIT, history=True)
        if s is None:
            raise Stop('neither "Login successful" nor a failure showed')
        ok1, bad1 = ap.login_marks(s)
        if bad1 > bad0 and ok1 == ok0:
            raise Stop("the sign-in failed (the pane shows a login error); start again")
        screen = capture(io, pane)
        if ap.login_continue(screen):
            _key(io, pane, "Enter")
        log("account-login-ok", tmux=t)
        return {"ok": True}
    except Stop as e:
        log("account-login-failed", tmux=t, why=str(e))
        return {"ok": False, "why": str(e)}
    finally:
        code = ""


# ---------------------------------------------------------------- one Mac, in process
class LocalMac:
    """The steps of a switch on this Mac. RemoteMac (fleet.py) has the same methods over ssh."""

    def __init__(self, io: IO, names=None, self_pane: str = "", log=_nolog, operator: str = "operator",
                 lock_dir=None):
        self.io, self.names, self.self_pane, self.log = io, names, self_pane, log
        self.operator, self.lock_dir = operator, lock_dir
        self.name = io.machine()

    def status(self) -> dict:
        return status(self.io, self.names, self.self_pane)

    def _row(self, tmux: str) -> dict | None:
        return next((r for r in sessions(self.io, self.names, self.self_pane) if r["tmux"] == tmux), None)

    def login_start(self, tmux: str) -> dict:
        row = self._row(tmux)
        return login_start(self.io, row, self.log) if row else {"ok": False, "why": f"no session {tmux}"}

    def login_code(self, tmux: str, code: str) -> dict:
        row = self._row(tmux)
        return login_code(self.io, row, code, self.log) if row else {"ok": False, "why": f"no session {tmux}"}

    def reconnect(self, force: bool = False, wait: float = 0.0) -> dict:
        return reconnect(self.io, self.names, self.self_pane, wait=wait, force=force, log=self.log,
                         operator=self.operator, lock_dir=self.lock_dir)

    def settle(self, seconds: float) -> None:
        self.io.sleep(seconds)


# ---------------------------------------------------------------- the code relay
class TtyRelay:
    """A person at this terminal: the link is shown on the terminal, the code read hidden."""

    def __init__(self, tty_path: str = "/dev/tty"):
        self.tty_path = tty_path

    def available(self) -> bool:
        try:
            with open(self.tty_path, "r+"):
                return True
        except OSError:
            return False

    def show(self, link: str, mac: str, tmux: str) -> None:
        with open(self.tty_path, "w") as tty:
            tty.write(f"\nSign in to the NEW Claude account for {mac} (session {tmux}).\n"
                      f"Open this link, sign in, then copy the code it shows:\n\n{link}\n\n")

    def code(self, timeout: float = CODE_WAIT) -> str | None:
        with open(self.tty_path, "r+") as tty:
            try:
                return getpass.getpass("Paste the code (hidden): ", stream=tty) or None
            except (EOFError, KeyboardInterrupt):
                return None

    def clear(self) -> None:
        pass


class FileRelay:
    """The waiting sign-in sits in this Mac's private folder until someone answers it:
    `fleet.py account code <id>` at a terminal here (shows the link, reads the code hidden),
    or later the phone card (second step, not built yet). The request file (0600) holds the
    link, never the code. The code comes through a named pipe (0600), so it is never at rest
    on disk; both are removed when the switch ends."""

    def __init__(self, folder: Path, io: IO | None = None):
        self.folder = folder
        self.id = secrets.token_hex(4)
        self.io = io
        self._fd = None

    @property
    def request(self) -> Path:
        return self.folder / f"login-{self.id}.json"

    @property
    def pipe(self) -> Path:
        return self.folder / f"login-{self.id}.pipe"

    def show(self, link: str, mac: str, tmux: str) -> None:
        self.folder.mkdir(parents=True, exist_ok=True)
        os.chmod(self.folder, 0o700)
        os.mkfifo(self.pipe, 0o600)
        self._fd = os.open(self.pipe, os.O_RDONLY | os.O_NONBLOCK)  # open before anyone can answer
        fd = os.open(self.request, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(json.dumps({"id": self.id, "mac": mac, "tmux": tmux, "link": link, "at": time.time()}))
        print(f"Waiting for the sign-in code for {mac}. At a terminal on the Mac that runs this switch, "
              f"run: python3 fleet/fleet.py account code {self.id}", file=sys.stderr, flush=True)

    def code(self, timeout: float = CODE_WAIT) -> str | None:
        now = self.io.now if self.io else time.monotonic
        sleep = self.io.sleep if self.io else time.sleep
        end, got = now() + timeout, b""
        while now() < end and self._fd is not None:
            try:
                chunk = os.read(self._fd, 1024)
            except BlockingIOError:
                chunk = b""
            got += chunk
            if b"\n" in got:
                c = got.split(b"\n", 1)[0].decode("utf-8", "replace").strip()
                got = b""
                return c or None
            sleep(0.5)
        return None

    def clear(self) -> None:
        if self._fd is not None:
            try:
                os.close(self._fd)
            except OSError:
                pass
            self._fd = None
        for p in (self.request, self.pipe):
            try:
                p.unlink()
            except OSError:
                pass


def answer_waiting(folder: Path, rid: str, tty_path: str = "/dev/tty") -> dict:
    """`fleet.py account code <id>`: show the waiting link on this terminal, read the code
    hidden, and hand it to the waiting switch through its pipe (never a file)."""
    rid = re.sub(r"[^0-9a-f]", "", rid or "")
    req = folder / f"login-{rid}.json"
    try:
        d = json.loads(req.read_text())
    except (OSError, ValueError):
        return {"ok": False, "why": f"no waiting sign-in {rid} on this Mac"}
    r = TtyRelay(tty_path)
    if not r.available():
        return {"ok": False, "why": "this needs a terminal (the code is read hidden)"}
    r.show(d.get("link") or "", d.get("mac") or "", d.get("tmux") or "")
    c = (r.code() or "").strip()
    if not valid_code(c):
        return {"ok": False, "why": "no code given"}
    return give_code(folder, rid, c)


def give_code(folder: Path, rid: str, code: str) -> dict:
    """Write the code into the waiting switch's pipe. Fails (never blocks) when no switch
    is waiting. Also what the phone card's endpoint will call (second step)."""
    try:
        fd = os.open(folder / f"login-{rid}.pipe", os.O_WRONLY | os.O_NONBLOCK)
    except OSError:
        return {"ok": False, "why": "the switch is no longer waiting for a code"}
    try:
        os.write(fd, (code.strip() + "\n").encode())
    finally:
        os.close(fd)
    return {"ok": True, "id": rid}


# ---------------------------------------------------------------- the switch, one Mac
def preflight(st: dict, session: str = "") -> dict:
    """Quiet check and plan. {ok, why, busy, affected, login_session}."""
    rows = st.get("sessions") or []
    busy = [r["tmux"] for r in rows if not r.get("self") and r["busy"]]
    affected = [{"tmux": r["tmux"], "name": r["name"] or "(no name)"} for r in rows]
    # A name typed by hand that the name map does not hold comes back as the launch name.
    who = ownername.called("the owner")
    warn = [f"{r['tmux']} runs as {r['last_rc']} but comes back as /remote-control {r['name']}; add it to "
            f'fleet/config.json "account": {{"names": {{...}}}} first if the typed name is the one {who} uses'
            for r in rows if r["needs"] == "named_differently"]
    warn += [f"{r['tmux']} has no Remote Control name; it will not be reconnected" for r in rows
             if r["needs"] == "no_name"]
    warn += [f"{r['tmux']} will not be reconnected: {typable(r['name'])}" for r in rows
             if r["needs"] != "no_name" and typable(r["name"])]
    out = {"ok": False, "machine": st.get("machine"), "account": st.get("account"), "busy": busy,
           "affected": affected, "warnings": warn, "after": after_list(), "login_session": ""}
    if st.get("error"):
        return dict(out, why=st["error"])
    if busy:
        return dict(out, why="not quiet: " + ", ".join(busy) + " mid-turn; try again when they are idle")
    cands = [r for r in rows if not r.get("self") and not r["busy"] and r["input"] == "empty"]
    if session:
        cands = [r for r in cands if r["tmux"] == session]
    if not cands:
        return dict(out, why="no idle session with an empty box to type /login into"
                    + (f" (asked for {session})" if session else ""))
    return dict(out, ok=True, why="", login_session=cands[0]["tmux"])


def switch(mac, relay, expect: str, log=_nolog, session: str = "", settle: float = SETTLE_AFTER_LOGIN,
           say=lambda s: None, plan_only: bool = False) -> dict:
    """The guided swap on one Mac. Every outcome says what happened and, on a stop, what to
    do by hand. The owner's code passes through `relay` and login_code only. plan_only: the
    preflight alone (state "plan"), nothing typed."""
    st = mac.status()
    pre = preflight(st, session)
    log("account-switch-preflight", target=mac.name, ok=pre["ok"], why=pre.get("why"),
        busy=pre["busy"], sessions=len(pre["affected"]), warnings=len(pre["warnings"]))
    for w in pre["warnings"]:
        say(f"{mac.name}: warning: {w}")
    out = {"machine": mac.name, "preflight": pre, "state": "stopped"}
    if not pre["ok"]:
        return dict(out, why=pre["why"])
    if plan_only:
        return dict(out, state="plan", why=f"would type /login in {pre['login_session']}; "
                    f"{len(pre['affected'])} sessions reconnect afterwards")
    before = (st.get("account") or {}).get("email") or ""
    if expect and before.casefold() == expect.casefold():
        log("account-switch-already", target=mac.name)
        return dict(out, state="already", why=f"{mac.name} is already signed in as {expect}")
    tmux = pre["login_session"]
    say(f"{mac.name}: starting /login in {tmux}")
    r = mac.login_start(tmux)
    if not r.get("ok"):
        return dict(out, why=r.get("why"), manual=r.get("manual"))
    try:
        relay.show(r["link"], mac.name, tmux)
        say(f"{mac.name}: sign-in link delivered; waiting for the code")
        log("account-switch-link-delivered", target=mac.name, tmux=tmux, relay=type(relay).__name__)
        code = relay.code()
        if not code:
            log("account-switch-no-code", target=mac.name, tmux=tmux)
            return dict(out, why="no code came back in time",
                        manual=f"In tmux session {tmux} on {mac.name}, paste the code by hand, or press "
                               "Escape there to cancel the sign-in.")
        res = mac.login_code(tmux, code)
        code = None
    finally:
        relay.clear()
    if not res.get("ok"):
        return dict(out, why=res.get("why"),
                    manual=f"Look at tmux session {tmux} on {mac.name}; finish /login there by hand.")
    now = (mac.status().get("account") or {})
    if expect and (now.get("email") or "").casefold() != expect.casefold():
        log("account-switch-wrong-account", target=mac.name)
        return dict(out, state="wrong_account", why=f"signed in, but as {now.get('email') or '(none)'}, "
                    f"not {expect}. Run the switch again and sign in to {expect}.", account=now)
    log("account-switch-signed-in", target=mac.name, org=now.get("org"))
    say(f"{mac.name}: signed in as {now.get('email')}; reconnecting Remote Control")
    mac.settle(settle)
    rec = mac.reconnect(force=True)
    final = mac.status()
    check = next((r for r in final.get("sessions") or []
                  if any(d["tmux"] == r["tmux"] for d in rec.get("done") or [])), None)
    verified = bool(check) and check["rc"] == "active" and check["last_rc"] == f"/remote-control {check['name']}"
    log("account-switch-done", target=mac.name, done=len(rec.get("done") or []),
        failed=len(rec.get("failed") or []), skipped=len(rec.get("skipped") or []), verified=verified)
    return dict(out, state="switched", account=now, reconnect=rec,
                verified={"tmux": (check or {}).get("tmux"), "ok": verified}, after=after_list())
