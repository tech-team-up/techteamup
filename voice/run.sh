#!/usr/bin/env bash
# Starts the voice service with the CUDA libraries pip installed into its virtualenv on the library path.
cd "$(dirname "$0")"
libs=$(printf "%s:" "$PWD"/.venv/lib/python3*/site-packages/nvidia/*/lib)
export LD_LIBRARY_PATH="${libs%:}${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
exec .venv/bin/python server.py
