"""Which Claude models exist right now, for the per-session model picker.

Source, in order (verified on redmac 2026-11-10):
1. Live: GET https://api.anthropic.com/v1/models with Claude Code's own OAuth token
   (login Keychain item "Claude Code-credentials", or a `claude setup-token` file) plus the
   `anthropic-beta: oauth-2025-04-20` header, or ANTHROPIC_API_KEY when one is set. The
   installed `claude` CLI has no non-interactive model list (only the /model TUI), so the
   API is the source that learns about a release the moment it ships.
2. The last good live list, kept on disk (config/models_cache.json).
3. A hand-maintained fallback shipped with the code (app/models_fallback.json).
The picker therefore never comes up empty. Credentials stay in this process: they are
only ever placed in a request header, never logged, printed or put in a process argv.

Grouping: each id is parsed into family (fable, opus, sonnet, haiku, or anything new) and
version. The newest of each family is a top-level row, ordered by tier; everything else
goes under "More models". A family this file has never heard of still gets its own row.

Per-session availability (verified 2026-11-10): a running Claude Code process keeps the
/model list it loaded at startup. A session started before a model was released has no
row for it (FitBot, started Nov 7, had no "Fable 5.2" row; a fresh process of the same
CLI build 2.1.319 lists it). `/model <id>` would reach it, but in an interactive session
that also saves the id as the owner's default for new sessions, so the relay never types it.
Such a model is reported per session as unavailable ("restart this session to use it"),
never hidden for everyone.
"""

from __future__ import annotations

import json
import logging
import os
import re
import time
import urllib.error
import urllib.request
from pathlib import Path

log = logging.getLogger("fleetvoice.models")

API_URL = "https://api.anthropic.com/v1/models?limit=100"
TTL = 3600            # seconds; models change on the order of weeks
FAIL_RETRY = 300      # after a failed live fetch, wait this long before trying again
FALLBACK_FILE = Path(__file__).resolve().parent / "models_fallback.json"
# Best first. A family not listed here sorts after these, newest release first.
TIER_ORDER = ["mythos", "fable", "opus", "sonnet", "haiku"]

_DATE = re.compile(r"^\d{8}$")


def parse_model_id(mid: str) -> dict | None:
    """{family, version: tuple of ints, base: id without [1m]} for a Claude model id, else None.

    claude-fable-5-2 -> fable (5, 2); claude-opus-5 -> opus (5,);
    claude-haiku-4-5-20251001 -> haiku (4, 5); claude-3-5-sonnet-20241022 -> sonnet (3, 5);
    claude-opus-4-8[1m] -> opus (4, 8)."""
    if not isinstance(mid, str) or not mid:
        return None
    base = re.sub(r"\[[^\]]*\]$", "", mid.strip().lower())
    parts = base.split("-")
    if parts and parts[0] == "claude":
        parts = parts[1:]
    family, version = [], []
    for p in parts:
        if _DATE.match(p):
            continue
        if p.isdigit() and len(p) <= 3:
            version.append(int(p))
        elif re.fullmatch(r"[a-z]+", p):
            family.append(p)
        else:
            return None
    if not family or not version:
        return None
    return {"family": "-".join(family), "version": tuple(version), "base": base}


def label_for(mid: str, display_name: str | None = None) -> str:
    """The name the CLI's /model picker shows: "Fable 5.2", "Opus 5", "Haiku 4.5"."""
    if display_name:
        name = re.sub(r"^Claude\s+", "", display_name.strip())
        if name:
            return name
    p = parse_model_id(mid)
    if not p:
        return mid
    fam = " ".join(w.capitalize() for w in p["family"].split("-"))
    return f"{fam} {'.'.join(str(v) for v in p['version'])}"


def _tier(family: str) -> int:
    return TIER_ORDER.index(family) if family in TIER_ORDER else len(TIER_ORDER)


def normalize(raw: list[dict]) -> list[dict]:
    """API rows -> picker entries {id, label, family, version, created_at, context}.
    Rows whose id is not a parseable Claude model are dropped; duplicates keep the first."""
    out, seen = [], set()
    for m in raw or []:
        if not isinstance(m, dict):
            continue
        mid = m.get("id")
        p = parse_model_id(mid)
        if not p or p["base"] in seen:
            continue
        seen.add(p["base"])
        out.append({"id": mid, "label": label_for(mid, m.get("display_name") or m.get("label")),
                    "family": p["family"], "version": ".".join(str(v) for v in p["version"]),
                    "created_at": m.get("created_at") or "",
                    "context": m.get("max_input_tokens") or m.get("context")})
    return out


def _vkey(entry: dict) -> tuple:
    return tuple(int(x) for x in str(entry["version"]).split(".") if x.isdigit())


def group(models: list[dict]) -> dict:
    """{top, more}: top = newest of each family in tier order; more = the rest, by tier then
    version (newest first). Unknown families sort after the known tiers, newest release first."""
    fams: dict[str, list[dict]] = {}
    for m in models:
        fams.setdefault(m["family"], []).append(m)
    for lst in fams.values():
        lst.sort(key=lambda m: (_vkey(m), m.get("created_at") or ""), reverse=True)

    def fam_key(f: str):
        newest = fams[f][0].get("created_at") or ""
        # inverted date string so newer sorts first within the unknown tier
        return (_tier(f), "".join(chr(0x10FFFF - ord(c)) for c in newest), f)

    order = sorted(fams, key=fam_key)
    top = [fams[f][0] for f in order]
    more = [m for f in order for m in fams[f][1:]]
    return {"top": top, "more": more}


def _same(a: str, b: str) -> bool:
    pa, pb = parse_model_id(a), parse_model_id(b)
    if not pa or not pb:
        return (a or "").lower() == (b or "").lower()
    return pa["family"] == pb["family"] and pa["version"] == pb["version"]


class ModelCatalog:
    """Discovered models with an in-memory + disk cache and a static fallback."""

    def __init__(self, cache_path: Path, fetcher=None, clock=time.time, fallback_path: Path = FALLBACK_FILE):
        self.cache_path = Path(cache_path)
        self.fallback_path = Path(fallback_path)
        self.fetcher = fetcher or fetch_live
        self.clock = clock
        self._models: list[dict] | None = None
        self._fetched_at = 0.0
        self._source = ""
        self._last_try = 0.0
        self._error = ""
        # Learned per session: {session_id: {"pid": claude pid or None, "labels": [...]}},
        # labels that session's /model picker did not offer. A new pid (restart) drops it.
        self.lacks: dict[str, dict] = {}
        self._load_disk()

    # -- persistence -------------------------------------------------------------
    def _load_disk(self) -> None:
        try:
            d = json.loads(self.cache_path.read_text())
        except (OSError, ValueError):
            d = {}
        if isinstance(d, dict):
            # The old global "missing" list hid a model from every session after one
            # session lacked it; it is dropped on load (the next save leaves it out).
            lacks = d.get("lacks")
            if isinstance(lacks, dict):
                self.lacks = {sid: {"pid": e.get("pid"), "labels": list(e.get("labels") or [])}
                              for sid, e in lacks.items() if isinstance(e, dict)}
            ms = normalize(d.get("models") or [])
            if ms:
                self._models, self._fetched_at, self._source = ms, float(d.get("fetched_at") or 0), "cache"

    def _save_disk(self) -> None:
        try:
            self.cache_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.cache_path.with_suffix(".tmp")
            tmp.write_text(json.dumps({"fetched_at": self._fetched_at, "models": self._models or [],
                                       "lacks": self.lacks}, indent=1))
            os.replace(tmp, self.cache_path)
        except OSError as e:
            log.warning("models cache write failed: %r", e)

    def _fallback(self) -> list[dict]:
        try:
            return normalize(json.loads(self.fallback_path.read_text()).get("models") or [])
        except (OSError, ValueError, AttributeError):
            return []

    # -- the list ------------------------------------------------------------------
    def get(self, refresh: bool = False, session: str | None = None, proc: dict | None = None) -> dict:
        """Blocking: the current list, fetching live when stale (or when refresh). With a
        session, entries that session cannot switch to carry `unavailable`."""
        now = self.clock()
        stale = self._models is None or now - self._fetched_at >= TTL
        may_try = refresh or now - self._last_try >= FAIL_RETRY
        if refresh and self.lacks:  # a manual refresh retries models a picker lacked
            self.lacks.clear()
            self._save_disk()
        if (stale or refresh) and may_try:
            self._last_try = now
            try:
                ms = normalize(self.fetcher())
                if not ms:
                    raise RuntimeError("empty model list")
                self._models, self._fetched_at, self._source, self._error = ms, now, "live", ""
                self._save_disk()
            except Exception as e:  # noqa: BLE001  (never let discovery break the picker)
                self._error = str(e)[:200]
                log.warning("model discovery failed, using %s: %s",
                            "last good list" if self._models else "fallback", self._error)
        return self.snapshot(session, proc)

    def models(self) -> list[dict]:
        """No network: whatever is loaded (live, disk cache) or the shipped fallback."""
        return self._models or self._fallback()

    def snapshot(self, session: str | None = None, proc: dict | None = None) -> dict:
        ms, source = (self._models, self._source) if self._models else (self._fallback(), "fallback")
        if session:
            ms = [self._with_availability(m, session, proc) for m in ms]
        g = group(ms)
        return {"top": g["top"], "more": g["more"], "source": source,
                "fetched_at": self._fetched_at if self._models else None,
                "stale": not self._models or self.clock() - self._fetched_at >= TTL,
                "error": self._error or None}

    def resolve(self, value: str | None) -> dict | None:
        """The entry a control value names: a model id (any [1m] or date suffix tolerated),
        a picker label ("Fable 5.2"), or a bare family ("fable" = its newest)."""
        if not value:
            return None
        ms = self.models()
        v = value.strip()
        for m in ms:
            if m["id"] == v or m["label"].lower() == v.lower():
                return m
        if parse_model_id(v):
            for m in ms:
                if _same(m["id"], v):
                    return m
        g = group(ms)
        return next((m for m in g["top"] if m["family"] == v.lower()), None)

    # -- per-session availability ---------------------------------------------------
    def _with_availability(self, m: dict, session: str, proc: dict | None) -> dict:
        why = self.unavailable(m, session, proc)
        return {**m, "unavailable": why} if why else m

    def unavailable(self, entry: dict, session: str | None, proc: dict | None = None) -> dict | None:
        """Why `session` cannot switch to `entry`, or None: {code, note}.

        "restart": the session's Claude Code process started before the model was released
        (its /model list predates it), or its picker lacked a model newer than the process.
        "absent": its picker lacked the model for another reason (the CLI never lists it).
        proc = {pid, started_at} of the session's claude process, when known."""
        if not session or not entry:
            return None
        pid = (proc or {}).get("pid")
        started = _epoch(((proc or {}).get("started_at")))
        released = _epoch(entry.get("created_at"))
        newer = bool(started and released and released > started)
        lack = self.lacks.get(session)
        learned = bool(lack and entry["label"] in lack.get("labels", [])
                       and (lack.get("pid") is None or pid is None or lack.get("pid") == pid))
        if newer:
            return {"code": "restart", "note": "Restart this session to use it"}
        if learned:
            return {"code": "absent", "note": "Not in this session's /model list"}
        return None

    def mark_lacking(self, session: str | None, pid: int | None, label: str) -> None:
        """This session's picker had no row for `label` (learned by walking it)."""
        if not session or not label:
            return
        e = self.lacks.get(session)
        if not e or e.get("pid") != pid:
            e = self.lacks[session] = {"pid": pid, "labels": []}
        if label not in e["labels"]:
            e["labels"].append(label)
        while len(self.lacks) > 200:
            self.lacks.pop(next(iter(self.lacks)))
        self._save_disk()

    def mark_present(self, session: str | None, label: str) -> None:
        e = self.lacks.get(session or "")
        if e and label in e.get("labels", []):
            e["labels"].remove(label)
            if not e["labels"]:
                self.lacks.pop(session, None)
            self._save_disk()


def _epoch(v) -> float | None:
    """Seconds since the epoch from epoch seconds, epoch milliseconds or an ISO 8601 string."""
    if isinstance(v, (int, float)) and v > 0:
        return v / 1000.0 if v > 1e12 else float(v)
    if isinstance(v, str) and v:
        from datetime import datetime
        try:
            return datetime.fromisoformat(v.replace("Z", "+00:00")).timestamp()
        except ValueError:
            return None
    return None


def unavailable_sentence(label: str, why: dict | None) -> str:
    """The one sentence the owner sees when a switch is refused. Starts with "This session" so
    the client can put the session's display name in its place."""
    if why and why.get("code") == "restart":
        return f"This session can't switch to {label} until it restarts."
    return f"This session's Claude Code does not offer {label}."


# -- live fetch ----------------------------------------------------------------------
_FLEET_KEYCHAIN = Path(__file__).resolve().parents[3] / "fleet" / "keychain.py"


def _keychain_token() -> str:
    """Claude Code's OAuth access token from the login Keychain, or ''. Read through
    fleet/keychain.py, which never reads a locked keychain, so this background job can
    never put a password dialog on screen. If that file can't be loaded: ''."""
    try:
        import importlib.util
        spec = importlib.util.spec_from_file_location("fleet_keychain", _FLEET_KEYCHAIN)
        kc = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(kc)
    except (OSError, ImportError, AttributeError, SyntaxError):
        return ""
    return kc.claude_code_token()[0]


def _file_token() -> str:
    home = Path.home() / ".agentoperator"
    for p in (home / "fleet" / "accounts" / "default.token", home / "claude_oauth_token"):
        try:
            t = p.read_text().strip()
        except OSError:
            continue
        if t:
            return t
    return ""


def _headers() -> list[dict]:
    """Header sets to try, best first. Each holds a credential; never log them."""
    base = {"anthropic-version": "2023-06-01", "User-Agent": "fleetvoice-models"}
    out = []
    key = os.environ.get("ANTHROPIC_API_KEY", "").strip()
    if key:
        out.append({**base, "x-api-key": key})
    for tok in (_keychain_token(), _file_token()):
        if tok and not any(h.get("Authorization") == f"Bearer {tok}" for h in out):
            out.append({**base, "Authorization": f"Bearer {tok}", "anthropic-beta": "oauth-2025-04-20"})
    return out


def fetch_live() -> list[dict]:
    """The raw /v1/models rows. Raises when no credential works."""
    hs = _headers()
    if not hs:
        raise RuntimeError("no credential for /v1/models (no Keychain login, token file or API key)")
    last = ""
    for h in hs:
        req = urllib.request.Request(API_URL, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=12) as r:
                data = json.loads(r.read()).get("data") or []
            if data:
                return data
            last = "empty list"
        except urllib.error.HTTPError as e:
            last = f"HTTP {e.code}"
        except (OSError, ValueError) as e:
            last = f"request failed: {type(e).__name__}"
    raise RuntimeError(last or "no models")
