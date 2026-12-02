"""The call voice: Pocket TTS (Kyutai, CC BY 4.0), streamed, as a child process of server.py.

It runs in its own virtualenv (voice/.venv-pocket: PyTorch with its own CUDA libraries) so it can't
clash with the speech-to-text libraries in voice/.venv. server.py starts it and talks to it over
stdin/stdout:

  stdin, one JSON object per line:
    {"say": "<text>", "id": <n>}   speak this; audio comes back as it is made
    {"stop": <n>}                  stop speaking <n> now (the owner talked over it)
  stdout, binary frames: <id uint32 LE><byte count uint32 LE><16-bit 24 kHz mono PCM>
    a frame with byte count 0 ends <id> (finished or stopped); ready is announced with id 0, count 0.

Settings (environment): VOICE_POCKET_VOICE (peter_yearsley), 
VOICE_DEVICE (cuda; cpu works, slower), VOICE_POCKET_LEVEL (5: Pocket speaks ~15 dB quieter than Kokoro after its gain, measured).
"""
import json
import os
import struct
import sys
import threading
import time

import numpy as np
import torch
from pocket_tts import TTSModel

VOICE = os.environ.get("VOICE_POCKET_VOICE", "peter_yearsley")
DEVICE = os.environ.get("VOICE_DEVICE", "cuda" if torch.cuda.is_available() else "cpu")
OUT_RATE = 24000
# Pocket speaks at a steady level; LEVEL lifts it to the same loudness as the old voice after its
# gain (measured on the audition paragraph), with the same soft limit so peaks never clip.
LEVEL = float(os.environ.get("VOICE_POCKET_LEVEL", "5.0"))

out = sys.stdout.buffer
out_lock = threading.Lock()


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def frame(n, pcm=b""):
    with out_lock:
        out.write(struct.pack("<II", n, len(pcm)) + pcm)
        out.flush()


torch.set_num_threads(4)
# Its model files are fetched at fixed revisions and checked against their pinned SHA-256 (pins.py)
# before PyTorch reads them; the model and the voice are safetensors, never pickles.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pins  # noqa: E402
from huggingface_hub import hf_hub_download  # noqa: E402

for _name in pins.pocket_files(VOICE, hf_hub_download):
    log(f"pocket voice {_name}: no pinned hash for this voice, so it is loaded unchecked")
model = TTSModel.load_model()
model = model.to(DEVICE)
state = model._cached_get_state_for_audio_prompt(VOICE)
RATE = model.sample_rate


def to_pcm(chunk):
    a = chunk.detach().float().cpu().numpy().reshape(-1)
    a = np.tanh(a * LEVEL * 1.05) / np.tanh(1.05)
    if RATE != OUT_RATE:
        n = int(len(a) * OUT_RATE / RATE)
        a = np.interp(np.linspace(0, len(a) - 1, n), np.arange(len(a)), a)
    return (np.clip(a, -1, 1) * 32767).astype("<i2").tobytes()


# Warm up: the first generation on a fresh process is much slower.
for _ in range(2):
    for _c in model.generate_audio_stream(state, "Ready when you are."):
        pass
log(f"pocket voice {VOICE} on {DEVICE}, {RATE} Hz, ready")

stops = {}
jobs = []
cv = threading.Condition()


def reader():
    for raw in sys.stdin:
        try:
            m = json.loads(raw)
        except ValueError:
            continue
        if "stop" in m:
            ev = stops.get(m["stop"])
            if ev:
                ev.set()
        elif "say" in m:
            with cv:
                stops[m["id"]] = threading.Event()
                jobs.append(m)
                cv.notify()
    os._exit(0)  # server.py went away


threading.Thread(target=reader, daemon=True).start()
frame(0)
while True:
    with cv:
        while not jobs:
            cv.wait()
        job = jobs.pop(0)
    n, ev = job["id"], stops[job["id"]]
    t = time.time()
    try:
        if not ev.is_set() and job["say"].strip():
            for chunk in model.generate_audio_stream(state, job["say"], stop=ev):
                if ev.is_set():
                    break
                frame(n, to_pcm(chunk))
    except Exception as e:  # one bad phrase must not end the call
        log(f"pocket: {e}")
    frame(n)
    stops.pop(n, None)
