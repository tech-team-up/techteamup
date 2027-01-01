// Claude rate limits. Anthropic can refuse a turn with HTTP 429 (rate_limit_error,
// "credentials are rate-limited") while the usage reading still shows an account free: a burst
// limit, an account being rotated, or the reading lagging. Hermes retries inside the turn for about
// twenty minutes, then ends it failed and writes "Your request was not processed" into the session.
// That is not the turn going wrong and not a decision for the owner: the same turn goes again once
// Claude can take it. Until then every task start holds in the line, the task saying "Waiting for a
// free Claude account". This is the only Claude-related admission hold: the usage reading alone
// never holds a start, since Hermes owns Anthropic-first rotation and the approved fallback.
//
// How long to hold: the back-off starts at 5 minutes (the pool rotation checks every 5 minutes,
// claude-pool-rotation.py, so by then it may have moved to another account) and doubles for each
// limited turn after a hold has ended, up to 30 minutes. A turn that completes proves Claude is
// answering again and ends the hold at once. The hold is kept in meta, so a restart of the app
// does not send every waiting turn straight back into the limit.

import { setTimeout as sleep } from 'node:timers/promises';

const RATE_LIMIT = /rate[ _-]?limit|\b429\b/i;
// Any of the texts a run ended with: its error, and its output. When the
// whole Claude pool is limited Hermes ends the turn failed with NO error field; the provider's 429
// is only in the run's output ("Anthropic rate-limited every one of 3 attempts ... HTTP 429").
export const isRateLimited = (...texts) => texts.some((t) => RATE_LIMIT.test(String(t ?? '')));

// Why a run that did not complete ended, in Hermes' own words: its error, else its exit reason and
// the message it put in the output (whitespace folded, kept short). '' for a completed run.
export function runFailure(r, status = r?.status) {
  if (status === 'completed') return '';
  const why = r?.error || r?.last_error || [r?.turn_exit_reason, r?.output].filter(Boolean).join(': ');
  if (/content_policy_blocked|safeguards flagged/i.test(String(why))) return 'the AI’s own safety check stopped it. Try putting it another way.';
  return String(why || '').replace(/\s+/g, ' ').trim().slice(0, 500);
}

// How Hermes closed a turn that did not complete (agent/turn_failure_copy.py): nothing ran (the
// same turn can go again as it was), or part of it ran (it must carry on, never be sent again).
export const NOT_PROCESSED = /^Your request was not processed\b/;
export const PART_RAN = /^This turn did not complete\b/;

export const CLAUDE_BACKOFF_MS = [5, 10, 20, 30].map((m) => m * 60_000);
export const CLAUDE_WAIT_LINE = 'Waiting for a free Claude account';
const KEY = 'claude_cool';

export function createClaudeCool({ db = null, steps = CLAUDE_BACKOFF_MS, now = Date.now } = {}) {
  let state = { until: 0, step: 0 };
  try {
    const v = JSON.parse(db?.prepare('SELECT value FROM meta WHERE key = ?').get(KEY)?.value || 'null');
    if (v && Number.isFinite(v.until)) state = { until: v.until, step: Number(v.step) || 0 };
  } catch {
    // no meta table or an unreadable value: no hold
  }
  const save = () => {
    try {
      db?.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(KEY, JSON.stringify(state));
    } catch {
      // best effort: the hold still works in memory
    }
  };
  const cooling = () => now() < state.until;
  return {
    cooling,
    until: () => state.until,
    // A turn ended on a rate limit. Turns that were already going when the hold began end the same
    // way: they share that hold rather than stretch it.
    hit() {
      if (cooling()) return state.until;
      state = { step: Math.min(state.step + 1, steps.length), until: 0 };
      state.until = now() + steps[state.step - 1];
      save();
      return state.until;
    },
    // A turn completed: Claude is answering.
    clear() {
      if (!state.until && !state.step) return;
      state = { until: 0, step: 0 };
      save();
    },
    // Resolves once the hold is over (or rejects when signal aborts).
    async wait(signal, { also = () => false, pollMs = 5000 } = {}) {
      while (cooling() || also()) {
        const left = cooling() ? Math.max(1, state.until - now()) : pollMs;
        await sleep(Math.min(left + 5, pollMs), undefined, { signal });
      }
    },
  };
}
