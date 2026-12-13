"""testphone: one shared test iPhone for every agent on this Mac, held by one agent at a time.

Why this exists (2026-12-01): several agents (OperatorLab, AntiChat, FitBot and others) share
one test phone plugged into redmac for dev installs and in-app testing with Apple's
devicectl. The owner's daily phone is paired to the same Mac and must never be installed to
or driven by an agent. This module makes the safe path the easy one:

- A lease: claim / release / status. One holder (fleet session name), a short purpose, and an
  expiry (default 30 minutes, renewable by claiming again) so a dead agent never blocks it.
- A device guard: every action resolves the test phone by the identifier in the config file,
  checks it live with `devicectl list devices` (identifier, name and UDID must all match) and
  refuses any device that matches the owner's phone by identifier, UDID or name. Callers never
  pass a device; the one --device argument is built here.
- Thin wrappers over devicectl (never a reimplementation): install, launch (args, env,
  console capture), terminate, uninstall, apps, copy files out of an app container, crash
  logs, info. Every action except status and info needs the caller to hold the lease.

Config, per Mac (fleet state): ~/.agentoperator/fleet/test-phone.json
    {"name": "SparePhone", "identifier": "<CoreDevice id>", "udid": "<UDID>",
     "model": "iPhone13,4", "forbidden": [{"name": ..., "identifier": ..., "udid": ...}]}
"forbidden" adds to OWNER_PHONES (the owner's phones, from an extension); it can never remove them.

Lease: ~/.agentoperator/fleet/test-phone-lease.json, changed only under
~/.agentoperator/fleet/locks/test-phone.lock.
"""

from __future__ import annotations

import fcntl
import json
import os
import re
import signal
import subprocess
import tempfile
import time
from pathlib import Path

FLEET_STATE = Path.home() / ".agentoperator" / "fleet"
CONFIG = FLEET_STATE / "test-phone.json"
LEASE = FLEET_STATE / "test-phone-lease.json"
LOCK = FLEET_STATE / "locks" / "test-phone.lock"



def _owner_phones() -> list:
    """The owner's own phones: never a target, whatever the config says. A floor, not a default.
    They are data, not code: an extension gives them (fleet/extensions.py data key
    "testphone.owner_phones", a list of {"name", "identifier", "udid"}); none without one, and the
    config's "forbidden" list still adds to it."""
    try:
        import extensions
        v = extensions.data("testphone.owner_phones", None)
    except Exception:  # noqa: BLE001  an extension never stops the product
        v = None
    return [dict(p) for p in (v or []) if isinstance(p, dict)]


OWNER_PHONES = _owner_phones()

DEFAULT_MINUTES = 30
MAX_MINUTES = 120
DEVICECTL = ["xcrun", "devicectl"]
LIST_TIMEOUT = 60
ACTION_TIMEOUT = 300
CONSOLE_DEFAULT = 60
CONSOLE_MAX = 600
BUNDLE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9.\-]{0,200}$")
COPY_DOMAINS = ("appDataContainer", "appGroupDataContainer", "temporary")
ACTIONS = ("status", "claim", "release", "info", "apps", "install", "launch", "terminate",
           "uninstall", "copy_from", "crashes")
NEEDS_LEASE = ("install", "launch", "terminate", "uninstall", "copy_from", "crashes")


def _now() -> float:
    return time.time()


# ------------------------------------------------------------------ runner (mocked in tests)

def run(argv: list, timeout: float) -> tuple:
    """(returncode, stdout, stderr) of one command, stdin closed so nothing can wait on input.
    On timeout the process gets SIGINT (devicectl forwards it to a --console app), then SIGKILL."""
    p = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE, text=True)
    try:
        out, err = p.communicate(timeout=timeout)
        return p.returncode, out, err
    except subprocess.TimeoutExpired:
        p.send_signal(signal.SIGINT)
        try:
            out, err = p.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            p.kill()
            out, err = p.communicate()
        return "timeout", out, err


def _tail(s: str, n: int = 4000) -> str:
    s = s or ""
    return s if len(s) <= n else "...\n" + s[-n:]


def devicectl(args: list, timeout: float = ACTION_TIMEOUT) -> dict:
    """Run devicectl with its JSON result file (the only stable interface, per Apple's help).
    Returns {"ok", "result", "error", "stdout", "stderr"}."""
    fd, path = tempfile.mkstemp(prefix="testphone-", suffix=".json")
    os.close(fd)
    try:
        rc, out, err = run(DEVICECTL + list(args) + ["--json-output", path], timeout)
        try:
            with open(path) as f:
                data = json.load(f)
        except (OSError, ValueError):
            data = {}
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass
    ok = rc == 0 and (data.get("info") or {}).get("outcome", "success") == "success"
    r = {"ok": ok, "result": data.get("result")}
    if not ok:
        e = data.get("error") or {}
        desc = ((e.get("userInfo") or {}).get("NSLocalizedDescription") or {}).get("string") \
            if isinstance(e, dict) else None
        r["error"] = ("devicectl timed out" if rc == "timeout" else
                      desc or (err or "").strip()[-500:] or f"devicectl exit {rc}")
    if out:
        r["stdout"] = _tail(out)
    if err:
        r["stderr"] = _tail(err)
    return r


# ------------------------------------------------------------------ config and device guard

def _load(path: Path) -> dict:
    try:
        d = json.loads(path.read_text())
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def load_config() -> dict:
    return _load(CONFIG)


def _forbidden(cfg: dict) -> list:
    extra = [f for f in (cfg.get("forbidden") or []) if isinstance(f, dict)]
    return OWNER_PHONES + extra


def _is_forbidden(dev: dict, forbidden: list) -> str:
    """Why dev (any of name / identifier / udid) is a forbidden phone, or ''."""
    for f in forbidden:
        for k in ("identifier", "udid"):
            a, b = str(dev.get(k) or "").casefold(), str(f.get(k) or "").casefold()
            if a and b and a == b:
                return f"{dev.get(k)} is the {k} of {f.get('name') or 'a forbidden phone'}"
        a, b = str(dev.get("name") or "").strip().casefold(), str(f.get("name") or "").strip().casefold()
        if a and b and a == b:
            return f"{dev.get('name')!r} is a forbidden phone's name"
    return ""


def _listed(d: dict) -> dict:
    """{identifier, name, udid, model, ...} from one entry of `devicectl list devices` JSON."""
    hp, dp, cp = (d.get("hardwareProperties") or {}, d.get("deviceProperties") or {},
                  d.get("connectionProperties") or {})
    return {"identifier": d.get("identifier"), "name": dp.get("name"), "udid": hp.get("udid"),
            "model": hp.get("productType"), "developer_mode": dp.get("developerModeStatus"),
            "pairing": cp.get("pairingState"), "tunnel": cp.get("tunnelState"),
            "transport": cp.get("transportType")}


def resolve() -> tuple:
    """(device dict, '') for the configured test phone, checked live; or (None, why).
    Refuses when the config or the live device matches a forbidden phone in any field, and
    when the live device's name or UDID differs from the config."""
    cfg = load_config()
    if not cfg.get("identifier"):
        return None, f"no test phone configured: write {CONFIG} (see fleet/testphone.py)"
    forbidden = _forbidden(cfg)
    why = _is_forbidden(cfg, forbidden)
    if why:
        return None, f"refused: the configured test phone is forbidden ({why})"
    r = devicectl(["list", "devices"], LIST_TIMEOUT)
    if not r["ok"]:
        return None, f"could not list devices: {r.get('error')}"
    devs = [_listed(d) for d in ((r.get("result") or {}).get("devices") or [])]
    match = [d for d in devs if str(d["identifier"] or "").casefold() == cfg["identifier"].casefold()]
    if not match:
        return None, f"{cfg.get('name') or 'the test phone'} ({cfg['identifier']}) is not paired to this Mac"
    dev = match[0]
    why = _is_forbidden(dev, forbidden)
    if why:
        return None, f"refused: {why}"
    for k in ("name", "udid"):
        if cfg.get(k) and str(dev.get(k) or "").casefold() != str(cfg[k]).casefold():
            return None, (f"refused: device {cfg['identifier']} reports {k} {dev.get(k)!r}, "
                          f"the config says {cfg[k]!r}")
    return dev, ""


def _on_phone(dev: dict, sub: list, rest: list, timeout: float = ACTION_TIMEOUT) -> dict:
    """devicectl <sub> --device <the test phone> <rest>. The only place a device is named."""
    return devicectl(list(sub) + ["--device", dev["identifier"]] + list(rest), timeout)


# ------------------------------------------------------------------ lease

class _Locked:
    def __enter__(self):
        LOCK.parent.mkdir(parents=True, exist_ok=True)
        self.f = open(LOCK, "a")
        fcntl.flock(self.f, fcntl.LOCK_EX)
        return self

    def __exit__(self, *a):
        fcntl.flock(self.f, fcntl.LOCK_UN)
        self.f.close()


def _read_lease() -> dict:
    d = _load(LEASE)
    return d if d.get("holder") else {}


def _write_lease(d: dict) -> None:
    LEASE.parent.mkdir(parents=True, exist_ok=True)
    tmp = LEASE.with_suffix(".tmp")
    tmp.write_text(json.dumps(d, indent=2) + "\n")
    os.replace(tmp, LEASE)


def _view(lease: dict) -> dict:
    if not lease:
        return {"held": False}
    now = _now()
    return {"held": lease["expires"] > now, "holder": lease["holder"],
            "purpose": lease.get("purpose", ""), "since": lease["since"],
            "age_min": round((now - lease["since"]) / 60, 1),
            "expires_in_min": round((lease["expires"] - now) / 60, 1),
            "expired": lease["expires"] <= now}


def _same(a: str, b: str) -> bool:
    return bool(a) and str(a).casefold() == str(b or "").casefold()


def status() -> dict:
    cfg = load_config()
    return {"ok": True, "phone": cfg.get("name") or None, "lease": _view(_read_lease()),
            "rule": "test installs go to the test phone through this tool only, never to the "
                    "owner's daily phone"}


def claim(holder: str, purpose: str, minutes: float = DEFAULT_MINUTES) -> dict:
    """Take the phone, or renew your own claim (claiming again extends it)."""
    if not holder:
        return {"ok": False, "error": "a claim needs the holder's fleet session name"}
    try:
        minutes = float(minutes or DEFAULT_MINUTES)
    except (TypeError, ValueError):
        return {"ok": False, "error": "minutes must be a number"}
    minutes = max(1.0, min(minutes, MAX_MINUTES))
    purpose = " ".join(str(purpose or "").split())[:200]
    with _Locked():
        cur = _read_lease()
        now = _now()
        if cur and cur["expires"] > now and not _same(cur["holder"], holder):
            return {"ok": False, "error": f"the test phone is held by {cur['holder']}",
                    "lease": _view(cur)}
        renew = bool(cur) and cur["expires"] > now and _same(cur["holder"], holder)
        lease = {"holder": holder, "purpose": purpose or (cur.get("purpose", "") if renew else ""),
                 "since": cur["since"] if renew else now, "expires": now + minutes * 60}
        _write_lease(lease)
    return {"ok": True, "renewed": renew, "lease": _view(lease)}


def release(holder: str) -> dict:
    with _Locked():
        cur = _read_lease()
        if not cur:
            return {"ok": True, "lease": {"held": False}, "note": "nothing was held"}
        if cur["expires"] > _now() and not _same(cur["holder"], holder):
            return {"ok": False, "error": f"held by {cur['holder']}, not {holder or 'you'}",
                    "lease": _view(cur)}
        LEASE.unlink(missing_ok=True)
    return {"ok": True, "lease": {"held": False}}


def holds(holder: str) -> str:
    """'' when holder has a live claim, else why not."""
    cur = _read_lease()
    if not cur or cur["expires"] <= _now():
        return "claim the test phone first (action claim); nobody holds it now"
    if not _same(cur["holder"], holder):
        return f"the test phone is held by {cur['holder']} ({cur.get('purpose', '')}), not you"
    return ""


# ------------------------------------------------------------------ actions

def _bundle(b: str) -> str:
    return "" if BUNDLE_RE.match(str(b or "")) else f"bad bundle id {str(b)[:80]!r}"


def _abs(p: str, what: str) -> tuple:
    p = os.path.expanduser(str(p or ""))
    if not p or not os.path.isabs(p):
        return None, f"{what} must be an absolute path"
    return p, ""


def _app_args_ok(args: list, forbidden: list) -> str:
    """App arguments go to the app, but refuse anything devicectl could read as a device."""
    for a in args:
        s = str(a)
        if s in ("-d", "--device") or s.startswith("--device=") or s.startswith("-d="):
            return f"refused app argument {s!r}: a device is never chosen by the caller"
        if _is_forbidden({"name": s, "identifier": s, "udid": s}, forbidden):
            return f"refused app argument {s!r}: it names a forbidden phone"
    return ""


def _pids_of(dev: dict, bundle_id: str) -> tuple:
    """([pid], '') of running processes of an installed app, from devicectl's own lists."""
    a = _on_phone(dev, ["device", "info", "apps"], ["--bundle-id", bundle_id], LIST_TIMEOUT)
    if not a["ok"]:
        return None, a.get("error")
    apps = (a.get("result") or {}).get("apps") or []
    if not apps:
        return None, f"{bundle_id} is not installed on the test phone"
    url = str(apps[0].get("url") or "").rstrip("/") + "/"
    p = _on_phone(dev, ["device", "info", "processes"], [], LIST_TIMEOUT)
    if not p["ok"]:
        return None, p.get("error")
    procs = (p.get("result") or {}).get("runningProcesses") or []
    return [x["processIdentifier"] for x in procs
            if str(x.get("executable") or "").startswith(url)], ""


def _no_such_process(err) -> bool:
    """devicectl's terminate error for a pid that has already exited (POSIX ESRCH)."""
    s = str(err or "")
    return "No such process" in s or "NSPOSIXErrorDomain error 3 " in s


def act(action: str, holder: str, *, purpose: str = "", minutes: float = DEFAULT_MINUTES,
        app_path: str = "", bundle_id: str = "", args=None, env=None, console: bool = False,
        timeout: float = 0, source: str = "", destination: str = "",
        domain: str = "appDataContainer", kill: bool = False) -> dict:
    """One entry point for the CLI and the MCP tool."""
    action = str(action or "").strip().lower().replace("-", "_")
    if action not in ACTIONS:
        return {"ok": False, "error": f"unknown action {action!r}; one of {', '.join(ACTIONS)}"}
    if action == "status":
        return status()
    if action == "claim":
        return claim(holder, purpose, minutes)
    if action == "release":
        return release(holder)
    if action in NEEDS_LEASE:
        why = holds(holder)
        if why:
            return {"ok": False, "error": why, "lease": _view(_read_lease())}
    dev, why = resolve()
    if not dev:
        return {"ok": False, "error": why}
    out = {"phone": dev["name"]}

    if action == "info":
        r = _on_phone(dev, ["device", "info", "lockState"], [], LIST_TIMEOUT)
        return dict(out, ok=True, device=dev,
                    lock=r.get("result") if r["ok"] else {"error": r.get("error")},
                    lease=_view(_read_lease()))
    if action == "apps":
        r = _on_phone(dev, ["device", "info", "apps"], [], LIST_TIMEOUT)
        apps = [{k: a.get(k) for k in ("bundleIdentifier", "name", "version", "bundleVersion")}
                for a in ((r.get("result") or {}).get("apps") or [])]
        return dict(out, ok=r["ok"], apps=apps, **({"error": r["error"]} if not r["ok"] else {}))
    if action == "install":
        p, why = _abs(app_path, "app_path")
        if why:
            return {"ok": False, "error": why}
        if not (p.rstrip("/").endswith(".app") and os.path.isdir(p)) and \
                not (p.endswith(".ipa") and os.path.isfile(p)):
            return {"ok": False, "error": f"not an .app folder or .ipa file: {p}"}
        r = _on_phone(dev, ["device", "install", "app"], [p])
        inst = ((r.get("result") or {}).get("installedApplications") or [{}])[0]
        return dict(out, **r, installed=inst.get("bundleID") or inst.get("bundleIdentifier"))
    why = _bundle(bundle_id) if action != "crashes" else ""
    if why:
        return {"ok": False, "error": why}
    if action == "launch":
        args = [str(a) for a in (args or [])]
        why = _app_args_ok(args, _forbidden(load_config()))
        if why:
            return {"ok": False, "error": why}
        rest = ["--terminate-existing"]
        if env:
            if not isinstance(env, dict) or not all(isinstance(k, str) and isinstance(v, str)
                                                    for k, v in env.items()):
                return {"ok": False, "error": "env must be an object of string keys and values"}
            rest += ["--environment-variables", json.dumps(env)]
        if console:
            rest.append("--console")
        t = min(max(float(timeout or CONSOLE_DEFAULT), 5), CONSOLE_MAX) if console else LIST_TIMEOUT
        r = _on_phone(dev, ["device", "process", "launch"], rest + [bundle_id] + args, t)
        pid = ((r.get("result") or {}).get("process") or {}).get("processIdentifier")
        if console and r.get("error") == "devicectl timed out":
            r = dict(r, ok=True, error=None, note=f"console stopped after {t:.0f}s")
        return dict(out, **r, pid=pid)
    if action == "terminate":
        pids, why = _pids_of(dev, bundle_id)
        if why:
            return {"ok": False, "error": why}
        done = []
        for pid in pids:
            r = _on_phone(dev, ["device", "process", "terminate"],
                          ["--pid", str(pid)] + (["--kill"] if kill else []), LIST_TIMEOUT)
            # An app's extension processes (under App.app/PlugIns) exit with the app, so a later
            # pid is often gone by the time it is reached: "No such process" (ESRCH) is success.
            gone = not r["ok"] and _no_such_process(r.get("error"))
            done.append({"pid": pid, "ok": r["ok"] or gone,
                         "error": None if gone else r.get("error"),
                         **({"note": "had already exited"} if gone else {})})
        return dict(out, ok=all(d["ok"] for d in done), terminated=done,
                    note="" if pids else f"{bundle_id} was not running")
    if action == "uninstall":
        return dict(out, **_on_phone(dev, ["device", "uninstall", "app"], [bundle_id]))
    if action in ("copy_from", "crashes"):
        dest, why = _abs(destination, "destination")
        if why:
            return {"ok": False, "error": why}
        if action == "crashes":
            rest = ["--domain-type", "systemCrashLogs", "--source", source or "/",
                    "--destination", dest]
        else:
            if domain not in COPY_DOMAINS:
                return {"ok": False, "error": f"domain must be one of {', '.join(COPY_DOMAINS)}"}
            if not source:
                return {"ok": False, "error": "source (a path inside the container) is needed"}
            rest = ["--domain-type", domain, "--domain-identifier", bundle_id,
                    "--source", source, "--destination", dest]
        os.makedirs(dest, exist_ok=True)
        return dict(out, destination=dest, **_on_phone(dev, ["device", "copy", "from"], rest))
    return {"ok": False, "error": f"unhandled action {action}"}
