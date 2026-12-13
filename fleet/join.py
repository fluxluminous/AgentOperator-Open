"""fleet.py join: open a terminal view on every agent in the fleet, read from the fleet at
run time (the owner, 2026-12-10: [the owner's words, omitted]
).

This module is the pure part: which agents, where, in what order, and the exact command each
tab runs. fleet.py gathers the facts (each Mac's `fleet.py join-rows`) and does the opening.
Nothing here starts an agent; an agent whose session is not running is listed and skipped.
The one exception is the operator, which the owner asked to always get a tab that brings it back
(2026-11-10, I-entry in docs/features/fleet.md): its tab runs `fleet.py revive` on its own Mac
if it is down, the same call launchd makes every five minutes there.

Attaching is `tmux -u attach -t =SESSION` (no -d, no -r, as the old join-orchestrator), so
other clients are never detached; -u only says the terminal is UTF-8.

Tab names (the owner, 2026-12-10): each tab shows the name he knows the agent by, as the voice app
shows it, plus " · <Mac>" when the agent is not on the Mac he runs this on (display_name,
with_mac), and tmux keeps sending that name as the terminal title (titles_script).
"""

from __future__ import annotations

import shlex

OPERATOR_REVIVE = ("PATH=$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH "
                   "python3 $HOME/code/AgentOperator/fleet/fleet.py revive >/dev/null")


def _cf(s) -> str:
    return str(s or "").strip().casefold()


def tmux_title(title: str) -> str:
    """A title as a literal tmux format string: "#" doubled so tmux shows it as typed."""
    return str(title).replace("#", "##")


def titles_script(tmux: str, session: str, title: str) -> str:
    """Make tmux itself keep the tab named (the owner, 2026-12-10: [the owner's words, omitted]
    ).

    Claude Code sets the terminal title with escape sequences ("✳ <name>", the task); inside
    tmux those only set the pane's title and never reach iTerm or Terminal. What reaches them
    is tmux's own title, sent when set-titles is on and sent again whenever it changes, so tmux
    is the last writer. Both are session options (`-t =SESSION:`), set every time (idempotent:
    the same value changes nothing), so an old value from a launcher ("OperatorLab",
    or a folder's name) is corrected. They apply to every client attached to that session, which
    is the point: any terminal on it shows the same name. Nothing else changes: not the window
    name (the voice bridge reads window names), not the global options."""
    t = shlex.quote(f"={session}:")
    return (f"{tmux} set -q -t {t} set-titles on 2>/dev/null; "
            f"{tmux} set -q -t {t} set-titles-string {shlex.quote(tmux_title(title))} 2>/dev/null")


def attach_cmd(tmux: str, session: str) -> str:
    """`-u`: the terminal is UTF-8 (iTerm and Terminal are), so a name such as "OKRbot · goldmac"
    reaches the tab as written even over an ssh with no locale set. No -d, no -r: nobody else
    attached is detached or made read-only."""
    return f"{tmux} -u attach -t {shlex.quote('=' + session)}"


def ensure_script(tmux: str, session: str, title: str, create: str) -> str:
    """The operator's tab: start it if missing, attach, and if it dies while attached bring
    it back and re-attach. A manual detach ends the tab. Gives up after 5 failed starts."""
    t = shlex.quote("=" + session)
    say = lambda m: f"echo {shlex.quote(f'join: {title} {m}')}"  # noqa: E731
    return (
        f"up(){{ {tmux} has-session -t {t} 2>/dev/null; }}; n=0; "
        f"while [ $n -lt 5 ]; do up || {{ {say('not running, starting it...')}; {create}; }}; "
        f"if up; then n=0; {titles_script(tmux, session, title)}; {attach_cmd(tmux, session)}; up && exit; "
        f"{say('ended, bringing it back...')}; sleep 3; "
        f"else n=$((n+1)); sleep 5; fi; done; {say('could not be started')}; sleep 60"
    )


def tab_command(row: dict) -> str:
    """The shell line a tab runs for one row: attach locally, or ssh to its Mac and attach."""
    tmux = row.get("tmux") or "tmux"
    session, title = row["session"], row["title"]
    if row.get("ensure"):
        inner = ensure_script(tmux, session, title, row["ensure"])
    else:
        inner = f"{titles_script(tmux, session, title)}; {attach_cmd(tmux, session)}"
    if row.get("local"):
        return f"exec /bin/bash -c {shlex.quote(inner)}"
    return f"exec ssh -t {shlex.quote(row['ssh'])} {shlex.quote('bash -lc ' + shlex.quote(inner))}"


TITLE_MAX = 40  # about what a tab shows; a longer name is cut
SEP = " · "  # " · " between the name and the Mac
_MARKS = "✳✱·*- "  # Claude's spinner mark and stray separators at the start


def clean_title(s) -> str:
    """One line a tab can show: control characters and backslashes removed (iTerm reads
    a backslash-paren in a tab title as a variable), Claude's leading spinner mark dropped,
    spaces collapsed, cut to TITLE_MAX."""
    t = "".join((ch if ch.isprintable() else " ") for ch in str(s or "") if ch != "\\")
    t = " ".join(t.split()).lstrip(_MARKS).strip()
    return t[:TITLE_MAX].rstrip()


def _slug(s) -> str:
    return "".join(ch for ch in str(s or "").casefold() if ch.isalnum())


def app_name(app_rows, persona: str, machine: str) -> tuple:
    """(name, nicknames) the voice app shows for this persona on this Mac, from the bridge's
    session list (/api/sessions); ("", []) when the app does not list it live."""
    hits = [r for r in app_rows or () if isinstance(r, dict) and r.get("live")
            and _cf(r.get("persona")) == _cf(persona) and _cf(r.get("machine")) == _cf(machine)]
    if not hits:
        return "", []
    hits.sort(key=lambda r: r.get("persona_main") is False)  # the persona's own session first
    r = hits[0]
    return clean_title(r.get("name")), [n for n in (clean_title(x) for x in r.get("nicknames") or []) if n]


def display_name(row: dict, app_rows=None) -> tuple:
    """(name, where it came from) for a tab: the name the owner knows the agent by.

    1. "app": the voice app's name for it, what he sees on the phone ("The Surveyor");
    2. "mac": its own Mac's expected name (join-rows "display": that Mac's name map,
       fleet/config.json account.names, else the registry "title" the revive pass keeps),
       for when the app cannot be reached or does not list it;
    3. "nickname": its first nickname in the app, when the app lists it with no usable name;
    4. "persona": the persona name. A config extra keeps its tmux session name ("session")."""
    if row.get("extra"):
        return clean_title(row.get("name")) or row.get("session") or "", "session"
    name, nicks = app_name(app_rows, row.get("name"), row.get("machine"))
    if _slug(name):
        return name, "app"
    own = clean_title(row.get("display"))
    if _slug(own):
        return own, "mac"
    if nicks:
        return nicks[0], "nickname"
    return clean_title(row.get("name")) or row.get("session") or "", "persona"


def with_mac(name: str, machine: str, local: bool) -> str:
    """The Mac goes after the name when the agent is not on the Mac he is sitting at, unless
    the name already says it ("TideOS (Blue Mac)", "tideos greenmac")."""
    if local or not machine or _slug(machine) in _slug(name):
        return name
    return f"{name}{SEP}{machine}"


def _split_names(values) -> set:
    out = set()
    for v in values or ():
        out |= {_cf(x) for x in str(v).split(",") if x.strip()}
    return out


def build(here: dict, remotes: list, cfg: dict = None, operator: dict = None,
          pins: list = None, only=None, machine: str = "", app_rows: list = None) -> dict:
    """The join plan.

    here:     this Mac's join-rows answer {"machine", "tmux", "rows": [...], "sessions": [...]}.
    remotes:  [{"host": registry name, "ssh": target, "answer": join-rows answer or {"error"}}].
    cfg:      fleet config "join" block: skip [names], order [names], extra ["mac:session"],
              ensure_operator (default true).
    operator: operator.json {"machine", "persona"}.
    pins:     persona names in the app's pinned order (may be empty).
    only:     names to keep (others dropped from the plan entirely).
    machine:  keep only this Mac (registry name or the Mac's own name).
    app_rows: the voice app's session list (bridge /api/sessions): the names he knows them by.

    Returns {"open": [row...], "skipped": [row...], "unreachable": [{"host", "error"}]}; each
    row is {name, machine, session, title, title_from, local, ssh, tmux, command, why?}."""
    cfg = cfg or {}
    operator = operator or {}
    skip = _split_names(cfg.get("skip"))
    want = _split_names(only)
    op_mac, op_name = _cf(operator.get("machine")), _cf(operator.get("persona") or "operator")
    ensure_op = cfg.get("ensure_operator", True) is not False
    here_mac = _cf(here.get("machine"))

    macs = [{"machine": here.get("machine") or "", "local": True, "ssh": "",
             "answer": here, "host": here.get("machine") or ""}]
    seen = {here_mac}
    unreachable = []
    for r in remotes:
        ans = r.get("answer") or {}
        if ans.get("error") or not isinstance(ans.get("rows"), list):
            if _cf(r.get("host")) not in seen:
                unreachable.append({"host": r.get("host"), "error": str(ans.get("error") or "no answer")})
            continue
        name = _cf(ans.get("machine") or r.get("host"))
        if name in seen:  # two registry names for one Mac, or this Mac listed by its own name
            continue
        seen.add(name)
        macs.append({"machine": ans.get("machine") or r.get("host"), "local": False,
                     "ssh": r.get("ssh") or r.get("host"), "answer": ans, "host": r.get("host")})
    if machine:
        m = _cf(machine)
        macs = [x for x in macs if m in (_cf(x["machine"]), _cf(x["host"]))]
        unreachable = [u for u in unreachable if _cf(u["host"]) == m]

    rows = []
    for mac in macs:
        ans = mac["answer"]
        for a in ans.get("rows") or []:
            rows.append({"name": a.get("name") or a.get("session") or "", "machine": mac["machine"],
                         "session": a.get("session") or "", "running": bool(a.get("running")),
                         "why": a.get("why") or "", "display": a.get("display") or "",
                         "local": mac["local"], "ssh": mac["ssh"],
                         "tmux": ans.get("tmux") or "tmux"})
        live = set(ans.get("sessions") or [])
        for x in cfg.get("extra") or []:  # "mac:session": a session the fleet does not run
            mname, _, sess = str(x).partition(":")
            if sess and _cf(mname) in (_cf(mac["machine"]), _cf(mac["host"])):
                rows.append({"name": sess, "machine": mac["machine"], "session": sess,
                             "running": sess in live, "why": "" if sess in live else "not running",
                             "local": mac["local"], "ssh": mac["ssh"], "tmux": ans.get("tmux") or "tmux",
                             "extra": True})

    for r in rows:
        shown, r["title_from"] = display_name(r, app_rows)
        r["title"] = with_mac(shown, r["machine"], r["local"])
    titles = [_cf(r["title"]) for r in rows]
    for r in rows:  # two tabs never look alike: the Mac tells them apart
        if titles.count(_cf(r["title"])) > 1 and _slug(r["machine"]) not in _slug(r["title"]):
            r["title"] = f"{r['title']}{SEP}{r['machine']}"
    for r in rows:
        r["operator"] = (_cf(r["name"]) == op_name and _cf(r["machine"]) == op_mac and not r.get("extra"))

    if want:
        rows = [r for r in rows if _cf(r["name"]) in want or _cf(r["session"]) in want]

    pin_rank = {}
    for i, p in enumerate(list(pins or []) + list(cfg.get("order") or [])):
        pin_rank.setdefault(_cf(p), i)
    rows.sort(key=lambda r: (0 if r["operator"] else 1,
                             pin_rank.get(_cf(r["name"]), len(pin_rank)), _cf(r["name"]), _cf(r["machine"])))

    opened, skipped = [], []
    for r in rows:
        if _cf(r["name"]) in skip and _cf(r["name"]) not in want:
            r["why"] = "left out by config (join.skip)"
            skipped.append(r)
            continue
        if r["operator"] and ensure_op:
            r["session"] = r["session"] or f"so-{r['name']}"
            r["ensure"] = OPERATOR_REVIVE
            if not r["running"]:
                r["why"] = "not running; its tab starts it (fleet.py revive)"
        elif not r["running"]:
            r["why"] = r["why"] or "not running"
            skipped.append(r)
            continue
        r["command"] = tab_command(r)
        opened.append(r)
    return {"open": opened, "skipped": skipped, "unreachable": unreachable}


def dry_run_lines(plan: dict, app: str, layout: str) -> list:
    """What --dry-run prints: a header, one line per agent (persona, Mac, session, the tab's
    Title, the command), then the skipped and the unreachable."""
    out = [f"Would open {len(plan['open'])} {'tab' if layout == 'tabs' else 'window'}(s) in {app}:"]
    rows = plan["open"] + plan["skipped"]
    wn = max([len(r["name"]) for r in rows] + [5]) + 1
    ws = max([len(r["session"] or "-") for r in rows] + [7]) + 1
    wt = max([len(r.get("title") or "") for r in rows] + [5]) + 1
    out.append(f"  {'Agent':<{wn}} {'Mac':<10} {'Session':<{ws}} {'Title':<{wt}} Command")
    for r in plan["open"]:
        note = f"   ({r['why']})" if r.get("why") else ""
        out.append(f"  {r['name']:<{wn}} {r['machine']:<10} {r['session']:<{ws}} {r['title']:<{wt}} "
                   f"{r['command']}{note}")
    for r in plan["skipped"]:
        out.append(f"  skip {r['name']:<{wn}} {r['machine']:<10} {r['session'] or '-':<{ws}} "
                   f"{r.get('title') or '':<{wt}} {r['why']}")
    for u in plan["unreachable"]:
        out.append(f"  unreachable {u['host']}: {u['error']}")
    return out


def _as(s: str) -> str:
    return s.replace("\\", "\\\\").replace('"', '\\"')


def applescript(plan_rows: list, app: str, layout: str) -> str:
    """The osascript for opening the rows. iTerm: tabs in one new window, or one window each.
    Terminal: one window each through Terminal's own `do script` (only Terminal is told
    anything); tabs in Terminal need System Events (a keystroke), which asks for Automation
    and Accessibility the first time.

    The name is set in every place the app may show it, all the same text, so whichever one
    it shows is right: iTerm's session name and its tab title (the tab's own title, as Edit
    Tab Title sets it, which a program's title sequences do not replace and which drops the
    job name such as "(ssh)"), or Terminal's custom title with the shell path, device, size
    and profile name left out; and inside, tmux's set-titles (titles_script), which re-sends
    the same name whenever anything changes it. The tab-title lines are in `try`, so an app
    version without one of those properties still opens every tab."""
    if app == "iTerm":
        lines = ['tell application "iTerm"', "    activate"]
        for i, r in enumerate(plan_rows):
            name, cmd = _as(r["title"]), _as(r["command"])
            if i == 0 or layout == "windows":
                lines += ["    set w to (create window with default profile)"]
            else:
                lines += ["    tell w", "        create tab with default profile", "    end tell"]
            lines += ["    tell current session of w",
                      f'        set name to "{name}"', f'        write text "{cmd}"', "    end tell",
                      "    try", f'        set title of current tab of w to "{name}"', "    end try"]
        lines.append("end tell")
        return "\n".join(lines)
    lines = ['tell application "Terminal" to activate']
    for i, r in enumerate(plan_rows):
        name, cmd = _as(r["title"]), _as(r["command"])
        if i > 0 and layout == "tabs":
            lines += ['tell application "System Events" to tell process "Terminal" to keystroke "t" using command down',
                      "delay 0.3",
                      'tell application "Terminal"', f'    set t to do script "{cmd}" in front window']
        else:
            lines += ['tell application "Terminal"', f'    set t to do script "{cmd}"']
        lines += [f'    set custom title of t to "{name}"',
                  "    try",
                  "        set title displays custom title of t to true",
                  "        set title displays shell path of t to false",
                  "        set title displays device name of t to false",
                  "        set title displays window size of t to false",
                  "        set title displays settings name of t to false",
                  "    end try",
                  "end tell"]
    return "\n".join(lines)
