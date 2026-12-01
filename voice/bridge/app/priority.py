"""Interrupt-priority scale shared with the fleet (templates/operator/CLAUDE.md): 0 log only,
1 quiet (default), 2 attention, 3 break through."""
from __future__ import annotations

DEFAULT = 1


def norm_priority(value, default: int = DEFAULT) -> int:
    """Int 0-3; None, bool or garbage give `default`; out-of-range values clamp."""
    if value is None or isinstance(value, bool) or value == "":
        return default
    try:
        n = int(float(value))
    except (TypeError, ValueError):
        return default
    return max(0, min(3, n))
