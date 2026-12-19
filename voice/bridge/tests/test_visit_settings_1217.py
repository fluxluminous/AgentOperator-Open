"""TRIAL (Dec 17): visitNeedsStay and visitStaySec are global app settings with the trial's defaults.
    cd voice/bridge && python -m pytest tests/test_visit_settings_1217.py -q
"""

from app import settings as st


def test_visit_settings_in_the_schema():
    s = st.SCHEMA["visitNeedsStay"]
    assert (s["scope"], s["type"], s["default"]) == ("global", "bool", True)
    n = st.SCHEMA["visitStaySec"]
    assert (n["scope"], n["type"], n["default"], n["min"], n["max"]) == ("global", "number", 20, 0, 300)
