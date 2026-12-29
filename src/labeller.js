import { isHostDown } from './bridge.js';
import { grownTranscriptSoon, groupSteps, shorten } from './timeline.js';
import { isOutageReported, isSessionGone, isUnreachable } from './agents/shared.js';
import { isNoAiAccount } from './aiready.js';

// The label model couldn't answer at all (as opposed to answering badly): the provider refused or
// failed, Hermes is down or didn't answer in time, or Hermes is at its concurrent-run cap (429).
export const isOutage = (e) => !!(e && (e.modelUnavailable || e.status === 429 || isUnreachable(e)));

// The assistant writes plain-language step labels for runs where they didn't write their own
// step lines (cron runs, older tasks). Labels are cached; the transcript stays the
// only record of what happened.

const SYSTEM = `You turn an assistant's tool log into the step list a person would write about their own work.
Do not use any tools. Reply with JSON only.`;

const RULES = `Return {"steps":[{"from":i,"to":j,"label":"..."}]} covering every call number in order, with no gaps or overlaps.
Each separate action is its own step, even when the calls ran together: reading a web page, checking a server and updating a record are three steps.
Group calls only when they make up one action (e.g. logging in to a site is many browser actions). Fold preparation (looking up how a tool works) into the step it prepares.
If one call did several things, its label names all of them.
Each label: one short line, past tense, plain words, what was done and why when clear,
e.g. "Read the supplier's pricing page to check delivery cost", "Logged into the WordPress site", "Changed search engine visibility to allow indexing".
No tool names, commands, file paths, code or task refs like SYS-12 (say "the task" or use its title).`;

// Calls per request. Asked to word 150 calls at once (a 68k-character prompt) the model
// summarised the run as a plain list of sentences with no call ranges, every time, so a long
// run never got labels; 40 and 80 calls came back as proper ranges.
export const MAX_CALLS = 40;
// A reply that can't be used is retried with half the calls, down to this many.
export const MIN_CALLS = 5;

// A short, single-line copy of a reply, for the log.
export const excerpt = (text) => shorten(String(text || '').replace(/\s+/g, ' ').trim(), 300) || '(empty reply)';

// Text the label bridge can hand to Hermes: its prompt travels as a command-line argument, which
// can't carry a NUL byte or an unpaired surrogate (a NUL in one step's binary output paused all
// step labels for 15 minutes). Other control characters are noise to the
// model and go too; tab and newlines stay. Run on the whole prompt, after shorten(), which can
// cut an emoji in half.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
export const sendable = (text) => String(text).toWellFormed().replace(CONTROL, '');

export function labelPrompt(calls, context) {
  const lines = calls.map((c, i) => {
    const note = c.note ? ` (assistant said: ${shorten(c.note, 160)})` : '';
    const res = c.result == null ? '' : ` -> ${shorten(c.result, 160)}`;
    return `[${i}] ${c.tool}: ${shorten(JSON.stringify(c.inner ?? c.args ?? {}), 260)}${res}${note}`;
  });
  return sendable(`Work: ${shorten(context || 'unknown', 400)}\n\nCalls:\n${lines.join('\n')}\n\n${RULES}`);
}

// Turns the reply into ranges over call ids; anything unusable is dropped.
export function parseLabels(text, calls) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return [];
  let steps;
  try {
    steps = JSON.parse(m[0]).steps;
  } catch {
    return [];
  }
  if (!Array.isArray(steps)) return [];
  const out = [];
  let next = 0;
  for (const s of steps) {
    const from = Number(s.from);
    const to = Number(s.to);
    const label = String(s.label || '').trim();
    if (!Number.isInteger(from) || !Number.isInteger(to) || from !== next || to < from || to >= calls.length || !label) break;
    out.push({ first_call_id: calls[from].id, last_call_id: calls[to].id, label: shorten(label, 200) });
    next = to + 1;
  }
  return out;
}

// noAccount: whether the agent has no AI account connected at all (aiready.js prompt).
export function createLabeller({ db, adapter, log = console, retryMs = 10 * 60_000, backoffMs = 60_000, onLabelled = () => {}, noAccount = () => false }) {
  const queue = [];
  const queued = new Set();
  const failedAt = new Map();
  // Sessions the agent no longer has: nothing to label, ever, so they are never queued again.
  const gone = new Set();
  let busy = false;
  // The label model being unavailable (rate-limited, provider refused, the agent down or no answer
  // in time) is an outage, not bad output: the whole queue waits, and is tried again once after
  // backoffMs, doubling up to retryMs, the wait a session gets after a real failure. One line
  // when it starts, one error only if it outlasts retryMs (shorter than one retry, nobody would
  // notice), and one line when labels come back. A new install with no AI account connected yet is
  // not an outage to fix: that wait gets a normal line. Refused for want of an account while one is
  // connected (the label model's own provider has none) is a fault like any other.
  // An outage somebody else reports doesn't count here: the agent's host out of reach (bridge.js) and the
  // agent's own API down (createOutage), told by the error or, when it was the label model that failed
  // (the gateway it goes through draining or gone), by the agent's outage record. `own` is the time spent
  // failing for any other reason, `ownAt` the last such failure (null after one that was somebody else's).
  const reportedElsewhere = (e) => isHostDown(e) || isOutageReported(e) || !!adapter?.outage?.state().reported;
  const pause = { since: null, own: 0, ownAt: null, wait: 0, timer: null, reported: false, waiting: false };
  const secs = () => Math.round((Date.now() - pause.since) / 1000);

  function paused(e) {
    const why = excerpt(e.message);
    if (pause.since == null) {
      pause.since = Date.now();
      pause.wait = backoffMs;
      log.log(`step labels paused: ${why}`);
    } else pause.wait = Math.min(pause.wait * 2, Math.max(retryMs, backoffMs));
    const elsewhere = reportedElsewhere(e);
    const at = Date.now();
    if (!elsewhere) pause.own += at - (pause.ownAt ?? at);
    pause.ownAt = elsewhere ? null : at;
    const over = !pause.reported && !elsewhere && pause.own >= retryMs;
    if (over && isNoAiAccount(e.message) && noAccount()) {
      if (!pause.waiting) log.log('step labels still paused: no AI account is connected yet');
      pause.waiting = true;
    } else if (over) {
      pause.reported = true;
      log.error(`step labels paused for ${secs()}s: ${why}`);
    }
    clearTimeout(pause.timer);
    pause.timer = setTimeout(() => {
      pause.timer = null;
      drain();
    }, pause.wait);
    pause.timer.unref?.();
  }

  function resumed() {
    if (pause.since == null) return;
    log.log(`step labels resumed after ${secs()}s`);
    pause.since = null;
    pause.own = 0;
    pause.ownAt = null;
    pause.reported = false;
    pause.waiting = false;
  }

  const stored = (sessionId) => db.prepare('SELECT first_call_id, last_call_id, label FROM step_labels WHERE session_id = ? ORDER BY id').all(sessionId);

  async function label(sessionId, context, opts, loader) {
    const entries = await grownTranscriptSoon(loader ? await loader() : await adapter.messages(sessionId), opts);
    const ins = db.prepare('INSERT INTO step_labels (session_id, first_call_id, last_call_id, label, created_at) VALUES (?, ?, ?, ?, ?)');
    let total = 0;
    // Long runs go in batches; only finished calls (a running step is labelled once done).
    for (let batch = 0; batch < 6; batch++) {
      const { pending } = groupSteps(entries, { labels: stored(sessionId) });
      const ready = pending.filter((c) => c.result != null);
      if (!ready.length) break;
      let size = Math.min(ready.length, MAX_CALLS);
      let rows;
      for (;;) {
        const todo = ready.slice(0, size);
        const reply = await adapter.complete(SYSTEM, labelPrompt(todo, context), { sessionId });
        rows = parseLabels(reply, todo);
        if (rows.length) break;
        if (size <= MIN_CALLS) throw new Error(`no usable labels in reply to ${size} calls: ${excerpt(reply)}`);
        log.error(`labelling ${sessionId}: no usable labels in reply to ${size} calls, retrying with fewer: ${excerpt(reply)}`);
        size = Math.max(MIN_CALLS, Math.floor(size / 2));
      }
      db.transaction(() => rows.forEach((r) => ins.run(sessionId, r.first_call_id, r.last_call_id, r.label, Date.now())))();
      total += rows.length;
    }
    return total;
  }

  async function drain() {
    if (busy || pause.timer) return;
    busy = true;
    while (queue.length) {
      const job = queue[0];
      let n;
      try {
        n = await label(job.sessionId, job.context, job.opts, job.loader);
      } catch (e) {
        if (e?.stopped) break; // the app is stopping (a restart): the job stays queued
        if (isOutage(e)) {
          // The job stays first in the queue for the next try.
          paused(e);
          break;
        }
        queue.shift();
        queued.delete(job.sessionId);
        if (isSessionGone(e)) {
          gone.add(job.sessionId);
          log.log(`labelling ${job.sessionId}: session no longer in Hermes, dropped`);
          continue;
        }
        failedAt.set(job.sessionId, Date.now());
        log.error(`labelling ${job.sessionId} failed: ${e.message}`);
        continue;
      }
      queue.shift();
      queued.delete(job.sessionId);
      failedAt.delete(job.sessionId);
      resumed();
      if (n) {
        log.log(`labelled ${n} steps in ${job.sessionId}`);
        try {
          onLabelled(job.sessionId);
        } catch (e) {
          log.error(`labelled ${job.sessionId}: ${e.message}`);
        }
      }
    }
    busy = false;
  }

  return {
    stored,
    isQueued: (sessionId) => queued.has(sessionId),
    paused: () => pause.since != null,
    // true = labels are on their way (the page polls for them). During an outage the session is
    // kept for when the model is back, but the page is told none are coming yet.
    // An agent without the labels capability (no complete) words no steps: they show the tool and
    // a short preview of what it was given.
    request(sessionId, context, opts = {}, loader = null) {
      if (!adapter?.complete || gone.has(sessionId)) return false;
      if (!queued.has(sessionId)) {
        if (Date.now() - (failedAt.get(sessionId) || 0) < retryMs) return false;
        queued.add(sessionId);
        queue.push({ sessionId, context, opts, loader });
        drain();
      }
      return pause.since == null;
    },
  };
}
