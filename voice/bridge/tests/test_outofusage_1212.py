"""An agent that cannot work now (outofusage.py). The owner, Dec 12, 2026, 8:46 PM, in Lightning round:
[the owner's words, omitted]. One Mac's account had used its
week: three agents there ended every turn with the harness's limit line, the four counted loops were
all one agent's, and the round held him there. Names here are neutral."""

import json
import time
from datetime import datetime

from app import outofusage as oo
from app import quietmode
from app import remote

TZ = "America/Boise"
WRITTEN = "2026-12-13T03:45:58.386Z"  # Dec 12, 8:45 PM in Denver


def _denver(y, mo, d, h, mi=0):
    from zoneinfo import ZoneInfo
    return datetime(y, mo, d, h, mi, tzinfo=ZoneInfo(TZ)).timestamp()


def limit_record(sid="77f76826-0000-4000-8000-000000000001", text="You've hit your weekly limit · resets Dec 16 at 2am (America/Boise)",
                 error="rate_limit", ts=WRITTEN):
    # The record's shape as Claude Code writes it (2.1.330): a synthetic assistant message.
    return {"parentUuid": "p", "isSidechain": False, "type": "assistant", "uuid": "u", "timestamp": ts,
            "message": {"id": "m", "model": "<synthetic>", "role": "assistant", "stop_reason": "stop_sequence",
                        "type": "message", "usage": {"input_tokens": 0, "output_tokens": 0},
                        "content": [{"type": "text", "text": text}]},
            "error": error, "isApiErrorMessage": True, "session_id": sid, "sessionId": sid}


def real_record(ts="2026-12-16T09:30:00.000Z"):
    return {"type": "assistant", "isSidechain": False, "timestamp": ts,
            "message": {"id": "m2", "model": "claude", "content": [{"type": "text", "text": "[news]\nDone."}]}}


def test_shapes():
    assert oo.classify("You've hit your weekly limit · resets Dec 16 at 2am (America/Boise)", "rate_limit") == "week"
    assert oo.classify("You’ve hit your weekly limit · resets 1am (America/Boise)") == "week"
    assert oo.classify("You've hit your session limit · resets 3pm (America/Boise)") == "hours"
    assert oo.classify("You've hit your limit · resets 3pm (America/Boise)") == "usage"
    assert oo.classify("Not logged in · Please run /login", "authentication_failed") == "signin"
    assert oo.classify("Login reached its time limit · Please run /login") == "signin"
    # conservative: an agent's own words, an Anthropic outage, the wrong error code
    assert oo.classify("I think you've hit your weekly limit, so I paused.") is None
    assert oo.classify("API Error: 529 Overloaded. This is a server-side issue") is None
    assert oo.classify("You've hit your weekly limit · resets 1am", "server_error") is None
    assert oo.classify("You've hit your weekly limit " + "x" * 300) is None


def test_reset_time():
    at = _denver(2026, 12, 12, 20, 45)
    assert oo.reset_epoch("You've hit your weekly limit · resets Dec 16 at 2am (America/Boise)", at) == _denver(2026, 12, 16, 2)
    assert oo.reset_epoch("You've hit your weekly limit · resets 1am (America/Boise)", at) == _denver(2026, 12, 13, 1)
    assert oo.reset_epoch("resets 3:30pm (America/Boise)", _denver(2026, 12, 12, 10)) == _denver(2026, 12, 12, 15, 30)
    assert oo.reset_epoch("resets Jan 2 at 1am (America/Boise)", _denver(2026, 12, 30, 9)) == _denver(2027, 1, 2, 1)
    assert oo.reset_epoch("Claude AI usage limit reached|1797411600") == 1797411600.0
    assert oo.reset_epoch("Not logged in · Please run /login", at) is None


def test_record_and_clearing():
    st = oo.from_record(limit_record())
    assert st["why"] == "week" and st["until"] == _denver(2026, 12, 16, 2)
    assert oo.from_record(real_record()) is None
    assert oo.active(st, now=_denver(2026, 12, 15, 23)) is st
    assert oo.active(st, now=_denver(2026, 12, 16, 2)) is None  # the reset passed: clears by itself
    signed_out = oo.from_record(limit_record(text="Not logged in · Please run /login", error="authentication_failed"))
    assert signed_out["why"] == "signin" and signed_out["until"] is None
    assert oo.active(signed_out, now=signed_out["at"] + 3600)
    assert oo.active(signed_out, now=signed_out["at"] + 7 * 3600) is None  # stale: the round may ask again


def test_local_transcript_tail(tmp_path):
    p = tmp_path / "s.jsonl"
    lines = [real_record("2026-12-10T10:00:00Z"), {"type": "user", "message": {"content": "Okay, anything new?"}},
             limit_record(), {"type": "assistant", "isSidechain": True, "message": {"content": "side"}}]
    p.write_text("\n".join(json.dumps(x, separators=(",", ":")) for x in lines) + "\n")
    assert oo.local_state(p)["why"] == "week"
    with p.open("a") as f:  # a real reply after it: the agent works again
        f.write(json.dumps(real_record()) + "\n")
    assert oo.local_state(p) is None


SIDS = {"vid": "77f76826-0000-4000-8000-000000000001", "plug": "ac032ce9-0000-4000-8000-000000000002",
        "flow": "46410653-0000-4000-8000-000000000003", "fine": "e5e6c75d-0000-4000-8000-000000000004"}


def probe_out(sids):
    return "\n".join(f"{s}\t{json.dumps(limit_record(s))}" for s in sids)


def test_the_case_three_agents_on_one_mac():
    quota = json.dumps({"statusline_sessions": {SIDS["vid"]: {"wins": {"seven_day": {"pct": 100.0, "resets_at": 1797411600.0}}},
                                                SIDS["fine"]: {"wins": {"seven_day": {"pct": 49.0, "resets_at": 1797667200.0}}}}})
    out = ("@@SESSIONS\n\n@@STARTS\n@@OUT\n" + probe_out([SIDS["vid"], SIDS["plug"], SIDS["flow"]]) +
           "\n@@QUOTA\n" + quota + "\n@@NOW\n" + str(int(time.time())) + "\n@@HOME\n/Users/me\n")
    d = remote.parse_probe("minimac", out)
    assert set(d["out"]) == {SIDS["vid"], SIDS["plug"], SIDS["flow"]}
    assert d["quota"] == {SIDS["vid"]: 1797411600.0}
    rows = [{"session_id": SIDS[k], "machine": "minimac", "name": k, "live": True} for k in ("vid", "plug", "flow")]
    rows.append({"session_id": SIDS["fine"], "machine": "here", "name": "fine", "live": True})
    rows.append({"session_id": "dead", "machine": "minimac", "name": "old run", "live": False})
    now = _denver(2026, 12, 12, 20, 46)
    marked = oo.annotate(rows, "here", {"minimac": d}, path_of=lambda r: None, now=now)
    assert set(marked) == {SIDS["vid"], SIDS["plug"], SIDS["flow"]}
    assert rows[0]["cannot_work"] == {"why": "week", "until": _denver(2026, 12, 16, 2), "at": rows[0]["cannot_work"]["at"]}
    assert "cannot_work" not in rows[3]
    assert oo.out_sids(rows) == set(marked)
    # real output on one of them (its newest record is no longer an error): it works again
    d["out"].pop(SIDS["vid"])
    oo.annotate(rows, "here", {"minimac": d}, path_of=lambda r: None, now=now)
    assert "cannot_work" not in rows[0] and rows[1]["cannot_work"]["why"] == "week"
    # the reset time passes: all clear by themselves
    oo.annotate(rows, "here", {"minimac": d}, path_of=lambda r: None, now=_denver(2026, 12, 16, 2, 1))
    assert not oo.out_sids(rows)


def test_quota_supplies_a_missing_reset():
    rec = limit_record(text="You've hit your weekly limit")
    d = {"out": {SIDS["vid"]: oo.from_record(rec)}, "quota": {SIDS["vid"]: 1797411600.0}}
    rows = [{"session_id": SIDS["vid"], "machine": "minimac", "live": True}]
    oo.annotate(rows, "here", {"minimac": d}, now=1797411600.0 - 3600)
    assert rows[0]["cannot_work"]["until"] == 1797411600.0


def test_the_limit_line_is_never_a_reply_for_him():
    items = [{"role": "user", "text": "Okay, anything new?"},
             {"role": "assistant", "text": "You've hit your weekly limit · resets Dec 16 at 2am (America/Boise)"}]
    out = quietmode.apply_history(items, policy=False)
    assert out[1]["quiet"] is True and "declared" not in out[1]
    mode = quietmode.TurnMode(origin=None, policy=False)
    assert mode.block("You've hit your weekly limit · resets Dec 16 at 2am (America/Boise)")
    assert mode.fields().get("quiet") is True
    real = quietmode.TurnMode(origin=None, policy=False)
    real.block("[news]\nThe build is out.")
    assert not real.fields().get("quiet")


def test_probe_carries_the_section():
    assert "@@OUT" in remote.PROBE and "@@QUOTA" in remote.PROBE
    assert remote.PROBE.index("@@OUT") < remote.PROBE.index("@@NOW")
