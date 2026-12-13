"""The extensions seam, fleet side (fleet/extensions.py and its use in fleet.py, loops.py,
loopfeed.py, liveround.py): a synthetic extension in a temp root (AO_EXTENSIONS_PATH), never the
repo's own extensions folder.

Run: AO_EXTENSIONS=off voice/bridge/.venv/bin/python -m pytest fleet/tests/test_extensions.py -q
"""
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import extensions  # noqa: E402
import fleet  # noqa: E402
import liveround  # noqa: E402
import loopfeed  # noqa: E402
import loops  # noqa: E402

DEMO = '''
def ensure(folder, ctx):
    if not ctx.setting("demo_rule", "FLEET_DEMO_RULE"):
        return {}
    return ctx.ensure_block(folder, "## Demo (fleet standard)\\n- Owner: " + (ctx.owner_name() or "none") + ".\\n")


def register(api):
    api.rule_pack("demo_rule", ensure)
    api.amend("loops.block", "`Kind: to-do` (or a title starting `To-do:`)",
              "`Kind: to-do` or `Kind: errand` (or a title starting `To-do:` or `Errand:`)")
    api.amend("loops.block", "words that are not in the block", "never")
    api.text("weeklyreview.chase_now", "Chase them the demo way.")
    api.loop_kind("errand", r"^errands?\\b", r"(?i)^\\s*errand\\s*:")
'''


def write_ext(root: Path, name: str, body: str, file: str = "fleet_ext.py") -> Path:
    d = root / name
    d.mkdir(parents=True, exist_ok=True)
    (d / file).write_text(body)
    return d


@pytest.fixture
def ext_root(monkeypatch, tmp_path):
    """Extensions on, found only in tmp_path/exts (the repo's own folder is not searched), and a
    fresh registry before and after the test."""
    root = tmp_path / "exts"
    root.mkdir()
    monkeypatch.setattr(extensions, "REPO", tmp_path / "no-repo")
    monkeypatch.delenv("AO_EXTENSIONS", raising=False)
    monkeypatch.delenv("AO_EXTENSIONS_EXAMPLES", raising=False)
    monkeypatch.setenv("AO_EXTENSIONS_PATH", str(root))
    extensions._REG = None
    yield root
    extensions._REG = None


def test_off_loads_nothing(ext_root, monkeypatch):
    write_ext(ext_root, "demo", DEMO)
    monkeypatch.setenv("AO_EXTENSIONS", "off")
    assert extensions.discover() == []
    reg = extensions.load(fresh=True)
    assert reg.loaded == [] and extensions.rule_packs() == [] and extensions.loop_kinds() == []


def test_rule_pack_is_ensured_after_the_product_blocks(ext_root, monkeypatch, tmp_path):
    write_ext(ext_root, "demo", DEMO)
    monkeypatch.setenv("FLEET_OWNER_NAME", "Jordan")
    d = tmp_path / "agent"
    d.mkdir()
    assert "demo_rule" not in fleet._ensure_standard_rules(str(d))  # {}: nothing reported
    monkeypatch.setenv("FLEET_DEMO_RULE", "1")
    r = fleet._ensure_standard_rules(str(d))
    assert r["demo_rule"] == "added" and list(r)[-1] == "demo_rule"
    text = (d / "CLAUDE.md").read_text()
    assert text.endswith("## Demo (fleet standard)\n- Owner: Jordan.\n")
    assert fleet._ensure_standard_rules(str(d))["demo_rule"] == "present"


def test_a_setting_reads_the_env_first_then_the_fleet_config(ext_root, monkeypatch, tmp_path):
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"demo_rule": "from-config"})
    monkeypatch.delenv("FLEET_DEMO_RULE", raising=False)
    assert fleet._ext_setting("demo_rule", "FLEET_DEMO_RULE") == "from-config"
    monkeypatch.setenv("FLEET_DEMO_RULE", "")  # set at all, even empty, wins
    assert fleet._ext_setting("demo_rule", "FLEET_DEMO_RULE") == ""


def test_a_failing_pack_is_reported_under_its_key(ext_root, tmp_path):
    write_ext(ext_root, "demo", "def register(api):\n    api.rule_pack('bad', lambda f, c: 1 / 0)\n")
    d = tmp_path / "agent"
    d.mkdir()
    r = fleet._ensure_standard_rules(str(d))
    assert r["bad"] == "not added (ZeroDivisionError)" and r["open_loops"] == "added"


def test_amend_applies_when_found_once_and_skips_otherwise(ext_root, monkeypatch, tmp_path):
    write_ext(ext_root, "demo", DEMO)
    b = fleet._loops_block(str(tmp_path), "Jordan")
    old = "`Kind: to-do` (or a title starting `To-do:`)"
    assert b == loops.block("Jordan").replace(old, "`Kind: to-do` or `Kind: errand` (or a title "
                                                   "starting `To-do:` or `Errand:`)")
    assert extensions.amended("loops.block", "no match here") == "no match here"
    twice = old + " " + old  # found more than once: left as it is
    assert extensions.amended("loops.block", twice) == twice


def test_text_replaces_a_named_line(ext_root):
    import weeklyreview
    write_ext(ext_root, "demo", DEMO)
    t = weeklyreview.chase_text([{"id": "L-1", "title": "x", "chase_after": "2026-12-10"}], "2026-12-10")
    assert t.endswith("\nChase them the demo way.")
    assert extensions.text("weeklyreview.chase_ask", "default") == "default"


def test_loop_kind_reaches_loops_loopfeed_and_liveround(ext_root):
    write_ext(ext_root, "demo", DEMO)
    assert loops.list_kind_names() == ("to-do", "errand")
    assert loops._kind("Errands") == "errand" and loops._kind("task") == "to-do"
    assert loopfeed.round_kind({"title": "Errand: hardware"}) == "errand"
    assert loopfeed.round_kind({"kind": "errand"}) == "errand"
    r = loopfeed.reasons()  # an extension's kind comes right after the to-do reasons
    assert r[r.index("to-do-cap") + 1] == "errand" and r.index("errand") < r.index("blocked-by")
    assert loops.list_item_ids({"kind": "errand", "closes_when": "[errand hw-3] is done"}) == {"hw-3"}
    res = loopfeed.classify([{"agent": "A", "id": "L-1", "machine": "m", "kind": "errand",
                              "since": "2026-12-09"}], now=0)
    assert res["excluded"] == {"errand": 1}
    assert liveround.items_text([{"id": "hw-3", "kind": "errand", "title": "Hardware"}]) == "errand hw-3 (Hardware)"


def test_without_the_kind_it_is_an_ordinary_value(ext_root):
    assert loops.list_kind_names() == ("to-do",)
    assert loops._kind("Errands") == "errands" and loopfeed.round_kind({"title": "Errand: x"}) == ""
    assert liveround.items_text([{"id": "hw-3", "kind": "errand"}]) == "to-do hw-3"


def test_registration_is_all_or_nothing_and_errors_are_kept(ext_root):
    write_ext(ext_root, "a-good", DEMO)
    write_ext(ext_root, "b-half", "def register(api):\n    api.rule_pack('half', lambda f, c: {})\n"
                                  "    api.text('no.such.key', 'x')\n")
    write_ext(ext_root, "c-broken", "import no_such_module_anywhere\n")
    reg = extensions.load(fresh=True)
    assert reg.loaded == ["a-good"]
    assert [k for k, _ in extensions.rule_packs()] == ["demo_rule"]  # b-half's pack was undone
    errs = {e["extension"]: e["error"] for e in extensions.errors()}
    assert errs["b-half"].startswith("ValueError: text 'no.such.key'")
    assert errs["c-broken"].startswith("ModuleNotFoundError")


def test_example_folders_load_only_when_asked(ext_root, monkeypatch):
    write_ext(ext_root, "example-demo", DEMO)
    write_ext(ext_root, "_hidden", DEMO)
    assert extensions.discover() == []
    monkeypatch.setenv("AO_EXTENSIONS_EXAMPLES", "1")
    assert [n for n, _ in extensions.discover()] == ["example-demo"]


def test_the_extensions_command_prints_loaded_and_errors(ext_root, capsys):
    write_ext(ext_root, "demo", DEMO)
    write_ext(ext_root, "broken", "raise RuntimeError('boom')\n")
    fleet.cmd_extensions([])
    out = json.loads(capsys.readouterr().out)
    assert out["loaded"] == ["demo"]
    assert out["errors"] == [{"extension": "broken", "error": "RuntimeError: boom"}]


def test_text_keys_are_the_ones_the_product_reads():
    """Every key an extension may amend or replace is read somewhere in the product."""
    here = Path(__file__).resolve().parents[1]
    src = "".join((here / f).read_text() for f in ("fleet.py", "weeklyreview.py", "account.py",
                                                    "liveround.py", "screencontrol.py"))
    for key in extensions.TEXT_KEYS:
        assert f'"{key}"' in src, key


def test_a_broken_extension_warns_and_standard_rules_refuses(ext_root, tmp_path, capsys, monkeypatch):
    write_ext(ext_root, "demo", DEMO)
    write_ext(ext_root, "broken", "def register(api)\n    pass\n")  # a syntax error
    monkeypatch.setattr(fleet, "_EXT_WARNED", set())
    d = tmp_path / "agent"
    d.mkdir()
    r = fleet._ensure_standard_rules(str(d))  # never raises
    assert list(r) == ["refused"]
    assert "broken: SyntaxError" in r["refused"] and "no rule blocks written" in r["refused"]
    assert not (d / "CLAUDE.md").exists()  # nothing written, not even the product's blocks
    err = capsys.readouterr().err
    assert err.count("fleet: WARNING extension broken failed to load (SyntaxError") == 1
    fleet._ensure_standard_rules(str(d))  # warned once per process
    assert "WARNING" not in capsys.readouterr().err
    fleet.cmd_extensions([])  # the extensions command still lists it
    out = json.loads(capsys.readouterr().out)
    assert out["loaded"] == ["demo"] and out["errors"][0]["extension"] == "broken"
    (ext_root / "broken" / "fleet_ext.py").write_text("def register(api):\n    pass\n")
    extensions.load(fresh=True)  # fixed: the rollout writes again
    assert fleet._ensure_standard_rules(str(d))["open_loops"] == "added"


def test_fleet_runs_with_a_missing_extension_file(ext_root, tmp_path):
    import subprocess
    write_ext(ext_root, "broken", "import no_such_module_anywhere\n")
    write_ext(ext_root, "gone", "open('/no/such/file/anywhere.json').read()\n")  # a missing file
    env = dict(__import__("os").environ, AO_EXTENSIONS_PATH=str(ext_root), HOME=str(tmp_path))
    fleet_py = Path(__file__).resolve().parents[1] / "fleet.py"
    p = subprocess.run([sys.executable, str(fleet_py), "extensions"], capture_output=True, text=True,
                       env=env, timeout=60)
    assert p.returncode == 0, p.stderr
    errs = {e["extension"]: e["error"] for e in json.loads(p.stdout.strip().splitlines()[-1])["errors"]}
    assert errs["broken"].startswith("ModuleNotFoundError") and errs["gone"].startswith("FileNotFoundError")
    assert "fleet: WARNING extension broken failed to load (ModuleNotFoundError" in p.stderr
    assert "fleet: WARNING extension gone failed to load (FileNotFoundError" in p.stderr


def test_the_path_lookups_are_cached_not_repeated_per_loop(ext_root, monkeypatch):
    write_ext(ext_root, "demo", DEMO)
    calls = []
    for mod in (loops, loopfeed):
        real = mod._real
        monkeypatch.setattr(mod, "_real", lambda p, real=real: (calls.append(p), real(p))[1])
    loops.reset_extensions_cache()
    loopfeed.reset_loops_cache()
    rows = [{"kind": ("errand", "", "to-do")[i % 3], "title": f"Errand: {i}"} for i in range(800)]
    kinds = [loopfeed.round_kind(r) for r in rows]
    assert set(kinds) == {"errand", "to-do"}
    assert len(calls) <= 4  # each module's own path and the loaded module's path, once each
    loops.reset_extensions_cache()
    loopfeed.reset_loops_cache()
