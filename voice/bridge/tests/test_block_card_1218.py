"""The block card (Dec 18, 2026, V-182): its two settings are in the SCHEMA (on, and another person's
agents TeamClip and FelixBot left out), and the menu watch reads quiet panes every 5 s (was 20 s:
ZESTFX's 3:06 PM prompt reached the bridge about 17 s after the fleet's hook).
    cd voice/bridge && python -m pytest tests/test_block_card_1218.py -q
"""

from app import menuwatch
from app import settings as st


def test_block_card_settings():
    assert st.SCHEMA["blockCard"]["default"] is True
    assert st.SCHEMA["blockCard"]["scope"] == "global"
    assert st.SCHEMA["blockCardSkip"]["default"] == "TeamClip, FelixBot"
    assert st.SCHEMA["blockCardSkip"]["type"] == "text"


def test_menu_watch_every_five_seconds():
    assert menuwatch.SWEEP_S == 5.0
    assert menuwatch.SWEEP_S < menuwatch.FRESH_S  # a read pane stays fresh across many sweeps
