// Requests the page makes on its own (polls, refreshes, look-aheads) give up after a short wait.
// A phone whose connection stalls (Tailscale, a weak signal) can leave a request hanging for
// minutes before the browser fails it, and until then the poll waiting on it is stuck: the Ask
// card stays on "waiting" long after the answer is ready. Abandoned instead, the next poll asks
// again as soon as the connection is back. The timer keeps running after the headers arrive, so
// a body that stalls part way is abandoned too. The abort is an AbortError, which callers treat
// like "offline for a moment" and the error log ignores; real failures still reject as before.
// Not for anything the owner sends (POSTs): abandoning one could leave its outcome unknown.
import { ME } from './mine.js';

export const POLL_MS = 15_000;

// The page's own id for something it sends: sent again with the same one (no answer came back), the server
// takes it once.
export const sendId = () => (crypto.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`).replace(/[^\w-]/g, '');

// What the page shows never goes back to before something the owner did. Every answer
// from the app carries X-TTU-Gen, "<boot>.<count>" (src/server.js): the answer to an owner's change
// (a tap, a send) carries the count its change was made at, a read the count when it was asked. A
// list or task view asked before the owner's latest change finished shows things as they were
// before it (the card just approved, its buttons back), so it is not shown: the page asks again.
// Every request the page makes goes through fetch, so the owner's changes are noted here, in one
// place, whichever button made them. State sits on globalThis so a second copy of this module
// (another import tag) shares it.
const FRESH = Symbol.for('ttu.fresh');
const fresh = (globalThis[FRESH] ||= { boot: null, need: 0, wrapped: false });
function stamp(r) {
  const h = r?.headers?.get?.('x-ttu-gen');
  const m = h && /^([0-9a-z]+)\.(\d+)$/.exec(h);
  return m ? { boot: m[1], n: Number(m[2]) } : null;
}
// The answer to an owner's change: nothing asked before it may be shown any more.
export function noteChange(r) {
  const s = stamp(r);
  if (!s) return;
  if (s.boot !== fresh.boot) {
    fresh.boot = s.boot;
    fresh.need = s.n;
  } else if (s.n > fresh.need) fresh.need = s.n;
}
// May this read be shown? No only when it was asked before the owner's latest change was made.
// An answer without the stamp, or from an app that restarted since, has nothing to compare with.
export function current(r) {
  const s = stamp(r);
  return !s || s.boot !== fresh.boot || s.n >= fresh.need;
}
// Everything the page sends says whose page it is, and the server refuses it when somebody else is signed in by
// then (src/server.js, X-For-Person): nothing goes under another person's name.
function forMe(input, init) {
  if (!ME || new URL(input?.url || input, location.href).origin !== location.origin) return init;
  const headers = new Headers(init?.headers || input?.headers);
  if (!headers.has('x-for-person')) headers.set('X-For-Person', ME);
  return { ...init, headers };
}
if (!fresh.wrapped && typeof globalThis.fetch === 'function') {
  fresh.wrapped = true;
  const f = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const method = String(init?.method || input?.method || 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD') return f(input, init);
    return f(input, forMe(input, init)).then((r) => (noteChange(r), r));
  };
}

// A read the page shows (a list, a task view, the urgent cards): asked again, up to twice, while
// what comes back was asked before the owner's latest change (see current()).
export async function timedFresh(url, init = {}, ms = POLL_MS) {
  let r = await timed(url, init, ms);
  for (let i = 0; i < 2 && r.ok && !current(r); i++) r = await timed(url, init, ms);
  return r;
}

// A read the page makes only once (nothing polls it): asked again until the app has answered it. A
// phone's connection that drops takes every request in flight with it, and without this whatever that
// read was for stays missing until the next page load. Soon at first, as a drop is mostly over within a
// second or two, then at most once a minute, and at once when the phone is back online or the page back on
// screen. No answer from the app itself (a gateway's 502 while it restarts, a 500, too many at once) counts
// as none. `read` takes what is needed from the answer, in here so that one cut off half way is asked for
// again too. Gives null when the app answered with a refusal, or with something `read` can't make sense of.
const AGAIN_MS = [1000, 3000, 8000, 15_000, 30_000, 60_000];
export async function untilAnswered(url, init = {}, read = (r) => r.json(), ms = POLL_MS) {
  for (let i = 0; ; i++) {
    try {
      const r = await timed(url, init, ms);
      if (r.status < 500 && r.status !== 429) return r.ok ? await read(r) : null;
    } catch (e) {
      if (e?.name === 'SyntaxError') return null;
    }
    await connectionBack(AGAIN_MS[Math.min(i, AGAIN_MS.length - 1)]);
  }
}
function connectionBack(ms) {
  return new Promise((resolve) => {
    const seen = () => document.hidden || go();
    const timer = setTimeout(go, ms);
    function go() {
      clearTimeout(timer);
      window.removeEventListener('online', go);
      document.removeEventListener('visibilitychange', seen);
      resolve();
    }
    window.addEventListener('online', go);
    document.addEventListener('visibilitychange', seen);
  });
}

export function timed(url, init = {}, ms = POLL_MS) {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), ms);
  return fetch(url, { ...init, signal: ac.signal });
}
