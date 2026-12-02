// Lookups that run many times on every page must use an index, never scan a table. A ref
// looked up with COLLATE NOCASE scanned all of thousands of tasks (0.9 ms each, hundreds per page), and the run
// slots' "what is running" query scanned every turn and worker; together they made each page ~0.4 s.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, taskTitleByRef } from '../src/db.js';
import { setupRuns } from '../src/runs.js';

const plan = (db, sql, ...args) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r) => r.detail).join(' | ');

test('hot page lookups use indexes, not table scans', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-idx-'));
  const db = openDb(path.join(dir, 'db.sqlite'));
  try {
    const byRef = plan(db, 'SELECT title FROM tasks WHERE ref = ? COLLATE NOCASE', 'SYS-1');
    assert.match(byRef, /USING (COVERING )?INDEX tasks_ref_nocase/, byRef);
    const holders = plan(db, "SELECT r.task_id FROM task_runs r WHERE r.status = 'running' UNION SELECT w.task_id FROM workers w JOIN tasks t ON t.id = w.task_id WHERE w.status = 'running' AND w.kind != 'cron_job' AND t.status != 'done'");
    assert.match(holders, /task_runs_running/, holders);
    assert.match(holders, /workers_running/, holders);
    assert.doesNotMatch(holders, /SCAN r USING INDEX task_runs_task/, holders);
    setupRuns(db);
    const checks = plan(db, "SELECT COUNT(*) FROM workers w JOIN runs r ON r.job_id = w.source_id AND r.started_at * 1000 >= w.started_at - 60000 WHERE w.task_id = ? AND w.kind = 'cron_job'", 1);
    assert.match(checks, /runs_job/, checks);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('taskTitleByRef reads a title whatever the case of the ref, and null for an unknown one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-idx-'));
  const db = openDb(path.join(dir, 'db.sqlite'));
  try {
    const brand = db.prepare('SELECT id FROM brands LIMIT 1').get()
      ?? { id: db.prepare("INSERT INTO brands (key, name) VALUES ('SYS', 'Systems')").run().lastInsertRowid };
    const cols = db.prepare('PRAGMA table_info(tasks)').all().filter((c) => c.notnull && c.dflt_value == null && !c.pk).map((c) => c.name);
    const vals = { ref: 'SYS-91', title: 'Speed up the pages', brand_id: brand.id, status: 'working', created_at: 1, updated_at: 1 };
    for (const c of cols) if (!(c in vals)) vals[c] = '';
    const keys = Object.keys(vals);
    db.prepare(`INSERT INTO tasks (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map((k) => vals[k]));
    assert.equal(taskTitleByRef(db, 'SYS-91'), 'Speed up the pages');
    assert.equal(taskTitleByRef(db, ' sys-91 '), 'Speed up the pages');
    assert.equal(taskTitleByRef(db, 'SYS-1'), null);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
