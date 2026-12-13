#!/usr/bin/env python3
"""Report-only log of every agent's web use (L-260, stage 1, 2026-12-13).

The owner decided on 2026-12-12 that outside reading is siloed in one agent, the Web Researcher,
but twice said he is not sure how far that should reach ([the owner's words, omitted]). So before
anything is taken from any agent, this counts what agents actually read from the web, so a
decision can rest on real numbers.

A Claude Code PostToolUse hook (native: Claude Code hands the hook the tool name, its input, the
session id, the folder and, inside a sub-agent, agent_id), wired in ~/.claude/settings.json
with the matcher in MATCHER. For each call it appends ONE line to
~/.agentoperator/fleet/web-use.jsonl: time, session, folder, sub-agent id and type, tool, kind
(fetch, search, browser, curl, wget, yt-dlp) and the host. Never a query, a URL path, a command
or any page text: a search query can hold private words, and a host is enough to count.

It changes nothing, blocks nothing and says nothing: it always exits 0 with no output (Claude
Code then carries on exactly as without it), takes nothing from any agent and raises no prompt
or dialog. Stdlib only, run isolated (`python3 -I -S`), no network, no Keychain; any error is
silence. A Bash call that names no fetcher returns before anything is written.

  python3 fleet/webuse.py                  the hook itself (reads the hook JSON on stdin)
  python3 fleet/webuse.py install [--dry-run]    wire it (idempotent; run by every deploy)
  python3 fleet/webuse.py uninstall        unwire it (a backup of settings.json is kept)

The per-agent sums are `fleet.py web-use` (every Mac) in fleet.py, which reads this log.
"""

import json
import os
import re
import sys
import time
from pathlib import Path

MARK = "webuse.py"  # how an installed entry is recognised (and never added twice)
MATCHER = ("WebFetch|WebSearch|Bash|mcp__claude-in-chrome__.*|"
           "mcp__.*(playwright|puppeteer|browser|chrome-devtools).*")
LOG_MAX_BYTES = 20 * 1024 * 1024   # one older copy (.1) is kept past this
FETCHERS = re.compile(r"(?:^|[\s;&|(`/])(curl|wget|yt-dlp|youtube-dl)(?=\s)")
URL_HOST = re.compile(r"https?://([A-Za-z0-9.-]+)")


def log_path() -> Path:
    base = os.environ.get("AGENTOPERATOR_HOME") or str(Path.home() / ".agentoperator")
    return Path(base) / "fleet" / "web-use.jsonl"


def _host(url) -> str:
    m = URL_HOST.match(str(url or "").strip())
    return m.group(1).lower().rstrip(".")[:120] if m else ""


def classify(tool: str, tool_input) -> tuple:
    """(kind, host) for one tool call, or ("", "") when it is not web use."""
    ti = tool_input if isinstance(tool_input, dict) else {}
    if tool == "WebFetch":
        return "fetch", _host(ti.get("url"))
    if tool == "WebSearch":
        return "search", ""
    if tool == "Bash":
        cmd = str(ti.get("command") or "")
        m = FETCHERS.search(cmd)
        if not m:
            return "", ""
        kind = "yt-dlp" if m.group(1) == "youtube-dl" else m.group(1)
        hosts = [h.lower() for h in URL_HOST.findall(cmd)]
        return kind, (hosts[0][:120] if hosts else "")
    if tool.startswith("mcp__") and re.search(r"chrome|playwright|puppeteer|browser", tool):
        return "browser", _host(ti.get("url"))
    return "", ""


def record(event: dict, now: float = 0.0) -> dict:
    """The log line for one hook event, or {} when the call is not web use."""
    tool = str(event.get("tool_name") or "")
    kind, host = classify(tool, event.get("tool_input"))
    if not kind:
        return {}
    row = {"t": round(now or time.time(), 1), "sid": str(event.get("session_id") or "")[:64],
           "cwd": str(event.get("cwd") or "")[:300], "tool": tool[:80], "kind": kind, "host": host}
    if event.get("agent_id"):
        row["sub"] = str(event.get("agent_id"))[:64]
        row["sub_type"] = str(event.get("agent_type") or "")[:60]
    return row


def append(row: dict, path: Path = None) -> None:
    path = path or log_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        if path.stat().st_size > LOG_MAX_BYTES:
            os.replace(path, path.with_name(path.name + ".1"))
    except OSError:
        pass
    with path.open("a") as f:  # one short line per write: appends from many sessions do not interleave
        f.write(json.dumps(row, separators=(",", ":")) + "\n")


def hook(stdin=None) -> None:
    try:
        event = json.loads((stdin or sys.stdin).read() or "{}")
        row = record(event) if isinstance(event, dict) else {}
        if row:
            append(row)
    except Exception:  # noqa: BLE001  report only: never in the agent's way
        pass


# ---- wiring (the same place fleet/install.sh wires the fleet's other hooks) ----

def _settings_path() -> Path:
    return Path.home() / ".claude" / "settings.json"


def hook_command(fleet_dir: str) -> str:
    script = f"{fleet_dir}/webuse.py"
    return f'[ -f "{script}" ] && python3 -I -S "{script}" || true'


def _installed(settings: dict) -> bool:
    entries = ((settings.get("hooks") or {}).get("PostToolUse") or [])
    return any(MARK in str(h.get("command", "")) for e in entries if isinstance(e, dict)
               for h in (e.get("hooks") or []) if isinstance(h, dict))


def install(dry: bool = False, fleet_dir: str = "", path: Path = None) -> str:
    """Add the PostToolUse entry once. Every other setting is kept; a settings file that does not
    parse is left alone (never overwritten). Returns one status line."""
    path = path or _settings_path()
    fleet_dir = fleet_dir or str(Path(__file__).resolve().parent)
    try:
        settings = json.loads(path.read_text()) if path.exists() else {}
    except (OSError, ValueError):
        return f"web use log: {path} does not read as JSON; left alone"
    if not isinstance(settings, dict) or not isinstance(settings.get("hooks", {}), dict):
        return f"web use log: {path} has an unexpected shape; left alone"
    if _installed(settings):
        return "web use log: already in place"
    if dry:
        return f"web use log: would wire PostToolUse in {path}"
    entries = settings.setdefault("hooks", {}).setdefault("PostToolUse", [])
    entries.append({"matcher": MATCHER,
                    "hooks": [{"type": "command", "command": hook_command(fleet_dir), "timeout": 5}]})
    _write(path, settings)
    return "web use log: wired"


def uninstall(path: Path = None) -> str:
    path = path or _settings_path()
    try:
        settings = json.loads(path.read_text())
    except (OSError, ValueError):
        return "web use log: nothing to remove"
    if not isinstance(settings, dict) or not _installed(settings):
        return "web use log: not wired"
    hooks = settings["hooks"]
    kept = [e for e in hooks["PostToolUse"]
            if not (isinstance(e, dict) and any(MARK in str(h.get("command", ""))
                                                for h in (e.get("hooks") or []) if isinstance(h, dict)))]
    if kept:
        hooks["PostToolUse"] = kept
    else:
        del hooks["PostToolUse"]
    _write(path, settings)
    return "web use log: removed"


def _write(path: Path, settings: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        bak = path.with_name(f"settings.json.bak-webuse-{time.strftime('%Y%m%d-%H%M%S')}")
        bak.write_text(path.read_text())
    tmp = path.with_name(path.name + f".tmp.{os.getpid()}")
    tmp.write_text(json.dumps(settings, indent=2) + "\n")
    os.replace(tmp, path)


if __name__ == "__main__":
    args = sys.argv[1:]
    if args[:1] == ["install"]:
        print(install(dry="--dry-run" in args))
    elif args[:1] == ["uninstall"]:
        print(uninstall())
    else:
        hook()
    sys.exit(0)
