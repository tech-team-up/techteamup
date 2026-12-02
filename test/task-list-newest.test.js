// An agent's task_list with no status read every task, worked out each one's
// cost, helpers and questions, sorted them all and kept 50: 27 MB from disk on the live data when the
// host had dropped the database from its cache, a 1.3 s freeze on a busy disk. The newest-first lists
// now walk tasks_updated and stop at the limit. This pins the plans (and that the walk stops early).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listTasks } from '../src/db.js';
import { setup } from './helpers.js';

test('a newest-first task list reads the newest tasks, not every task', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  const ins = db.prepare("INSERT INTO tasks (ref, brand_id, title, brief, status, created_at, updated_at) VALUES (?, (SELECT id FROM brands LIMIT 1), ?, ?, 'done', ?, ?)");
  const now = Date.now();
  db.transaction(() => {
    for (let i = 0; i < 3000; i++) ins.run(`OLD-${i}`, `Old task ${i}`, 'x'.repeat(400), now - 1e9 + i, now - 1e9 + i);
  })();
  await tasks.create({ brand: 'HC', title: 'Newest task', brief: 'b', start: false });
  const plans = [];
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    if (/ORDER BY t\.updated_at DESC LIMIT/.test(sql)) {
      const n = (sql.match(/\?/g) || []).length;
      plans.push(prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(n).fill(1)).filter((r) => r.parent === 0).map((r) => r.detail)); // the top-level steps
    }
    return prepare(sql);
  };
  const newest = listTasks(db, { limit: 50 });
  listTasks(db, { runs: true, limit: 50 });
  listTasks(db, { runs: false, limit: 50 });
  db.prepare = prepare;
  assert.equal(newest[0].title, 'Newest task');
  assert.equal(newest.length, 50);
  assert.equal(plans.length, 3);
  for (const p of plans) {
    // The walk now goes down tasks_list, which also carries status, run_key and type.
    assert.ok(p.includes('SCAN t USING COVERING INDEX tasks_list'), `walks the newest first: ${p.join(' | ')}`);
    assert.ok(!p.includes('USE TEMP B-TREE FOR ORDER BY'), `no sort of every task: ${p.join(' | ')}`);
  }
});
