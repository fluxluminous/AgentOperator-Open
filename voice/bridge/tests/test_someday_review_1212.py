"""How often someday items come back to the owner (Dec 12, 2026: [the owner's words, omitted]
). Setting
somedayReview, global: monthly (default), weekly, never; read by fleet/reviewlists.py on the
operator's Mac for the weekly review.
    cd voice/bridge && python -m pytest tests/test_someday_review_1212.py -q
"""

import pytest

from app.settings import SCHEMA, SettingError, SettingsStore


def test_the_setting_is_global_monthly_by_default():
    spec = SCHEMA["somedayReview"]
    assert spec["scope"] == "global" and spec["default"] == "monthly"
    assert spec["values"] == ["monthly", "weekly", "never"]
    assert chr(0x2014) not in spec["label"]


def test_only_the_three_choices_are_kept(tmp_path):
    st = SettingsStore(tmp_path / "settings.json")
    st.put("global", {"somedayReview": "never"}, "test")
    assert st.value("somedayReview") == "never"
    with pytest.raises(SettingError):
        st.put("global", {"somedayReview": "daily"}, "test")
