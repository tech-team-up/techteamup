// The task list render (every open page's GET /live-list, and the inbox) ran on the app's
// only thread at up to ~1 s. Besides the routine costs (routine-cost.test.js), several of its reads
// went through every task or every run on each render: the status counts and the held list checked
// all 9,700 Done tasks for being held, the Done tab's unread count read every Done task, and "what is
// running now" scanned all 52,000 runs to find two. Each now reads through an index that holds only
// the rows it wants. This pins that: no statement a list render runs scans the tasks or runs table.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { setupRuns } from '../src/runs.js';
import { quiet, setup } from './helpers.js';

test('a list render never scans every task or every run (query plans)', async (t) => {
  const { db, tasks } = setup();
  setupRuns(db);
  await tasks.create({ brand: 'HC', project: 'Shop', title: 'Plan check task', brief: 'b', start: false });
  const seen = new Set();
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    seen.add(sql);
    return prepare(sql);
  };
  const app = createApp({ db, tasks, adapter: null, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  seen.clear(); // only what the renders run, not start-up
  for (const tab of ['needs_you', 'working', 'waiting', 'done', 'upcoming']) {
    assert.equal((await fetch(`${base}/live-list?path=%2F&tab=${tab}`)).status, 200);
    tasks.hub.emit('any', { type: 'task' });
  }
  // Under a tag filter too, and what is running: that reads the period's own usage, never every run each owner ever had.
  for (const path of ['/?tags=systems', '/overview', '/runs']) assert.equal((await fetch(`${base}/live-list?path=${encodeURIComponent(path)}`)).status, 200);
  assert.equal((await fetch(`${base}/`)).status, 200);
  db.prepare = prepare;
  const bad = [];
  for (const sql of seen) {
    if (!/\b(tasks|runs)\b/.test(sql) || /^\s*(INSERT|UPDATE|DELETE|CREATE|PRAGMA)/i.test(sql)) continue;
    const n = (sql.match(/\?/g) || []).length;
    let plan;
    try {
      plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(n).fill(null)).map((r) => r.detail);
    } catch {
      continue; // named parameters: not a list read
    }
    for (const line of plan) if (/^SCAN (tasks|runs|t|r)\b(?! USING)/.test(line)) bad.push(`${line}\n  ${sql.replace(/\s+/g, ' ').slice(0, 220)}`);
    if (/FROM usage_days/.test(sql) && !/^SEARCH (d|usage_days) USING .*INDEX usage_days_day/.test(plan[0])) bad.push(`${plan.join('; ')}\n  ${sql.replace(/\s+/g, ' ').slice(0, 220)}`);
    // The unread Done count goes through the index of unread Done tasks, not every Done task.
    if (/COUNT\(\*\)/.test(sql) && /seen_at/.test(sql) && !plan.some((l) => l.includes('tasks_unread_done'))) bad.push(`${plan.join('; ')}\n  ${sql}`);
  }
  assert.deepEqual(bad, [], `full scans in a list render:\n${bad.join('\n')}`);
});
