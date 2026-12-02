"""Scripted caller for the voice service: speaks real audio in real time, measures the gap
from the end of each utterance to the first audio back, and tests talking over the voice.

usage: fake_caller.py <ws url> <token or ''> [--barge]
Lines come from Kokoro in a different (female) voice so the service hears real speech.
"""
import asyncio, json, os, sys, time
import numpy as np
import websockets
from kokoro_onnx import Kokoro

URL, TOKEN = sys.argv[1], sys.argv[2]
BARGE = "--barge" in sys.argv
k = Kokoro("models/kokoro-v1.0.onnx", "models/voices-v1.0.bin")


def say(text):
    a, sr = k.create(text, voice="bf_emma", speed=1.0, lang="en-gb")
    n = int(len(a) * 16000 / sr)
    a = np.interp(np.linspace(0, len(a) - 1, n), np.arange(len(a)), a)
    return (np.clip(a, -1, 1) * 32767).astype("<i2")


LINES = ["Hi there, what is this task about, in one sentence?", "And what status is it in right now?"]
if os.environ.get("FAKE_LINES"):
    LINES = os.environ["FAKE_LINES"].split("|")
if BARGE:
    LINES = ["Tell me a long story about the history of ice hockey in Canada, please.", "Stop, stop. Just tell me what time it is in London."]


async def stream(ws, pcm, rt=True):
    for i in range(0, len(pcm), 320):
        await ws.send(pcm[i:i + 320].tobytes())
        if rt:
            await asyncio.sleep(0.02)


async def main():
    hdr = {"X-Voice-Token": TOKEN} if TOKEN else {}
    async with websockets.connect(URL, additional_headers=hdr, max_size=2**22) as ws:
        got = {"audio_at": None, "audio_bytes": 0, "lines": [], "stops": 0}

        async def reader():
            async for m in ws:
                if isinstance(m, bytes):
                    if got["audio_at"] is None:
                        got["audio_at"] = time.time()
                    got["audio_bytes"] += len(m)
                else:
                    d = json.loads(m)
                    if d["type"] == "line":
                        got["lines"].append((d["who"], d["text"], d.get("cut")))
                        print("LINE", d["who"], "|", d["text"], "(cut)" if d.get("cut") else "", flush=True)
                    elif d["type"] == "stop":
                        got["stops"] += 1
                        print("STOP received", flush=True)
                    elif d["type"] in ("timing", "error"):
                        print(d, flush=True)
        r = asyncio.ensure_future(reader())
        silence = np.zeros(320, dtype="<i2")
        # let the greeting play
        await asyncio.sleep(2.5)
        for n, text in enumerate(LINES):
            pcm = say(text)
            if not (BARGE and n == 1):
                got["audio_at"] = None
            await stream(ws, pcm)
            end = time.time()
            if BARGE and n == 0:
                # wait until the voice has started, talk over it 1.5 s in
                for _ in range(400):
                    await stream(ws, silence)
                    if got["audio_at"] and time.time() - got["audio_at"] > 1.5:
                        break
                print(f"voice started {got['audio_at'] - end:.2f}s after end of speech; now talking over it", flush=True)
                got["audio_at"] = None
                continue
            if BARGE and n == 1:
                got["audio_at"] = None
            for _ in range(500):  # up to 10 s of silence while waiting
                await stream(ws, silence)
                if got["audio_at"]:
                    break
            gap = (got["audio_at"] - end) if got["audio_at"] else None
            print(f"TURN {n + 1}: first audio {gap:.2f}s after end of speech" if gap else f"TURN {n + 1}: no audio", flush=True)
            for _ in range(int(os.environ.get("FAKE_LISTEN", "200"))):  # let it speak
                await stream(ws, silence)
        await ws.close()
        r.cancel()


asyncio.run(main())
