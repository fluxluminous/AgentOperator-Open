"""longacks: a day's [ack] replies the trial sent on as news (read only; Dec 10, 2026).

The trial (quietmode.long_ack, setting longAckIsNews; the owner: [the owner's words, omitted]
): each
upgrade is logged by the relay as `reply-kind-upgraded {json}` in the bridge's log. This lists one
day's, oldest first, with the first sentence, so he and the builder can judge which were worth
hearing.

Run from voice/bridge:  python3 -m app.longacks [YYYY-MM-DD] [log files...]
(default: today, logs/bridge.err.log and its archived copies).
"""

from __future__ import annotations

import json
import sys
from datetime import date
from pathlib import Path

TAG = "reply-kind-upgraded "
LOGS = Path(__file__).resolve().parents[1] / "logs"


def rows(lines, day: str) -> list[dict]:
    """The day's upgrade records from log lines ("YYYY-MM-DD HH:MM:SS,ms LEVEL name: reply-kind-upgraded {...}")."""
    out = []
    for line in lines:
        if not line.startswith(day) or TAG not in line:
            continue
        try:
            rec = json.loads(line.split(TAG, 1)[1])
        except ValueError:
            continue
        out.append({"at": line[11:19], **rec})
    return sorted(out, key=lambda r: r["at"])


def _clock(hms: str) -> str:
    h, m, s = (int(x) for x in hms.split(":"))
    return f"{(h % 12) or 12}:{m:02d}:{s:02d} {'AM' if h < 12 else 'PM'}"


def main(argv: list[str]) -> int:
    day = argv[0] if argv and argv[0][:4].isdigit() else date.today().isoformat()
    files = [Path(a) for a in argv if not a[:4].isdigit()] or \
        [LOGS / "bridge.err.log", *sorted((LOGS / "archive").glob("bridge.err.log*"))]
    lines = []
    for f in files:
        try:
            lines += f.read_text(errors="replace").splitlines()
        except OSError:
            continue
    found = rows(lines, day)
    per: dict[str, int] = {}
    for r in found:
        per[r.get("agent") or r.get("sid") or "?"] = per.get(r.get("agent") or r.get("sid") or "?", 0) + 1
        print(f"{_clock(r['at'])}  {r.get('agent') or r.get('sid')}  {r.get('why')}  "
              f"{r.get('sentences')} sentences, {r.get('words')} words, {r.get('origin') or 'him'}: {r.get('first')}")
    print(f"{len(found)} upgraded on {day}" + (": " + ", ".join(f"{a} {n}" for a, n in sorted(per.items())) if per else ""))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
