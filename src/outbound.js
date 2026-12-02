// Calls the app makes to addresses an admin typed in (connection tests, the agent): bounded, so a
// wrong or hostile address can't hold the app or fill its memory. Redirects are not followed (a
// redirect could carry a key to somewhere else); every call has a time limit; answers are read only
// up to a size limit.

export const MAX_TEST_BYTES = 1024 * 1024; // connection tests: 1 MB

export const tooLarge = (max) => Object.assign(new Error(`The answer was larger than ${Math.round(max / 1024)} KB, so it was not read.`), { tooLarge: true });

// The body of a fetch Response as bytes, refusing once it passes max (the rest is not read).
export async function readCapped(res, max) {
  // An answer without a stream (a stand-in in tests): its text, held to the same limit.
  if (!res.body || typeof res.body[Symbol.asyncIterator] !== 'function') {
    const b = Buffer.from(typeof res.text === 'function' ? String(await res.text()) : '');
    if (b.length > max) throw tooLarge(max);
    return b;
  }
  const declared = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > max) {
    await res.body.cancel().catch(() => {});
    throw tooLarge(max);
  }
  const parts = [];
  let n = 0;
  for await (const chunk of res.body) {
    n += chunk.length;
    if (n > max) {
      // Leaving the loop early cancels the stream.
      throw tooLarge(max);
    }
    parts.push(chunk);
  }
  return Buffer.concat(parts.map((p) => Buffer.from(p)));
}

const NULL_BODY = new Set([101, 103, 204, 205, 304]);

// fetch with no redirects followed, a time limit, and the answer read here up to maxBytes; the
// Response it gives back holds that copy (so .json() and .text() work as usual).
export async function boundedFetch(url, opts = {}, { maxBytes = MAX_TEST_BYTES, timeoutMs = 60_000, fetchImpl = fetch } = {}) {
  const limit = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, limit]) : limit;
  const res = await fetchImpl(url, { ...opts, redirect: 'manual', signal });
  const body = await readCapped(res, maxBytes);
  return new Response(NULL_BODY.has(res.status) ? null : body, { status: res.status, statusText: res.statusText, headers: res.headers });
}
