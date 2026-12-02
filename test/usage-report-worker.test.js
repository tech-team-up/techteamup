// The Usage page's report reads weeks of model calls. Built on the server's one thread, each
// Usage page load froze every page, live stream and heartbeat for ~6 s on the live data. It now runs
// in a worker on its own read-only connection, and its queries read only their window of days.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { ingestCalls, setupTokenUse, tokenReport, ukDay } from '../src/tokens.js';
import { createUsageReporter } from '../src/usagereport.js';

const NOW = Date.parse('2026-11-26T12:00:00Z');
const quiet = { log() {}, error() {} };

function fileDb(calls) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-usage-'));
  const db = openDb(path.join(dir, 'db.sqlite'));
  setupTokenUse(db);
  const sessions = 400;
  if (!calls) return { db, dir };
  db.transaction(() => {
    const s = db.prepare('INSERT OR IGNORE INTO token_sessions (id, source, started_at) VALUES (?, ?, ?)');
    for (let i = 0; i < sessions; i++) s.run(`sess_${i}`, i % 3 ? 'api_server' : 'subagent', NOW / 1000 - 40 * 86400);
    const c = db.prepare(`INSERT INTO token_calls (id, ts, day, session_id, platform, turn_id, call_n, kind, aux_task, tag, model, provider, account,
      input, output, cache_read, cache_write, reasoning, ctx, run_kind, tool_names, tool_sig, finish_reason, duration)
      VALUES (?, ?, ?, ?, '', ?, ?, 'main', '', '', 'claude-opus-5-5', 'anthropic', 'a', 100, 50, ?, ?, 0, ?, '', 'terminal', '', 'stop', 1)`);
    for (let i = 0; i < calls; i++) {
      const ts = NOW / 1000 - (i % (40 * 24)) * 3600; // spread over 40 days
      c.run(i + 1, ts, ukDay(ts), `sess_${i % sessions}`, `t${i % 50}`, i, 450_000, 30_000, 480_000);
    }
  })();
  return { db, dir };
}

test('the Usage report from the worker is the same report, built off the server thread', async (t) => {
  const { db, dir } = fileDb(0);
  // Through the app's own ingest, so the daily totals the report leads with are filled too.
  const calls = Array.from({ length: 3000 }, (_, i) => ({ id: i + 1, ts: NOW / 1000 - (i % 400) * 3600, session_id: `sess_${i % 50}`, kind: 'main',
    model: 'claude-opus-5-5', provider: 'anthropic', account: 'a', input: 100, output: 50, cache_read: 450_000, cache_write: 30_000, tool_names: 'terminal' }));
  ingestCalls(db, { calls, sessions: {} }, NOW);
  try {
    const reporter = createUsageReporter({ db, log: quiet, now: () => NOW });
    t.after(() => reporter.close());
    const opts = { days: 7, brandKey: '', cat: '' };
    const fromWorker = await reporter(opts);
    assert.deepEqual(fromWorker, JSON.parse(JSON.stringify(tokenReport(db, { ...opts, nowMs: NOW }))));
    assert.ok(fromWorker.total?.calls > 0 || JSON.stringify(fromWorker).includes('calls'), 'the report has figures');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the server keeps answering while the Usage report is built', async (t) => {
  const { db, dir } = fileDb(250_000);
  try {
    const reporter = createUsageReporter({ db, log: quiet, now: () => NOW });
    t.after(() => reporter.close());
    await reporter({ days: 1 }); // worker started and the connection warm
    let last = performance.now();
    let worst = 0;
    const tick = setInterval(() => {
      const t = performance.now();
      worst = Math.max(worst, t - last);
      last = t;
    }, 5);
    const a = performance.now();
    await reporter({ days: 30 });
    const took = performance.now() - a;
    worst = Math.max(worst, performance.now() - last); // a blocked thread never got to tick at all
    clearInterval(tick);
    assert.ok(took > 200, `the report should be heavy enough to show a freeze (took ${Math.round(took)} ms)`);
    assert.ok(worst < 150, `the server's thread stalled ${Math.round(worst)} ms while the report took ${Math.round(took)} ms`);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the Usage report reads only its window of days, never every call', () => {
  const { db, dir } = fileDb(10);
  try {
    const seen = [];
    const prepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      const st = prepare(sql);
      return new Proxy(st, { get(t, k) {
        const v = t[k];
        if (typeof v !== 'function') return v;
        if (!['get', 'all', 'run', 'iterate'].includes(k)) return v.bind(t);
        return (...args) => { seen.push({ sql, args }); return v.apply(t, args); };
      } });
    };
    tokenReport(db, { days: 7, nowMs: NOW });
    db.prepare = prepare;
    const scans = [];
    for (const { sql, args } of seen) {
      if (!/\bFROM token_calls\b/.test(sql)) continue;
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r) => r.detail);
      // The outer read of token_calls (alias d) must be a search on an index, not a walk of every call.
      if (plan.some((d) => /^SCAN d\b/.test(d)) && /\bd\.day\b/.test(sql)) scans.push(`${plan.join(' | ')} :: ${sql.replace(/\s+/g, ' ').slice(0, 140)}`);
    }
    assert.ok(seen.some(({ sql }) => /FROM token_calls d/.test(sql)), 'the report reads token_calls');
    assert.deepEqual(scans, []);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a database in memory (tests) builds the report in place', async () => {
  const db = openDb(':memory:');
  setupTokenUse(db);
  const reporter = createUsageReporter({ db, log: quiet, now: () => NOW });
  assert.deepEqual(await reporter({ days: 7 }), tokenReport(db, { days: 7, nowMs: NOW }));
  db.close();
});
