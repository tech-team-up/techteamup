// Whether the agent has a working AI account (Claude, ChatGPT or an API key) to run on.
//
// A new install, or a managed one whose admin has not yet connected their own AI accounts, has
// none: every run Hermes takes fails before the model with "I couldn't connect to the AI model
// service ... Use /login to sign in again" (Hermes' auth_permanent failure, e.g. "No Anthropic
// credentials found"). That is not something trying again fixes, so the app says it plainly
// instead: work typed in the Ask box still becomes a task, the task waits with "Connect an AI
// account first" (an admin) or "Your admin needs to connect an AI account" (a member), and every
// task waiting on it starts by itself once an account is connected (tasks.js aiWait/aiConnected).
//
// Missing is set only by a run that really failed for this reason (failed()): a reading of the
// accounts page alone never stops work, since an agent can run on a provider that page doesn't
// list. While missing, new work waits instead of starting a run Hermes would refuse. It is cleared
// by a reading of Admin settings > AI accounts that shows an account it can use (read once a minute while
// missing, and on every view of that page, so a connect there starts the waiting work at once), or
// by any run that completes. While missing, the oldest waiting task is also tried again every few
// minutes, which covers an account connected some other way on an install without that page (a try
// costs nothing while there is still no account: Hermes refuses before any model call).
//
// The admin's home prompt (prompt()) shows while missing, and whenever that page reads no account
// at all (a fresh install before its first ask, or every account disconnected), unless a run has
// since completed while it read none: that agent runs on a provider the page doesn't list.
//
// The state is kept in meta so a restart remembers it.
import { isStopped } from './bridge.js';

// Hermes' own words for a run refused for want of an account (agent/turn_failure_copy.py and the
// provider auth errors under it), plus the same from other agents' CLIs. Never a rate limit.
export const NO_AI_ACCOUNT = /couldn't connect to the AI model service|\bno [a-z]+ credentials (?:found|configured)|\/login to sign in|auth_permanent|not logged in to (?:claude|codex|chatgpt)|no (?:ai )?provider (?:is )?configured|please run \/login/i;
export const isNoAiAccount = (...texts) => texts.some((t) => t != null && NO_AI_ACCOUNT.test(String(t)));

const KEY_OF = (agent) => `ai_missing${agent ? `:${agent}` : ''}`;
const ELSEWHERE_OF = (agent) => `ai_elsewhere${agent ? `:${agent}` : ''}`; // a run completed while the accounts page read no account
export const CHECK_MS = 60_000; // while missing: read the accounts again
export const RETRY_MS = 5 * 60_000; // while missing: try the oldest waiting task again

// agent: an added agent's key (its state is kept apart); left out for the main agent.
export function createAiReady({ db = null, agent = null, accounts = null, log = console, now = Date.now, checkMs = CHECK_MS, retryMs = RETRY_MS } = {}) {
  const KEY = KEY_OF(agent);
  const ELSEWHERE = ELSEWHERE_OF(agent);
  const read = (key) => {
    try {
      return JSON.parse(db?.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value || 'null');
    } catch {
      return null; // no meta table yet or an unreadable value
    }
  };
  const write = (key, v) => {
    try {
      if (v == null) db?.prepare('DELETE FROM meta WHERE key = ?').run(key);
      else db?.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, JSON.stringify(v));
    } catch {
      // best effort: the state still holds in memory
    }
  };
  const m = read(KEY);
  let state = m && Number.isFinite(m.since) ? { since: m.since } : null; // { since } while missing
  let elsewhere = !!read(ELSEWHERE);
  let lastCount = null; // accounts in the last reading of the accounts page (null: not read)
  const connectedFns = [];
  const retryFns = [];
  let src = accounts;
  let timer = null;
  let checking = null;
  let stopped = true;
  let lastRetry = 0;

  const readable = () => !!src?.configured?.();
  const missing = () => !!state;

  function mark(why = '') {
    if (state) return;
    state = { since: now() };
    lastRetry = now();
    write(KEY, state);
    log.log?.(`AI accounts: none working${why ? ` (${String(why).replace(/\s+/g, ' ').slice(0, 160)})` : ''}; new work waits until one is connected`);
    schedule();
  }
  function clear() {
    if (!state) return;
    state = null;
    write(KEY, null);
    log.log?.('AI accounts: one is connected; starting the work that waited for it');
    schedule();
    for (const fn of connectedFns) {
      try {
        const p = fn();
        if (p?.catch) p.catch((e) => log.error?.(`AI accounts connected: ${e.message}`));
      } catch (e) {
        log.error?.(`AI accounts connected: ${e.message}`);
      }
    }
  }

  // A reading of the accounts page: an account the agent can use clears missing; none never sets it. One it is signed out
  // of is no account, and one refused last time may not work: counted here, each would start the waiting work every minute
  // only for it to be refused again. The try every few minutes covers a refused one that works after all.
  function seen(all) {
    const held = Object.values(all || {}).flatMap((list) => (Array.isArray(list) ? list : [])).filter((a) => !a?.signedOut);
    lastCount = held.length;
    if (held.some((a) => !a?.refused)) clear();
  }
  // Reads the agent's accounts (when the install can). A reading that fails (the command broke)
  // changes nothing: it says nothing about the accounts. One cut off by the app's own stop is no fault.
  async function check() {
    if (!readable()) return missing();
    if (checking) return checking;
    checking = (async () => {
      try {
        seen(await src.status());
      } catch (e) {
        if (!isStopped(e)) log.error?.(`AI accounts: couldn't read them (${e.message})`);
      }
      return missing();
    })().finally(() => (checking = null));
    return checking;
  }

  function tick() {
    timer = null;
    if (stopped || !state) return;
    const retryDue = now() - lastRetry >= retryMs;
    void (readable() ? check() : Promise.resolve()).then(() => {
      if (stopped) return;
      if (state && retryDue) {
        lastRetry = now();
        for (const fn of retryFns) {
          try {
            fn();
          } catch (e) {
            log.error?.(`AI accounts retry: ${e.message}`);
          }
        }
      }
      schedule();
    });
  }
  function schedule() {
    if (timer) clearTimeout(timer);
    timer = null;
    if (stopped || !state) return;
    timer = setTimeout(tick, readable() ? Math.min(checkMs, retryMs) : retryMs);
    timer.unref?.();
  }

  return {
    missing,
    since: () => state?.since ?? null,
    readable,
    mark,
    clear,
    check,
    seen,
    // The admin's home prompt: missing, or the accounts page reads none (and the agent hasn't shown
    // it runs on another provider).
    prompt: () => missing() || (readable() && lastCount === 0 && !elsewhere),
    // The accounts page's reader, once the server has made it (it is made after the tasks).
    use(accounts2) {
      src = accounts2;
      if (!stopped) void check();
      schedule();
    },
    // A run failed: whether the reason was no account (and if so, it is marked missing).
    failed(...texts) {
      if (!isNoAiAccount(...texts)) return false;
      mark(texts.find((t) => isNoAiAccount(t)));
      return true;
    },
    // A run completed: there is a working account. If the accounts page read none, read it again:
    // still none means the agent runs on a provider that page doesn't list, so the prompt goes.
    worked() {
      clear();
      if (elsewhere || !readable() || lastCount !== 0) return;
      void check().then(() => {
        if (lastCount === 0 && !elsewhere) {
          elsewhere = true;
          write(ELSEWHERE, true);
        }
      });
    },
    onConnected(fn) {
      connectedFns.push(fn);
    },
    onRetry(fn) {
      retryFns.push(fn);
    },
    start() {
      stopped = false;
      if (readable()) void check();
      schedule();
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
