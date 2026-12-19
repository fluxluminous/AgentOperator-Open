"""Flow's timing and switches as app settings (Dec 17, L-299): in the SCHEMA with today's values as
defaults, listed by GET /api/settings (fleet app_settings) and settable by an agent the way
set_app_setting does it (PUT /api/settings by "agent:<sender>"); out of range refused.
    cd voice/bridge && python -m pytest tests/test_flow_settings_1217.py -q
"""

from app import settings as st

from test_sessions import client  # noqa: F401  (fixture)

FLOW = {  # key: (default, min, max, a changed value)
    "flowStayWaitSec": (8, 0, 60, 20),
    "flowStayQuietSec": (2, 0, 15, 4.5),
    "flowBellQuietSec": (60, 0, 300, 30),
    "flowOneQuickSec": (3, 1, 10, 5),
    "flowStartedMin": (60, 0, 480, 90),
    "flowOlderEvery": (10, 0, 50, 3),
    "flowBell": (True, None, None, False),
    "flowCarry": (True, None, None, False),
}


def test_in_the_schema_global_with_todays_defaults():
    for k, (d, lo, hi, _) in FLOW.items():
        s = st.SCHEMA[k]
        assert s["scope"] == "global" and s["default"] == d, k
        if lo is not None:
            assert (s["type"], s["min"], s["max"]) == ("number", lo, hi), k
        else:
            assert s["type"] == "bool", k
        assert "_MS" not in s["label"] and "ms" not in s["label"].split(), k


def test_listed_and_settable_by_an_agent(client):  # noqa: F811
    c, _ = client
    schema = c.get("/api/settings").json()["schema"]
    assert all(k in schema for k in FLOW)
    vals = {k: v[3] for k, v in FLOW.items()}
    r = c.put("/api/settings", json={"scope": "global", "values": vals, "by": "agent:operator"})
    assert r.status_code == 200, r.text
    got = c.get("/api/settings").json()["scopes"]["global"]
    for k, v in vals.items():
        assert got[k]["value"] == v and got[k]["by"] == "agent:operator", k


def test_out_of_range_refused(client):  # noqa: F811
    c, _ = client
    for k, bad in (("flowStayWaitSec", 61), ("flowStayQuietSec", -1), ("flowBellQuietSec", -1), ("flowOneQuickSec", 11), ("flowCarry", "off")):
        r = c.put("/api/settings", json={"scope": "global", "values": {k: bad}, "by": "agent:operator"})
        assert r.status_code == 400, (k, r.text)
