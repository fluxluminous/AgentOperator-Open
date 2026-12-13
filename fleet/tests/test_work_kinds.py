"""His kinds of work in the fleet (Dec 8, 2026): a Context line, an ask's context and the round's
refresh may name any kind on his list (kept by the voice bridge, GET /api/workkinds), by id or name.

Casey, Dec 8, about 10 AM, by voice, to [the owner's words, omitted]

: "Yes, please."
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
import loopfeed as F  # noqa: E402
import loops  # noqa: E402

from test_clarify_filter import L, QUICK  # noqa: E402,F401  (fixture)

SEED = [{"id": "desk", "name": "Computer work"}, {"id": "shop", "name": "Hands-on work"}]
MINE = SEED + [{"id": "phone-calls", "name": "Phone calls"}]
HEAD = "# Open loops: CoinBot\nReviewed: 2026-12-01\n\n## Open\n\n"
BASE = ("### L-4 Call the bank\n- Waits on: Casey\n- Since: 2026-12-06\n"
        "- Closes when: he calls\n")


def one(context: str) -> dict:
    text = HEAD + BASE + f"- Context: {context}\n- Status: open\n"
    return loops.parse(text, owner="Casey", today="2026-12-08")["loops"][0]


def test_the_seed_until_the_bridge_says_otherwise():
    assert loops.work_kinds() == SEED
    assert loops.context_value("Computer work") == ("desk", True)
    assert loops.context_value("phone calls") == ("phone calls", False)
    lp = one("Phone calls")
    assert lp["context"] == "" and lp["context_unknown"] and lp["context_raw"] == "Phone calls"
    assert any("voice, screen, desk, shop or errands" in x for x in lp["problems"])


def test_a_context_line_names_a_kind_by_id_or_name():
    loops.set_work_kinds(MINE)
    for raw in ("phone-calls", "Phone calls", "PHONE CALLS (the bank)", "phone calls."):
        assert loops.context_value(raw) == ("phone-calls", True), raw
    for raw, want in (("voice", "voice"), ("Screen", "screen"), ("desk (a draft)", "desk"), ("shop", "shop"),
                      ("agenda: Theo", "agenda: Theo")):
        assert loops.context_value(raw) == (want, True)
    assert loops.context_value("juggling")[1] is False
    lp = one("Phone calls")
    assert lp["context"] == "phone-calls" and not lp["context_unknown"] and lp["problems"] == []
    lp = one("juggling")
    assert lp["problems"] and "phone-calls (Phone calls)" in lp["problems"][0]


def test_the_list_comes_from_the_bridge_and_is_kept_on_this_mac(tmp_path, monkeypatch):
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "_work_kinds_fetch", lambda: MINE)
    assert fleet._work_kinds(0) == MINE
    assert json.loads((tmp_path / "work_kinds.json").read_text())["kinds"] == MINE
    # a new process reads the copy kept here before anything else
    monkeypatch.setattr(loops, "_KINDS", None)
    monkeypatch.setattr(loops, "_kinds_loaded", False)
    assert fleet._loops_mod().work_kinds() == MINE
    # the bridge silent: the last copy stays
    monkeypatch.setattr(fleet, "_work_kinds_fetch", lambda: None)
    assert fleet._work_kinds(0) == MINE


def test_agent_loops_carries_his_list(monkeypatch):
    def ble(method, path, body=None, timeout=30, headers=None, relay=True):
        assert path == "/api/herenow" and relay is False
        return {"ok": True, "contexts": ["voice", "screen"], "why": "known", "filter": True, "kinds": MINE}
    monkeypatch.setattr(fleet, "_ble", ble)
    monkeypatch.setattr(fleet, "_work_kinds_set", lambda k: loops.set_work_kinds(k))
    out = fleet._with_owner_contexts({"loops": []})
    assert out["owner_contexts"]["kinds"] == MINE and loops.work_kinds() == MINE


def test_ask_owner_accepts_a_kind_on_his_list(L, monkeypatch):  # noqa: F811
    monkeypatch.setattr(fleet, "_work_kinds_fetch", lambda: MINE)
    out = L.ask(**dict(QUICK, context="Phone calls"), loop_id="L-4")
    assert out["ok"] and out["recorded"], out
    assert L.ledger()[out["id"]]["context"] == "phone-calls"


def test_ask_owner_refuses_a_kind_he_does_not_have(L, monkeypatch):  # noqa: F811
    monkeypatch.setattr(fleet, "_work_kinds_fetch", lambda: SEED)
    out = L.ask(**dict(QUICK, context="Phone calls"))
    assert out["missing"] == ["context"] and "context 'Phone calls' is not one the fleet knows" in out["why"]
    monkeypatch.setattr(fleet, "_work_kinds_fetch", lambda: MINE)
    out = L.ask(**dict(QUICK, context="juggling"), now=L_T + 5)
    assert "phone-calls (Phone calls)" in out["why"]


L_T = 1_800_000_000.0


def test_the_refresh_sentence_names_his_kinds():
    assert F.refresh_where(["voice", "screen", "phone-calls"]).startswith(
        " Where he is now he can only deal with voice and screen and phone-calls:")
    assert F.refresh_where(["voice", "screen", "desk", "shop"]) == ""  # word for word as before
    assert F.refresh_where([]) == ""
