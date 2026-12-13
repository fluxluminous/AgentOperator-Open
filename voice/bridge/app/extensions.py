"""Extensions on the voice bridge: what each extension's bridge_ext.py adds (extensions/README.md).

Discovery is the fleet's own rule (fleet/extensions.py discover(), loaded here by path; it is
stdlib only), so the fleet, the bridge and the page always agree on which extensions are present.
AO_EXTENSIONS=off loads none. Each extension's bridge_ext.py is imported and its register(api)
called once per process. All or nothing per extension: an extension that fails to import or
register adds nothing at all and is kept in errors with its exception; this module never raises.

The bridge API (the `api` passed to register):
    api.name, api.root                    the extension's name and folder
    api.module(name)                      a bridge module (app/<name>.py) for its own use, e.g.
                                          listround for Reader, send, refuse, read_round
    api.router(r)                         a FastAPI APIRouter, included by main.py as it is
    api.list_feed(name, spec)             a list for the list round (listround.py FEED_SPEC)
    api.setting(key, spec)                a setting (same shape as settings.py SCHEMA entries); a
                                          key the product already has is updated with the
                                          spec's fields (for example its label)
    api.setting_alias(old, new, values)   a value stored under old is read as new, a write to old
                                          goes to new; values: {old value: new value}
    api.wrapper(kind)                     "[<kind> <id>] said: <words>" is a said-wrapper for an
                                          item of that kind the page presented (presented.py)
    api.file_alias(name, old, env=None)   a product file in the fleet folder (for example
                                          list-round.json) that is missing is read from old, or
                                          from the path in env when that is set

Routes (this module's router, included by main.py):
    GET /api/extensions          {loaded: [names], errors: [{extension, error}], web: [urls]}:
                                 web lists "/x/<name>/index.js" for each loaded extension with a
                                 web/index.js (the page imports each at start)
    GET /x/<name>/<path>         a file of that extension's web/ folder, never outside it
"""

from __future__ import annotations

import importlib.util
import logging
import os
import re
import sys
from pathlib import Path

log = logging.getLogger("fleetvoice.extensions")

REPO = Path(__file__).resolve().parents[3]
SEAM = REPO / "fleet" / "extensions.py"
_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
_KIND = re.compile(r"^[a-z][a-z-]{0,20}$")


def _seam():
    """fleet/extensions.py as a module (by path: the bridge does not import the fleet package)."""
    mod = sys.modules.get("ao_extensions_seam")
    if mod is not None:
        return mod
    spec = importlib.util.spec_from_file_location("ao_extensions_seam", SEAM)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["ao_extensions_seam"] = mod
    try:
        spec.loader.exec_module(mod)
    except Exception:
        sys.modules.pop("ao_extensions_seam", None)
        raise
    return mod


class Registry:
    def __init__(self):
        self.loaded, self.errors = [], []
        self.routers = []        # [(extension, APIRouter)]
        self.feeds = []          # [(name, spec)] in registration order
        self.settings = {}       # key -> spec
        self.aliases = {}        # old key -> (new key, {old value: new value})
        self.wrappers = []       # kinds
        self.files = {}          # product file name -> [(old name, env)]
        self.web = {}            # extension -> its web/ folder (only with web/index.js)


class _Pending:
    """One extension's registrations, kept apart until its register() returns (all or nothing)."""

    def __init__(self, reg: Registry, name: str, root: Path):
        self._reg = reg
        self.name, self.root = name, root
        self.routers, self.feeds, self.settings, self.aliases, self.wrappers, self.files = [], [], {}, {}, [], {}

    def module(self, name: str):
        """A bridge module (voice/bridge/app/<name>.py) for the extension's own use, e.g. listround
        for its Reader, send and refuse."""
        if not re.fullmatch(r"[a-z][a-z0-9_]{0,40}", str(name or "")):
            raise ValueError(f"module {name!r}: a plain module name")
        import importlib
        return importlib.import_module(f"{__package__}.{name}")

    def router(self, r) -> None:
        if not hasattr(r, "routes"):
            raise ValueError("router: needs a FastAPI APIRouter")
        self.routers.append(r)

    def list_feed(self, name: str, spec: dict) -> None:
        from . import listround  # imported here: listround reads this registry too
        name = str(name or "").strip()
        taken = {n for n, _ in self._reg.feeds} | {n for n, _ in self.feeds} | set(listround.BUILTIN)
        if not re.fullmatch(r"[a-z][a-z0-9-]{0,19}", name) or name in taken or name in listround.RESERVED:
            raise ValueError(f"list feed {name!r}: a new lower-case name")
        self.feeds.append((name, listround.check_spec(name, spec)))

    def setting(self, key: str, spec: dict) -> None:
        if not isinstance(spec, dict) or not re.fullmatch(r"[A-Za-z][A-Za-z0-9]{0,40}", str(key or "")):
            raise ValueError(f"setting {key!r}: a key and a spec dict")
        from . import settings as S
        if key not in S.SCHEMA and not {"scope", "type", "default", "label"} <= set(spec):
            raise ValueError(f"setting {key!r}: a new key needs scope, type, default and label")
        self.settings[key] = dict(spec)

    def setting_alias(self, old: str, new: str, values: dict | None = None) -> None:
        if not old or not new or old == new:
            raise ValueError("setting_alias: two different keys")
        self.aliases[str(old)] = (str(new), {str(k): v for k, v in (values or {}).items()})

    def wrapper(self, kind: str) -> None:
        kind = str(kind or "").strip()
        if not _KIND.match(kind):
            raise ValueError(f"wrapper {kind!r}: one lower-case word")
        self.wrappers.append(kind)

    def file_alias(self, name: str, old: str, env: str | None = None) -> None:
        if not _NAME.match(str(name or "")) or not _NAME.match(str(old or "")):
            raise ValueError("file_alias: two plain file names")
        self.files.setdefault(str(name), []).append((str(old), str(env or "")))

    def commit(self) -> None:
        r = self._reg
        r.routers += [(self.name, x) for x in self.routers]
        r.feeds += self.feeds
        r.settings.update(self.settings)
        r.aliases.update(self.aliases)
        r.wrappers += [k for k in self.wrappers if k not in r.wrappers]
        for k, v in self.files.items():
            r.files.setdefault(k, []).extend(v)


_REG: Registry | None = None


def load(fresh: bool = False) -> Registry:
    """Every extension's bridge_ext.py registered once per process (fresh: again). Never raises."""
    global _REG
    if _REG is not None and not fresh:
        return _REG
    reg = Registry()
    _REG = reg  # set first: a register() that reads the registry sees this one
    try:
        found = _seam().discover()
    except Exception as e:  # noqa: BLE001  no seam: no extensions
        reg.errors.append({"extension": "", "error": f"{type(e).__name__}: {e}"[:300]})
        found = []
    for name, folder in found:
        folder = Path(folder)
        f = folder / "bridge_ext.py"
        mod_name = "ao_ext_bridge_" + re.sub(r"\W", "_", name)
        try:
            if f.is_file():
                spec = importlib.util.spec_from_file_location(mod_name, f)
                mod = importlib.util.module_from_spec(spec)
                sys.modules[mod_name] = mod
                spec.loader.exec_module(mod)
                p = _Pending(reg, name, folder)
                mod.register(p)
                p.commit()
            reg.loaded.append(name)
            if (folder / "web" / "index.js").is_file():
                reg.web[name] = folder / "web"
        except Exception as e:  # noqa: BLE001  an extension never stops the bridge
            sys.modules.pop(mod_name, None)
            reg.errors.append({"extension": name, "error": f"{type(e).__name__}: {e}"[:300]})
            log.warning("extension-failed: %s: %s", name, f"{type(e).__name__}: {e}"[:300])
    _apply_settings(reg)
    if reg.loaded:
        log.info("extensions-loaded: %s", ", ".join(reg.loaded))
    return reg


# ---------------------------------------------------------------- settings (applied to settings.SCHEMA)

_SAVED: dict = {}  # key -> the product's own spec before an extension changed it (None: added)


def _apply_settings(reg: Registry) -> None:
    """Put the registered settings and aliases into settings.py, after taking back what an earlier
    load put there (load(fresh=True) in tests). The list round's values follow its feeds."""
    try:
        from . import settings as S
    except Exception as e:  # noqa: BLE001
        reg.errors.append({"extension": "", "error": f"settings: {type(e).__name__}: {e}"[:300]})
        return
    try:
        from . import listround
    except ImportError:  # pragma: no cover  (a bridge without the list round)
        listround = None
    for k, old in list(_SAVED.items()):
        if old is None:
            S.SCHEMA.pop(k, None)
        else:
            S.SCHEMA[k] = old
    _SAVED.clear()
    S.ALIASES.clear()
    for k, spec in reg.settings.items():
        _SAVED.setdefault(k, dict(S.SCHEMA[k]) if k in S.SCHEMA else None)
        S.SCHEMA[k] = {**S.SCHEMA.get(k, {}), **spec}
    key = listround.SETTING if listround else ""
    if key in S.SCHEMA:
        _SAVED.setdefault(key, dict(S.SCHEMA[key]))
        S.SCHEMA[key] = dict(S.SCHEMA[key], values=listround.modes())
    S.ALIASES.update(reg.aliases)


# ---------------------------------------------------------------- what the product reads

def feeds() -> list:
    return list(load().feeds)


def wrappers() -> list:
    return list(load().wrappers)


def routers() -> list:
    return [r for _, r in load().routers]


def file_path(name: str, folder: Path, env: str = "") -> Path:
    """A product file: the path in env when set, else an alias's env path, else folder/name when it
    exists, else the first alias file in folder that exists, else folder/name."""
    import os
    if env and os.environ.get(env):
        return Path(os.environ[env])
    alias = load().files.get(name) or []
    for _, e in alias:
        if e and os.environ.get(e):
            return Path(os.environ[e])
    p = Path(folder) / name
    if p.exists():
        return p
    for old, _ in alias:
        q = Path(folder) / old
        if q.exists():
            return q
    return p


def _released_web() -> Path | None:
    """The released page folder when the bridge serves it (main.py pick_web_dir), else None."""
    if os.environ.get("FLEETVOICE_WEB_DIR"):
        return Path(os.environ["FLEETVOICE_WEB_DIR"])
    rel = REPO / "voice" / "bridge" / "release" / "web"
    return rel if (rel / "index.html").is_file() else None


def web_roots() -> list:
    """[(name, web folder)] of the loaded extensions that have a page module, in load order.
    Where the bridge serves the released page, an extension's page files come from the copy the
    deploy staged beside it (release/web/x/<name>, voice/scripts/deploy.sh stage_page), so a bare
    pull never changes the phone's page before the deploy's tests; with no staged copy yet (the
    first deploy after an extension appears), from the checkout."""
    reg = load()
    released = _released_web()
    out = []
    for n in reg.loaded:
        if n not in reg.web:
            continue
        staged = released / "x" / n if released is not None else None
        out.append((n, staged if staged is not None and (staged / "index.js").is_file() else reg.web[n]))
    return out


def web_files() -> list:
    """[(served path "x/<name>/<rel>", file)] of every extension page file, sorted (the page's
    version hash includes them, main.py web_version)."""
    out = []
    for name, root in web_roots():
        try:
            files = sorted(p for p in Path(root).rglob("*") if p.is_file())
        except OSError:
            continue
        for p in files:
            rel = p.relative_to(root).as_posix()
            if any(part.startswith(".") or part in ("tests", "node_modules") for part in rel.split("/")):
                continue
            out.append((f"x/{name}/{rel}", p))
    return out


def summary() -> dict:
    reg = load()
    return {"loaded": list(reg.loaded), "errors": list(reg.errors),
            "web": [f"/x/{n}/index.js" for n, _ in web_roots()]}


def web_file(name: str, path: str) -> Path | None:
    """The file /x/<name>/<path> serves, strictly inside that extension's web/ folder, or None."""
    root = dict(web_roots()).get(name)
    if root is None or not path or "\\" in path or "\x00" in path:
        return None
    parts = path.split("/")
    if any(p in ("", ".", "..") or p.startswith(".") for p in parts):
        return None
    try:
        base = Path(root).resolve()
        f = (base / path).resolve()
    except (OSError, RuntimeError):
        return None
    if base not in f.parents or not f.is_file():
        return None
    return f


try:
    from fastapi import APIRouter
    from fastapi.responses import FileResponse, JSONResponse
except ImportError:  # pragma: no cover
    router = None
else:
    router = APIRouter()

    @router.get("/api/extensions")
    async def get_extensions():
        return JSONResponse(summary(), headers={"Cache-Control": "no-store"})

    @router.get("/x/{name}/{path:path}", include_in_schema=False)
    async def get_web_file(name: str, path: str):
        f = web_file(name, path)
        if f is None:
            return JSONResponse({"detail": "not found"}, status_code=404)
        # A module must be served as JavaScript (an unknown type is refused by the browser).
        js = f.suffix in (".js", ".mjs")
        return FileResponse(f, **({"media_type": "text/javascript"} if js else {}))
