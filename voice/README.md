# The voice service

`voice/` is TechTeamUp's own voice call service: it runs beside the app on loopback (`VOICE_HOST=127.0.0.1`, port 3142), takes calls the app passes through to it, and calls back on the app's `/api/voice/*` with its token. How it works and its settings are in [docs/internals.md](../docs/internals.md#voice-calls) and on [techteamup.com/docs/security](https://techteamup.com/docs/security/#voice).

- `setup.sh` makes two virtualenvs: `.venv` (speech to text, Kokoro, the server) from `requirements.txt`, and `.venv-pocket` (the Pocket voice) from `requirements-pocket.txt`, and downloads the models into `models/`. On a machine with no NVIDIA GPU it installs the CPU builds of the same versions instead (no CUDA libraries); `VOICE_GPU=1|0` overrides the check. `setup.sh --service` then makes `voice.env` with a new token if there is none, installs and starts the systemd user unit with this checkout's paths, and prints the address and token to connect (`../scripts/extra-service.sh`).
- Updating TechTeamUp with the install script updates and restarts this service too. In a checkout, run `voice/setup.sh --service` again after `git pull`: it keeps `voice.env`.
- The call's model is reached through a Claude login on this machine, or `ANTHROPIC_API_KEY` when there is none; `/health` says which (`model_access`), and the app's Connect test refuses a service with neither.
- `server.py` is the service; `tts_pocket.py` runs the Pocket voice as its child process; `smart_turn.py` hears whether you have finished your turn; `fake_caller.py` is a scripted caller for testing.

## The token

`VOICE_TOKEN` must be at least 32 random characters (`openssl rand -hex 32`), set in `voice.env` and in Admin settings > Connections > Voice calls. The app refuses a weaker one, except a token an install already had when that rule came in, which keeps working with a warning at every start until it is replaced.

## Model files are pinned

Every model file the service downloads is checked against the SHA-256 it had when this release was tested, before it is used: `models.sha256` for the files `setup.sh` downloads (checked with `sha256sum -c`), and `pins.py` for the Pocket voice's files, which are also fetched from Hugging Face at a fixed revision (a commit hash). A file that does not match is refused, and the service says which. The Pocket model and voice are safetensors files, so loading them runs no code.

## PyTorch on a Pascal card

`requirements-pocket.txt` installs the current PyTorch (`torch==2.16.0`; Pocket needs no torchaudio), its CUDA build with a current NVIDIA GPU and its CPU build without one. PyTorch 2.6 with CUDA 12.4 is the last build that still runs on an older Pascal GPU (compute capability 6.x, e.g. a GTX 1060), so `setup.sh` installs `pascal-gpu.pins` (`torch==2.6.0+cu124`) instead only when `nvidia-smi` reports such a card.

On that one case, PyTorch 2.6 is an accepted risk of an optional part:

- **What is known.** Audited as `torch==2.6.0` (pip-audit cannot resolve the `+cu124` builds), it has published advisories: mostly crashes or wrong results in particular operators, plus CVE-2026-24747 (the `weights_only` unpickler, reached by loading a crafted checkpoint; fixed in 2.10.0) and CVE-2025-2998, 2999, 3000 and 3001 (memory corruption in rnn, jit and lstm code, local).
- **Why it is accepted.** Pocket loads only its own model files, which are safetensors (no pickle), fetched at a fixed revision and checked against pinned hashes. It never loads a checkpoint from a caller, a task or the network at large; it runs as a child process of the voice service on the same machine, which listens on loopback only.
- **It is optional.** Calls work without it: with `ELEVENLABS_API_KEY` set the voice is ElevenLabs and Pocket is only the fallback, and `VOICE_LOCAL_ENGINE=kokoro` uses Kokoro (ONNX, no PyTorch) instead.
