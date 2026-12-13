"""channels: a restart keeps a session's channel plugins (Telegram, iMessage, Discord).

Why this exists (proved 2026-11-12, OKRbot lost Telegram and iMessage on a restart):
Claude Code keeps one failure cache per Mac, ~/.claude/mcp-needs-auth-cache.json. When a
plugin's stdio server fails to start in ANY session, it writes {timestamp, id} under the key
"plugin:<plugin>:<server>", and every session that starts in the next 15 minutes skips that
plugin ("recent failure cached"). The id is a hash of the plugin config, which is the same
for every session, so a scratch session with no bot token (its server exits) blocks the bot
that has one. A restarted bot then comes back without its channel, silently.

So restart (restart.py) does three things with this module:
- before: which channel plugins the session needs (named in --channels, or running as its
  servers now), and whether the cache file can be read and written (refuse if not);
- just before relaunch: back up the cache and remove only those plugins' fresh entries;
- after: check each one runs again as a child of the new process, and say which did not.

No I/O beyond the cache file it is given and the process table restart's IO reads.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import time
from pathlib import Path

CACHE = Path.home() / ".claude" / "mcp-needs-auth-cache.json"
FAIL_TTL = 15 * 60.0  # Claude Code's skip window for a failed plugin server (900000 ms)
SKEW = 60.0           # an entry stamped this far in the future still counts (the CLI's rule)
CHANNEL_WAIT = 45.0   # seconds for the new process's plugin servers to appear
SETTLE = 3.0          # a server without its token exits within this; check once more after it
LABELS = {"imessage": "iMessage", "telegram": "Telegram", "discord": "Discord"}

_PLUGIN_ROOT = re.compile(r"(/\S*?/plugins/cache/[^/\s]+/([^/\s]+)/[^/\s]+)")


def label(name: str) -> str:
    return LABELS.get(name, name[:1].upper() + name[1:])


def named(line: str) -> set[str]:
    """Plugins the launch line names in --channels: "plugin:telegram@mkt" gives "telegram"."""
    words = (line or "").split()
    out: set[str] = set()
    on = False
    for w in words:
        if w.startswith("--channels"):
            on = True
            if "=" in w:
                w = w.split("=", 1)[1]
            else:
                continue
        elif w.startswith("-"):
            on = False
        if on:
            for part in w.split(","):
                m = re.match(r"^plugin:([A-Za-z0-9_.-]+)(?:@\S+)?$", part)
                if m:
                    out.add(m.group(1))
    return out


CHANNEL_FORM = re.compile(r"plugin:[\w.-]+@[\w.-]+|server:[\w.-]+")  # same rule as fleet's _channels_flag


def values(line: str) -> list[str]:
    """The --channels values of a launch line, in order, as written
    ("plugin:telegram@claude-plugins-official", "server:x"). Only the forms fleet itself
    passes (CHANNEL_FORM); anything else in the flag is left out."""
    out: list[str] = []
    on = False
    for w in (line or "").split():
        if w.startswith("--channels"):
            on = True
            if "=" not in w:
                continue
            w = w.split("=", 1)[1]
        elif w.startswith("-"):
            on = False
        if on:
            out += [p for p in w.split(",") if CHANNEL_FORM.fullmatch(p) and p not in out]
    return out


def server_key(name: str) -> str:
    """The MCP server name `/mcp reconnect` takes for a channel plugin: the official channel
    plugins (discord, telegram, imessage) each ship one server named after the plugin, so
    Claude calls it "plugin:discord:discord"."""
    return f"plugin:{name}:{name}"


def _is_server_plugin(root: str) -> bool:
    """A plugin that ships MCP servers (started with the session), not an LSP or a skill."""
    return (Path(root) / ".mcp.json").is_file()


def running(pid: int, procs: list[tuple[int, int, str]], is_server=_is_server_plugin) -> set[str]:
    """Plugin servers running as children of this Claude process, by plugin name."""
    out: set[str] = set()
    for p, pp, cmd in procs:
        if pp != pid:
            continue
        m = _PLUGIN_ROOT.search(cmd or "")
        if m and is_server(m.group(1)):
            out.add(m.group(2))
    return out


def read(path: Path) -> dict | None:
    """The cache ({} when there is none), or None when it exists but cannot be read."""
    try:
        d = json.loads(Path(path).read_text())
    except FileNotFoundError:
        return {}
    except (OSError, ValueError):
        return None
    return d if isinstance(d, dict) else None


def blocking(names: set[str], cache: dict, now: float) -> list[str]:
    """Cache keys that would make a session starting now skip one of these plugins."""
    out = []
    for key, v in (cache or {}).items():
        parts = key.split(":")
        if len(parts) < 3 or parts[0] != "plugin" or parts[1] not in names or not isinstance(v, dict):
            continue
        ts = v.get("timestamp")
        if not isinstance(ts, (int, float)):
            continue
        age = now - ts / 1000.0
        ttl = v.get("ttlMs", FAIL_TTL * 1000.0) / 1000.0 if isinstance(v.get("ttlMs"), (int, float)) else FAIL_TTL
        if -SKEW < age < ttl:
            out.append(key)
    return sorted(out)


def check(names: set[str], path: Path) -> str:
    """Before exiting the session: "" when the cache can be handled, else why not."""
    if not names:
        return ""
    path = Path(path)
    if read(path) is None:
        return "the plugin failure cache could not be read, so its channels might not come back"
    if path.exists() and not os.access(path, os.W_OK):
        return "the plugin failure cache cannot be changed, so its channels might not come back"
    return ""


def clear(names: set[str], path: Path, now: float | None = None) -> dict:
    """Remove the fresh failure entries for these plugins, after a timestamped backup.
    {"cleared": [keys], "backup": path} ({} when nothing blocked), or {"why": ...}."""
    path = Path(path)
    now = time.time() if now is None else now
    cache = read(path)
    if cache is None:
        return {"why": "the plugin failure cache could not be read"}
    keys = blocking(names, cache, now)
    if not keys:
        return {}
    backup = path.with_name(path.name + time.strftime(".bak-%Y%m%d-%H%M%S-restart", time.localtime(now)))
    try:
        shutil.copy2(path, backup)
        for k in keys:
            cache.pop(k, None)
        tmp = path.with_name(path.name + f".tmp-{os.getpid()}")
        tmp.write_text(json.dumps(cache))
        os.replace(tmp, path)
    except OSError:
        return {"why": "the plugin failure cache could not be changed"}
    return {"cleared": keys, "backup": str(backup)}


def wait_back(names: set[str], pid: int, io, is_server=_is_server_plugin,
              timeout: float = CHANNEL_WAIT) -> set[str]:
    """Wait for each plugin's server to run under the new process. The ones still missing."""
    if not names:
        return set()
    deadline = io.now() + timeout
    while True:
        missing = names - running(pid, io.procs(), is_server)
        if not missing:
            io.sleep(SETTLE)  # a server that cannot start (no token) exits at once
            missing = names - running(pid, io.procs(), is_server)
            if not missing:
                return set()
        if io.now() >= deadline:
            return missing
        io.sleep(1.0)


def missing_text(missing: set[str], verb: str = "Restarted") -> str:
    """'Restarted, but Telegram did not come back.'"""
    ls = [label(n) for n in sorted(missing)]
    names = ls[0] if len(ls) == 1 else ", ".join(ls[:-1]) + " and " + ls[-1]
    return f"{verb}, but {names} did not come back."
