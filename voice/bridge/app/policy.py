"""Attach policy: protected paths and idle detach.

A session whose cwd is under a protected path (the fleet folders, the operator
repos, or any bot repo listed in launch-orchestrator.yaml) is never attachable,
and neither is one whose cwd no longer exists.

Optional overrides live in config/policy.json (see policy.example.json):
  protected_paths        list, replaces the built-in list
  extra_protected_paths  list, appended to it
  orchestrator_yaml      path to launch-orchestrator.yaml (its `cwd` fields are protected)
  idle_detach_minutes    number, 0 disables (env IDLE_DETACH_MINUTES wins)
  relay_reply_timeout    seconds before a relay turn says "no reply yet" (env FLEETVOICE_RELAY_TIMEOUT)
  relay_busy_wait        unused since 2026-11-11: a message waits for the terminal until it is ready (env FLEETVOICE_RELAY_BUSY_WAIT)

The bridge's own scratch folder is carved out (Policy.allow): it lives inside the
repo (voice/scratch, under the protected ~/code/AgentOperator) but holds only the
bridge's throwaway sessions.

Protected paths only stop the bridge from owning a session itself. A session that
a tmux terminal already owns is reached in relay mode (see relay.py) instead.
"""

from __future__ import annotations

import json
import logging
import os
import re
from pathlib import Path

log = logging.getLogger("fleetvoice.policy")

DEFAULT_PROTECTED = [
    "~/.agentoperator",
    "~/.superorchestrator",
    "~/code/AgentOperator",
    "~/code/The Orchestrator",
]
DEFAULT_ORCH_YAML = "~/code/The Orchestrator/launch-orchestrator.yaml"
DEFAULT_IDLE_DETACH_MINUTES = 30.0

DEFAULT_RELAY_TIMEOUT = 120.0   # seconds with no reply before "no reply yet"
DEFAULT_RELAY_BUSY_WAIT = 300.0  # seconds to wait for a busy terminal before typing anyway


def _num(v, default: float) -> float:
    try:
        return float(v) if v not in (None, "") else default
    except (TypeError, ValueError):
        log.warning("bad number %r; using %s", v, default)
        return default


REASON_PROTECTED = "protected path"
REASON_MISSING = "cwd missing"


def _yaml_cwds(text: str) -> list[str]:
    """Collect `cwd` values of the sessions in launch-orchestrator.yaml."""
    try:
        import yaml

        data = yaml.safe_load(text) or {}
        out = []
        for s in data.get("sessions") or []:
            if isinstance(s, dict) and isinstance(s.get("cwd"), str):
                out.append(s["cwd"])
        return out
    except ImportError:
        pass
    except Exception as e:  # noqa: BLE001
        log.warning("could not parse orchestrator yaml: %r", e)
        return []
    # Fallback without PyYAML: uncommented `cwd:` lines.
    return [m.group(1).strip().strip("'\"")
            for m in re.finditer(r"^[ \t-]*cwd:[ \t]*(\S.*?)[ \t]*$", text, re.M)]


class Policy:
    def __init__(self, protected: list[str] | None = None,
                 orchestrator_yaml: str | None = DEFAULT_ORCH_YAML,
                 idle_detach_minutes: float = DEFAULT_IDLE_DETACH_MINUTES,
                 home: Path | str | None = None):
        self.home = str(home or Path.home())
        self.protected = list(DEFAULT_PROTECTED if protected is None else protected)
        self.orchestrator_yaml = orchestrator_yaml
        self.idle_detach_minutes = max(0.0, float(idle_detach_minutes))
        self._yaml_cache: tuple[float, list[str]] = (-1.0, [])
        self.allowed: list[str] = []  # carve-outs inside protected roots (the scratch folder)
        # Relay mode (terminal-owned sessions driven through their tmux pane).
        self.relay_reply_timeout = DEFAULT_RELAY_TIMEOUT
        self.relay_busy_wait = DEFAULT_RELAY_BUSY_WAIT

    @classmethod
    def load(cls, config_dir: Path | str, home: Path | str | None = None) -> "Policy":
        cfg: dict = {}
        p = Path(config_dir) / "policy.json"
        try:
            cfg = json.loads(p.read_text())
            if not isinstance(cfg, dict):
                cfg = {}
        except FileNotFoundError:
            pass
        except json.JSONDecodeError as e:
            log.warning("ignoring bad %s: %s", p, e)
        protected = cfg.get("protected_paths")
        protected = list(protected) if isinstance(protected, list) else list(DEFAULT_PROTECTED)
        protected += [x for x in cfg.get("extra_protected_paths") or [] if isinstance(x, str)]
        minutes = cfg.get("idle_detach_minutes", DEFAULT_IDLE_DETACH_MINUTES)
        env = os.environ.get("IDLE_DETACH_MINUTES")
        if env not in (None, ""):
            minutes = env
        try:
            minutes = float(minutes)
        except (TypeError, ValueError):
            log.warning("bad idle_detach_minutes %r; using default", minutes)
            minutes = DEFAULT_IDLE_DETACH_MINUTES
        pol = cls(protected, cfg.get("orchestrator_yaml", DEFAULT_ORCH_YAML), minutes, home)
        pol.relay_reply_timeout = _num(os.environ.get("FLEETVOICE_RELAY_TIMEOUT")
                                       or cfg.get("relay_reply_timeout"), DEFAULT_RELAY_TIMEOUT)
        pol.relay_busy_wait = _num(os.environ.get("FLEETVOICE_RELAY_BUSY_WAIT")
                                   or cfg.get("relay_busy_wait"), DEFAULT_RELAY_BUSY_WAIT)
        return pol

    # -- paths ------------------------------------------------------------------
    def _expand(self, p: str) -> str:
        if p == "~" or p.startswith("~/"):
            p = self.home + p[1:]
        return os.path.abspath(p)

    def bot_dirs(self) -> list[str]:
        """cwd fields from launch-orchestrator.yaml, re-read when the file changes."""
        if not self.orchestrator_yaml:
            return []
        path = self._expand(self.orchestrator_yaml)
        try:
            mtime = os.stat(path).st_mtime
        except OSError:
            return []
        if mtime != self._yaml_cache[0]:
            try:
                cwds = _yaml_cwds(Path(path).read_text())
            except OSError:
                cwds = []
            self._yaml_cache = (mtime, cwds)
        return self._yaml_cache[1]

    def roots(self) -> list[str]:
        out: list[str] = []
        for p in self.protected + self.bot_dirs():
            e = self._expand(p)
            for v in (e, os.path.realpath(e)):
                if v not in out:
                    out.append(v)
        return out

    def allow(self, path: Path | str) -> None:
        """Never treat sessions under path as protected (the bridge's scratch root)."""
        for v in (self._expand(str(path)), os.path.realpath(self._expand(str(path)))):
            if v not in self.allowed:
                self.allowed.append(v)

    def is_protected(self, cwd: str | None) -> bool:
        if not cwd:
            return False
        e = self._expand(cwd)
        cands = {e, os.path.realpath(e)}
        for root in self.allowed:
            for c in cands:
                if c == root or c.startswith(root.rstrip(os.sep) + os.sep):
                    return False
        for root in self.roots():
            for c in cands:
                if c == root or c.startswith(root.rstrip(os.sep) + os.sep):
                    return True
        return False

    def block_reason(self, cwd: str | None) -> str | None:
        """None if a session in cwd may be attached, else the reason it may not."""
        if self.is_protected(cwd):
            return REASON_PROTECTED
        if not cwd or not os.path.isdir(self._expand(cwd)):
            return REASON_MISSING
        return None


_default: Policy | None = None


def default_policy() -> Policy:
    global _default
    if _default is None:
        config_dir = os.environ.get("FLEETVOICE_CONFIG_DIR",
                                    Path(__file__).resolve().parent.parent / "config")
        _default = Policy.load(config_dir)
    return _default


def is_protected(cwd: str | None) -> bool:
    return default_policy().is_protected(cwd)
