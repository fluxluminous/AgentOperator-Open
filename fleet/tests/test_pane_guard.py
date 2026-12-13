"""The pane guard (2026-11-26): nothing is typed into a tmux pane that is not proven to run the
intended session. After redmac's reboot, tmux renumbered its panes and personas.json still
held the old ids: sketch2cnc's %8 was OKRbot's new pane, inkbot's %7 FitBot's. A fake tmux
and fake Claude records only; no real pane is read or typed into."""
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
import restart as rs  # noqa: E402

REAL_WAKE_TARGET = fleet._wake_target  # conftest swaps in "no pane" for every test
ME, PARENT = os.getpid(), os.getppid()  # two pids that are alive, for Claude's records

# After the reboot: health runs in %7, kynk in %9 (inkbot still has %7 on record).
PANES = {"%7": {"pid": 70, "session": "health", "path": "/w/FitBot", "server": "2000"},
         "%9": {"pid": 90, "session": "kynk", "path": "/w/InkBot", "server": "2000"},
         "%2": {"pid": 20, "session": "so-Demo", "path": "/w/demo", "server": "2000"}}


@pytest.fixture
def rig(tmp_path, monkeypatch):
    d = tmp_path / "fleet"
    d.mkdir()
    st = {"panes": dict(PANES), "typed": [], "inbox": [], "calls": []}
    reg = {"sid-h": {"name": "fitbot", "pane": "%7", "cwd": "/w/FitBot", "external": True},
           "sid-k": {"name": "inkbot", "pane": "%7", "cwd": "/w/InkBot", "external": True},
           "sid-d": {"name": "Demo", "pane": "%2", "cwd": "/w/demo"}}
    (d / "personas.json").write_text(json.dumps(reg))
    for name, path in {"FLEET_DIR": d, "PERSONAS": d / "personas.json", "INBOX_DIR": d / "inbox",
                       "PANE_GUARD_LOG": d / "pane-guard.log",
                       "CLAUDE_SESSIONS": tmp_path / "claude-sessions"}.items():
        monkeypatch.setattr(fleet, name, path)
    (tmp_path / "claude-sessions").mkdir()
    st["records"] = tmp_path / "claude-sessions"
    monkeypatch.setattr(fleet, "_tmux_panes", lambda: st["panes"])
    # fitbot's claude (ME) under %7's shell; inkbot's (PARENT) under %9's when it runs
    monkeypatch.setattr(fleet, "_proc_table", lambda: {ME: (70, "", "claude"), 70: (1, "", "zsh"),
                                                       PARENT: (90, "", "claude"), 90: (1, "", "zsh")})
    monkeypatch.setattr(fleet, "_route", lambda ref: (ref, None))
    monkeypatch.setattr(fleet, "_note_launch_records", lambda reg: None)

    def no_keys(argv, **kw):  # any tmux typing outside the fakes fails the test
        st["calls"].append(list(argv))
        if any(a in ("send-keys", "paste-buffer", "set-buffer") for a in argv):
            raise AssertionError(f"keys sent: {argv}")
        return subprocess.CompletedProcess(argv, 0, "", "")
    monkeypatch.setattr(subprocess, "run", no_keys)
    monkeypatch.setattr(fleet, "_type_into_pane", lambda pane, text, sid="", **kw:
                        st["typed"].append((pane, sid)) or {"state": "delivered"})
    monkeypatch.setattr(fleet, "_inbox_and_notify", lambda sid, msg, sender, why, priority=0:
                        st["inbox"].append((sid, why)) or {"mode": "inbox", "why": why})
    st["reg"] = reg
    st["d"] = d
    return st


def record(rig, pid, sid):
    (rig["records"] / f"{pid}.json").write_text(json.dumps({"pid": pid, "sessionId": sid, "status": "idle"}))


def personas(rig):
    return json.loads((rig["d"] / "personas.json").read_text())


# ------------------------------------------------------------------ verification

def test_stale_id_on_another_bots_pane_is_refused_and_re_resolved(rig):
    record(rig, ME, "sid-h")
    record(rig, PARENT, "sid-k")
    assert fleet._verified_pane("sid-k", rig["reg"]["sid-k"], rig["reg"]) == ("%9", "")
    out = fleet._wake("sid-k", "hello", "operator")
    assert out["mode"] == "tmux" and out["pane"] == "%9"
    assert rig["typed"] == [("%9", "sid-k")]  # never %7, FitBot's pane


def test_stale_id_with_no_live_process_is_refused_and_nothing_is_typed(rig):
    record(rig, ME, "sid-h")  # %7 runs FitBot; inkbot has no live process (trust prompt)
    pane, why = fleet._verified_pane("sid-k", rig["reg"]["sid-k"], rig["reg"])
    assert pane == "" and "another session" in why
    out = fleet._wake("sid-k", "hello", "operator")
    assert out["mode"] == "inbox" and fleet.PANE_UNVERIFIED in out["why"]
    assert rig["typed"] == [] and rig["inbox"] and rig["inbox"][0][0] == "sid-k"
    log = [json.loads(ln) for ln in fleet.PANE_GUARD_LOG.read_text().splitlines()]
    assert log[0]["session_id"] == "sid-k" and log[0]["outcome"] == fleet.PANE_UNVERIFIED


def test_pane_of_another_folder_and_tmux_session_is_refused(rig):
    entry = {"name": "sketch2cnc", "pane": "%7", "cwd": "/w/Sketch-to-CNC", "external": True}
    pane, why = fleet._verified_pane("sid-v", entry, rig["reg"])  # nothing runs in %7 now
    assert pane == "" and "could not be tied" in why


def test_another_personas_so_session_is_refused_even_in_the_same_folder(rig):
    entry = {"name": "Other", "pane": "%2", "cwd": "/w/demo"}
    pane, why = fleet._verified_pane("sid-o", entry, rig["reg"])
    assert pane == "" and "belongs to Demo" in why


def test_a_correct_id_passes(rig):
    record(rig, ME, "sid-h")
    assert fleet._verified_pane("sid-h", rig["reg"]["sid-h"], rig["reg"]) == ("%7", "")
    # no live process (Claude not in its session yet): its own so- session
    assert fleet._verified_pane("sid-d", rig["reg"]["sid-d"], rig["reg"]) == ("%2", "")
    out = fleet._wake("sid-h", "hello", "operator")
    assert out["mode"] == "tmux" and rig["typed"] == [("%7", "sid-h")]


def test_live_process_outside_tmux_is_never_typed_for(rig):
    record(rig, ME, "sid-d")
    rig["panes"] = {"%2": dict(PANES["%2"], pid=21)}  # its claude does not descend from %2
    pane, why = fleet._verified_pane("sid-d", rig["reg"]["sid-d"], rig["reg"])
    assert pane == "" and "not running in a tmux pane" in why
    assert fleet._wake("sid-d", "hi", "operator")["mode"] == "inbox" and rig["typed"] == []


# ------------------------------------------------------------------ unverifiable: no keys

def test_unreadable_tmux_means_no_keys_on_every_path(rig, monkeypatch):
    rig["panes"] = None  # tmux could not be read
    assert fleet._wake("sid-h", "hello", "operator")["mode"] == "inbox"
    (rig["d"] / "inbox").mkdir()
    (rig["d"] / "inbox" / "sid-h.jsonl").write_text(json.dumps({"from": "x", "text": "m"}) + "\n")
    monkeypatch.setattr(fleet, "_resolve", lambda ref: ref)
    n = fleet._nudge_local("sid-h")
    assert n["nudged"] is False and fleet.PANE_UNVERIFIED in n["why"]
    assert REAL_WAKE_TARGET("sid-h")["why"].startswith(fleet.PANE_UNVERIFIED)
    assert rig["typed"] == []
    assert not any("send-keys" in c or "paste-buffer" in c for c in rig["calls"])


def test_autowake_target_is_verified(rig, monkeypatch):
    monkeypatch.setattr(fleet, "_wake_target", REAL_WAKE_TARGET)
    record(rig, ME, "sid-h")
    assert fleet._wake_target("sid-k")["why"].startswith(fleet.PANE_UNVERIFIED)
    record(rig, PARENT, "sid-k")
    assert fleet._wake_target("sid-k")["pane"] == "%9"


def test_release_never_exits_an_unverified_pane(rig, monkeypatch, capsys):
    record(rig, ME, "sid-h")
    monkeypatch.setattr(fleet, "_load_sessions", lambda: {})
    monkeypatch.setattr(fleet, "NAG_MUTES", rig["d"] / "nag-mutes.json")
    try:
        fleet.cmd_release(["inkbot"])
    except Exception:  # noqa: BLE001  later bookkeeping is not what this test is about
        pass
    assert not any("send-keys" in c for c in rig["calls"])  # no_keys would have raised


# ------------------------------------------------------------------ restart plan

class FakeIO:
    def __init__(self, panes, procs, agents):
        self._panes, self._procs, self._agents = panes, procs, agents

    def tmux(self, *a):
        if a[0] == "list-panes":
            return 0, "".join(f"{k}\t{v[0]}\t{v[1]}\tzsh\n" for k, v in self._panes.items())
        raise AssertionError(f"tmux {a}")

    def procs(self):
        return self._procs

    def agents(self):
        return self._agents


def test_restart_plan_finds_the_real_pane_when_the_id_was_reused():
    sid_k, sid_h = "11111111-2222-3333-4444-555555555555", "22222222-2222-3333-4444-555555555555"
    io = FakeIO({"%7": (70, "health"), "%9": (90, "kynk")},
                [(700, 70, "claude"), (900, 90, "claude")],
                [{"sessionId": sid_h, "pid": 700}, {"sessionId": sid_k, "pid": 900}])
    p = rs._plan(sid_k, {sid_k: {"name": "inkbot", "pane": "%7", "external": True}}, {}, io)
    assert p["pane"] == "%9" and p["tmux"] == "kynk"
    assert rs.pane_is_its_own(sid_h, {"pid": 70}, io.procs(), io)
    assert not rs.pane_is_its_own(sid_k, {"pid": 70}, io.procs(), io)


# ------------------------------------------------------------------ after a reboot

def test_heal_re_resolves_stamps_and_clears_only_what_is_provably_stale(rig):
    reg = personas(rig)
    reg["sid-k"]["pane_seen"] = "%7@1000"   # recorded on the server before the reboot
    reg["sid-v"] = {"name": "sketch2cnc", "pane": "%8", "cwd": "/w/s2", "external": True,
                    "pane_seen": "%8@1000"}  # gone, nothing runs it: cleared
    reg["sid-x"] = {"name": "x", "pane": "%7", "cwd": "/w/x", "external": True}  # unstamped: kept
    (rig["d"] / "personas.json").write_text(json.dumps(reg))
    rig["reg"] = reg
    record(rig, ME, "sid-h")
    record(rig, PARENT, "sid-k")
    changes = fleet._heal_persona_panes()
    after = personas(rig)
    assert after["sid-k"]["pane"] == "%9" and after["sid-k"]["pane_seen"] == "%9@2000"
    assert after["sid-v"]["pane"] == "" and "pane_seen" not in after["sid-v"]
    assert after["sid-x"]["pane"] == "%7" and "pane_seen" not in after["sid-x"]
    assert after["sid-h"]["pane_seen"] == "%7@2000" and after["sid-d"]["pane_seen"] == "%2@2000"
    assert {c["persona"] for c in changes} == {"inkbot", "sketch2cnc"}
    assert fleet._heal_persona_panes() == []  # nothing more to do: no write


def test_heal_keeps_a_fresh_pane_another_writer_set(rig):
    reg = personas(rig)
    reg["sid-k"]["pane"], reg["sid-k"]["pane_seen"] = "%9", "%7@1000"  # stamp is for the old pane
    (rig["d"] / "personas.json").write_text(json.dumps(reg))
    rig["panes"] = {"%9": PANES["%9"]}
    fleet._heal_persona_panes()
    assert personas(rig)["sid-k"]["pane"] == "%9"  # verified by its folder, never cleared
