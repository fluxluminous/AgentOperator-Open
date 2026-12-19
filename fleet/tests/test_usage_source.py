"""A local usage source (2026-12-16): one number for every account together, each account listed
with its share used and when it rolls over, and no number at all when no reading is fresh."""
import json
import sys
import time

import fleet

NOW = time.time()
FUTURE = NOW + 2 * 86400
PAST = NOW - 3600


def norm(data, as_of=NOW):
    return fleet._usage_normalise(data, as_of, NOW)


def test_total_is_the_mean_of_equal_allowances_and_others_are_listed_only():
    out = norm({"accounts": [
        {"name": "a", "pct": 1, "resets_at": FUTURE},
        {"name": "b", "pct": 39, "resets_at": FUTURE},
        {"name": "c", "pct": 50, "resets_at": FUTURE, "in_total": False}]})
    assert out["total"] == {"pct": 20.0, "count": 2}
    assert [a["name"] for a in out["accounts"]] == ["a", "b", "c"]
    assert out["accounts"][2]["in_total"] is False
    assert out["stale"] is False
    assert out["accounts"][0]["reset_text"].endswith(("AM", "PM"))
    assert out["accounts"][0]["resets_in"].startswith(("1d", "2d"))


def test_weights_give_the_used_share_of_the_allowances_together():
    out = norm([{"name": "big", "pct": 10, "weight": 3}, {"name": "small", "pct": 90, "weight": 1}])
    assert out["total"]["pct"] == 30.0


def test_a_window_that_rolled_over_with_no_reading_since_counts_as_unused():
    out = norm([{"name": "a", "pct": 100, "resets_at": PAST}, {"name": "b", "pct": 40}])
    a = out["accounts"][0]
    assert a["pct"] == 0.0 and a["rolled_over"] and a["rolled_over_text"].startswith("rolled over ")
    assert out["total"]["pct"] == 20.0


def test_no_fresh_reading_gives_no_total_but_keeps_the_list():
    out = norm([{"name": "a", "pct": 40}], as_of=NOW - 2 * 3600)
    assert out["stale"] is True and out["total"] is None
    assert out["accounts"][0]["pct"] == 40.0
    assert out["as_of_text"].startswith("as of ")


def test_iso_times_with_z_and_bad_rows():
    out = norm({"as_of": "2099-01-01T00:00:00.000Z",
                "accounts": [{"name": "a", "pct": "x"}, "junk", {"name": "b"},
                             {"name": "c", "pct": 150, "resets_at": "2099-12-18T17:00:00.000Z"}]})
    assert [a["name"] for a in out["accounts"]] == ["c"]
    assert out["accounts"][0]["pct"] == 100.0
    assert out["total"]["pct"] == 100.0


def test_no_source_means_no_accounts(monkeypatch):
    monkeypatch.delenv("FLEET_USAGE_SOURCE", raising=False)
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    monkeypatch.setenv("AO_EXTENSIONS", "off")
    assert fleet._usage_accounts() is None
    monkeypatch.setenv("FLEET_USAGE_SOURCE", "off")
    assert fleet._usage_accounts() is None


def test_a_command_source(monkeypatch, tmp_path):
    script = tmp_path / "reader.py"
    script.write_text("import json\nprint(json.dumps({'accounts': [{'name': 'w', 'pct': 12}]}))\n")
    monkeypatch.setenv("FLEET_USAGE_SOURCE", f"{sys.executable} {script}")
    fleet._USAGE_SOURCE_MEMO.clear()
    out = fleet._usage_accounts()
    assert out["total"] == {"pct": 12.0, "count": 1} and out["stale"] is False


def test_a_failing_command_says_so_plainly(monkeypatch, tmp_path):
    monkeypatch.setenv("FLEET_USAGE_SOURCE", f"{sys.executable} -c 'import sys; sys.exit(1)'")
    fleet._USAGE_SOURCE_MEMO.clear()
    out = fleet._usage_accounts()
    assert out["total"] is None and out["stale"] is True and out["error"]


def test_a_file_source_from_config(monkeypatch, tmp_path):
    f = tmp_path / "usage.json"
    f.write_text(json.dumps([{"name": "w", "pct": 7}]))
    monkeypatch.delenv("FLEET_USAGE_SOURCE", raising=False)
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"usage_source": {"file": str(f)}})
    fleet._USAGE_SOURCE_MEMO.clear()
    assert fleet._usage_accounts()["total"]["pct"] == 7.0


def test_an_extension_can_name_the_source(monkeypatch):
    monkeypatch.delenv("FLEET_USAGE_SOURCE", raising=False)
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    ext = fleet._extensions_mod()
    monkeypatch.setattr(ext, "data", lambda key, default=None:
                        {"command": ["/bin/echo", "[]"]} if key == "quota.usage_source" else default)
    assert fleet._usage_source_spec() == {"command": ["/bin/echo", "[]"]}
    assert "quota.usage_source" in ext.DATA_KEYS
