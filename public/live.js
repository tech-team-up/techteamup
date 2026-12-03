// One lifecycle for the inbox and task streams. The browser retries a broken TCP stream,
// but stops altogether after an HTTP error (e.g. a proxy's 502 during a release).
const streams = new Set();
// A page put out of sight for good while it stays loaded (the page under a voice call, public/call.js,
// whose pages show in a frame above it): its streams stop and never come back.
let parked = false;
const GRACE = 3000; // Match the normal EventSource retry; hide brief reconnects.
const STALE = 45000; // Two missed server heartbeats (20s each) plus scheduling slack.
let pillTimer;

function render() {
  clearTimeout(pillTimer);
  const pill = document.querySelector('.conn');
  if (!pill) return;
  pill.hidden = true;
  if (document.hidden || !streams.size) return;
  if (!navigator.onLine) {
    pill.textContent = 'Offline';
    pill.hidden = false;
    return;
  }
  const down = [...streams].filter((s) => s.downAt !== null);
  if (!down.length) return;
  const remaining = GRACE - (Date.now() - Math.min(...down.map((s) => s.downAt)));
  if (remaining > 0) { pillTimer = setTimeout(render, remaining); return; }
  pill.textContent = 'Reconnecting…';
  pill.hidden = false;
}

export function liveStream(url) {
  let es = null;
  let retry = null;
  let watch = null;
  let disposed = false;
  let last = Date.now();
  const stream = { downAt: Date.now(), onmessage: null, close, resume, suspend };
  streams.add(stream);

  function stop() {
    clearTimeout(retry);
    clearInterval(watch);
    retry = watch = null;
    if (es) { const old = es; es = null; old.close(); }
  }
  function healthy(source) {
    if (source !== es || disposed) return;
    last = Date.now();
    stream.downAt = null;
    render();
  }
  function connect() {
    stop();
    if (disposed || parked || document.hidden || !navigator.onLine) { render(); return; }
    if (stream.downAt === null) stream.downAt = Date.now();
    last = Date.now();
    const source = es = new EventSource(url);
    source.onopen = () => healthy(source);
    source.onmessage = (event) => {
      if (source !== es || disposed) return;
      healthy(source);
      stream.onmessage?.(event);
    };
    source.addEventListener('heartbeat', () => healthy(source));
    source.onerror = () => {
      if (source !== es || disposed) return;
      if (stream.downAt === null) stream.downAt = Date.now();
      // Own the retry: CLOSED never retries natively, and a CONNECTING request can
      // hang across a network switch. Old callbacks cannot change the new state.
      stop();
      if (!document.hidden && navigator.onLine) retry = setTimeout(connect, GRACE);
      render();
    };
    watch = setInterval(() => {
      if (Date.now() - last < STALE) return;
      if (stream.downAt === null) stream.downAt = Date.now() - GRACE;
      connect();
    }, 1000);
    render();
  }
  function suspend() {
    stop();
    stream.downAt = null;
  }
  function resume() {
    if (disposed || parked) return;
    stream.downAt = Date.now(); // A new visible interval gets its own grace period.
    connect();
  }
  function close() {
    disposed = true;
    stop();
    streams.delete(stream);
    render();
  }
  connect();
  return stream;
}

export function parkStreams() { parked = true; suspendAll(); }
function suspendAll() { for (const s of streams) s.suspend(); render(); }
function resumeAll() { if (!document.hidden) for (const s of streams) s.resume(); render(); }
document.addEventListener('visibilitychange', () => document.hidden ? suspendAll() : resumeAll());
window.addEventListener('pagehide', suspendAll);
window.addEventListener('pageshow', (e) => { if (e.persisted) resumeAll(); });
window.addEventListener('offline', suspendAll);
window.addEventListener('online', resumeAll);
