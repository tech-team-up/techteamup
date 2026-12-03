#!/usr/bin/env bash
# Sets up TechTeamUp's voice call service in this folder: a virtualenv (voice/.venv) with
# faster-whisper (speech to text), Kokoro (the voice) and the WebSocket server, plus the models
# (voice/models). Run once, and again after changing requirements.txt. Then install
# deploy/techteamup-voice.service (see README).
#
# With an NVIDIA GPU (nvidia-smi works) it installs the GPU builds (CUDA libraries come from pip).
# Without one it installs the CPU builds: everything still works, the local models only answer more
# slowly, so a server with no GPU is best given DEEPGRAM_API_KEY and ELEVENLABS_API_KEY for its
# hearing and voice. VOICE_GPU=1 or VOICE_GPU=0 overrides the check.
set -euo pipefail
cd "$(dirname "$0")"
# --service: then run it as a service for your user and print what to connect (scripts/extra-service.sh).
SERVICE=0
[ "${1:-}" = --service ] && SERVICE=1
if [ -z "${VOICE_GPU:-}" ]; then
  if command -v nvidia-smi > /dev/null 2>&1 && nvidia-smi -L > /dev/null 2>&1; then VOICE_GPU=1; else VOICE_GPU=0; fi
fi
[ -x .venv/bin/python ] || python3 -m venv .venv
.venv/bin/pip install --quiet --upgrade pip
if [ "$VOICE_GPU" = 1 ]; then
  echo "NVIDIA GPU found: installing the GPU builds."
  .venv/bin/pip install --quiet -r requirements.txt
  # kokoro-onnx pulls in the CPU-only onnxruntime, which shares its module folder with the GPU build:
  # take it out and put the GPU build back whole.
  .venv/bin/pip uninstall --quiet -y onnxruntime || true
  .venv/bin/pip install --quiet --force-reinstall --no-deps "$(grep -E "^onnxruntime-gpu==" requirements.txt)"
else
  echo "No NVIDIA GPU: installing the CPU builds (the local models run on the CPU)."
  # The same pins without the CUDA libraries, and the CPU onnxruntime of the same version.
  ort=$(grep -E "^onnxruntime-gpu==" requirements.txt | sed 's/^onnxruntime-gpu/onnxruntime/')
  grep -v -E "^(onnxruntime-gpu|nvidia-)" requirements.txt > .requirements-cpu.txt
  echo "$ort" >> .requirements-cpu.txt
  .venv/bin/pip uninstall --quiet -y onnxruntime-gpu > /dev/null 2>&1 || true
  .venv/bin/pip install --quiet -r .requirements-cpu.txt
  rm -f .requirements-cpu.txt
fi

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
# The call voice, Pocket TTS, in its own virtualenv (PyTorch, with its CUDA libraries on a GPU
# server; see requirements-pocket.txt and pascal-gpu.pins). Its model and the peter_yearsley voice download on first start.
U=$(command -v uv || echo "$HOME/.local/bin/uv")
# No uv on this machine: use one installed into the service's own virtualenv (it fetches Python 3.12
# itself when the machine has another version).
[ -x "$U" ] || { .venv/bin/pip install --quiet uv; U=.venv/bin/uv; }
[ -x .venv-pocket/bin/python ] || "$U" venv -q -p 3.12 .venv-pocket
# An older Pascal card (compute capability 6.x) needs PyTorch 2.6, the last build that runs there.
CAP=$(nvidia-smi --query-gpu=compute_cap --format=csv,noheader 2>/dev/null | head -1 | tr -d ' ' || true)
if [ "$VOICE_GPU" = 1 ] && [ "${CAP%%.*}" = 6 ]; then
  echo "Pascal card (compute capability $CAP): the call voice uses PyTorch 2.6 (pascal-gpu.pins)."
  "$U" pip install -q --python .venv-pocket/bin/python --index-strategy unsafe-best-match -r pascal-gpu.pins
elif [ "$VOICE_GPU" = 1 ]; then
  "$U" pip install -q --python .venv-pocket/bin/python -r requirements-pocket.txt
else
  # The same PyTorch release, CPU build (no CUDA libraries to download).
  { echo "--extra-index-url https://download.pytorch.org/whl/cpu"; sed -E 's/^(torch|torchaudio)==([0-9.]+)$/\1==\2+cpu/' requirements-pocket.txt; } > .requirements-pocket-cpu.txt
  "$U" pip install -q --python .venv-pocket/bin/python --index-strategy unsafe-best-match -r .requirements-pocket-cpu.txt
  rm -f .requirements-pocket-cpu.txt
fi
[ "$SERVICE" = 1 ] && exec ../scripts/extra-service.sh voice
exit 0
