// Model usage left for the account the assistant is running on right now, for the small
// indicator above Account. The figures come from the agent's host: a read-only forced
// command there (a helper script) works out which account Hermes' credential pool would
// pick for the next turn (main chain, fallbacks, accounts at their limit skipped) and reads
// that account's windows from the provider's own usage endpoint. No token ever reaches
// this app: the host answers with labels, percentages and times only.
import { spawn } from './spawner.js'; // never from the app itself
import { describeEnd, endError, isHostDown, isStopped, runSsh } from './bridge.js';

// How long one reading is reused here. Usage windows move in minutes, and the host keeps
// its own per-account cache (2 minutes, Hermes' own picker refresh, honouring a provider's
// Retry-After), because Anthropic's usage endpoint is rate-limited per account and is also
// polled by every Claude Code signed in to it. 60s here means a page load never waits on
// the host and an account switch shows within a minute; it costs one ssh hop a minute.
export const USAGE_TTL_MS = 60_000;

// Reads the host's JSON over ssh with the dedicated key; nothing is logged from stdout.
export function sshUsageReader({ host, key, timeoutSec = 15, spawnImpl = spawn }) {
  return async () => {
    const { out, end } = await runSsh(spawnImpl, ['-i', key, '-o', 'BatchMode=yes', '-o', `ConnectTimeout=${timeoutSec}`, host, 'usage'], { timeoutMs: (timeoutSec + 20) * 1000, timeoutSec: timeoutSec + 20 });
    if (end.code !== 0) throw await endError(`usage host answered ${describeEnd(end)}`, end);
    try {
      return JSON.parse(out.toString('utf8'));
    } catch {
      throw new Error('usage host answered something that is not JSON');
    }
  };
}

// One shared reading: peek() never waits (for page renders), get() waits for a fresh one
// when the last is older than the TTL. One read at a time, however many pages ask.
export function createUsage({ read, ttlMs = USAGE_TTL_MS, now = () => Date.now(), log = console } = {}) {
  let last = null; // { at, data }
  let inflight = null;
  let checkedAt = -Infinity; // last try, good or not, so a failing host is asked once per TTL
  let lastError = '';
  const refresh = () => {
    if (!read) return Promise.resolve(null);
    if (!inflight) {
      checkedAt = now();
      inflight = Promise.resolve()
        .then(read)
        .then((data) => {
          last = { at: now(), data: sanitise(data) };
          lastError = '';
          return last;
        })
        .catch((e) => {
          if (isStopped(e) || isHostDown(e)) return last; // the app's own restart, or the host away (reported by the bridge)
          const msg = String(e?.message || e).slice(0, 200);
          if (msg !== lastError) log.error?.(`usage: ${msg}`);
          lastError = msg;
          // Keep showing the last reading (it carries its own time); try again after the TTL.
          return last;
        })
        .finally(() => (inflight = null));
    }
    return inflight;
  };
  const stale = () => now() - checkedAt >= ttlMs;
  // A reading the host hasn't confirmed for 15 minutes (Hermes' own staleness line for a
  // usage gauge) is not shown as live: the indicator hides rather than show old figures.
  const current = () => (last && now() - last.at < 15 * 60_000 ? last.data : null);
  return {
    enabled: !!read,
    peek() {
      if (stale()) refresh();
      return current();
    },
    async get() {
      if (stale()) await refresh();
      else if (inflight) await inflight; // a read a page render started: wait for it
      return current();
    },
  };
}

const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : null);
const str = (x, n = 120) => (typeof x === 'string' ? x.slice(0, n) : null);
const time = (x) => (typeof x === 'string' && !Number.isNaN(Date.parse(x)) ? x : null);

// One account can be skipped for several models in the chain. Show its reason once,
// with the latest reset, instead of filling the phone popover with duplicate accounts.
function skippedAccounts(skipped) {
  const accounts = new Map();
  for (const s of Array.isArray(skipped) ? skipped : []) {
    const item = { account: str(s?.name, 60), state: str(s?.state, 40), until: time(s?.until) };
    const key = `${item.account}:${item.state}`;
    const previous = accounts.get(key);
    if (!previous || Date.parse(item.until) > (Date.parse(previous.until) || 0)) accounts.set(key, item);
  }
  return [...accounts.values()].slice(0, 6);
}

// Which of the two limits a provider window is: the 5-hour session or the week.
// Anthropic says "Current session" / "Current week", Codex "Weekly" (and "Session" on plans
// that have a 5-hour window). Model-only windows ("Opus week") are not the account's week.
// Claude accounts have a weekly limit only (Anthropic removed the
// 5-hour session limit), so a Claude session window is never shown or counted, even from an
// older host that still sends one.
export function windowKind(w) {
  if (!w || w.scope === 'model') return null;
  const l = String(w.label || '');
  if (/session|5\s*-?\s*h(ou)?r?/i.test(l)) return 'session';
  if (/week/i.test(l)) return 'week';
  return null;
}
const pct = (x) => Math.max(0, Math.min(100, num(x)));
const claudeSession = (claude, w) => claude && windowKind(w) === 'session';
const limitOf = (wins, kind) => {
  const w = wins.find((x) => x && num(x.remaining) != null && windowKind(x) === kind);
  return w ? { remaining: pct(w.remaining), resetsAt: time(w.resets_at ?? w.resetsAt) } : null;
};

// Every account, the one the next reply uses first, then the order the pool tries them (for
// Claude: soonest weekly reset first), each with its week left and when its week resets.
function accountList(list) {
  return (Array.isArray(list) ? list : [])
    .slice(0, 8)
    .map((a) => {
      const claude = a?.provider === 'anthropic';
      const wins = (Array.isArray(a?.windows) ? a.windows : []).filter((w) => !claudeSession(claude, w));
      const week = limitOf(wins, 'week');
      return {
        account: str(a?.name, 60),
        claude,
        next: a?.next === true,
        state: str(a?.state, 40),
        until: time(a?.until),
        session: limitOf(wins, 'session'),
        week,
        weekResetsAt: time(a?.weekly_resets_at) || week?.resetsAt || null,
        hasWindows: wins.length > 0,
        error: a?.error ? str(a.error) : null,
      };
    })
    .filter((a) => a.account)
    .sort((x, y) => Number(y.next) - Number(x.next));
}

// The Claude pool's week left: every Claude account is the same plan (Max 20x), so the
// pool's allowance is the average of each account's week left (an account at its limit counts 0
// until its own week resets and it is back to 100). This, not the account the next reply uses,
// is how much Claude is left; the per-account rows stay in the popover. null with under two
// Claude accounts read (then the one account's week is the whole story).
export function poolWeek(accounts) {
  const claude = accounts.filter((a) => a.claude);
  const read = claude.filter((a) => a.week);
  if (read.length < 2) return null;
  const remaining = read.reduce((s, a) => s + a.week.remaining, 0) / read.length;
  return { remaining, read: read.length, total: claude.length };
}

// Only the fields the indicator shows, whatever else the host sends.
export function sanitise(d) {
  if (!d || typeof d !== 'object') return null;
  const claude = d.active?.provider === 'anthropic';
  const windows = Array.isArray(d.windows)
    ? d.windows
        .filter((w) => w && num(w.remaining) != null && !claudeSession(claude, w))
        .map((w) => ({ label: str(w.label, 40) || 'Usage', remaining: pct(w.remaining), resetsAt: time(w.resets_at), applies: w.applies !== false, scope: w.scope === 'model' ? 'model' : 'account' }))
    : [];
  const binding = windows.filter((w) => w.applies).reduce((a, w) => (!a || w.remaining < a.remaining ? w : a), null);
  const accounts = accountList(d.accounts);
  return {
    session: limitOf(windows, 'session'),
    week: limitOf(windows, 'week'),
    accounts,
    pool: poolWeek(accounts),
    account: str(d.active?.name, 60),
    provider: str(d.active?.provider, 30),
    model: str(d.active?.model, 60),
    fallback: typeof d.active?.route === 'string' && d.active.route !== 'primary',
    windows,
    binding,
    asOf: time(d.as_of),
    source: str(d.source, 40),
    note: d.ok ? (d.stale ? str(d.error) : null) : str(d.error) || 'Usage could not be read',
    retryAt: time(d.retry_at),
    skipped: skippedAccounts(d.skipped),
  };
}
