// Helpers any agent adapter can use (https://techteamup.com/docs/agent-adapters/): telling an outage from a refusal, reporting
// an outage once, and the one queue for the agent's run slots. Nothing here knows which agent.

// The agent down or restarting (bad gateway, connection refused or reset, no answer in time), as
// opposed to a request it answered with an error. Callers stop their pass on this instead of
// logging every remaining item: the adapter reports the outage once (createOutage).
export const UNREACHABLE_STATUS = [502, 503, 504];
export function isUnreachable(e) {
  if (!e) return false;
  if (e.unreachable) return true;
  if (e.status) return UNREACHABLE_STATUS.includes(e.status);
  return e.name === 'TimeoutError' || e.name === 'AbortError' || (e.name === 'TypeError' && /fetch failed/i.test(e.message || ''));
}

// The agent no longer holds this session (deleted, e.g. a routine run's fork session pruned, or a
// finished task's chat archived out of the agent's history; a run started on it is refused): a
// known, permanent state, not a fault. Callers say so or drop the work quietly. An
// adapter says so by throwing with gone: true (or status 404 and the code session_not_found in its
// message). Any other 404 (a missing route after an upgrade) is still a fault.
export function isSessionGone(e) {
  return e?.gone === true || (e?.status === 404 && /session_not_found/.test(e?.message || ''));
}

// What actually went wrong under undici's bare "fetch failed": the cause (ECONNREFUSED,
// UND_ERR_CONNECT_TIMEOUT, other side closed, ...).
export function causeOf(e) {
  const c = e?.cause;
  if (!c) return '';
  const inner = c.errors?.length ? c.errors[0] : c;
  const code = inner.code || c.code || '';
  const msg = inner.message || c.message || '';
  if (!msg) return code;
  return code && !msg.includes(code) ? `${code}: ${msg}` : msg;
}

// An outage longer than this is no routine restart. Measured on a live install over two months: planned
// stops (updates, nightly database upkeep) and network drops were over within 562 s; what ran past
// 15 minutes was a gateway that would not start, or upkeep with a backlog.
export const LONG_OUTAGE_MS = 15 * 60_000;

// Which outage a logged line is about: { name, long, kind }, or null when it is not one of
// createOutage's. The call that happened to fail last never counts: the kind is what went wrong
// (the service answering 502/503/504, no answer from its host, else the error code). A failure of no
// known shape is its own kind in its own words, so an unusual one is never filed with the everyday ones.
export function outageOf(message) {
  const m = /^(.{1,60}?) (unreachable for|still unreachable after) \d+s \(last error: ([\s\S]*)/.exec(String(message || ''));
  if (!m) return null;
  const last = m[3];
  const kind = / -> 50[234]\b/.test(last) ? 'server error'
    : /time(?:d )?out|TIMEDOUT|aborted|EHOST(?:UNREACH|DOWN)|ENET(?:UNREACH|DOWN)|n(?:o|ot) answer|not finish connecting/i.test(last) ? 'no answer'
      : /\b(?:E[A-Z]{4,}|[A-Z]+(?:_[A-Z]+)+)\b/.exec(last)?.[0] || last;
  return { name: m[1], long: m[2] !== 'unreachable for', kind };
}

// One outage, one entry (any agent or service the app calls): failures within graceMs of the last good answer (a planned restart takes
// a few seconds) are no error at all; a longer one is logged once when it passes graceMs, once more
// if it passes longMs, and its end once as a plain log line. The error log groups these by outageOf.
// graceMs may be a function of when the outage began (a restart known beforehand gets longer).
// An error carries the outage it is part of (e.outage: one object per outage, its `reported` turning true
// once it is logged), so whoever catches it adds no second entry (isOutageReported). isUnreachable alone
// can't say that: one kind of call timing out while the agent answers the rest looks the same and never becomes an outage here, so it is the caller's to report.
export const isOutageReported = (e) => !!e?.outage?.reported;
export function createOutage({ name = 'The agent', log = console, graceMs = 60_000, longMs = LONG_OUTAGE_MS, now = Date.now } = {}) {
  let since = null;
  let lastOk = 0;
  let last = null;
  let current = null;
  let reportedLong = false;
  const secs = () => Math.round((now() - since) / 1000);
  const grace = () => (typeof graceMs === 'function' ? graceMs(since) : graceMs);
  return {
    down(err, startedAt = now()) {
      const from = Math.max(startedAt, lastOk);
      since = since == null ? from : Math.min(since, from);
      last = err;
      current ??= { reported: false };
      const long = now() - since >= longMs;
      if (long ? !reportedLong : !current.reported && now() - since >= grace()) {
        current.reported = true;
        reportedLong = long;
        log.error(`${name} ${long ? 'still unreachable after' : 'unreachable for'} ${secs()}s (last error: ${err?.message || err})`);
      }
      if (err && typeof err === 'object') err.outage = current;
    },
    up() {
      lastOk = now();
      if (since == null) return;
      if (current?.reported) log.log(`${name} reachable again after ${secs()}s`);
      since = null;
      last = null;
      current = null;
      reportedLong = false;
    },
    state: () => ({ down: since != null, since, reported: !!current?.reported, last: last?.message || null }),
  };
}

// Who gets a run slot first when the agent is full. An agent takes a limited number of runs at once
// and refuses the next with status 429 (Hermes: gateway.api_server.max_concurrent_runs, default 10);
// every run the app starts (owner asks, task turns, reviews) and every step-label completion takes
// one of those slots.
//   owner      - the owner's own words: an ask, a task's first run, a message. Waits for a slot, first in line.
//   work       - a task carrying on by itself (results back, continue, nudge). Waits, behind the owner.
//   background - reviews and step labels. Never waits and never takes a slot while anything above
//                is waiting or the agent has just said it is full: it is told "busy" at once (busyError)
//                and its own scheduler tries again later.
//   now        - a turn the owner let through with Run now: first of all, the moment the
//                agent has a slot. A waiting start becomes one when Run now is pressed while it waits.
// The author the app gives its own words to an agent (nudges, reviews, step labels): a bot, so an agent's
// memory never files them as a person's (Hermes' Honcho plugin skips bot-authored turns).
export const APP_AUTHOR = Object.freeze({ id: 'bot:techteamup', name: 'TechTeamUp', is_bot: true });

export const PRIORITY = { now: -1, owner: 0, work: 1, background: 2 };

export function busyError(why) {
  const e = new Error(`The agent is at its limit of concurrent runs (${why})`);
  e.status = 429;
  e.busy = true;
  return e;
}

export const abortError = (signal) => signal.reason instanceof Error ? signal.reason : Object.assign(new Error('stopped while waiting for a run slot'), { name: 'AbortError' });

// One queue for the agent's run slots, shared by every caller in the app. A 429 starts a shared
// back-off (baseMs doubling to maxMs, reset by any start that gets through or a run of ours
// ending); waiting callers then try one at a time in priority order, so the owner's words start the
// moment a slot frees. A waiting caller waits as long as it takes (a run slot is freed when some
// run ends, which can be minutes): giving up after a fixed number of retries is what lost the
// owner's asks. Its signal (an ask cancelled, the app stopping) ends the wait.
export function createRunGate({ baseMs = 2000, maxMs = 15_000, tickMs = 250, now = Date.now } = {}) {
  const waiters = [];
  let seq = 0;
  let busyUntil = 0;
  let delay = 0;
  let away = false; // the last refusal was no answer at all, not a full agent
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const full = () => {
    delay = delay ? Math.min(maxMs, delay * 2) : baseMs;
    busyUntil = now() + delay;
  };
  const free = () => {
    delay = 0;
    busyUntil = 0;
  };
  // The agent full (429), or for the owner's and the app's own work, the agent not answering at all
  // (restarting, draining before a restart, a timeout): both are waited out in this one queue, so
  // when it is back the owner's words go first and work follows. A background start is
  // refused at once instead (its own scheduler tries again).
  const refused = (e, p) => e?.status === 429 || (p !== PRIORITY.background && isUnreachable(e));
  async function attempt(fn, p) {
    try {
      const r = await fn();
      free();
      away = false;
      return { ok: true, r };
    } catch (e) {
      if (!refused(e, p)) throw e;
      full();
      away = e.status !== 429;
      if (e.status === 429) e.busy = true;
      return { ok: false, e };
    }
  }

  // urgent(): true once the owner pressed Run now on the turn, so a start already waiting moves to the front.
  async function run(priority, fn, { signal, onWait, urgent = null } = {}) {
    const p = PRIORITY[priority] ?? PRIORITY.work;
    const isUrgent = () => {
      try {
        return !!urgent?.();
      } catch {
        return false;
      }
    };
    if (signal?.aborted) throw abortError(signal);
    if (p === PRIORITY.background) {
      if (waiters.length) throw busyError('owner work is waiting for a slot');
      if (now() < busyUntil) throw busyError('backing off after a refusal');
      const a = await attempt(fn, p);
      if (a.ok) return a.r;
      throw a.e;
    }
    if (!waiters.length && now() >= busyUntil) {
      const a = await attempt(fn, p);
      if (a.ok) return a.r;
    }
    const me = { p, seq: seq++ };
    waiters.push(me);
    waiters.sort((x, y) => x.p - y.p || x.seq - y.seq);
    try {
      onWait?.({ away });
    } catch {
      // the caller's notice is best effort
    }
    try {
      for (;;) {
        while (waiters[0] !== me || now() < busyUntil) {
          if (signal?.aborted) throw abortError(signal);
          if (me.p !== PRIORITY.now && isUrgent()) {
            me.p = PRIORITY.now;
            waiters.sort((x, y) => x.p - y.p || x.seq - y.seq);
            continue;
          }
          await sleep(waiters[0] === me ? Math.max(1, Math.min(tickMs, busyUntil - now())) : tickMs);
        }
        if (signal?.aborted) throw abortError(signal);
        const a = await attempt(fn, p);
        if (a.ok) return a.r;
      }
    } finally {
      waiters.splice(waiters.indexOf(me), 1);
    }
  }

  return {
    run,
    // One of our runs ended, so a slot is probably free: waiting callers try again at once.
    freed: free,
    state: () => ({ waiting: waiters.length, busy_for_ms: Math.max(0, busyUntil - now()) }),
  };
}

// Longest wait between a start's retries after a server error.
export const RETRY_MAX_MS = 30_000;
export const abortableSleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    };
    const stop = () => {
      done();
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      done();
      resolve();
    }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });
