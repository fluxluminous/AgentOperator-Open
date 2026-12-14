#!/bin/bash
# Idempotent installer for the Agent Operator voice-service (mlx-audio 0.6.4: Kokoro TTS + Parakeet STT).
set -euo pipefail
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:$HOME/.local/bin:$PATH"
# uv wherever it is installed: $UV, PATH, Homebrew, or astral's installer (~/.local/bin, ~/.cargo/bin).
if [ -z "${UV:-}" ]; then
  for c in "$(command -v uv 2>/dev/null || true)" /opt/homebrew/bin/uv /usr/local/bin/uv "$HOME/.local/bin/uv" "$HOME/.cargo/bin/uv"; do
    if [ -n "$c" ] && [ -x "$c" ]; then UV="$c"; break; fi
  done
fi
if [ -z "${UV:-}" ] || [ ! -x "$UV" ]; then
  echo "error: uv not found. Install it with: brew install uv   (or see https://docs.astral.sh/uv/)" >&2
  exit 1
fi
PY=".venv/bin/python"

mkdir -p logs

if [ ! -x "$PY" ]; then
  echo "== creating venv (python 3.11)"
  "$UV" venv --python 3.11 --seed .venv
else
  echo "== venv exists"
fi

echo "== installing mlx-audio and TTS deps"
"$UV" pip install --python "$PY" \
  "mlx-audio[server,stt]==0.6.4" misaki num2words phonemizer-fork espeakng-loader

echo "== installing Chinese and Japanese G2P extras (zf_/zm_ and jf_/jm_ voices)"
"$UV" pip install --python "$PY" "misaki[zh,ja]"
echo "== downloading UniDic (~530 MB, needed once by the Japanese G2P; runs offline afterwards)"
"$PY" -m unidic download

echo "== installing spacy (binary wheels only)"
"$UV" pip install --python "$PY" --only-binary :all: spacy

echo "== installing en_core_web_sm 3.8.0"
"$UV" pip install --python "$PY" \
  "en_core_web_sm @ https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-any.whl"

# Guard: these must never be present (they break misaki/kokoro).
for bad in spacy-curated-transformers phonemizer; do
  if "$UV" pip show --python "$PY" "$bad" >/dev/null 2>&1; then
    echo "== removing forbidden package $bad"
    "$UV" pip uninstall --python "$PY" "$bad"
  fi
done

echo "== pre-downloading models (Parakeet ~2.5 GB, Kokoro if missing)"
"$PY" - <<'EOF'
from huggingface_hub import snapshot_download
for repo in ("mlx-community/parakeet-tdt-0.6b-v2", "prince-canuma/Kokoro-82M"):
    p = snapshot_download(repo)
    print("ok", repo, p)
EOF

echo "== done"
