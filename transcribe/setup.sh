#!/usr/bin/env bash
# Sets up TechTeamUp's own transcription service in this folder: a virtualenv (transcribe/.venv) with
# faster-whisper, and the Whisper model (transcribe/models; the model suits the machine, see
# server.py default_model). No GPU needed. Run once, and again after changing requirements.txt or
# WHISPER_MODEL. With --service it then runs as a service for your user and prints what to connect.
set -euo pipefail
cd "$(dirname "$0")"
# --service: then run it as a service for your user and print what to connect (scripts/extra-service.sh).
SERVICE=0
[ "${1:-}" = --service ] && SERVICE=1
[ -x .venv/bin/python ] || python3 -m venv .venv
.venv/bin/pip install --quiet --upgrade pip
.venv/bin/pip install --quiet -r requirements.txt
.venv/bin/python server.py --download
[ "$SERVICE" = 1 ] && exec ../scripts/extra-service.sh transcribe
exit 0
