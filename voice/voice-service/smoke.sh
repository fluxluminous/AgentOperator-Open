#!/bin/bash
# Smoke test for the voice-service. Exits non-zero on any failure.
set -uo pipefail
export PATH="/opt/homebrew/bin:$PATH"
BASE="${BASE:-http://127.0.0.1:8000}"
TTS_MODEL="prince-canuma/Kokoro-82M"
STT_MODEL="mlx-community/parakeet-tdt-0.6b-v2"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
FAIL=0

tts() { # voice speed format outfile text
  local body
  body=$(printf '{"model":"%s","input":"%s","voice":"%s","speed":%s,"lang_code":"a","response_format":"%s"}' \
    "$TTS_MODEL" "$5" "$1" "$2" "$3")
  curl -s -o "$4" -w "%{http_code} %{time_total}" -X POST "$BASE/v1/audio/speech" \
    -H 'Content-Type: application/json' -d "$body"
}

echo "== TTS: 20 calls"
VOICES=(am_michael af_heart am_adam af_bella am_echo af_nicole am_michael af_sky am_puck am_michael)
SPEEDS=(1.0 1.5)
TEXT="Hello there, this is a quick voice check. Everything looks good on the floor."
pass=0; n=0; michael1_ok=0; michael1_n=0
for v in "${VOICES[@]}"; do
  for s in "${SPEEDS[@]}"; do
    n=$((n+1))
    out="$TMP/tts_$n.mp3"
    read -r code t < <(tts "$v" "$s" mp3 "$out" "$TEXT")
    size=$(stat -f %z "$out" 2>/dev/null || echo 0)
    if [ "$code" = "200" ] && [ "$size" -gt 1000 ]; then
      status=ok; pass=$((pass+1))
    else
      status=FAIL; FAIL=1
    fi
    if [ "$v" = "am_michael" ] && [ "$s" = "1.0" ]; then
      michael1_n=$((michael1_n+1)); [ "$status" = ok ] && michael1_ok=$((michael1_ok+1))
    fi
    printf '  %2d %-11s speed=%s  http=%s  %7s bytes  %6.2fs  %s\n' "$n" "$v" "$s" "$code" "$size" "$t" "$status"
  done
done
echo "  TTS passed $pass/$n (am_michael speed 1.0: $michael1_ok/$michael1_n)"

echo "== STT round trip"
SENT="The quick brown fox jumps over the lazy dog near the river bank."
read -r code t < <(tts af_heart 1.0 wav "$TMP/stt.wav" "$SENT")
if [ "$code" != "200" ]; then echo "  FAIL: could not synthesize wav (http $code)"; FAIL=1; fi
resp=$(curl -s -w '\n%{http_code} %{time_total}' -X POST "$BASE/v1/audio/transcriptions" \
  -F "file=@$TMP/stt.wav" -F "model=$STT_MODEL" -F response_format=json)
meta=$(echo "$resp" | tail -1); json=$(echo "$resp" | sed '$d')
text=$(echo "$json" | /usr/bin/python3 -c 'import sys,json; print(json.load(sys.stdin).get("text",""))' 2>/dev/null)
echo "  http/time: $meta"
echo "  text: $text"
hits=0
for w in quick brown fox lazy dog river; do
  echo "$text" | grep -qi "$w" && hits=$((hits+1))
done
if [ "$hits" -ge 2 ]; then echo "  STT ok ($hits/6 words matched)"; else echo "  STT FAIL ($hits/6 words)"; FAIL=1; fi

echo "== STT webm/opus (browser format)"
if ffmpeg -loglevel error -y -i "$TMP/stt.wav" -c:a libopus "$TMP/stt.webm"; then
  json=$(curl -s -X POST "$BASE/v1/audio/transcriptions" \
    -F "file=@$TMP/stt.webm;type=audio/webm" -F "model=$STT_MODEL" -F response_format=json)
  echo "  text: $json"
  echo "$json" | grep -qi "fox" || { echo "  webm FAIL"; FAIL=1; }
else
  echo "  FAIL: ffmpeg could not encode webm"; FAIL=1
fi

echo "== Voices listing"
count=$(curl -s "$BASE/v1/audio/voices?model=$TTS_MODEL" | /usr/bin/python3 -c 'import sys,json; print(len(json.load(sys.stdin)["data"]))' 2>/dev/null || echo 0)
echo "  voices: $count"
[ "$count" = "54" ] || { echo "  voices FAIL (expected 54)"; FAIL=1; }

echo "== Models"
curl -s "$BASE/v1/models"; echo

if [ "$FAIL" = 0 ]; then echo "SMOKE PASS"; else echo "SMOKE FAIL"; fi
exit $FAIL
