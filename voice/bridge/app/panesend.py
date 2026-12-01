"""The pane reader and submit policy shared with fleet.py: fleet/panesend.py in this repo,
loaded from there (one implementation for both senders that type into the owner's terminals).
Loaded by file path, so fleet/'s other files never shadow a module name here."""

import importlib.util
import sys
from pathlib import Path

_SRC = Path(__file__).resolve().parents[3] / "fleet" / "panesend.py"
_NAME = "agentoperator_fleet_panesend"

_mod = sys.modules.get(_NAME)
if _mod is None:
    _spec = importlib.util.spec_from_file_location(_NAME, _SRC)
    _mod = importlib.util.module_from_spec(_spec)
    sys.modules[_NAME] = _mod  # dataclasses look the module up while it loads
    _spec.loader.exec_module(_mod)

globals().update({k: v for k, v in vars(_mod).items() if not k.startswith("__")})
