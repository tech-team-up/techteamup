"""TechTeamUp transcription service: voice notes typed up by our own Whisper.

A proven transcription set-up (faster-whisper on the CPU, int8, no GPU needed; large-v3-turbo on a
machine with the threads for it), owned by this app: its code, virtualenv and model all live in this repo's transcribe/ folder and
it runs as its own systemd --user unit beside the app (deploy/techteamup-transcribe.service). Nothing
leaves the machine and no outside speech service or paid API is used. Only the app calls it, on loopback.

  GET  /health                               -> {"ok": true, "model": ...}
  POST /transcribe?language=en&prompt=...    body = the audio (anything ffmpeg reads: webm, m4a, ogg, wav, mp3)
       Authorization: Bearer <TRANSCRIBE_TOKEN>
       -> {"text": "...", "language": "en", "duration": 12.3, "seconds": 4.1}
  POST /v1/audio/transcriptions              the OpenAI-style API (multipart: file, language, prompt,
       Authorization: Bearer <TRANSCRIBE_TOKEN>   response_format json | text), for other tools

Settings (environment): WHISPER_MODEL (default: large-v3-turbo, or small / base on a smaller machine,
see default_model), WHISPER_THREADS (default 16, or the machine's threads when fewer),
MODEL_DIR (default transcribe/models), TRANSCRIBE_TOKEN (required), TRANSCRIBE_HOST (default 127.0.0.1),
TRANSCRIBE_PORT (default 3141), MAX_MB (default 200). One recording is typed up at a time (a lock); the
app sends them one by one. Pass --download to fetch the model into MODEL_DIR and exit (setup.sh does).
"""
import hmac, json, os, select, socket, sys, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

HERE = os.path.dirname(os.path.abspath(__file__))
CPUS = len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else (os.cpu_count() or 1)
MEM_GB = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 1024 ** 3 if hasattr(os, "sysconf") else 8


def default_model():
    """The model this machine types up with in reasonable time, when WHISPER_MODEL isn't set:
    large-v3-turbo (most accurate; a minute in about 20 s on 16 threads) from 12 threads and 6 GB of
    memory, small from 4 threads and 3 GB (10 s of speech in 3.3 s on 4 threads, words right; large
    took 12 s there), else base (1.2 s, but it garbles words). A machine that small is better served
    by a hosted service (Admin settings > Connections > Voice notes typed up)."""
    if CPUS >= 12 and MEM_GB >= 6: return "large-v3-turbo"
    if CPUS >= 4 and MEM_GB >= 3: return "small"
    return "base"


MODEL = os.environ.get("WHISPER_MODEL") or default_model()
THREADS = int(os.environ.get("WHISPER_THREADS") or min(16, CPUS))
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
        if u.path not in ("/transcribe", "/v1/audio/transcriptions"): return self._json(404, {"error": "not_found"})
        if not TOKEN or not hmac.compare_digest(str(self.headers.get("authorization", "")).encode(), ("Bearer " + TOKEN).encode()): return self._json(401, {"error": "unauthorised"})
        n = int(self.headers.get("content-length") or 0)
        if n <= 0: return self._json(400, {"error": "no audio"})
        if n > MAX: return self._json(413, {"error": "recording too large"})
        if u.path == "/v1/audio/transcriptions": return self.openai_style(n)
        qs = parse_qs(u.query)
        lang = (qs.get("language", [""])[0] or "").split("-")[0].lower() or None
        words = (qs.get("prompt", [""])[0] or "").strip().strip(".,;")[:800]
        with tempfile.NamedTemporaryFile(suffix=".audio") as f:
            left = n
            while left:
                chunk = self.rfile.read(min(left, 1 << 20))
                if not chunk: break
                f.write(chunk); left -= len(chunk)
            f.flush()
            done = self.type_up(f.name, lang, words)
        if done: self._json(*done)

    def openai_style(self, n):
        """The OpenAI-style transcription API (multipart: file, model, language, prompt,
        response_format), so any tool that speaks it can use this service. The model asked for is
        ignored: this service has one."""
        from email.parser import BytesParser
        from email.policy import HTTP
        body = self.rfile.read(n)
        msg = BytesParser(policy=HTTP).parsebytes(b"Content-Type: " + str(self.headers.get("content-type", "")).encode() + b"\r\n\r\n" + body)
        if not msg.is_multipart(): return self._json(400, {"error": {"message": "send multipart/form-data with a file"}})
        parts = {}
        for part in msg.iter_parts():
            name = part.get_param("name", header="content-disposition")
            if name: parts[name] = part.get_payload(decode=True) or b""
        if not parts.get("file"): return self._json(400, {"error": {"message": "no file"}})
        field = lambda k: (parts.get(k) or b"").decode("utf-8", "replace").strip()
        with tempfile.NamedTemporaryFile(suffix=".audio") as f:
            f.write(parts["file"]); f.flush()
            done = self.type_up(f.name, field("language").split("-")[0].lower() or None, field("prompt").strip(".,;")[:800])
        if not done: return
        code, out = done
        if code != 200: return self._json(code, {"error": {"message": out.get("error", "")}})
        if field("response_format") == "text":
            b = out["text"].encode()
            self.send_response(200); self.send_header("content-type", "text/plain; charset=utf-8"); self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
            return
        self._json(200, {"text": out["text"], "language": out["language"], "duration": out["duration"]})

    def type_up(self, path, lang, words):
        """The words in a recording: (status, body), or None when the caller hung up."""
        # Whisper copies the style of its prompt: a punctuated sentence keeps the text punctuated, a bare word list doesn't
        # The names go in as hotwords, which Whisper reads for every 30 s of the note; initial_prompt is read for the first
        # 30 s only, so names said later came out misspelt. Never the names in both: a long list twice leaves no room for the text.
        names = ("Hello. Words used here include %s." % words) if words else None
        prompt = "Hello. Here is my note." if words else None
        t0 = time.time()
        try:
            with lock:
                if gone(self.connection): raise ConnectionAbortedError()  # hung up while it waited its turn
                segs, info = model.transcribe(path, language=lang, initial_prompt=prompt, hotwords=names, vad_filter=True, beam_size=1,  # greedy: same words as beam 5 on real voice notes, better punctuation, 10-30% faster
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
            return None
        except Exception as e:
            return 422, {"error": "couldn't read the recording: %s" % type(e).__name__}
        return 200, {"text": text, "language": info.language, "duration": round(info.duration, 1), "seconds": round(time.time() - t0, 1)}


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
