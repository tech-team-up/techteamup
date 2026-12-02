#!/usr/bin/env bash
# Sets up TechTeamUp's own transcription service in this folder: a virtualenv (transcribe/.venv) with
# faster-whisper, and the Whisper model (transcribe/models). Run once, and again after changing
# requirements.txt or WHISPER_MODEL. Then install deploy/techteamup-transcribe.service (see README).
set -euo pipefail
cd "$(dirname "$0")"
[ -x .venv/bin/python ] || python3 -m venv .venv
.venv/bin/pip install --quiet --upgrade pip
.venv/bin/pip install --quiet -r requirements.txt
.venv/bin/python server.py --download
