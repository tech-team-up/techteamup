"""TechTeamUp transcription service: voice notes typed up by our own Whisper.

A proven transcription set-up (faster-whisper on the CPU, large-v3-turbo,
int8), owned by this app: its code, virtualenv and model all live in this repo's transcribe/ folder and
it runs as its own systemd --user unit beside the app (deploy/techteamup-transcribe.service). Nothing
leaves the machine and no outside speech service or paid API is used. Only the app calls it, on loopback.

  GET  /health                               -> {"ok": true, "model": ...}
  POST /transcribe?language=en&prompt=...    body = the audio (anything ffmpeg reads: webm, m4a, ogg, wav, mp3)
       Authorization: Bearer <TRANSCRIBE_TOKEN>
       -> {"text": "...", "language": "en", "duration": 12.3, "seconds": 4.1}

Settings (environment): WHISPER_MODEL (default large-v3-turbo), WHISPER_THREADS (default 16),
MODEL_DIR (default transcribe/models), TRANSCRIBE_TOKEN (required), TRANSCRIBE_HOST (default 127.0.0.1),
TRANSCRIBE_PORT (default 3141), MAX_MB (default 200). One recording is typed up at a time (a lock); the
app sends them one by one. Pass --download to fetch the model into MODEL_DIR and exit (setup.sh does).
"""
import hmac, json, os, select, socket, sys, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL = os.environ.get("WHISPER_MODEL", "large-v3-turbo")
THREADS = int(os.environ.get("WHISPER_THREADS", "16") or 16)
MODEL_DIR = os.environ.get("MODEL_DIR") or os.path.join(HERE, "models")
TOKEN = os.environ.get("TRANSCRIBE_TOKEN", "")
MAX = int(os.environ.get("MAX_MB", "200")) * 1024 * 1024


def gone(sock):
    """The caller hung up: its socket reads as closed."""
    try:
        r, _, _ = select.select([sock], [], [], 0)
        return bool(r) and sock.recv(1, socket.MSG_PEEK) == b""
    except OSError:
        return True


def load():
    from faster_whisper import WhisperModel
    return WhisperModel(MODEL, device="cpu", compute_type="int8", cpu_threads=THREADS, download_root=MODEL_DIR)


class H(BaseHTTPRequestHandler):
    def _json(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)

    def log_message(self, fmt, *a):  # no audio or words in the log (notes can hold personal details)
        print("%s %s" % (self.command, self.path.split("?")[0]), flush=True)

    def do_GET(self):
        if self.path == "/health": return self._json(200, {"ok": True, "model": MODEL, "threads": THREADS})
        self._json(404, {"error": "not_found"})

    def do_POST(self):
        u = urlparse(self.path)
        if u.path != "/transcribe": return self._json(404, {"error": "not_found"})
        if not TOKEN or not hmac.compare_digest(str(self.headers.get("authorization", "")).encode(), ("Bearer " + TOKEN).encode()): return self._json(401, {"error": "unauthorised"})
        n = int(self.headers.get("content-length") or 0)
        if n <= 0: return self._json(400, {"error": "no audio"})
        if n > MAX: return self._json(413, {"error": "recording too large"})
        qs = parse_qs(u.query)
        lang = (qs.get("language", [""])[0] or "").split("-")[0].lower() or None
        words = (qs.get("prompt", [""])[0] or "").strip().strip(".,;")[:800]
        # Whisper copies the style of its prompt: a punctuated sentence keeps the text punctuated, a bare word list doesn't
        prompt = ("Hello. Words used here include %s." % words) if words else None
        with tempfile.NamedTemporaryFile(suffix=".audio") as f:
            left = n
            while left:
                chunk = self.rfile.read(min(left, 1 << 20))
                if not chunk: break
                f.write(chunk); left -= len(chunk)
            f.flush()
            t0 = time.time()
            try:
                with lock:
                    if gone(self.connection): raise ConnectionAbortedError()  # hung up while it waited its turn
                    segs, info = model.transcribe(f.name, language=lang, initial_prompt=prompt, vad_filter=True, beam_size=1,  # greedy: same words as beam 5 on real voice notes, better punctuation, 10-30% faster
                                                  condition_on_previous_text=False)
                    parts = []
                    for s in segs:  # segments come as they are typed up: stop if the app has gone
                        parts.append(s.text.strip())
                        if gone(self.connection): raise ConnectionAbortedError()
                    text = " ".join(parts).strip()
            except ConnectionAbortedError:
                # The app stopped (a release) while this was typed up: it sends the note again at
                # start, so finishing this copy would only make that one wait.
                print("caller gone, stopped", flush=True)
                return
            except Exception as e:
                return self._json(422, {"error": "couldn't read the recording: %s" % type(e).__name__})
        self._json(200, {"text": text, "language": info.language, "duration": round(info.duration, 1), "seconds": round(time.time() - t0, 1)})


if __name__ == "__main__":
    if "--download" in sys.argv:
        load()
        print("model %s ready in %s" % (MODEL, MODEL_DIR), flush=True)
        raise SystemExit(0)
    if not TOKEN: raise SystemExit("TRANSCRIBE_TOKEN is not set")
    model = load()
    lock = threading.Lock()
    host = os.environ.get("TRANSCRIBE_HOST", "127.0.0.1")
    port = int(os.environ.get("TRANSCRIBE_PORT", "3141"))
    print("transcribe: model %s, %d threads, %s:%d" % (MODEL, THREADS, host, port), flush=True)
    ThreadingHTTPServer((host, port), H).serve_forever()
