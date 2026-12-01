#!/bin/sh
# On-phone versus Mac transcription of the clips the phone kept (bridge sttdebug.py, the last
# 20 phone-transcribed clips, owner-only in uploads/stt-debug on this Mac). Each clip is run
# through the Mac's Parakeet again and the two texts are printed side by side with a
# difference score (word error rate of the phone's text against the Mac's: 0 the same,
# 1 nothing in common). Nothing leaves this Mac.
#   scripts/stt-compare.sh [--dir path] [--service http://127.0.0.1:8000] [--limit 20] [--no-text]
# --no-text: counts and scores only (no words), to paste into a report.
# The Mac's Parakeet is the voice-service (mlx-audio on 127.0.0.1:8000), the same model the
# bridge uses for /api/stt; it is asked one clip at a time.
cd "$(dirname "$0")/.." || exit 1
UP=$(python3 scripts/site-get.py uploads_dir "$PWD/uploads")
DIR=${FLEETVOICE_UPLOADS:-$UP}/stt-debug; SVC=http://127.0.0.1:8000; LIMIT=20; NOTEXT=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) DIR=$2; shift 2;;
    --service) SVC=$2; shift 2;;
    --limit) LIMIT=$2; shift 2;;
    --no-text) NOTEXT=1; shift;;
    -h|--help) sed -n '2,11p' "$0"; exit 0;;
    *) echo "unknown arg $1" >&2; exit 2;;
  esac
done
[ -d "$DIR" ] || { echo "no kept clips at $DIR (the phone keeps them once Settings > Transcription is on the phone and the keep box is on)" >&2; exit 1; }
python3 - "$DIR" "$SVC" "$LIMIT" "$NOTEXT" <<'PY'
import datetime as dt, json, re, sys, urllib.request, uuid
from pathlib import Path

d, svc, limit, notext = Path(sys.argv[1]), sys.argv[2].rstrip("/"), int(sys.argv[3]), sys.argv[4] == "1"
MODEL = "mlx-community/parakeet-tdt-0.6b-v2"


def words(t):
    return re.findall(r"[a-z0-9']+", (t or "").lower())


def wer(ref, hyp):
    """Word edits to turn hyp into ref, over the longer of the two (0..1)."""
    r, h = words(ref), words(hyp)
    if not r and not h:
        return 0.0
    prev = list(range(len(h) + 1))
    for i, rw in enumerate(r, 1):
        cur = [i] + [0] * len(h)
        for j, hw in enumerate(h, 1):
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (rw != hw))
        prev = cur
    return round(prev[-1] / max(len(r), len(h)), 2)


def mac(wav: bytes) -> str:
    b = uuid.uuid4().hex
    body = (f"--{b}\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n{MODEL}\r\n"
            f"--{b}\r\nContent-Disposition: form-data; name=\"response_format\"\r\n\r\njson\r\n"
            f"--{b}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"clip.wav\"\r\nContent-Type: audio/wav\r\n\r\n").encode() + wav + f"\r\n--{b}--\r\n".encode()
    req = urllib.request.Request(svc + "/v1/audio/transcriptions", data=body, headers={"Content-Type": f"multipart/form-data; boundary={b}"})
    with urllib.request.urlopen(req, timeout=120) as r:
        return (json.loads(r.read()).get("text") or "").strip()


items = []
for f in d.glob("*.json"):
    try:
        s = json.loads(f.read_text())
    except (OSError, ValueError):
        continue
    w = f.with_suffix(".wav")
    if w.exists():
        items.append((s, w))
items.sort(key=lambda x: x[0].get("ts") or 0, reverse=True)
items = items[:limit]
if not items:
    sys.exit("no kept clips yet")
rows, scores = [], []
for s, w in items:
    try:
        m = mac(w.read_bytes())
    except Exception as e:  # noqa: BLE001
        m = None
        err = type(e).__name__
    p = s.get("phone_text") or ""
    sc = wer(m, p) if m is not None else None
    if sc is not None:
        scores.append(sc)
    t = dt.datetime.fromtimestamp(s.get("ts") or 0).strftime("%m-%d %I:%M:%S %p")
    head = f"{t}  {s.get('uid', '')[:8]}  clip {s.get('clip_sec', '?')}s  voiced {s.get('voiced_sec', '?')}s  trim {s.get('trim_ms', 0)}ms  guard {s.get('guard') or '-'}  diff {sc if sc is not None else 'n/a (' + err + ')'}"
    print(head)
    if notext:
        print(f"    words: phone {len(words(p))}  mac {len(words(m)) if m is not None else '?'}" + (f"  mac-at-the-time {len(words(s.get('mac_text')))}" if s.get("mac_text") else ""))
    else:
        print(f"    phone: {p}")
        print(f"    mac:   {m if m is not None else '(voice-service unreachable)'}")
        if s.get("mac_text"):
            print(f"    mac at the time (guard): {s['mac_text']}")
if scores:
    same = sum(1 for x in scores if x == 0)
    print(f"\n{len(scores)} clips: {same} the same, mean diff {sum(scores) / len(scores):.2f}, worst {max(scores):.2f}")
PY
