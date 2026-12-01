#!/bin/bash
# Voice sidecar setup: venv + local models (Parakeet STT, Kokoro TTS). Idempotent.
# Everything local and free; ~1GB of model downloads on first run.
set -euo pipefail

VENV="$HOME/.agentoperator/voice-venv"
MODELS="$HOME/.agentoperator/voice-models"

[ -d "$VENV" ] || python3 -m venv "$VENV"
"$VENV/bin/pip" install -q --upgrade pip
"$VENV/bin/pip" install -q parakeet-mlx kokoro-onnx sounddevice
echo "venv: ready"

mkdir -p "$MODELS"
cd "$MODELS"
[ -f kokoro-v1.0.onnx ] || curl -sL -o kokoro-v1.0.onnx \
  https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx
[ -f voices-v1.0.bin ] || curl -sL -o voices-v1.0.bin \
  https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin
echo "kokoro models: ready"
echo "parakeet downloads itself on first run (~600MB from HuggingFace)."
echo
echo "try: $VENV/bin/python $(dirname "$0")/voice.py operator --machine studiomac"
