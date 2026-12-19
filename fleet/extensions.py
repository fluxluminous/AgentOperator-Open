"""extensions: optional packages that add to Agent Operator without changing the product.

Why this exists: an owner often has rules, feeds and agents of his own that are not part of the
product. They live in an extension, a folder the product loads only when it is present, so the
product code stays the same for everyone and works with no extension at all.

An extension is a folder with any of these files:
    fleet_ext.py    def register(api): ...      this module (rule packs, texts, loop kinds)
    bridge_ext.py   def register(api): ...      voice/bridge/app/extensions.py (routes, list feeds,
                                                settings)
    web/index.js    export function register(api) {...}   voice/web/extensions.js (page hooks)
    tests/          its own tests (run with the private suites, never by the product's)
See extensions/README.md for the whole API with an example.

Where extensions are found, in this order (the first folder of a name wins):
    <repo>/extensions/<name>/
    ~/.agentoperator/extensions/<name>/
    every folder named in AO_EXTENSIONS_PATH (os.pathsep separated), each a root of the same shape
A folder whose name starts with "." or "_" is never loaded, and example-* folders only when
AO_EXTENSIONS_EXAMPLES=1. AO_EXTENSIONS=off loads none (the product's own tests prove it works
alone this way).

Never raises: an extension that fails to import or register is skipped and kept in errors()
with its exception's type and message, and the product goes on as if it were absent.

The fleet API (the `api` passed to register):
    api.name, api.root                  the extension's name and folder
    api.rule_pack(key, ensure)          a standard CLAUDE.md block of its own, ensured by
                                        fleet.py standard-rules after the product's blocks.
                                        ensure(folder, ctx) -> {"status": ...} or {} (nothing to
                                        report); ctx: see RuleContext. Reported under key.
    api.amend(key, old, new)            replace `old` (exactly once) with `new` in the product
                                        text named key (amended(); keys are listed in TEXT_KEYS)
    api.text(key, value)                a named product text replaced as a whole (text())
    api.loop_kind(kind, words, title, label)
                                        an extra `Kind:` value for open loops that goes to the
                                        list round, not Lightning round. words: a regex for the
                                        values that mean it (matched at the start, lower case);
                                        title: a regex for a title prefix that means it; label:
                                        its group's name in the loops audit (optional).
    api.file_alias(name, old)           a product file in the fleet folder (for example
                                        list-round.json) that is missing is read from old
                                        (file_in), as the bridge's file_alias does.
"""

from __future__ import annotations

import importlib.util
import os
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
FILES = ("fleet_ext.py", "bridge_ext.py", "web/index.js")

# Product texts an extension may amend or replace (amend / text). A key not listed here is
# refused at registration, so a typo never silently does nothing.
TEXT_KEYS = (
    "loops.block",               # the Open loops (fleet standard) block as written, GTD and task
                                 # lines included (fleet.py _loops_block)
    "weeklyreview.chase_ask",    # the weekly ask's chase line (weeklyreview.CHASE_ASK)
    "weeklyreview.chase_now",    # the Chase after message's closing line (weeklyreview.CHASE_NOW)
    "account.timed_jobs",        # the account switch checklist's timed jobs line (account.py)
    "liveround.item_rule",       # the round's prepare rule for list items (liveround.ITEM_RULE)
    "liveround.items_intro",     # its line naming them, {items} filled in (liveround.ITEMS_INTRO)
    "account.handoff_words",     # the owner's words closing the account handoff (account.py)
    "screencontrol.quote",       # the owner's words after the screen rule, OWNER filled in
                                 # (screencontrol.block, only when the owner is named)
)

# Named product data an extension may replace as a whole (api.data); each key's shape is
# documented where it is read.
DATA_KEYS = (
    "ownerevents.vocab",         # owner event channels: {"channels", "aliases", "words"}
                                 # (ownerevents._vocab)
    "otheragents.quotes",        # the owner's words after three rules: {"Q1".."Q3": text}
    "testphone.owner_phones",    # the owner's own phones, never a test target: [{"name",
                                 # "identifier", "udid"}] (testphone._owner_phones)
    "quota.usage_source",        # a local usage source when no setting names one: a command
                                 # line, {"command": [argv]} or {"file": path}
                                 # (fleet.py _usage_source_spec)
    "grokview.private_default",  # the Grok fleet view's private agents when no setting names
                                 # them: a comma list (grokview.private_default; none: every agent)
    "fleet.mailman_personas",    # persona names of the agent whose relay turns are errands for
                                 # other agents: [names] (fleet.py _mailman_personas; none: no agent)
    "outsidework.secret_env",    # extra words that mark an environment variable as secret for
                                 # outside workers: [words] (outsidework._secret_env)
    "outsidework.trailers",      # the commit trailer per outside engine: {"codex", "gemini"}
                                 # (outsidework.trailer; default: the engine's name only)
)


def roots() -> list:
    """The folders searched for extensions, in order (existing ones only)."""
    out = [REPO / "extensions", Path.home() / ".agentoperator" / "extensions"]
    for p in str(os.environ.get("AO_EXTENSIONS_PATH") or "").split(os.pathsep):
        if p.strip():
            out.append(Path(os.path.expanduser(p.strip())))
    seen, keep = set(), []
    for r in out:
        try:
            real = r.resolve()
        except OSError:
            continue
        if real not in seen and real.is_dir():
            seen.add(real)
            keep.append(r)
    return keep


def enabled() -> bool:
    return str(os.environ.get("AO_EXTENSIONS") or "").strip().casefold() not in (
        "off", "0", "no", "false", "none")


def discover() -> list:
    """[(name, folder)] of every extension to load, in order; [] when AO_EXTENSIONS is off."""
    if not enabled():
        return []
    examples = str(os.environ.get("AO_EXTENSIONS_EXAMPLES") or "").strip() in ("1", "true", "yes")
    found, names = [], set()
    for root in roots():
        try:
            kids = sorted(p for p in root.iterdir() if p.is_dir())
        except OSError:
            continue
        for d in kids:
            n = d.name
            if n.startswith((".", "_")) or n in names:
                continue
            if n.startswith("example-") and not examples:
                continue
            if not any((d / f).is_file() for f in FILES):
                continue
            names.add(n)
            found.append((n, d))
    return found


class RuleContext:
    """What a rule pack's ensure(folder, ctx) may use. Filled in by fleet.py."""

    def __init__(self, ensure_block, remove_block, owner_name, owner_name_known, personas, setting,
                 has_rule):
        self.ensure_block = ensure_block          # (folder, text, update=True) -> detail
        self.remove_block = remove_block          # (folder, outline_text) -> detail
        self.owner_name = owner_name              # () -> str ('' when none is set)
        self.owner_name_known = owner_name_known  # () -> str (this Mac's, else the roll-up's)
        self.personas = personas                  # () -> [(name, cwd)]
        self.setting = setting                    # (key, env=None) -> value (env var wins when set)
        self.has_rule = has_rule                  # (text, heading) -> bool


class _Api:
    def __init__(self, reg: "Registry", name: str, root: Path):
        self._reg, self.name, self.root = reg, name, root

    def rule_pack(self, key: str, ensure) -> None:
        key = str(key or "").strip()
        if not key or not callable(ensure) or key in dict(self._reg.packs):
            raise ValueError(f"rule pack {key!r}: needs a new key and a callable")
        self._reg.packs.append((key, ensure))

    def amend(self, key: str, old: str, new: str) -> None:
        if key not in TEXT_KEYS or not old:
            raise ValueError(f"amend {key!r}: unknown text key or empty old text")
        self._reg.amends.setdefault(key, []).append((str(old), str(new)))

    def text(self, key: str, value: str) -> None:
        if key not in TEXT_KEYS:
            raise ValueError(f"text {key!r}: unknown text key")
        self._reg.texts[key] = str(value)

    def data(self, key: str, value) -> None:
        if key not in DATA_KEYS:
            raise ValueError(f"data {key!r}: unknown data key")
        self._reg.data[key] = value

    def loop_kind(self, kind: str, words: str, title: str = "", label: str = "") -> None:
        kind = str(kind or "").strip().casefold()
        if not re.fullmatch(r"[a-z][a-z-]{1,20}", kind):
            raise ValueError(f"loop kind {kind!r}: one lower-case word")
        self._reg.kinds.append({"kind": kind, "words": re.compile(words),
                                "title": re.compile(title) if title else None,
                                "label": " ".join(str(label or "").split())[:80]})


    def file_alias(self, name: str, old: str) -> None:
        ok = re.compile(r"[\w.-]{1,80}")
        if not ok.fullmatch(str(name or "")) or not ok.fullmatch(str(old or "")):
            raise ValueError("file_alias: two plain file names")
        self._reg.files.setdefault(str(name), []).append(str(old))


class Registry:
    def __init__(self):
        self.packs, self.amends, self.texts, self.kinds = [], {}, {}, []
        self.files, self.data = {}, {}
        self.loaded, self.errors = [], []


_REG = None


def load(fresh: bool = False) -> Registry:
    """Every extension's fleet_ext.py registered once per process (fresh: again)."""
    global _REG
    if _REG is not None and not fresh:
        return _REG
    reg = Registry()
    for name, folder in discover():
        f = folder / "fleet_ext.py"
        if not f.is_file():
            continue
        mod_name = "ao_ext_fleet_" + re.sub(r"\W", "_", name)
        try:
            spec = importlib.util.spec_from_file_location(mod_name, f)
            mod = importlib.util.module_from_spec(spec)
            sys.modules[mod_name] = mod
            spec.loader.exec_module(mod)
            snap = (list(reg.packs), {k: list(v) for k, v in reg.amends.items()}, dict(reg.texts),
                    list(reg.kinds), {k: list(v) for k, v in reg.files.items()}, dict(reg.data))
            try:
                mod.register(_Api(reg, name, folder))
            except Exception:
                reg.packs, reg.amends, reg.texts, reg.kinds, reg.files, reg.data = snap  # all or nothing
                raise
            reg.loaded.append(name)
        except Exception as e:  # noqa: BLE001  an extension never stops the product
            sys.modules.pop(mod_name, None)
            reg.errors.append({"extension": name, "error": f"{type(e).__name__}: {e}"[:300]})
    _REG = reg
    return reg


def errors() -> list:
    return list(load().errors)


def rule_packs() -> list:
    """[(key, ensure)] in registration order."""
    return list(load().packs)


def amended(key: str, text: str) -> str:
    """text with every registered amendment for key applied (an amendment whose old text is
    not found exactly once is skipped, so a product change never doubles or garbles a text)."""
    for old, new in load().amends.get(key, ()):
        if text.count(old) == 1:
            text = text.replace(old, new)
    return text


def text(key: str, default: str) -> str:
    """The named product text: an extension's replacement, else default."""
    return load().texts.get(key, default)


def data(key: str, default=None):
    """The named product data: an extension's replacement, else default."""
    return load().data.get(key, default)


def loop_kinds() -> list:
    """[{"kind", "words", "title", "label"}] registered by extensions."""
    return list(load().kinds)


def file_in(folder, name: str):
    """folder/name, or, when it is missing, the first existing file an extension names for it
    (file_alias); folder/name again when none exists."""
    from pathlib import Path as _P
    p = _P(folder) / name
    if p.exists():
        return p
    for old in load().files.get(name, ()):
        q = _P(folder) / old
        if q.exists():
            return q
    return p
