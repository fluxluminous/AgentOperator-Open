"""grokaudio never hands the Mac's default to a Bluetooth headset (2026-12-18: his AirPods were pulled
off his iPhone by goldmac). The put back rule is compiled from the real helper source into a temp
folder and asked directly; no audio device is touched, the live helper is not rebuilt."""
import shutil
import subprocess
from pathlib import Path

import pytest

from app import grokpipe as G

SRC = Path(G.SOURCE)


@pytest.fixture(scope="module")
def helper(tmp_path_factory):
    xcrun = shutil.which("xcrun")
    if not xcrun or not (Path("/Library/Developer/CommandLineTools").exists() or Path("/Applications/Xcode.app").exists()):
        pytest.skip("no swiftc on this Mac")
    out = tmp_path_factory.mktemp("grokaudio") / "grokaudio"
    r = subprocess.run([xcrun, "swiftc", "-o", str(out), str(SRC)], stdin=subprocess.DEVNULL,
                       capture_output=True, timeout=300)
    assert r.returncode == 0, r.stderr.decode()[-2000:]
    return str(out)


def back(helper, prev, bt, builtin):
    return subprocess.run([helper, "safe-back", prev, bt, builtin], capture_output=True, text=True,
                          timeout=20).stdout.strip()


def test_a_bluetooth_device_is_never_put_back(helper):
    assert back(helper, "Flex's AirPods Prooo", "1", "MacBook Pro Speakers") == "MacBook Pro Speakers"
    assert back(helper, "Flex's AirPods Prooo", "1", "MacBook Pro Microphone") == "MacBook Pro Microphone"


def test_no_built_in_device_means_no_put_back_rather_than_the_headset(helper):
    assert back(helper, "Flex's AirPods Prooo", "1", "") == ""


def test_a_wired_or_built_in_device_is_put_back_as_it_was(helper):
    assert back(helper, "MacBook Pro Speakers", "0", "MacBook Pro Speakers") == "MacBook Pro Speakers"
    assert back(helper, "Studio Display Speakers", "0", "MacBook Pro Speakers") == "Studio Display Speakers"


def test_every_path_that_sets_a_default_goes_through_the_rule():
    s = SRC.read_text()
    # hold and default-input/default-output refuse a Bluetooth target
    assert s.count('will not select the Bluetooth device') == 2
    # restore uses the rule (also for journals written before it, by checking the device now)
    assert "let back = backTarget(sel, prev, e[\"bt\"] == \"1\")" in s
    assert "_ = setDefault(sel, prev)" not in s
    # the hold notes whether the device it replaced was Bluetooth
    assert '"bt": prevBT ? "1" : "0"' in s
