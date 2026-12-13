"""The shared knowledge index (Dec 8, 2026): a catalog of knowledge stores, pointers only. The owner
on Dec 8: a fleet JSON ledger now ("That sounds like a good move."), a keeper agent ("Yes,
please."), open by default with walls around secrets and raw private messages and reads logged
([the owner's words, omitted]). Fictional stores and agents only; every clock pinned."""
import json
from datetime import datetime

import pytest

import fleet
import knowledge as Kn

T = datetime(2026, 12, 8, 14, 0).timestamp()
DAY = 86400.0
OPERATOR = {"trust": "verified", "session_id": "OP", "name": "operator", "machine": "alpha"}
ANNA = {"trust": "verified", "session_id": "s1", "name": "AnnaBot", "machine": "alpha"}
BEN = {"trust": "verified", "session_id": "s2", "name": "BenBot", "machine": "alpha"}
KEEPER = {"trust": "verified", "session_id": "s3", "name": "Keeper", "machine": "alpha"}
FAR = {"trust": "remote", "session_id": "s4", "name": "FarBot", "machine": "beta", "from_host": "beta"}
NOBODY = {"trust": "unverified", "claimed": "AnnaBot", "machine": "alpha"}

GARDEN = {"id": "garden-wiki", "name": "Garden wiki", "mac": "alpha",
          "entry_point": "~/code/Garden/wiki/index.md", "holds": ["seed prices", "supplier orders"],
          "aliases": ["seeds"], "cadence": "weekly", "context": "business", "projects": ["Greenhouse"]}
VAULT = {"id": "clara-keys", "name": "Clara's key folder", "holds": ["api keys and tokens"],
         "context": "business"}
INBOX = {"id": "clara-inbox", "name": "Message archive", "entry_point": "~/code/AnnaBot/archive/raw",
         "holds": ["raw message text from every channel", "people notes"], "context": "both"}


@pytest.fixture
def F(tmp_path, monkeypatch):
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {"machine": "alpha", "persona": "operator"})
    monkeypatch.setattr(fleet, "_this_machine", lambda: "alpha")
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: True)
    monkeypatch.setattr(fleet, "_remote", lambda *a, **k: pytest.fail("never ssh"))
    monkeypatch.setattr(fleet, "_sender_is_operator",
                        lambda s, mode="local": (s or {}).get("session_id") == "OP")
    (tmp_path / "knowledge-config.json").write_text(json.dumps(
        {"keepers": ["Keeper"], "scrub_words": str(tmp_path / "scrub.txt")}))
    (tmp_path / "scrub.txt").write_text("# personal terms\nZebedee\n")
    return tmp_path


def _access(F):
    p = F / "knowledge-access.jsonl"
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


def test_set_creates_own_entry_with_provenance(F):
    r = fleet._knowledge_set_local(ANNA, json.dumps(GARDEN), now=T)
    assert r["ok"] and r["created"] and r["id"] == "garden-wiki"
    e = fleet._knowledge_read()["entries"]["garden-wiki"]
    assert e["owner"] == "AnnaBot" and e["written_by"]["name"] == "AnnaBot"
    assert e["written_at"] == T and e["wall"] == "open" and e["on_behalf_of"] == ""
    assert e["history"][0]["action"] == "created"
    r = fleet._knowledge_set_local(ANNA, {"id": "garden-copy", "name": "Garden notes copy",
                                          "entry_point": "~/notes.md", "section": "## Seeds",
                                          "copy_of": "garden-wiki", "holds": ["seed prices"]}, now=T)
    s = r["store"]
    assert s["section"] == "## Seeds" and s["copy_of"] == "garden-wiki"
    assert fleet._knowledge_set_local(ANNA, {"id": "loop", "name": "L", "holds": ["x"],
                                             "copy_of": "loop"}, now=T)["refused"] == "bad_field"
    log = (F / "knowledge-index.jsonl").read_text()
    assert '"event": "set"' in log and "seed prices" not in log  # the change log carries no content


def test_unverified_caller_refused(F):
    r = fleet._knowledge_set_local(NOBODY, json.dumps(GARDEN), now=T)
    assert r["refused"] == "no_session"
    assert fleet._knowledge_read()["entries"] == {}
    assert fleet._knowledge_confirm_local(NOBODY, "garden-wiki", now=T)["refused"] == "no_session"


def test_other_agent_cannot_edit_operator_and_keeper_can(F):
    fleet._knowledge_set_local(ANNA, GARDEN, now=T)
    r = fleet._knowledge_set_local(BEN, {"id": "garden-wiki", "cadence": "daily"}, now=T + 1)
    assert r["refused"] == "not_yours"
    r = fleet._knowledge_set_local(BEN, dict(GARDEN, id="bens-copy", owner="AnnaBot"), now=T + 1)
    assert r["refused"] == "not_yours"  # nor add a store in another's name
    r = fleet._knowledge_set_local(OPERATOR, {"id": "garden-wiki", "cadence": "daily"}, now=T + 2)
    assert r["ok"] and r["changed"]
    e = fleet._knowledge_read()["entries"]["garden-wiki"]
    assert e["written_by"]["name"] == "operator" and e["on_behalf_of"] == "AnnaBot"
    assert e["history"][-1]["fields"] == ["cadence"] and e["owner"] == "AnnaBot"
    r = fleet._knowledge_set_local(KEEPER, {"id": "garden-wiki", "cadence": "live"}, now=T + 3)
    assert r["ok"] and fleet._knowledge_read()["entries"]["garden-wiki"]["on_behalf_of"] == "AnnaBot"
    # the operator may add a store for another owner, recorded on its behalf
    r = fleet._knowledge_set_local(OPERATOR, dict(GARDEN, id="ben-notes", owner="BenBot"), now=T)
    assert r["ok"] and fleet._knowledge_read()["entries"]["ben-notes"]["on_behalf_of"] == "BenBot"


def test_keeper_is_config_not_code(F):
    fleet._knowledge_set_local(ANNA, GARDEN, now=T)
    (F / "knowledge-config.json").write_text(json.dumps({"keepers": []}))
    assert fleet._knowledge_confirm_local(KEEPER, "garden-wiki", now=T)["refused"] == "not_yours"
    (F / "knowledge-config.json").write_text(json.dumps({"keepers": ["keeper"]}))
    assert fleet._knowledge_confirm_local(KEEPER, "garden-wiki", now=T)["ok"]


def test_same_set_changes_nothing(F):
    fleet._knowledge_set_local(ANNA, GARDEN, now=T)
    r = fleet._knowledge_set_local(ANNA, GARDEN, now=T + 5)
    assert r["ok"] and not r["changed"]
    assert fleet._knowledge_read()["entries"]["garden-wiki"]["written_at"] == T


def test_holds_cap_and_scrub_words_refused(F):
    r = fleet._knowledge_set_local(ANNA, dict(GARDEN, holds=["x" * 81]), now=T)
    assert r["refused"] == "bad_field"
    r = fleet._knowledge_set_local(ANNA, dict(GARDEN, holds=["notes about zebedee"]), now=T)
    assert r["refused"] == "bad_field" and "zebedee" not in r["why"].casefold()
    assert fleet._knowledge_read()["entries"] == {}
    assert fleet._knowledge_set_local(ANNA, dict(GARDEN, cadence="hourly"), now=T)["refused"] == "bad_field"
    (F / "knowledge-config.json").write_text("{}")  # the word check runs only when configured
    assert fleet._knowledge_set_local(ANNA, dict(GARDEN, holds=["notes about zebedee"]), now=T)["ok"]


def test_confirm_and_stale(F):
    fleet._knowledge_set_local(ANNA, GARDEN, now=T)
    s = fleet._knowledge_stores_local(BEN, now=T + 15 * DAY)["stores"][0]
    assert s["stale"] is True
    assert fleet._knowledge_confirm_local(BEN, "garden-wiki", now=T + 15 * DAY)["refused"] == "not_yours"
    assert fleet._knowledge_confirm_local(ANNA, "garden-wiki", now=T + 15 * DAY)["ok"]
    s = fleet._knowledge_stores_local(BEN, now=T + 16 * DAY)["stores"][0]
    assert "stale" not in s and s["confirmed_by"] == "AnnaBot"


def test_retire_keeps_history_and_set_revives(F):
    fleet._knowledge_set_local(ANNA, GARDEN, now=T)
    assert fleet._knowledge_retire_local(BEN, "garden-wiki", "gone", now=T)["refused"] == "not_yours"
    assert fleet._knowledge_retire_local(ANNA, "garden-wiki", "", now=T)["refused"] == "no_reason"
    assert fleet._knowledge_retire_local(KEEPER, "garden-wiki", "moved to the vault", now=T + 1)["ok"]
    e = fleet._knowledge_read()["entries"]["garden-wiki"]
    assert e["state"] == "retired" and e["retired"]["by"] == "Keeper"
    assert fleet._knowledge_stores_local(BEN, now=T)["count"] == 0
    assert fleet._knowledge_stores_local(BEN, state="all", now=T)["count"] == 1
    assert fleet._knowledge_where_local(BEN, "seed prices", now=T)["stores"] == []
    assert fleet._knowledge_set_local(ANNA, {"id": "garden-wiki"}, now=T + 2)["ok"]
    e = fleet._knowledge_read()["entries"]["garden-wiki"]
    assert e["state"] == "active" and [h["action"] for h in e["history"]] == ["created", "retired", "revived"]


def test_walls_forced_and_path_hidden(F):
    fleet._knowledge_set_local(ANNA, dict(VAULT, wall="open"), now=T)
    fleet._knowledge_set_local(ANNA, dict(INBOX, wall="open"), now=T)
    es = fleet._knowledge_read()["entries"]
    assert es["clara-keys"]["wall"] == "walled" and es["clara-keys"]["wall_reason"] == "secrets and credentials"
    assert es["clara-inbox"]["wall"] == "walled"
    assert es["clara-inbox"]["wall_reason"] == "raw text of private messages"
    hit = fleet._knowledge_where_local(BEN, "people notes", now=T)["stores"][0]
    assert hit["id"] == "clara-inbox" and hit["owner"] == "AnnaBot" and "entry_point" not in hit
    assert "ask AnnaBot" in hit["how_to_ask"]
    mine = fleet._knowledge_where_local(ANNA, "people notes", now=T)["stores"][0]
    assert mine["entry_point"] == "~/code/AnnaBot/archive/raw"
    assert fleet._knowledge_where_local(OPERATOR, "people notes", now=T)["stores"][0]["entry_point"]
    # an owner may wall an ordinary store; it then needs (and gets) a reason
    fleet._knowledge_set_local(ANNA, dict(GARDEN, wall="walled"), now=T)
    assert fleet._knowledge_read()["entries"]["garden-wiki"]["wall_reason"]
    # the walls are configuration
    (F / "knowledge-config.json").write_text(json.dumps({"walls": [{"reason": "plants", "match": ["seed"]}]}))
    fleet._knowledge_set_local(BEN, dict(GARDEN, id="ben-seeds", wall="open"), now=T)
    assert fleet._knowledge_read()["entries"]["ben-seeds"]["wall_reason"] == "plants"


def test_where_ranks_and_logs_reads_without_content(F):
    fleet._knowledge_set_local(ANNA, GARDEN, now=T)
    fleet._knowledge_set_local(BEN, {"id": "ben-shop", "name": "Shop ledger", "holds": ["shop orders", "prices"],
                                     "context": "business"}, now=T)
    r = fleet._knowledge_where_local(FAR, "seed prices", now=T + 60)
    assert [s["id"] for s in r["stores"]][:2] == ["garden-wiki", "ben-shop"]
    assert r["stores"][0]["entry_point"] == "~/code/Garden/wiki/index.md"
    fleet._knowledge_stores_local(FAR, owner="BenBot", now=T + 120)
    lines = _access(F)
    assert lines[0] == {"at": T + 60, "who": "FarBot", "trust": "remote", "machine": "beta",
                        "tool": "where", "query": "seed prices", "stores": ["garden-wiki", "ben-shop"]}
    assert lines[1]["tool"] == "stores" and lines[1]["query"] == "owner=BenBot" and lines[1]["stores"] == ["ben-shop"]
    assert "supplier" not in (F / "knowledge-access.jsonl").read_text()
    assert fleet._knowledge_where_local(FAR, "nothing matches xyzzy", now=T)["stores"] == []
    assert len(_access(F)) == 2  # an answer with no store is not logged
    s = fleet._knowledge_reads_local(now=T + 200)["reads"]
    assert s == {"FarBot": {"garden-wiki": 1, "ben-shop": 2}}
    assert fleet._knowledge_reads_local(now=T + 40 * DAY)["reads"] == {}


def test_filters(F):
    fleet._knowledge_set_local(ANNA, GARDEN, now=T)
    fleet._knowledge_set_local(ANNA, INBOX, now=T)
    assert [s["id"] for s in fleet._knowledge_stores_local(BEN, wall="walled", now=T)["stores"]] == ["clara-inbox"]
    assert [s["id"] for s in fleet._knowledge_stores_local(BEN, project="greenhouse", now=T)["stores"]] == ["garden-wiki"]
    assert len(fleet._knowledge_stores_local(BEN, context="personal", now=T)["stores"]) == 1  # "both" counts


def test_seed_twice_changes_nothing(F):
    seed = F / "seed.json"
    seed.write_text(json.dumps({"seeded_by": "Scout (seed)", "stores": [
        dict(GARDEN, owner="AnnaBot"), dict(INBOX, owner="AnnaBot"),
        {"id": "bad", "name": "Bad", "holds": ["zebedee things"], "owner": "BenBot"}]}))
    r = fleet._knowledge_seed_local(str(seed), now=T)
    assert r["added"] == 2 and r["kept"] == 0 and [x["id"] for x in r["refused"]] == ["bad"]
    before = (F / "knowledge-index.json").read_text()
    e = json.loads(before)["entries"]["garden-wiki"]
    assert e["written_by"] == {"name": "Scout (seed)", "machine": "alpha", "via": "seed"}
    assert e["owner"] == "AnnaBot" and e["on_behalf_of"] == "" and e["history"][0]["action"] == "seeded"
    assert json.loads(before)["entries"]["clara-inbox"]["wall"] == "walled"
    r2 = fleet._knowledge_seed_local(str(seed), now=T + DAY)
    assert r2["added"] == 0 and r2["kept"] == 2
    assert (F / "knowledge-index.json").read_text() == before


def test_remote_mac_carries_the_call_to_the_operator(F, monkeypatch):
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: False)
    monkeypatch.setattr(fleet, "_this_machine", lambda: "beta")
    monkeypatch.setattr(fleet, "_hosts", lambda: {"alpha": {"ssh": "alpha"}})
    seen = {}

    def fake_remote(entry, args, timeout=30, cached=True):
        seen.update(entry=entry, args=args)
        return {"ok": True, "stores": []}
    monkeypatch.setattr(fleet, "_remote", fake_remote)
    me = dict(ANNA, machine="beta")
    out = fleet._gate_call(me, "knowledge", ["where", "seed prices", "--limit", "5"],
                           lambda: pytest.fail("never answered locally off the operator's Mac"))
    assert out["ok"] and seen["entry"] == {"ssh": "alpha"}
    assert seen["args"][:4] == ["knowledge", "where", "seed prices", "--limit"]
    carried = json.loads(seen["args"][seen["args"].index("--from-json") + 1])
    assert carried["name"] == "AnnaBot" and carried["trust"] == "verified"
    out = fleet._gate_call(NOBODY, "knowledge", ["where", "x"], lambda: pytest.fail("no"))
    assert out["refused"] == "no_session"


def test_pure_matching():
    assert Kn.words("the people notes") == ["peopl", "not"]
    e = Kn.new_entry("x", {"name": "CNC orders", "holds": ["board pricing"], "owner": "A"}, {}, T)
    assert Kn.score(e, Kn.words("cnc pricing")) > Kn.score(e, Kn.words("pricing"))
    assert Kn.walled_by(["tokens for the shop"]) and not Kn.walled_by(["business contacts"])
