#!/usr/bin/env python3
"""Grok's read-only window into the fleet (F-183, Dec 18, 2026). A small MCP server of its own,
over stdio, for the Grok Bot app: it can see which agents exist, their state and who is waiting
on the owner, and nothing else. It is NOT the fleet MCP server and shares no write path with it:
it has no tool that sends, answers, changes or reads transcripts, files, loop text, secrets or
messages, and it never imports the fleet into its own process.

Tools (exactly four, all readOnlyHint):
  agents            every agent: name, shown name, kind, project, Mac, state (working, idle,
                    waiting), minutes since its last activity.
  waiting_on_owner  which agents wait on the owner, since when, and a one-line ask.
  agent_status      one agent's one-line summary, by its name or shown name.
  about             a short fixed description of Agent Operator.

Guards:
  - Two switches, both app settings: grokEnabled and grokFleetView (both off by default). Either
    off, or the bridge not answering, and every call is refused and no fleet data is read.
  - Private agents (setting grokPrivateAgents, a comma list; "*" means every agent): name and
    state only, never the ask, summary, kind or project. With no setting the list comes from an
    extension (data key "grokview.private_default"), else it is "*": every agent private.
  - Every string returned is redacted: emails, phone numbers, anything that looks like a key or
    token, session ids, file paths and links.
  - Every call is one line in ~/.agentoperator/grok/fleet-view.jsonl (time, tool, result, bytes
    returned; never the text), for the daily audit.
  - 30 calls a minute at most.

The fleet data comes from a child process (`grokview.py --read`) that runs the fleet's own read
functions (_list_sessions' fan-out, _fleet_view, _waiting_on_owner, _fleet_agents) and prints
one JSON object. Nothing else of the fleet is reachable from here.

CLI: grokview.py serve (stdio MCP) | grokview.py --read (the data reader) | grokview.py check
(prints the switches and the tool list; no fleet data).
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
NAME = "agent-operator-fleet-view"
VERSION = "1"
PROTOCOL = "2025-06-18"

SWITCHES = ("grokEnabled", "grokFleetView")
PRIVATE_SETTING = "grokPrivateAgents"
ALL = "*"  # in the private list: every agent is private
PRIVATE_DEFAULT = ALL  # no setting and no extension: nothing but names and states reach Grok
OFF_MSG = ("The fleet view is switched off. It needs the app settings grokEnabled and "
           "grokFleetView both on; nothing was read.")
READ_TIMEOUT_S = 60
CACHE_S = 20
RATE_PER_MIN = 30
MAX_AGENTS = 80
MAX_WAITING = 10
ASK_MAX = 200
SUMMARY_MAX = 200

ABOUT = (
    "Agent Operator is an app one person uses to direct a fleet of AI agents (mostly Claude Code "
    "sessions) running on several Macs, mostly by voice, often while driving or away from a desk. "
    "The agents are many and slow; his attention is the scarce thing. The app's job is to spend "
    "that attention well: bring him the next thing that actually needs him, with its context ready, "
    "the moment he finishes the last one, so he never waits on a machine, hunts for who is stuck, "
    "or repeats himself. Its Lightning round jumps him from one agent's prepared question to the "
    "next with no delay. Agents have names and kinds (projects, code bases, specialists, services), "
    "states (working, idle, waiting on him) and ask him themselves when they need him. "
    "This view is read only: you can see which agents exist, their state and who is waiting on him, "
    "but you cannot message them, answer them or change anything. When he asks you to act on an "
    "agent, tell him to say it to the agent in Agent Operator."
)

TOOLS = [
    {"name": "agents",
     "description": "Every agent in his fleet: name, shown name, kind, project, Mac, state "
                    "(working, idle or waiting on him) and minutes since its last activity. Read only.",
     "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}},
    {"name": "waiting_on_owner",
     "description": "The agents waiting on him, oldest first: since when and a one-line ask "
                    "(private agents show name only). Read only.",
     "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}},
    {"name": "agent_status",
     "description": "One agent's state and one-line summary, by its name or shown name. Read only.",
     "inputSchema": {"type": "object", "properties": {"name": {"type": "string", "maxLength": 80}},
                     "required": ["name"], "additionalProperties": False}},
    {"name": "about",
     "description": "What Agent Operator is and how he uses it. Read only.",
     "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}},
]
for _t in TOOLS:
    _t["annotations"] = {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True,
                         "openWorldHint": False}


def base_dir() -> Path:
    d = Path(os.environ.get("GROKVIEW_HOME") or Path.home() / ".agentoperator" / "grok")
    d.mkdir(parents=True, exist_ok=True)
    return d


def log_path() -> Path:
    return base_dir() / "fleet-view.jsonl"


def _log(row: dict) -> None:
    try:
        with open(log_path(), "a") as f:
            f.write(json.dumps(dict({"ts": time.strftime("%Y-%m-%dT%H:%M:%S")}, **row)) + "\n")
    except OSError:
        pass


# ------------------------------------------------------------------ redaction

_REDACTIONS = [
    (re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(-----END [A-Z ]*PRIVATE KEY-----|$)", re.S), "[key]"),
    (re.compile(r"\b(?:https?|wss?|ssh|file)://\S+", re.I), "[link]"),
    (re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"), "[email]"),
    (re.compile(r"\b(?:bearer|token|apikey|api_key|api-key|secret|password|passwd)\s*[:=]?\s*\S+", re.I), "[key]"),
    (re.compile(r"\b(?:sk|pk|rk|xai|ghp|gho|ghs|ghu|github_pat|xox[abposr]|AKIA|AIza|hf|glpat)[-_A-Za-z0-9]{8,}"), "[key]"),
    (re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)?"), "[key]"),
    (re.compile(r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b"), "[id]"),
    (re.compile(r"(?<![\w/])(?:~|/(?:Users|home|private|var|tmp|opt|etc|Volumes))(?:/[^\s,;:'\"()]+)+"), "[path]"),
    (re.compile(r"[A-Za-z0-9_\-+/=]{24,}"), "key?"),  # long mixed strings, checked below
    (re.compile(r"(?<![\w.])\+?\d[\d\s().-]{6,}\d(?![\w.])"), None),  # phone, checked below
]


def _phone(m: re.Match) -> str:
    t = m.group(0)
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", t.strip()):
        return t  # a date
    digits = re.sub(r"\D", "", t)
    return "[phone]" if 7 <= len(digits) <= 15 else t


def _keyish(m: re.Match) -> str:
    t = m.group(0)
    mixed = re.search(r"[a-z]", t) and re.search(r"[A-Z]", t) and re.search(r"\d", t)
    hexy = re.fullmatch(r"[0-9a-fA-F]{32,}", t)
    return "[key]" if mixed or hexy else t


def redact(text) -> str:
    """text with emails, phone numbers, key-like strings, ids, paths and links replaced."""
    s = str(text or "")
    for rx, rep in _REDACTIONS:
        s = rx.sub(_phone, s) if rep is None else rx.sub(_keyish, s) if rep == "key?" else rx.sub(rep, s)
    return s


def one_line(text, n: int) -> str:
    s = " ".join(redact(text).split())
    return s if len(s) <= n else s[:n - 3].rstrip() + "..."


# ------------------------------------------------------------------ switches

def _bridge_url() -> str:
    v = os.environ.get("FLEET_BLE_URL")
    if not v:
        try:
            v = json.loads((HERE / "config.json").read_text()).get("ble_url")
        except (OSError, ValueError, AttributeError):
            v = None
    return str(v or "http://127.0.0.1:8010").rstrip("/")


def read_settings() -> dict:
    """{setting: value} for the global scope, or {} when the bridge does not answer."""
    try:
        with urllib.request.urlopen(_bridge_url() + "/api/settings", timeout=8) as r:
            got = json.loads(r.read().decode("utf-8", "replace"))
        glob = ((got or {}).get("scopes") or {}).get("global") or {}
        return {k: (v.get("value") if isinstance(v, dict) else v) for k, v in glob.items()}
    except Exception:  # noqa: BLE001  no answer counts as off
        return {}


def switches_on(settings: dict) -> bool:
    return all(settings.get(k) is True for k in SWITCHES)


def private_default() -> str:
    """The private list when the setting is unset: an extension's (fleet/extensions.py data key
    "grokview.private_default", a comma list), else PRIVATE_DEFAULT (every agent)."""
    try:
        if str(HERE) not in sys.path:
            sys.path.insert(0, str(HERE))
        import extensions
        v = extensions.data("grokview.private_default", None)
    except Exception:  # noqa: BLE001  an extension never stops the product; fail toward private
        v = None
    return v if isinstance(v, str) and v.strip() else PRIVATE_DEFAULT


def private_names(settings: dict) -> set:
    """Folded names of the private agents; ALL in the set means every agent."""
    raw = settings.get(PRIVATE_SETTING)
    if not isinstance(raw, str):
        raw = private_default()
    out = {_fold(x) for x in raw.split(",") if _fold(x)}
    if any(x.strip() == ALL for x in raw.split(",")):
        out.add(ALL)
    return out


def is_private(names: set, private: set) -> bool:
    return ALL in private or bool(set(names) & private)


def _fold(x) -> str:
    return re.sub(r"[^a-z0-9]", "", str(x or "").lower())


# ------------------------------------------------------------------ fleet data (child process)

def read_fleet() -> dict:
    """Run the reader in its own process and return its JSON ({} on any failure)."""
    try:
        p = subprocess.run([sys.executable, str(Path(__file__).resolve()), "--read"],
                           capture_output=True, text=True, timeout=READ_TIMEOUT_S,
                           env=dict(os.environ, FLEET_NO_LOG="1"))
        return json.loads(p.stdout) if p.returncode == 0 and p.stdout.strip() else {}
    except (subprocess.TimeoutExpired, OSError, ValueError):
        return {}


def reader_main() -> int:
    """The child: the fleet's own read functions, nothing else; one JSON object on stdout."""
    sys.path.insert(0, str(HERE))
    import io
    real_out, sys.stdout = sys.stdout, io.StringIO()  # anything the fleet prints stays out of the JSON
    try:
        import fleet as F  # noqa: WPS433
        out = {"agents": [], "waiting": [], "kinds": [], "machines_down": []}
        box = {}

        def kinds():
            try:
                box["kinds"] = F._fleet_agents()[0]
            except Exception:  # noqa: BLE001
                box["kinds"] = None

        t = threading.Thread(target=kinds, daemon=True)
        t.start()
        machines = F._all_machines(24)
        view, down = F._fleet_view(machines, F._operator_sid(), F._json_file(F.NAG_MUTES))
        out["machines_down"] = sorted(str(d) for d in down if d)
        for sid, v in view.items():
            if v.get("hidden"):
                continue
            out["agents"].append({"name": v.get("name") or "", "machine": v.get("machine") or "",
                                  "state": v.get("state") or "", "age_m": v.get("age_m"),
                                  "waiting_on_owner": bool(v.get("waiting_on_owner")),
                                  "summary": v.get("summary") or "",
                                  "shown": F._display_name(v.get("name") or "")})
        try:
            w = F._waiting_on_owner()
            out["waiting"] = [{"name": x.get("session") or "", "machine": x.get("machine") or "",
                               "ask": x.get("ask") or "", "since": x.get("since") or "",
                               "waiting": x.get("waiting") or ""} for x in (w.get("waiting") or [])]
        except Exception:  # noqa: BLE001
            out["waiting"] = []
        t.join(15)
        out["kinds"] = [{"agent": k.get("agent"), "machine": k.get("machine"), "kind": k.get("kind") or "",
                         "project": k.get("project") or "", "names": k.get("names") or []}
                        for k in (box.get("kinds") or []) if isinstance(k, dict)]
    finally:
        sys.stdout = real_out
    print(json.dumps(out, ensure_ascii=False))
    return 0


# ------------------------------------------------------------------ the tools

def _state(a: dict) -> str:
    st = str(a.get("state") or "")
    if a.get("waiting_on_owner") or st in ("blocked", "needs_attention"):
        return "waiting"
    if st == "working":
        return "working"
    return "idle"


class View:
    """The four tools over one fleet read (cached CACHE_S)."""

    def __init__(self, settings_fn=read_settings, fleet_fn=read_fleet, clock=time.time):
        self.settings_fn, self.fleet_fn, self.clock = settings_fn, fleet_fn, clock
        self._cache = (0.0, None)
        self._calls = []

    def _data(self) -> dict:
        ts, d = self._cache
        if d is None or self.clock() - ts > CACHE_S:
            d = self.fleet_fn() or {}
            self._cache = (self.clock(), d)
        return d

    def _rows(self, private: set) -> list:
        d = self._data()
        kinds = {}
        for k in d.get("kinds") or []:
            kinds[(_fold(k.get("agent")), _fold(k.get("machine")))] = k
        rows = []
        for a in d.get("agents") or []:
            if str(a.get("state") or "") == "closed":
                continue
            name, shown = str(a.get("name") or ""), str(a.get("shown") or a.get("name") or "")
            k = kinds.get((_fold(name), _fold(a.get("machine")))) or {}
            names = {_fold(name), _fold(shown)} | {_fold(x) for x in k.get("names") or []}
            row = {"name": one_line(name, 60), "state": _state(a)}
            if is_private(names, private):
                row["_private"] = True
            else:
                row.update({"shown_name": one_line(shown, 60), "kind": one_line(k.get("kind") or "", 20),
                            "project": one_line(k.get("project") or "", 60),
                            "mac": one_line(a.get("machine") or "", 30),
                            "minutes_since_activity": a.get("age_m"),
                            "_summary": a.get("summary") or "", "_names": names})
            row.setdefault("_names", names)
            rows.append(row)
        rows.sort(key=lambda r: ({"waiting": 0, "working": 1}.get(r["state"], 2), r["name"].lower()))
        return rows

    @staticmethod
    def _public(row: dict) -> dict:
        return {k: v for k, v in row.items() if not k.startswith("_")}

    def agents(self, private: set) -> dict:
        rows = self._rows(private)
        out = {"agents": [self._public(r) for r in rows[:MAX_AGENTS]], "count": len(rows)}
        down = self._data().get("machines_down") or []
        if down:
            out["macs_not_answering"] = [one_line(m, 30) for m in down]
        return out

    def waiting_on_owner(self, private: set) -> dict:
        out = []
        for w in (self._data().get("waiting") or [])[:MAX_WAITING]:
            name = str(w.get("name") or "")
            row = {"name": one_line(name, 60), "since": one_line(w.get("since"), 20),
                   "waiting": one_line(w.get("waiting"), 20)}
            if not is_private({_fold(name)}, private):
                row["ask"] = one_line(w.get("ask"), ASK_MAX)
            out.append(row)
        return {"waiting": out, "count": len(self._data().get("waiting") or [])}

    def agent_status(self, private: set, name: str) -> dict:
        want = _fold(name)
        if not want:
            return {"error": "Say which agent."}
        hits = [r for r in self._rows(private) if want in r["_names"]]
        if not hits:
            return {"error": "No agent by that name is in the fleet right now."}
        r = hits[0]
        out = {"name": r["name"], "state": r["state"]}
        if not r.get("_private"):
            out.update(shown_name=r["shown_name"], mac=r["mac"],
                       minutes_since_activity=r["minutes_since_activity"],
                       summary=one_line(r.get("_summary"), SUMMARY_MAX))
        return out

    def call(self, tool: str, args: dict) -> tuple:
        """(result dict, is_error). Refuses unless both switches are on; logs every call."""
        t0 = self.clock()
        args = args if isinstance(args, dict) else {}
        if tool not in {t["name"] for t in TOOLS}:
            res, err, why = {"error": f"No tool named {one_line(tool, 40)}."}, True, "unknown"
        else:
            settings = self.settings_fn() or {}
            self._calls = [c for c in self._calls if t0 - c < 60]
            if not switches_on(settings):
                res, err, why = {"error": OFF_MSG}, True, "off"
            elif len(self._calls) >= RATE_PER_MIN:
                res, err, why = {"error": "Too many calls this minute; ask again shortly."}, True, "rate"
            else:
                self._calls.append(t0)
                private = private_names(settings)
                try:
                    if tool == "about":
                        res = {"about": ABOUT}
                    elif tool == "agents":
                        res = self.agents(private)
                    elif tool == "waiting_on_owner":
                        res = self.waiting_on_owner(private)
                    else:
                        res = self.agent_status(private, str(args.get("name") or "")[:80])
                    err, why = "error" in res, "ok"
                except Exception as e:  # noqa: BLE001
                    res, err, why = {"error": "The fleet could not be read just now."}, True, \
                        "fail:" + type(e).__name__
        text = json.dumps(res, ensure_ascii=False)
        _log({"tool": one_line(tool, 40), "result": why, "bytes": len(text.encode("utf-8")),
              "ms": round((self.clock() - t0) * 1000)})
        return res, err


# ------------------------------------------------------------------ MCP over stdio

def handle(view: View, msg: dict):
    """One JSON-RPC message in, the reply (or None for a notification)."""
    if not isinstance(msg, dict):
        return None
    mid, method = msg.get("id"), msg.get("method")
    if mid is None:
        return None
    params = msg.get("params") or {}
    if method == "initialize":
        result = {"protocolVersion": params.get("protocolVersion") or PROTOCOL,
                  "capabilities": {"tools": {"listChanged": False}},
                  "serverInfo": {"name": NAME, "version": VERSION},
                  "instructions": "Read-only view of Agent Operator's agents. Start with about."}
    elif method == "ping":
        result = {}
    elif method == "tools/list":
        result = {"tools": TOOLS}
    elif method == "tools/call":
        res, err = view.call(str(params.get("name") or ""), params.get("arguments") or {})
        result = {"content": [{"type": "text", "text": json.dumps(res, ensure_ascii=False)}],
                  "structuredContent": res, "isError": bool(err)}
    else:
        return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": "Method not found"}}
    return {"jsonrpc": "2.0", "id": mid, "result": result}


def serve(inp=None, out=None, view: View = None) -> int:
    inp, out, view = inp or sys.stdin, out or sys.stdout, view or View()
    for line in inp:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            reply = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}}
        else:
            reply = handle(view, msg)
        if reply is not None:
            out.write(json.dumps(reply, ensure_ascii=False) + "\n")
            out.flush()
    return 0


def main(argv: list) -> int:
    if argv[:1] == ["--read"]:
        return reader_main()
    if argv[:1] == ["check"]:
        s = read_settings()
        print(json.dumps({"switches": {k: s.get(k) for k in SWITCHES}, "on": switches_on(s),
                          "private": sorted(private_names(s)), "tools": [t["name"] for t in TOOLS],
                          "log": str(log_path())}, indent=2))
        return 0
    if argv[:1] in (["serve"], []):
        return serve()
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
