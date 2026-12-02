#!/usr/bin/env bash
# Sets up TechTeamUp's voice call service in this folder: a virtualenv (voice/.venv) with
# faster-whisper (speech to text on the GPU; NVIDIA CUDA libraries come from pip), Kokoro (the voice)
# and the WebSocket server, plus the models (voice/models). Run once, and again after changing
# requirements.txt. Then install deploy/techteamup-voice.service (see README).
set -euo pipefail
cd "$(dirname "$0")"
[ -x .venv/bin/python ] || python3 -m venv .venv
.venv/bin/pip install --quiet --upgrade pip
.venv/bin/pip install --quiet -r requirements.txt
# kokoro-onnx pulls in the CPU-only onnxruntime, which shares its module folder with the GPU build:
# take it out and put the GPU build back whole.
.venv/bin/pip uninstall --quiet -y onnxruntime || true
.venv/bin/pip install --quiet --force-reinstall --no-deps "$(grep -E "^onnxruntime-gpu==" requirements.txt)"
mkdir -p models
base=https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0
[ -s models/kokoro-v1.0.onnx ] || curl -fsSL -o models/kokoro-v1.0.onnx "$base/kokoro-v1.0.onnx"
[ -s models/voices-v1.0.bin ] || curl -fsSL -o models/voices-v1.0.bin "$base/voices-v1.0.bin"
# Smart Turn v3.2 (Pipecat, BSD-2): hears whether he has finished his turn (smart_turn.py).
mkdir -p models/smart-turn
[ -s models/smart-turn/smart-turn-v3.2-cpu.onnx ] || curl -fsSL -o models/smart-turn/smart-turn-v3.2-cpu.onnx https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/main/smart-turn-v3.2-cpu.onnx
# Every downloaded model file must be the one this release was tested with (models.sha256).
if ! sha256sum -c --quiet models.sha256; then
  echo "A downloaded model file does not match models.sha256: delete it and run setup.sh again, or check where it came from." >&2
  exit 1
fi
.venv/bin/python -c "from faster_whisper import WhisperModel; import os; WhisperModel(os.environ.get(\"VOICE_STT_MODEL\", \"small.en\"), device=\"cpu\", compute_type=\"int8\", download_root=\"models\")"
# The call voice, Pocket TTS, in its own virtualenv (PyTorch + its CUDA libraries; see
# requirements-pocket.txt). Its model and the peter_yearsley voice download on first start.
U=$(command -v uv || echo "$HOME/.local/bin/uv")
[ -x .venv-pocket/bin/python ] || "$U" venv -q -p 3.12 .venv-pocket
"$U" pip install -q --python .venv-pocket/bin/python --index-strategy unsafe-best-match -r requirements-pocket.txt
